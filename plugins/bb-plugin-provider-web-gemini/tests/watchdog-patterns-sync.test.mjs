import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { server } from "./fixtures/isolated-server.mjs";
import { filterStudioError } from "../src/aistudio-errors.mjs";
import {
  BUILTIN_QUOTA_PATTERNS,
  BUILTIN_UNAVAILABLE_PATTERNS,
  createWatchdogPatternRegExp,
  escapeWatchdogPattern,
  replaceWatchdogPatterns,
} from "../src/watchdog-patterns.mjs";

const ALL_PATTERNS = [...BUILTIN_QUOTA_PATTERNS, ...BUILTIN_UNAVAILABLE_PATTERNS];

function patternsIn(source, constant, closing) {
  const marker = `export const ${constant} = [`;
  const start = source.indexOf(marker);
  assert.notEqual(start, -1, `${constant} export missing`);
  const bodyStart = start + marker.length;
  const end = source.indexOf(closing, bodyStart);
  assert.notEqual(end, -1, `${constant} closing bracket missing`);
  const block = source.slice(bodyStart, end);
  return [...block.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((match) => JSON.parse(`"${match[1]}"`));
}

function orchestratorPatterns(file, constant) {
  const source = readFileSync(new URL("../../bb-plugin-orchestrator/src/" + file, import.meta.url), "utf8");
  return patternsIn(source, constant, "\n] as const");
}

function sorted(values) {
  return [...values].sort();
}

test("web-gemini watchdog patterns match the orchestrator", () => {
  assert.deepEqual(
    sorted(BUILTIN_QUOTA_PATTERNS),
    sorted(orchestratorPatterns("watchdog.ts", "BUILTIN_QUOTA_PATTERNS")),
  );
  assert.deepEqual(
    sorted(BUILTIN_UNAVAILABLE_PATTERNS),
    sorted(orchestratorPatterns("policy.ts", "BUILTIN_UNAVAILABLE_PATTERNS")),
  );
});

function importedNames(source, specifier) {
  const expression = new RegExp(
    `import\\s*\\{([^}]*)\\}\\s*from\\s*["']${escapeWatchdogPattern(specifier)}["']`,
    "g",
  );
  return [...source.matchAll(expression)].flatMap((match) => match[1]
    .split(",")
    .map((part) => part.trim().split(/\s+as\s+/)[0])
    .filter(Boolean));
}

function declaresArrayLiteral(source, constant) {
  return new RegExp(`(?:^|[\\r\\n;])\\s*(?:export\\s+)?(?:const|let|var)\\s+${constant}\\s*=\\s*\\[`)
    .test(source);
}

test("pattern lists have a single source", () => {
  const files = [
    ["../acp-server.mjs", "./src/watchdog-patterns.mjs"],
    ["../src/aistudio-errors.mjs", "./watchdog-patterns.mjs"],
  ];
  for (const [file, specifier] of files) {
    const source = readFileSync(new URL(file, import.meta.url), "utf8");
    const imports = importedNames(source, specifier);
    assert.ok(imports.includes("BUILTIN_QUOTA_PATTERNS"), `${file} must import BUILTIN_QUOTA_PATTERNS`);
    assert.ok(imports.includes("BUILTIN_UNAVAILABLE_PATTERNS"), `${file} must import BUILTIN_UNAVAILABLE_PATTERNS`);
    for (const constant of ["BUILTIN_QUOTA_PATTERNS", "BUILTIN_UNAVAILABLE_PATTERNS", "WATCHDOG_PATTERNS"]) {
      assert.equal(declaresArrayLiteral(source, constant), false, `${file} must not declare ${constant} as an array literal`);
    }
  }
});

function toggleCase(value) {
  return value.replace(/[a-z]/gi, (char) => (
    char === char.toLowerCase() ? char.toUpperCase() : char.toLowerCase()
  ));
}

function geminiOutcomeWithEvidence(text) {
  return server.formatStallOutcomeReason("target-lost", {
    branch: "target-lost",
    sinceProgressMs: 1000,
    evidence: `inner-agent/turns/sess/turn-0001/evidence/a1-${text}.json`,
    snapshot: null,
    page: {
      hasStopButton: false,
      targetFound: false,
      isGenerating: false,
      hasFinishedContent: false,
      domIdleMs: 1000,
      dialogs: [],
      statusText: "",
    },
  }, (value) => value);
}

test("both filters cover every builtin pattern", () => {
  for (const pattern of ALL_PATTERNS) {
    for (const variant of [pattern, toggleCase(pattern)]) {
      const geminiOutcome = geminiOutcomeWithEvidence(variant);
      assert.ok(
        geminiOutcome.includes("evidence=turn-0001/evidence/a1-") && geminiOutcome.endsWith(".json"),
        `Gemini Web filter dropped the evidence field: ${geminiOutcome}`,
      );
      const geminiLine = geminiOutcome.toLowerCase();
      assert.ok(
        !geminiLine.includes(pattern.toLowerCase()),
        `Gemini Web filter left ${JSON.stringify(pattern)} in ${geminiLine}`,
      );

      const studioError = filterStudioError({
        message: `failure ${variant} end`,
        data: { reason: `reason ${variant} end`, nested: [variant] },
      });
      assert.equal(studioError.message, "failure - end", `AI Studio filter did not replace ${JSON.stringify(pattern)} in message`);
      assert.equal(studioError.data.reason, "reason - end", `AI Studio filter did not replace ${JSON.stringify(pattern)} in data`);
      assert.equal(studioError.data.nested[0], "-", `AI Studio filter did not replace ${JSON.stringify(pattern)} in nested strings`);
      const studioText = JSON.stringify(studioError).toLowerCase();
      assert.ok(
        !studioText.includes(pattern.toLowerCase()),
        `AI Studio filter left ${JSON.stringify(pattern)} in ${studioText}`,
      );
    }
  }
});

test("watchdog pattern regex escaping treats metacharacters literally", () => {
  const pattern = "v1.2+(beta)";
  assert.equal(replaceWatchdogPatterns(`before ${pattern} after`, [pattern]), "before - after");
  assert.equal(replaceWatchdogPatterns("before v1x22beta after", [pattern]), "before v1x22beta after");

  const singlePass = (value) => value.replace(createWatchdogPatternRegExp([pattern]), "-");
  assert.equal(singlePass(`before ${pattern} after`), "before - after");
  assert.equal(singlePass("before v1x22beta after"), "before v1x22beta after");
});

import assert from "node:assert/strict";
import test from "node:test";
import { isSyntheticSecret, maskSecrets, secretValues } from "../hooks/leak-scan.js";
import {
  SYNTHETIC_NPM_EXAMPLE_TOKEN,
  SYNTHETIC_NPM_REPEATED_TOKEN,
  SYNTHETIC_PYPI_EXAMPLE_TOKEN,
  SYNTHETIC_STRIPE_LIVE_EXAMPLE_TOKEN,
} from "./fixtures/leak-samples.js";

function assertRealisticMasked(realistic: string): void {
  assert.deepEqual(secretValues(realistic), [realistic]);
  assert.deepEqual(secretValues(`value="${realistic}"`), [realistic]);
  assert.equal(isSyntheticSecret(realistic), false);

  const masked = maskSecrets(`token=${realistic}`);
  assert.equal(masked, `token=${realistic.slice(0, 6)}…***`);
  assert.ok(!masked.includes(realistic), "raw token must be masked");
  assert.ok(!masked.includes(realistic.slice(6)), "raw token tail must be hidden");
  assert.ok(masked.includes("…***"), "masked token must carry redaction suffix");
}

test("npm_ form: secretValues extracts it; isSyntheticSecret accepts EXAMPLE and repeated body, rejects real form", () => {
  assert.deepEqual(secretValues(SYNTHETIC_NPM_EXAMPLE_TOKEN), [SYNTHETIC_NPM_EXAMPLE_TOKEN]);
  assert.deepEqual(
    secretValues(`value="${SYNTHETIC_NPM_EXAMPLE_TOKEN}"`),
    [SYNTHETIC_NPM_EXAMPLE_TOKEN],
  );
  assert.equal(isSyntheticSecret(SYNTHETIC_NPM_EXAMPLE_TOKEN), true);

  assert.deepEqual(secretValues(SYNTHETIC_NPM_REPEATED_TOKEN), [SYNTHETIC_NPM_REPEATED_TOKEN]);
  assert.deepEqual(
    secretValues(`value="${SYNTHETIC_NPM_REPEATED_TOKEN}"`),
    [SYNTHETIC_NPM_REPEATED_TOKEN],
  );
  assert.equal(isSyntheticSecret(SYNTHETIC_NPM_REPEATED_TOKEN), true);

  // §4 r11.1: scanner test derives real-shaped samples via runtime char replacement.
  const realisticFromExample = SYNTHETIC_NPM_EXAMPLE_TOKEN.replace("EXAMPLE", "EXAMP1E");
  const realisticFromRepeated = SYNTHETIC_NPM_REPEATED_TOKEN.replace(/x$/, "Q");
  assertRealisticMasked(realisticFromExample);
  assertRealisticMasked(realisticFromRepeated);
});

const EXAMPLE_ONLY_CASES = [
  { name: "pypi-AgEI", sample: SYNTHETIC_PYPI_EXAMPLE_TOKEN },
  { name: "sk_live_", sample: SYNTHETIC_STRIPE_LIVE_EXAMPLE_TOKEN },
] as const;

for (const c of EXAMPLE_ONLY_CASES) {
  test(`${c.name} form: secretValues extracts it; isSyntheticSecret accepts EXAMPLE only, rejects repeated and real forms`, () => {
    assert.deepEqual(secretValues(c.sample), [c.sample]);
    assert.deepEqual(secretValues(`value="${c.sample}"`), [c.sample]);
    assert.equal(isSyntheticSecret(c.sample), true);

    // Outside SECRET_PREFIX_RE: single repeated-char body without EXAMPLE is NOT synthetic.
    const repeatedWithoutExample = c.sample.replace("EXAMPLE", "xxxxxxx");
    assert.deepEqual(secretValues(repeatedWithoutExample), [repeatedWithoutExample]);
    assert.equal(isSyntheticSecret(repeatedWithoutExample), false);

    // §4 r11.1: real-shaped sample derived via runtime char replacement.
    const realistic = c.sample.replace("EXAMPLE", "EXAMP1E");
    assertRealisticMasked(realistic);
  });
}

test("secretValues extracts all three token forms from a single line", () => {
  const line = `${SYNTHETIC_NPM_EXAMPLE_TOKEN} ${SYNTHETIC_PYPI_EXAMPLE_TOKEN} ${SYNTHETIC_STRIPE_LIVE_EXAMPLE_TOKEN}`;
  const expected = [
    SYNTHETIC_NPM_EXAMPLE_TOKEN,
    SYNTHETIC_PYPI_EXAMPLE_TOKEN,
    SYNTHETIC_STRIPE_LIVE_EXAMPLE_TOKEN,
  ];
  assert.deepEqual(secretValues(line), expected);
  for (const tok of expected) {
    assert.equal(isSyntheticSecret(tok), true);
  }
});

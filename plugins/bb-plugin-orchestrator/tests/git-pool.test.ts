/**
 * Acceptance T21 (PLUG-554, orchestrator §62.6): bounded concurrency pool
 * (`createGitPool`) and order-preserving parallel mapping (`mapOrdered`).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createGitPool, mapOrdered } from "../src/git-pool.js";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

test("T21: 60 commands with varying delays — max 5 concurrent, original result order preserved", async () => {
  const pool = createGitPool(5);
  let active = 0;
  let maxActive = 0;

  const items = Array.from({ length: 60 }, (_, i) => i);
  const results = await mapOrdered(items, 12, async (item) => {
    return pool.run(async () => {
      active += 1;
      if (active > maxActive) maxActive = active;
      await sleep((item % 7) * 2 + 1);
      active -= 1;
      return item * 10 + 1;
    });
  });

  assert.ok(maxActive <= 5, `expected maxActive <= 5, got ${maxActive}`);
  assert.ok(maxActive >= 2, `expected parallel execution, got maxActive=${maxActive}`);
  assert.equal(active, 0);
  assert.equal(pool.active(), 0);
  assert.equal(pool.pending(), 0);
  assert.deepEqual(
    results,
    items.map((i) => i * 10 + 1),
  );
});

test("T21: error in the middle stops starting new items, waits for in-flight to settle, throws first by index", async () => {
  const started: number[] = [];
  const settled: number[] = [];
  const items = Array.from({ length: 20 }, (_, i) => i);

  await assert.rejects(
    () =>
      mapOrdered(items, 5, async (idx) => {
        started.push(idx);
        if (idx === 1) {
          // Fails LATER in wall clock than idx=3, but has a SMALLER input index.
          await sleep(45);
          settled.push(idx);
          throw new Error("err-index-1");
        }
        if (idx === 3) {
          await sleep(10);
          settled.push(idx);
          throw new Error("err-index-3");
        }
        await sleep(35);
        settled.push(idx);
        return idx;
      }),
    /err-index-1/,
  );

  // Every started task must have settled before rejection surfaced.
  assert.deepEqual(
    [...started].sort((a, b) => a - b),
    [...settled].sort((a, b) => a - b),
  );
  // After idx=3 failed quickly, no items beyond the initial in-flight batch should start.
  assert.ok(
    started.length < items.length,
    `expected early stop after error, started ${started.length}/${items.length}`,
  );
});

test("T21: nested tasks sharing one leaf pool never deadlock and stay within limit 5", async () => {
  const pool = createGitPool(5);
  let active = 0;
  let maxActive = 0;

  const outer = Array.from({ length: 10 }, (_, i) => i);
  const res = await mapOrdered(outer, 5, async (group) => {
    const inner = Array.from({ length: 4 }, (_, j) => j);
    const sub = await mapOrdered(inner, 4, async (j) => {
      return pool.run(async () => {
        active += 1;
        if (active > maxActive) maxActive = active;
        await sleep(((group + j) % 3) * 2 + 1);
        active -= 1;
        return `${group}:${j}`;
      });
    });
    return sub;
  });

  assert.ok(maxActive <= 5, `expected maxActive <= 5, got ${maxActive}`);
  assert.equal(active, 0);
  assert.equal(res.length, 10);
  assert.deepEqual(res[0], ["0:0", "0:1", "0:2", "0:3"]);
  assert.deepEqual(res[9], ["9:0", "9:1", "9:2", "9:3"]);
});

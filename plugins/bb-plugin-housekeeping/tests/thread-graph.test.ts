import assert from "node:assert/strict";
import test from "node:test";
import {
  buildThreadGraph,
  findCandidateRoots,
  traverseArchivedGraphBottomUp,
} from "../src/thread-graph.js";

const DAY = 24 * 3600 * 1000;
const NOW = Date.UTC(2026, 11, 29, 12, 0, 0);

test("A1 (graph): archived thread with live lifecycleOwnerThreadId is a candidate root", () => {
  const threads = [
    { id: "t-root", archivedAt: null, status: "working" },
    { id: "t-leaf-1", lifecycleOwnerThreadId: "t-root", archivedAt: NOW - 20 * DAY, status: "idle" },
  ];

  const roots = findCandidateRoots(threads);
  assert.deepEqual(
    roots.map((r) => r.id),
    ["t-leaf-1"],
  );

  const graph = buildThreadGraph(threads);
  assert.equal(graph.rootIds.has("t-leaf-1"), true);
  assert.equal(graph.liveDependents.get("t-leaf-1")?.size ?? 0, 0);
});

for (const field of ["parentThreadId", "sourceThreadId", "lifecycleOwnerThreadId"] as const) {
  test(`A2 (graph): archived thread referencing archived t-root via ${field} is an internal node, not a root`, () => {
    const threads = [
      { id: "t-root", archivedAt: NOW - 25 * DAY, status: "idle" },
      { id: "t-leaf-1", [field]: "t-root", archivedAt: NOW - 20 * DAY, status: "idle" },
    ];

    const roots = findCandidateRoots(threads);
    assert.deepEqual(
      roots.map((r) => r.id),
      ["t-root"],
    );

    const graph = buildThreadGraph(threads);
    assert.equal(graph.rootIds.has("t-root"), true);
    assert.equal(graph.rootIds.has("t-leaf-1"), false);
    assert.equal(graph.archivedDependents.get("t-root")?.has("t-leaf-1"), true);
  });
}

for (const field of ["parentThreadId", "sourceThreadId", "lifecycleOwnerThreadId"] as const) {
  test(`A4 (graph): live thread referencing archived t-root via ${field} marks t-root with a retained dependent`, async () => {
    const threads = [
      { id: "t-root", archivedAt: NOW - 25 * DAY, status: "idle" },
      { id: "t-live", [field]: "t-root", archivedAt: null, status: "idle" },
    ];

    const graph = buildThreadGraph(threads);
    assert.equal(graph.liveDependents.get("t-root")?.has("t-live"), true);

    const visits: Array<{ id: string; hasRetainedDependent: boolean }> = [];
    await traverseArchivedGraphBottomUp(graph, (ctx) => {
      visits.push({ id: ctx.threadId, hasRetainedDependent: ctx.hasRetainedDependent });
      return "retained";
    });
    assert.deepEqual(visits, [{ id: "t-root", hasRetainedDependent: true }]);
  });
}

test("A6 (graph): cycle nodes get inCycle=true, upstream ancestor gets hasRetainedDependent=true, clean leaf is visited normally", async () => {
  const threads = [
    { id: "t-root", archivedAt: NOW - 30 * DAY, status: "idle" },
    { id: "t-a", parentThreadId: "t-b", archivedAt: NOW - 25 * DAY, status: "idle" },
    { id: "t-b", parentThreadId: "t-a", sourceThreadId: "t-root", archivedAt: NOW - 24 * DAY, status: "idle" },
    { id: "t-leaf-1", archivedAt: NOW - 20 * DAY, status: "idle" },
  ];

  const graph = buildThreadGraph(threads);
  assert.deepEqual(Array.from(graph.inCycle).sort(), ["t-a", "t-b"]);
  assert.deepEqual(Array.from(graph.blockedByCycle), ["t-root"]);

  const seen: Array<{ id: string; inCycle: boolean; hasRetainedDependent: boolean }> = [];
  await traverseArchivedGraphBottomUp(graph, (ctx) => {
    seen.push({
      id: ctx.threadId,
      inCycle: ctx.inCycle,
      hasRetainedDependent: ctx.hasRetainedDependent,
    });
    return ctx.inCycle || ctx.hasRetainedDependent ? "retained" : "removed";
  });

  assert.equal(seen.length, 4);
  assert.deepEqual(seen[0], { id: "t-leaf-1", inCycle: false, hasRetainedDependent: false });
  assert.deepEqual(seen.find((x) => x.id === "t-a"), {
    id: "t-a",
    inCycle: true,
    hasRetainedDependent: false,
  });
  assert.deepEqual(seen.find((x) => x.id === "t-b"), {
    id: "t-b",
    inCycle: true,
    hasRetainedDependent: false,
  });
  assert.deepEqual(seen.find((x) => x.id === "t-root"), {
    id: "t-root",
    inCycle: false,
    hasRetainedDependent: true,
  });
});

test("A7 (graph): node with two archived parents (parentThreadId + sourceThreadId) is visited once before both", async () => {
  const threads = [
    { id: "t-root", archivedAt: NOW - 30 * DAY, status: "idle" },
    { id: "t-src", archivedAt: NOW - 30 * DAY, status: "idle" },
    {
      id: "t-leaf-1",
      parentThreadId: "t-root",
      sourceThreadId: "t-src",
      archivedAt: NOW - 15 * DAY,
      status: "idle",
    },
  ];

  const graph = buildThreadGraph(threads);
  const order: string[] = [];
  await traverseArchivedGraphBottomUp(graph, (ctx) => {
    order.push(ctx.threadId);
    return "removed";
  });

  assert.deepEqual(order, ["t-leaf-1", "t-root", "t-src"]);
});

test("graph: self-reference is ignored and does not form a cycle", async () => {
  const threads = [
    { id: "t-self", parentThreadId: "t-self", archivedAt: NOW - 20 * DAY, status: "idle" },
  ];
  const graph = buildThreadGraph(threads);
  assert.equal(graph.inCycle.size, 0);
  assert.equal(graph.rootIds.has("t-self"), true);

  const visited: string[] = [];
  await traverseArchivedGraphBottomUp(graph, (ctx) => {
    assert.equal(ctx.inCycle, false);
    assert.equal(ctx.hasRetainedDependent, false);
    visited.push(ctx.threadId);
    return "removed";
  });
  assert.deepEqual(visited, ["t-self"]);
});

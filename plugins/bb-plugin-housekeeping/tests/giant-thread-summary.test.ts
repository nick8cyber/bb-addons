import assert from "node:assert/strict";
import test from "node:test";
import { generateGiantThreadSummary } from "../src/modules/giant-thread-summary.js";
import { MockThreadEventReader } from "../src/thread-events.js";

test("§12.5: giant-thread-summary safely prepares handoff markdown", async () => {
  const mockThread = {
    id: "thr-giant-coord",
    title: "Forensic Investigation Coordinator",
    projectId: "proj-important",
    status: "active",
    createdAt: "2026-11-20T10:00:00Z",
    updatedAt: "2026-11-28T18:00:00Z",
  };

  const eventReader = new MockThreadEventReader({ "thr-giant-coord": 32000 });

  const summary = await generateGiantThreadSummary("thr-giant-coord", {
    sdkThreads: {
      get: async () => mockThread,
      experimental_listDescendants: async () => ({ "thr-giant-coord": ["thr-sub1", "thr-sub2", "thr-sub3"] }),
    },
    eventReader,
  });

  assert.equal(summary.threadId, "thr-giant-coord");
  assert.equal(summary.title, "Forensic Investigation Coordinator");
  assert.equal(summary.eventCount, 32000);
  assert.equal(summary.descendantsCount, 3);
  assert.ok(summary.summaryMarkdown.includes("Giant Thread Handoff Summary"));
  assert.ok(summary.summaryMarkdown.includes("Safety Invariant"));
  assert.ok(summary.summaryMarkdown.includes("bb thread spawn --project proj-important"));
});

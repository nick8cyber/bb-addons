import assert from "node:assert/strict";
import { test } from "node:test";
import type { MemoryRecord } from "../src/memory-client.js";
import {
  scoreProposal,
  validateDrafts,
  validateThemes,
  type DreamTheme,
  type ProposalDraft,
  type ThreadDigestMeta,
} from "../src/proposals.js";
import type { DreamSignal } from "../src/scanner.js";

function makeMem(overrides: Partial<MemoryRecord>): MemoryRecord {
  return {
    id: "mem_example01",
    scope: "project",
    projectId: "proj_demo",
    name: "rule-one",
    summary: "Summary one",
    details: "Details one",
    kind: "fact",
    tags: ["ops"],
    importance: 50,
    pinned: false,
    sourceThreadId: null,
    writeReason: "test",
    version: 1,
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

test("D4 proposals: validateThemes drops unverified sources, normalizes paths, rejects duplicate & reserved themeId", () => {
  const ctx = {
    digestThreadIds: new Set(["thr_demo1"]),
    synthThreadId: "thr_syn",
    knowledgeRoots: ["/srv/knowledge-base"],
    includedKbDocs: new Set(["kb:/srv/knowledge-base/guide.md"]),
    includedContractPaths: new Set(["AGENTS.md"]),
  };

  const dupRes = validateThemes(
    [
      { themeId: "t1", title: "A", meaningSummary: "A", sourceThreadIds: [], sourceDocPaths: [] },
      { themeId: "t1", title: "B", meaningSummary: "B", sourceThreadIds: [], sourceDocPaths: [] },
    ],
    ctx,
  );
  assert.equal(dupRes.ok, false);
  if (!dupRes.ok) assert.equal(dupRes.error, "synth-schema-mismatch");

  const reservedRes = validateThemes(
    [
      {
        themeId: "role-pack-review-hints",
        title: "Reserved",
        meaningSummary: "Must fail",
        sourceThreadIds: [],
        sourceDocPaths: [],
      },
    ],
    ctx,
  );
  assert.equal(reservedRes.ok, false);
  if (!reservedRes.ok) assert.equal(reservedRes.error, "synth-schema-mismatch");

  const okRes = validateThemes(
    [
      {
        themeId: "theme-clean",
        title: "Cleanup",
        meaningSummary: "Reviewed old items",
        sourceThreadIds: ["thr_demo1", "thr_syn", "thr_unk"],
        sourceDocPaths: ["AGENTS.md", "0:guide.md", "nonexistent.md"],
      },
    ],
    ctx,
  );
  assert.equal(okRes.ok, true);
  if (okRes.ok) {
    assert.deepEqual(okRes.themes[0].sourceThreadIds, ["thr_demo1"]);
    assert.deepEqual(okRes.themes[0].sourceDocPaths, ["contract:AGENTS.md", "kb:/srv/knowledge-base/guide.md"]);
    assert.equal(okRes.droppedSources.length, 3);
  }
});

test("D4 proposals: split scoring control case (60-day old memory, minScore 55, model 60/50/40)", async () => {
  const now = 100 * 86_400_000;
  const sixtyDaysAgo = now - 60 * 86_400_000;

  const mem1 = makeMem({ id: "mem_example01", name: "old-a", updatedAt: sixtyDaysAgo });
  const mem2 = makeMem({ id: "mem_example02", name: "old-b", updatedAt: sixtyDaysAgo });
  const signals: DreamSignal[] = [
    {
      code: "memory.broken-path",
      scope: "memory",
      ref: "mem_example01",
      projectId: "proj_demo",
      detail: "missing path",
    },
  ];
  const themes: DreamTheme[] = [
    {
      themeId: "hygiene",
      title: "Hygiene",
      meaningSummary: "Hygiene pass",
      sourceThreadIds: [],
      sourceDocPaths: ["contract:AGENTS.md"],
    },
  ];

  // Control values directly via scoreProposal
  const modelSignals = { relevance: 60, consolidation: 50, richness: 40 };
  const resolveTs = (e: { type: string; ref: string }) =>
    e.type === "memory" ? sixtyDaysAgo : null;

  const sPrune = scoreProposal({
    kind: "memory.prune",
    modelSignals,
    evidenceRefs: [
      { type: "memory", ref: "mem_example01" },
      { type: "signal", ref: "memory.broken-path" },
    ],
    now,
    resolveRefTimestamp: resolveTs,
  });
  assert.equal(sPrune.frequency, 40);
  assert.equal(sPrune.diversity, 68);
  assert.equal(sPrune.recency, 100);
  assert.equal(sPrune.score, 60);

  const sUpdate = scoreProposal({
    kind: "memory.update",
    modelSignals,
    evidenceRefs: [
      { type: "memory", ref: "mem_example01" },
      { type: "file", ref: "contract:AGENTS.md" },
    ],
    now,
    resolveRefTimestamp: resolveTs,
  });
  assert.equal(sUpdate.score, 60);

  const sMerge = scoreProposal({
    kind: "memory.merge",
    modelSignals,
    evidenceRefs: [
      { type: "memory", ref: "mem_example01" },
      { type: "memory", ref: "mem_example02" },
    ],
    now,
    resolveRefTimestamp: resolveTs,
  });
  assert.equal(sMerge.frequency, 40);
  assert.equal(sMerge.diversity, 68);
  assert.equal(sMerge.recency, 70);
  assert.equal(sMerge.score, 56);

  // End-to-end validateDrafts with minScore 55 accepts all three and renders before_text/after_text
  const drafts: ProposalDraft[] = [
    {
      kind: "memory.prune",
      themeId: "hygiene",
      semanticTitle: "Prune broken path note",
      rationale: "Path no longer exists",
      signals: modelSignals,
      evidenceRefs: [
        { type: "memory", ref: "mem_example01" },
        { type: "signal", ref: "memory.broken-path" },
      ],
      memoryId: "mem_example01",
    },
    {
      kind: "memory.update",
      themeId: "hygiene",
      semanticTitle: "Align note with AGENTS.md",
      rationale: "Contract updated",
      signals: modelSignals,
      evidenceRefs: [
        { type: "memory", ref: "mem_example01" },
        { type: "file", ref: "AGENTS.md" },
      ],
      memoryId: "mem_example01",
      summary: "Aligned summary",
    },
    {
      kind: "memory.merge",
      themeId: "hygiene",
      semanticTitle: "Merge two old duplicates",
      rationale: "Same fact",
      signals: modelSignals,
      evidenceRefs: [
        { type: "memory", ref: "mem_example01" },
        { type: "memory", ref: "mem_example02" },
      ],
      keepId: "mem_example01",
      mergeIds: ["mem_example02"],
      summary: "Merged summary",
      details: "Merged details",
      tags: ["ops"],
    },
  ];

  const validated = await validateDrafts(drafts, {
    projectId: "proj_demo",
    themes,
    memories: [mem1, mem2],
    signals,
    knowledgeRoots: [],
    knowledgeFiles: [],
    includedKbDocs: new Set(),
    includedContractPaths: new Set(["AGENTS.md"]),
    digestThreads: new Map(),
    synthThreadId: "thr_syn",
    dreamsExportPath: "",
    minScore: 55,
    now,
  });

  assert.equal(validated.dropped.length, 0);
  assert.equal(validated.accepted.length, 3);
  assert.equal(validated.accepted[0].score, 60);
  assert.equal(validated.accepted[1].score, 60);
  assert.equal(validated.accepted[2].score, 56);

  // memory.merge before_text contains BOTH merged records separated by ---
  const mergeProp = validated.accepted[2];
  assert.ok(mergeProp.beforeText.includes("# old-a  (mem_example01, v1)"));
  assert.ok(mergeProp.beforeText.includes("\n---\n"));
  assert.ok(mergeProp.beforeText.includes("# old-b  (mem_example02, v1)"));
  assert.ok(mergeProp.afterText.includes("Merged summary"));
});

test("D4/D5 proposals: promote evidence rules, unknown-theme, and pinned protection", async () => {
  const now = 50 * 86_400_000;
  const pinnedMem = makeMem({ id: "mem_pinned", name: "pinned-rule", pinned: true, updatedAt: now });
  const normalMem = makeMem({ id: "mem_normal", name: "normal-rule", pinned: false, updatedAt: now });

  const digestThreads = new Map<string, ThreadDigestMeta>([
    ["thr_a", { id: "thr_a", createdAt: now - 1000, parentThreadId: null }],
    ["thr_child", { id: "thr_child", createdAt: now - 1000, parentThreadId: "thr_a" }],
    ["thr_b", { id: "thr_b", createdAt: now - 1000, parentThreadId: null }],
  ]);

  const themes: DreamTheme[] = [
    { themeId: "t1", title: "Theme", meaningSummary: "Summary", sourceThreadIds: ["thr_a", "thr_b"], sourceDocPaths: [] },
  ];

  const highSignals = { relevance: 90, consolidation: 80, richness: 80 };

  const drafts: ProposalDraft[] = [
    // Unknown theme -> dropped
    {
      kind: "memory.prune",
      themeId: "missing-theme",
      semanticTitle: "Unknown theme",
      rationale: "r",
      signals: highSignals,
      evidenceRefs: [{ type: "memory", ref: "mem_normal" }],
      memoryId: "mem_normal",
    },
    // promote with 1 thread -> promote-evidence
    {
      kind: "memory.promote",
      themeId: "t1",
      semanticTitle: "Promote 1 thread",
      rationale: "r",
      signals: highSignals,
      evidenceRefs: [{ type: "thread", ref: "thr_a" }],
      scope: "project",
      name: "new-one",
      summary: "s",
      details: "d",
      kindOf: "fact",
      tags: ["t"],
      importance: 70,
      reason: "test",
    },
    // promote with parent-child threads -> promote-evidence
    {
      kind: "memory.promote",
      themeId: "t1",
      semanticTitle: "Promote parent-child",
      rationale: "r",
      signals: highSignals,
      evidenceRefs: [
        { type: "thread", ref: "thr_a" },
        { type: "thread", ref: "thr_child" },
      ],
      scope: "project",
      name: "new-two",
      summary: "s",
      details: "d",
      kindOf: "fact",
      tags: ["t"],
      importance: 70,
      reason: "test",
    },
    // promote with 2 independent threads -> accepted
    {
      kind: "memory.promote",
      themeId: "t1",
      semanticTitle: "Promote independent",
      rationale: "r",
      signals: highSignals,
      evidenceRefs: [
        { type: "thread", ref: "thr_a" },
        { type: "thread", ref: "thr_b" },
      ],
      scope: "project",
      name: "new-valid",
      summary: "s",
      details: "d",
      kindOf: "fact",
      tags: ["t"],
      importance: 70,
      reason: "test",
    },
    // pinned prune without broken-path or contract -> dropped (pinned-protected)
    {
      kind: "memory.prune",
      themeId: "t1",
      semanticTitle: "Prune pinned",
      rationale: "r",
      signals: highSignals,
      evidenceRefs: [{ type: "memory", ref: "mem_pinned" }],
      memoryId: "mem_pinned",
    },
    // pinned in mergeIds -> dropped (pinned-protected)
    {
      kind: "memory.merge",
      themeId: "t1",
      semanticTitle: "Merge pinned away",
      rationale: "r",
      signals: highSignals,
      evidenceRefs: [{ type: "memory", ref: "mem_normal" }],
      keepId: "mem_normal",
      mergeIds: ["mem_pinned"],
      summary: "s",
      details: "d",
      tags: ["ops"],
    },
    // pinned update -> converted to pinned.conflict preserving themeId & semanticTitle
    {
      kind: "memory.update",
      themeId: "t1",
      semanticTitle: "Update pinned rule",
      rationale: "Needs owner confirmation",
      signals: highSignals,
      evidenceRefs: [{ type: "memory", ref: "mem_pinned" }],
      memoryId: "mem_pinned",
      summary: "Proposed update",
    },
  ];

  const res = await validateDrafts(drafts, {
    projectId: "proj_demo",
    themes,
    memories: [pinnedMem, normalMem],
    signals: [],
    knowledgeRoots: [],
    knowledgeFiles: [],
    includedKbDocs: new Set(),
    includedContractPaths: new Set(),
    digestThreads,
    synthThreadId: "thr_syn",
    dreamsExportPath: "",
    minScore: 55,
    now,
  });

  assert.deepEqual(
    res.dropped.map((d) => d.reason),
    ["unknown-theme", "promote-evidence", "promote-evidence", "pinned-protected", "pinned-protected"],
  );
  assert.equal(res.accepted.length, 2);
  assert.equal(res.accepted[0].kind, "memory.promote");
  assert.equal(res.accepted[1].kind, "pinned.conflict");
  assert.equal(res.accepted[1].themeId, "t1");
  assert.equal(res.accepted[1].semanticTitle, "Update pinned rule");
});

test("D4/D5 proposals: unverified contract: file refs are stripped (no pinned bypass, no recency boost)", async () => {
  const now = 100 * 86_400_000;
  const sixtyDaysAgo = now - 60 * 86_400_000;
  const pinnedMem = makeMem({ id: "mem_pinned", name: "pinned-rule", pinned: true, updatedAt: sixtyDaysAgo });
  const oldMem = makeMem({ id: "mem_old", name: "old-rule", pinned: false, updatedAt: sixtyDaysAgo });

  const themes: DreamTheme[] = [
    { themeId: "t1", title: "Theme", meaningSummary: "Summary", sourceThreadIds: [], sourceDocPaths: [] },
  ];

  const modelSignals = { relevance: 60, consolidation: 50, richness: 40 };

  const drafts: ProposalDraft[] = [
    // 1. Pinned prune with fabricated contract:fake.md alongside memory ref -> stripped, then dropped as pinned-protected
    {
      kind: "memory.prune",
      themeId: "t1",
      semanticTitle: "Try to bypass pinned with fake contract",
      rationale: "Injected contract ref",
      signals: { relevance: 95, consolidation: 95, richness: 95 },
      evidenceRefs: [
        { type: "memory", ref: "mem_pinned" },
        { type: "file", ref: "contract:fake.md" },
      ],
      memoryId: "mem_pinned",
    },
    // 2. Pinned prune with contract:AGENTS.md when AGENTS.md was NOT in includedContractPaths -> dropped as pinned-protected
    {
      kind: "memory.prune",
      themeId: "t1",
      semanticTitle: "Try to bypass pinned with unincluded AGENTS.md",
      rationale: "Not in prompt",
      signals: { relevance: 95, consolidation: 95, richness: 95 },
      evidenceRefs: [
        { type: "memory", ref: "mem_pinned" },
        { type: "file", ref: "contract:AGENTS.md" },
      ],
      memoryId: "mem_pinned",
    },
    // 3. Draft whose ONLY evidenceRef is an unverified file ref -> dropped as invalid-evidence
    {
      kind: "memory.prune",
      themeId: "t1",
      semanticTitle: "Only fake file evidence",
      rationale: "No valid refs left",
      signals: { relevance: 95, consolidation: 95, richness: 95 },
      evidenceRefs: [{ type: "file", ref: "contract:fake.md" }],
      memoryId: "mem_old",
    },
    // 4. Non-pinned update with fabricated contract:fake.md -> stripped, recency stays HYGIENE_RECENCY_BASE (70), not 100
    {
      kind: "memory.update",
      themeId: "t1",
      semanticTitle: "Update with fake contract ref",
      rationale: "Should not get recency=100",
      signals: modelSignals,
      evidenceRefs: [
        { type: "memory", ref: "mem_old" },
        { type: "file", ref: "contract:fake.md" },
      ],
      memoryId: "mem_old",
      summary: "Updated summary",
    },
  ];

  // With minScore=55, draft #4 drops below threshold because fake contract ref is stripped
  // (frequency=20, diversity=34, recency=70 -> score=46 < 55 instead of 60)
  const strictRes = await validateDrafts(drafts, {
    projectId: "proj_demo",
    themes,
    memories: [pinnedMem, oldMem],
    signals: [],
    knowledgeRoots: [],
    knowledgeFiles: [],
    includedKbDocs: new Set(),
    includedContractPaths: new Set(),
    digestThreads: new Map(),
    synthThreadId: "thr_syn",
    dreamsExportPath: "",
    minScore: 55,
    now,
  });

  assert.equal(strictRes.accepted.length, 0);
  assert.deepEqual(
    strictRes.dropped.map((d) => d.reason),
    ["pinned-protected", "pinned-protected", "invalid-evidence", "below-threshold"],
  );

  // With minScore=40, draft #4 is accepted with recency=70 (not 100) and stripped evidenceRefs
  const relaxedRes = await validateDrafts([drafts[3]], {
    projectId: "proj_demo",
    themes,
    memories: [pinnedMem, oldMem],
    signals: [],
    knowledgeRoots: [],
    knowledgeFiles: [],
    includedKbDocs: new Set(),
    includedContractPaths: new Set(),
    digestThreads: new Map(),
    synthThreadId: "thr_syn",
    dreamsExportPath: "",
    minScore: 40,
    now,
  });

  assert.equal(relaxedRes.accepted.length, 1);
  assert.equal(relaxedRes.accepted[0].signals.recency, 70);
  assert.equal(relaxedRes.accepted[0].signals.frequency, 20);
  assert.equal(relaxedRes.accepted[0].signals.diversity, 34);
  assert.equal(relaxedRes.accepted[0].score, 46);
  assert.deepEqual(relaxedRes.accepted[0].evidenceRefs, [{ type: "memory", ref: "mem_old" }]);
});

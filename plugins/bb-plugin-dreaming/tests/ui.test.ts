import assert from "node:assert/strict";
import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { test } from "node:test";
import appEntry, { DreamingPanel, DreamingSettings, usePendingBadge } from "../app.js";
import { dreamingRpc } from "../src/rpc.js";
import { DiaryBackupsTab } from "../src/ui/DiaryBackupsTab.js";
import { DreamingInspector } from "../src/ui/DreamingInspector.js";
import {
  buildBadgeFromPendingCount,
  groupProposalsByTheme,
  resolveProposalDiffPath,
  type ProposalDetail,
  type ProposalSummary,
  type RunSummary,
} from "../src/ui/helpers.js";
import { ProjectsGatesTab } from "../src/ui/ProjectsGatesTab.js";

interface MockRuntimeState {
  queries: Array<{ method: string; input: unknown; enabled?: boolean }>;
  mutations: Array<{ method: string; input: unknown }>;
  refreshCalls: number;
  navThreads: string[];
  navFilePreviews: unknown[];
  clipboardWrites: unknown[];
  diffProps: Array<{ patch: string; path: string; view?: string }>;
  pickerProps: Array<{
    value: { providerId: string; model: string; reasoningLevel: string; serviceTier?: string };
    onChange: (next: {
      providerId: string;
      model: string;
      reasoningLevel: string;
      serviceTier?: string;
    }) => void;
    disabled?: boolean;
  }>;
  sdkProjectListCalls: number;
  queryHandlers: Record<string, (input: unknown) => unknown>;
  mutationHandlers: Record<string, (input: unknown) => unknown | Promise<unknown>>;
}

function createMockRuntime(
  queryHandlers: Record<string, (input: unknown) => unknown>,
  mutationHandlers: Record<string, (input: unknown) => unknown | Promise<unknown>> = {},
): MockRuntimeState {
  const state: MockRuntimeState = {
    queries: [],
    mutations: [],
    refreshCalls: 0,
    navThreads: [],
    navFilePreviews: [],
    clipboardWrites: [],
    diffProps: [],
    pickerProps: [],
    sdkProjectListCalls: 0,
    queryHandlers,
    mutationHandlers,
  };

  const pluginSdkApp = {
    definePluginApp(setup: (app: unknown) => void) {
      return setup;
    },
    useRpc() {
      throw new Error("DIRECT useRpc() IS FORBIDDEN IN DREAMING UI (§14.1)");
    },
    experimental_useRpcQuery(opts: {
      contract: unknown;
      method: string;
      input: unknown;
      enabled?: boolean;
    }) {
      assert.equal(opts.contract, dreamingRpc, "Query must pass dreamingRpc contract");
      state.queries.push({ method: opts.method, input: opts.input, enabled: opts.enabled });
      if (opts.enabled === false) {
        return { data: undefined, error: null, isLoading: false, isFetching: false, refetch: async () => {} };
      }
      const handler = state.queryHandlers[opts.method];
      const data = handler ? handler(opts.input) : undefined;
      return {
        data,
        error: null,
        isLoading: false,
        isFetching: false,
        refetch: async () => {},
      };
    },
    experimental_useRpcMutation(opts: { contract: unknown; method: string }) {
      assert.equal(opts.contract, dreamingRpc, "Mutation must pass dreamingRpc contract");
      return {
        mutate: async (input: unknown) => {
          state.mutations.push({ method: opts.method, input });
          const handler = state.mutationHandlers[opts.method];
          return handler ? await handler(input) : {};
        },
        isPending: false,
        pendingInputs: [],
        error: null,
        reset: () => {},
      };
    },
    experimental_useRpcRefresh() {
      return {
        refresh: () => {
          state.refreshCalls++;
        },
        isRefreshing: false,
      };
    },
    useSdk() {
      return {
        projects: {
          async list() {
            state.sdkProjectListCalls++;
            return [
              {
                id: "proj_demo",
                name: "Demo Project",
                sources: [{ hostId: "host_demo", isDefault: true, path: "/srv/demo" }],
              },
            ];
          },
        },
      };
    },
    useBbNavigate() {
      return {
        toThread(threadId: string) {
          state.navThreads.push(threadId);
        },
        toProject() {},
        toPluginPanel() {},
        toCompose() {},
        openUrl() {
          return true;
        },
        experimental_openFilePreview(options: unknown) {
          state.navFilePreviews.push(options);
          return true;
        },
        experimental_openFileExternally() {
          return true;
        },
        async experimental_openTerminal() {
          return true;
        },
      };
    },
    experimental_copyToClipboard(content: unknown) {
      state.clipboardWrites.push(content);
      return Promise.resolve();
    },
    experimental_Diff(props: { patch: string; path: string; view?: string }) {
      state.diffProps.push(props);
      return createElement("div", { "data-mock-diff": props.path }, props.patch);
    },
    experimental_ProviderModelPicker(props: {
      value: { providerId: string; model: string; reasoningLevel: string; serviceTier?: string };
      onChange: (next: {
        providerId: string;
        model: string;
        reasoningLevel: string;
        serviceTier?: string;
      }) => void;
      disabled?: boolean;
    }) {
      state.pickerProps.push(props);
      return createElement(
        "div",
        { "data-mock-picker": `${props.value.providerId}/${props.value.model}` },
        `${props.value.providerId}/${props.value.model}/${props.value.reasoningLevel}/${props.value.serviceTier ?? ""}`,
      );
    },
  };

  (globalThis as unknown as { __bbPluginRuntime?: unknown }).__bbPluginRuntime = {
    react: React,
    pluginSdkApp,
  };

  return state;
}

function renderAndCapture(element: React.ReactElement): {
  html: string;
  byTestId: Map<string, Record<string, unknown>>;
} {
  const byTestId = new Map<string, Record<string, unknown>>();
  (globalThis as unknown as { __dreamingOnJsx?: unknown }).__dreamingOnJsx = (
    _type: unknown,
    props: Record<string, unknown> | null,
  ) => {
    if (props && typeof props["data-testid"] === "string") {
      byTestId.set(props["data-testid"], props);
    }
  };
  try {
    const html = renderToStaticMarkup(element);
    return { html, byTestId };
  } finally {
    delete (globalThis as unknown as { __dreamingOnJsx?: unknown }).__dreamingOnJsx;
  }
}

test("D7/D8 app.tsx slot registration: navPanel (BB Dreaming, Moon, usePendingBadge) and settingsSection (DreamingSettings)", () => {
  createMockRuntime({});
  const navPanels: Array<Record<string, unknown>> = [];
  const settingsSections: Array<Record<string, unknown>> = [];

  const entry = appEntry as unknown as {
    __bbPluginApp: boolean;
    setup: (app: {
      slots: {
        navPanel: (reg: Record<string, unknown>) => void;
        settingsSection: (reg: Record<string, unknown>) => void;
      };
    }) => void;
  };

  assert.equal(entry.__bbPluginApp, true);
  entry.setup({
    slots: {
      navPanel(reg) {
        navPanels.push(reg);
      },
      settingsSection(reg) {
        settingsSections.push(reg);
      },
    },
  });

  assert.equal(navPanels.length, 1);
  assert.equal(navPanels[0].id, "dreaming");
  assert.equal(navPanels[0].title, "BB Dreaming");
  assert.equal(navPanels[0].icon, "Moon");
  assert.equal(navPanels[0].path, "dreaming");
  assert.equal(navPanels[0].component, DreamingPanel);
  assert.equal(navPanels[0].experimental_useBadge, usePendingBadge);

  assert.equal(settingsSections.length, 1);
  assert.equal(settingsSections[0].id, "dreaming-model");
  assert.equal(settingsSections[0].title, "Модель синтеза");
  assert.equal(settingsSections[0].component, DreamingSettings);
});

test("D7 usePendingBadge: strictly counts pending (null when pending===0 even if auto_applied exist)", () => {
  // Pure helper check
  assert.equal(buildBadgeFromPendingCount(undefined), null);
  assert.equal(buildBadgeFromPendingCount({ pending: 0, pinnedConflicts: 0 }), null);
  assert.deepEqual(buildBadgeFromPendingCount({ pending: 3, pinnedConflicts: 0 }), {
    count: 3,
    tone: "neutral",
    label: "3 предложений Dreaming",
  });
  assert.deepEqual(buildBadgeFromPendingCount({ pending: 2, pinnedConflicts: 1 }), {
    count: 2,
    tone: "warning",
    label: "2 предложений Dreaming",
  });

  // Hook execution via React render: pending === 0 (auto_applied exist in status, not in pendingCount) -> null
  let badgeResult: unknown = "unset";
  function BadgeProbe() {
    badgeResult = usePendingBadge();
    return createElement("div");
  }

  const rtZero = createMockRuntime({
    pendingCount: () => ({ pending: 0, pinnedConflicts: 0 }),
  });
  renderToStaticMarkup(createElement(BadgeProbe));
  assert.equal(badgeResult, null, "Badge must be null when pending === 0");
  assert.equal(rtZero.queries.length, 1);
  assert.equal(rtZero.queries[0].method, "pendingCount");

  // Hook execution when pending > 0 -> returns badge object
  createMockRuntime({
    pendingCount: () => ({ pending: 4, pinnedConflicts: 1 }),
  });
  renderToStaticMarkup(createElement(BadgeProbe));
  assert.deepEqual(badgeResult, {
    count: 4,
    tone: "warning",
    label: "4 предложений Dreaming",
  });
});

test("D7 DreamingInspector: runs newest-first, themes + confirmed-unchanged + Unthemed, all statuses, 6 signals, experimental_Diff, Undo/Apply/Reject/ApplyAll/UndoRun/PinnedDialog, pendingOnly filter", async () => {
  const run2: RunSummary = {
    id: 20,
    projectId: "proj_demo",
    runTrigger: "manual",
    mode: "full",
    status: "succeeded",
    skipReason: null,
    applyMode: "smart-auto",
    themes: [
      {
        themeId: "memory-hygiene",
        title: "Слияние дублей памяти",
        meaningSummary: "Объединили дублирующиеся правила деплоя.",
        sourceThreadIds: ["thr_demo1"],
        sourceDocPaths: ["kb:/srv/knowledge-base/deploy.md", "contract:AGENTS.md"],
      },
      {
        themeId: "confirmed-theme",
        title: "Проверка политик CI",
        meaningSummary: "Все правила актуальны, правки не требуются.",
        sourceThreadIds: [],
        sourceDocPaths: [],
      },
    ],
    signalCount: 4,
    newThreadCount: 3,
    synthThreadId: "thr_synth_20",
    synthProviderId: "agy",
    synthModel: "gemini-4-neon",
    synthPermissionMode: "accept-edits",
    promptTokensEst: 12000,
    proposalCount: 4,
    autoAppliedCount: 1,
    droppedCount: 1,
    error: null,
    startedAt: 1_766_000_000_000,
    finishedAt: 1_766_000_060_000,
  };

  const run1: RunSummary = {
    ...run2,
    id: 10,
    themes: [],
    proposalCount: 0,
    autoAppliedCount: 0,
    startedAt: 1_765_900_000_000,
    finishedAt: 1_765_900_010_000,
  };

  const proposals: ProposalSummary[] = [
    {
      id: 101,
      runId: 20,
      projectId: "proj_demo",
      kind: "memory.merge",
      status: "auto_applied",
      semanticTitle: "Объединить дубли правил деплоя",
      themeId: "memory-hygiene",
      rationale: "Две записи памяти описывали одно правило деплоя.",
      signals: { relevance: 85, frequency: 40, diversity: 68, recency: 100, consolidation: 80, richness: 70 },
      score: 74,
      evidenceRefs: [
        { type: "thread", ref: "thr_demo1", quote: "Правило деплоя едино" },
        { type: "file", ref: "contract:AGENTS.md", quote: "Деплой только через CI" },
      ],
      fingerprint: "fp-101",
      error: null,
      createdAt: 1_766_000_010_000,
      decidedAt: 1_766_000_020_000,
      undoneAt: null,
    },
    {
      id: 102,
      runId: 20,
      projectId: "proj_demo",
      kind: "kb.patch",
      status: "pending",
      semanticTitle: "Обновить ссылку в базе знаний",
      themeId: "memory-hygiene",
      rationale: "Старая ссылка в deploy.md битая.",
      signals: { relevance: 75, frequency: 40, diversity: 68, recency: 100, consolidation: 60, richness: 50 },
      score: 66,
      evidenceRefs: [{ type: "file", ref: "kb:/srv/knowledge-base/deploy.md", quote: "broken link" }],
      fingerprint: "fp-102",
      error: null,
      createdAt: 1_766_000_011_000,
      decidedAt: null,
      undoneAt: null,
    },
    {
      id: 103,
      runId: 20,
      projectId: "proj_demo",
      kind: "pinned.conflict",
      status: "pending",
      semanticTitle: "Закреплённое правило противоречит контракту",
      themeId: "missing-theme-id", // must land in "Без темы"!
      rationale: "Закреплённая запись ссылается на удалённый путь.",
      signals: { relevance: 90, frequency: 40, diversity: 68, recency: 100, consolidation: 70, richness: 60 },
      score: 72,
      evidenceRefs: [{ type: "memory", ref: "mem_pin1" }],
      fingerprint: "fp-103",
      error: null,
      createdAt: 1_766_000_012_000,
      decidedAt: null,
      undoneAt: null,
    },
    {
      id: 104,
      runId: 20,
      projectId: "proj_demo",
      kind: "memory.update",
      status: "applied",
      semanticTitle: "Уточнить дату миграции",
      themeId: "memory-hygiene",
      rationale: "Относительная дата «вчера» заменена на точную.",
      signals: { relevance: 65, frequency: 20, diversity: 34, recency: 100, consolidation: 50, richness: 40 },
      score: 57,
      evidenceRefs: [{ type: "signal", ref: "memory.stale-relative-date" }],
      fingerprint: "fp-104",
      error: null,
      createdAt: 1_766_000_013_000,
      decidedAt: 1_766_000_030_000,
      undoneAt: null,
    },
  ];

  const mergeDetail: ProposalDetail = {
    ...proposals[0],
    payloadJson: JSON.stringify({ keepId: "mem_1", mergeIds: ["mem_2"] }),
    beforeJson: JSON.stringify({ keep: { id: "mem_1", name: "deploy-rule" }, merge: [{ id: "mem_2", name: "deploy-dup" }] }),
    afterJson: JSON.stringify({ keep: { id: "mem_1", name: "deploy-rule" } }),
    beforeText: "# deploy-rule  (mem_1, v1)\nold1\n---\n# deploy-dup  (mem_2, v1)\nold2",
    afterText: "# deploy-rule  (mem_1, v2)\nmerged",
    unifiedPatch: "--- a/memory/deploy-rule.md\n+++ b/memory/deploy-rule.md\n@@ -1,5 +1,2 @@\n-# deploy-rule  (mem_1, v1)\n-old1\n----\n-# deploy-dup  (mem_2, v1)\n-old2\n+# deploy-rule  (mem_1, v2)\n+merged\n",
  };

  const kbDetail: ProposalDetail = {
    ...proposals[1],
    payloadJson: JSON.stringify({ rootPath: "/srv/knowledge-base", relPath: "ops/deploy.md", mode: "edit" }),
    beforeJson: JSON.stringify({ content: "old" }),
    afterJson: JSON.stringify({ content: "new" }),
    beforeText: "old",
    afterText: "new",
    unifiedPatch: "--- a/ops/deploy.md\n+++ b/ops/deploy.md\n@@ -1,1 +1,1 @@\n-old\n+new\n",
  };

  const pinnedDetail: ProposalDetail = {
    ...proposals[2],
    payloadJson: JSON.stringify({
      memoryId: "mem_pin1",
      expectedVersion: 1,
      conflictType: "contract-contradiction",
      contractRef: "contract:AGENTS.md",
      suggested: { summary: "Updated pinned summary" },
    }),
    beforeJson: JSON.stringify({ id: "mem_pin1", name: "pinned-policy", pinned: true }),
    afterJson: JSON.stringify({ id: "mem_pin1", name: "pinned-policy", pinned: true }),
    beforeText: "# pinned-policy  (mem_pin1, v1)\nOld pinned text",
    afterText: "# pinned-policy  (mem_pin1, v1)\nUpdated pinned summary",
    unifiedPatch: "--- a/memory/pinned-policy.md\n+++ b/memory/pinned-policy.md\n@@ -1,2 +1,2 @@\n # pinned-policy  (mem_pin1, v1)\n-Old pinned text\n+Updated pinned summary\n",
  };

  assert.equal(resolveProposalDiffPath(mergeDetail), "memory/deploy-rule.md");
  assert.equal(resolveProposalDiffPath(kbDetail), "ops/deploy.md");
  assert.equal(resolveProposalDiffPath(pinnedDetail), "memory/pinned-policy.md");

  const rt = createMockRuntime(
    {
      listRuns: () => ({ runs: [run2, run1] }),
      getRun: (input) => {
        const { runId } = input as { runId: number };
        if (runId === 20) return { run: run2, proposals };
        return { run: run1, proposals: [] };
      },
      getProposal: (input) => {
        const { id } = input as { id: number };
        if (id === 101) return { proposal: mergeDetail };
        if (id === 102) return { proposal: kbDetail };
        if (id === 103) return { proposal: pinnedDetail };
        return { proposal: null };
      },
    },
    {
      applyProposal: (input) => {
        const { id } = input as { id: number; allowPinned?: boolean };
        return { id, outcome: "applied" };
      },
      rejectProposal: (input) => {
        const { id } = input as { id: number };
        return { id, outcome: "rejected" };
      },
      applyAll: () => ({
        results: [
          { id: 102, outcome: "applied" },
          { id: 103, outcome: "skipped:pinned" },
        ],
      }),
      undo: (input) => {
        const inp = input as { proposalId?: number; runId?: number };
        if (inp.runId) {
          return {
            runId: inp.runId,
            outcome: "partial",
            results: [
              { id: 104, outcome: "undone" },
              { id: 101, outcome: "undo-conflict", error: "undo-conflict" },
            ],
          };
        }
        if (inp.proposalId === 101) {
          return { id: 101, outcome: "undo-conflict", error: "undo-conflict" };
        }
        return { id: inp.proposalId ?? 0, outcome: "backup-expired", error: "backup-expired" };
      },
    },
  );

  // 1. Render expanded run #20 with diffs expanded for merge (101) and kb.patch (102), plus undo-run & pinned dialogs
  const { html, byTestId } = renderAndCapture(
    createElement(DreamingInspector, {
      projects: [{ id: "proj_demo", name: "Demo Project", defaultHostId: "host_demo", defaultSourcePath: "/srv/demo" }],
      initialExpandedRunId: 20,
      initialExpandedProposalIds: new Set([101, 102]),
      initialConfirmUndoRunId: 20,
      initialPinnedProposalId: 103,
    }),
  );

  // Runs ordered newest-first (run 20 before run 10)
  assert.ok(html.indexOf("run-item-20") < html.indexOf("run-item-10"), "Runs must be newest-first");
  // Header shows apply_mode, counts, and Undo Run button
  assert.ok(html.includes("smart-auto"));
  assert.ok(html.includes("Откатить весь сон (2)"));
  // Theme with 0 proposals displays "подтверждено без изменений"
  assert.ok(html.includes("подтверждено без изменений"));
  assert.ok(byTestId.has("theme-confirmed-unchanged-confirmed-theme"));
  // Proposal with missing theme_id lands in "Без темы"
  assert.ok(html.includes("Без темы"));
  assert.ok(byTestId.has("theme-group-20-__unthemed__"));
  // All statuses & 6 signals rendered
  assert.ok(html.includes("применено автоматически"));
  assert.ok(html.includes("ждёт решения"));
  assert.ok(html.includes("применено"));
  assert.ok(html.includes("Релевантность: 85"));
  assert.ok(html.includes("Консолидация: 80"));
  // Individual Undo button present on BOTH auto_applied (#101) and applied (#104) cards
  assert.ok(byTestId.has("btn-undo-101"));
  assert.ok(byTestId.has("btn-undo-104"));
  // Apply & Reject buttons present on pending cards (#102, #103)
  assert.ok(byTestId.has("btn-apply-102"));
  assert.ok(byTestId.has("btn-reject-102"));
  assert.ok(byTestId.has("btn-apply-103"));
  // experimental_Diff received unifiedPatch + path for both memory.merge and kb.patch
  const mergeDiff = rt.diffProps.find((d) => d.path === "memory/deploy-rule.md");
  assert.ok(mergeDiff, "Expected experimental_Diff for memory.merge");
  assert.ok(mergeDiff.patch.includes("deploy-dup"), "memory.merge diff must include all merged records");
  const kbDiff = rt.diffProps.find((d) => d.path === "ops/deploy.md");
  assert.ok(kbDiff, "Expected experimental_Diff for kb.patch");
  assert.ok(kbDiff.patch.includes("-old") && kbDiff.patch.includes("+new"));
  // Pinned conflict dialog renders pinned record text and conflict type
  assert.ok(byTestId.has("pinned-conflict-dialog-103"));
  assert.ok(html.includes("contract-contradiction"));
  assert.ok(html.includes("Old pinned text"));

  // 2. Exercise real click handlers on buttons and links!
  await (byTestId.get("btn-apply-102")!.onClick as () => Promise<void>)();
  await (byTestId.get("btn-reject-102")!.onClick as () => Promise<void>)();
  await (byTestId.get("btn-undo-101")!.onClick as () => Promise<void>)();
  await (byTestId.get("btn-undo-104")!.onClick as () => Promise<void>)();
  await (byTestId.get("undo-run-confirm-20")!.onClick as () => Promise<void>)();
  await (byTestId.get("pinned-dialog-confirm-103")!.onClick as () => Promise<void>)();
  await (byTestId.get("btn-apply-all")!.onClick as () => Promise<void>)();
  (byTestId.get("btn-refresh-inspector")!.onClick as () => void)();
  (byTestId.get("theme-thread-memory-hygiene-thr_demo1")!.onClick as () => void)();
  (byTestId.get("theme-doc-memory-hygiene-0")!.onClick as () => void)();
  (byTestId.get("evidence-thread-101-thr_demo1")!.onClick as () => void)();

  assert.deepEqual(rt.mutations, [
    { method: "applyProposal", input: { id: 102 } },
    { method: "rejectProposal", input: { id: 102 } },
    { method: "undo", input: { proposalId: 101 } },
    { method: "undo", input: { proposalId: 104 } },
    { method: "undo", input: { runId: 20 } },
    { method: "applyProposal", input: { id: 103, allowPinned: true } },
    { method: "applyAll", input: null },
  ]);
  assert.equal(rt.refreshCalls, 1);
  assert.deepEqual(rt.navThreads, ["thr_demo1", "thr_demo1"]);
  assert.equal(rt.navFilePreviews.length, 1);

  // 3. Filter "Только ждущие решения" (pendingOnly: true) leaves ONLY pending proposals (#102, #103)
  const filteredGroups = groupProposalsByTheme(run2.themes, proposals, { pendingOnly: true });
  const filteredIds = filteredGroups.flatMap((g) => g.proposals.map((p) => p.id));
  assert.deepEqual(filteredIds, [102, 103]);

  const { byTestId: pendingOnlyIds } = renderAndCapture(
    createElement(DreamingInspector, {
      initialExpandedRunId: 20,
      initialPendingOnly: true,
    }),
  );
  assert.equal(pendingOnlyIds.has("proposal-card-101"), false);
  assert.equal(pendingOnlyIds.has("proposal-card-104"), false);
  assert.equal(pendingOnlyIds.has("proposal-card-102"), true);
  assert.equal(pendingOnlyIds.has("proposal-card-103"), true);
});

test("D8 Projects & Gates, Diary & Backups, and DreamingSettings (experimental_ProviderModelPicker -> setSynthModel)", async () => {
  const rt = createMockRuntime(
    {
      getStatus: () => ({
        settings: {
          scheduleEnabled: false,
          applyMode: "smart-auto",
          projectIds: [],
          knowledgeRoots: [],
          dreamsExportPath: "",
          synthProviderId: "agy",
          synthModel: "gemini-4-neon",
          synthReasoningLevel: "high",
          synthServiceTier: "default",
          synthTimeoutMinutes: 30,
          promptBudgetTokens: 900000,
          minScore: 55,
          timeGateHours: 48,
          activityMinThreads: 5,
          activityMinDays: 2,
          quietMinutes: 30,
          windowStart: "02:00",
          windowEnd: "06:00",
          scanClaudeMemory: false,
          claudeMemoryRoots: [],
        },
        lastRun: null,
        counts: { pending: 1, auto_applied: 2, applied: 0, rejected: 0, undone: 0, stale: 0, failed: 0 },
        running: false,
        runningRunId: null,
      }),
      getGates: () => ({
        time: { open: true, lastSuccessAt: null, hoursSince: null },
        activity: { open: true, newThreads: 7, distinctDays: 3 },
        quiet: { open: false, inWindow: false, runningThreads: 1, lastActivityAt: 1_766_000_000_000 },
        open: false,
      }),
      listRuns: () => ({
        runs: [
          {
            id: 5,
            projectId: "proj_demo",
            runTrigger: "manual",
            mode: "scan-only",
            status: "succeeded",
            skipReason: null,
            applyMode: "smart-auto",
            themes: [],
            signalCount: 3,
            newThreadCount: 2,
            synthThreadId: null,
            synthProviderId: null,
            synthModel: null,
            synthPermissionMode: null,
            promptTokensEst: null,
            proposalCount: 0,
            autoAppliedCount: 0,
            droppedCount: 0,
            error: null,
            startedAt: 1_766_000_000_000,
            finishedAt: 1_766_000_005_000,
          },
        ],
      }),
      listDiary: () => ({
        entries: [
          {
            id: 1,
            runId: 5,
            proposalId: null,
            event: "scan-finished",
            level: "info",
            message: "Stage 1 scan found 3 signals",
            dataJson: "{}",
            createdAt: 1_766_000_001_000,
          },
        ],
      }),
      listBackups: () => ({
        backups: [
          {
            id: 11,
            proposalId: 101,
            runId: 20,
            step: 1,
            targetKind: "memory",
            targetRef: "mem_example01",
            op: "update",
            beforeSha256: null,
            afterSha256: null,
            restoredRef: null,
            createdAt: 1_766_000_010_000,
            restoredAt: null,
          },
        ],
      }),
    },
    {
      startRun: (input) => {
        const { scanOnly } = input as { projectId: string; scanOnly?: boolean };
        return { runId: scanOnly ? 6 : 7, status: scanOnly ? "succeeded" : "running" };
      },
      setSynthModel: (input) => {
        const v = input as { providerId: string; model: string; reasoningLevel: string; serviceTier?: string };
        return {
          providerId: v.providerId,
          model: v.model,
          reasoningLevel: v.reasoningLevel,
          serviceTier: v.serviceTier ?? "default",
        };
      },
    },
  );

  // 1. Projects & Gates tab
  const projRender = renderAndCapture(
    createElement(ProjectsGatesTab, {
      projects: [{ id: "proj_demo", name: "Demo Project", defaultHostId: "host_demo", defaultSourcePath: "/srv/demo" }],
    }),
  );
  assert.ok(projRender.html.includes("Demo Project"));
  assert.ok(projRender.html.includes("Гейты закрыты"));
  assert.ok(projRender.html.includes("Новых тредов: 7"));
  assert.ok(projRender.html.includes("Последний прогон: #5"));

  await (projRender.byTestId.get("btn-scan-proj_demo")!.onClick as () => Promise<void>)();
  await (projRender.byTestId.get("btn-run-proj_demo")!.onClick as () => Promise<void>)();

  assert.deepEqual(rt.mutations.slice(0, 2), [
    { method: "startRun", input: { projectId: "proj_demo", scanOnly: true } },
    { method: "startRun", input: { projectId: "proj_demo", scanOnly: false } },
  ]);

  // 2. Diary & Backups tab
  const diaryRender = renderAndCapture(createElement(DiaryBackupsTab));
  assert.ok(diaryRender.html.includes("scan-finished"));
  assert.ok(diaryRender.html.includes("Stage 1 scan found 3 signals"));
  assert.ok(diaryRender.html.includes("mem_example01"));
  assert.ok(diaryRender.byTestId.has("diary-row-1"));
  assert.ok(diaryRender.byTestId.has("backup-row-11"));

  // 3. DreamingSettings with experimental_ProviderModelPicker
  const settingsRender = renderAndCapture(createElement(DreamingSettings, {}));
  assert.ok(settingsRender.html.includes("agy/gemini-4-neon"));
  assert.equal(rt.pickerProps.length, 1);
  assert.deepEqual(rt.pickerProps[0].value, {
    providerId: "agy",
    model: "gemini-4-neon",
    reasoningLevel: "high",
    serviceTier: "default",
  });

  // Trigger picker onChange -> calls setSynthModel RPC mutation
  await rt.pickerProps[0].onChange({
    providerId: "codex",
    model: "gpt-5",
    reasoningLevel: "medium",
    serviceTier: "fast",
  });

  assert.deepEqual(rt.mutations[2], {
    method: "setSynthModel",
    input: {
      providerId: "codex",
      model: "gpt-5",
      reasoningLevel: "medium",
      serviceTier: "fast",
    },
  });

  // 4. DreamingPanel renders cleanly across all 3 subPaths
  const panelInspector = renderAndCapture(createElement(DreamingPanel, { subPath: "" }));
  assert.ok(panelInspector.byTestId.has("dreaming-inspector"));
  const panelProjects = renderAndCapture(createElement(DreamingPanel, { subPath: "projects" }));
  assert.ok(panelProjects.byTestId.has("dreaming-projects-gates"));
  const panelDiary = renderAndCapture(createElement(DreamingPanel, { subPath: "diary" }));
  assert.ok(panelDiary.byTestId.has("dreaming-diary-backups"));
});

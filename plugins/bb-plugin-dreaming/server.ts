import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  applyAll,
  applyProposal,
  autoApplyRun,
  rejectProposal,
  undoProposal,
  undoRun,
  type ApplyDeps,
} from "./src/apply.js";
import {
  DREAMING_CLI_COMMANDS,
  executeDreamingCli,
  type DreamingCliEngine,
} from "./src/cli.js";
import {
  DREAM_SWEEP_CRON,
  evaluateGates,
  runScheduledSweepTick,
  type GateSnapshot,
  type GateThreadInfo,
  type ThreadsGateApi,
} from "./src/gates.js";
import { createMemoryClient } from "./src/memory-client.js";
import {
  collectOrchestratorReviewHints,
  resolveOrchestratorDataDir,
} from "./src/orchestrator-connector.js";
import {
  buildUnifiedPatch,
  dreamThemeSchema,
  evidenceRefSchema,
  validateDrafts,
  validateThemes,
  type DreamTheme,
  type EvidenceRef,
  type ThreadDigestMeta,
  type ValidatedProposal,
} from "./src/proposals.js";
import { assertClientCaller, dreamingRpc } from "./src/rpc.js";
import { runPreScan } from "./src/scanner.js";
import {
  DREAMING_SETTINGS_DESCRIPTORS,
  parseDreamingSettings,
  resolveKnowledgeRoots,
  type DreamingSettings,
} from "./src/settings.js";
import {
  DREAM_MIGRATIONS,
  MAX_STORED_SIGNALS,
  appendDiary,
  commitRunProposalsAndThemes,
  exportDreamsMd,
  getLatestRunRow,
  getPendingCounts,
  getProposalRow,
  getProposalStatusCounts,
  getRunRow,
  getRunningRunRow,
  listDiaryRows,
  listProposalRows,
  listRecentBackups,
  listRunProposalsOrdered,
  listRunRows,
  pruneDiary,
  recoverStaleLocks,
  tryAcquireRunLock,
  updateRun,
  type DreamProposalRow,
  type DreamRunRow,
  type RunTrigger,
} from "./src/store.js";
import {
  buildSynthesisPrompt,
  runSynthesis,
  type ProvidersModelsApi,
  type SynthThreadsApi,
  type ThreadDigestEntry,
} from "./src/synthesizer.js";

function parseJsonSafe<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function toRunSummary(row: DreamRunRow) {
  const parsedThemes = dreamThemeSchema.array().safeParse(parseJsonSafe(row.themes_json, []));
  return {
    id: row.id,
    projectId: row.project_id,
    runTrigger: row.run_trigger,
    mode: row.mode,
    status: row.status,
    skipReason: row.skip_reason,
    applyMode: row.apply_mode,
    themes: parsedThemes.success ? parsedThemes.data : ([] as DreamTheme[]),
    signalCount: row.signal_count,
    newThreadCount: row.new_thread_count,
    synthThreadId: row.synth_thread_id,
    synthProviderId: row.synth_provider_id,
    synthModel: row.synth_model,
    synthPermissionMode: row.synth_permission_mode,
    promptTokensEst: row.prompt_tokens_est,
    proposalCount: row.proposal_count,
    autoAppliedCount: row.auto_applied_count,
    droppedCount: row.dropped_count,
    error: row.error,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

function toProposalSummary(row: DreamProposalRow) {
  const parsedRefs = evidenceRefSchema.array().safeParse(parseJsonSafe(row.evidence_refs_json, []));
  const rawSignals = parseJsonSafe<Record<string, unknown>>(row.signals_json, {});
  const signals: Record<string, number> = {};
  for (const [k, v] of Object.entries(rawSignals)) {
    if (typeof v === "number" && Number.isFinite(v)) {
      signals[k] = v;
    }
  }
  return {
    id: row.id,
    runId: row.run_id,
    projectId: row.project_id,
    kind: row.kind,
    status: row.status,
    semanticTitle: row.semantic_title,
    themeId: row.theme_id,
    rationale: row.rationale,
    signals,
    score: row.score,
    evidenceRefs: parsedRefs.success ? parsedRefs.data : ([] as EvidenceRef[]),
    fingerprint: row.fingerprint,
    error: row.error,
    createdAt: row.created_at,
    decidedAt: row.decided_at,
    undoneAt: row.undone_at,
  };
}

function toProposalDetail(row: DreamProposalRow) {
  const base = toProposalSummary(row);
  let label = `memory/proposal-${row.id}.md`;
  try {
    const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
    if (row.kind === "kb.patch" && typeof payload.relPath === "string") {
      label = payload.relPath;
    } else if (typeof payload.name === "string" && payload.name.length > 0) {
      label = `memory/${payload.name}.md`;
    } else {
      const before = parseJsonSafe<Record<string, unknown>>(row.before_json, {});
      const keep = before.keep as Record<string, unknown> | undefined;
      if (typeof before.name === "string" && before.name.length > 0) {
        label = `memory/${before.name}.md`;
      } else if (keep && typeof keep.name === "string" && keep.name.length > 0) {
        label = `memory/${keep.name}.md`;
      } else {
        const after = parseJsonSafe<Record<string, unknown>>(row.after_json, {});
        if (typeof after.name === "string" && after.name.length > 0) {
          label = `memory/${after.name}.md`;
        }
      }
    }
  } catch {
    // keep default label
  }
  const unifiedPatch = buildUnifiedPatch(row.before_text, row.after_text, label);
  return {
    ...base,
    payloadJson: row.payload_json,
    beforeJson: row.before_json,
    afterJson: row.after_json,
    beforeText: row.before_text,
    afterText: row.after_text,
    unifiedPatch,
  };
}

export default async function plugin(bb: BbPluginApi) {
  // 1. Settings (§2)
  const settingsHandle = bb.settings.define(DREAMING_SETTINGS_DESCRIPTORS);

  // 2. Database & migrations (§3.1)
  const db = bb.storage.database();
  bb.storage.migrate(db, DREAM_MIGRATIONS);

  const invalidate = (tags: readonly string[]) => {
    if (tags.length === 0) return;
    try {
      bb.rpc.experimental_invalidate(tags);
    } catch (err) {
      bb.log.warn(`[dreaming] Failed to invalidate tags: ${String(err)}`);
    }
  };

  async function loadSettings(logIssues = true): Promise<DreamingSettings> {
    const raw = (await settingsHandle.get()) as unknown as Record<string, unknown>;
    const { settings, issues } = parseDreamingSettings(raw);
    if (logIssues && issues.length > 0) {
      for (const issue of issues) {
        appendDiary(db, {
          event: "settings-invalid",
          level: "warn",
          message: `Invalid setting ${issue.key}: ${issue.message}`,
          data: { key: issue.key },
        });
      }
      invalidate(["dreaming:diary"]);
    }
    return settings;
  }

  async function loadAcceptedKnowledgeRoots(
    settings: DreamingSettings,
    logRejected = true,
  ): Promise<string[]> {
    const resolved = await resolveKnowledgeRoots(settings.knowledgeRootsRaw);
    if (logRejected && resolved.rejected.length > 0) {
      for (const rej of resolved.rejected) {
        appendDiary(db, {
          event: "knowledge-root-rejected",
          level: "warn",
          message: `Rejected knowledge root (${rej.reason})`,
          data: { root: rej.root, reason: rej.reason },
        });
      }
      invalidate(["dreaming:diary"]);
    }
    return resolved.accepted;
  }

  async function cleanupStaleLocks(settings: DreamingSettings): Promise<void> {
    const maxAgeMs = (settings.synthTimeoutMinutes + 15) * 60_000;
    const recovered = recoverStaleLocks(db, maxAgeMs);
    if (recovered.length === 0) return;

    for (const item of recovered) {
      if (item.synthThreadId) {
        await bb.sdk.threads.stop({ threadId: item.synthThreadId }).catch((err) => {
          appendDiary(db, {
            runId: item.runId,
            event: "synth-cleanup-failed",
            level: "warn",
            message: `Failed to stop stale synthesis thread ${item.synthThreadId}`,
            data: { action: "stop", threadId: item.synthThreadId, error: String(err) },
          });
        });
        await bb.sdk.threads.archive({ threadId: item.synthThreadId }).catch((err) => {
          appendDiary(db, {
            runId: item.runId,
            event: "synth-cleanup-failed",
            level: "warn",
            message: `Failed to archive stale synthesis thread ${item.synthThreadId}`,
            data: { action: "archive", threadId: item.synthThreadId, error: String(err) },
          });
        });
      }
      invalidate(["dreaming:runs", `dreaming:run:${item.runId}`, "dreaming:proposals", "dreaming:diary"]);
    }
  }

  // Startup stale lock recovery (§3.2)
  const initialSettings = await loadSettings(true);
  await cleanupStaleLocks(initialSettings);

  settingsHandle.onChange(() => {
    invalidate(["dreaming:settings"]);
  });

  // 3. SDK adapters
  const memoryClient = createMemoryClient({
    plugins: bb.sdk.plugins as unknown as Parameters<typeof createMemoryClient>[0]["plugins"],
  });

  const threadsGateApi: ThreadsGateApi = {
    list: async (args) => {
      const list = await bb.sdk.threads.list(args);
      return list as unknown as GateThreadInfo[];
    },
    listRunning: async () => {
      const list = await bb.sdk.threads.listRunning();
      return list as unknown as Array<{ id: string; hostId: string | null }>;
    },
  };

  const synthThreadsApi: SynthThreadsApi = {
    spawn: async (args) => {
      const created = await bb.sdk.threads.spawn(args as never);
      return { id: created.id };
    },
    wait: async (args) => bb.sdk.threads.wait(args),
    get: async (args) => {
      const t = await bb.sdk.threads.get(args);
      return { status: t.status };
    },
    output: async (args) => bb.sdk.threads.output(args),
    stop: async (args) => bb.sdk.threads.stop(args),
    archive: async (args) => bb.sdk.threads.archive(args),
  };

  const providersApi: ProvidersModelsApi = {
    models: async (args) =>
      (await bb.sdk.providers.models(args)) as unknown as Awaited<
        ReturnType<ProvidersModelsApi["models"]>
      >,
  };

  async function getProjectRepoRoot(projectId: string): Promise<string | null> {
    try {
      const project = (await bb.sdk.projects.get({ projectId })) as unknown as {
        sources?: Array<{ isDefault?: boolean; path?: string }>;
      };
      const sources = Array.isArray(project?.sources) ? project.sources : [];
      const def = sources.find((s) => s.isDefault) ?? sources[0];
      return typeof def?.path === "string" && def.path.length > 0 ? def.path : null;
    } catch {
      return null;
    }
  }

  const applyDeps: ApplyDeps = {
    db,
    memoryClient,
    getAcceptedRoots: async () => {
      const s = await loadSettings(false);
      return loadAcceptedKnowledgeRoots(s, false);
    },
    getDreamsExportPath: async () => {
      const s = await loadSettings(false);
      return s.dreamsExportPath;
    },
    invalidateTags: invalidate,
  };

  // 4. Core run pipeline (Stage 1 -> Stage 2 -> post-validate -> commit -> auto-apply -> finalize)
  async function executeLockedRun(input: {
    runId: number;
    projectId: string;
    trigger: RunTrigger;
    scanOnly: boolean;
    settings: DreamingSettings;
    newThreadsList: GateThreadInfo[];
  }): Promise<{ signals: Awaited<ReturnType<typeof runPreScan>>["signals"] }> {
    const { runId, projectId, trigger, scanOnly, settings, newThreadsList } = input;
    let settled = false;

    try {
      appendDiary(db, {
        runId,
        event: "run-started",
        level: "info",
        message: `Started ${scanOnly ? "scan-only" : "full"} dreaming run #${runId} for ${projectId}`,
        data: { projectId, trigger, mode: scanOnly ? "scan-only" : "full", applyMode: settings.applyMode },
      });
      invalidate(["dreaming:runs", `dreaming:run:${runId}`, "dreaming:proposals", "dreaming:diary"]);

      const acceptedRoots = await loadAcceptedKnowledgeRoots(settings, true);
      const projectRepoRoot = await getProjectRepoRoot(projectId);

      // Stage 1 Pre-Scanner (§5)
      const scan = await runPreScan({
        projectId,
        projectRepoRoot,
        knowledgeRoots: acceptedRoots,
        scanClaudeMemory: settings.scanClaudeMemory,
        claudeMemoryRoots: settings.claudeMemoryRoots,
        memoryClient,
      });

      const truncated = scan.signals.length > MAX_STORED_SIGNALS;
      const storedSignals = truncated ? scan.signals.slice(0, MAX_STORED_SIGNALS) : scan.signals;
      const signalsPayload = truncated
        ? JSON.stringify({ truncated: true, signals: storedSignals })
        : JSON.stringify(storedSignals);

      updateRun(db, runId, {
        signals_json: signalsPayload,
        signal_count: scan.signals.length,
        new_thread_count: newThreadsList.length,
      });

      appendDiary(db, {
        runId,
        event: "scan-finished",
        level: "info",
        message: `Stage 1 scan found ${scan.signals.length} signals`,
        data: { signalCount: scan.signals.length, newThreadCount: newThreadsList.length, truncated },
      });

      if (scanOnly) {
        updateRun(db, runId, {
          status: "succeeded",
          themes_json: "[]",
          finished_at: Date.now(),
        });
        settled = true;
        appendDiary(db, {
          runId,
          event: "run-finished",
          level: "info",
          message: `Scan-only run #${runId} succeeded`,
          data: { signalCount: scan.signals.length },
        });
        pruneDiary(db);
        if (settings.dreamsExportPath) {
          await exportDreamsMd(db, {
            dreamsExportPath: settings.dreamsExportPath,
            acceptedRoots,
          });
        }
        invalidate(["dreaming:runs", `dreaming:run:${runId}`, "dreaming:proposals", "dreaming:diary"]);
        return { signals: scan.signals };
      }

      // Stage 1 Read-Only out-of-process Orchestrator connector (§14.2) — full runs only
      const orchDataDir = resolveOrchestratorDataDir(
        (bb as unknown as { server?: { experimental_dataDir?: string } }).server,
      );
      const orchResult = await collectOrchestratorReviewHints({
        projectId,
        dataDir: orchDataDir,
        threads: {
          output: (args) => bb.sdk.threads.output(args),
        },
      });

      const mapProposalInputs = (items: readonly ValidatedProposal[], createdAt: number) =>
        items.map((p) => ({
          runId,
          projectId,
          kind: p.kind,
          semanticTitle: p.semanticTitle,
          themeId: p.themeId,
          rationale: p.rationale,
          payloadJson: JSON.stringify(p.payload),
          beforeJson: JSON.stringify(p.beforeObj),
          afterJson: JSON.stringify(p.afterObj),
          beforeText: p.beforeText,
          afterText: p.afterText,
          signalsJson: JSON.stringify(p.signals),
          score: p.score,
          evidenceRefsJson: JSON.stringify(p.evidenceRefs),
          fingerprint: p.fingerprint,
          createdAt,
        }));

      // Scheduled skip when 0 signals & 0 new threads (§6.3 p.3, §14.2 p.6)
      if (trigger === "schedule" && scan.signals.length === 0 && newThreadsList.length === 0) {
        if (orchResult.proposals.length === 0) {
          updateRun(db, runId, {
            status: "skipped",
            skip_reason: "no-signals",
            finished_at: Date.now(),
          });
          settled = true;
          appendDiary(db, {
            runId,
            event: "run-skipped",
            level: "info",
            message: `Run #${runId} skipped: no signals and no new threads`,
            data: { skipReason: "no-signals", orchestrator: orchResult.summary },
          });
          pruneDiary(db);
          invalidate(["dreaming:runs", `dreaming:run:${runId}`, "dreaming:proposals", "dreaming:diary"]);
          return { signals: scan.signals };
        }

        // §14.2 p.6: connector yielded role_pack.checklist_hint cards -> skip LLM, commit and finish succeeded
        const now = Date.now();
        const connectorThemes = orchResult.theme ? [orchResult.theme] : [];
        const committed = commitRunProposalsAndThemes(db, {
          runId,
          themesJson: JSON.stringify(connectorThemes),
          proposals: mapProposalInputs(orchResult.proposals, now),
          initialDroppedCount: 0,
          now,
        });
        invalidate(["dreaming:runs", `dreaming:run:${runId}`, "dreaming:proposals", "dreaming:diary"]);

        const autoRes = await autoApplyRun(runId, applyDeps, {
          digestThreads: new Map(),
          synthThreadId: null,
        });

        updateRun(db, runId, {
          status: "succeeded",
          auto_applied_count: autoRes.autoAppliedCount,
          finished_at: Date.now(),
        });
        settled = true;

        appendDiary(db, {
          runId,
          event: "run-finished",
          level: "info",
          message: `Run #${runId} succeeded without LLM (${committed.insertedIds.length} orchestrator proposals)`,
          data: {
            proposals: committed.insertedIds.length,
            autoApplied: autoRes.autoAppliedCount,
            dropped: committed.totalDroppedCount,
            orchestrator: orchResult.summary,
          },
        });
        pruneDiary(db);
        if (settings.dreamsExportPath) {
          await exportDreamsMd(db, {
            dreamsExportPath: settings.dreamsExportPath,
            acceptedRoots,
          });
        }
        invalidate(["dreaming:runs", `dreaming:run:${runId}`, "dreaming:proposals", "dreaming:diary"]);
        return { signals: scan.signals };
      }

      // Build thread digests for Stage 2 (§7.1 p.5)
      const digestEntries: ThreadDigestEntry[] = [];
      const digestMetaMap = new Map<string, ThreadDigestMeta>();
      for (const t of newThreadsList.slice(0, 50)) {
        let lastOutput: string | null = null;
        try {
          const out = await bb.sdk.threads.output({ threadId: t.id });
          lastOutput = out.output;
        } catch {
          lastOutput = null;
        }
        digestEntries.push({
          id: t.id,
          title: t.title,
          createdAt: t.createdAt,
          parentThreadId: t.parentThreadId,
          lastOutput,
        });
        digestMetaMap.set(t.id, {
          id: t.id,
          createdAt: t.createdAt,
          parentThreadId: t.parentThreadId,
        });
      }

      // Assemble prompt (§7.1)
      const built = buildSynthesisPrompt(
        {
          projectId,
          signals: scan.signals,
          memories: scan.memories,
          contracts: scan.contracts,
          threadDigests: digestEntries,
          knowledgeRoots: acceptedRoots,
          knowledgeFiles: scan.knowledgeFiles,
        },
        settings.promptBudgetTokens,
      );

      if (!built.ok) {
        updateRun(db, runId, {
          status: "failed",
          prompt_tokens_est: built.tokensEst,
          error: built.error,
          finished_at: Date.now(),
        });
        settled = true;
        appendDiary(db, {
          runId,
          event: "run-failed",
          level: "error",
          message: `Run #${runId} failed: ${built.error}`,
          data: { error: built.error, tokensEst: built.tokensEst },
        });
        invalidate(["dreaming:runs", `dreaming:run:${runId}`, "dreaming:proposals", "dreaming:diary"]);
        return { signals: scan.signals };
      }

      updateRun(db, runId, {
        prompt_tokens_est: built.tokensEst,
        synth_provider_id: settings.synthProviderId,
        synth_model: settings.synthModel,
      });

      // Stage 2 Synthesis (§7.2–§7.5)
      const synth = await runSynthesis({
        runId,
        projectId,
        prompt: built.prompt,
        promptFileHashes: built.promptFileHashes,
        providerId: settings.synthProviderId,
        model: settings.synthModel,
        reasoningLevel: settings.synthReasoningLevel,
        serviceTier: settings.synthServiceTier,
        synthTimeoutMinutes: settings.synthTimeoutMinutes,
        threads: synthThreadsApi,
        providers: providersApi,
        onSpawned: (threadId, permMode) => {
          updateRun(db, runId, {
            synth_thread_id: threadId,
            synth_permission_mode: permMode,
          });
          appendDiary(db, {
            runId,
            event: "synth-spawned",
            level: "info",
            message: `Spawned hidden synthesis thread ${threadId} (${permMode})`,
            data: { threadId, permissionMode: permMode },
          });
        },
        logCleanup: (action, threadId, err) => {
          appendDiary(db, {
            runId,
            event: "synth-cleanup-failed",
            level: "warn",
            message: `Synthesis cleanup ${action} failed for ${threadId}`,
            data: { action, threadId, error: String(err) },
          });
        },
        onWorkspaceChanged: (changedPaths) => {
          appendDiary(db, {
            runId,
            event: "synth-workspace-changed",
            level: "warn",
            message: `${changedPaths.length} KB file(s) changed during synthesis`,
            data: { paths: changedPaths },
          });
        },
      });

      if (!synth.ok) {
        updateRun(db, runId, {
          status: "failed",
          error: synth.detail ? `${synth.error}: ${synth.detail}` : synth.error,
          finished_at: Date.now(),
        });
        settled = true;
        appendDiary(db, {
          runId,
          event: "run-failed",
          level: "error",
          message: `Synthesis failed for run #${runId}: ${synth.error}`,
          data: { error: synth.error, detail: synth.detail },
        });
        invalidate(["dreaming:runs", `dreaming:run:${runId}`, "dreaming:proposals", "dreaming:diary"]);
        return { signals: scan.signals };
      }

      appendDiary(db, {
        runId,
        event: "synth-finished",
        level: "info",
        message: `Synthesis finished with ${synth.response.themes.length} themes and ${synth.response.proposals.length} drafts`,
        data: {
          threadId: synth.threadId,
          themes: synth.response.themes.length,
          drafts: synth.response.proposals.length,
        },
      });

      // Validate themes (§7.6 p.0)
      const themeRes = validateThemes(synth.response.themes, {
        digestThreadIds: new Set(digestMetaMap.keys()),
        synthThreadId: synth.threadId,
        knowledgeRoots: acceptedRoots,
        includedKbDocs: built.includedKbDocs,
        includedContractPaths: built.includedContractPaths,
      });

      if (!themeRes.ok) {
        updateRun(db, runId, {
          status: "failed",
          error: `${themeRes.error}: ${themeRes.detail}`,
          finished_at: Date.now(),
        });
        settled = true;
        appendDiary(db, {
          runId,
          event: "run-failed",
          level: "error",
          message: `Theme validation failed for run #${runId}: ${themeRes.detail}`,
          data: { error: themeRes.error },
        });
        invalidate(["dreaming:runs", `dreaming:run:${runId}`, "dreaming:proposals", "dreaming:diary"]);
        return { signals: scan.signals };
      }

      for (const droppedSrc of themeRes.droppedSources) {
        appendDiary(db, {
          runId,
          event: "theme-source-dropped",
          level: "warn",
          message: `Dropped unverified ${droppedSrc.kind} source from theme ${droppedSrc.themeId}`,
          data: { ...droppedSrc },
        });
      }

      // Validate & score proposal drafts (§7.6)
      const now = Date.now();
      const validated = await validateDrafts(synth.response.proposals, {
        projectId,
        themes: themeRes.themes,
        memories: scan.memories,
        signals: scan.signals,
        knowledgeRoots: acceptedRoots,
        knowledgeFiles: scan.knowledgeFiles,
        includedKbDocs: built.includedKbDocs,
        includedContractPaths: built.includedContractPaths,
        digestThreads: digestMetaMap,
        synthThreadId: synth.threadId,
        dreamsExportPath: settings.dreamsExportPath,
        minScore: settings.minScore,
        now,
      });

      for (const dropped of validated.dropped) {
        appendDiary(db, {
          runId,
          event: "proposal-dropped",
          level: "info",
          message: `Dropped ${dropped.kind} draft: ${dropped.reason}`,
          data: { kind: dropped.kind, reason: dropped.reason, detail: dropped.detail },
          createdAt: now,
        });
      }

      // Atomic commit of proposals + themes (§7.7, §14.2 p.6: connector theme first + same transaction)
      const mergedThemes = orchResult.theme
        ? [orchResult.theme, ...themeRes.themes]
        : themeRes.themes;
      const mergedProposals = [...orchResult.proposals, ...validated.accepted];

      const committed = commitRunProposalsAndThemes(db, {
        runId,
        themesJson: JSON.stringify(mergedThemes),
        proposals: mapProposalInputs(mergedProposals, now),
        initialDroppedCount: validated.dropped.length,
        now,
      });

      invalidate(["dreaming:runs", `dreaming:run:${runId}`, "dreaming:proposals", "dreaming:diary"]);

      // Auto-apply inside lock before finalizing run (§6.3 p.4, §9.6)
      const autoRes = await autoApplyRun(runId, applyDeps, {
        digestThreads: digestMetaMap,
        synthThreadId: synth.threadId,
      });

      updateRun(db, runId, {
        status: "succeeded",
        auto_applied_count: autoRes.autoAppliedCount,
        finished_at: Date.now(),
      });
      settled = true;

      appendDiary(db, {
        runId,
        event: "run-finished",
        level: "info",
        message: `Run #${runId} succeeded (${committed.insertedIds.length} proposals, ${autoRes.autoAppliedCount} auto-applied)`,
        data: {
          proposals: committed.insertedIds.length,
          autoApplied: autoRes.autoAppliedCount,
          dropped: committed.totalDroppedCount,
          orchestrator: orchResult.summary,
        },
      });

      pruneDiary(db);
      if (settings.dreamsExportPath) {
        await exportDreamsMd(db, {
          dreamsExportPath: settings.dreamsExportPath,
          acceptedRoots,
        });
      }
      invalidate(["dreaming:runs", `dreaming:run:${runId}`, "dreaming:proposals", "dreaming:diary"]);
      return { signals: scan.signals };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!settled) {
        updateRun(db, runId, {
          status: "failed",
          error: msg,
          finished_at: Date.now(),
        });
        settled = true;
        appendDiary(db, {
          runId,
          event: "run-failed",
          level: "error",
          message: `Run #${runId} failed unexpectedly: ${msg}`,
          data: { error: msg },
        });
        invalidate(["dreaming:runs", `dreaming:run:${runId}`, "dreaming:proposals", "dreaming:diary"]);
      }
      throw err;
    } finally {
      if (!settled) {
        updateRun(db, runId, {
          status: "failed",
          error: "interrupted",
          finished_at: Date.now(),
        });
        invalidate(["dreaming:runs", `dreaming:run:${runId}`, "dreaming:proposals", "dreaming:diary"]);
      }
    }
  }

  async function startManualRun(
    projectId: string,
    scanOnly: boolean,
  ): Promise<
    | { ok: true; runId: number; status: "running" | "succeeded"; signals?: Awaited<ReturnType<typeof runPreScan>>["signals"] }
    | { ok: false; error: string }
  > {
    const settings = await loadSettings(true);
    await cleanupStaleLocks(settings);

    const now = Date.now();
    const gateEval = await evaluateGates(projectId, now, {
      db,
      settings,
      threads: threadsGateApi,
    });

    const lock = tryAcquireRunLock(db, {
      projectId,
      trigger: "manual",
      mode: scanOnly ? "scan-only" : "full",
      applyMode: settings.applyMode,
      gatesJson: JSON.stringify(gateEval.snapshot),
      startedAt: now,
    });

    if (!lock.ok) {
      return { ok: false, error: "locked" };
    }

    if (scanOnly) {
      const res = await executeLockedRun({
        runId: lock.runId,
        projectId,
        trigger: "manual",
        scanOnly: true,
        settings,
        newThreadsList: gateEval.newThreadsList,
      });
      return { ok: true, runId: lock.runId, status: "succeeded", signals: res.signals };
    }

    // Full run starts in background and returns immediately (§12)
    void executeLockedRun({
      runId: lock.runId,
      projectId,
      trigger: "manual",
      scanOnly: false,
      settings,
      newThreadsList: gateEval.newThreadsList,
    }).catch((err) => {
      bb.log.error(`[dreaming] Background run #${lock.runId} error: ${String(err)}`);
    });

    return { ok: true, runId: lock.runId, status: "running" };
  }

  // 5. Background schedule (§6.1) — registered always, no-op when scheduleEnabled === false
  bb.background.schedule("dream-sweep", DREAM_SWEEP_CRON, async () => {
    try {
      const tick = await runScheduledSweepTick({
        db,
        loadSettings: () => loadSettings(false),
        listAllProjectIds: async () => {
          const projects = await bb.sdk.projects.list();
          return projects.map((p) => p.id);
        },
        threads: threadsGateApi,
        onStaleRecovered: async (recovered) => {
          for (const item of recovered) {
            if (item.synthThreadId) {
              await bb.sdk.threads.stop({ threadId: item.synthThreadId }).catch((err) => {
                appendDiary(db, {
                  runId: item.runId,
                  event: "synth-cleanup-failed",
                  level: "warn",
                  message: `Failed to stop stale synthesis thread ${item.synthThreadId}`,
                  data: { action: "stop", threadId: item.synthThreadId, error: String(err) },
                });
              });
              await bb.sdk.threads.archive({ threadId: item.synthThreadId }).catch((err) => {
                appendDiary(db, {
                  runId: item.runId,
                  event: "synth-cleanup-failed",
                  level: "warn",
                  message: `Failed to archive stale synthesis thread ${item.synthThreadId}`,
                  data: { action: "archive", threadId: item.synthThreadId, error: String(err) },
                });
              });
            }
            invalidate([
              "dreaming:runs",
              `dreaming:run:${item.runId}`,
              "dreaming:proposals",
              "dreaming:diary",
            ]);
          }
        },
        executeLockedRun: async ({ runId, projectId, settings, newThreadsList }) => {
          await executeLockedRun({
            runId,
            projectId,
            trigger: "schedule",
            scanOnly: false,
            settings,
            newThreadsList,
          });
        },
      });
      if (tick.status === "skipped" && tick.skipReason === "gates-closed" && tick.runId !== undefined) {
        invalidate(["dreaming:runs", `dreaming:run:${tick.runId}`, "dreaming:diary"]);
      }
    } catch (err) {
      bb.log.error(`[dreaming] Scheduled dream-sweep error: ${String(err)}`);
    }
  });

  // 6. RPC registration (§11)
  bb.rpc.register(dreamingRpc, {
    async getStatus() {
      const settings = await loadSettings(false);
      const lastRun = getLatestRunRow(db);
      const runningRow = getRunningRunRow(db);
      return {
        settings: {
          scheduleEnabled: settings.scheduleEnabled,
          applyMode: settings.applyMode,
          projectIds: settings.projectIds,
          knowledgeRoots: settings.knowledgeRootsRaw,
          dreamsExportPath: settings.dreamsExportPath,
          synthProviderId: settings.synthProviderId,
          synthModel: settings.synthModel,
          synthReasoningLevel: settings.synthReasoningLevel,
          synthServiceTier: settings.synthServiceTier,
          synthTimeoutMinutes: settings.synthTimeoutMinutes,
          promptBudgetTokens: settings.promptBudgetTokens,
          minScore: settings.minScore,
          timeGateHours: settings.timeGateHours,
          activityMinThreads: settings.activityMinThreads,
          activityMinDays: settings.activityMinDays,
          quietMinutes: settings.quietMinutes,
          windowStart: settings.windowStart,
          windowEnd: settings.windowEnd,
          scanClaudeMemory: settings.scanClaudeMemory,
          claudeMemoryRoots: settings.claudeMemoryRoots,
        },
        lastRun: lastRun ? toRunSummary(lastRun) : null,
        counts: getProposalStatusCounts(db),
        running: runningRow !== null,
        runningRunId: runningRow?.id ?? null,
      };
    },

    async getGates(input) {
      const settings = await loadSettings(false);
      const res = await evaluateGates(input.projectId, Date.now(), {
        db,
        settings,
        threads: threadsGateApi,
      });
      return res.snapshot;
    },

    async listRuns(input) {
      const rows = listRunRows(db, input.limit ?? 50);
      return { runs: rows.map(toRunSummary) };
    },

    async getRun(input) {
      const row = getRunRow(db, input.runId);
      if (!row) {
        return { run: null, proposals: [] };
      }
      const proposals = listRunProposalsOrdered(db, input.runId);
      return {
        run: toRunSummary(row),
        proposals: proposals.map(toProposalSummary),
      };
    },

    async listProposals(input) {
      const rows = listProposalRows(db, {
        status: input.status,
        kind: input.kind,
        runId: input.runId,
        limit: input.limit ?? 200,
      });
      return { proposals: rows.map(toProposalSummary) };
    },

    async getProposal(input) {
      const row = getProposalRow(db, input.id);
      return { proposal: row ? toProposalDetail(row) : null };
    },

    async pendingCount() {
      return getPendingCounts(db);
    },

    async startRun(input, ctx) {
      assertClientCaller(ctx);
      const res = await startManualRun(input.projectId, input.scanOnly === true);
      if (!res.ok) {
        return { runId: null, status: "locked", error: res.error };
      }
      return { runId: res.runId, status: res.status };
    },

    async applyProposal(input, ctx) {
      assertClientCaller(ctx);
      return applyProposal(
        input.id,
        { allowPinned: input.allowPinned === true, actor: "owner" },
        applyDeps,
      );
    },

    async applyAll(_input, ctx) {
      assertClientCaller(ctx);
      return applyAll(applyDeps);
    },

    async rejectProposal(input, ctx) {
      assertClientCaller(ctx);
      return rejectProposal(input.id, applyDeps);
    },

    async undo(input, ctx) {
      assertClientCaller(ctx);
      if ("proposalId" in input) {
        return undoProposal(input.proposalId, applyDeps);
      }
      return undoRun(input.runId, applyDeps);
    },

    async listDiary(input) {
      const rows = listDiaryRows(db, input.limit ?? 50);
      return {
        entries: rows.map((e) => ({
          id: e.id,
          runId: e.run_id,
          proposalId: e.proposal_id,
          event: e.event,
          level: e.level,
          message: e.message,
          dataJson: e.data_json,
          createdAt: e.created_at,
        })),
      };
    },

    async listBackups(input) {
      const rows = listRecentBackups(db, input.limit ?? 200);
      return {
        backups: rows.map((b) => ({
          id: b.id,
          proposalId: b.proposal_id,
          runId: b.run_id,
          step: b.step,
          targetKind: b.target_kind,
          targetRef: b.target_ref,
          op: b.op,
          beforeSha256: b.before_sha256,
          afterSha256: b.after_sha256,
          restoredRef: b.restored_ref,
          createdAt: b.created_at,
          restoredAt: b.restored_at,
        })),
      };
    },

    async setSynthModel(input, ctx) {
      assertClientCaller(ctx);
      const serviceTier = input.serviceTier ?? "default";
      await settingsHandle.experimental_set({
        synthProviderId: input.providerId,
        synthModel: input.model,
        synthReasoningLevel: input.reasoningLevel,
        synthServiceTier: serviceTier,
      });
      invalidate(["dreaming:settings"]);
      return {
        providerId: input.providerId,
        model: input.model,
        reasoningLevel: input.reasoningLevel,
        serviceTier,
      };
    },
  });

  // 7. CLI registration (§12)
  const cliEngine: DreamingCliEngine = {
    async getStatus(projectId) {
      const settings = await loadSettings(false);
      const lastRun = getLatestRunRow(db);
      const runningRow = getRunningRunRow(db);
      let gates: GateSnapshot | null = null;
      if (projectId) {
        const g = await evaluateGates(projectId, Date.now(), {
          db,
          settings,
          threads: threadsGateApi,
        });
        gates = g.snapshot;
      }
      return {
        settings,
        lastRun,
        counts: getProposalStatusCounts(db),
        running: runningRow !== null,
        runningRunId: runningRow?.id ?? null,
        gates,
      };
    },
    async runScanOnly(projectId) {
      const res = await startManualRun(projectId, true);
      if (!res.ok) return res;
      return { ok: true, runId: res.runId, status: "succeeded", signals: res.signals ?? [] };
    },
    async startFullRun(projectId) {
      const res = await startManualRun(projectId, false);
      if (!res.ok) return res;
      return { ok: true, runId: res.runId, status: "running" };
    },
    listProposals(filter) {
      return listProposalRows(db, filter);
    },
    applyProposal(id, allowPinned) {
      return applyProposal(id, { allowPinned, actor: "owner" }, applyDeps);
    },
    applyAll() {
      return applyAll(applyDeps);
    },
    rejectProposal(id) {
      return rejectProposal(id, applyDeps);
    },
    undoProposal(id) {
      return undoProposal(id, applyDeps);
    },
    undoRun(runId) {
      return undoRun(runId, applyDeps);
    },
    listDiary(limit) {
      return listDiaryRows(db, limit);
    },
    listBackups(limit) {
      const rows = listRecentBackups(db, limit);
      return rows.map((b) => {
        const prop = getProposalRow(db, b.proposal_id);
        const undoAvailable =
          prop !== null &&
          (prop.status === "applied" || prop.status === "auto_applied") &&
          b.restored_at === null;
        return { ...b, undoAvailable };
      });
    },
  };

  bb.cli.register({
    name: "dreaming",
    summary: "BB Dreaming: nightly consolidation of bb memory and knowledge base",
    commands: DREAMING_CLI_COMMANDS,
    rendersHelp: true,
    async run(argv, ctx) {
      return executeDreamingCli(argv, ctx, cliEngine);
    },
  });
}

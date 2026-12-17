import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { dreamThemeSchema, evidenceRefSchema } from "./proposals.js";

const applyModeSchema = z.enum(["smart-auto", "full-auto", "manual"]);

const proposalKindSchema = z.enum([
  "memory.merge",
  "memory.update",
  "memory.prune",
  "memory.promote",
  "kb.patch",
  "pinned.conflict",
  "role_pack.checklist_hint",
]);

const proposalStatusSchema = z.enum([
  "pending",
  "auto_applied",
  "applied",
  "rejected",
  "undone",
  "stale",
  "failed",
]);

const runStatusSchema = z.enum(["running", "succeeded", "skipped", "failed"]);

export const gateSnapshotSchema = z
  .object({
    time: z
      .object({
        open: z.boolean(),
        lastSuccessAt: z.number().nullable(),
        hoursSince: z.number().nullable(),
      })
      .strict(),
    activity: z
      .object({
        open: z.boolean(),
        newThreads: z.number().int(),
        distinctDays: z.number().int(),
      })
      .strict(),
    quiet: z
      .object({
        open: z.boolean(),
        inWindow: z.boolean(),
        runningThreads: z.number().int(),
        lastActivityAt: z.number().nullable(),
      })
      .strict(),
    open: z.boolean(),
  })
  .strict();

export const runSummarySchema = z
  .object({
    id: z.number().int(),
    projectId: z.string(),
    runTrigger: z.enum(["schedule", "manual"]),
    mode: z.enum(["scan-only", "full"]),
    status: runStatusSchema,
    skipReason: z.string().nullable(),
    applyMode: applyModeSchema,
    themes: z.array(dreamThemeSchema),
    signalCount: z.number().int(),
    newThreadCount: z.number().int(),
    synthThreadId: z.string().nullable(),
    synthProviderId: z.string().nullable(),
    synthModel: z.string().nullable(),
    synthPermissionMode: z.string().nullable(),
    promptTokensEst: z.number().int().nullable(),
    proposalCount: z.number().int(),
    autoAppliedCount: z.number().int(),
    droppedCount: z.number().int(),
    error: z.string().nullable(),
    startedAt: z.number(),
    finishedAt: z.number().nullable(),
  })
  .strict();

export const proposalSummarySchema = z
  .object({
    id: z.number().int(),
    runId: z.number().int(),
    projectId: z.string(),
    kind: proposalKindSchema,
    status: proposalStatusSchema,
    semanticTitle: z.string(),
    themeId: z.string(),
    rationale: z.string(),
    signals: z.record(z.string(), z.number()),
    score: z.number().int(),
    evidenceRefs: z.array(evidenceRefSchema),
    fingerprint: z.string(),
    error: z.string().nullable(),
    createdAt: z.number(),
    decidedAt: z.number().nullable(),
    undoneAt: z.number().nullable(),
  })
  .strict();

export const proposalDetailSchema = proposalSummarySchema
  .extend({
    payloadJson: z.string(),
    beforeJson: z.string(),
    afterJson: z.string(),
    beforeText: z.string(),
    afterText: z.string(),
    unifiedPatch: z.string(),
  })
  .strict();

export const diaryEntrySchema = z
  .object({
    id: z.number().int(),
    runId: z.number().int().nullable(),
    proposalId: z.number().int().nullable(),
    event: z.string(),
    level: z.enum(["info", "warn", "error"]),
    message: z.string(),
    dataJson: z.string(),
    createdAt: z.number(),
  })
  .strict();

export const backupSummarySchema = z
  .object({
    id: z.number().int(),
    proposalId: z.number().int(),
    runId: z.number().int(),
    step: z.number().int(),
    targetKind: z.enum(["memory", "file"]),
    targetRef: z.string(),
    op: z.enum(["update", "delete", "create"]),
    beforeSha256: z.string().nullable(),
    afterSha256: z.string().nullable(),
    restoredRef: z.string().nullable(),
    createdAt: z.number(),
    restoredAt: z.number().nullable(),
  })
  .strict();

export const statusCountsSchema = z
  .object({
    pending: z.number().int(),
    auto_applied: z.number().int(),
    applied: z.number().int(),
    rejected: z.number().int(),
    undone: z.number().int(),
    stale: z.number().int(),
    failed: z.number().int(),
  })
  .strict();

export const undoInputSchema = z.union([
  z.object({ proposalId: z.number().int().positive() }).strict(),
  z.object({ runId: z.number().int().positive() }).strict(),
]);

export const undoSingleOutputSchema = z
  .object({
    id: z.number().int(),
    outcome: z.string(),
    error: z.string().optional(),
  })
  .strict();

export const undoRunOutputSchema = z
  .object({
    runId: z.number().int(),
    outcome: z.enum(["undone", "partial", "nothing-to-undo"]),
    results: z.array(undoSingleOutputSchema),
  })
  .strict();

export const dreamingRpc = defineRpcContract({
  getStatus: {
    input: z.null(),
    output: z
      .object({
        settings: z
          .object({
            scheduleEnabled: z.boolean(),
            applyMode: applyModeSchema,
            projectIds: z.array(z.string()),
            knowledgeRoots: z.array(z.string()),
            dreamsExportPath: z.string(),
            synthProviderId: z.string(),
            synthModel: z.string(),
            synthReasoningLevel: z.string(),
            synthServiceTier: z.string(),
            synthTimeoutMinutes: z.number(),
            promptBudgetTokens: z.number(),
            minScore: z.number(),
            timeGateHours: z.number(),
            activityMinThreads: z.number(),
            activityMinDays: z.number(),
            quietMinutes: z.number(),
            windowStart: z.string(),
            windowEnd: z.string(),
            scanClaudeMemory: z.boolean(),
            claudeMemoryRoots: z.array(z.string()),
          })
          .strict(),
        lastRun: runSummarySchema.nullable(),
        counts: statusCountsSchema,
        running: z.boolean(),
        runningRunId: z.number().int().nullable(),
      })
      .strict(),
    tags: () => ["dreaming:proposals", "dreaming:runs", "dreaming:settings"],
  },

  getGates: {
    input: z.object({ projectId: z.string().min(1) }).strict(),
    output: gateSnapshotSchema,
    tags: () => ["dreaming:runs"],
  },

  listRuns: {
    input: z.object({ limit: z.number().int().min(1).max(100).optional() }).strict(),
    output: z.object({ runs: z.array(runSummarySchema) }).strict(),
    tags: () => ["dreaming:runs"],
  },

  getRun: {
    input: z.object({ runId: z.number().int().positive() }).strict(),
    output: z
      .object({
        run: runSummarySchema.nullable(),
        proposals: z.array(proposalSummarySchema),
      })
      .strict(),
    tags: (input) => ["dreaming:runs", `dreaming:run:${input.runId}`],
  },

  listProposals: {
    input: z
      .object({
        status: proposalStatusSchema.optional(),
        kind: proposalKindSchema.optional(),
        runId: z.number().int().positive().optional(),
        limit: z.number().int().min(1).max(200).optional(),
      })
      .strict(),
    output: z.object({ proposals: z.array(proposalSummarySchema) }).strict(),
    tags: () => ["dreaming:proposals"],
  },

  getProposal: {
    input: z.object({ id: z.number().int().positive() }).strict(),
    output: z.object({ proposal: proposalDetailSchema.nullable() }).strict(),
    tags: (input) => ["dreaming:proposals", `dreaming:proposal:${input.id}`],
  },

  pendingCount: {
    input: z.null(),
    output: z
      .object({
        pending: z.number().int(),
        pinnedConflicts: z.number().int(),
      })
      .strict(),
    tags: () => ["dreaming:proposals"],
  },

  startRun: {
    input: z
      .object({
        projectId: z.string().min(1),
        scanOnly: z.boolean().optional(),
      })
      .strict(),
    output: z
      .object({
        runId: z.number().int().nullable(),
        status: z.string(),
        error: z.string().optional(),
      })
      .strict(),
  },

  applyProposal: {
    input: z
      .object({
        id: z.number().int().positive(),
        allowPinned: z.boolean().optional(),
      })
      .strict(),
    output: z
      .object({
        id: z.number().int(),
        outcome: z.string(),
        error: z.string().optional(),
      })
      .strict(),
  },

  applyAll: {
    input: z.null(),
    output: z
      .object({
        results: z.array(
          z
            .object({
              id: z.number().int(),
              outcome: z.string(),
              error: z.string().optional(),
            })
            .strict(),
        ),
      })
      .strict(),
  },

  rejectProposal: {
    input: z.object({ id: z.number().int().positive() }).strict(),
    output: z
      .object({
        id: z.number().int(),
        outcome: z.string(),
        error: z.string().optional(),
      })
      .strict(),
  },

  undo: {
    input: undoInputSchema,
    output: z.union([undoSingleOutputSchema, undoRunOutputSchema]),
  },

  listDiary: {
    input: z.object({ limit: z.number().int().min(1).max(500).optional() }).strict(),
    output: z.object({ entries: z.array(diaryEntrySchema) }).strict(),
    tags: () => ["dreaming:diary"],
  },

  listBackups: {
    input: z.object({ limit: z.number().int().min(1).max(200).optional() }).strict(),
    output: z.object({ backups: z.array(backupSummarySchema) }).strict(),
    tags: () => ["dreaming:backups"],
  },

  setSynthModel: {
    input: z
      .object({
        providerId: z.string().min(1),
        model: z.string().min(1),
        reasoningLevel: z.string(),
        serviceTier: z.string().optional(),
      })
      .strict(),
    output: z
      .object({
        providerId: z.string(),
        model: z.string(),
        reasoningLevel: z.string(),
        serviceTier: z.string(),
      })
      .strict(),
  },
});

export function assertClientCaller(ctx: { experimental_caller?: { kind: string } }): void {
  if (ctx.experimental_caller?.kind === "plugin") {
    throw Object.assign(new Error("forbidden-caller"), { code: "forbidden-caller" });
  }
}

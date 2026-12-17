import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { z } from "zod";
import {
  MEMORY_KINDS,
  validateMemoryLimits,
  type MemoryKind,
  type MemoryRecord,
} from "./memory-client.js";
import { checkKbPath } from "./path-guard.js";
import type { DreamSignal, KnowledgeFile } from "./scanner.js";
import type { ProposalKind } from "./store.js";

export const AUTO_PROMOTE_MIN_SCORE = 75;
export const HYGIENE_RECENCY_BASE = 70;
export const RESERVED_THEME_IDS: ReadonlySet<string> = new Set(["role-pack-review-hints"]);

const THEME_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

export const dreamThemeSchema = z
  .object({
    themeId: z.string().regex(THEME_ID_RE),
    title: z.string().min(1).max(120),
    meaningSummary: z.string().min(1).max(2000),
    sourceThreadIds: z.array(z.string()).max(20),
    sourceDocPaths: z.array(z.string()).max(20),
  })
  .strict();

export type DreamTheme = z.infer<typeof dreamThemeSchema>;

export const evidenceRefSchema = z
  .object({
    type: z.enum(["thread", "memory", "file", "signal"]),
    ref: z.string().min(1),
    quote: z.string().max(500).optional(),
  })
  .strict();

export type EvidenceRef = z.infer<typeof evidenceRefSchema>;

export const modelSignalsSchema = z
  .object({
    relevance: z.number().int().min(0).max(100),
    consolidation: z.number().int().min(0).max(100),
    richness: z.number().int().min(0).max(100),
  })
  .strict();

export type ModelSignals = z.infer<typeof modelSignalsSchema>;

export interface ScoreBreakdown {
  relevance: number;
  frequency: number;
  diversity: number;
  recency: number;
  consolidation: number;
  richness: number;
  score: number;
}

const commonDraftFields = {
  themeId: z.string().min(1),
  semanticTitle: z.string().min(1).max(120),
  rationale: z.string().min(1).max(2000),
  signals: modelSignalsSchema,
  evidenceRefs: z.array(evidenceRefSchema).min(1).max(20),
};

const memoryKindSchema = z.enum(MEMORY_KINDS);

const memoryMergeDraftSchema = z
  .object({
    ...commonDraftFields,
    kind: z.literal("memory.merge"),
    keepId: z.string().min(1),
    mergeIds: z.array(z.string().min(1)).min(1).max(10),
    summary: z.string().min(1),
    details: z.string(),
    tags: z.array(z.string()),
    kindOf: memoryKindSchema.optional(),
    importance: z.number().int().min(0).max(100).optional(),
  })
  .strict();

const memoryUpdateDraftSchema = z
  .object({
    ...commonDraftFields,
    kind: z.literal("memory.update"),
    memoryId: z.string().min(1),
    summary: z.string().min(1).optional(),
    details: z.string().optional(),
    kindOf: memoryKindSchema.optional(),
    tags: z.array(z.string()).optional(),
    importance: z.number().int().min(0).max(100).optional(),
  })
  .strict()
  .refine(
    (d) =>
      d.summary !== undefined ||
      d.details !== undefined ||
      d.kindOf !== undefined ||
      d.tags !== undefined ||
      d.importance !== undefined,
    { message: "memory.update requires at least one modified field" },
  );

const memoryPruneDraftSchema = z
  .object({
    ...commonDraftFields,
    kind: z.literal("memory.prune"),
    memoryId: z.string().min(1),
  })
  .strict();

const memoryPromoteDraftSchema = z
  .object({
    ...commonDraftFields,
    kind: z.literal("memory.promote"),
    scope: z.enum(["project", "global"]),
    name: z.string().min(1),
    summary: z.string().min(1),
    details: z.string(),
    kindOf: memoryKindSchema,
    tags: z.array(z.string()),
    importance: z.number().int().min(0).max(100),
    reason: z.string().min(1),
  })
  .strict();

const kbPatchEditDraftSchema = z
  .object({
    ...commonDraftFields,
    kind: z.literal("kb.patch"),
    root: z.number().int().min(0),
    path: z.string().min(1),
    mode: z.literal("edit"),
    edits: z
      .array(
        z
          .object({
            find: z.string().min(1),
            replace: z.string(),
          })
          .strict(),
      )
      .min(1)
      .max(20),
  })
  .strict();

const kbPatchCreateDraftSchema = z
  .object({
    ...commonDraftFields,
    kind: z.literal("kb.patch"),
    root: z.number().int().min(0),
    path: z.string().min(1),
    mode: z.literal("create"),
    content: z.string().refine((s) => Buffer.byteLength(s, "utf8") <= 256 * 1024, {
      message: "content exceeds 256 KiB",
    }),
  })
  .strict();

export const proposalDraftSchema = z.union([
  memoryMergeDraftSchema,
  memoryUpdateDraftSchema,
  memoryPruneDraftSchema,
  memoryPromoteDraftSchema,
  kbPatchEditDraftSchema,
  kbPatchCreateDraftSchema,
]);

export type ProposalDraft = z.infer<typeof proposalDraftSchema>;

export const synthesisResponseSchema = z
  .object({
    version: z.literal(1),
    themes: z.array(dreamThemeSchema).max(20),
    proposals: z.array(proposalDraftSchema).max(50),
  })
  .strict();

export type SynthesisResponse = z.infer<typeof synthesisResponseSchema>;

// Stored payload schemas (§8) — all 7 types
const suggestedMemoryFieldsSchema = z
  .object({
    summary: z.string().min(1).optional(),
    details: z.string().optional(),
    kind: memoryKindSchema.optional(),
    tags: z.array(z.string()).optional(),
    importance: z.number().int().min(0).max(100).optional(),
  })
  .strict();

export const proposalPayloadSchemas = {
  "memory.merge": z
    .object({
      keepId: z.string().min(1),
      keepExpectedVersion: z.number().int().min(1),
      mergeIds: z.array(z.string().min(1)).min(1).max(10),
      mergeExpectedVersions: z.record(z.string(), z.number().int().min(1)),
      summary: z.string().min(1),
      details: z.string(),
      tags: z.array(z.string()),
      kind: memoryKindSchema,
      importance: z.number().int().min(0).max(100),
    })
    .strict(),
  "memory.update": z
    .object({
      memoryId: z.string().min(1),
      expectedVersion: z.number().int().min(1),
      summary: z.string().min(1).optional(),
      details: z.string().optional(),
      kind: memoryKindSchema.optional(),
      tags: z.array(z.string()).optional(),
      importance: z.number().int().min(0).max(100).optional(),
    })
    .strict(),
  "memory.prune": z
    .object({
      memoryId: z.string().min(1),
      expectedVersion: z.number().int().min(1),
    })
    .strict(),
  "memory.promote": z
    .object({
      scope: z.enum(["project", "global"]),
      projectId: z.string().nullable(),
      name: z.string().min(1),
      summary: z.string().min(1),
      details: z.string(),
      kind: memoryKindSchema,
      tags: z.array(z.string()),
      importance: z.number().int().min(0).max(100),
      reason: z.string().min(1),
    })
    .strict(),
  "kb.patch": z
    .object({
      rootPath: z.string().min(1),
      relPath: z.string().min(1),
      mode: z.enum(["edit", "create"]),
      beforeSha256: z.string().nullable(),
      afterSha256: z.string().min(1),
      content: z.string(),
    })
    .strict(),
  "pinned.conflict": z
    .object({
      memoryId: z.string().min(1),
      expectedVersion: z.number().int().min(1),
      conflictType: z.enum(["broken-path", "contract-contradiction", "update-requested"]),
      contractRef: z.string().optional(),
      suggested: suggestedMemoryFieldsSchema,
    })
    .strict(),
  "role_pack.checklist_hint": z
    .object({
      packId: z.string().min(1),
      scope: z.string().min(1),
      activeRev: z.number().int(),
      hint: z.string().min(1),
      occurrences: z.number().int().min(1),
      taskKeys: z.array(z.string()),
      delegationIds: z.array(z.number().int()),
    })
    .strict(),
} as const;

export type ProposalPayloadMap = {
  [K in keyof typeof proposalPayloadSchemas]: z.infer<(typeof proposalPayloadSchemas)[K]>;
};

export type StoredMemoryPreview = {
  id?: string;
  version?: number;
  scope: "global" | "project";
  projectId?: string | null;
  name: string;
  kind: MemoryKind;
  importance: number;
  pinned: boolean;
  tags: string[];
  summary: string;
  details: string;
};

/**
 * Renders a memory record for diff inspection (§7.7).
 */
export function renderMemoryText(mem: StoredMemoryPreview): string {
  const header =
    mem.id !== undefined && mem.version !== undefined
      ? `# ${mem.name}  (${mem.id}, v${mem.version})`
      : `# ${mem.name}`;
  const meta = `scope: ${mem.scope} · kind: ${mem.kind} · importance: ${mem.importance} · pinned: ${mem.pinned ? "yes" : "no"}`;
  const tagsLine = `tags: ${mem.tags.join(", ")}`;
  return `${header}\n${meta}\n${tagsLine}\n\n${mem.summary}\n\n${mem.details}`;
}

/**
 * Builds deterministic `before_text` and `after_text` for any of the 7 proposal kinds (§7.7).
 */
export function renderProposalTexts(
  kind: ProposalKind,
  beforeObj: unknown,
  afterObj: unknown,
): { beforeText: string; afterText: string } {
  switch (kind) {
    case "memory.merge": {
      const b = beforeObj as { keep: StoredMemoryPreview; merge: StoredMemoryPreview[] };
      const a = afterObj as { keep: StoredMemoryPreview };
      const parts = [renderMemoryText(b.keep), ...b.merge.map((m) => renderMemoryText(m))];
      return {
        beforeText: parts.join("\n---\n"),
        afterText: renderMemoryText(a.keep),
      };
    }
    case "memory.update": {
      const b = beforeObj as StoredMemoryPreview;
      const a = afterObj as StoredMemoryPreview;
      return {
        beforeText: renderMemoryText(b),
        afterText: renderMemoryText(a),
      };
    }
    case "memory.prune": {
      const b = beforeObj as StoredMemoryPreview;
      return {
        beforeText: renderMemoryText(b),
        afterText: "",
      };
    }
    case "memory.promote": {
      const a = afterObj as StoredMemoryPreview;
      return {
        beforeText: "",
        afterText: renderMemoryText({ ...a, id: undefined, version: undefined }),
      };
    }
    case "kb.patch": {
      const b = beforeObj as { content?: string | null };
      const a = afterObj as { content: string };
      return {
        beforeText: b.content ?? "",
        afterText: a.content,
      };
    }
    case "pinned.conflict": {
      const b = beforeObj as StoredMemoryPreview;
      const a = afterObj as StoredMemoryPreview | null;
      const beforeText = renderMemoryText(b);
      return {
        beforeText,
        afterText: a ? renderMemoryText(a) : beforeText,
      };
    }
    case "role_pack.checklist_hint": {
      const a = afterObj as StoredMemoryPreview;
      return {
        beforeText: "",
        afterText: renderMemoryText({ ...a, id: undefined, version: undefined }),
      };
    }
  }
}

/**
 * Computes a clean unified diff (`unifiedPatch`) from `beforeText` to `afterText` (§7.7).
 */
export function buildUnifiedPatch(
  beforeText: string,
  afterText: string,
  label = "proposal",
): string {
  if (beforeText === afterText) {
    return `--- a/${label}\n+++ b/${label}\n`;
  }
  const aLines = beforeText === "" ? [] : beforeText.split("\n");
  const bLines = afterText === "" ? [] : afterText.split("\n");

  // Guard LCS matrix size for huge files by falling back to whole-hunk diff
  const ops: Array<{ type: "ctx" | "del" | "add"; line: string }> = [];
  if (aLines.length * bLines.length > 400_000) {
    for (const line of aLines) ops.push({ type: "del", line });
    for (const line of bLines) ops.push({ type: "add", line });
  } else {
    const m = aLines.length;
    const n = bLines.length;
    const dp: Int32Array[] = Array.from({ length: m + 1 }, () => new Int32Array(n + 1));
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        if (aLines[i] === bLines[j]) {
          dp[i][j] = dp[i + 1][j + 1] + 1;
        } else {
          dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1]);
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (aLines[i] === bLines[j]) {
        ops.push({ type: "ctx", line: aLines[i] });
        i++;
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        ops.push({ type: "del", line: aLines[i] });
        i++;
      } else {
        ops.push({ type: "add", line: bLines[j] });
        j++;
      }
    }
    while (i < m) {
      ops.push({ type: "del", line: aLines[i++] });
    }
    while (j < n) {
      ops.push({ type: "add", line: bLines[j++] });
    }
  }

  const out: string[] = [
    `--- a/${label}`,
    `+++ b/${label}`,
    `@@ -${aLines.length === 0 ? 0 : 1},${aLines.length} +${bLines.length === 0 ? 0 : 1},${bLines.length} @@`,
  ];
  for (const op of ops) {
    const prefix = op.type === "ctx" ? " " : op.type === "del" ? "-" : "+";
    out.push(`${prefix}${op.line}`);
  }
  return out.join("\n") + "\n";
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

/**
 * Computes deterministic sha256 fingerprint of `{ kind, targets, change }` (§3.3).
 */
export function computeFingerprint(
  kind: ProposalKind,
  targets: readonly string[],
  change: Record<string, unknown>,
): string {
  const sortedTargets = [...targets].sort();
  const payload = canonicalJson({ kind, targets: sortedTargets, change });
  return createHash("sha256").update(payload, "utf8").digest("hex");
}

export interface ThemeValidationContext {
  digestThreadIds: ReadonlySet<string>;
  synthThreadId: string | null;
  knowledgeRoots: readonly string[];
  includedKbDocs: ReadonlySet<string>; // canonical "kb:<rootPath>/<relPath>"
  includedContractPaths: ReadonlySet<string>; // relPath e.g. "AGENTS.md", "docs/adr/0085-..."
}

export interface DroppedThemeSource {
  themeId: string;
  kind: "thread" | "doc";
  ref: string;
}

export type ValidateThemesResult =
  | { ok: true; themes: DreamTheme[]; droppedSources: DroppedThemeSource[] }
  | { ok: false; error: "synth-schema-mismatch"; detail: string };

/**
 * Normalizes a prompt doc reference to stored `kb:<rootPath>/<relPath>` or `contract:<relPath>` (§7.6 p.0).
 * Returns null if the path was not present in the prompt.
 */
export function normalizePromptDocRef(
  rawRef: string,
  ctx: Pick<ThemeValidationContext, "knowledgeRoots" | "includedKbDocs" | "includedContractPaths">,
): string | null {
  const trimmed = rawRef.trim();
  if (!trimmed) return null;

  // Already prefixed with contract:
  if (trimmed.startsWith("contract:")) {
    const rel = trimmed.slice("contract:".length);
    if (ctx.includedContractPaths.has(rel)) {
      return `contract:${rel}`;
    }
    return null;
  }

  // Already prefixed with kb:
  if (trimmed.startsWith("kb:")) {
    if (ctx.includedKbDocs.has(trimmed)) {
      return trimmed;
    }
    return null;
  }

  // Indexed KB path: "<rootIdx>:<relPath>" or "[root <idx>] <relPath>"
  const idxMatch = /^(\d+):(.+)$/.exec(trimmed);
  if (idxMatch) {
    const idx = Number(idxMatch[1]);
    const rel = idxMatch[2].replace(/^\/+/, "");
    const rootPath = ctx.knowledgeRoots[idx];
    if (rootPath) {
      const candidate = `kb:${rootPath}/${rel}`;
      if (ctx.includedKbDocs.has(candidate)) {
        return candidate;
      }
    }
    return null;
  }

  // Bare contract path from repo root
  if (ctx.includedContractPaths.has(trimmed)) {
    return `contract:${trimmed}`;
  }

  // Bare KB path if uniquely matched across includedKbDocs
  const matchingKb: string[] = [];
  for (const kbDoc of ctx.includedKbDocs) {
    if (kbDoc.endsWith(`/${trimmed}`)) {
      matchingKb.push(kbDoc);
    }
  }
  if (matchingKb.length === 1) {
    return matchingKb[0];
  }

  return null;
}

/**
 * Validates and normalizes `themes[]` returned by Stage 2 (§7.6 p.0).
 */
export function validateThemes(
  themes: readonly DreamTheme[],
  ctx: ThemeValidationContext,
): ValidateThemesResult {
  const seenIds = new Set<string>();
  const out: DreamTheme[] = [];
  const droppedSources: DroppedThemeSource[] = [];

  for (const theme of themes) {
    if (RESERVED_THEME_IDS.has(theme.themeId)) {
      return {
        ok: false,
        error: "synth-schema-mismatch",
        detail: `Reserved themeId "${theme.themeId}" cannot be emitted by Stage 2`,
      };
    }
    if (seenIds.has(theme.themeId)) {
      return {
        ok: false,
        error: "synth-schema-mismatch",
        detail: `Duplicate themeId "${theme.themeId}"`,
      };
    }
    seenIds.add(theme.themeId);

    const validThreads: string[] = [];
    const seenT = new Set<string>();
    for (const tid of theme.sourceThreadIds) {
      if (tid === ctx.synthThreadId || !ctx.digestThreadIds.has(tid)) {
        droppedSources.push({ themeId: theme.themeId, kind: "thread", ref: tid });
        continue;
      }
      if (!seenT.has(tid)) {
        seenT.add(tid);
        validThreads.push(tid);
      }
    }

    const validDocs: string[] = [];
    const seenD = new Set<string>();
    for (const doc of theme.sourceDocPaths) {
      const norm = normalizePromptDocRef(doc, ctx);
      if (!norm) {
        droppedSources.push({ themeId: theme.themeId, kind: "doc", ref: doc });
        continue;
      }
      if (!seenD.has(norm)) {
        seenD.add(norm);
        validDocs.push(norm);
      }
    }

    out.push({
      themeId: theme.themeId,
      title: theme.title,
      meaningSummary: theme.meaningSummary,
      sourceThreadIds: validThreads,
      sourceDocPaths: validDocs,
    });
  }

  return { ok: true, themes: out, droppedSources };
}

/**
 * Scores a proposal using the 6-signal REM / Deep-Sleep formula (§7.6 p.6).
 */
export function scoreProposal(input: {
  kind: ProposalKind;
  modelSignals: ModelSignals;
  evidenceRefs: readonly EvidenceRef[];
  now: number;
  resolveRefTimestamp: (ref: EvidenceRef) => number | null;
}): ScoreBreakdown {
  const { kind, modelSignals, evidenceRefs, now, resolveRefTimestamp } = input;

  const distinctPairs = new Set<string>();
  const distinctThreadIds = new Set<string>();
  let hasSignalOrContract = false;
  let maxTimestamp: number | null = null;

  for (const e of evidenceRefs) {
    distinctPairs.add(`${e.type}\0${e.ref}`);
    if (e.type === "thread") {
      distinctThreadIds.add(e.ref);
    }
    if (e.type === "signal" || (e.type === "file" && e.ref.startsWith("contract:"))) {
      hasSignalOrContract = true;
    }
    const ts = resolveRefTimestamp(e);
    if (ts !== null && (maxTimestamp === null || ts > maxTimestamp)) {
      maxTimestamp = ts;
    }
  }

  const frequency = Math.min(100, 20 * distinctPairs.size);

  let diversity: number;
  let recency: number;

  if (kind === "memory.promote") {
    diversity = Math.min(100, 34 * distinctThreadIds.size);
    if (maxTimestamp === null) {
      recency = 0;
    } else {
      const ageDays = Math.max(0, (now - maxTimestamp) / 86_400_000);
      recency = Math.round(100 * Math.exp(-ageDays / 14));
    }
  } else {
    diversity = Math.min(100, 34 * distinctPairs.size);
    if (hasSignalOrContract) {
      recency = 100;
    } else {
      let expRecency = 0;
      if (maxTimestamp !== null) {
        const ageDays = Math.max(0, (now - maxTimestamp) / 86_400_000);
        expRecency = Math.round(100 * Math.exp(-ageDays / 14));
      }
      recency = Math.max(HYGIENE_RECENCY_BASE, expRecency);
    }
  }

  const score = Math.round(
    0.3 * modelSignals.relevance +
      0.24 * frequency +
      0.15 * diversity +
      0.15 * recency +
      0.1 * modelSignals.consolidation +
      0.06 * modelSignals.richness,
  );

  return {
    relevance: modelSignals.relevance,
    frequency,
    diversity,
    recency,
    consolidation: modelSignals.consolidation,
    richness: modelSignals.richness,
    score,
  };
}

export interface ThreadDigestMeta {
  id: string;
  createdAt: number;
  parentThreadId: string | null;
}

export interface ValidateDraftsContext {
  projectId: string;
  themes: readonly DreamTheme[];
  memories: readonly MemoryRecord[];
  signals: readonly DreamSignal[];
  knowledgeRoots: readonly string[];
  knowledgeFiles: readonly KnowledgeFile[];
  includedKbDocs: ReadonlySet<string>;
  includedContractPaths: ReadonlySet<string>;
  digestThreads: ReadonlyMap<string, ThreadDigestMeta>;
  synthThreadId: string | null;
  dreamsExportPath: string;
  minScore: number;
  now?: number;
}

export interface ValidatedProposal {
  kind: ProposalKind;
  semanticTitle: string;
  themeId: string;
  rationale: string;
  payload: Record<string, unknown>;
  beforeObj: unknown;
  afterObj: unknown;
  beforeText: string;
  afterText: string;
  signals: ScoreBreakdown;
  score: number;
  evidenceRefs: EvidenceRef[];
  fingerprint: string;
}

export interface DroppedDraft {
  kind: string;
  reason: string;
  detail?: string;
}

export interface ValidateDraftsResult {
  accepted: ValidatedProposal[];
  dropped: DroppedDraft[];
}

function sha256Hex(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

/**
 * Checks whether two thread IDs are independent for `memory.promote` (§7.6 p.3):
 * different values, both in digests, neither is synth thread, and not directly
 * linked via `parentThreadId`.
 */
export function hasTwoIndependentThreads(
  evidenceRefs: readonly EvidenceRef[],
  digestThreads: ReadonlyMap<string, ThreadDigestMeta>,
  synthThreadId: string | null,
): boolean {
  const validIds: string[] = [];
  const seen = new Set<string>();

  for (const e of evidenceRefs) {
    if (e.type !== "thread") continue;
    if (e.ref === synthThreadId) continue;
    if (!digestThreads.has(e.ref)) continue;
    if (!seen.has(e.ref)) {
      seen.add(e.ref);
      validIds.push(e.ref);
    }
  }

  if (validIds.length < 2) return false;

  for (let i = 0; i < validIds.length; i++) {
    const a = digestThreads.get(validIds[i])!;
    for (let j = i + 1; j < validIds.length; j++) {
      const b = digestThreads.get(validIds[j])!;
      if (a.parentThreadId !== b.id && b.parentThreadId !== a.id) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Post-validates Stage 2 proposal drafts (§7.6).
 */
export async function validateDrafts(
  drafts: readonly ProposalDraft[],
  ctx: ValidateDraftsContext,
): Promise<ValidateDraftsResult> {
  const now = ctx.now ?? Date.now();
  const accepted: ValidatedProposal[] = [];
  const dropped: DroppedDraft[] = [];

  const themeIds = new Set(ctx.themes.map((t) => t.themeId));
  const memoryById = new Map(ctx.memories.map((m) => [m.id, m]));
  const kbByCanonical = new Map(ctx.knowledgeFiles.map((f) => [f.canonicalPath, f]));
  const kbByRef = new Map(ctx.knowledgeFiles.map((f) => [`kb:${f.rootPath}/${f.relPath}`, f]));

  const brokenPathMemoryIds = new Set(
    ctx.signals
      .filter((s) => s.code === "memory.broken-path" && s.scope === "memory")
      .map((s) => s.ref),
  );

  const seenFingerprints = new Set<string>();

  const resolveRefTimestamp = (e: EvidenceRef): number | null => {
    if (e.type === "thread") {
      return ctx.digestThreads.get(e.ref)?.createdAt ?? null;
    }
    if (e.type === "memory") {
      return memoryById.get(e.ref)?.updatedAt ?? null;
    }
    if (e.type === "file") {
      return kbByRef.get(e.ref)?.mtimeMs ?? null;
    }
    return null;
  };

  for (const draft of drafts) {
    // 0. Theme existence + normalize file evidenceRefs (§7.6 p.0)
    if (!themeIds.has(draft.themeId)) {
      dropped.push({ kind: draft.kind, reason: "unknown-theme", detail: draft.themeId });
      continue;
    }

    const normalizedEvidence: EvidenceRef[] = [];
    for (const e of draft.evidenceRefs) {
      if (e.type !== "file") {
        normalizedEvidence.push(e);
        continue;
      }
      const norm = normalizePromptDocRef(e.ref, {
        knowledgeRoots: ctx.knowledgeRoots,
        includedKbDocs: ctx.includedKbDocs,
        includedContractPaths: ctx.includedContractPaths,
      });
      if (norm !== null) {
        normalizedEvidence.push({ ...e, ref: norm });
      }
    }
    if (normalizedEvidence.length === 0) {
      dropped.push({ kind: draft.kind, reason: "invalid-evidence" });
      continue;
    }

    let finalKind: ProposalKind = draft.kind;
    let payload: Record<string, unknown>;
    let beforeObj: unknown;
    let afterObj: unknown;
    let targets: string[];
    let fpChange: Record<string, unknown>;

    if (draft.kind === "memory.merge") {
      const keep = memoryById.get(draft.keepId);
      if (!keep) {
        dropped.push({ kind: draft.kind, reason: "unknown-memory", detail: draft.keepId });
        continue;
      }
      const uniqueMergeIds = new Set(draft.mergeIds);
      if (uniqueMergeIds.size !== draft.mergeIds.length || uniqueMergeIds.has(draft.keepId)) {
        dropped.push({ kind: draft.kind, reason: "unknown-memory", detail: "invalid mergeIds" });
        continue;
      }
      const mergeRecords: MemoryRecord[] = [];
      let missingMerge = false;
      let pinnedInMerge = false;
      for (const mid of draft.mergeIds) {
        const rec = memoryById.get(mid);
        if (!rec) {
          missingMerge = true;
          break;
        }
        if (rec.pinned) {
          pinnedInMerge = true;
        }
        mergeRecords.push(rec);
      }
      if (missingMerge) {
        dropped.push({ kind: draft.kind, reason: "unknown-memory" });
        continue;
      }
      if (pinnedInMerge) {
        dropped.push({ kind: draft.kind, reason: "pinned-protected" });
        continue;
      }

      const nextKind = draft.kindOf ?? keep.kind;
      const nextImportance = draft.importance ?? keep.importance;
      const limitErr = validateMemoryLimits({
        summary: draft.summary,
        details: draft.details,
        tags: draft.tags,
        importance: nextImportance,
      });
      if (limitErr) {
        dropped.push({ kind: draft.kind, reason: "memory-limits", detail: limitErr });
        continue;
      }

      const mergeExpectedVersions: Record<string, number> = {};
      for (const rec of mergeRecords) {
        mergeExpectedVersions[rec.id] = rec.version;
      }

      payload = {
        keepId: keep.id,
        keepExpectedVersion: keep.version,
        mergeIds: [...draft.mergeIds],
        mergeExpectedVersions,
        summary: draft.summary,
        details: draft.details,
        tags: [...draft.tags],
        kind: nextKind,
        importance: nextImportance,
      };
      beforeObj = { keep, merge: mergeRecords };
      afterObj = {
        keep: {
          ...keep,
          summary: draft.summary,
          details: draft.details,
          tags: [...draft.tags],
          kind: nextKind,
          importance: nextImportance,
          version: keep.version + 1,
        },
      };
      targets = [keep.id, ...draft.mergeIds];
      fpChange = {
        keepId: keep.id,
        mergeIds: [...draft.mergeIds].sort(),
        summary: draft.summary,
        details: draft.details,
        tags: [...draft.tags].sort(),
        kind: nextKind,
        importance: nextImportance,
      };
    } else if (draft.kind === "memory.update") {
      const mem = memoryById.get(draft.memoryId);
      if (!mem) {
        dropped.push({ kind: draft.kind, reason: "unknown-memory", detail: draft.memoryId });
        continue;
      }
      const limitErr = validateMemoryLimits({
        summary: draft.summary,
        details: draft.details,
        tags: draft.tags,
        importance: draft.importance,
      });
      if (limitErr) {
        dropped.push({ kind: draft.kind, reason: "memory-limits", detail: limitErr });
        continue;
      }

      const nextMem: MemoryRecord = {
        ...mem,
        summary: draft.summary ?? mem.summary,
        details: draft.details ?? mem.details,
        kind: draft.kindOf ?? mem.kind,
        tags: draft.tags ? [...draft.tags] : [...mem.tags],
        importance: draft.importance ?? mem.importance,
        version: mem.version + 1,
      };

      if (mem.pinned) {
        // §7.6 p.4: memory.update on pinned record -> pinned.conflict with same suggested changes
        finalKind = "pinned.conflict";
        const contractRef = normalizedEvidence.find(
          (e) => e.type === "file" && e.ref.startsWith("contract:"),
        )?.ref;
        const conflictType = contractRef
          ? "contract-contradiction"
          : brokenPathMemoryIds.has(mem.id)
            ? "broken-path"
            : "update-requested";
        const suggested: Record<string, unknown> = {};
        if (draft.summary !== undefined) suggested.summary = draft.summary;
        if (draft.details !== undefined) suggested.details = draft.details;
        if (draft.kindOf !== undefined) suggested.kind = draft.kindOf;
        if (draft.tags !== undefined) suggested.tags = [...draft.tags];
        if (draft.importance !== undefined) suggested.importance = draft.importance;

        payload = {
          memoryId: mem.id,
          expectedVersion: mem.version,
          conflictType,
          ...(contractRef ? { contractRef } : {}),
          suggested,
        };
        beforeObj = mem;
        afterObj = nextMem;
        targets = [mem.id];
        fpChange = { conflictType, suggested };
      } else {
        payload = {
          memoryId: mem.id,
          expectedVersion: mem.version,
          ...(draft.summary !== undefined ? { summary: draft.summary } : {}),
          ...(draft.details !== undefined ? { details: draft.details } : {}),
          ...(draft.kindOf !== undefined ? { kind: draft.kindOf } : {}),
          ...(draft.tags !== undefined ? { tags: [...draft.tags] } : {}),
          ...(draft.importance !== undefined ? { importance: draft.importance } : {}),
        };
        beforeObj = mem;
        afterObj = nextMem;
        targets = [mem.id];
        fpChange = {
          summary: draft.summary,
          details: draft.details,
          kind: draft.kindOf,
          tags: draft.tags ? [...draft.tags].sort() : undefined,
          importance: draft.importance,
        };
      }
    } else if (draft.kind === "memory.prune") {
      const mem = memoryById.get(draft.memoryId);
      if (!mem) {
        dropped.push({ kind: draft.kind, reason: "unknown-memory", detail: draft.memoryId });
        continue;
      }

      if (mem.pinned) {
        // §7.6 p.4: pinned prune -> pinned.conflict ONLY if broken-path signal or contract evidenceRef; else drop
        const hasBrokenPath = brokenPathMemoryIds.has(mem.id);
        const contractRef = normalizedEvidence.find(
          (e) => e.type === "file" && e.ref.startsWith("contract:"),
        )?.ref;
        if (!hasBrokenPath && !contractRef) {
          dropped.push({ kind: draft.kind, reason: "pinned-protected", detail: mem.id });
          continue;
        }
        finalKind = "pinned.conflict";
        const conflictType = hasBrokenPath ? "broken-path" : "contract-contradiction";
        payload = {
          memoryId: mem.id,
          expectedVersion: mem.version,
          conflictType,
          ...(contractRef ? { contractRef } : {}),
          suggested: {},
        };
        beforeObj = mem;
        afterObj = null;
        targets = [mem.id];
        fpChange = { conflictType, suggested: {} };
      } else {
        payload = {
          memoryId: mem.id,
          expectedVersion: mem.version,
        };
        beforeObj = mem;
        afterObj = null;
        targets = [mem.id];
        fpChange = { op: "prune" };
      }
    } else if (draft.kind === "memory.promote") {
      const limitErr = validateMemoryLimits({
        name: draft.name,
        summary: draft.summary,
        details: draft.details,
        reason: draft.reason,
        tags: draft.tags,
        importance: draft.importance,
      });
      if (limitErr) {
        dropped.push({ kind: draft.kind, reason: "memory-limits", detail: limitErr });
        continue;
      }

      if (!hasTwoIndependentThreads(normalizedEvidence, ctx.digestThreads, ctx.synthThreadId)) {
        dropped.push({ kind: draft.kind, reason: "promote-evidence" });
        continue;
      }

      const targetProjectId = draft.scope === "project" ? ctx.projectId : null;
      const nameTaken = ctx.memories.some(
        (m) => m.scope === draft.scope && m.projectId === targetProjectId && m.name === draft.name,
      );
      if (nameTaken) {
        dropped.push({ kind: draft.kind, reason: "name-taken", detail: draft.name });
        continue;
      }

      payload = {
        scope: draft.scope,
        projectId: targetProjectId,
        name: draft.name,
        summary: draft.summary,
        details: draft.details,
        kind: draft.kindOf,
        tags: [...draft.tags],
        importance: draft.importance,
        reason: draft.reason,
      };
      beforeObj = null;
      afterObj = {
        scope: draft.scope,
        projectId: targetProjectId,
        name: draft.name,
        kind: draft.kindOf,
        importance: draft.importance,
        pinned: false,
        tags: [...draft.tags],
        summary: draft.summary,
        details: draft.details,
      };
      targets = [`${draft.scope}:${targetProjectId ?? ""}:${draft.name}`];
      fpChange = {
        scope: draft.scope,
        name: draft.name,
        summary: draft.summary,
        details: draft.details,
        kind: draft.kindOf,
        tags: [...draft.tags].sort(),
        importance: draft.importance,
      };
    } else {
      // kb.patch
      const rootPath = ctx.knowledgeRoots[draft.root];
      if (!rootPath) {
        dropped.push({ kind: draft.kind, reason: "path-guard:bad-root" });
        continue;
      }

      const guard = await checkKbPath({
        roots: ctx.knowledgeRoots,
        rootPath,
        relPath: draft.path,
        mode: draft.mode,
        dreamsExportPath: ctx.dreamsExportPath,
      });
      if (!guard.ok) {
        dropped.push({ kind: draft.kind, reason: `path-guard:${guard.reason}`, detail: draft.path });
        continue;
      }

      if (draft.mode === "edit") {
        let currentContent: string;
        const cached = kbByCanonical.get(guard.canonicalPath);
        if (cached) {
          currentContent = cached.content;
        } else {
          try {
            currentContent = await readFile(guard.canonicalPath, "utf8");
          } catch {
            dropped.push({ kind: draft.kind, reason: "patch-mismatch", detail: "file-not-found" });
            continue;
          }
        }

        let updatedContent = currentContent;
        let mismatch = false;
        for (const edit of draft.edits) {
          const firstIdx = updatedContent.indexOf(edit.find);
          if (firstIdx === -1) {
            mismatch = true;
            break;
          }
          const secondIdx = updatedContent.indexOf(edit.find, firstIdx + 1);
          if (secondIdx !== -1) {
            mismatch = true;
            break;
          }
          updatedContent =
            updatedContent.slice(0, firstIdx) +
            edit.replace +
            updatedContent.slice(firstIdx + edit.find.length);
        }
        if (mismatch) {
          dropped.push({ kind: draft.kind, reason: "patch-mismatch", detail: draft.path });
          continue;
        }

        const beforeSha256 = sha256Hex(currentContent);
        const afterSha256 = sha256Hex(updatedContent);
        const unifiedPatch = buildUnifiedPatch(currentContent, updatedContent, draft.path);

        payload = {
          rootPath: guard.rootReal,
          relPath: draft.path,
          mode: "edit",
          beforeSha256,
          afterSha256,
          content: updatedContent,
        };
        beforeObj = { path: guard.canonicalPath, sha256: beforeSha256, content: currentContent };
        afterObj = {
          path: guard.canonicalPath,
          sha256: afterSha256,
          content: updatedContent,
          unifiedPatch,
        };
        targets = [guard.canonicalPath];
        fpChange = { mode: "edit", afterSha256 };
      } else {
        // mode === "create"
        let exists = false;
        try {
          await lstat(guard.canonicalPath);
          exists = true;
        } catch {
          exists = false;
        }
        if (exists) {
          dropped.push({ kind: draft.kind, reason: "create-exists", detail: draft.path });
          continue;
        }

        const afterSha256 = sha256Hex(draft.content);
        const unifiedPatch = buildUnifiedPatch("", draft.content, draft.path);

        payload = {
          rootPath: guard.rootReal,
          relPath: draft.path,
          mode: "create",
          beforeSha256: null,
          afterSha256,
          content: draft.content,
        };
        beforeObj = { path: guard.canonicalPath, sha256: null, content: null };
        afterObj = {
          path: guard.canonicalPath,
          sha256: afterSha256,
          content: draft.content,
          unifiedPatch,
        };
        targets = [guard.canonicalPath];
        fpChange = { mode: "create", afterSha256 };
      }
    }

    // 6. Scoring (§7.6 p.6)
    const breakdown = scoreProposal({
      kind: finalKind,
      modelSignals: draft.signals,
      evidenceRefs: normalizedEvidence,
      now,
      resolveRefTimestamp,
    });

    if (breakdown.score < ctx.minScore) {
      dropped.push({
        kind: finalKind,
        reason: "below-threshold",
        detail: `score ${breakdown.score} < ${ctx.minScore}`,
      });
      continue;
    }

    // 7. Fingerprint dedup within the same run
    const fingerprint = computeFingerprint(finalKind, targets, fpChange);
    if (seenFingerprints.has(fingerprint)) {
      dropped.push({ kind: finalKind, reason: "duplicate", detail: fingerprint });
      continue;
    }
    seenFingerprints.add(fingerprint);

    const { beforeText, afterText } = renderProposalTexts(finalKind, beforeObj, afterObj);

    accepted.push({
      kind: finalKind,
      semanticTitle: draft.semanticTitle,
      themeId: draft.themeId,
      rationale: draft.rationale,
      payload,
      beforeObj,
      afterObj,
      beforeText,
      afterText,
      signals: breakdown,
      score: breakdown.score,
      evidenceRefs: normalizedEvidence,
      fingerprint,
    });
  }

  return { accepted, dropped };
}

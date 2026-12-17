import { execFile } from "node:child_process";
import { lstat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import {
  computeFingerprint,
  proposalPayloadSchemas,
  renderProposalTexts,
  scoreProposal,
  type DreamTheme,
  type EvidenceRef,
  type StoredMemoryPreview,
  type ValidatedProposal,
} from "./proposals.js";

export const execFileAsync = promisify(execFile);

export const ORCH_REVIEW_OUTPUT_READS_MAX = 30;
export const ORCH_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
export const ORCH_WORKER_TIMEOUT_MS = 10_000;
export const ORCH_WORKER_MAX_BUFFER = 4 * 1024 * 1024;
export const ROLE_PACK_THEME_ID = "role-pack-review-hints";

const MAX_FINDINGS_PER_VERDICT = 50;
const MAX_CHANGES_OUTPUT_BYTES = 8 * 1024;
const MAX_BULLETS_PER_OUTPUT = 20;
const MIN_BULLET_LEN = 12;
const MAX_BULLET_LEN = 300;
const MIN_OCCURRENCES = 3;
const MIN_DISTINCT_TASKS = 3;

/**
 * Self-contained CommonJS worker executed strictly inside a short-lived child
 * OS process (`execFileAsync(process.execPath, [...])`) so `bb-server` never
 * loads a second SQLite driver against orchestrator's `data.db` (POSIX fcntl
 * lock isolation, ADR-0085 alternative 8, dreaming.md §14.2 p.2).
 */
export const READONLY_ORCH_QUERY_SCRIPT = `"use strict";
const dbPath = process.argv[1];
const projectId = process.argv[2];
const sinceMs = Number(process.argv[3]);
if (!dbPath || !projectId || !Number.isFinite(sinceMs)) {
  process.stderr.write("invalid-args");
  process.exit(2);
}
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(dbPath, { readOnly: true });
try {
  db.exec("PRAGMA query_only = ON");
  db.exec("PRAGMA busy_timeout = 2000");

  const requiredSchema = {
    events: ["id", "kind", "payload", "created_at"],
    delegations: ["id", "task_key", "level", "status", "project_id", "thread_id", "role_pack", "role_pack_rev"],
    role_pack_revisions: ["id", "scope", "pack_id", "name", "extends", "body_markdown"],
    role_packs: ["scope", "pack_id", "active_rev", "active"],
  };

  for (const [table, cols] of Object.entries(requiredSchema)) {
    const info = db.prepare("PRAGMA table_info(" + table + ")").all();
    const present = new Set(info.map((r) => String(r.name)));
    for (const col of cols) {
      if (!present.has(col)) {
        process.stdout.write(JSON.stringify({ available: false, reason: "orchestrator-schema-unsupported" }));
        process.exit(0);
      }
    }
  }

  const maxRow = db.prepare("SELECT MAX(id) AS max_id FROM events").get();
  const maxEventId = maxRow && maxRow.max_id != null ? Number(maxRow.max_id) : 0;
  const minId = Math.max(0, maxEventId - 20000);

  const eventRows = db
    .prepare("SELECT id, payload, created_at FROM events WHERE id > ? AND kind = 'review.verdict' AND created_at >= ? ORDER BY id")
    .all(minId, sinceMs);

  const stmtReviewDeleg = db.prepare(
    "SELECT id, task_key, project_id, thread_id FROM delegations WHERE id = ?"
  );
  const stmtExecDeleg = db.prepare(
    "SELECT id, role_pack, role_pack_rev FROM delegations WHERE task_key = ? AND id < ? AND role_pack_rev IS NOT NULL ORDER BY id DESC LIMIT 1"
  );
  const stmtRevMeta = db.prepare(
    "SELECT scope, pack_id, name, extends FROM role_pack_revisions WHERE id = ?"
  );
  const stmtActivePack = db.prepare(
    "SELECT active_rev, active FROM role_packs WHERE scope = ? AND pack_id = ?"
  );
  const stmtActiveBody = db.prepare(
    "SELECT body_markdown FROM role_pack_revisions WHERE id = ?"
  );

  const skipped = { otherProject: 0, verdict: 0, badJson: 0, noExecutor: 0, noPack: 0 };
  const verdicts = [];
  const packsMap = new Map();

  for (const ev of eventRows) {
    let parsed;
    try {
      parsed = JSON.parse(String(ev.payload));
    } catch {
      skipped.badJson++;
      continue;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      skipped.badJson++;
      continue;
    }
    if (parsed.project !== projectId) {
      skipped.otherProject++;
      continue;
    }
    if (parsed.verdict !== "REJECT" && parsed.verdict !== "CHANGES") {
      skipped.verdict++;
      continue;
    }
    const rawDelegId = parsed.delegationId;
    if (typeof rawDelegId !== "number" || !Number.isInteger(rawDelegId) || rawDelegId <= 0) {
      skipped.badJson++;
      continue;
    }

    const reviewDeleg = stmtReviewDeleg.get(rawDelegId);
    if (!reviewDeleg) {
      skipped.noExecutor++;
      continue;
    }
    if (reviewDeleg.project_id != null && String(reviewDeleg.project_id) !== projectId) {
      skipped.otherProject++;
      continue;
    }

    const taskKey =
      typeof reviewDeleg.task_key === "string" && reviewDeleg.task_key.length > 0
        ? reviewDeleg.task_key
        : typeof parsed.task === "string" && parsed.task.length > 0
          ? parsed.task
          : "";
    if (!taskKey) {
      skipped.noExecutor++;
      continue;
    }

    const execDeleg = stmtExecDeleg.get(taskKey, Number(reviewDeleg.id));
    if (!execDeleg || execDeleg.role_pack_rev == null) {
      skipped.noExecutor++;
      continue;
    }

    const revMeta = stmtRevMeta.get(Number(execDeleg.role_pack_rev));
    if (!revMeta) {
      skipped.noPack++;
      continue;
    }

    const packRow = stmtActivePack.get(String(revMeta.scope), String(revMeta.pack_id));
    if (!packRow || Number(packRow.active) !== 1) {
      skipped.noPack++;
      continue;
    }

    const bodyRow = stmtActiveBody.get(Number(packRow.active_rev));
    if (!bodyRow) {
      skipped.noPack++;
      continue;
    }

    const packKey = String(revMeta.scope) + "\\0" + String(revMeta.pack_id);
    if (!packsMap.has(packKey)) {
      packsMap.set(packKey, {
        scope: String(revMeta.scope),
        packId: String(revMeta.pack_id),
        name: String(revMeta.name),
        extends: String(revMeta.extends),
        activeRev: Number(packRow.active_rev),
        bodyMarkdown: String(bodyRow.body_markdown),
      });
    }

    const threadId =
      typeof parsed.threadId === "string" && parsed.threadId.length > 0
        ? parsed.threadId
        : typeof reviewDeleg.thread_id === "string" && reviewDeleg.thread_id.length > 0
          ? reviewDeleg.thread_id
          : null;

    const blockers =
      typeof parsed.blockers === "number" && Number.isFinite(parsed.blockers)
        ? Math.trunc(parsed.blockers)
        : null;

    const findings =
      parsed.verdict === "REJECT" && Array.isArray(parsed.findings)
        ? parsed.findings.slice(0, ${MAX_FINDINGS_PER_VERDICT})
        : [];

    verdicts.push({
      eventId: Number(ev.id),
      delegationId: Number(reviewDeleg.id),
      createdAt: Number(ev.created_at),
      task: String(taskKey),
      verdict: parsed.verdict,
      blockers,
      threadId,
      findings,
      scope: String(revMeta.scope),
      packId: String(revMeta.pack_id),
    });
  }

  process.stdout.write(
    JSON.stringify({
      available: true,
      maxEventId,
      skipped,
      verdicts,
      packs: Array.from(packsMap.values()),
    })
  );
} finally {
  db.close();
}
`;

const workerSkippedSchema = z
  .object({
    otherProject: z.number().int().min(0),
    verdict: z.number().int().min(0),
    badJson: z.number().int().min(0),
    noExecutor: z.number().int().min(0),
    noPack: z.number().int().min(0),
  })
  .strict();

export const workerVerdictSchema = z
  .object({
    eventId: z.number().int().positive(),
    delegationId: z.number().int().positive(),
    createdAt: z.number(),
    task: z.string().min(1),
    verdict: z.enum(["REJECT", "CHANGES"]),
    blockers: z.number().int().nullable(),
    threadId: z.string().min(1).nullable(),
    findings: z.array(z.unknown()).max(MAX_FINDINGS_PER_VERDICT),
    scope: z.string().min(1),
    packId: z.string().min(1),
  })
  .strict();

export type WorkerVerdict = z.infer<typeof workerVerdictSchema>;

export const workerPackSchema = z
  .object({
    scope: z.string().min(1),
    packId: z.string().min(1),
    name: z.string(),
    extends: z.string(),
    activeRev: z.number().int(),
    bodyMarkdown: z.string(),
  })
  .strict();

export type WorkerPack = z.infer<typeof workerPackSchema>;

export const orchestratorWorkerOutputSchema = z.union([
  z
    .object({
      available: z.literal(false),
      reason: z.literal("orchestrator-schema-unsupported"),
    })
    .strict(),
  z
    .object({
      available: z.literal(true),
      maxEventId: z.number().int().min(0),
      skipped: workerSkippedSchema,
      verdicts: z.array(workerVerdictSchema),
      packs: z.array(workerPackSchema),
    })
    .strict(),
]);

export type OrchestratorWorkerOutput = z.infer<typeof orchestratorWorkerOutputSchema>;

export type OrchestratorPhaseAFailureReason =
  | "orchestrator-db-missing"
  | "orchestrator-schema-unsupported"
  | "orchestrator-worker-failed";

export type OrchestratorPhaseAResult =
  | {
      available: true;
      data: Extract<OrchestratorWorkerOutput, { available: true }>;
    }
  | {
      available: false;
      reason: OrchestratorPhaseAFailureReason;
      workerFailureKind?: "exit" | "timeout" | "output";
    };

export type ExecFileLike = (
  file: string,
  args: readonly string[],
  options: {
    timeout: number;
    maxBuffer: number;
    env?: NodeJS.ProcessEnv;
  },
) => Promise<{ stdout: string; stderr: string }>;

export interface OrchestratorThreadsOutputApi {
  output(args: { threadId: string }): Promise<{ output: string | null }>;
}

export interface OrchestratorConnectorSummary {
  available: boolean;
  reason?: OrchestratorPhaseAFailureReason;
  workerFailureKind?: "exit" | "timeout" | "output";
  maxEventId?: number;
  verdictCount: number;
  changesReads: number;
  changesReadErrors: number;
  changesReadEmpty: number;
  proposalCount: number;
  skipped?: {
    otherProject: number;
    verdict: number;
    badJson: number;
    noExecutor: number;
    noPack: number;
  };
}

export interface OrchestratorConnectorResult {
  available: boolean;
  reason?: OrchestratorPhaseAFailureReason;
  workerFailureKind?: "exit" | "timeout" | "output";
  proposals: ValidatedProposal[];
  theme: DreamTheme | null;
  summary: OrchestratorConnectorSummary;
}

/**
 * Resolves the BB data directory in the exact §14.2 p.1 / ADR-0058 p.5 chain:
 * `bb.server.experimental_dataDir` -> `process.env.BB_DATA_DIR` -> `join(homedir(), ".bb")`.
 */
export function resolveOrchestratorDataDir(
  serverApi?: { experimental_dataDir?: string } | null,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const fromServer =
    typeof serverApi?.experimental_dataDir === "string"
      ? serverApi.experimental_dataDir.trim()
      : "";
  if (fromServer.length > 0) return fromServer;

  const fromEnv = typeof env.BB_DATA_DIR === "string" ? env.BB_DATA_DIR.trim() : "";
  if (fromEnv.length > 0) return fromEnv;

  return path.join(homedir(), ".bb");
}

export function resolveOrchestratorDbPath(dataDir: string): string {
  return path.join(dataDir, "plugins", "orchestrator", "data.db");
}

export function buildWorkerEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  versions: Partial<NodeJS.ProcessVersions> = process.versions,
): NodeJS.ProcessEnv {
  if (versions.electron) {
    return { ...baseEnv, ELECTRON_RUN_AS_NODE: "1" };
  }
  return baseEnv;
}

/**
 * Phase A: checks `<dataDir>/plugins/orchestrator/data.db` with `lstat`, then
 * executes `READONLY_ORCH_QUERY_SCRIPT` in a short-lived child Node process
 * and strictly validates stdout via `orchestratorWorkerOutputSchema`.
 */
export async function runOrchestratorPhaseA(input: {
  dataDir: string;
  projectId: string;
  sinceMs: number;
  execFileFn?: ExecFileLike;
  env?: NodeJS.ProcessEnv;
  versions?: Partial<NodeJS.ProcessVersions>;
  timeoutMs?: number;
  maxBuffer?: number;
}): Promise<OrchestratorPhaseAResult> {
  const dbPath = resolveOrchestratorDbPath(input.dataDir);

  try {
    const st = await lstat(dbPath);
    if (!st.isFile()) {
      return { available: false, reason: "orchestrator-db-missing" };
    }
  } catch {
    return { available: false, reason: "orchestrator-db-missing" };
  }

  const execFn: ExecFileLike =
    input.execFileFn ??
    ((file, args, options) =>
      execFileAsync(file, [...args], {
        timeout: options.timeout,
        maxBuffer: options.maxBuffer,
        env: options.env,
        encoding: "utf8",
      }));

  const workerEnv = buildWorkerEnv(input.env ?? process.env, input.versions ?? process.versions);

  let stdout: string;
  try {
    const res = await execFn(
      process.execPath,
      [
        "--disable-warning=ExperimentalWarning",
        "-e",
        READONLY_ORCH_QUERY_SCRIPT,
        "--",
        dbPath,
        input.projectId,
        String(Math.trunc(input.sinceMs)),
      ],
      {
        timeout: input.timeoutMs ?? ORCH_WORKER_TIMEOUT_MS,
        maxBuffer: input.maxBuffer ?? ORCH_WORKER_MAX_BUFFER,
        env: workerEnv,
      },
    );
    stdout = res.stdout;
  } catch (err) {
    const e = err as {
      killed?: boolean;
      signal?: string | null;
      code?: string | number | null;
      message?: string;
    };
    if (e?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" || String(e?.message ?? "").includes("maxBuffer")) {
      return {
        available: false,
        reason: "orchestrator-worker-failed",
        workerFailureKind: "output",
      };
    }
    if (e?.killed === true || e?.signal === "SIGTERM" || e?.code === "ETIMEDOUT") {
      return {
        available: false,
        reason: "orchestrator-worker-failed",
        workerFailureKind: "timeout",
      };
    }
    return {
      available: false,
      reason: "orchestrator-worker-failed",
      workerFailureKind: "exit",
    };
  }

  if (typeof stdout !== "string" || stdout.trim().length === 0) {
    return {
      available: false,
      reason: "orchestrator-worker-failed",
      workerFailureKind: "output",
    };
  }

  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    return {
      available: false,
      reason: "orchestrator-worker-failed",
      workerFailureKind: "output",
    };
  }

  const parsed = orchestratorWorkerOutputSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      available: false,
      reason: "orchestrator-worker-failed",
      workerFailureKind: "output",
    };
  }

  if (!parsed.data.available) {
    return {
      available: false,
      reason: parsed.data.reason,
    };
  }

  return {
    available: true,
    data: parsed.data,
  };
}

/**
 * Common normalization for `REJECT` findings, `CHANGES` list items, and
 * `body_markdown` deduplication (§14.2 p.5): lowercase, replace paths, task
 * keys, SHAs, and numbers with placeholders, collapse whitespace.
 */
export function normalizeReviewFindingText(text: string): string {
  return text
    .toLowerCase()
    // Absolute or relative file paths with at least one slash
    .replace(/(?:\/[\w.@+-]+)+(?:\.[a-z0-9]+)?|\b[\w.@+-]+(?:\/[\w.@+-]+)+\b/g, "<path>")
    // Task keys like PLUG-901, ABC-12
    .replace(/\b[a-z]{2,12}-\d+\b/g, "<task>")
    // Commit SHAs (40 hex chars, or 7-39 hex chars containing at least one digit)
    .replace(/\b(?:[0-9a-f]{40}|(?=[0-9a-f]{7,39}\b)(?=[0-9a-f]*\d)[0-9a-f]{7,39})\b/g, "<sha>")
    // Remaining numbers
    .replace(/\b\d+\b/g, "<num>")
    // Collapse whitespace
    .replace(/\s+/g, " ")
    .trim();
}

function sliceUtf8Bytes(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  return buf.subarray(0, maxBytes).toString("utf8");
}

/**
 * Extracts bullet / numbered list items from the first 8 KiB of a reviewer
 * `CHANGES` output (§14.2 p.5): 12..300 chars, up to 20 per output, dropping
 * the trailing JSON verdict line `{"verdict":...}`.
 */
export function extractChangesBullets(output: string): string[] {
  const head = sliceUtf8Bytes(output, MAX_CHANGES_OUTPUT_BYTES);
  const lines = head.split(/\r?\n/);
  const items: string[] = [];

  for (const rawLine of lines) {
    if (items.length >= MAX_BULLETS_PER_OUTPUT) break;
    const trimmedLine = rawLine.trim();
    if (!trimmedLine) continue;
    if (/^\{\s*"verdict"\s*:/.test(trimmedLine)) continue;

    const match = /^(?:[-*]|\d+\.)\s+(.+)$/.exec(trimmedLine);
    if (!match) continue;
    const itemText = match[1].trim();
    if (/^\{\s*"verdict"\s*:/.test(itemText)) continue;
    if (itemText.length < MIN_BULLET_LEN || itemText.length > MAX_BULLET_LEN) continue;

    items.push(itemText);
  }

  return items;
}

interface ExtractedFinding {
  keyRaw: string;
  problem: string;
  fix: string | null;
}

function extractRejectFindings(findings: readonly unknown[]): ExtractedFinding[] {
  const out: ExtractedFinding[] = [];
  for (const item of findings) {
    if (typeof item === "string") {
      const text = item.trim();
      if (!text) continue;
      out.push({ keyRaw: text, problem: text, fix: null });
      continue;
    }
    if (item && typeof item === "object" && !Array.isArray(item)) {
      const obj = item as Record<string, unknown>;
      const rawText =
        firstNonEmptyString(obj.problem, obj.summary, obj.title, obj.message);
      if (!rawText) continue;
      const category = firstNonEmptyString(obj.category);
      const fix = firstNonEmptyString(obj.fix);
      const keyRaw = category ? `${category}: ${rawText}` : rawText;
      out.push({ keyRaw, problem: rawText, fix });
    }
  }
  return out;
}

function firstNonEmptyString(...values: unknown[]): string | null {
  for (const v of values) {
    if (typeof v === "string") {
      const trimmed = v.trim();
      if (trimmed.length > 0) return trimmed;
    }
  }
  return null;
}

interface PatternBucket {
  scope: string;
  packId: string;
  normalizedKey: string;
  occurrences: number;
  taskKeys: Set<string>;
  delegationIds: Set<number>;
  formulations: Map<string, { count: number; problem: string; fix: string | null }>;
  threadEvidence: Map<string, { createdAt: number; quote: string }>;
  latestCreatedAt: number;
}

function sanitizeMemorySlug(raw: string): string {
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "pack";
}

function buildRolePackHintSemanticTitle(packId: string, hint: string): string {
  const prefix = `В чек-лист ${packId}: `;
  const full = `${prefix}${hint}`;
  if (full.length <= 120) return full;
  return `${full.slice(0, 117)}...`;
}

/**
 * Full orchestrator review-hint collector (Phase A in child process -> Phase B
 * in parent after child exits, §14.2). Deterministic; 0 LLM calls.
 */
export async function collectOrchestratorReviewHints(input: {
  projectId: string;
  dataDir: string;
  threads: OrchestratorThreadsOutputApi;
  now?: number;
  execFileFn?: ExecFileLike;
  env?: NodeJS.ProcessEnv;
  versions?: Partial<NodeJS.ProcessVersions>;
  timeoutMs?: number;
  maxBuffer?: number;
}): Promise<OrchestratorConnectorResult> {
  const now = input.now ?? Date.now();
  const sinceMs = now - ORCH_WINDOW_MS;

  // Phase A: read-only child process
  const phaseA = await runOrchestratorPhaseA({
    dataDir: input.dataDir,
    projectId: input.projectId,
    sinceMs,
    execFileFn: input.execFileFn,
    env: input.env,
    versions: input.versions,
    timeoutMs: input.timeoutMs,
    maxBuffer: input.maxBuffer,
  });

  if (!phaseA.available) {
    return {
      available: false,
      reason: phaseA.reason,
      workerFailureKind: phaseA.workerFailureKind,
      proposals: [],
      theme: null,
      summary: {
        available: false,
        reason: phaseA.reason,
        workerFailureKind: phaseA.workerFailureKind,
        verdictCount: 0,
        changesReads: 0,
        changesReadErrors: 0,
        changesReadEmpty: 0,
        proposalCount: 0,
      },
    };
  }

  // Phase B: strictly after child process has exited and closed SQLite
  const { maxEventId, skipped, verdicts, packs } = phaseA.data;
  const packMap = new Map<string, WorkerPack>();
  for (const p of packs) {
    packMap.set(`${p.scope}\0${p.packId}`, p);
  }

  const buckets = new Map<string, PatternBucket>();

  const recordPattern = (args: {
    verdict: WorkerVerdict;
    keyRaw: string;
    problem: string;
    fix: string | null;
  }) => {
    const normalizedKey = normalizeReviewFindingText(args.keyRaw);
    if (!normalizedKey) return;
    const bucketKey = `${args.verdict.scope}\0${args.verdict.packId}\0${normalizedKey}`;
    let bucket = buckets.get(bucketKey);
    if (!bucket) {
      bucket = {
        scope: args.verdict.scope,
        packId: args.verdict.packId,
        normalizedKey,
        occurrences: 0,
        taskKeys: new Set<string>(),
        delegationIds: new Set<number>(),
        formulations: new Map(),
        threadEvidence: new Map(),
        latestCreatedAt: args.verdict.createdAt,
      };
      buckets.set(bucketKey, bucket);
    }

    bucket.occurrences++;
    bucket.taskKeys.add(args.verdict.task);
    bucket.delegationIds.add(args.verdict.delegationId);
    if (args.verdict.createdAt > bucket.latestCreatedAt) {
      bucket.latestCreatedAt = args.verdict.createdAt;
    }

    const formKey = `${args.problem}\0${args.fix ?? ""}`;
    const existingForm = bucket.formulations.get(formKey);
    if (existingForm) {
      existingForm.count++;
    } else {
      bucket.formulations.set(formKey, {
        count: 1,
        problem: args.problem,
        fix: args.fix,
      });
    }

    if (args.verdict.threadId) {
      const prev = bucket.threadEvidence.get(args.verdict.threadId);
      if (!prev || args.verdict.createdAt > prev.createdAt) {
        bucket.threadEvidence.set(args.verdict.threadId, {
          createdAt: args.verdict.createdAt,
          quote: args.problem.slice(0, 500),
        });
      }
    }
  };

  // 1. Process REJECT verdicts directly from findings[]
  for (const v of verdicts) {
    if (v.verdict !== "REJECT") continue;
    const extracted = extractRejectFindings(v.findings);
    for (const f of extracted) {
      recordPattern({
        verdict: v,
        keyRaw: f.keyRaw,
        problem: f.problem,
        fix: f.fix,
      });
    }
  }

  // 2. Process CHANGES verdicts (blockers > 0, non-empty threadId), newest first, up to 30 sequential reads
  const changesCandidates = verdicts
    .filter((v) => v.verdict === "CHANGES" && v.blockers !== null && v.blockers > 0 && v.threadId !== null)
    .sort((a, b) => (b.createdAt !== a.createdAt ? b.createdAt - a.createdAt : b.eventId - a.eventId))
    .slice(0, ORCH_REVIEW_OUTPUT_READS_MAX);

  let changesReads = 0;
  let changesReadErrors = 0;
  let changesReadEmpty = 0;

  for (const v of changesCandidates) {
    if (!v.threadId) continue;
    changesReads++;
    let outputText: string | null = null;
    try {
      const res = await input.threads.output({ threadId: v.threadId });
      outputText = res?.output ?? null;
    } catch {
      changesReadErrors++;
      continue;
    }
    if (outputText === null || outputText.trim().length === 0) {
      changesReadEmpty++;
      continue;
    }
    const bullets = extractChangesBullets(outputText);
    for (const bullet of bullets) {
      recordPattern({
        verdict: v,
        keyRaw: bullet,
        problem: bullet,
        fix: null,
      });
    }
  }

  // 3. Filter buckets by threshold (>= 3 occurrences in >= 3 distinct tasks) and deduplicate against active body_markdown
  const proposals: ValidatedProposal[] = [];
  const themeThreadIds = new Set<string>();
  const themePackStats: string[] = [];

  const sortedBuckets = Array.from(buckets.values()).sort((a, b) => {
    if (b.occurrences !== a.occurrences) return b.occurrences - a.occurrences;
    if (a.packId !== b.packId) return a.packId.localeCompare(b.packId);
    return a.normalizedKey.localeCompare(b.normalizedKey);
  });

  for (const bucket of sortedBuckets) {
    if (bucket.occurrences < MIN_OCCURRENCES || bucket.taskKeys.size < MIN_DISTINCT_TASKS) {
      continue;
    }

    const pack = packMap.get(`${bucket.scope}\0${bucket.packId}`);
    if (!pack) continue;

    // Pick most frequent original formulation (problem + optional fix)
    let bestForm: { count: number; problem: string; fix: string | null } | null = null;
    for (const f of bucket.formulations.values()) {
      if (
        !bestForm ||
        f.count > bestForm.count ||
        (f.count === bestForm.count && f.problem.length < bestForm.problem.length)
      ) {
        bestForm = f;
      }
    }
    if (!bestForm) continue;

    const hint = bestForm.fix ? `${bestForm.problem} — ${bestForm.fix}` : bestForm.problem;

    // Deduplicate against active revision's body_markdown (§14.2 p.5)
    const normalizedBody = normalizeReviewFindingText(pack.bodyMarkdown);
    const normalizedProblem = normalizeReviewFindingText(bestForm.problem);
    const normalizedHint = normalizeReviewFindingText(hint);
    if (
      (normalizedHint && normalizedBody.includes(normalizedHint)) ||
      (normalizedProblem && normalizedBody.includes(normalizedProblem)) ||
      normalizedBody.includes(bucket.normalizedKey)
    ) {
      continue;
    }

    const taskKeys = Array.from(bucket.taskKeys).sort();
    const delegationIds = Array.from(bucket.delegationIds).sort((a, b) => a - b);

    const payload = proposalPayloadSchemas["role_pack.checklist_hint"].parse({
      packId: pack.packId,
      scope: pack.scope,
      activeRev: pack.activeRev,
      hint,
      occurrences: bucket.occurrences,
      taskKeys,
      delegationIds,
    });

    const semanticTitle = buildRolePackHintSemanticTitle(pack.packId, hint);
    const rationale =
      `В ревью пакета ролей "${pack.packId}" (scope: ${pack.scope}, rev: ${pack.activeRev}) ` +
      `за последние 30 дней замечание повторилось ${bucket.occurrences} раз(а) в ${taskKeys.length} задачах ` +
      `(${taskKeys.join(", ")}). Добавить проверку в чек-лист роли через проектную память.`;

    const evidenceRefs: EvidenceRef[] = [];
    const threadTsMap = new Map<string, number>();
    const sortedThreads = Array.from(bucket.threadEvidence.entries()).sort(
      (a, b) => b[1].createdAt - a[1].createdAt,
    );
    for (const [tid, meta] of sortedThreads.slice(0, 20)) {
      evidenceRefs.push({
        type: "thread",
        ref: tid,
        quote: meta.quote,
      });
      threadTsMap.set(tid, meta.createdAt);
      themeThreadIds.add(tid);
    }
    if (evidenceRefs.length === 0) {
      evidenceRefs.push({
        type: "signal",
        ref: `role_pack:${pack.scope}/${pack.packId}`,
        quote: bestForm.problem.slice(0, 500),
      });
    }

    const scores = scoreProposal({
      kind: "role_pack.checklist_hint",
      modelSignals: { relevance: 70, consolidation: 60, richness: 40 },
      evidenceRefs,
      now,
      resolveRefTimestamp: (ref) =>
        ref.type === "thread" ? (threadTsMap.get(ref.ref) ?? bucket.latestCreatedAt) : bucket.latestCreatedAt,
    });

    const slug = sanitizeMemorySlug(pack.packId);
    const afterObj: StoredMemoryPreview = {
      scope: "project",
      projectId: input.projectId,
      name: `role-pack-${slug}-hint`.slice(0, 80),
      kind: "procedure",
      importance: 70,
      pinned: false,
      tags: ["role-pack"],
      summary: semanticTitle.slice(0, 400),
      details: [
        `Role pack: ${pack.packId} (scope: ${pack.scope}, rev: ${pack.activeRev})`,
        `Occurrences: ${bucket.occurrences}`,
        `Tasks: ${taskKeys.join(", ")}`,
        "",
        hint,
      ].join("\n"),
    };

    const { beforeText, afterText } = renderProposalTexts("role_pack.checklist_hint", null, afterObj);
    const fingerprint = computeFingerprint(
      "role_pack.checklist_hint",
      [`${pack.scope}:${pack.packId}`],
      {
        scope: pack.scope,
        packId: pack.packId,
        normalizedKey: bucket.normalizedKey,
      },
    );

    proposals.push({
      kind: "role_pack.checklist_hint",
      semanticTitle,
      themeId: ROLE_PACK_THEME_ID,
      rationale,
      payload: payload as unknown as Record<string, unknown>,
      beforeObj: null,
      afterObj,
      beforeText,
      afterText,
      signals: scores,
      score: scores.score,
      evidenceRefs,
      fingerprint,
    });

    themePackStats.push(`${pack.packId} (${bucket.occurrences} повторов в ${taskKeys.length} задачах)`);
  }

  let theme: DreamTheme | null = null;
  if (proposals.length > 0) {
    const summaryText = `Повторяющиеся замечания ревью за 30 дней по пакетам ролей: ${themePackStats.join("; ")}.`;
    theme = {
      themeId: ROLE_PACK_THEME_ID,
      title: "Подсказки для чек-листов ролей из ревью",
      meaningSummary: summaryText.slice(0, 2000),
      sourceThreadIds: Array.from(themeThreadIds).slice(0, 20),
      sourceDocPaths: [],
    };
  }

  return {
    available: true,
    proposals,
    theme,
    summary: {
      available: true,
      maxEventId,
      verdictCount: verdicts.length,
      changesReads,
      changesReadErrors,
      changesReadEmpty,
      proposalCount: proposals.length,
      skipped,
    },
  };
}

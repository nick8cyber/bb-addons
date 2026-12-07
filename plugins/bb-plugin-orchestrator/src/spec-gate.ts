/**
 * Spec-before-code gate (§31.9, orchestrator-release §2, ADR-0032).
 *
 * Unified verification before dispatching code executors (CLI, RPC, run-queue,
 * reissues, route fallbacks) and before publishing releases.
 */

import { basename, resolve, isAbsolute } from "node:path";
import { realpathSync } from "node:fs";
import { OrchestratorError } from "./errors.js";
import type { CmdRunner } from "./cmd.js";
import type { BbCli } from "./bb-cli.js";
import type {
  DelegationStore,
  TaskQueueRow,
  TaskSpecContractRow,
  TaskNode,
} from "./store.js";
import { normalizeTaskKey } from "./store.js";
import type { WorkGraphMode } from "./workgraph.js";
import { isSpecLevel, type Policy } from "./policy.js";
import { levelRoleForShadow } from "./level-role-shadow.js";
import {
  normalizeAcceptanceDir,
  type ResolvedProject,
} from "./release-config.js";

export type SpecWorkKind = "behavior_change" | "bugfix" | "mechanical";

export function isShaMatch(a?: string | null, b?: string | null): boolean {
  if (!a || !b) return false;
  const ca = a.trim().toLowerCase();
  const cb = b.trim().toLowerCase();
  if (ca === cb) return true;
  if (/^[0-9a-f]{4,40}$/.test(ca) && /^[0-9a-f]{4,40}$/.test(cb)) {
    return ca.startsWith(cb) || cb.startsWith(ca);
  }
  return false;
}

export function resolveEffectiveApprovalMode(params: {
  taskConfirmationMode?: string | null;
  approvalMode?: "auto" | "manual" | (() => "auto" | "manual" | null) | null;
  route?: string | null;
}): "auto" | "manual" | null {
  if (params.taskConfirmationMode === "auto" || params.taskConfirmationMode === "manual") {
    return params.taskConfirmationMode;
  }
  const resolved = typeof params.approvalMode === "function" ? params.approvalMode() : params.approvalMode;
  if (resolved === "auto" || resolved === "manual") {
    return resolved;
  }
  if (params.route) {
    return params.route === "feature" ? "manual" : "auto";
  }
  return null;
}

export function splitDocPaths(paths?: string | null): string[] {
  if (!paths) return [];
  return paths.split(/[,;\n]+/).map((s) => s.trim()).filter(Boolean);
}

export function sectionExistsInMarkdown(content: string, section?: string): boolean {
  if (!section || !content) return false;
  const cleanSection = section.replace(/^§\s*/, "").trim();
  if (!cleanSection) return false;
  const escapedClean = cleanSection.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const sectionSymbolRegex = new RegExp(`§\\s*${escapedClean}(?![\\d.])`, "m");
  if (sectionSymbolRegex.test(content)) return true;
  const headingRegex = new RegExp(`(^|\\n)#+\\s*(?:§\\s*)?${escapedClean}(?![\\d.])`, "m");
  return headingRegex.test(content);
}

export function isDocOrSpecPath(p: string): boolean {
  const clean = p.replace(/\\/g, "/").toLowerCase();
  if (
    clean.endsWith(".ts") ||
    clean.endsWith(".js") ||
    clean.endsWith(".jsx") ||
    clean.endsWith(".tsx") ||
    clean.endsWith(".py") ||
    clean.endsWith(".go") ||
    clean.endsWith(".rs") ||
    clean.endsWith(".java") ||
    clean.endsWith(".c") ||
    clean.endsWith(".cpp") ||
    clean.endsWith(".h") ||
    clean.endsWith(".sh") ||
    clean.endsWith(".bash")
  ) {
    return false;
  }
  const baseName = clean.split("/").pop() ?? clean;
  if (
    baseName.startsWith("readme") ||
    baseName.startsWith("contributing") ||
    baseName.startsWith("license") ||
    baseName.startsWith("changelog")
  ) {
    return false;
  }
  return (
    clean.startsWith("docs/specs/") ||
    clean.includes("/specs/") ||
    clean.startsWith("specs/") ||
    clean.includes("/adr/") ||
    clean.startsWith("adr/") ||
    (clean.startsWith("docs/") &&
      (clean.endsWith(".md") || clean.endsWith(".txt") || clean.endsWith(".rst")))
  );
}

export function isCodePath(p: string): boolean {
  const clean = p.replace(/\\/g, "/").toLowerCase();
  if (
    clean.startsWith("docs/") ||
    clean.includes("/specs/") ||
    clean.startsWith("specs/") ||
    clean.includes("/adr/") ||
    clean.startsWith("adr/") ||
    clean.endsWith(".md") ||
    clean.endsWith(".txt") ||
    clean.endsWith(".rst")
  ) {
    return false;
  }
  return (
    clean.startsWith("src/") ||
    clean.startsWith("lib/") ||
    clean.startsWith("app/") ||
    clean.startsWith("packages/") ||
    clean.startsWith("plugins/") ||
    hasCodeExtension(clean)
  );
}

const CODE_EXTENSIONS = [
  ".ts",
  ".js",
  ".mjs",
  ".cjs",
  ".jsx",
  ".tsx",
  ".py",
  ".go",
  ".rs",
  ".java",
  ".c",
  ".cpp",
  ".h",
  ".sh",
  ".bash",
] as const;

const COMPANION_DOC_EXTENSIONS = [".md", ".markdown", ".txt", ".rst", ".adoc"] as const;
const COMPANION_DOC_BASENAMES = ["readme", "changelog", "contributing", "license"] as const;

function hasCodeExtension(cleanPath: string): boolean {
  return CODE_EXTENSIONS.some((ext) => cleanPath.endsWith(ext));
}

/** §31.9 (PLUG-461): non-normative companion documentation next to a spec/ADR. */
export function isCompanionDocPath(p: string): boolean {
  const clean = p.replace(/\\/g, "/").toLowerCase();
  if (isDocOrSpecPath(clean) || isCodePath(clean) || hasCodeExtension(clean)) {
    return false;
  }
  const baseName = clean.split("/").pop() ?? clean;
  const hasDocExtension = COMPANION_DOC_EXTENSIONS.some((ext) => clean.endsWith(ext));
  const companionBase = COMPANION_DOC_BASENAMES.some((prefix) => baseName.startsWith(prefix));
  if (companionBase) {
    if (!baseName.includes(".")) return true;
    return COMPANION_DOC_EXTENSIONS.some((ext) => baseName.endsWith(ext));
  }
  return hasDocExtension;
}

export interface SpecContractBaseline {
  specSha: string;
  specPath?: string | null;
  adrPath?: string | null;
  source: "contract" | "amend-payload";
}

function payloadObject(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}


/** PLUG-480: a real commit SHA, never the synthetic `sha-code-*` rehearsal marker. */
export function isRealResultSha(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{40}$/i.test(value) && !value.startsWith("sha-code-");
}

function realContractSha(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{40}$/i.test(value);
}

export interface SpecPostCodeEvidence {
  acceptedContract: boolean;
  executorEvidence: boolean;
  taskEvidence: boolean;
  anyEvidence: boolean;
  contractSpecSha: string | null;
}

/**
 * PLUG-480: evidence visible in SQLite even when recovery/replant lost the
 * task_queue row.  An accepted contract alone is suspicious because the row
 * loss also destroys task_queue.result_sha; a done executor result is direct
 * code evidence.  The scan is deliberately read-only.
 */
export function collectSpecPostCodeEvidence(
  store: DelegationStore,
  taskKey: string,
  policy?: Policy | null,
  task?: Pick<TaskQueueRow, "payload" | "result_sha"> | null,
): SpecPostCodeEvidence {
  const key = normalizeTaskKey(taskKey);
  const contract = store.getSpecContract(key);
  const contractSpecSha = contract?.spec_sha && realContractSha(contract.spec_sha)
    ? contract.spec_sha
    : null;
  const acceptedContract = Boolean(
    contractSpecSha &&
    typeof contract?.approval_id === "string" &&
    contract.approval_id.trim(),
  );
  const executorEvidence = store.delegationsByTask(key).some((row) =>
    row.status === "done" &&
    isRealResultSha(row.result_sha) &&
    levelRoleForShadow(row.level, policy) === "executor" &&
    !isSpecLevel(policy, row.level),
  );
  const payload = payloadObject(task?.payload);
  const taskEvidence = Boolean(
    isRealResultSha(task?.result_sha) ||
    isRealResultSha(payload.result_sha) ||
    isRealResultSha(payload.spec_amended_sha),
  );
  return {
    acceptedContract,
    executorEvidence,
    taskEvidence,
    anyEvidence: acceptedContract || executorEvidence || taskEvidence,
    contractSpecSha,
  };
}

/**
 * PLUG-480: minimal read-only task view for evidence checks when the queue
 * row itself is absent.  It is never inserted; only task_key/payload/result_sha
 * and the store-backed delegation/contract lookups are semantically relevant.
 */
export function synthesizeSpecEvidenceTask(
  store: DelegationStore,
  taskKey: string,
  opts: {
    policy?: Policy | null;
    projectId?: string | null;
    coordinatorThreadId?: string | null;
  } = {},
): { task: TaskQueueRow; evidence: SpecPostCodeEvidence } | null {
  const key = normalizeTaskKey(taskKey);
  const evidence = collectSpecPostCodeEvidence(store, key, opts.policy, null);
  if (!evidence.anyEvidence) return null;
  const contract = store.getSpecContract(key);
  const latestDelegation = store.delegationsByTask(key)[0];
  const task: TaskQueueRow = {
    task_key: key,
    project_id: opts.projectId ?? contract?.project_id ?? latestDelegation?.project_id ?? "",
    coordinator_thread_id: opts.coordinatorThreadId ?? latestDelegation?.coordinator_thread_id ?? "",
    route: "feature",
    level: "complex",
    node: "start",
    status: "running",
    priority: 100,
    depends_on: null,
    confirmation_mode: "manual",
    branch: null,
    interaction_id: null,
    spec_sha: contract?.spec_sha ?? null,
    acceptance_sha: null,
    result_sha: null,
    release_note: null,
    spec_attempts: 0,
    spec_review_rounds: 0,
    code_attempts: 0,
    check_attempts: 0,
    code_review_rounds: 0,
    design_check_rounds: 0,
    release_attempts: 0,
    entered_at: 0,
    deadline_at: null,
    node_alarm_at: null,
    deferred_by: null,
    deferred_reason: null,
    payload: null,
    created_at: 0,
    updated_at: 0,
  };
  return { task, evidence };
}

/** PLUG-480: accepted-contract baseline S1 for amendment ancestry checks. */
export function resolveSpecAmendBaselineSha(
  store: DelegationStore,
  task: Pick<TaskQueueRow, "task_key" | "payload" | "spec_sha">,
): string | null {
  const payload = payloadObject(task.payload);
  const openCycle = typeof payload.pre_spec_amend_sha === "string" && payload.pre_spec_amend_sha.length > 0;
  // While a cycle is open, previous_spec_sha is the pre-amendment accepted
  // baseline.  task_spec_contracts may already have been materialized onto
  // the amended writer commit S2 in the same spec_review pass; using S2 as
  // the ancestry baseline would wrongly discard the code tip C that S2 sits
  // on top of.
  const candidates = openCycle
    ? [
        payload.previous_spec_sha,
        store.getSpecContract(task.task_key)?.spec_sha,
      ]
    : [
        store.getSpecContract(task.task_key)?.spec_sha,
        payload.previous_spec_sha,
        task.spec_sha,
        payload.spec_sha,
      ];
  for (const value of candidates) {
    if (realContractSha(value)) return value;
  }
  return null;
}

export type CodeTipSource = "spec_amended_sha" | "result_sha" | "payload.result_sha" | "delegation";

export type VerifiedCodeTipResult =
  | { ok: true; sha: string; source: CodeTipSource; delegationId?: number; candidates: string[] }
  | { ok: true; sha: null; candidates: [] }
  | { ok: false; reason: "git-error"; detail: string }
  | { ok: false; reason: "ambiguous"; candidates: string[] };

type VerifiedCandidate = {
  sha: string;
  source: CodeTipSource;
  delegationId?: number;
  order: number;
  delegationTime?: number;
  delegationSortId?: number;
};

async function gitCommitExists(
  cmd: CmdRunner,
  repoRoot: string,
  sha: string,
): Promise<"yes" | "missing" | "error"> {
  try {
    const res = await cmd.run("git", ["rev-parse", "-q", "--verify", `${sha}^{commit}`], { cwd: repoRoot });
    if (res.timedOut) return "error";
    if (res.exitCode === 0 && res.stdout.trim().length === 40) return "yes";
    if (res.exitCode === 1) return "missing";
    return "error";
  } catch {
    return "error";
  }
}

async function gitIsAncestor(
  cmd: CmdRunner,
  repoRoot: string,
  ancestor: string,
  descendant: string,
): Promise<"yes" | "no" | "error"> {
  try {
    const res = await cmd.run("git", ["merge-base", "--is-ancestor", ancestor, descendant], { cwd: repoRoot });
    if (res.timedOut) return "error";
    if (res.exitCode === 0) return "yes";
    if (res.exitCode === 1) return "no";
    return "error";
  } catch {
    return "error";
  }
}

/**
 * PLUG-480 §31.9: the proven code tip of a task.  Completed executor
 * delegations are evidence even when recovery/replant cleared task.result_sha;
 * the winner is the unique ancestry maximum, never a source-priority pick.
 */
export async function findVerifiedCodeTip(
  store: DelegationStore,
  cmd: CmdRunner,
  repoRoot: string,
  task: TaskQueueRow,
  policy: Policy | null | undefined,
  opts?: { baselineSha?: string | null },
): Promise<VerifiedCodeTipResult> {
  const payload = payloadObject(task.payload);
  const baseline = opts?.baselineSha !== undefined
    ? (opts.baselineSha && realContractSha(opts.baselineSha) ? opts.baselineSha : null)
    : resolveSpecAmendBaselineSha(store, task);

  const bySha = new Map<string, VerifiedCandidate>();
  const push = (shaValue: unknown, source: CodeTipSource, order: number, meta: Partial<VerifiedCandidate> = {}): void => {
    if (typeof shaValue !== "string" || !/^[0-9a-f]{40}$/i.test(shaValue) || shaValue.startsWith("sha-code-")) return;
    const sha = shaValue.trim();
    if (!bySha.has(sha)) bySha.set(sha, { sha, source, order, ...meta });
  };

  push(payload.spec_amended_sha, "spec_amended_sha", 0);
  push(task.result_sha, "result_sha", 1);
  push(payload.result_sha, "payload.result_sha", 2);

  const rows = store.delegationsByTask(task.task_key)
    .filter((row) =>
      row.status === "done" &&
      levelRoleForShadow(row.level, policy) === "executor" &&
      !isSpecLevel(policy, row.level) &&
      typeof row.result_sha === "string" &&
      /^[0-9a-f]{40}$/i.test(row.result_sha),
    )
    .sort((a, b) => {
      const ta = a.finished_at ?? a.updated_at ?? 0;
      const tb = b.finished_at ?? b.updated_at ?? 0;
      if (tb !== ta) return tb - ta;
      return b.id - a.id;
    })
    .slice(0, 20);
  rows.forEach((row, index) => {
    const existing = row.result_sha ? bySha.get(row.result_sha) : undefined;
    push(row.result_sha, "delegation", 10 + index, {
      delegationId: row.id,
      delegationTime: row.finished_at ?? row.updated_at ?? 0,
      delegationSortId: row.id,
    });
    if (existing) {
      existing.delegationId ??= row.id;
      existing.delegationTime ??= row.finished_at ?? row.updated_at ?? 0;
      existing.delegationSortId ??= row.id;
    }
  });

  const candidates = [...bySha.values()];
  const surviving: VerifiedCandidate[] = [];
  for (const candidate of candidates) {
    const exists = await gitCommitExists(cmd, repoRoot, candidate.sha);
    if (exists === "error") {
      return { ok: false, reason: "git-error", detail: `git rev-parse failed for ${candidate.sha}` };
    }
    if (exists === "missing") continue;
    if (baseline) {
      const ancestor = await gitIsAncestor(cmd, repoRoot, baseline, candidate.sha);
      if (ancestor === "error") {
        return { ok: false, reason: "git-error", detail: `git merge-base failed for ${baseline}..${candidate.sha}` };
      }
      if (ancestor === "no") continue;
    }
    surviving.push(candidate);
  }

  const chosenRecord = payload.spec_amend_code_tip;
  const chosenSha =
    chosenRecord && typeof chosenRecord === "object" && !Array.isArray(chosenRecord) &&
    typeof (chosenRecord as Record<string, unknown>).sha === "string"
      ? ((chosenRecord as Record<string, unknown>).sha as string)
      : null;
  const rejected = new Set(
    chosenRecord && typeof chosenRecord === "object" && !Array.isArray(chosenRecord) &&
    Array.isArray((chosenRecord as Record<string, unknown>).rejected)
      ? ((chosenRecord as Record<string, unknown>).rejected as unknown[]).filter((x): x is string => typeof x === "string")
      : [],
  );
  let filtered = surviving;
  if (chosenSha && surviving.some((c) => c.sha === chosenSha)) {
    const kept: VerifiedCandidate[] = [];
    for (const candidate of surviving) {
      if (!rejected.has(candidate.sha) || candidate.sha === chosenSha) {
        kept.push(candidate);
        continue;
      }
      const ancestor = await gitIsAncestor(cmd, repoRoot, candidate.sha, chosenSha);
      if (ancestor === "error") {
        return { ok: false, reason: "git-error", detail: `git merge-base failed for ${candidate.sha}..${chosenSha}` };
      }
      if (ancestor === "yes") kept.push(candidate);
    }
    filtered = kept;
  }

  if (filtered.length === 0) return { ok: true, sha: null, candidates: [] };

  const ordered = [...filtered].sort((a, b) => {
    const ad = a.delegationTime !== undefined;
    const bd = b.delegationTime !== undefined;
    if (ad && bd) {
      if ((b.delegationTime ?? 0) !== (a.delegationTime ?? 0)) return (b.delegationTime ?? 0) - (a.delegationTime ?? 0);
      return (b.delegationSortId ?? 0) - (a.delegationSortId ?? 0);
    }
    if (ad !== bd) return ad ? -1 : 1;
    return a.order - b.order;
  });

  let tip = ordered[0]!;
  for (const candidate of ordered.slice(1)) {
    const forward = await gitIsAncestor(cmd, repoRoot, tip.sha, candidate.sha);
    if (forward === "error") {
      return { ok: false, reason: "git-error", detail: `git merge-base failed for ${tip.sha}..${candidate.sha}` };
    }
    if (forward === "yes") tip = candidate;
  }
  const divergent: string[] = [];
  for (const candidate of ordered) {
    if (candidate.sha === tip.sha) continue;
    const backward = await gitIsAncestor(cmd, repoRoot, candidate.sha, tip.sha);
    if (backward === "error") {
      return { ok: false, reason: "git-error", detail: `git merge-base failed for ${candidate.sha}..${tip.sha}` };
    }
    if (backward === "no") divergent.push(candidate.sha);
  }
  if (divergent.length > 0) {
    return { ok: false, reason: "ambiguous", candidates: [tip.sha, ...divergent] };
  }
  return {
    ok: true,
    sha: tip.sha,
    source: tip.source,
    ...(tip.delegationId !== undefined ? { delegationId: tip.delegationId } : {}),
    candidates: ordered.map((c) => c.sha),
  };
}

export type AdmissibleAmendBaseResult =
  | { ok: true; admissible: true; codeTip: string; candidates: string[] }
  | { ok: true; admissible: false; reason: "no-code" | "not-a-commit" | "not-descendant" | "dirty-range"; codeTip: string | null; candidates: string[] }
  | { ok: false; reason: "git-error" | "ambiguous"; detail?: string; candidates?: string[] };

/** PLUG-480: M is admissible only as C itself or a clean docs-only descendant of C. */
export async function isAdmissibleAmendBase(
  store: DelegationStore,
  cmd: CmdRunner,
  repoRoot: string,
  task: TaskQueueRow,
  policy: Policy | null | undefined,
  baseSha: string,
  opts?: { baselineSha?: string | null; codeTip?: string | null },
): Promise<AdmissibleAmendBaseResult> {
  const tip = opts?.codeTip
    ? { ok: true as const, sha: opts.codeTip, source: "result_sha" as const, candidates: [opts.codeTip] }
    : await findVerifiedCodeTip(store, cmd, repoRoot, task, policy, opts);
  if (!tip.ok) return tip.reason === "ambiguous"
    ? { ok: false, reason: "ambiguous", candidates: tip.candidates }
    : { ok: false, reason: "git-error", detail: tip.detail };
  if (!tip.sha) return { ok: true, admissible: false, reason: "no-code", codeTip: null, candidates: [] };
  const exists = await gitCommitExists(cmd, repoRoot, baseSha);
  if (exists === "error") return { ok: false, reason: "git-error", detail: `git rev-parse failed for ${baseSha}` };
  if (exists === "missing") {
    return { ok: true, admissible: false, reason: "not-a-commit", codeTip: tip.sha, candidates: tip.candidates };
  }
  if (baseSha === tip.sha) {
    return { ok: true, admissible: true, codeTip: tip.sha, candidates: tip.candidates };
  }
  const ancestor = await gitIsAncestor(cmd, repoRoot, tip.sha, baseSha);
  if (ancestor === "error") return { ok: false, reason: "git-error", detail: `git merge-base failed for ${tip.sha}..${baseSha}` };
  if (ancestor === "no") {
    return { ok: true, admissible: false, reason: "not-descendant", codeTip: tip.sha, candidates: tip.candidates };
  }
  const range = await inspectSpecReviewRange(cmd, repoRoot, tip.sha, baseSha);
  if (!range.ok) {
    if (range.reason === "git-error") return { ok: false, reason: "git-error", detail: `git range inspection failed for ${tip.sha}..${baseSha}` };
    return { ok: true, admissible: false, reason: "dirty-range", codeTip: tip.sha, candidates: tip.candidates };
  }
  return { ok: true, admissible: true, codeTip: tip.sha, candidates: tip.candidates };
}

/** §31.9 (PLUG-432): accepted spec baseline, including a revoked contract during a post-code amendment cycle. */
export function resolveSpecContractBaseline(
  store: DelegationStore,
  taskKey: string,
): SpecContractBaseline | null {
  const key = normalizeTaskKey(taskKey);
  const row = store.getSpecContract(key);
  if (row?.spec_sha) {
    return {
      specSha: row.spec_sha,
      specPath: row.spec_path,
      adrPath: row.adr_path,
      source: "contract",
    };
  }
  const task = store.getTask(key);
  const payload = payloadObject(task?.payload);
  const pre = typeof payload.pre_spec_amend_sha === "string" ? payload.pre_spec_amend_sha : null;
  const previous = typeof payload.previous_spec_sha === "string" ? payload.previous_spec_sha : null;
  if (pre && previous) {
    return {
      specSha: previous,
      specPath: row?.spec_path ?? (typeof payload.spec_path === "string" ? payload.spec_path : null),
      adrPath: row?.adr_path ?? (typeof payload.adr_path === "string" ? payload.adr_path : null),
      source: "amend-payload",
    };
  }
  return null;
}

function baselineContractRow(
  store: DelegationStore,
  taskKey: string,
  fallback?: TaskSpecContractRow | null,
): TaskSpecContractRow | null {
  const baseline = resolveSpecContractBaseline(store, taskKey);
  if (!baseline) return fallback ?? null;
  const row = store.getSpecContract(taskKey) ?? fallback ?? null;
  return {
    task_key: normalizeTaskKey(taskKey),
    project_id: row?.project_id ?? null,
    kind: row?.kind ?? "behavior_change",
    spec_path: baseline.specPath ?? row?.spec_path ?? null,
    spec_sha: baseline.specSha,
    spec_section: row?.spec_section ?? null,
    adr_path: baseline.adrPath ?? row?.adr_path ?? null,
    is_architectural: row?.is_architectural ?? 0,
    alters_contract: row?.alters_contract ?? 0,
    mechanical_basis: row?.mechanical_basis ?? null,
    approval_id: row?.approval_id ?? null,
    prepared_base_sha: row?.prepared_base_sha ?? null,
    created_at: row?.created_at ?? 0,
    updated_at: row?.updated_at ?? 0,
  };
}

/** §31.9 (PLUG-432): single source for whether the route has an accepted spec path. */
export function resolveHasSpecPath(
  store: DelegationStore,
  task: Pick<TaskQueueRow, "task_key" | "payload"> | null | undefined,
): boolean {
  if (!task) return false;
  const row = store.getSpecContract(task.task_key);
  if (splitDocPaths(row?.spec_path).length > 0) return true;
  const payload = payloadObject(task.payload);
  return splitDocPaths(typeof payload.spec_path === "string" ? payload.spec_path : null).length > 0;
}

/** §31.9 (PLUG-432): normative spec/ADR files changed by code commits between contract acceptance and amendment base. */
export async function computeSpecDriftPaths(
  cmd: CmdRunner,
  repoRoot: string,
  contractBaseSha: string,
  rangeBaseSha: string,
): Promise<{ ok: true; paths: string[] } | { ok: false; reason: "not-ancestor" | "git-error" }> {
  if (contractBaseSha === rangeBaseSha) return { ok: true, paths: [] };
  try {
    const anc = await cmd.run("git", ["merge-base", "--is-ancestor", contractBaseSha, rangeBaseSha], { cwd: repoRoot });
    if (anc.timedOut) return { ok: false, reason: "git-error" };
    if (anc.exitCode === 1) return { ok: false, reason: "not-ancestor" };
    if (anc.exitCode !== 0) return { ok: false, reason: "git-error" };
    const diff = await cmd.run("git", ["diff", "--name-only", "--no-renames", contractBaseSha, rangeBaseSha], { cwd: repoRoot });
    if (diff.timedOut || diff.exitCode !== 0) return { ok: false, reason: "git-error" };
    const paths = diff.stdout.split("\n").map((x) => x.trim()).filter((x) => x && isDocOrSpecPath(x));
    return { ok: true, paths: [...new Set(paths)] };
  } catch {
    return { ok: false, reason: "git-error" };
  }
}

export interface AcceptedSpecReview {
  delegation: any;
  reviewedSha: string;
  specPath: string;
  adrPath?: string;
  approvalId: string;
}

/**
 * §31.9: Resolve canonical repository identity.
 * For git repositories (including linked worktrees), uses the canonical absolute
 * path of `--git-common-dir` so all worktrees of the same repository share identity,
 * while distinct repositories (even with identical folder names) have distinct identities.
 */
export async function resolveRepoIdentity(cmd?: CmdRunner, repoRoot?: string): Promise<string | undefined> {
  if (!repoRoot || !cmd) return undefined;
  try {
    const gitDirRes = await cmd.run("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: repoRoot });
    let dirOut = gitDirRes.exitCode === 0 ? gitDirRes.stdout.trim() : "";
    if (!dirOut) {
      const fallbackRes = await cmd.run("git", ["rev-parse", "--git-common-dir"], { cwd: repoRoot });
      if (fallbackRes.exitCode === 0) dirOut = fallbackRes.stdout.trim();
    }
    if (dirOut) {
      const abs = isAbsolute(dirOut) ? dirOut : resolve(repoRoot, dirOut);
      try {
        return realpathSync(abs);
      } catch {
        return abs;
      }
    }
  } catch {}
  return undefined;
}

export type SpecReviewRangeReason =
  | "not-ancestor"
  | "blocking-paths"
  | "no-spec-files"
  | "empty-diff"
  | "git-error";

export interface SpecReviewRangeResult {
  ok: boolean;
  reason?: SpecReviewRangeReason;
  specPaths: string[];
  companionDocPaths: string[];
  blockingPaths: string[];
  codePaths: string[];
}

function emptySpecReviewRange(reason: SpecReviewRangeReason): SpecReviewRangeResult {
  return {
    ok: false,
    reason,
    specPaths: [],
    companionDocPaths: [],
    blockingPaths: [],
    codePaths: [],
  };
}

function isIgnoredSpecReviewMarker(path: string): boolean {
  return path === ".orch-test-tmpdir" || path.endsWith("/.orch-test-tmpdir");
}

/**
 * §31.9: inspect a git range `baseSha..headSha` for spec-review acceptance:
 * 1. `baseSha` is an ancestor of `headSha`.
 * 2. Non-merge commits (`git log --no-merges`) modify no code or foreign files.
 * 3. Merge commits (`git diff-tree --cc`) introduce no code or foreign files.
 * 4. Net diff (`git diff`) is non-empty, contains at least one normative spec/ADR
 *    and no blocking files. Companion non-code documents ride beside the spec
 *    without becoming part of the normative contract.
 */
export async function inspectSpecReviewRange(
  cmd: CmdRunner,
  repoRoot: string,
  baseSha: string,
  headSha: string,
): Promise<SpecReviewRangeResult> {
  const specSet = new Set<string>();
  const companionSet = new Set<string>();
  const blockingSet = new Set<string>();
  const codeSet = new Set<string>();

  const classify = (file: string, collectSpec: boolean): void => {
    if (!file || isIgnoredSpecReviewMarker(file)) return;
    if (isCodePath(file)) {
      codeSet.add(file);
      blockingSet.add(file);
    } else if (isDocOrSpecPath(file)) {
      if (collectSpec) specSet.add(file);
    } else if (isCompanionDocPath(file)) {
      companionSet.add(file);
    } else {
      blockingSet.add(file);
    }
  };

  const result = (ok: boolean, reason?: SpecReviewRangeReason): SpecReviewRangeResult => {
    const codePaths = [...codeSet];
    const blockingPaths = [
      ...codePaths,
      ...[...blockingSet].filter((p) => !codeSet.has(p)),
    ];
    return {
      ok,
      ...(reason ? { reason } : {}),
      specPaths: [...specSet],
      companionDocPaths: [...companionSet],
      blockingPaths,
      codePaths,
    };
  };

  try {
    // A timeout is reported with exit code 1: it means "unknown", never "not an ancestor" (§31.4).
    const ancRes = await cmd.run("git", ["merge-base", "--is-ancestor", baseSha, headSha], { cwd: repoRoot });
    if (ancRes.timedOut) return result(false, "git-error");
    if (ancRes.exitCode === 1) return result(false, "not-ancestor");
    if (ancRes.exitCode !== 0) return result(false, "git-error");

    // 1) Non-merge commits in range
    const logRes = await cmd.run(
      "git",
      ["log", "--no-merges", "--format=", "--name-only", "--no-renames", `${baseSha}..${headSha}`],
      { cwd: repoRoot },
    );
    if (logRes.timedOut || logRes.exitCode !== 0) return result(false, "git-error");

    const allRangeFiles = logRes.stdout
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);

    // 2) Merge commits in range: check conflict resolutions / changes introduced by merge itself
    const mergesRes = await cmd.run(
      "git",
      ["log", "--merges", "--format=%H", `${baseSha}..${headSha}`],
      { cwd: repoRoot },
    );
    if (mergesRes.timedOut || mergesRes.exitCode !== 0) return result(false, "git-error");
    const mergeShas = mergesRes.stdout
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
    for (const mSha of mergeShas) {
      const diffTreeRes = await cmd.run(
        "git",
        ["diff-tree", "--cc", "--name-only", "-r", "--no-commit-id", mSha],
        { cwd: repoRoot },
      );
      if (diffTreeRes.timedOut || diffTreeRes.exitCode !== 0) return result(false, "git-error");
      const mFiles = diffTreeRes.stdout
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean);
      allRangeFiles.push(...mFiles);
    }

    for (const file of allRangeFiles) classify(file, false);

    // 3) Net diff between base and head
    const diffRes = await cmd.run("git", ["diff", "--name-only", "--no-renames", baseSha, headSha], { cwd: repoRoot });
    if (diffRes.timedOut || diffRes.exitCode !== 0) return result(false, "git-error");

    const changedFiles = diffRes.stdout
      .split("\n")
      .map((s) => s.trim())
      .filter((s) => Boolean(s) && !isIgnoredSpecReviewMarker(s));
    for (const file of changedFiles) classify(file, true);

    if (blockingSet.size > 0) return result(false, "blocking-paths");
    if (changedFiles.length === 0) return result(false, "empty-diff");
    if (specSet.size === 0) return result(false, "no-spec-files");

    return result(true);
  } catch {
    return emptySpecReviewRange("git-error");
  }
}

export async function verifySpecReviewRange(
  cmd: CmdRunner,
  repoRoot: string,
  baseSha: string,
  headSha: string,
): Promise<{ ok: boolean; specPaths: string[] }> {
  const checked = await inspectSpecReviewRange(cmd, repoRoot, baseSha, headSha);
  return { ok: checked.ok, specPaths: checked.specPaths };
}

/**
 * §31.9: Find accepted spec review for a task.
 * Enforces project matching, exact commit SHA, and ensures only reviews of specs/docs
 * qualify (ordinary code reviews never approve a spec).
 */
export async function findAcceptedSpecReview(opts: {
  taskKey: string;
  store: DelegationStore;
  cmd?: CmdRunner;
  repoRoot?: string;
  projectId?: string;
  baseBranch?: string | null;
  targetSha?: string | null;
  previousContract?: TaskSpecContractRow | null;
}): Promise<AcceptedSpecReview | null> {
  const normKey = normalizeTaskKey(opts.taskKey);
  const delegations = opts.store.delegationsByTask(normKey);
  const reviews = delegations.filter(
    (d) =>
      (d.level.includes("review") || d.level === "audit" || d.level === "spec_review") &&
      d.level !== "release-audit" &&
      d.status === "done" &&
      Boolean(d.continue_from),
  );
  if (reviews.length === 0) return null;

  let normalizedTargetSha = opts.targetSha ? opts.targetSha.trim() : null;
  if (normalizedTargetSha && opts.cmd && opts.repoRoot && !/^[0-9a-fA-F]{40}$/.test(normalizedTargetSha)) {
    try {
      const revRes = await opts.cmd.run("git", ["rev-parse", "--verify", `${normalizedTargetSha}^{commit}`], { cwd: opts.repoRoot });
      if (revRes.exitCode === 0 && revRes.stdout.trim().length === 40) {
        normalizedTargetSha = revRes.stdout.trim();
      }
    } catch {}
  }

  const events = opts.store.listEvents("review.verdict");

  for (const rev of reviews) {
    if (opts.projectId && rev.project_id && opts.projectId !== rev.project_id) {
      continue;
    }

    const delEvent = events
      .slice()
      .reverse()
      .find((e) => {
        try {
          const p = JSON.parse(e.payload);
          return p.delegationId === rev.id;
        } catch {
          return false;
        }
      });

    let verdictOk = false;
    if (delEvent) {
      try {
        const p = JSON.parse(delEvent.payload);
        if (p.verdict === "OK" && (p.blockers === 0 || p.blockers == null)) {
          verdictOk = true;
        }
      } catch {}
    }

    if (!verdictOk) continue;

    // §31.9: Strict spec review binding
    // Before review launch, the orchestrator records kind: "spec_review", baseSha, headSha, paths, repo, project.
    // A positive verdict with 0 blockers binds strictly to this record and range.
    // If a delegation lacks proven baseSha or kind is not spec_review, do not guess base via branch merge-base or revSha^.
    if (!rev.attach) continue;

    let att: any = null;
    try {
      att = JSON.parse(rev.attach);
    } catch {
      continue;
    }

    if (!att || att.kind !== "spec_review" || !att.baseSha || !att.headSha || !att.repo) {
      continue;
    }

    const baseSha: string = att.baseSha;
    const headSha: string = att.headSha;

    // Canonical head consistency: continue_from on delegation row MUST match att.headSha
    if (!rev.continue_from || rev.continue_from !== headSha) {
      if (opts.cmd && opts.repoRoot && rev.continue_from) {
        try {
          const revRes = await opts.cmd.run("git", ["rev-parse", "--verify", `${rev.continue_from}^{commit}`], { cwd: opts.repoRoot });
          if (revRes.exitCode !== 0 || revRes.stdout.trim() !== headSha) {
            continue;
          }
        } catch {
          continue;
        }
      } else {
        continue;
      }
    }

    if (att.projectId && opts.projectId && att.projectId !== opts.projectId) {
      continue;
    }
    if (att.taskKey && normalizeTaskKey(att.taskKey) !== normKey) {
      continue;
    }
    if (!opts.repoRoot || !opts.cmd) {
      // Without cmd/repoRoot cannot verify git objects and repository identity
      continue;
    }

    const currentRepoIdentity = await resolveRepoIdentity(opts.cmd, opts.repoRoot);
    let match = false;
    if (currentRepoIdentity && att.repo === currentRepoIdentity) {
      match = true;
    } else {
      let attIdentity = att.repo;
      try {
        attIdentity = realpathSync(att.repo);
      } catch {}
      if (currentRepoIdentity && attIdentity === currentRepoIdentity) {
        match = true;
      } else if (opts.cmd) {
        try {
          const attCommon = await resolveRepoIdentity(opts.cmd, att.repo);
          if (attCommon && attCommon === currentRepoIdentity) {
            match = true;
          }
        } catch {}
      }
    }
    if (!match) {
      continue;
    }

    // 1) Verify both Git objects exist in the repository
    const catBase = await opts.cmd.run("git", ["cat-file", "-e", `${baseSha}^{commit}`], { cwd: opts.repoRoot });
    if (catBase.exitCode !== 0) continue;
    const catHead = await opts.cmd.run("git", ["cat-file", "-e", `${headSha}^{commit}`], { cwd: opts.repoRoot });
    if (catHead.exitCode !== 0) continue;

    // 2) Verify composition of changes in reviewed range: baseSha..headSha
    // §31.9: Commits with code in the reviewed range exclude auto-approval,
    // even if intermediate code modifications were reverted in the net diff.
    const rangeCheck = await verifySpecReviewRange(opts.cmd, opts.repoRoot, baseSha, headSha);
    if (!rangeCheck.ok) continue;

    let previous = baselineContractRow(opts.store, normKey, opts.previousContract);
    if (previous?.spec_sha && previous.spec_sha !== headSha) {
      const ancestor = await opts.cmd.run(
        "git", ["merge-base", "--is-ancestor", previous.spec_sha, headSha], { cwd: opts.repoRoot },
      ).catch(() => null);
      // §31.9 п. 2 / PLUG-432: an unknown answer is not "not an ancestor" —
      // fail closed; a replacement head must descend from the accepted revision.
      if (!ancestor || gitCheckFailed(ancestor)) continue;
      if (ancestor.exitCode !== 0) continue;
    }
    const reviewed = await reviewedContractPaths(
      rangeCheck.specPaths, opts.cmd, opts.repoRoot, headSha, previous,
      {
        baseSha,
        contractBaseSha: typeof att.contractBaseSha === "string" ? att.contractBaseSha : undefined,
        driftPaths: Array.isArray(att.driftPaths) ? att.driftPaths.filter((x: unknown) => typeof x === "string") : undefined,
      },
    );
    if (!reviewed.ok) continue;
    const { specPath, adrPath } = reviewed;

    // 3) If targetSha is specified, verify this review covers targetSha
    if (normalizedTargetSha && headSha !== normalizedTargetSha) {
      const ancRes = await opts.cmd.run("git", ["merge-base", "--is-ancestor", headSha, normalizedTargetSha], { cwd: opts.repoRoot });
      if (ancRes.exitCode !== 0) continue;
      const coveredPaths = new Set([...rangeCheck.specPaths, ...splitDocPaths(specPath), ...splitDocPaths(adrPath)]);
      const diffRes = await opts.cmd.run("git", ["diff", "--quiet", headSha, normalizedTargetSha, "--", ...coveredPaths], { cwd: opts.repoRoot });
      if (diffRes.exitCode !== 0) continue;
    }

    const projId = rev.project_id ?? opts.projectId ?? "proj";
    const approvalId = `appr:${projId}:${normKey}:${headSha}:${rev.finished_at || rev.updated_at || Date.now()}`;

    return {
      delegation: rev,
      reviewedSha: headSha,
      specPath,
      adrPath,
      approvalId,
    };
  }

  return null;
}

export interface SpecContract {
  kind: SpecWorkKind;
  projectId?: string;
  specPath?: string;
  specSha?: string;
  specSection?: string;
  adrPath?: string;
  isArchitectural?: boolean;
  altersContract?: boolean;
  mechanicalBasis?: string;
  approvalId?: string;
  preparedBaseSha?: string;
}

export interface VerifySpecGateInput {
  taskKey: string;
  role?: string;
  noCode?: boolean;
  level?: string;
  contract?: SpecContract | null;
  store: DelegationStore;
  cmd?: CmdRunner;
  repoRoot?: string;
  baseSha?: string;
  preparedBaseSha?: string;
  baseBranchName?: string | null;
  presetName?: string | null;
  workGraphMode?: WorkGraphMode;
  policy?: Policy | null;
  project?: ResolvedProject | null;
  task?: TaskQueueRow | null;
  payload?: any;
  specBeforeCode?: boolean;
  approvalMode?: "auto" | "manual" | (() => "auto" | "manual" | null) | null;
  /** §32.5.9 (r34.24, PLUG-447): shadow-mode observer pass — validate without mutating task_spec_contracts or task_queue. */
  readOnly?: boolean;
  /** §31.9 (PLUG-456): настраиваемый каталог контрактов приёмки */
  acceptanceDir?: string;
}

export interface VerifyReleaseDocumentsInput {
  taskKey: string;
  store: DelegationStore;
  cmd?: CmdRunner;
  repoRoot: string;
  publishedSha: string;
  contract?: SpecContract | null;
  project?: ResolvedProject | null;
  policy?: Policy | null;
  workGraphMode?: WorkGraphMode;
  task?: any;
  approvalMode?: "auto" | "manual" | (() => "auto" | "manual" | null) | null;
  /** §31.9 (PLUG-456): настраиваемый каталог контрактов приёмки */
  acceptanceDir?: string;
}

/** Check if spec-before-code enforcement is active for this invocation */
export function isSpecBeforeCodeEnforced(params: {
  workGraphMode?: WorkGraphMode;
  project?: ResolvedProject | null;
  policy?: Policy | null;
  specBeforeCode?: boolean;
}): boolean {
  if (params.specBeforeCode === false) return false;
  if ((params.policy as any)?.specBeforeCode === false) return false;
  if ((params.project as any)?.specBeforeCode === false) return false;

  if (params.specBeforeCode === true) return true;
  if ((params.policy as any)?.specBeforeCode === true) return true;
  if ((params.project as any)?.specBeforeCode === true) return true;

  if (params.workGraphMode === "shadow" || params.workGraphMode === "strict") {
    return true;
  }
  return false;
}

/** Parse / resolve a spec contract from all possible locations */
export function resolveTaskSpecContract(
  taskKey: string,
  store: DelegationStore,
  payload?: any,
  params?: any,
  acceptanceDir?: string,
): SpecContract | null {
  // 1. Explicit in params
  if (params?.contract && typeof params.contract === "object") {
    return normalizeContract(params.contract);
  }

  const normKey = normalizeTaskKey(taskKey);
  const effectiveAcceptanceDir = normalizeAcceptanceDir(
    acceptanceDir ?? params?.acceptanceDir ?? params?.project?.acceptanceDir
  );

  // 2. Persisted in task_spec_contracts table
  const row = store.getSpecContract(taskKey);
  if (row) {
    const taskRow = params?.task ?? store.getTask(taskKey);
    const pl = payload ?? (() => {
      if (!taskRow?.payload) return null;
      try {
        return JSON.parse(taskRow.payload);
      } catch {
        return null;
      }
    })();
    const freshSha = taskRow?.spec_sha ?? pl?.spec_sha ?? pl?.specSha;
    const freshPath = pl?.spec_path ?? pl?.specPath;
    const freshSection = pl?.spec_section ?? pl?.specSection;
    const freshAdr = pl?.adr_path ?? pl?.adrPath;
    const freshMechBasis = pl?.mechanical_basis ?? pl?.mechanicalBasis;
    const isArch = Boolean(row.is_architectural || row.adr_path || freshAdr);
    return {
      kind: row.kind,
      projectId: row.project_id ?? undefined,
      specPath: (row.approval_id ? row.spec_path : (freshPath ?? row.spec_path)) ?? undefined,
      specSha: (row.approval_id ? row.spec_sha : (freshSha ?? row.spec_sha)) ?? undefined,
      specSection: (row.approval_id ? row.spec_section : (freshSection ?? row.spec_section)) ?? undefined,
      adrPath: (row.approval_id ? row.adr_path : (freshAdr ?? row.adr_path)) ?? undefined,
      isArchitectural: isArch,
      altersContract: Boolean(row.alters_contract),
      mechanicalBasis: (row.approval_id ? row.mechanical_basis : (freshMechBasis ?? row.mechanical_basis)) ?? undefined,
      approvalId: row.approval_id ?? undefined,
      preparedBaseSha: row.prepared_base_sha ?? undefined,
    };
  }

  const taskRow = params?.task ?? store.getTask(taskKey);
  const pl = payload ?? (() => {
    if (!taskRow?.payload) return null;
    try {
      return JSON.parse(taskRow.payload);
    } catch {
      return null;
    }
  })();

  // 3. For release: transitional contract for in-flight legacy tasks (without stored contract in DB)
  if (params?.forRelease && taskRow) {
    const isAcceptedOrInFlight =
      taskRow.node === "release" ||
      taskRow.node === "review" ||
      taskRow.node === "checks" ||
      taskRow.node === "design_check" ||
      pl?.review_verdict === "OK" ||
      pl?.code_done === true;

    if (taskRow.route === "simple") {
      const apprId = pl?.approval_id ?? pl?.approvalId ?? (isAcceptedOrInFlight ? `appr:transition:${taskRow.project_id ?? "proj"}:${normKey}:mech:${taskRow.created_at || 1}` : undefined);
      return {
        kind: "mechanical",
        mechanicalBasis: pl?.mechanical_basis ?? pl?.mechanicalBasis ?? pl?.acceptance_text ?? `Transition contract for task ${normKey}`,
        approvalId: apprId,
      };
    }

    // Use task's spec_sha or payload's spec_sha first, then acceptance_sha
    const accSha =
      taskRow.spec_sha ??
      pl?.spec_sha ??
      pl?.specSha ??
      taskRow.acceptance_sha;
    if (accSha && accSha !== "base") {
      const apprId = pl?.approval_id ?? pl?.approvalId ?? (isAcceptedOrInFlight ? `appr:transition:${taskRow.project_id ?? "proj"}:${normKey}:${accSha}:${taskRow.created_at || 1}` : undefined);
      if (taskRow.route === "fix") {
        return {
          kind: "bugfix",
          specPath: (pl?.spec_path ?? pl?.specPath) || `${effectiveAcceptanceDir}/${normKey}.md`,
          specSection: (pl?.spec_section ?? pl?.specSection) || undefined,
          specSha: accSha,
          altersContract: false,
          approvalId: apprId,
        };
      }
      if (taskRow.route === "feature" || !taskRow.route) {
        return {
          kind: "behavior_change",
          specPath: (pl?.spec_path ?? pl?.specPath) || `${effectiveAcceptanceDir}/${normKey}.md`,
          specSha: accSha,
          adrPath: (pl?.adr_path ?? pl?.adrPath),
          isArchitectural: Boolean(pl?.is_architectural || pl?.isArchitectural || pl?.adr_path || pl?.adrPath),
          approvalId: apprId,
        };
      }
    }
  }

  // 4. From task payload (for pre-code gate and active task resolution)
  if (pl) {
    if (pl.spec_contract && typeof pl.spec_contract === "object") {
      return normalizeContract(pl.spec_contract);
    }
    if (pl.specContract && typeof pl.specContract === "object") {
      return normalizeContract(pl.specContract);
    }

    // Parse from acceptance_text if formatted
    if (typeof pl.acceptance_text === "string" && pl.acceptance_text.trim()) {
      const parsed = parseContractFromText(pl.acceptance_text);
      if (parsed) {
        return {
          ...parsed,
          approvalId: parsed.approvalId ?? pl.approval_id ?? pl.approvalId,
        };
      }
    }

    // Mechanical basis in payload OR simple route
    if (typeof pl.mechanical_basis === "string" || typeof pl.mechanicalBasis === "string" || taskRow?.route === "simple") {
      const basis = (pl.mechanical_basis ?? pl.mechanicalBasis ?? pl.acceptance_text) as string | undefined;
      if (basis) {
        return {
          kind: "mechanical",
          mechanicalBasis: basis,
          approvalId: pl.approval_id ?? pl.approvalId,
        };
      }
    }

    // Fix route with spec section or fix route
    if (typeof pl.spec_section === "string" || typeof pl.specSection === "string" || taskRow?.route === "fix") {
      const sha = (taskRow?.spec_sha ?? pl.spec_sha ?? pl.specSha) as string | undefined;
      return {
        kind: "bugfix",
        specPath: (pl.spec_path ?? pl.specPath) as string | undefined,
        specSha: sha,
        specSection: ((pl.spec_section ?? pl.specSection) || "§31.9") as string,
        altersContract: Boolean(pl.alters_contract ?? pl.altersContract),
        approvalId: pl.approval_id ?? pl.approvalId,
      };
    }

    // In feature route, spec node deliverables
    if (typeof pl.spec_path === "string" || typeof pl.specPath === "string") {
      const sp = (pl.spec_path ?? pl.specPath) as string;
      const sha = (taskRow?.spec_sha ?? pl.spec_sha ?? pl.specSha) as string | undefined;
      const adr = (pl.adr_path ?? pl.adrPath) as string | undefined;
      const isArch = Boolean(pl.is_architectural ?? pl.isArchitectural ?? adr);
      return {
        kind: "behavior_change",
        specPath: sp,
        specSha: sha,
        adrPath: adr,
        isArchitectural: isArch,
        approvalId: pl.approval_id ?? pl.approvalId,
      };
    }

    if (taskRow?.route === "feature" || taskRow?.spec_sha) {
      const sha = (taskRow?.spec_sha ?? pl.spec_sha ?? pl.specSha) as string | undefined;
      const adr = (pl.adr_path ?? pl.adrPath) as string | undefined;
      return {
        kind: "behavior_change",
        specPath: `${effectiveAcceptanceDir}/${normKey}.md`,
        specSha: sha,
        adrPath: adr,
        isArchitectural: Boolean(pl.is_architectural ?? pl.isArchitectural ?? adr),
        approvalId: pl.approval_id ?? pl.approvalId,
      };
    }
  }

  // 5. From existing delegations and review evidence (legacy / manual tasks where task_queue row doesn't exist)
  // Only allowed during release verification, never for code execution (§31.9)
  if (params?.forRelease) {
    const normKey = normalizeTaskKey(taskKey);
    const targetSha =
      params?.targetSha ??
      params?.publishedSha ??
      params?.preparedBaseSha ??
      params?.baseSha;
    const acceptedReview = (store as any).getLatestAcceptedReview?.(normKey, targetSha);
    if (acceptedReview) {
      const revSha = acceptedReview.reviewedSha;
      const projId = acceptedReview.delegation.project_id ?? "proj";
      const approvalId = `appr:transition:${projId}:${normKey}:${revSha}:${acceptedReview.delegation.created_at || 1}`;
      return {
        kind: "mechanical",
        projectId: projId,
        mechanicalBasis: `Accepted review on ${revSha} (delegation #${acceptedReview.delegation.id})`,
        specSha: revSha,
        approvalId,
      };
    }
  }

  return null;
}

function normalizeContract(raw: any): SpecContract {
  let kind: SpecWorkKind = raw.kind;
  if ((raw.kind as string) === "feature" || (raw.kind as string) === "behavior-change") {
    kind = "behavior_change";
  } else if ((raw.kind as string) === "fix") {
    kind = "bugfix";
  }
  return {
    kind,
    projectId: raw.projectId ?? raw.project_id,
    specPath: raw.specPath ?? raw.spec_path,
    specSha: raw.specSha ?? raw.spec_sha,
    specSection: raw.specSection ?? raw.spec_section,
    adrPath: raw.adrPath ?? raw.adr_path,
    isArchitectural: Boolean(raw.isArchitectural ?? raw.is_architectural),
    altersContract: Boolean(raw.altersContract ?? raw.alters_contract),
    mechanicalBasis: raw.mechanicalBasis ?? raw.mechanical_basis,
    approvalId: raw.approvalId ?? raw.approval_id,
    preparedBaseSha: raw.preparedBaseSha ?? raw.prepared_base_sha,
  };
}

export function parseContractFromText(text: string): SpecContract | null {
  const lines = text.split("\n");
  const dict: Record<string, string> = {};
  for (const line of lines) {
    const match = line.match(/^[-*#\s]*([a-zA-Z0-9_\sа-яА-ЯёЁ§]+)[:=]\s*(.+)$/);
    if (match && match[1] && match[2]) {
      const key = match[1].trim().toLowerCase();
      dict[key] = match[2].trim();
    }
  }

  const kindVal = dict["kind"] ?? dict["work kind"] ?? dict["тип"] ?? dict["назначение"];
  let kind: SpecWorkKind | undefined;
  if (kindVal) {
    const k = kindVal.toLowerCase();
    if (k.includes("behavior") || k.includes("поведение") || k.includes("feature")) {
      kind = "behavior_change";
    } else if (k.includes("bugfix") || k.includes("fix") || k.includes("исправление")) {
      kind = "bugfix";
    } else if (k.includes("mechanical") || k.includes("механическ")) {
      kind = "mechanical";
    }
  }

  const specPath = dict["spec"] ?? dict["specpath"] ?? dict["спецификация"] ?? dict["спека"];
  const specSha = dict["specsha"] ?? dict["spec_sha"] ?? dict["sha"] ?? dict["коммит"];
  const specSection = dict["section"] ?? dict["specsection"] ?? dict["пункт"] ?? dict["раздел"];
  const adrPath = dict["adr"] ?? dict["adrpath"];
  const isArch =
    dict["architectural"] === "true" ||
    dict["is_architectural"] === "true" ||
    dict["архитектура"] === "да" ||
    Boolean(adrPath);
  const alters =
    dict["alters_contract"] === "true" ||
    dict["изменяет_договор"] === "да";
  const mechanicalBasis =
    dict["mechanical_basis"] ?? dict["basis"] ?? dict["основание"];

  if (!kind && (specSection || alters)) kind = "bugfix";
  if (!kind && mechanicalBasis) kind = "mechanical";
  if (!kind && (specPath || specSha || adrPath)) kind = "behavior_change";

  if (!kind) return null;

  return {
    kind,
    specPath,
    specSha,
    specSection,
    adrPath,
    isArchitectural: isArch,
    altersContract: alters,
    mechanicalBasis,
  };
}

/**
 * Resolve the executor baseBranch configured for a preset (§31.9).
 */
export async function resolvePresetBaseBranch(
  presetName: string | undefined,
  deps?: {
    bbCli?: BbCli;
    policy?: Policy | null;
    presetDetails?: ReadonlyMap<string, { baseBranch?: string | null; environmentKind?: string | null }>;
  },
): Promise<string | null> {
  if (!presetName) return null;
  const fromMap =
    deps?.presetDetails?.get(presetName)?.baseBranch ??
    deps?.policy?.presetDetails?.get(presetName)?.baseBranch;
  if (fromMap) return fromMap;
  const fromPolicy = (deps?.policy as any)?.presets?.[presetName]?.baseBranch;
  if (fromPolicy) return fromPolicy;
  return null;
}

/** §32.5.7 (PLUG-398): пресет первого маршрута цепочки уровня — одинаково
 * для run-queue и прямого delegate (а не policy.routes[<маршрут графа>]). */
export function presetForLevel(
  policy: Policy | null | undefined,
  level: string | null | undefined,
): string | undefined {
  if (!policy || !level) return undefined;
  const first = policy.levels?.[level]?.chain?.[0];
  return first ? policy.routes?.[first]?.preset : undefined;
}

/**
 * §32.5.7 (PLUG-398): один расчёт входов гейта §31.9 на обоих путях —
 * пресет и его базовая ветка, ревизия запускаемой базы (`targetSha`).
 * Эффективный approvalMode и выбор последнего принятого ревью,
 * покрывающего базу, считает сам verifySpecBeforeCodeGate.
 */
export async function resolveSpecGateBase(input: {
  cmd?: CmdRunner;
  repoRoot?: string | null;
  from?: string | null;
  presetName?: string | null;
  policy?: Policy | null;
  project?: { baseBranch?: string | null } | null;
}): Promise<{
  presetName?: string;
  baseBranchName: string | null;
  baseSha?: string;
}> {
  const presetName = input.presetName ?? undefined;
  const presetBaseBranch = await resolvePresetBaseBranch(presetName, {
    policy: input.policy,
    presetDetails: (input.policy as any)?.presetDetails,
  });
  let baseSha: string | undefined;
  if (input.cmd && input.repoRoot) {
    try {
      baseSha = await resolveExecutorBaseSha({
        cmd: input.cmd,
        repoRoot: input.repoRoot,
        from: input.from,
        baseBranch:
          presetBaseBranch ??
          (input.project as any)?.baseBranch ??
          (input.policy as any)?.baseBranch,
      });
    } catch {}
  }
  return { presetName, baseBranchName: presetBaseBranch, baseSha };
}

/**
 * Resolve the exact base commit SHA from which the executor starts (§31.9).
 * Executor starts from `origin/<baseBranch>` (after git fetch) or from `--from`.
 */
export async function resolveExecutorBaseSha(opts: {
  cmd?: CmdRunner;
  repoRoot: string;
  from?: string | null;
  baseBranch?: string | null;
  baseBranchName?: string | null;
  fetchRemote?: boolean;
}): Promise<string> {
  const { cmd, repoRoot, from } = opts;
  if (!cmd) throw new Error("git runner required");
  const cwd = repoRoot;

  if (from && from.trim()) {
    let cleanFrom = from.trim();
    if (cleanFrom === "HEAD" || cleanFrom === "@") {
      const sym = await cmd.run("git", ["symbolic-ref", "-q", "--short", "HEAD"], { cwd });
      if (sym.exitCode === 0 && sym.stdout.trim()) {
        cleanFrom = sym.stdout.trim();
      }
    } else if (cleanFrom.startsWith("refs/heads/")) {
      cleanFrom = cleanFrom.slice("refs/heads/".length);
    }
    const rev = await cmd.run("git", ["rev-parse", cleanFrom], { cwd });
    if (rev.exitCode === 0 && rev.stdout.trim().length === 40) {
      return rev.stdout.trim();
    }
    throw new OrchestratorError(
      "spec-gate-violation",
      `spec-gate-violation: не удалось разрешить базовый коммит для --from ${from}`,
    );
  }

  if (opts.fetchRemote !== false) {
    try {
      await cmd.run("git", ["fetch", "origin"], { cwd, timeoutMs: 30_000 });
    } catch {}
  }

  const remotesRes = await cmd.run("git", ["remote"], { cwd });
  const hasOrigin =
    remotesRes.exitCode === 0 &&
    remotesRes.stdout
      .split("\n")
      .map((s) => s.trim())
      .includes("origin");

  const base = (opts.baseBranchName ?? opts.baseBranch)?.trim();
  if (base) {
    const probe = await cmd.run(
      "git",
      ["rev-parse", "--verify", "--quiet", `origin/${base}`],
      { cwd },
    );
    if (probe.exitCode === 0 && probe.stdout.trim().length === 40) {
      return probe.stdout.trim();
    }
    if (hasOrigin) {
      throw new OrchestratorError(
        "spec-gate-violation",
        `spec-gate-violation: не удалось разрешить базовый коммит origin/${base} в репозитории ${cwd}`,
      );
    }
    const localProbe = await cmd.run(
      "git",
      ["rev-parse", "--verify", "--quiet", base],
      { cwd },
    );
    if (localProbe.exitCode === 0 && localProbe.stdout.trim().length === 40) {
      return localProbe.stdout.trim();
    }
    throw new OrchestratorError(
      "spec-gate-violation",
      `spec-gate-violation: не удалось разрешить базовый коммит ${base} в репозитории ${cwd}`,
    );
  }

  const headSym = await cmd.run(
    "git",
    ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"],
    { cwd },
  );
  if (headSym.exitCode === 0 && headSym.stdout.trim()) {
    const headTarget = headSym.stdout.trim();
    const probe = await cmd.run(
      "git",
      ["rev-parse", "--verify", "--quiet", headTarget],
      { cwd },
    );
    if (probe.exitCode === 0 && probe.stdout.trim().length === 40) {
      return probe.stdout.trim();
    }
  }

  for (const candidate of ["main", "master", "dev"]) {
    const probe = await cmd.run(
      "git",
      ["rev-parse", "--verify", "--quiet", `origin/${candidate}`],
      { cwd },
    );
    if (probe.exitCode === 0 && probe.stdout.trim().length === 40) {
      return probe.stdout.trim();
    }
  }

  if (hasOrigin) {
    throw new OrchestratorError(
      "spec-gate-violation",
      `spec-gate-violation: не удалось разрешить базовую ветку origin в репозитории ${cwd}`,
    );
  }

  const headFallback = await cmd.run("git", ["rev-parse", "HEAD"], { cwd });
  if (headFallback.exitCode === 0 && headFallback.stdout.trim().length === 40) {
    return headFallback.stdout.trim();
  }

  throw new OrchestratorError(
    "spec-gate-violation",
    `spec-gate-violation: не удалось разрешить базовый коммит в репозитории ${cwd}`,
  );
}

function fullCommitSha(value: string | null | undefined): string | undefined {
  const clean = value?.trim() ?? "";
  return /^[0-9a-fA-F]{40}$/.test(clean) ? clean.toLowerCase() : undefined;
}

async function resolveCommitSha(
  cmd: CmdRunner,
  repoRoot: string,
  ref: string | null | undefined,
): Promise<string | undefined> {
  const clean = ref?.trim();
  if (!clean) return undefined;
  try {
    const rev = await cmd.run(
      "git",
      ["rev-parse", "--verify", "--quiet", `${clean}^{commit}`],
      { cwd: repoRoot },
    );
    return rev.exitCode === 0 ? fullCommitSha(rev.stdout.trim()) : undefined;
  } catch {
    return undefined;
  }
}

function strictSpecGateCauseSlug(cause?: string | null): string {
  const text = (cause ?? "").toLowerCase();
  if (
    text.includes("нет завершённого ревью") ||
    text.includes("принятая спецификация отсутствует") ||
    text.includes("не имеет принятой спецификации")
  ) {
    return "spec-review-missing";
  }
  if (
    text.includes("обычным ревью") ||
    text.includes("без доказанного диапазона") ||
    text.includes("kind=review") ||
    text.includes("не создаёт принятие")
  ) {
    return "spec-review-not-proven";
  }
  if (text.includes("changes") || text.includes("блокер")) {
    return "spec-review-changes";
  }
  if (
    text.includes("была изменена") ||
    text.includes("изменилась после") ||
    text.includes("дрейф") ||
    text.includes("drift") ||
    text.includes("после принятия")
  ) {
    return "spec-drift-after-acceptance";
  }
  if (
    text.includes("approvalid") ||
    text.includes("approval id") ||
    text.includes("идентификатор принятия") ||
    text.includes("принятие отозвано") ||
    text.includes("принятие было отозвано") ||
    text.includes("отсутствует принятие") ||
    (text.includes("ревью спецификации") && text.includes("отсутствует"))
  ) {
    return "spec-approval-missing";
  }
  return "spec-gate-requires-spec-revision";
}

function strictSpecRecoveryHint(
  input: VerifySpecGateInput,
  taskRow: TaskQueueRow | null | undefined,
  taskKey: string,
  cause?: string | null,
): string {
  const key = normalizeTaskKey(taskKey);
  const route = (taskRow as any)?.route ?? (input.task as any)?.route;
  const node = (taskRow as any)?.node ?? (input.task as any)?.node;
  if (route === "simple") {
    return `bb orchestrator reroute ${key} --route feature --reason spec-gate-requires-feature-pipeline`;
  }
  if (route === "fix" && !resolveHasSpecPath(input.store, taskRow)) {
    return `bb orchestrator reroute ${key} --route feature --reason spec-gate-requires-feature-pipeline`;
  }
  const postCodeNode =
    node === "code" || node === "checks" || node === "review" || node === "design_check";
  if ((route === "feature" || route === "fix") && (node === "spec_review" || postCodeNode)) {
    const slug =
      node === "review"
        ? "review-target-spec"
        : node === "design_check"
          ? "design-check-target-spec"
          : strictSpecGateCauseSlug(cause);
    return `bb orchestrator reject ${key} --target spec --reason ${slug}`;
  }
  return "bb orchestrator run-queue --once";
}

/**
 * PLUG-432 П1: the earliest commit T on the first-parent chain of `headSha`
 * (bounded by the contract base when it is an ancestor) such that T..headSha
 * is a clean spec range.  Returns undefined when even the last commit is not
 * a clean spec commit.
 */
async function findEarliestCleanSpecTailBase(
  cmd: CmdRunner,
  repoRoot: string,
  headSha: string,
  contractBase?: string,
  limit = 50,
): Promise<string | undefined> {
  let range = headSha;
  if (contractBase && contractBase !== headSha) {
    const anc = await cmd.run("git", ["merge-base", "--is-ancestor", contractBase, headSha], { cwd: repoRoot })
      .catch(() => ({ exitCode: 1 }));
    if (anc.exitCode === 0) range = `${contractBase}..${headSha}`;
  }
  const list = await cmd.run(
    "git", ["rev-list", "--first-parent", `--max-count=${limit}`, range], { cwd: repoRoot },
  ).catch(() => null);
  if (!list || list.exitCode !== 0) return undefined;
  const chain = list.stdout.split("\n").map((x) => x.trim()).filter((x) => fullCommitSha(x));
  let best: string | undefined;
  for (const commit of chain) {
    const parent = await resolveCommitSha(cmd, repoRoot, `${commit}^1`);
    if (!parent) break;
    const tail = await inspectSpecReviewRange(cmd, repoRoot, parent, headSha).catch(() => ({ ok: false }));
    if (!tail.ok) break;
    best = parent;
  }
  return best;
}

async function resolveAutoSpecReviewHint(
  input: VerifySpecGateInput,
  taskRow: TaskQueueRow | null | undefined,
  taskKey: string,
  opts: { headSha?: string | null; cause?: string | null } = {},
): Promise<string> {
  const key = normalizeTaskKey(taskKey);
  const createSpecHint = `сначала создай коммит спецификации: bb orchestrator delegate ${key} --level spec`;
  const strictMode = input.workGraphMode === "strict";
  if (!input.cmd || !input.repoRoot) {
    return strictMode ? strictSpecRecoveryHint(input, taskRow, key, opts.cause) : createSpecHint;
  }

  let payloadObj: any = input.payload;
  if (typeof payloadObj === "string") {
    try {
      payloadObj = JSON.parse(payloadObj);
    } catch {
      payloadObj = null;
    }
  }
  if (!payloadObj && taskRow?.payload) {
    try {
      payloadObj = JSON.parse(taskRow.payload);
    } catch {}
  }

  // PLUG-480 §31.9 п.6.3: hints are read-only consumers.  They compute the
  // effective recovery base with dryRun and never write SQLite.
  let recoveredPreSpecAmendSha: string | undefined;
  if (taskRow && payloadObj?.pre_spec_amend_sha && input.workGraphMode !== "off") {
    const recoveryModule = await import("./spec-amend-recovery.js");
    const recovery = await recoveryModule.recoverSpecAmendState(
      {
        store: input.store,
        cmd: input.cmd,
        repoRoot: input.repoRoot,
        policy: input.policy,
        mode: strictMode ? "strict" : "shadow",
      },
      taskRow,
      { actor: "spec-gate:hint", dryRun: true },
    );
    if (!recovery.ok) {
      if (recovery.reason === "git-error") {
        throw new OrchestratorError(
          "git-error",
          `git-error: не удалось проверить цикл правки спецификации задачи ${key}; состояние не изменено`,
          recovery.nextCommand,
        );
      }
      return recovery.nextStep;
    }
    if (recovery.nextCommand) return recovery.nextCommand;
    if (strictMode) return recovery.nextStep;
    recoveredPreSpecAmendSha = recovery.preSpecAmendSha;
  }
  if (strictMode) {
    return strictSpecRecoveryHint(input, taskRow, key, opts.cause);
  }

  const payloadSpecSha =
    payloadObj && typeof payloadObj === "object"
      ? ((payloadObj.spec_sha ?? payloadObj.specSha) as string | undefined)
      : undefined;
  const branch = taskRow?.branch?.trim();
  const headCandidates = [
    opts.headSha ?? undefined,
    input.preparedBaseSha,
    taskRow?.spec_sha ?? undefined,
    payloadSpecSha,
    branch ? `refs/heads/${branch}` : undefined,
  ];

  let headSha: string | undefined;
  for (const candidate of headCandidates) {
    headSha = await resolveCommitSha(input.cmd, input.repoRoot, candidate);
    if (headSha) break;
  }
  if (!headSha) return createSpecHint;

  // PLUG-432 hints: once code exists the next spec edit is a docs-only
  // commit on top of that code.  `--fresh` is offered only before code.
  const preSpecAmendSha = recoveredPreSpecAmendSha ?? (
    payloadObj && typeof payloadObj.pre_spec_amend_sha === "string"
      ? fullCommitSha(payloadObj.pre_spec_amend_sha) ?? payloadObj.pre_spec_amend_sha
      : undefined
  );
  let verifiedCodeSha: string | undefined;
  if (taskRow) {
    const tip = await findVerifiedCodeTip(input.store, input.cmd, input.repoRoot, taskRow, input.policy);
    if (!tip.ok) {
      if (tip.reason === "git-error") {
        throw new OrchestratorError(
          "git-error",
          `git-error: не удалось доказать кодовую вершину задачи ${key}`,
          `bb orchestrator recover-spec-amend ${key}`,
        );
      }
      const commands = tip.candidates
        .map((sha) => `bb orchestrator recover-spec-amend ${key} --code-tip ${sha}`)
        .join("; ");
      return `spec-amend-code-tip-ambiguous: расходящиеся кодовые вершины ${tip.candidates.join(", ")}; выбери одну: ${commands}`;
    }
    verifiedCodeSha = tip.sha ?? undefined;
  }
  const submittedCodeSha = verifiedCodeSha;
  if (preSpecAmendSha) {
    // Open amendment: the review range is strictly pre..H (§31.9 п. 4).  When
    // H carries code on top of pre, the spec writer restarts from pre itself.
    const amendRange = await inspectSpecReviewRange(input.cmd, input.repoRoot, preSpecAmendSha, headSha);
    if (amendRange.ok && preSpecAmendSha !== headSha) {
      return `bb orchestrator delegate ${key} --level review --kind spec_review --base-sha ${preSpecAmendSha} --from ${headSha}`;
    }
    return `сначала создай коммит спецификации поверх кода: bb orchestrator delegate ${key} --level spec --from ${preSpecAmendSha}`;
  }
  if (submittedCodeSha) {
    const postCodeRange = await inspectSpecReviewRange(input.cmd, input.repoRoot, submittedCodeSha, headSha);
    if (postCodeRange.ok && submittedCodeSha !== headSha) {
      return `bb orchestrator delegate ${key} --level review --kind spec_review --base-sha ${submittedCodeSha} --from ${headSha}`;
    }
    const contractBase =
      fullCommitSha(input.store.getSpecContract?.(key)?.spec_sha) ??
      (payloadObj && typeof payloadObj.previous_spec_sha === "string" ? fullCommitSha(payloadObj.previous_spec_sha) : undefined);
    const cleanTailBase = await findEarliestCleanSpecTailBase(input.cmd, input.repoRoot, headSha, contractBase);
    if (cleanTailBase) {
      return `bb orchestrator delegate ${key} --level review --kind spec_review --base-sha ${cleanTailBase} --from ${headSha}`;
    }
    return `сначала создай коммит спецификации поверх кода: bb orchestrator delegate ${key} --level spec --from ${headSha}`;
  }

  const mergeBaseBranch =
    ((input.project as any)?.mergeBaseBranch as string | undefined) ??
    ((input.project as any)?.baseBranch as string | undefined) ??
    ((input.project as any)?.target?.branch as string | undefined) ??
    input.baseBranchName ??
    ((input.policy as any)?.baseBranch as string | undefined) ??
    "main";
  const cleanBaseBranch = mergeBaseBranch.trim() || "main";
  const baseRefs = [
    cleanBaseBranch.startsWith("origin/") ? cleanBaseBranch : `origin/${cleanBaseBranch}`,
    ...(cleanBaseBranch !== "main" ? ["origin/main"] : []),
    cleanBaseBranch,
    ...(cleanBaseBranch !== "main" ? ["main"] : []),
  ].filter((ref, index, arr) => arr.indexOf(ref) === index);

  let baseTip: string | undefined;
  for (const ref of baseRefs) {
    baseTip = await resolveCommitSha(input.cmd, input.repoRoot, ref);
    if (baseTip) break;
  }
  if (!baseTip) return createSpecHint;

  let mergeBaseSha: string | undefined;
  try {
    const mergeBase = await input.cmd.run("git", ["merge-base", baseTip, headSha], {
      cwd: input.repoRoot,
    });
    if (mergeBase.exitCode === 0) {
      mergeBaseSha = fullCommitSha(mergeBase.stdout.trim().split("\n")[0]);
    }
  } catch {}
  if (!mergeBaseSha || mergeBaseSha === headSha) return createSpecHint;

  const rangeCheck = await inspectSpecReviewRange(input.cmd, input.repoRoot, mergeBaseSha, headSha);
  if (!rangeCheck.ok) {
    const codePaths = rangeCheck.blockingPaths.filter((p) => isCodePath(p));
    const shownCode = codePaths.slice(0, 3).join(", ");
    const shownBlocking = rangeCheck.blockingPaths.slice(0, 3).join(", ");
    const cause = codePaths.length > 0
      ? `содержит изменения кода (${shownCode}${codePaths.length > 3 ? ", …" : ""})`
      : rangeCheck.blockingPaths.length > 0
        ? `содержит файлы вне спецификации (${shownBlocking}${rangeCheck.blockingPaths.length > 3 ? ", …" : ""})`
        : "не является доказанным диапазоном спецификации";
    return `диапазон ${mergeBaseSha}..${headSha} ${cause}; ревью спецификации по нему не создаст принятие. Подготовь отдельный диапазон только со спецификацией от базовой ветки: bb orchestrator delegate ${key} --level spec --fresh`;
  }

  return `bb orchestrator delegate ${key} --level review --kind spec_review --base-sha ${mergeBaseSha} --from ${headSha}`;
}

/**
 * §31.9: Unified verification before code launch.
 * Throws OrchestratorError("spec-gate-violation", ...) if any requirement fails.
 */
export async function verifySpecBeforeCodeGate(
  input: VerifySpecGateInput,
): Promise<{
  contract?: SpecContract;
  wouldSaveContract?: {
    kind: string;
    spec_path?: string | null;
    spec_sha?: string | null;
    adr_path?: string | null;
  };
} | void> {
  // 1. Only code executors are subject to the gate (§31.9)
  // Non-code tasks, auditors, architects, reviewers, researchers, and post-code release verifiers bypass
  if (input.noCode === true) return;
  if (input.role && input.role !== "executor") return;
  if (
    input.level === "review" ||
    input.level === "research" ||
    input.level === "architect" ||
    input.level === "design" ||
    isSpecLevel(input.policy, input.level)
  ) {
    return;
  }

  const taskRow = input.task ?? input.store.getTask(input.taskKey);
  const taskConfMode = (taskRow as any)?.confirmation_mode ?? (input.task as any)?.confirmationMode;
  const effectiveApprovalMode = resolveEffectiveApprovalMode({
    taskConfirmationMode: taskConfMode,
    approvalMode: input.approvalMode,
    route: (taskRow as any)?.route ?? (input.task as any)?.route,
  });
  const isAutoMode = effectiveApprovalMode === "auto";

  let autoSpecReviewHintPromise: Promise<string> | undefined;
  const autoSpecReviewHint = (
    headSha?: string | null,
    cause?: string | null,
  ): Promise<string> => {
    if (headSha || cause) {
      return resolveAutoSpecReviewHint(input, taskRow, input.taskKey, { headSha, cause });
    }
    if (!autoSpecReviewHintPromise) {
      autoSpecReviewHintPromise = resolveAutoSpecReviewHint(input, taskRow, input.taskKey);
    }
    return autoSpecReviewHintPromise;
  };
  const errorWithModeHint = async (
    message: string,
    fallbackHint?: string,
    headSha?: string | null,
  ): Promise<OrchestratorError> =>
    new OrchestratorError(
      "spec-gate-violation",
      message,
      isAutoMode ? await autoSpecReviewHint(headSha, message) : fallbackHint,
    );

  // §31.9: Task waiting at owner_gate cannot launch code before owner decision
  if (input.task?.status === "waiting_approval" || input.task?.node === "owner_gate" || taskRow?.status === "waiting_approval" || taskRow?.node === "owner_gate") {
    if (isAutoMode) {
      throw await errorWithModeHint(
        `spec-gate-violation: задача ${input.taskKey} ещё не имеет принятой спецификации; автоматический запуск кода запрещён`,
      );
    }
    throw new OrchestratorError(
      "spec-gate-violation",
      `spec-gate-violation: задача ${input.taskKey} ожидает одобрения владельца (owner_gate); запуск кода до решения владельца запрещён`,
      "Одобри спецификацию через команду approve до запуска кода",
    );
  }

  // 2. Is documentation enforcement active?
  const enforced = isSpecBeforeCodeEnforced({
    workGraphMode: input.workGraphMode,
    project: input.project,
    policy: input.policy,
    specBeforeCode: input.specBeforeCode,
  });
  if (!enforced) {
    return;
  }

  // 3. Resolve contract
  let contract =
    input.contract ??
    resolveTaskSpecContract(
      input.taskKey,
      input.store,
      input.payload,
      input,
      input.acceptanceDir ?? input.project?.acceptanceDir,
    );

  let pendingContractToSave: SpecContract | null = null;

  if (!input.repoRoot || !input.repoRoot.trim()) {
    throw new OrchestratorError(
      "spec-gate-violation",
      `spec-gate-violation: репозиторий задачи ${input.taskKey} не определён или недоступен для проверки спецификации`,
      "Убедись, что репозиторий проекта доступен на текущем хосте",
    );
  }

  if (!input.cmd) {
    throw new OrchestratorError(
      "spec-gate-violation",
      `spec-gate-violation: git-команды недоступны для проверки спецификации задачи ${input.taskKey}`,
    );
  }

  // Resolve base commit SHA if possible before review matching (§31.9: exact executor base)
  const cmd = input.cmd;
  const cwd = input.repoRoot;
  let currentBaseSha = input.baseSha;
  let baseShaError: Error | null = null;
  if (!currentBaseSha && cwd && cmd) {
    const presetBaseBranch = await resolvePresetBaseBranch(input.presetName ?? undefined, {
      policy: input.policy,
    });
    try {
      currentBaseSha = await resolveExecutorBaseSha({
        cmd,
        repoRoot: cwd,
        from: input.preparedBaseSha,
        baseBranch:
          presetBaseBranch ??
          input.baseBranchName ??
          (input.project as any)?.baseBranch,
      });
    } catch (err: any) {
      baseShaError = err;
    }
  }

  const targetSha = currentBaseSha ?? input.preparedBaseSha ?? input.baseSha;

  const storedContract = input.store.getSpecContract(input.taskKey);

  // §31.9 NET-46: in auto mode, positive spec review on exact SHA automatically resolves & persists contract
  if (isAutoMode) {
    const specRev = await findAcceptedSpecReview({
      taskKey: input.taskKey,
      store: input.store,
      cmd: input.cmd,
      repoRoot: input.repoRoot,
      projectId: (taskRow as any)?.project_id ?? (input.project as any)?.id,
      baseBranch:
        input.baseBranchName ??
        (input.project as any)?.baseBranch ??
        (input.policy as any)?.baseBranch,
      targetSha,
      previousContract: storedContract,
    });
    if (specRev) {
      let isRevokedForSameRev = false;

      if (storedContract && (!storedContract.approval_id || !storedContract.approval_id.trim())) {
        const reviewFinishedTime = specRev.delegation.finished_at ?? specRev.delegation.updated_at ?? specRev.delegation.created_at;
        if (reviewFinishedTime != null && reviewFinishedTime <= storedContract.updated_at) {
          isRevokedForSameRev = true;
        }
      }

      if (!isRevokedForSameRev) {
        const shouldSynthesize =
          !contract ||
          !contract.approvalId ||
          (Boolean(contract.specSha) && !isShaMatch(contract.specSha, specRev.reviewedSha));
        if (shouldSynthesize) {
          let plObj: any = {};
          if (taskRow?.payload) {
            try {
              plObj = JSON.parse(taskRow.payload);
            } catch {}
          }
          const adr = specRev.adrPath ?? contract?.adrPath ?? plObj.adr_path ?? plObj.adrPath;
          const isArch = Boolean(
            specRev.adrPath || (contract?.isArchitectural ?? (plObj.is_architectural || plObj.isArchitectural)),
          );
          const alters =
            contract?.altersContract ??
            Boolean(plObj.alters_contract || plObj.altersContract);
          const section =
            contract?.specSection ??
            plObj.spec_section ??
            plObj.specSection;

          const synthesizedContract: SpecContract = {
            ...(contract ?? {}),
            kind:
              contract?.kind ??
              ((taskRow as any)?.route === "fix"
                ? "bugfix"
                : "behavior_change"),
            projectId:
              (taskRow as any)?.project_id ?? (input.project as any)?.id ?? contract?.projectId,
            specPath: specRev.specPath,
            specSha: specRev.reviewedSha,
            specSection: section,
            adrPath: adr,
            approvalId: specRev.approvalId,
            altersContract: alters,
            isArchitectural: isArch,
            preparedBaseSha: targetSha,
          };
          pendingContractToSave = synthesizedContract;
          contract = synthesizedContract;
        }
      }
    }
  }

  const normKey = normalizeTaskKey(input.taskKey);
  const targetProjId = (taskRow as any)?.project_id ?? (input.project as any)?.id;
  const taskReviews = input.store.delegationsByTask(normKey).filter(
    (d) =>
      (d.level.includes("review") || d.level === "audit" || d.level === "spec_review") &&
      d.level !== "release-audit" &&
      d.status === "done" &&
      (!targetProjId || !d.project_id || d.project_id === targetProjId),
  );

  const isStoredRevoked = Boolean(
    storedContract && (!storedContract.approval_id || !storedContract.approval_id.trim()),
  );
  const hasValidApproval = Boolean(
    contract?.approvalId && contract.approvalId.trim(),
  );

  if (!contract || (isAutoMode && !hasValidApproval && !isStoredRevoked && taskReviews.length > 0)) {
    if (!isAutoMode) {
      if (effectiveApprovalMode === "manual") {
        throw new OrchestratorError(
          "spec-gate-violation",
          `spec-gate-violation: задача ${input.taskKey} ожидает одобрения спецификации владельцем (approvalMode: manual); договор приёмки не подтверждён владельцем`,
          "Одобри спецификацию через команду approve до запуска кода",
        );
      }
      throw new OrchestratorError(
        "spec-gate-violation",
        `spec-gate-violation: задача ${input.taskKey} изменяет кодовую базу, но принятая спецификация или договор приёмки отсутствует (§31.9; approvalMode: не задан)`,
        await autoSpecReviewHint(
          null,
          `spec-gate-violation: задача ${input.taskKey} изменяет кодовую базу, но принятая спецификация или договор приёмки отсутствует`,
        ),
      );
    }

    const reviews = taskReviews;

    const autoViolation = async (
      message: string,
      headSha?: string | null,
    ): Promise<OrchestratorError> =>
      new OrchestratorError(
        "spec-gate-violation",
        message,
        await autoSpecReviewHint(headSha, message),
      );

    if (reviews.length === 0) {
      throw await autoViolation(
        `spec-gate-violation: по задаче ${input.taskKey} нет завершённого ревью спецификации для целевого коммита; принятая спецификация отсутствует (§31.9; approvalMode: auto)`,
      );
    }

    const latestReview = reviews[0];
    let latestAttach: any = null;
    if (latestReview.attach) {
      try {
        latestAttach = JSON.parse(latestReview.attach);
      } catch {}
    }

    const events = input.store.listEvents("review.verdict");
    const verdictEvent = events.slice().reverse().find((e) => {
      try {
        return JSON.parse(e.payload).delegationId === latestReview.id;
      } catch {
        return false;
      }
    });
    let verdictPayload: any = null;
    if (verdictEvent) {
      try {
        verdictPayload = JSON.parse(verdictEvent.payload);
      } catch {}
    }
    const verdict = typeof verdictPayload?.verdict === "string" ? verdictPayload.verdict.toUpperCase() : undefined;
    const blockers = typeof verdictPayload?.blockers === "number" ? verdictPayload.blockers : 0;
    const verdictOk = verdict === "OK" && blockers === 0;
    const attachKind = typeof latestAttach?.kind === "string" ? latestAttach.kind : undefined;

    if (attachKind && attachKind !== "spec_review") {
      throw await autoViolation(
        `spec-gate-violation: последнее ревью по задаче ${input.taskKey} было обычным ревью кода (делегирование ${latestReview.id}, kind=${attachKind}), требуется ревью спецификации (kind=spec_review)`,
      );
    }

    if (attachKind !== "spec_review") {
      throw await autoViolation(
        `spec-gate-violation: последнее ревью по задаче ${input.taskKey} было обычным ревью кода или старой записью без доказанного диапазона (делегирование ${latestReview.id}, kind=review), требуется ревью спецификации (kind=spec_review). Для старой записи ревью без доказанного базового коммита требуется назначить ревью спецификации с явным диапазоном SHA (baseSha и headSha) до запуска кода`,
      );
    }

    if (verdict === "CHANGES" || blockers > 0) {
      throw await autoViolation(
        `spec-gate-violation: последнее ревью спецификации по задаче ${input.taskKey} (делегирование ${latestReview.id}) вернуло вердикт CHANGES (${blockers} блокеров)`,
      );
    }

    if (!verdictOk) {
      throw await autoViolation(
        `spec-gate-violation: последнее ревью спецификации по задаче ${input.taskKey} (делегирование ${latestReview.id}) не содержит положительного вердикта OK; принятое ревью спецификации отсутствует`,
      );
    }

    const reviewToCheckProven = Boolean(
      latestAttach &&
        latestAttach.kind === "spec_review" &&
        latestAttach.baseSha &&
        latestAttach.headSha &&
        latestAttach.repo,
    );

    if (!reviewToCheckProven) {
      throw await autoViolation(
        `spec-gate-violation: задача ${input.taskKey} изменяет кодовую базу, но принятая спецификация отсутствует (§31.9). Для старой записи ревью без доказанного базового коммита требуется назначить ревью спецификации с явным диапазоном SHA (baseSha и headSha) до запуска кода`,
      );
    }

    if (latestAttach?.baseSha && latestAttach?.headSha && input.cmd && input.repoRoot) {
      const currentRepo = await resolveRepoIdentity(input.cmd, input.repoRoot);
      if (latestAttach.repo && currentRepo && latestAttach.repo !== currentRepo) {
        let attachedRepo = latestAttach.repo;
        try {
          attachedRepo = realpathSync(latestAttach.repo);
        } catch {}
        let repoMatches = attachedRepo === currentRepo;
        if (!repoMatches) {
          try {
            repoMatches = (await resolveRepoIdentity(input.cmd, latestAttach.repo)) === currentRepo;
          } catch {}
        }
        if (!repoMatches) {
          throw await autoViolation(
            `spec-gate-violation: ревью спецификации выполнено в другом репозитории (${latestAttach.repo} !== ${currentRepo}; approvalMode: auto)`,
          );
        }
      }
      const rangeCheck = await verifySpecReviewRange(input.cmd, input.repoRoot, latestAttach.baseSha, latestAttach.headSha);
      if (!rangeCheck.ok) {
        throw await autoViolation(
          `spec-gate-violation: диапазон ревью спецификации ${latestAttach.baseSha.slice(0, 7)}..${latestAttach.headSha.slice(0, 7)} содержит изменения исходного кода (§31.9; approvalMode: auto)`,
        );
      }
    }

    if (targetSha && latestAttach?.headSha && !isShaMatch(latestAttach.headSha, targetSha)) {
      throw await autoViolation(
        `spec-gate-violation: спецификация изменилась после принятия ревью: ревью спецификации принято для редакции ${latestAttach.headSha}, текущая целевая редакция ${targetSha} (§31.9; approvalMode: auto)`,
        targetSha,
      );
    }

    throw await autoViolation(
      `spec-gate-violation: по задаче ${input.taskKey} не удалось подтвердить принятое ревью спецификации для целевого коммита; принятая спецификация отсутствует (§31.9; approvalMode: auto)`,
    );
  }

  // 4. Verify approval linkage (§31.9: "привязано к той же редакции")
  if (!contract.approvalId || !contract.approvalId.trim() || !contract.approvalId.startsWith("appr:")) {
    if (isAutoMode) {
      throw await errorWithModeHint(
        `spec-gate-violation: ревью спецификации по задаче ${input.taskKey} отсутствует или его принятие было отозвано; идентификатор принятия отсутствует либо имеет неверный формат`,
      );
    }
    throw new OrchestratorError(
      "spec-gate-violation",
      `spec-gate-violation: принятие спецификации или договора приёмки для задачи ${input.taskKey} отсутствует или было отозвано (approvalId отсутствует, отозван или имеет неверный формат)`,
      effectiveApprovalMode === "manual"
        ? "Одобри спецификацию через команду approve до запуска кода"
        : undefined,
    );
  }
  if (contract.approvalId.startsWith("appr:")) {
    const parts = contract.approvalId.split(":");
    const isTransition = parts[1] === "transition";
    const apprProj = isTransition ? parts[2] : parts[1];
    const apprKey = isTransition ? parts[3] : parts[2];
    const normInputKey = normalizeTaskKey(input.taskKey);
    if (apprKey && apprKey !== normInputKey) {
      throw new OrchestratorError(
        "spec-gate-violation",
        `spec-gate-violation: принятие ${contract.approvalId} принадлежит другой задаче (${apprKey} !== ${normInputKey})`,
      );
    }
    const effectiveProj = (input.task as any)?.project_id ?? contract.projectId;
    if (apprProj && apprProj !== "proj" && apprProj !== "transition" && effectiveProj && apprProj !== effectiveProj) {
      throw new OrchestratorError(
        "spec-gate-violation",
        `spec-gate-violation: принятие ${contract.approvalId} принадлежит другому проекту (${apprProj} !== ${effectiveProj})`,
      );
    }
    const apprSha = isTransition ? parts[4] : parts[3];
    if (
      apprSha &&
      contract.specSha &&
      apprSha !== "base" &&
      apprSha !== "sha" &&
      /^[0-9a-fA-F]{4,40}$/.test(apprSha)
    ) {
      if (!isShaMatch(apprSha, contract.specSha)) {
        throw await errorWithModeHint(
          `spec-gate-violation: спецификация изменилась после одобрения: принятие ${contract.approvalId} привязано к редакции ${apprSha}, текущая редакция спецификации ${contract.specSha}`,
          undefined,
          contract.specSha,
        );
      }
    }
  }

  // If stored contract exists in DB or task is manual, ensure approvalId matches and is not revoked
  const effectiveConfMode =
    (taskConfMode === "auto" || taskConfMode === "manual")
      ? taskConfMode
      : effectiveApprovalMode;

  if (effectiveConfMode === "manual") {
    if (!storedContract || !storedContract.approval_id) {
      throw new OrchestratorError(
        "spec-gate-violation",
        `spec-gate-violation: задача ${input.taskKey} требует одобрения владельца в task_spec_contracts, но запись отсутствует или была отозвана`,
        "Одобри спецификацию через команду approve до запуска кода",
      );
    }
    if (
      storedContract.approval_id !== contract.approvalId &&
      !contract.approvalId.startsWith("appr:transition:")
    ) {
      throw new OrchestratorError(
        "spec-gate-violation",
        `spec-gate-violation: принятие ${contract.approvalId} не совпадает с сохранённым в базе (${storedContract.approval_id})`,
      );
    }
  } else if (storedContract) {
    if (!storedContract.approval_id || !storedContract.approval_id.trim()) {
      if (!pendingContractToSave) {
        if (isAutoMode) {
          throw await errorWithModeHint(
            `spec-gate-violation: ревью спецификации по задаче ${input.taskKey} отсутствует или его принятие было отозвано в task_spec_contracts`,
          );
        }
        throw new OrchestratorError(
          "spec-gate-violation",
          `spec-gate-violation: задача ${input.taskKey} требует одобрения владельца в task_spec_contracts, но запись отсутствует или была отозвана`,
          effectiveApprovalMode === "manual"
            ? "Одобри спецификацию через команду approve до запуска кода"
            : undefined,
        );
      }
    } else if (!pendingContractToSave) {
      if (
        storedContract.approval_id !== contract.approvalId &&
        !contract.approvalId.startsWith("appr:transition:")
      ) {
        throw new OrchestratorError(
          "spec-gate-violation",
          `spec-gate-violation: принятие ${contract.approvalId} не совпадает с сохранённым в базе (${storedContract.approval_id})`,
        );
      }
    }
  }

  // 5. Validate according to work kind (mechanical tasks require no spec, but require valid basis and accessible git repo)
  if (contract.kind === "mechanical") {
    if (!contract.mechanicalBasis || !contract.mechanicalBasis.trim()) {
      throw new OrchestratorError(
        "spec-gate-violation",
        `spec-gate-violation: для механической задачи ${input.taskKey} отсутствует явное основание (mechanicalBasis)`,
        "Укажи основание механической работы без изменения поведения",
      );
    }
    if (cmd && cwd) {
      const probe = await cmd.run("git", ["rev-parse", "--git-dir"], { cwd });
      if (probe.exitCode !== 0) {
        throw new OrchestratorError(
          "spec-gate-violation",
          `spec-gate-violation: не удалось разрешить базовый коммит в репозитории ${cwd}: ${probe.stderr || "not a git repository"}`,
        );
      }
    }
    return;
  }

  // Resolve base commit SHA if possible (§31.9: exact executor base)
  if (!currentBaseSha && cwd && cmd) {
    if (baseShaError) {
      throw baseShaError;
    }
    const presetBaseBranch = await resolvePresetBaseBranch(input.presetName ?? undefined, {
      policy: input.policy,
    });
    currentBaseSha = await resolveExecutorBaseSha({
      cmd,
      repoRoot: cwd,
      from: input.preparedBaseSha,
      baseBranch:
        presetBaseBranch ??
        input.baseBranchName ??
        (input.project as any)?.baseBranch,
    });
  }

  if (contract.kind === "behavior_change") {
    if (!currentBaseSha) {
      throw new OrchestratorError(
        "spec-gate-violation",
        `spec-gate-violation: не удалось разрешить базовый коммит в репозитории ${cwd}: git rev-parse HEAD returned empty`,
      );
    }
    if (!contract.specPath || !contract.specPath.trim()) {
      throw new OrchestratorError(
        "spec-gate-violation",
        `spec-gate-violation: для изменения нового поведения в задаче ${input.taskKey} не указан путь к спецификации (specPath)`,
        "Укажи specPath принятой спецификации в договоре приёмки",
      );
    }
    if (!contract.specSha || !contract.specSha.trim() || contract.specSha === "base") {
      throw new OrchestratorError(
        "spec-gate-violation",
        `spec-gate-violation: для изменения поведения в задаче ${input.taskKey} отсутствует или недействителен коммит принятой спецификации (specSha)`,
        "Укажи точный SHA коммита принятой спецификации (specSha)",
      );
    }
    if (contract.isArchitectural && (!contract.adrPath || !contract.adrPath.trim())) {
      throw new OrchestratorError(
        "spec-gate-violation",
        `spec-gate-violation: архитектурное изменение в задаче ${input.taskKey} требует наличия принятого ADR (adrPath отсутствует)`,
        "Создай и согласуй ADR перед запуском реализации",
      );
    }

    // Git plumbing checks
    if (cmd && currentBaseSha) {
      // 1. Verify specSha commit exists and is reachable in repository
      const catCommit = await cmd.run(
        "git",
        ["cat-file", "-e", `${contract.specSha}^{commit}`],
        { cwd },
      );
      if (catCommit.exitCode !== 0) {
        throw new OrchestratorError(
          "spec-gate-violation",
          `spec-gate-violation: коммит спецификации ${contract.specSha} не найден в репозитории (чужой или недоступный SHA)`,
        );
      }

      // Check if specSha is ancestor of baseSha
      const ancestorRes = await cmd.run(
        "git",
        ["merge-base", "--is-ancestor", contract.specSha, currentBaseSha],
        { cwd },
      );
      if (ancestorRes.exitCode !== 0) {
        throw new OrchestratorError(
          "spec-gate-violation",
          `spec-gate-violation: коммит спецификации ${contract.specSha} не найден в истории базовой ветки (${currentBaseSha})`,
          `Влей коммит спецификации в базовую ветку перед запуском кода; затем продолжи от принятой редакции: bb orchestrator delegate ${input.taskKey} --level ${input.level} --from ${contract.specSha}`,
        );
      }

      // 2. Verify all spec documents exist in base commit
      const specFiles = splitDocPaths(contract.specPath);
      const adrFiles = splitDocPaths(contract.adrPath);

      if (specFiles.length === 0) {
        throw new OrchestratorError(
          "spec-gate-violation",
          `spec-gate-violation: для изменения поведения в задаче ${input.taskKey} не указан путь к спецификации (specPath)`,
        );
      }

      for (const sp of specFiles) {
        const catSpec = await cmd.run(
          "git",
          ["cat-file", "-e", `${currentBaseSha}:${sp}`],
          { cwd },
        );
        if (catSpec.exitCode !== 0) {
          throw new OrchestratorError(
            "spec-gate-violation",
            `spec-gate-violation: файл спецификации ${sp} отсутствует в базовом коммите ${currentBaseSha}`,
          );
        }
      }

      // 2b. Race condition: base branch moved between preparation and spawn
      let prepSha = contract.preparedBaseSha ?? input.preparedBaseSha;
      if (prepSha && !/^[0-9a-fA-F]{40}$/.test(prepSha)) {
        const rev = await cmd.run("git", ["rev-parse", prepSha], { cwd });
        if (rev.exitCode === 0 && rev.stdout.trim().length === 40) {
          prepSha = rev.stdout.trim();
        }
      }
      if (
        prepSha &&
        prepSha !== currentBaseSha
      ) {
        const diffPaths = [...specFiles, ...adrFiles];
        const driftBaseSha = contract.specSha ?? prepSha;
        const diffRes = await cmd.run(
          "git",
          ["diff", "--name-only", driftBaseSha, currentBaseSha, "--", ...diffPaths],
          { cwd },
        );
        if (diffRes.exitCode === 0 && diffRes.stdout.trim()) {
          const changed = diffRes.stdout.trim().split("\n").map((s) => s.trim()).filter(Boolean);
          throw await errorWithModeHint(
            `spec-gate-violation: спецификация изменилась после одобрения: целевая базовая ветка изменилась (${prepSha} -> ${currentBaseSha}), изменены документы: ${changed.join(", ")}; требуется новая сверка`,
            "Согласуй изменения спецификации заново перед запуском реализации",
            currentBaseSha,
          );
        }
      }

      // 2c. Verify all spec documents have not drifted between accepted specSha and currentBaseSha
      if (contract.specSha) {
        for (const sp of specFiles) {
          const specDiff = await cmd.run(
            "git",
            ["diff", "--quiet", contract.specSha, currentBaseSha, "--", sp],
            { cwd },
          );
          if (specDiff.exitCode !== 0) {
            throw await errorWithModeHint(
              `spec-gate-violation: спецификация ${sp} в базовом коммите ${currentBaseSha} была изменена по сравнению с принятой версией (${contract.specSha})`,
              "Согласуй изменения спецификации заново перед запуском реализации",
              currentBaseSha,
            );
          }
        }
      }

      // 3. If architectural or ADR files exist, verify adrPath exists in base commit and has not drifted
      if (contract.isArchitectural || adrFiles.length > 0) {
        for (const ap of adrFiles) {
          const catAdr = await cmd.run(
            "git",
            ["cat-file", "-e", `${currentBaseSha}:${ap}`],
            { cwd },
          );
          if (catAdr.exitCode !== 0) {
            throw new OrchestratorError(
              "spec-gate-violation",
              `spec-gate-violation: файл ADR ${ap} отсутствует в базовом коммите ${currentBaseSha}`,
            );
          }
          if (contract.specSha) {
            const adrDiff = await cmd.run(
              "git",
              ["diff", "--quiet", contract.specSha, currentBaseSha, "--", ap],
              { cwd },
            );
            if (adrDiff.exitCode !== 0) {
              throw await errorWithModeHint(
                `spec-gate-violation: файл ADR ${ap} в базовом коммите ${currentBaseSha} был изменен по сравнению с принятой версией (${contract.specSha})`,
                "Согласуй изменения ADR заново перед запуском реализации",
                currentBaseSha,
              );
            }
          }
        }
      }
    }
  } else if (contract.kind === "bugfix") {
    const specFiles = splitDocPaths(contract.specPath);
    if (specFiles.length === 0) {
      throw new OrchestratorError(
        "spec-gate-violation",
        `spec-gate-violation: для исправления ошибки в рамках существующего поведения задачи ${input.taskKey} не указан путь к принятой спецификации (specPath)`,
        "Укажи specPath существующей спецификации",
      );
    }
    if (!contract.specSection || !contract.specSection.trim()) {
      throw new OrchestratorError(
        "spec-gate-violation",
        `spec-gate-violation: для исправления ошибки в задаче ${input.taskKey} не указан пункт спецификации (specSection)`,
        "Укажи пункт или раздел спецификации, поведение которого восстанавливается",
      );
    }
    if (contract.altersContract === true) {
      throw new OrchestratorError(
        "spec-gate-violation",
        `spec-gate-violation: исправление ошибки в задаче ${input.taskKey} требует изменения договора (altersContract = true); задача возвращается на этап описания спецификации`,
        "Создай спецификацию на изменение поведения вместо исправления",
      );
    }

    if (!contract.specSha || contract.specSha === "base" || !contract.specSha.trim()) {
      throw new OrchestratorError(
        "spec-gate-violation",
        `spec-gate-violation: для исправления в задаче ${input.taskKey} отсутствует или недействителен коммит спецификации (${contract.specSha || "пусто"})`,
        "Укажи specSha принятой спецификации, поведение которой восстанавливается",
      );
    }

    // Git checks
    if (cmd && currentBaseSha) {
      for (const sp of specFiles) {
        const catSpec = await cmd.run(
          "git",
          ["cat-file", "-e", `${currentBaseSha}:${sp}`],
          { cwd },
        );
        if (catSpec.exitCode !== 0) {
          throw new OrchestratorError(
            "spec-gate-violation",
            `spec-gate-violation: файл спецификации ${sp} отсутствует в базовом коммите ${currentBaseSha}`,
          );
        }
      }

      // Check section exists in file
      let foundSection = false;
      for (const sp of specFiles) {
        const showSpec = await cmd.run(
          "git",
          ["show", `${currentBaseSha}:${sp}`],
          { cwd },
        );
        if (
          showSpec.exitCode === 0 &&
          sectionExistsInMarkdown(showSpec.stdout, contract.specSection)
        ) {
          foundSection = true;
          break;
        }
      }
      if (!foundSection) {
        throw new OrchestratorError(
          "spec-gate-violation",
          `spec-gate-violation: пункт спецификации "${contract.specSection}" не найден в файле ${contract.specPath} на базовом коммите`,
        );
      }

      if (contract.specSha) {
        for (const sp of specFiles) {
          const specDiff = await cmd.run(
            "git",
            ["diff", "--quiet", contract.specSha, currentBaseSha, "--", sp],
            { cwd },
          );
          if (specDiff.exitCode !== 0) {
            throw await errorWithModeHint(
              `spec-gate-violation: спецификация ${sp} в базовом коммите ${currentBaseSha} была изменена по сравнению с принятой версией (${contract.specSha})`,
              "Согласуй изменения спецификации заново перед запуском реализации",
              currentBaseSha,
            );
          }
        }
      }
    }
  } else if (contract.kind === "mechanical") {
    if (!contract.mechanicalBasis || !contract.mechanicalBasis.trim()) {
      throw new OrchestratorError(
        "spec-gate-violation",
        `spec-gate-violation: для механической работы без изменения поведения в задаче ${input.taskKey} не указано основание (mechanicalBasis)`,
        "Зафиксируй явное основание в договоре приёмки",
      );
    }
  } else {
    throw new OrchestratorError(
      "spec-gate-violation",
      `spec-gate-violation: неизвестный тип работы "${(contract as any).kind}" в договоре приёмки задачи ${input.taskKey} (ожидается: behavior_change, bugfix или mechanical)`,
    );
  }

  if (pendingContractToSave && !input.readOnly) {
    const now = Date.now();
    input.store.saveSpecContract(
      {
        ...pendingContractToSave,
        taskKey: input.taskKey,
      },
      now,
    );
    if (taskRow) {
      let plObj: any = {};
      if (taskRow.payload) {
        try {
          plObj = JSON.parse(taskRow.payload);
        } catch {}
      }
      plObj.approval_id = pendingContractToSave.approvalId;
      plObj.spec_sha = pendingContractToSave.specSha;
      plObj.spec_path = pendingContractToSave.specPath;
      input.store.updateTask(taskRow.task_key, {
        spec_sha: pendingContractToSave.specSha,
        payload: JSON.stringify(plObj),
      });
    }
  }

  return {
    contract: contract ?? (pendingContractToSave ? {
      ...pendingContractToSave,
      taskKey: input.taskKey,
    } : undefined),
    wouldSaveContract: pendingContractToSave
      ? {
          kind: pendingContractToSave.kind,
          spec_path: pendingContractToSave.specPath,
          spec_sha: pendingContractToSave.specSha,
          adr_path: pendingContractToSave.adrPath,
        }
      : undefined,
  };
}

type SpecContractRowFingerprint = {
  specSha: string | null;
  approvalId: string | null;
  updatedAt: number | null;
} | null;

function specContractRowFingerprint(
  row: TaskSpecContractRow | null,
): SpecContractRowFingerprint {
  if (!row) return null;
  return {
    specSha: row.spec_sha ?? null,
    approvalId: row.approval_id ?? null,
    updatedAt: row.updated_at ?? null,
  };
}

function sameSpecContractRowFingerprint(
  a: SpecContractRowFingerprint,
  b: SpecContractRowFingerprint,
): boolean {
  if (a == null || b == null) return a === b;
  return (
    a.specSha === b.specSha &&
    a.approvalId === b.approvalId &&
    a.updatedAt === b.updatedAt
  );
}

/**
 * §31.9 (r34.24, PLUG-447): Materialize SpecContract into `task_spec_contracts`
 * upon positive spec_review verdict ({"verdict":"OK","blockers":0}) in 3 steps:
 * 1) verdict claims verdict_event_at (in setStatusIf);
 * 2) asynchronous git range and ancestry checks outside transaction;
 * 3) atomic recording of delegations.spec_contract_at and persisting contract into
 *    task_spec_contracts and task_queue in a single transaction.
 */
export async function materializeSpecReviewContractOnVerdict(opts: {
  store: DelegationStore;
  delegation: {
    id: number;
    task_key: string;
    project_id?: string | null;
    continue_from?: string | null;
    attach?: string | null;
    finished_at?: number | null;
    updated_at?: number | null;
    created_at?: number | null;
  };
  reviewVerdict?: { verdict?: string; blockers?: number | null } | null;
  cmd?: CmdRunner;
  approvalMode?: "auto" | "manual" | (() => "auto" | "manual" | null) | null;
  policy?: Policy | null;
  project?: any;
  resolveProject?: (projectId: string) => any;
  workGraphMode?: string | ((projectId?: string | null) => string);
  log?: { warn?(message: string): void };
}): Promise<boolean> {
  const { store, delegation, log = {} } = opts;
  if (!delegation.attach) return false;
  let att: any = null;
  try {
    att = JSON.parse(delegation.attach);
  } catch {
    return false;
  }
  if (!att || att.kind !== "spec_review" || !att.baseSha || !att.headSha || !att.repo) {
    return false;
  }

  // §31.9: Check review verdict (must be OK with 0 blockers)
  let reviewVerdict = opts.reviewVerdict;
  if (!reviewVerdict) {
    const verdictEvents = store.listEvents("review.verdict");
    for (const ev of verdictEvents) {
      try {
        const doc = JSON.parse(ev.payload);
        if (doc.delegationId === delegation.id) {
          reviewVerdict = { verdict: doc.verdict, blockers: doc.blockers };
          break;
        }
      } catch {}
    }
  }
  // §31.9 п. 1: only an approval — `OK` with exactly `blockers = 0`
  // (unknown is not zero, §31.4).
  if (
    !reviewVerdict ||
    reviewVerdict.verdict !== "OK" ||
    reviewVerdict.blockers !== 0
  ) {
    return false;
  }

  const normKey = normalizeTaskKey(delegation.task_key);
  const taskRow = store.getTask(normKey);

  // §31.9 п. 2: the gate is enforced for the task's project — the same
  // resolution as the gate itself (policy/project `specBeforeCode`, else
  // the project's effective work-graph mode).
  const taskPid =
    (taskRow as any)?.project_id ?? delegation.project_id ?? null;
  const graphMode =
    typeof opts.workGraphMode === "function"
      ? opts.workGraphMode(taskPid)
      : opts.workGraphMode;
  const project =
    taskPid && opts.resolveProject
      ? (opts.resolveProject(taskPid) ?? null)
      : (opts.project ?? null);
  const enforced = isSpecBeforeCodeEnforced({
    workGraphMode: graphMode as WorkGraphMode | undefined,
    policy: opts.policy ?? null,
    project,
  });
  if (!enforced) {
    return false;
  }

  // §31.9 п. 2, п. 5: the effective approval mode (§32.5.7) must be `auto`;
  // the global setting comes from the real `getApprovalMode` — no default.
  const effectiveMode = resolveEffectiveApprovalMode({
    taskConfirmationMode: (taskRow as any)?.confirmation_mode,
    approvalMode: opts.approvalMode ?? null,
    route: (taskRow as any)?.route,
  });
  if (effectiveMode !== "auto") {
    return false;
  }

  // Step 2: asynchronous git checks outside transaction (§31.9 item 1.2, item 2, item 4)
  if (!opts.cmd) {
    log.warn?.(`orchestrator: materialize spec contract ${normKey}: git runner unavailable`);
    return false;
  }

  const rangeCheck = await verifySpecReviewRange(
    opts.cmd,
    att.repo,
    att.baseSha,
    att.headSha,
  ).catch(() => ({ ok: false, specPaths: [] as string[] }));

  if (!rangeCheck.ok) {
    log.warn?.(
      `orchestrator: materialize spec contract ${normKey}: spec review range ${att.baseSha}..${att.headSha} failed validation`,
    );
    return false;
  }

  // Check if replacing an older contract: git merge-base --is-ancestor.
  // The row can change while git runs; the transaction accepts only the exact
  // row fingerprint that passed this asynchronous check.
  let existingRow = store.getSpecContract(normKey);
  let existing = resolveTaskSpecContract(normKey, store);

  const projId = delegation.project_id ?? att.projectId ?? (taskRow as any)?.project_id ?? "proj";

  while (true) {
    const effectiveExistingRow = baselineContractRow(store, normKey, existingRow);
    const existingSha = effectiveExistingRow?.spec_sha ?? existing?.specSha;
    if (existingSha && existingSha !== att.headSha) {
      const anc = await opts.cmd.run(
        "git",
        ["merge-base", "--is-ancestor", existingSha, att.headSha],
        { cwd: att.repo },
      ).catch(() => ({ exitCode: 1 }));
      if (anc.exitCode !== 0) {
        log.warn?.(
          `orchestrator: materialize spec contract ${normKey}: git merge-base --is-ancestor could not verify ${existingSha} as an ancestor of ${att.headSha}`,
        );
        return false;
      }
    }

    const reviewed = await reviewedContractPaths(
      rangeCheck.specPaths, opts.cmd, att.repo, att.headSha, effectiveExistingRow,
      {
        baseSha: att.baseSha,
        contractBaseSha: typeof att.contractBaseSha === "string" ? att.contractBaseSha : undefined,
        driftPaths: Array.isArray(att.driftPaths) ? att.driftPaths.filter((x: unknown) => typeof x === "string") : undefined,
      },
    );
    if (!reviewed.ok) {
      log.warn?.(
        reviewed.reason === "drift"
          ? `orchestrator: materialize spec contract ${normKey}: accepted documents changed outside the reviewed range ${att.baseSha}..${att.headSha}: ${reviewed.paths.join(", ")}; the previous contract is kept`
          : `orchestrator: materialize spec contract ${normKey}: git could not verify accepted documents ${reviewed.paths.join(", ")} at ${att.headSha}; the previous contract is kept`,
      );
      return false;
    }
    const { specPath, adrPath } = reviewed;
    const checkedFingerprint = specContractRowFingerprint(existingRow);
    let rowChanged = false;

    // Step 3: Atomic recording of spec_contract_at on delegation and persisting the contract
    const recorded = store.recordSpecContractOnVerdict(delegation.id, (now: number) => {
      // Re-check existing contract inside transaction
      const storedRev = store.getSpecContract(normKey);
      if (!sameSpecContractRowFingerprint(
        specContractRowFingerprint(storedRev),
        checkedFingerprint,
      )) {
        rowChanged = true;
        return false;
      }

      const reviewFinishedTime =
        delegation.finished_at ?? delegation.updated_at ?? delegation.created_at ?? now;

      // Check human revocation (§31.9 item 4)
      const isRevoked =
        Boolean(storedRev && (!storedRev.approval_id || !storedRev.approval_id.trim())) &&
        reviewFinishedTime <= (storedRev?.updated_at ?? 0);
      if (isRevoked) {
        return false;
      }

      if (storedRev?.approval_id && storedRev.spec_sha === att.headSha) {
        return false;
      }

      const approvalId = `appr:${projId}:${normKey}:${att.headSha}:${now}`;
      const taskBeforeSave = store.getTask(normKey);
      let taskPayloadForKind: Record<string, unknown> = {};
      try {
        if (taskBeforeSave?.payload) taskPayloadForKind = JSON.parse(taskBeforeSave.payload);
      } catch {}
      const contract: SpecContract = {
        ...(existing ?? {}),
        kind:
          taskPayloadForKind.route_escalated === "feature" && storedRev?.kind === "bugfix"
            ? "behavior_change"
            : storedRev?.kind ?? "behavior_change",
        projectId: projId,
        specPath,
        specSha: att.headSha,
        preparedBaseSha: att.baseSha,
        adrPath,
        isArchitectural: Boolean(adrPath || existing?.isArchitectural),
        approvalId,
      };

      store.saveSpecContract({ ...contract, taskKey: normKey }, now);

      const freshTaskRow = store.getTask(normKey);
      if (freshTaskRow) {
        let plObj: any = {};
        if (freshTaskRow.payload) {
          try {
            plObj = JSON.parse(freshTaskRow.payload);
          } catch {}
        }
        plObj.approval_id = approvalId;
        plObj.spec_sha = att.headSha;
        plObj.spec_path = specPath;
        store.updateTask(freshTaskRow.task_key, {
          spec_sha: att.headSha,
          payload: JSON.stringify(plObj),
        });
      }
      return true;
    });

    if (recorded) return true;
    if (!rowChanged) return false;

    existingRow = store.getSpecContract(normKey);
    existing = resolveTaskSpecContract(normKey, store);
  }
}

/** Timeouts and unexpected exit codes mean "unknown", never a negative answer (§31.4). */
function gitCheckFailed(res: { exitCode: number; timedOut?: boolean }): boolean {
  return Boolean(res.timedOut) || (res.exitCode !== 0 && res.exitCode !== 1);
}

type ContractPathState = "unchanged" | "missing" | "changed" | "error";

/** Compares one accepted contract path between the accepted SHA and the reviewed head. */
async function contractPathState(
  cmd: CmdRunner,
  cwd: string,
  baseSha: string,
  headSha: string,
  path: string,
): Promise<ContractPathState> {
  const literal = `:(literal)${path}`;
  const diff = await cmd.run(
    "git", ["diff", "--name-only", "--no-renames", baseSha, headSha, "--", literal], { cwd },
  ).catch(() => null);
  if (!diff || diff.timedOut || diff.exitCode !== 0) return "error";
  if (diff.stdout.trim()) return "changed";
  const exists = await cmd.run(
    "git", ["rev-parse", "--verify", "--quiet", `${headSha}:${path}`], { cwd },
  ).catch(() => null);
  if (!exists || gitCheckFailed(exists)) return "error";
  // Absent at both SHAs: the path never carried accepted content.
  return exists.exitCode === 0 ? "unchanged" : "missing";
}

export type ReviewedContractPaths =
  | { ok: true; specPath: string; adrPath?: string }
  | { ok: false; reason: "drift" | "git-error"; paths: string[] };

/**
 * `previous`, when supplied, has a spec SHA at or before the reviewed head.
 * Accepted paths outside the reviewed range are carried forward only when Git
 * proves them unchanged; drift or an unknown answer keeps the previous contract
 * (orchestrator-release.md §4.2, orchestrator-graph.md §31.9 п. 2).
 */
export async function reviewedContractPaths(
  paths: string[],
  cmd: CmdRunner,
  cwd: string,
  headSha: string,
  previous?: TaskSpecContractRow | null,
  review?: { baseSha?: string; contractBaseSha?: string; driftPaths?: string[] },
): Promise<ReviewedContractPaths> {
  const specs: string[] = [];
  const adrs = new Set<string>();
  const reviewed = new Set(paths);
  if (
    previous?.spec_sha &&
    review?.contractBaseSha === previous.spec_sha &&
    Array.isArray(review.driftPaths)
  ) {
    for (const path of review.driftPaths) reviewed.add(path);
  }
  const missingAtHead: string[] = [];
  const unreadableAtHead: string[] = [];
  for (const path of reviewed) {
    const exists = await cmd.run(
      "git", ["rev-parse", "--verify", "--quiet", `${headSha}:${path}`], { cwd },
    ).catch(() => null);
    if (!exists || gitCheckFailed(exists)) {
      unreadableAtHead.push(path);
      continue;
    }
    if (exists.exitCode !== 0) {
      missingAtHead.push(path);
      continue;
    }
    if (/(^|\/)adr\//i.test(path)) adrs.add(path);
    else specs.push(path);
  }
  if (unreadableAtHead.length) return { ok: false, reason: "git-error", paths: unreadableAtHead };
  if (previous?.spec_sha && review?.baseSha) {
    const driftNow = await computeSpecDriftPaths(cmd, cwd, previous.spec_sha, review.baseSha);
    if (!driftNow.ok) {
      if (driftNow.reason === "git-error") return { ok: false, reason: "git-error", paths: [review.baseSha] };
    } else {
      const uncovered = driftNow.paths.filter((path) => !reviewed.has(path));
      if (uncovered.length) return { ok: false, reason: "drift", paths: uncovered };
    }
  }
  if (previous?.spec_sha) {
    // Every previously accepted document outside the reviewed range is carried
    // forward only after Git proves it unchanged, whatever else the range covers.
    const carried = [
      ...splitDocPaths(previous.spec_path),
      ...splitDocPaths(previous.adr_path),
    ].filter((path) => !reviewed.has(path));
    const drift: string[] = [];
    const failed: string[] = [];
    for (const path of new Set(carried)) {
      const state = await contractPathState(cmd, cwd, previous.spec_sha, headSha, path);
      if (state === "error") failed.push(path);
      else if (state === "changed") drift.push(path);
      else if (state === "unchanged") {
        if (/(^|\/)adr\//i.test(path) || splitDocPaths(previous.adr_path).includes(path)) adrs.add(path);
        else specs.push(path);
      }
    }
    if (failed.length) return { ok: false, reason: "git-error", paths: failed };
    if (drift.length) return { ok: false, reason: "drift", paths: drift };
  }
  return {
    ok: true,
    specPath: specs.join(","),
    // An empty string clears an obsolete ADR list in the store's COALESCE upsert.
    adrPath: adrs.size || previous?.adr_path ? [...adrs].join(",") : undefined,
  };
}

function limitedReleaseDriftPaths(paths: string[]): string {
  const shown = paths.slice(0, 3).join(", ");
  return `${shown}${paths.length > 3 ? ", …" : ""}`;
}

async function findReleaseDocTailBase(args: {
  cmd: CmdRunner;
  repoRoot: string;
  contractSha: string;
  publishedSha: string;
  trackedSpecAndAdrFiles: string[];
}): Promise<string | null> {
  const revList = await args.cmd.run(
    "git",
    ["rev-list", "--first-parent", "--reverse", `${args.contractSha}..${args.publishedSha}`],
    { cwd: args.repoRoot },
  ).catch(() => ({ exitCode: 1, stdout: "", stderr: "" }));
  if (revList.exitCode !== 0) return null;

  const chain = [
    args.contractSha,
    ...revList.stdout.split("\n").map((s) => s.trim()).filter(Boolean),
  ];
  for (const candidate of chain) {
    const range = await inspectSpecReviewRange(
      args.cmd,
      args.repoRoot,
      candidate,
      args.publishedSha,
    );
    if (range.ok) return candidate;
  }
  return null;
}

async function releaseDriftCodePaths(args: {
  cmd: CmdRunner;
  repoRoot: string;
  contractSha: string;
  publishedSha: string;
}): Promise<string[]> {
  const range = await inspectSpecReviewRange(
    args.cmd,
    args.repoRoot,
    args.contractSha,
    args.publishedSha,
  ).catch(() => null);
  return range?.codePaths ?? [];
}

async function releaseSpecDriftHint(
  input: VerifyReleaseDocumentsInput,
  contract: SpecContract,
): Promise<string | undefined> {
  const taskRow = input.task ?? input.store.getTask(input.taskKey);
  const effectiveMode = resolveEffectiveApprovalMode({
    taskConfirmationMode:
      (taskRow as any)?.confirmation_mode ??
      (taskRow as any)?.confirmationMode ??
      (input.task as any)?.confirmation_mode ??
      (input.task as any)?.confirmationMode,
    approvalMode: input.approvalMode ?? null,
    route: (taskRow as any)?.route ?? (input.task as any)?.route,
  });
  if (effectiveMode === "manual") {
    return `bb orchestrator approve ${input.taskKey}`;
  }

  const cmd = input.cmd;
  if (!cmd) return undefined;
  const codePaths = await releaseDriftCodePaths({
    cmd,
    repoRoot: input.repoRoot,
    contractSha: contract.specSha!,
    publishedSha: input.publishedSha,
  });
  const codeSuffix = codePaths.length > 0
    ? `; смешанные файлы кода: ${limitedReleaseDriftPaths(codePaths)}`
    : "";

  if (input.workGraphMode === "strict") {
    const route = ((taskRow as any)?.route ?? (input.task as any)?.route ?? "feature") as string;
    if (route === "docs") {
      return `конвейер вернёт задачу в spec/running по §28.1 для повторного согласования спецификации; продолжи штатный цикл spec → spec_review графа${codeSuffix}`;
    }
    if (route === "fix") {
      return `после возврата конвейером в code/running по §28.1 выполни: bb orchestrator reject ${input.taskKey} --target spec --reason spec-drift-after-acceptance${codeSuffix}`;
    }
    if (route === "simple") {
      return `конвейер вернёт задачу в code/running по §28.1; откати несогласованные правки спецификации/ADR из ветки задачи${codeSuffix}`;
    }
    return `после возврата конвейером в code/running по §28.1 выполни: bb orchestrator reject ${input.taskKey} --target spec --reason spec-drift-after-acceptance${codeSuffix}`;
  }

  const trackedSpecAndAdrFiles = Array.from(new Set([
    ...splitDocPaths(contract.specPath),
    ...splitDocPaths(contract.adrPath),
  ]));
  const docBaseSha = await findReleaseDocTailBase({
    cmd,
    repoRoot: input.repoRoot,
    contractSha: contract.specSha!,
    publishedSha: input.publishedSha,
    trackedSpecAndAdrFiles,
  });
  if (docBaseSha) {
    return `bb orchestrator delegate ${input.taskKey} --level review --kind spec_review --base-sha ${docBaseSha} --from ${input.publishedSha}`;
  }

  const mixed = codePaths.length > 0
    ? `; смешанные файлы кода: ${limitedReleaseDriftPaths(codePaths)}`
    : "";
  return `не найден чистый документационный хвост после принятой редакции${mixed}; выпусти отдельный коммит спецификации поверх кода: bb orchestrator delegate ${input.taskKey} --level spec --from ${input.publishedSha}`;
}

async function releaseSpecDriftError(
  input: VerifyReleaseDocumentsInput,
  contract: SpecContract,
  messagePrefix: string,
): Promise<OrchestratorError> {
  return new OrchestratorError(
    "spec-gate-violation",
    `${messagePrefix} (принятая редакция ${contract.specSha}, публикуемый коммит ${input.publishedSha})`,
    await releaseSpecDriftHint(input, contract),
  );
}

/**
 * orchestrator-release §2: verify spec documents on the exact published commit.
 * If documents were deleted or modified during merge without approval, blocks release.
 */
export async function verifyReleaseDocumentsGate(
  input: VerifyReleaseDocumentsInput,
): Promise<void> {
  const contract =
    input.contract ??
    resolveTaskSpecContract(input.taskKey, input.store, undefined, {
      ...input,
      targetSha: input.publishedSha,
      forRelease: true,
    }, input.acceptanceDir ?? input.project?.acceptanceDir);

  const enforced = isSpecBeforeCodeEnforced({
    workGraphMode: input.workGraphMode,
    project: input.project,
    policy: input.policy,
  });

  if (!enforced) {
    return;
  }

  // If no contract found or approval missing/revoked, check if spec gate was enforced
  if (!contract || !contract.approvalId || !contract.approvalId.trim()) {
    throw new OrchestratorError(
      "spec-gate-violation",
      `spec-gate-violation: для выкладываемой задачи ${input.taskKey} отсутствует принятый договор приёмки или спецификация (approvalId отсутствует или отозван)`,
    );
  }

  const cwd = input.repoRoot;
  const cmd = input.cmd;
  if (!cmd) {
    throw new OrchestratorError(
      "spec-gate-violation",
      `spec-gate-violation: git-команды недоступны для проверки спецификации задачи ${input.taskKey}`,
    );
  }

  if (contract.approvalId.startsWith("appr:")) {
    const parts = contract.approvalId.split(":");
    const isTransition = parts[1] === "transition";
    const apprProj = isTransition ? parts[2] : parts[1];
    const apprKey = isTransition ? parts[3] : parts[2];
    const normInputKey = normalizeTaskKey(input.taskKey);
    if (apprKey && apprKey !== normInputKey) {
      throw new OrchestratorError(
        "spec-gate-violation",
        `spec-gate-violation: принятие ${contract.approvalId} не принадлежит выкладываемой задаче ${input.taskKey}`,
      );
    }
    const effectiveProj = (input.task as any)?.project_id ?? contract.projectId;
    if (apprProj && apprProj !== "proj" && apprProj !== "transition" && effectiveProj && apprProj !== effectiveProj) {
      throw new OrchestratorError(
        "spec-gate-violation",
        `spec-gate-violation: принятие ${contract.approvalId} принадлежит другому проекту (${apprProj} !== ${effectiveProj})`,
      );
    }
    if (isTransition) {
      const apprSha = parts[4];
      if (
        apprSha &&
        apprSha !== "base" &&
        apprSha !== "sha" &&
        /^[0-9a-fA-F]{4,40}$/.test(apprSha) &&
        input.publishedSha
      ) {
        const cleanAppr = apprSha.toLowerCase();
        const cleanPub = input.publishedSha.toLowerCase();
        if (cleanAppr !== cleanPub && !cleanPub.startsWith(cleanAppr)) {
          const ancRes = await cmd.run("git", ["merge-base", "--is-ancestor", cleanAppr, cleanPub], { cwd });
          if (ancRes.exitCode !== 0) {
            throw new OrchestratorError(
              "spec-gate-violation",
              `spec-gate-violation: принятие ${contract.approvalId} привязано к коммиту ${apprSha}, который не входит в историю публикуемого коммита ${input.publishedSha}`,
            );
          }
        }
      }
    }
  }

  if (contract.kind === "behavior_change" || contract.kind === "bugfix") {
    const isBugfix = contract.kind === "bugfix";
    const contractSubject = isBugfix ? "исправления" : "изменения нового поведения";
    const specFiles = splitDocPaths(contract.specPath);
    if (isBugfix ? specFiles.length === 0 : !contract.specPath?.trim()) {
      throw new OrchestratorError(
        "spec-gate-violation",
        `spec-gate-violation: для ${contractSubject} в задаче ${input.taskKey} не указан путь к спецификации (specPath)`,
      );
    }
    if (!contract.specSha || contract.specSha === "base" || !contract.specSha.trim()) {
      throw new OrchestratorError(
        "spec-gate-violation",
        `spec-gate-violation: для ${contractSubject} в задаче ${input.taskKey} отсутствует или недействителен коммит спецификации (${contract.specSha || "пусто"})`,
      );
    }

    const catCommit = await cmd.run(
      "git",
      ["cat-file", "-e", `${contract.specSha}^{commit}`],
      { cwd },
    );
    if (catCommit.exitCode !== 0) {
      throw new OrchestratorError(
        "spec-gate-violation",
        `spec-gate-violation: коммит спецификации ${contract.specSha} не найден в репозитории (чужой или недоступный SHA)`,
      );
    }

    const ancRes = await cmd.run(
      "git",
      ["merge-base", "--is-ancestor", contract.specSha, input.publishedSha],
      { cwd },
    );
    if (ancRes.exitCode !== 0) {
      throw new OrchestratorError(
        "spec-gate-violation",
        `spec-gate-violation: коммит спецификации ${contract.specSha} не входит в историю публикуемого коммита ${input.publishedSha}`,
      );
    }

    for (const sp of specFiles) {
      const catRes = await cmd.run(
        "git",
        ["cat-file", "-e", `${input.publishedSha}:${sp}`],
        { cwd },
      );
      if (catRes.exitCode !== 0) {
        throw new OrchestratorError(
          "spec-gate-violation",
          `spec-gate-violation: спецификация ${sp} была удалена при сведении ветки релиза ${input.taskKey}`,
        );
      }
      const diffRes = await cmd.run(
        "git",
        [
          "diff",
          "--quiet",
          contract.specSha,
          input.publishedSha,
          "--",
          sp,
        ],
        { cwd },
      );
      if (diffRes.exitCode !== 0) {
        throw await releaseSpecDriftError(
          input,
          contract,
          `spec-gate-violation: спецификация ${sp} была изменена при сведении ветки релиза ${input.taskKey} без нового согласования`,
        );
      }
    }

    const adrFiles = splitDocPaths(contract.adrPath);
    for (const ap of adrFiles) {
      const catAdr = await cmd.run(
        "git",
        ["cat-file", "-e", `${input.publishedSha}:${ap}`],
        { cwd },
      );
      if (catAdr.exitCode !== 0) {
        throw new OrchestratorError(
          "spec-gate-violation",
          `spec-gate-violation: файл ADR ${ap} был удален при сведении ветки релиза ${input.taskKey}`,
        );
      }
      const diffAdr = await cmd.run(
        "git",
        [
          "diff",
          "--quiet",
          contract.specSha,
          input.publishedSha,
          "--",
          ap,
        ],
        { cwd },
      );
      if (diffAdr.exitCode !== 0) {
        throw await releaseSpecDriftError(
          input,
          contract,
          `spec-gate-violation: файл ADR ${ap} был изменен при сведении ветки релиза ${input.taskKey} без нового согласования`,
        );
      }
    }
    if (isBugfix && contract.specSection) {
      let foundSec = false;
      for (const sp of specFiles) {
        const showRes = await cmd.run(
          "git",
          ["show", `${input.publishedSha}:${sp}`],
          { cwd },
        );
        if (
          showRes.exitCode === 0 &&
          sectionExistsInMarkdown(showRes.stdout, contract.specSection)
        ) {
          foundSec = true;
          break;
        }
      }
      if (!foundSec) {
        throw new OrchestratorError(
          "spec-gate-violation",
          `spec-gate-violation: пункт спецификации "${contract.specSection}" отсутствует в ${contract.specPath} на публикуемом коммите`,
        );
      }
    }
  } else if (contract.kind === "mechanical") {
    if (!contract.mechanicalBasis || !contract.mechanicalBasis.trim()) {
      throw new OrchestratorError(
        "spec-gate-violation",
        `spec-gate-violation: для механической задачи ${input.taskKey} отсутствует основание (mechanicalBasis)`,
      );
    }
    const accepted = input.store.getLatestAcceptedReview?.(input.taskKey, input.publishedSha);
    const payloadObj = (() => {
      const task = input.task ?? input.store.getTask(input.taskKey);
      if (!task?.payload) return null;
      try {
        return JSON.parse(task.payload);
      } catch {
        return null;
      }
    })();
    const hasPayloadReview =
      (payloadObj?.review_verdict === "OK" &&
        (payloadObj?.reviewed_sha === input.publishedSha ||
          payloadObj?.reviewedSha === input.publishedSha ||
          payloadObj?.result_sha === input.publishedSha ||
          contract.approvalId?.startsWith("appr:transition:"))) ||
      (contract.approvalId?.startsWith("appr:transition:") && payloadObj?.code_done === true);
    if (!accepted && !hasPayloadReview) {
      throw new OrchestratorError(
        "spec-gate-violation",
        `spec-gate-violation: для механической задачи ${input.taskKey} отсутствует вердикт ревью, подтверждающий механический характер изменений (${input.publishedSha}) (§31.9, release §2)`,
      );
    }
  } else {
    throw new OrchestratorError(
      "spec-gate-violation",
      `spec-gate-violation: неизвестный тип задачи "${(contract as any)?.kind}" в договоре приёмки ${input.taskKey}`,
    );
  }
}

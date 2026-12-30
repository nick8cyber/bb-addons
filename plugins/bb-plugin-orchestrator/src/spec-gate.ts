/**
 * Spec-before-code gate (§31.9, orchestrator-release §2, ADR-0032).
 *
 * Unified verification before dispatching code executors (CLI, RPC, run-queue,
 * reissues, route fallbacks) and before publishing releases.
 */

import { basename, resolve, isAbsolute, join } from "node:path";
import { realpathSync } from "node:fs";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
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
import { taskQueueProjectId } from "./task-project.js";
import { isSpecLevel, type Policy } from "./policy.js";
import { levelRoleForShadow } from "./level-role-shadow.js";
import {
  normalizeAcceptanceDir,
  type ResolvedProject,
} from "./release-config.js";
import { probeRemoteEmpty } from "./upstream.js";
import { T_RU, type T } from "./i18n/index.js";
import {
  SCAN_DIFF_FLAGS,
  parseRawDiffZ,
  unsafeGitattributes,
  type RawDiffEntry,
} from "../hooks/leak-scan.js";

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
  approvalMode?:
    | "auto"
    | "manual"
    | ((projectId?: string | null) => "auto" | "manual" | null)
    | null;
  projectId?: string | null;
  route?: string | null;
}): "auto" | "manual" | null {
  if (params.taskConfirmationMode === "auto" || params.taskConfirmationMode === "manual") {
    return params.taskConfirmationMode;
  }
  const resolved =
    typeof params.approvalMode === "function"
      ? params.approvalMode(params.projectId)
      : params.approvalMode;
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

/**
 * §44.1 п.7.5 (r34.70, PLUG-563): извлечь тело раздела Markdown по его номеру.
 * Первая строка-заголовок вида `^(#{1,6})\s*(?:§\s*)?<номер>\.?(?=\s|$)` вне блоков кода
 * (строки, начинающиеся с ``` или ~~~, переключают блок), до следующего заголовка
 * того же или более высокого уровня вне блока кода или до конца файла.
 */
export function markdownSectionBody(text: string, specSection?: string): string | null {
  if (!text || !specSection) return null;
  const clean = specSection.replace(/^§\s*/, "").trim();
  if (!clean) return null;
  const escaped = clean.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const headRe = new RegExp(`^(#{1,6})\\s*(?:§\\s*)?${escaped}\\.?(?=\\s|$)`);
  const lines = splitLinesExact(text).lines;
  let fence = false;
  let start = -1;
  let level = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^(```|~~~)/.test(line)) {
      fence = !fence;
      continue;
    }
    if (fence) continue;
    if (start < 0) {
      const h = line.match(headRe);
      if (h) {
        start = i;
        level = h[1].length;
      }
      continue;
    }
    const m = line.match(/^(#{1,6})\s/);
    if (m && m[1].length <= level) {
      return lines.slice(start, i).join("\n");
    }
  }
  return start < 0 ? null : lines.slice(start).join("\n");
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

/** §37.9 (PLUG-478): root repository configuration files allowed alongside specs. */
export function isRepoConfigCompanionPath(p: string): boolean {
  if (typeof p !== "string" || p.length === 0) return false;
  let clean = p.replace(/\\/g, "/");
  while (clean.startsWith("./")) clean = clean.slice(2);
  return (
    clean === ".gitignore" ||
    clean === ".gitattributes" ||
    clean === ".editorconfig"
  );
}

/** §31.9 (PLUG-461): non-normative companion documentation next to a spec/ADR. */
export function isCompanionDocPath(p: string): boolean {
  if (isRepoConfigCompanionPath(p)) return true;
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

/** PLUG-480 §31.9 п.1: accepted-contract baseline S1 for amendment ancestry checks. */
export function resolveSpecAmendBaselineSha(
  store: DelegationStore,
  task: Pick<TaskQueueRow, "task_key" | "payload" | "spec_sha">,
): string | null {
  const payload = payloadObject(task.payload);
  const candidates = [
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

/** §57 (PLUG-607): git gave no answer (timeout, signal, failed spawn, code other than 0/1). */
function gitGaveNoAnswer(res: Awaited<ReturnType<CmdRunner["run"]>> | null): boolean {
  if (!res) return true;
  return (
    Boolean(res.timedOut || res.signal || res.spawnError) ||
    (res.exitCode !== 0 && res.exitCode !== 1)
  );
}

export type SpecContractDrift =
  | {
      ok: true;
      /** Absent when the accepted revision is not an ancestor of the reviewed head. */
      contractBaseSha?: string;
      paths: string[];
    }
  | { ok: false; reason: "git-error" };

/**
 * §57.6 (r34.89, PLUG-607): `contractBaseSha` / `driftPaths` of a spec review
 * outside the post-code amendment cycle — where the accepted revision sits
 * relative to the reviewed range `baseSha..headSha`.
 */
export async function computeSpecContractDrift(
  cmd: CmdRunner,
  repoRoot: string,
  params: {
    contractSha: string;
    baseSha: string;
    headSha: string;
    specPath?: string | null;
    adrPath?: string | null;
    /** §44.1 п.1 target branch name without `refs/remotes/origin/` / `origin/`. */
    targetBranch?: string | null;
  },
): Promise<SpecContractDrift> {
  const { contractSha, baseSha, headSha } = params;
  const gitError: SpecContractDrift = { ok: false, reason: "git-error" };
  if (contractSha.toLowerCase() === baseSha.toLowerCase()) {
    return { ok: true, contractBaseSha: contractSha, paths: [] };
  }
  const run = (args: string[]) =>
    cmd.run("git", args, { cwd: repoRoot }).catch(() => null);
  const changedBetween = async (
    from: string,
    to: string,
    paths: string[],
  ): Promise<Set<string> | null> => {
    const res = await run([
      "diff", "--name-only", "--no-renames", "-z", from, to, "--",
      ...paths.map((path) => `:(literal)${path}`),
    ]);
    if (!res || gitGaveNoAnswer(res) || res.exitCode !== 0) return null;
    return new Set(res.stdout.split("\0").filter(Boolean));
  };

  const inBase = await run(["merge-base", "--is-ancestor", contractSha, baseSha]);
  if (!inBase || gitGaveNoAnswer(inBase)) return gitError;
  let candidates: string[];
  if (inBase.exitCode === 0) {
    const drift = await computeSpecDriftPaths(cmd, repoRoot, contractSha, baseSha);
    if (!drift.ok) return gitError;
    candidates = drift.paths;
  } else {
    const inHead = await run(["merge-base", "--is-ancestor", contractSha, headSha]);
    if (!inHead || gitGaveNoAnswer(inHead)) return gitError;
    if (inHead.exitCode === 1) return { ok: true, paths: [] };

    const contractPaths = [
      ...new Set([...splitDocPaths(params.specPath), ...splitDocPaths(params.adrPath)]),
    ];
    // Without a pathspec `git diff -- ` would list the whole tree.
    if (contractPaths.length === 0) {
      return { ok: true, contractBaseSha: contractSha, paths: [] };
    }
    const sinceAccepted = await changedBetween(contractSha, headSha, contractPaths);
    const inRange = await changedBetween(baseSha, headSha, contractPaths);
    if (!sinceAccepted || !inRange) return gitError;
    candidates = contractPaths.filter((path) => sinceAccepted.has(path) && !inRange.has(path));
  }

  // §57.6 п.1: keep only files changed by the part of the target branch merged into H.
  if (candidates.length === 0) {
    return { ok: true, contractBaseSha: contractSha, paths: [] };
  }
  const targetRef = `refs/remotes/origin/${gateTargetBranch(undefined, params.targetBranch)}`;
  // Check ref absence before resolveGateTargetBase, whose `unavailable` merges
  // missing ref and git failure.
  const refCheck = await run(["rev-parse", "--verify", "--quiet", `${targetRef}^{commit}`]);
  if (!refCheck || refCheck.timedOut || refCheck.signal || refCheck.spawnError) {
    return gitError;
  }
  if (refCheck.exitCode === 1) {
    return { ok: true, contractBaseSha: contractSha, paths: [] };
  }
  if (refCheck.exitCode !== 0) return gitError;

  const target = await resolveGateTargetBase({
    cmd,
    cwd: repoRoot,
    targetRef,
    checkedSha: headSha,
  });
  if (target.kind === "ambiguous") {
    return { ok: true, contractBaseSha: contractSha, paths: [] };
  }
  if (target.kind === "unavailable") return gitError;
  const targetBaseSha = target.sha;

  const mbRes = await run(["merge-base", "--all", contractSha, targetBaseSha]);
  if (!mbRes || gitGaveNoAnswer(mbRes)) return gitError;
  const shaRe = /^[0-9a-f]{40,64}$/;
  const bases = [
    ...new Set(
      mbRes.stdout
        .split(/\r?\n/)
        .map((line) => line.trim().toLowerCase())
        .filter(Boolean),
    ),
  ];
  if (!bases.every((sha) => shaRe.test(sha))) return gitError;
  if (bases.length !== 1 || bases[0] === targetBaseSha.toLowerCase()) {
    return { ok: true, contractBaseSha: contractSha, paths: [] };
  }
  const targetChanged = await changedBetween(bases[0]!, targetBaseSha, candidates);
  if (!targetChanged) return gitError;
  return {
    ok: true,
    contractBaseSha: contractSha,
    paths: candidates.filter((path) => targetChanged.has(path)),
  };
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
  blockingReasons?: Record<string, string>;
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

  const blockingReasons: Record<string, string> = {};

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
      ...(Object.keys(blockingReasons).length > 0 ? { blockingReasons } : {}),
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
      ["log", "--merges", "--format=%H", "--no-renames", `${baseSha}..${headSha}`],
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
        ["diff-tree", "--cc", "--name-only", "-r", "--no-commit-id", "--no-renames", mSha],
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

    // 4) §37.9 & §37.11: root `.gitattributes` stays companion ONLY when EVERY
    // version touched in the range passes `unsafeGitattributes`.
    const rootAttrTouched =
      companionSet.has(".gitattributes") ||
      allRangeFiles.some((f) => f === ".gitattributes") ||
      changedFiles.some((f) => f === ".gitattributes");
    if (rootAttrTouched) {
      const revListRes = await cmd.run(
        "git",
        ["rev-list", "--parents", `${baseSha}..${headSha}`],
        { cwd: repoRoot },
      );
      if (revListRes.timedOut || revListRes.exitCode !== 0) return result(false, "git-error");
      const attrBlobs: RawDiffEntry[] = [];
      for (const line of revListRes.stdout.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const [sha, ...parents] = trimmed.split(/\s+/);
        if (!sha) continue;
        if (parents.length <= 1) {
          const dt = await cmd.run(
            "git",
            ["diff-tree", "-r", "--root", "--raw", "-z", "--no-abbrev", "--no-commit-id", ...SCAN_DIFF_FLAGS, sha],
            { cwd: repoRoot, encoding: "buffer" },
          );
          if (dt.timedOut || dt.exitCode !== 0) return result(false, "git-error");
          let entries: RawDiffEntry[];
          try {
            entries = parseRawDiffZ(dt.stdoutBuffer ?? dt.stdout);
          } catch {
            return result(false, "git-error");
          }
          for (const e of entries) {
            if ((e.status === "A" || e.status === "M" || e.status === "T") && e.path === ".gitattributes") {
              attrBlobs.push(e);
            }
          }
        } else {
          // Merge commit: check only E(M) versions of `.gitattributes`
          const parentHits: Array<RawDiffEntry | undefined> = [];
          for (const p of parents) {
            const dt = await cmd.run(
              "git",
              ["diff-tree", "-r", "--raw", "-z", "--no-abbrev", "--no-commit-id", ...SCAN_DIFF_FLAGS, p, sha],
              { cwd: repoRoot, encoding: "buffer" },
            );
            if (dt.timedOut || dt.exitCode !== 0) return result(false, "git-error");
            let entries: RawDiffEntry[];
            try {
              entries = parseRawDiffZ(dt.stdoutBuffer ?? dt.stdout);
            } catch {
              return result(false, "git-error");
            }
            parentHits.push(
              entries.find((e) => (e.status === "A" || e.status === "M" || e.status === "T") && e.path === ".gitattributes"),
            );
          }
          if (parentHits.every(Boolean)) {
            attrBlobs.push(parentHits[0]!);
          }
        }
      }
      for (const entry of attrBlobs) {
        let unsafe = entry.newMode !== "100644";
        if (!unsafe) {
          const blob = await cmd.run(
            "git",
            ["cat-file", "blob", entry.newOid],
            { cwd: repoRoot, encoding: "buffer" },
          );
          if (blob.timedOut || blob.exitCode !== 0) return result(false, "git-error");
          const bytes = blob.stdoutBuffer ?? Buffer.from(blob.stdout, "utf8");
          if (unsafeGitattributes(bytes).length > 0) unsafe = true;
        }
        if (unsafe) {
          companionSet.delete(".gitattributes");
          blockingSet.add(".gitattributes");
          blockingReasons[".gitattributes"] = "gitattributes-unsafe";
          break;
        }
      }
    }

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

/** §58.5: whose project an acceptance belongs to — the queue row's (the gate
 * compares against it), without one the delegation's. */
function approvalProjectId(
  task: Pick<TaskQueueRow, "project_id" | "payload"> | null | undefined,
  delegation: { project_id?: string | null },
): string {
  return taskQueueProjectId(task) ?? (delegation.project_id?.trim() || "proj");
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

    const projId = approvalProjectId(opts.store.getTask?.(normKey), rev);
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
  mergeBaseBranch?: string | null;
  presetName?: string | null;
  workGraphMode?: WorkGraphMode;
  policy?: Policy | null;
  project?: ResolvedProject | null;
  task?: TaskQueueRow | null;
  payload?: any;
  specBeforeCode?: boolean;
  approvalMode?:
    | "auto"
    | "manual"
    | ((projectId?: string | null) => "auto" | "manual" | null)
    | null;
  projectId?: string | null;
  /** §32.5.9 (r34.24, PLUG-447): shadow-mode observer pass — validate without mutating task_spec_contracts or task_queue. */
  readOnly?: boolean;
  /** §31.9 (PLUG-456): настраиваемый каталог контрактов приёмки */
  acceptanceDir?: string;
  /** §44.1 п.7.7 (r34.70, PLUG-563): журнал плагина для строки `spec-in-target`. */
  log?: { info?(message: string): void };
}

export interface VerifyReleaseDocumentsInput {
  taskKey: string;
  store: DelegationStore;
  cmd?: CmdRunner;
  repoRoot: string;
  publishedSha: string;
  /** orchestrator-release §2 (r11.22, PLUG-494, ADR-0065): проверенный SHA вершины целевой ветки (`origin/<target>`). */
  remoteBaseSha?: string | null;
  contract?: SpecContract | null;
  project?: ResolvedProject | null;
  policy?: Policy | null;
  workGraphMode?: WorkGraphMode;
  task?: any;
  approvalMode?:
    | "auto"
    | "manual"
    | ((projectId?: string | null) => "auto" | "manual" | null)
    | null;
  projectId?: string | null;
  /** §31.9 (PLUG-456): настраиваемый каталог контрактов приёмки */
  acceptanceDir?: string;
  /** §44.1 п.7.7 (r34.70, PLUG-563): журнал плагина для строки `spec-in-target`. */
  log?: { info?(message: string): void };
}

/** orchestrator-release §2, §9 (r11.22, PLUG-494; r11.34, PLUG-563; ADR-0065): машинный код отказа трёхсторонней сверки документа. */
export type ThreeWayDocRejectReason =
  | "no-remote-base"
  | "invalid-remote-base"
  | "remote-base-not-ancestor"
  | "merge-base-failed"
  | "target-not-advanced"
  | "criss-cross-conflict"
  | "target-unchanged"
  | "invalid-file-mode"
  | "add-add-conflict"
  | "modify-delete-conflict"
  | "target-mismatch"
  | "task-changes-dropped"
  | "binary-or-too-large"
  | "too-many-conflicts"
  | "unexplained-clean-region"
  | "unexplained-conflict-hunk"
  | "accepted-block-missing"
  | "accepted-deletion-restored"
  | "spec-section-changed"
  | "accepted-base-unknown"
  | "git-error";

/** orchestrator-release §2, §9 (r11.22, PLUG-494; r11.34, PLUG-563; ADR-0065): структурированный результат сверки одного документа. */
export type ThreeWayDocVerifyResult =
  | {
      ok: true;
      mode:
        | "fast-path"
        | "target-only"
        | "target-deleted-foreign"
        | "clean-merge"
        | "resolved-conflicts"
        | "criss-cross-clean"
        | "accepted-diff-intact"
        | "section-intact";
    }
  | {
      ok: false;
      reason: ThreeWayDocRejectReason;
      detail: string;
      lineRange?: { start: number; end: number };
      sampleLines?: string[];
    };

/** Предел размера одного блоба для пофайловой трёхсторонней сверки (4 МиБ; запас под MAX_BUFFER = 16 МиБ в cmd.ts). */
export const MAX_THREE_WAY_BLOB_BYTES = 4 * 1024 * 1024;
/** Предел числа конфликтных ханков git merge-file --diff3 (32). */
export const MAX_THREE_WAY_CONFLICT_HUNKS = 32;

/** §44.1 п.1: the branch the project publishes to, without the `origin/` prefix. */
export function gateTargetBranch(
  project?: { target?: { branch?: string | null } | null } | null,
  mergeBaseBranch?: string | null,
): string {
  const raw =
    project?.target?.branch ??
    ((project as { mergeBaseBranch?: string | null } | null | undefined)?.mergeBaseBranch) ??
    mergeBaseBranch ??
    "main";
  return (
    raw
      .trim()
      .replace(/^refs\/remotes\/origin\//, "")
      .replace(/^origin\//, "") || "main"
  );
}

export type GateTargetBase =
  /** The target tip is merged into the checked commit. */
  | { kind: "tip"; sha: string }
  /** The target moved ahead: `sha` is its part the checked commit already has. */
  | { kind: "merged-part"; sha: string }
  /** The target moved ahead and its merged part is not a single commit. */
  | { kind: "ambiguous"; mergeBases: number }
  /** No target ref or no answer from git. */
  | { kind: "unavailable" };

/**
 * §57.2 п.1 (r34.89, PLUG-607): what the pre-code gate checks the documents
 * against — the target tip, or the only common ancestor of the checked commit
 * and the target when the target moved ahead. Never fetches.
 */
export async function resolveGateTargetBase(params: {
  cmd: CmdRunner;
  cwd: string;
  targetRef: string;
  checkedSha: string;
}): Promise<GateTargetBase> {
  const { cmd, cwd, targetRef, checkedSha } = params;
  const run = (args: string[]) => cmd.run("git", args, { cwd }).catch(() => null);
  const shaRe = /^[0-9a-f]{40,64}$/;

  const tipRes = await run(["rev-parse", "--verify", "--quiet", `${targetRef}^{commit}`]);
  const tip = tipRes?.stdout.trim().toLowerCase() ?? "";
  if (!tipRes || gitGaveNoAnswer(tipRes) || tipRes.exitCode !== 0 || !shaRe.test(tip)) {
    return { kind: "unavailable" };
  }
  const merged = await run(["merge-base", "--is-ancestor", tip, checkedSha]);
  if (!merged || gitGaveNoAnswer(merged)) return { kind: "unavailable" };
  if (merged.exitCode === 0) return { kind: "tip", sha: tip };

  const basesRes = await run(["merge-base", "--all", checkedSha, tip]);
  if (!basesRes || gitGaveNoAnswer(basesRes)) return { kind: "unavailable" };
  const bases = [
    ...new Set(
      basesRes.stdout
        .split(/\r?\n/)
        .map((line) => line.trim().toLowerCase())
        .filter(Boolean),
    ),
  ];
  if (!bases.every((sha) => shaRe.test(sha))) return { kind: "unavailable" };
  return bases.length === 1
    ? { kind: "merged-part", sha: bases[0]! }
    : { kind: "ambiguous", mergeBases: bases.length };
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
    } catch (err: any) {
      if (err?.code === "remote-empty") throw err;
    }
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
  t?: T;
}): Promise<string> {
  const { cmd, repoRoot, from } = opts;
  const t = opts.t ?? T_RU;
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
      const probeRemote = await probeRemoteEmpty(cmd, cwd);
      if (probeRemote.state === "empty") {
        throw new OrchestratorError(
          "remote-empty",
          t("remoteEmpty.message"),
          t("remoteEmpty.hint"),
        );
      }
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
    const probeRemote = await probeRemoteEmpty(cmd, cwd);
    if (probeRemote.state === "empty") {
      throw new OrchestratorError(
        "remote-empty",
        t("remoteEmpty.message"),
        t("remoteEmpty.hint"),
      );
    }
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
  if (
    text.includes("была изменена") ||
    text.includes("был изменен") ||
    text.includes("был изменён") ||
    text.includes("изменилась после") ||
    text.includes("дрейф") ||
    text.includes("drift") ||
    text.includes("после принятия")
  ) {
    return "spec-drift-after-acceptance";
  }
  if (text.includes("changes") || text.includes("блокер")) {
    return "spec-review-changes";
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
 * §44.5 п.1 (PLUG-555): единый предикат исключений из гейта «спека до кода»
 * (разделяется `verifySpecBeforeCodeGate` и автоперевыпуском сторожа §5.4).
 */
export function isSpecGateExempt(params: {
  noCode?: boolean | null;
  role?: string | null;
  level?: string | null;
  policy?: Policy | null;
}): boolean {
  if (params.noCode === true) return true;
  if (params.role && params.role !== "executor") return true;
  if (
    params.level === "review" ||
    params.level === "research" ||
    params.level === "architect" ||
    params.level === "design" ||
    isSpecLevel(params.policy, params.level)
  ) {
    return true;
  }
  return false;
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
  // 1. Only code executors are subject to the gate (§31.9, §44.5)
  // Non-code tasks, auditors, architects, reviewers, researchers, and spec-level runs bypass
  if (
    isSpecGateExempt({
      noCode: input.noCode,
      role: input.role,
      level: input.level,
      policy: input.policy,
    })
  ) {
    return;
  }

  const taskRow = input.task ?? input.store.getTask(input.taskKey);
  const taskConfMode = (taskRow as any)?.confirmation_mode ?? (input.task as any)?.confirmationMode;
  const effectiveApprovalMode = resolveEffectiveApprovalMode({
    taskConfirmationMode: taskConfMode,
    approvalMode: input.approvalMode,
    projectId: input.projectId ?? (taskRow as any)?.project_id ?? null,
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
    cause?: string | null,
  ): Promise<OrchestratorError> =>
    new OrchestratorError(
      "spec-gate-violation",
      message,
      isAutoMode ? await autoSpecReviewHint(headSha, cause ?? message) : fallbackHint,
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
      if (err?.code === "remote-empty") throw err;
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

  // §44.1 (PLUG-555): ленивая (вычисляется не более одного раза на вызов гейта,
  // только при реальном отличии или отсутствии документа на currentBaseSha) проверка
  // условия включения трёхсторонней сверки с origin/<target> проекта выкладки.
  // Когда все документы присутствуют и побайтово совпадают с contract.specSha
  // (в т.ч. при contract.specSha === currentBaseSha и на теневом проходе §32.5.9),
  // refs/remotes/origin/<target> не запрашивается.
  const gateLog = input.readOnly ? undefined : input.log;
  const gateSpecInTargetLog: SpecInTargetLogContext | undefined = gateLog
    ? { kind: "gate", taskKey: input.taskKey, log: gateLog }
    : undefined;
  const gateAcceptedRangeRecords =
    contract.kind === "behavior_change"
      ? readTaskAcceptedRangeRecords(input.store, input.taskKey)
      : undefined;
  const gateLastAcceptedBaseSha =
    contract.kind === "behavior_change"
      ? resolveLastAcceptedBaseSha(
          gateAcceptedRangeRecords,
          contract.specSha,
          contract.preparedBaseSha,
        )
      : contract.preparedBaseSha;

  type GateThreeWayState = {
    enabled: boolean;
    fullRemoteBaseSha: string | null;
    remoteCache: ThreeWayRemoteCache;
  };
  let gateThreeWayPromise: Promise<GateThreeWayState> | null = null;
  const getGateThreeWay = (
    specSha: string,
    baseSha: string,
  ): Promise<GateThreeWayState> => {
    if (gateThreeWayPromise) return gateThreeWayPromise;
    gateThreeWayPromise = (async () => {
      const remoteCache: ThreeWayRemoteCache = {};
      if (
        !cmd ||
        !cwd ||
        specSha.trim().toLowerCase() === baseSha.trim().toLowerCase()
      ) {
        return { enabled: false, fullRemoteBaseSha: null, remoteCache };
      }
      const targetBranch = gateTargetBranch(input.project, input.mergeBaseBranch);
      // §57.2 (r34.89, PLUG-607): the target moved ahead — its merged part takes
      // the place of the tip; the unmerged rest is checked by the release docs-gate.
      const targetBase = await resolveGateTargetBase({
        cmd,
        cwd,
        targetRef: `refs/remotes/origin/${targetBranch}`,
        checkedSha: baseSha,
      });
      if (targetBase.kind === "ambiguous") {
        gateLog?.info?.(
          `orchestrator: three-way gate ${input.taskKey}: strict (merge-bases: ${targetBase.mergeBases})`,
        );
      }
      if (targetBase.kind === "ambiguous" || targetBase.kind === "unavailable") {
        return { enabled: false, fullRemoteBaseSha: null, remoteCache };
      }
      const ctx = await resolveThreeWayRemoteContext({
        cmd,
        cwd,
        specSha,
        publishedSha: baseSha,
        remoteBaseSha: targetBase.sha,
        cache: remoteCache,
      });
      if (!ctx.ok) {
        return { enabled: false, fullRemoteBaseSha: null, remoteCache };
      }
      // §44.1 пп. 7.3, 7.5, 8.2 (r34.70–r34.71, PLUG-563 / PLUG-576).
      if (ctx.kind === "single") {
        if (contract.kind === "behavior_change") {
          const allContractPaths = Array.from(
            new Set([
              ...splitDocPaths(contract.specPath),
              ...splitDocPaths(contract.adrPath),
            ]),
          );
          const effectiveLastBaseSha = resolveLastAcceptedBaseSha(
            gateAcceptedRangeRecords,
            ctx.fullSpecSha,
            gateLastAcceptedBaseSha,
          );
          if (ctx.baseSha === ctx.fullSpecSha) {
            const ab = await resolveAcceptedBase({
              cmd,
              cwd,
              acceptedBaseSha: effectiveLastBaseSha,
              specSha: ctx.fullSpecSha,
              paths: allContractPaths,
              cache: remoteCache,
            });
            if (!ab.ok) {
              gateLog?.info?.(
                `orchestrator: spec-in-target gate ${input.taskKey}: strict (${ab.code})`,
              );
              return { enabled: false, fullRemoteBaseSha: null, remoteCache };
            }
          }
          const sel = await selectAcceptedRanges({
            cmd,
            cwd,
            baseShaB: ctx.baseSha,
            fullSpecSha: ctx.fullSpecSha,
            allContractPaths,
            records: gateAcceptedRangeRecords,
            fallbackBaseSha: effectiveLastBaseSha,
            cache: remoteCache,
          });
          if (!sel.ok) {
            gateLog?.info?.(
              `orchestrator: spec-in-target gate ${input.taskKey}: strict (git-error)`,
            );
            return { enabled: false, fullRemoteBaseSha: null, remoteCache };
          }
        } else if (
          ctx.baseSha === ctx.fullSpecSha &&
          contract.kind === "bugfix" &&
          contract.specSection?.trim()
        ) {
          remoteCache.sectionFile = await resolveBugfixSectionFiles(
            cmd,
            cwd,
            ctx.fullSpecSha,
            splitDocPaths(contract.specPath),
            contract.specSection,
          );
        }
      }
      if (targetBase.kind === "merged-part") {
        gateLog?.info?.(
          `orchestrator: three-way gate ${input.taskKey}: target ahead, base ${targetBase.sha.slice(0, 7)}`,
        );
      }
      return {
        enabled: true,
        fullRemoteBaseSha: ctx.fullRemoteBaseSha,
        remoteCache,
      };
    })();
    return gateThreeWayPromise;
  };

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

      const allContractPaths = Array.from(new Set([...specFiles, ...adrFiles]));
      const docVerifyCache = new Map<
        string,
        ThreeWayDocVerifyResult & { deleted?: boolean }
      >();
      const verifyGateDoc = async (
        docPath: string,
        docKind: "spec" | "adr",
        allPeerPaths: string[],
        threeWay: GateThreeWayState,
      ): Promise<ThreeWayDocVerifyResult & { deleted?: boolean }> => {
        const key = `${docKind}:${docPath}`;
        const cached = docVerifyCache.get(key);
        if (cached) return cached;
        const res = await verifyReleaseDocumentAtPublishedSha({
          cmd,
          cwd,
          docPath,
          docKind,
          contractKind: "behavior_change",
          specSha: contract.specSha!,
          publishedSha: currentBaseSha!,
          remoteBaseSha: threeWay.fullRemoteBaseSha,
          allPeerPaths,
          allContractPaths,
          acceptedBaseSha: gateLastAcceptedBaseSha,
          acceptedRangeRecords: gateAcceptedRangeRecords,
          remoteCache: threeWay.remoteCache,
          specInTargetLog: gateSpecInTargetLog,
        });
        docVerifyCache.set(key, res);
        return res;
      };

      for (const sp of specFiles) {
        const catSpec = await cmd.run(
          "git",
          ["cat-file", "-e", `${currentBaseSha}:${sp}`],
          { cwd },
        );
        if (catSpec.exitCode !== 0) {
          const threeWay = await getGateThreeWay(contract.specSha, currentBaseSha);
          let deletedReject: Extract<ThreeWayDocVerifyResult, { ok: false }> | undefined;
          if (threeWay.enabled) {
            const checkRes = await verifyGateDoc(sp, "spec", specFiles, threeWay);
            if (checkRes.ok && checkRes.mode === "target-deleted-foreign") {
              continue;
            }
            if (!checkRes.ok) deletedReject = checkRes;
          }
          const diag = deletedReject
            ? ` (${formatThreeWayRejectDiagnostic(deletedReject)})`
            : "";
          throw new OrchestratorError(
            "spec-gate-violation",
            `spec-gate-violation: файл спецификации ${sp} отсутствует в базовом коммите ${currentBaseSha}${diag}`,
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
          const threeWay = await getGateThreeWay(contract.specSha, currentBaseSha);
          if (!threeWay.enabled) {
            throw await errorWithModeHint(
              `spec-gate-violation: спецификация изменилась после одобрения: целевая базовая ветка изменилась (${prepSha} -> ${currentBaseSha}), изменены документы: ${changed.join(", ")}; требуется новая сверка`,
              "Согласуй изменения спецификации заново перед запуском реализации",
              currentBaseSha,
            );
          }
          const failedPaths: string[] = [];
          let firstReject: Extract<ThreeWayDocVerifyResult, { ok: false }> | undefined;
          for (const changedPath of changed) {
            const isAdr = !specFiles.includes(changedPath) && adrFiles.includes(changedPath);
            const checkRes = await verifyGateDoc(
              changedPath,
              isAdr ? "adr" : "spec",
              isAdr ? adrFiles : specFiles,
              threeWay,
            );
            if (!checkRes.ok) {
              failedPaths.push(changedPath);
              firstReject ??= checkRes;
            }
          }
          if (failedPaths.length > 0 && firstReject) {
            const baseMessage = `spec-gate-violation: спецификация изменилась после одобрения: целевая базовая ветка изменилась (${prepSha} -> ${currentBaseSha}, принятая версия ${contract.specSha}), изменены документы: ${failedPaths.join(", ")}; требуется новая сверка`;
            throw await errorWithModeHint(
              `${baseMessage}; ${formatThreeWayRejectDiagnostic(firstReject)}`,
              "Согласуй изменения спецификации заново перед запуском реализации",
              currentBaseSha,
              baseMessage,
            );
          }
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
            const threeWay = await getGateThreeWay(contract.specSha, currentBaseSha);
            if (threeWay.enabled) {
              const checkRes = await verifyGateDoc(sp, "spec", specFiles, threeWay);
              if (checkRes.ok) {
                continue;
              }
              const baseMessage = `spec-gate-violation: спецификация ${sp} в базовом коммите ${currentBaseSha} была изменена по сравнению с принятой версией (${contract.specSha})`;
              throw await errorWithModeHint(
                `${baseMessage}; ${formatThreeWayRejectDiagnostic(checkRes)}`,
                "Согласуй изменения спецификации заново перед запуском реализации",
                currentBaseSha,
                baseMessage,
              );
            }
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
            const threeWay = await getGateThreeWay(contract.specSha, currentBaseSha);
            let deletedReject: Extract<ThreeWayDocVerifyResult, { ok: false }> | undefined;
            if (threeWay.enabled) {
              const checkRes = await verifyGateDoc(ap, "adr", adrFiles, threeWay);
              if (checkRes.ok && checkRes.mode === "target-deleted-foreign") {
                continue;
              }
              if (!checkRes.ok) deletedReject = checkRes;
            }
            const diag = deletedReject
              ? ` (${formatThreeWayRejectDiagnostic(deletedReject)})`
              : "";
            throw new OrchestratorError(
              "spec-gate-violation",
              `spec-gate-violation: файл ADR ${ap} отсутствует в базовом коммите ${currentBaseSha}${diag}`,
            );
          }
          if (contract.specSha) {
            const adrDiff = await cmd.run(
              "git",
              ["diff", "--quiet", contract.specSha, currentBaseSha, "--", ap],
              { cwd },
            );
            if (adrDiff.exitCode !== 0) {
              const threeWay = await getGateThreeWay(contract.specSha, currentBaseSha);
              if (threeWay.enabled) {
                const checkRes = await verifyGateDoc(ap, "adr", adrFiles, threeWay);
                if (checkRes.ok) {
                  continue;
                }
                const baseMessage = `spec-gate-violation: файл ADR ${ap} в базовом коммите ${currentBaseSha} был изменен по сравнению с принятой версией (${contract.specSha})`;
                throw await errorWithModeHint(
                  `${baseMessage}; ${formatThreeWayRejectDiagnostic(checkRes)}`,
                  "Согласуй изменения ADR заново перед запуском реализации",
                  currentBaseSha,
                  baseMessage,
                );
              }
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

      let strictDriftedSpec: string | null = null;
      if (contract.specSha) {
        for (const sp of specFiles) {
          const specDiff = await cmd.run(
            "git",
            ["diff", "--quiet", contract.specSha, currentBaseSha, "--", sp],
            { cwd },
          );
          if (specDiff.exitCode !== 0) {
            const threeWay = await getGateThreeWay(contract.specSha, currentBaseSha);
            if (threeWay.enabled) {
              const checkRes = await verifyReleaseDocumentAtPublishedSha({
                cmd,
                cwd,
                docPath: sp,
                docKind: "spec",
                contractKind: "bugfix",
                specSha: contract.specSha,
                publishedSha: currentBaseSha,
                remoteBaseSha: threeWay.fullRemoteBaseSha,
                allPeerPaths: specFiles,
                specSection: contract.specSection,
                remoteCache: threeWay.remoteCache,
                specInTargetLog: gateSpecInTargetLog,
              });
              if (!checkRes.ok) {
                const baseMessage = `spec-gate-violation: спецификация ${sp} в базовом коммите ${currentBaseSha} была изменена по сравнению с принятой версией (${contract.specSha})`;
                throw await errorWithModeHint(
                  `${baseMessage}; ${formatThreeWayRejectDiagnostic(checkRes)}`,
                  "Согласуй изменения спецификации заново перед запуском реализации",
                  currentBaseSha,
                  baseMessage,
                );
              }
            } else {
              strictDriftedSpec ??= sp;
            }
          }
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

      if (strictDriftedSpec) {
        throw await errorWithModeHint(
          `spec-gate-violation: спецификация ${strictDriftedSpec} в базовом коммите ${currentBaseSha} была изменена по сравнению с принятой версией (${contract.specSha})`,
          "Согласуй изменения спецификации заново перед запуском реализации",
          currentBaseSha,
        );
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
  approvalMode?:
    | "auto"
    | "manual"
    | ((projectId?: string | null) => "auto" | "manual" | null)
    | null;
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
    projectId: taskPid,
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

      const taskBeforeSave = store.getTask(normKey);
      // Read inside the transaction: the task may have moved to another
      // project while git ran (§58.3).
      const projId = approvalProjectId(taskBeforeSave, store.get(delegation.id) ?? delegation);
      const approvalId = `appr:${projId}:${normKey}:${att.headSha}:${now}`;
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
      if (contract.kind === "behavior_change") {
        const windowOutcome =
          typeof att.acceptedWindow?.outcome === "string"
            ? att.acceptedWindow.outcome
            : null;
        store.addSpecAcceptedRange(
          {
            taskKey: normKey,
            baseSha: att.baseSha,
            specSha: att.headSha,
            windowOutcome,
          },
          now,
        );
      }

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
        if (adrPath && adrPath.trim()) {
          plObj.adr_path = adrPath;
        } else {
          delete plObj.adr_path;
        }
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
    projectId: input.projectId ?? (taskRow as any)?.project_id ?? null,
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

function sanitizeDiagnosticLine(line: string): string {
  const cleaned = line.replace(/[\x00-\x1f\x7f-\x9f]/g, " ").trim();
  return cleaned.length > 160 ? `${cleaned.slice(0, 159)}…` : cleaned;
}

function formatThreeWayRejectDiagnostic(
  res: Extract<ThreeWayDocVerifyResult, { ok: false }>,
): string {
  const parts: string[] = [`причина: ${res.reason}`];
  if (res.detail) parts.push(res.detail);
  if (res.lineRange) {
    parts.push(`строки ${res.lineRange.start}–${res.lineRange.end}`);
  }
  if (res.sampleLines && res.sampleLines.length > 0) {
    const samples = res.sampleLines
      .slice(0, 3)
      .map((l) => JSON.stringify(sanitizeDiagnosticLine(l)));
    parts.push(`строки-примеры: ${samples.join(" | ")}`);
  }
  return parts.join("; ");
}

async function releaseSpecDriftError(
  input: VerifyReleaseDocumentsInput,
  contract: SpecContract,
  messagePrefix: string,
  threeWayReject?: Extract<ThreeWayDocVerifyResult, { ok: false }>,
): Promise<OrchestratorError> {
  const diag = threeWayReject
    ? `; ${formatThreeWayRejectDiagnostic(threeWayReject)}`
    : "";
  return new OrchestratorError(
    "spec-gate-violation",
    `${messagePrefix} (принятая редакция ${contract.specSha}, публикуемый коммит ${input.publishedSha}${diag})`,
    await releaseSpecDriftHint(input, contract),
  );
}

// ── orchestrator-release §2 (r11.22, PLUG-494, ADR-0065): three-way docs-gate ──

interface GitTreeEntry {
  mode: string;
  type: string;
  oid: string;
  path: string;
}

function isRegularFileEntry(entry: GitTreeEntry): boolean {
  return entry.type === "blob" && (entry.mode === "100644" || entry.mode === "100755");
}

async function safeGitRun(
  cmd: CmdRunner,
  args: string[],
  cwd: string,
): Promise<{ exitCode: number; stdout: string; stderr: string; timedOut?: boolean } | null> {
  try {
    return await cmd.run("git", args, { cwd });
  } catch {
    return null;
  }
}

async function readGitTreeEntry(
  cmd: CmdRunner,
  cwd: string,
  rev: string,
  docPath: string,
): Promise<
  | { ok: true; entry: GitTreeEntry | null }
  | Extract<ThreeWayDocVerifyResult, { ok: false }>
> {
  const res = await safeGitRun(
    cmd,
    ["ls-tree", "-z", rev, "--", `:(literal)${docPath}`],
    cwd,
  );
  if (!res || res.timedOut || res.exitCode !== 0) {
    return {
      ok: false,
      reason: "git-error",
      detail: `git ls-tree завершился ошибкой для ${rev}:${docPath}`,
    };
  }
  const records = res.stdout.split("\0").filter((s) => s.length > 0);
  if (records.length === 0) {
    return { ok: true, entry: null };
  }
  if (records.length > 1) {
    return {
      ok: false,
      reason: "invalid-file-mode",
      detail: `ожидалась единственная запись дерева для ${rev}:${docPath}, получено ${records.length}`,
    };
  }
  const m = records[0].match(/^([0-7]{6}) (\S+) ([0-9a-f]{40,64})\t([\s\S]+)$/i);
  if (!m) {
    return {
      ok: false,
      reason: "git-error",
      detail: `не удалось разобрать вывод git ls-tree для ${rev}:${docPath}`,
    };
  }
  return {
    ok: true,
    entry: {
      mode: m[1],
      type: m[2],
      oid: m[3].toLowerCase(),
      path: m[4],
    },
  };
}

export interface SplitLinesExact {
  lines: string[];
  endsWithNewline: boolean;
}

export function splitLinesExact(text: string): SplitLinesExact {
  if (text.length === 0) return { lines: [], endsWithNewline: false };
  const endsWithNewline = text.endsWith("\n");
  const body = endsWithNewline ? text.slice(0, -1) : text;
  return { lines: body.split("\n"), endsWithNewline };
}

export function stripTrailingCR(line: string): string {
  return line.endsWith("\r") ? line.slice(0, -1) : line;
}

export function computeSafeMarkerSize(...texts: string[]): number {
  let maxRun = 0;
  for (const text of texts) {
    const lines = text.split(/\r?\n/);
    for (const line of lines) {
      const m = line.match(/^([<|=>]+)/);
      if (m && m[1].length > maxRun) {
        maxRun = m[1].length;
      }
    }
  }
  return Math.max(16, maxRun + 4);
}

export interface Diff3ConflictHunk {
  specLines: string[];
  baseLines: string[];
  targetLines: string[];
}

export type ParseDiff3Result =
  | {
      ok: true;
      cleanSegments: string[][];
      hunks: Diff3ConflictHunk[];
      endsWithNewline: boolean;
    }
  | {
      ok: false;
      detail: string;
    };

/**
 * Детерминированный парсер вывода `git merge-file --diff3 --marker-size=<N> -p`
 * с уникальными метками `__ORCH_SPEC__`, `__ORCH_BASE__`, `__ORCH_TARGET__`.
 */
export function parseDiff3MergeOutput(
  mergeStdout: string,
  markerSize: number,
): ParseDiff3Result {
  if (!Number.isInteger(markerSize) || markerSize < 7) {
    return { ok: false, detail: `некорректный markerSize: ${markerSize}` };
  }
  const specMarker = `${"<".repeat(markerSize)} __ORCH_SPEC__`;
  const baseMarker = `${"|".repeat(markerSize)} __ORCH_BASE__`;
  const eqMarker = "=".repeat(markerSize);
  const targetMarker = `${">".repeat(markerSize)} __ORCH_TARGET__`;

  const { lines, endsWithNewline } = splitLinesExact(mergeStdout);
  const cleanSegments: string[][] = [];
  const hunks: Diff3ConflictHunk[] = [];

  let state: "clean" | "spec" | "base" | "target" = "clean";
  let curClean: string[] = [];
  let curHunk: Diff3ConflictHunk | null = null;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const m = stripTrailingCR(raw);
    if (state === "clean") {
      if (m === specMarker) {
        cleanSegments.push(curClean);
        curClean = [];
        curHunk = { specLines: [], baseLines: [], targetLines: [] };
        state = "spec";
      } else if (m === baseMarker || m === eqMarker || m === targetMarker) {
        return {
          ok: false,
          detail: `неожиданный маркер diff3 вне конфликтного ханка (строка ${i + 1})`,
        };
      } else {
        curClean.push(raw);
      }
    } else if (state === "spec") {
      if (m === baseMarker) {
        state = "base";
      } else if (m === specMarker || m === eqMarker || m === targetMarker) {
        return {
          ok: false,
          detail: `нарушен порядок маркеров diff3 в секции spec (строка ${i + 1})`,
        };
      } else {
        curHunk!.specLines.push(raw);
      }
    } else if (state === "base") {
      if (m === eqMarker) {
        state = "target";
      } else if (m === specMarker || m === baseMarker || m === targetMarker) {
        return {
          ok: false,
          detail: `нарушен порядок маркеров diff3 в секции base (строка ${i + 1})`,
        };
      } else {
        curHunk!.baseLines.push(raw);
      }
    } else {
      if (m === targetMarker) {
        hunks.push(curHunk!);
        curHunk = null;
        state = "clean";
      } else if (m === specMarker || m === baseMarker || m === eqMarker) {
        return {
          ok: false,
          detail: `нарушен порядок маркеров diff3 в секции target (строка ${i + 1})`,
        };
      } else {
        curHunk!.targetLines.push(raw);
      }
    }
  }

  if (state !== "clean") {
    return {
      ok: false,
      detail: `незавершённый конфликтный ханк diff3 (состояние ${state})`,
    };
  }
  cleanSegments.push(curClean);
  return { ok: true, cleanSegments, hunks, endsWithNewline };
}

export type AdditiveHeaderLineZone = "frontmatter-revision" | "preamble-status";

const REVISION_TOKEN_RE_SRC =
  "(?<![\\p{L}\\p{N}_])(revision(?::\\s*|\\s+)|ревизия\\s+|r)(\\d+(?:\\.\\d+)*)(?![0-9.])";
const REVISION_TOKEN_FIRST_RE = new RegExp(REVISION_TOKEN_RE_SRC, "iu");
const REVISION_TOKEN_GLOBAL_RE = new RegExp(REVISION_TOKEN_RE_SRC, "giu");
const VALID_REV_NUM_RE = /^\d+(?:\.\d+)*$/;
export const PREAMBLE_STATUS_PREFIX_RE = /^(?:текущее состояние|current state|> ревизия|> revision)/iu;
const PREAMBLE_LABEL_COLON_RE =
  /^(\s*(?:текущее состояние|current state|> ревизия|> revision)\s*:\s*)/iu;
export const HEADER_TAIL_SEP_RE = /^(\)?\s*[:—–-]\s+)/;
const MAX_TOKEN_LCS_CELLS = 4_000_000;
/** §44.4 п.1 (PLUG-555): маркер цепочки ревизий (строчными, пробел + U+2014 + пробел, на границе токена). */
const REVISION_CHAIN_MARKER_SPLIT_SRC =
  "(?<=^|\\(|; )(?:предыдущая|previous) — ";
const HEADER_LINE_SPLIT_RE = new RegExp(
  `(\\(|\\)|; |, | \\+ |\\.(?=\\s|$)|${REVISION_CHAIN_MARKER_SPLIT_SRC})`,
);
/** §44.4 п.2 (PLUG-555): закрытый перечень пометок сведения для зон (а)/(б). */
const STATIC_MERGE_NOTE_TOKENS = [
  "проверено после сведения",
  "verified after merge",
] as const;
const PARAMETERIZED_MERGE_NOTE_PREFIXES = [
  "сведено с r",
  "сведено с опубликованным r",
  "merged with r",
  "merged with published r",
] as const;
const EMPTY_MERGE_NOTE_BITS: ReadonlyMap<string, number> = new Map();

function buildAllowedMergeNoteBits(
  allowedRevs?: ReadonlySet<string> | null,
): ReadonlyMap<string, number> {
  if (allowedRevs === null) return EMPTY_MERGE_NOTE_BITS;
  const map = new Map<string, number>();
  let bitIdx = 0;
  for (const tok of STATIC_MERGE_NOTE_TOKENS) {
    map.set(tok, 1 << bitIdx++);
  }
  if (allowedRevs) {
    for (const rev of allowedRevs) {
      if (!VALID_REV_NUM_RE.test(rev)) continue;
      for (const prefix of PARAMETERIZED_MERGE_NOTE_PREFIXES) {
        const tok = `${prefix}${rev}`;
        if (!map.has(tok) && bitIdx < 30) {
          map.set(tok, 1 << bitIdx++);
        }
      }
    }
  }
  return map;
}

/**
 * Обратимая структурная токенизация строки заголовка/преамбулы по разделителям
 * `(`, `)`, `; `, `, `, ` + `, завершающей точке предложения `.(?=\s|$)`
 * (с отделением одиночного пробела после `.`) и маркеру цепочки ревизий
 * `предыдущая — ` / `previous — ` (§44.4 п.1).
 */
export function tokenizeHeaderLine(text: string): string[] {
  if (text.length === 0) return [];
  const rawParts = text.split(HEADER_LINE_SPLIT_RE);
  const tokens: string[] = [];
  for (let i = 0; i < rawParts.length; i++) {
    const part = rawParts[i];
    if (part.length === 0) continue;
    if (
      tokens.length > 0 &&
      tokens[tokens.length - 1] === "." &&
      part.startsWith(" ")
    ) {
      tokens.push(" ");
      if (part.length > 1) tokens.push(part.slice(1));
    } else {
      tokens.push(part);
    }
  }
  return tokens;
}

export interface TokenEdit {
  start: number;
  end: number;
  replacement: string[];
}

export interface NormalizedTokenEdit extends TokenEdit {
  isPureInsert: boolean;
  pMin: number;
  pMax: number;
  insAtMin: string[];
}

export function diffTokensMinimal(base: string[], side: string[]): TokenEdit[] | null {
  let prefix = 0;
  const minLen = Math.min(base.length, side.length);
  while (prefix < minLen && base[prefix] === side[prefix]) prefix++;

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    base[base.length - 1 - suffix] === side[side.length - 1 - suffix]
  ) {
    suffix++;
  }

  const bMid = base.slice(prefix, base.length - suffix);
  const sMid = side.slice(prefix, side.length - suffix);

  if (bMid.length === 0 && sMid.length === 0) return [];
  if (bMid.length === 0) {
    return [{ start: prefix, end: prefix, replacement: sMid }];
  }
  if (sMid.length === 0) {
    return [{ start: prefix, end: base.length - suffix, replacement: [] }];
  }

  const n = bMid.length;
  const m = sMid.length;
  if (n * m > MAX_TOKEN_LCS_CELLS) {
    return null;
  }

  const cols = m + 1;
  const dp = new Int32Array((n + 1) * cols);
  for (let i = n - 1; i >= 0; i--) {
    const rowOff = i * cols;
    const nextRowOff = (i + 1) * cols;
    for (let j = m - 1; j >= 0; j--) {
      if (bMid[i] === sMid[j]) {
        dp[rowOff + j] = dp[nextRowOff + j + 1] + 1;
      } else {
        const down = dp[nextRowOff + j];
        const right = dp[rowOff + j + 1];
        dp[rowOff + j] = down >= right ? down : right;
      }
    }
  }

  const matches: Array<[number, number]> = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (bMid[i] === sMid[j]) {
      matches.push([prefix + i, prefix + j]);
      i++;
      j++;
    } else if (dp[(i + 1) * cols + j] >= dp[i * cols + j + 1]) {
      i++;
    } else {
      j++;
    }
  }

  const edits: TokenEdit[] = [];
  let prevB = prefix - 1;
  let prevS = prefix - 1;
  const endB = base.length - suffix;
  const endS = side.length - suffix;

  for (const [mb, ms] of matches) {
    const bStart = prevB + 1;
    const sStart = prevS + 1;
    if (bStart < mb || sStart < ms) {
      edits.push({
        start: bStart,
        end: mb,
        replacement: side.slice(sStart, ms),
      });
    }
    prevB = mb;
    prevS = ms;
  }
  if (prevB + 1 < endB || prevS + 1 < endS) {
    edits.push({
      start: prevB + 1,
      end: endB,
      replacement: side.slice(prevS + 1, endS),
    });
  }
  return edits;
}

export function normalizeTokenEdits(
  base: string[],
  edits: TokenEdit[],
): NormalizedTokenEdit[] {
  return edits.map((e, idx) => {
    if (e.start === e.end && e.replacement.length > 0) {
      const corridorLeft = idx > 0 ? edits[idx - 1].end : 0;
      const corridorRight = idx + 1 < edits.length ? edits[idx + 1].start : base.length;

      let pMin = e.start;
      let insAtMin = [...e.replacement];
      while (
        pMin > corridorLeft &&
        insAtMin[insAtMin.length - 1] === base[pMin - 1]
      ) {
        pMin -= 1;
        insAtMin = [insAtMin[insAtMin.length - 1], ...insAtMin.slice(0, -1)];
      }

      let pMax = e.start;
      let insAtMax = [...e.replacement];
      while (pMax < corridorRight && insAtMax[0] === base[pMax]) {
        insAtMax = [...insAtMax.slice(1), insAtMax[0]];
        pMax += 1;
      }

      return {
        ...e,
        isPureInsert: true,
        pMin,
        pMax,
        insAtMin,
      };
    }
    return {
      ...e,
      isPureInsert: false,
      pMin: e.start,
      pMax: e.end,
      insAtMin: [],
    };
  });
}

export function shiftedInsertionTokens(edit: NormalizedTokenEdit, pos: number): string[] {
  const len = edit.insAtMin.length;
  if (len === 0) return [];
  const shift = ((pos - edit.pMin) % len + len) % len;
  if (shift === 0) return edit.insAtMin;
  return [...edit.insAtMin.slice(shift), ...edit.insAtMin.slice(0, shift)];
}

interface SingleTokenInsertInfo {
  pMin: number;
  pMax: number;
  insertLen: number;
}

function singleTokenPureInsert(
  baseTok: string,
  sideTok: string,
): SingleTokenInsertInfo | null {
  // Заметка ревьюера: явная проверка строгого роста длины, чтобы удаление
  // повторяющегося символа ('aa' -> 'a') не проходило как чистая вставка.
  if (sideTok.length <= baseTok.length) return null;
  let lcp = 0;
  while (lcp < baseTok.length && baseTok[lcp] === sideTok[lcp]) lcp++;
  let lcs = 0;
  while (
    lcs < baseTok.length &&
    baseTok[baseTok.length - 1 - lcs] === sideTok[sideTok.length - 1 - lcs]
  ) {
    lcs++;
  }
  const pMin = Math.max(0, baseTok.length - lcs);
  const pMax = Math.min(baseTok.length, lcp);
  if (pMin > pMax) return null;
  return { pMin, pMax, insertLen: sideTok.length - baseTok.length };
}

function mergeSingleTokenPureInserts(
  baseTok: string,
  specTok: string,
  targetTok: string,
): string[] | null {
  const sInfo = singleTokenPureInsert(baseTok, specTok);
  const tInfo = singleTokenPureInsert(baseTok, targetTok);
  if (!sInfo || !tInfo) return null;

  const pLo = Math.max(sInfo.pMin, tInfo.pMin);
  const pHi = Math.min(sInfo.pMax, tInfo.pMax);
  if (pLo <= pHi) {
    const pStar = pLo;
    const insS = specTok.slice(pStar, pStar + sInfo.insertLen);
    const insT = targetTok.slice(pStar, pStar + tInfo.insertLen);
    const prefix = baseTok.slice(0, pStar);
    const suffix = baseTok.slice(pStar);
    const opt1 = `${prefix}${insS}${insT}${suffix}`;
    const opt2 = `${prefix}${insT}${insS}${suffix}`;
    return opt1 === opt2 ? [opt1] : [opt1, opt2];
  }
  if (sInfo.pMax < tInfo.pMin) {
    const insS = specTok.slice(sInfo.pMax, sInfo.pMax + sInfo.insertLen);
    const insT = targetTok.slice(tInfo.pMin, tInfo.pMin + tInfo.insertLen);
    return [
      `${baseTok.slice(0, sInfo.pMax)}${insS}${baseTok.slice(sInfo.pMax, tInfo.pMin)}${insT}${baseTok.slice(tInfo.pMin)}`,
    ];
  }
  if (tInfo.pMax < sInfo.pMin) {
    const insT = targetTok.slice(tInfo.pMax, tInfo.pMax + tInfo.insertLen);
    const insS = specTok.slice(sInfo.pMin, sInfo.pMin + sInfo.insertLen);
    return [
      `${baseTok.slice(0, tInfo.pMax)}${insT}${baseTok.slice(tInfo.pMax, sInfo.pMin)}${insS}${baseTok.slice(sInfo.pMin)}`,
    ];
  }
  return null;
}

/**
 * §44.4 п.4 (PLUG-555): проверка, что строка `lineR` отличается от `lineL`
 * только заменой номера `revX` на `resolvedRev` в любом подмножестве вхождений
 * токена ревизии шаблона правила 3 (`r<revX>`, `ревизия <revX>`, `revision <revX>`, `revision: <revX>`).
 */
function matchesRevisionSubsetSubstitution(
  lineL: string,
  lineR: string,
  revX: string,
  resolvedRev: string,
): boolean {
  if (lineL === lineR) return true;
  if (lineL.endsWith("\r") !== lineR.endsWith("\r")) return false;
  const l = stripTrailingCR(lineL);
  const r = stripTrailingCR(lineR);
  REVISION_TOKEN_GLOBAL_RE.lastIndex = 0;
  let lPos = 0;
  let rPos = 0;
  let m: RegExpExecArray | null;
  while ((m = REVISION_TOKEN_GLOBAL_RE.exec(l)) !== null) {
    if (m[2] !== revX) continue;
    const numStart = m.index + m[1].length;
    const numEnd = numStart + m[2].length;
    const chunk = l.slice(lPos, numStart);
    if (!r.startsWith(chunk, rPos)) return false;
    rPos += chunk.length;
    let endInR = rPos;
    while (endInR < r.length && /[0-9.]/.test(r[endInR])) {
      endInR++;
    }
    const actualRev = r.slice(rPos, endInR);
    if (actualRev !== revX && actualRev !== resolvedRev) return false;
    rPos = endInR;
    lPos = numEnd;
  }
  return r.slice(rPos) === l.slice(lPos);
}

/**
 * §44.4 п.2 (PLUG-555): сопоставление последовательности токен-сегментов кандидата
 * против `resolvedTokens` с допуском вставки на границах токенов пар `["; ", note]`
 * либо `[note, "; "]` строго из `allowedNoteBits`, каждой пометки не более одного раза.
 */
function matchTokenSegmentsWithNotes(
  segments: string[][][],
  resolvedTokens: string[],
  allowedNoteBits: ReadonlyMap<string, number>,
  tokenMatcher: (expectedTok: string, actualTok: string) => boolean = (a, b) => a === b,
): boolean {
  const failed = new Set<string>();
  let steps = 0;
  const MAX_STEPS = 100_000;

  function dfs(
    segIdx: number,
    altIdx: number,
    tokIdx: number,
    resIdx: number,
    usedMask: number,
  ): boolean {
    if (++steps > MAX_STEPS) return false;
    while (segIdx < segments.length) {
      const seg = segments[segIdx];
      if (altIdx < 0) {
        const key = `S:${segIdx}:${resIdx}:${usedMask}`;
        if (failed.has(key)) return false;
        for (let a = 0; a < seg.length; a++) {
          if (dfs(segIdx, a, 0, resIdx, usedMask)) return true;
        }
        failed.add(key);
        return false;
      }
      const alt = seg[altIdx];
      if (tokIdx < alt.length) break;
      segIdx++;
      altIdx = -1;
      tokIdx = 0;
    }

    if (segIdx === segments.length) {
      if (resIdx === resolvedTokens.length) return true;
      if (allowedNoteBits.size === 0) return false;
      const key = `E:${resIdx}:${usedMask}`;
      if (failed.has(key)) return false;
      if (resIdx + 1 < resolvedTokens.length) {
        if (resolvedTokens[resIdx] === "; ") {
          const bit = allowedNoteBits.get(resolvedTokens[resIdx + 1]);
          if (bit !== undefined && (usedMask & bit) === 0) {
            if (dfs(segIdx, -1, 0, resIdx + 2, usedMask | bit)) return true;
          }
        }
        const bit = allowedNoteBits.get(resolvedTokens[resIdx]);
        if (
          bit !== undefined &&
          resolvedTokens[resIdx + 1] === "; " &&
          (usedMask & bit) === 0
        ) {
          if (dfs(segIdx, -1, 0, resIdx + 2, usedMask | bit)) return true;
        }
      }
      failed.add(key);
      return false;
    }

    const key = `${segIdx}:${altIdx}:${tokIdx}:${resIdx}:${usedMask}`;
    if (failed.has(key)) return false;

    if (
      resIdx < resolvedTokens.length &&
      tokenMatcher(segments[segIdx][altIdx][tokIdx], resolvedTokens[resIdx])
    ) {
      if (dfs(segIdx, altIdx, tokIdx + 1, resIdx + 1, usedMask)) return true;
    }

    if (allowedNoteBits.size > 0 && resIdx + 1 < resolvedTokens.length) {
      if (resolvedTokens[resIdx] === "; ") {
        const bit = allowedNoteBits.get(resolvedTokens[resIdx + 1]);
        if (bit !== undefined && (usedMask & bit) === 0) {
          if (dfs(segIdx, altIdx, tokIdx, resIdx + 2, usedMask | bit)) return true;
        }
      }
      const bit = allowedNoteBits.get(resolvedTokens[resIdx]);
      if (
        bit !== undefined &&
        resolvedTokens[resIdx + 1] === "; " &&
        (usedMask & bit) === 0
      ) {
        if (dfs(segIdx, altIdx, tokIdx, resIdx + 2, usedMask | bit)) return true;
      }
    }

    failed.add(key);
    return false;
  }

  return dfs(0, -1, 0, 0, 0);
}

function verifyAdditiveTokensThreeWay(
  baseText: string,
  specText: string,
  targetText: string,
  resolvedText: string,
  allowedNoteBits: ReadonlyMap<string, number> = EMPTY_MERGE_NOTE_BITS,
): boolean {
  const resolvedTokens = tokenizeHeaderLine(resolvedText);
  if (specText === targetText) {
    return (
      resolvedText === specText ||
      (allowedNoteBits.size > 0 &&
        matchTokenSegmentsWithNotes(
          [[tokenizeHeaderLine(specText)]],
          resolvedTokens,
          allowedNoteBits,
        ))
    );
  }
  if (specText === baseText) {
    return (
      resolvedText === targetText ||
      (allowedNoteBits.size > 0 &&
        matchTokenSegmentsWithNotes(
          [[tokenizeHeaderLine(targetText)]],
          resolvedTokens,
          allowedNoteBits,
        ))
    );
  }
  if (targetText === baseText) {
    return (
      resolvedText === specText ||
      (allowedNoteBits.size > 0 &&
        matchTokenSegmentsWithNotes(
          [[tokenizeHeaderLine(specText)]],
          resolvedTokens,
          allowedNoteBits,
        ))
    );
  }

  const baseTokens = tokenizeHeaderLine(baseText);
  const specTokens = tokenizeHeaderLine(specText);
  const targetTokens = tokenizeHeaderLine(targetText);

  const specRaw = diffTokensMinimal(baseTokens, specTokens);
  const targetRaw = diffTokensMinimal(baseTokens, targetTokens);
  if (!specRaw || !targetRaw) return false;

  const specEdits = normalizeTokenEdits(baseTokens, specRaw);
  const targetEdits = normalizeTokenEdits(baseTokens, targetRaw);

  const segments: string[][][] = [];
  let basePos = 0;
  let si = 0;
  let ti = 0;

  const emitBase = (toPos: number): void => {
    if (toPos > basePos) {
      segments.push([baseTokens.slice(basePos, toPos)]);
      basePos = toPos;
    }
  };

  while (si < specEdits.length || ti < targetEdits.length) {
    const s = si < specEdits.length ? specEdits[si] : null;
    const t = ti < targetEdits.length ? targetEdits[ti] : null;

    if (s && !t) {
      if (s.start < basePos) return false;
      emitBase(s.start);
      segments.push([s.replacement]);
      basePos = s.end;
      si++;
      continue;
    }
    if (t && !s) {
      if (t.start < basePos) return false;
      emitBase(t.start);
      segments.push([t.replacement]);
      basePos = t.end;
      ti++;
      continue;
    }

    // Both s and t exist.
    const se = s!;
    const te = t!;

    if (se.isPureInsert && te.isPureInsert) {
      const sLo = Math.max(basePos, se.pMin);
      const tLo = Math.max(basePos, te.pMin);
      const pLo = Math.max(sLo, tLo);
      const pHi = Math.min(se.pMax, te.pMax);

      if (pLo <= pHi) {
        emitBase(pLo);
        const insS = shiftedInsertionTokens(se, pLo);
        const insT = shiftedInsertionTokens(te, pLo);
        const opt1 = [...insS, ...insT];
        const opt2 = [...insT, ...insS];
        segments.push(linesEqual(opt1, opt2) ? [opt1] : [opt1, opt2]);
        basePos = pLo;
        si++;
        ti++;
      } else if (se.pMax < tLo) {
        const pos = Math.max(basePos, Math.min(se.start, se.pMax));
        emitBase(pos);
        segments.push([shiftedInsertionTokens(se, pos)]);
        basePos = pos;
        si++;
      } else {
        const pos = Math.max(basePos, Math.min(te.start, te.pMax));
        emitBase(pos);
        segments.push([shiftedInsertionTokens(te, pos)]);
        basePos = pos;
        ti++;
      }
      continue;
    }

    if (se.isPureInsert && !te.isPureInsert) {
      if (se.pMin <= te.start && te.start >= basePos) {
        const pos =
          se.start <= te.start && se.start >= basePos
            ? se.start
            : Math.max(basePos, Math.min(te.start, se.pMax));
        emitBase(pos);
        segments.push([shiftedInsertionTokens(se, pos)]);
        basePos = pos;
        si++;
        continue;
      }
      if (se.pMax >= te.end && te.start >= basePos) {
        emitBase(te.start);
        segments.push([te.replacement]);
        basePos = te.end;
        ti++;
        continue;
      }
      // Pure insertion falls strictly inside target's replaced/deleted span.
      return false;
    }

    if (!se.isPureInsert && te.isPureInsert) {
      if (te.pMin <= se.start && se.start >= basePos) {
        const pos =
          te.start <= se.start && se.start >= basePos
            ? te.start
            : Math.max(basePos, Math.min(se.start, te.pMax));
        emitBase(pos);
        segments.push([shiftedInsertionTokens(te, pos)]);
        basePos = pos;
        ti++;
        continue;
      }
      if (te.pMax >= se.end && se.start >= basePos) {
        emitBase(se.start);
        segments.push([se.replacement]);
        basePos = se.end;
        si++;
        continue;
      }
      return false;
    }

    // Both se and te are non-inserts (replacements/deletions).
    if (se.end <= te.start) {
      if (se.start < basePos) return false;
      emitBase(se.start);
      segments.push([se.replacement]);
      basePos = se.end;
      si++;
      continue;
    }
    if (te.end <= se.start) {
      if (te.start < basePos) return false;
      emitBase(te.start);
      segments.push([te.replacement]);
      basePos = te.end;
      ti++;
      continue;
    }

    // Overlapping non-insert edits on base tokens.
    if (se.start === te.start && se.end === te.end) {
      if (se.start < basePos) return false;
      const sStr = se.replacement.join("");
      const tStr = te.replacement.join("");
      if (sStr === tStr) {
        emitBase(se.start);
        segments.push([se.replacement]);
        basePos = se.end;
        si++;
        ti++;
        continue;
      }
      if (
        se.end - se.start === 1 &&
        se.replacement.length === 1 &&
        te.replacement.length === 1
      ) {
        const mergedAlts = mergeSingleTokenPureInserts(
          baseTokens[se.start],
          se.replacement[0],
          te.replacement[0],
        );
        if (mergedAlts) {
          emitBase(se.start);
          segments.push(mergedAlts.map((alt) => tokenizeHeaderLine(alt)));
          basePos = se.end;
          si++;
          ti++;
          continue;
        }
      }
    }
    return false;
  }

  emitBase(baseTokens.length);
  return matchTokenSegmentsWithNotes(segments, resolvedTokens, allowedNoteBits);
}

export function replaceStrictRevisionInDelta(
  deltaText: string,
  oldRev: string,
  newRev: string,
): string {
  REVISION_TOKEN_GLOBAL_RE.lastIndex = 0;
  return deltaText.replace(
    REVISION_TOKEN_GLOBAL_RE,
    (full: string, prefix: string, revNum: string) =>
      revNum === oldRev ? `${prefix}${newRev}` : full,
  );
}

/**
 * Применяет перенумерацию `oldRev -> newRev` строго внутри вставленных
 * дельта-фрагментов `sideText` относительно `baseText` (вычисленных до
 * перенумерации) и никогда внутри неизменённых сегментов, унаследованных из `baseText`.
 */
function renumberDeltaFragments(
  baseText: string,
  sideText: string,
  oldRev: string,
  newRev: string,
): string | null {
  const baseTokens = tokenizeHeaderLine(baseText);
  const sideTokens = tokenizeHeaderLine(sideText);
  const edits = diffTokensMinimal(baseTokens, sideTokens);
  if (!edits) return null;

  const out: string[] = [];
  let pos = 0;
  for (const e of edits) {
    if (e.start > pos) {
      out.push(baseTokens.slice(pos, e.start).join(""));
    }
    if (e.start === e.end) {
      out.push(replaceStrictRevisionInDelta(e.replacement.join(""), oldRev, newRev));
    } else if (e.end - e.start === 1 && e.replacement.length === 1) {
      const baseTok = baseTokens[e.start];
      const sideTok = e.replacement[0];
      const insInfo = singleTokenPureInsert(baseTok, sideTok);
      if (insInfo) {
        const p = insInfo.pMin;
        const insDelta = sideTok.slice(p, p + insInfo.insertLen);
        const renamedDelta = replaceStrictRevisionInDelta(insDelta, oldRev, newRev);
        out.push(`${baseTok.slice(0, p)}${renamedDelta}${baseTok.slice(p)}`);
      } else {
        out.push(sideTok);
      }
    } else {
      out.push(e.replacement.join(""));
    }
    pos = e.end;
  }
  if (pos < baseTokens.length) {
    out.push(baseTokens.slice(pos).join(""));
  }
  return out.join("");
}

export type FrontmatterRevisionQuote = '"' | "'" | "";

export interface FrontmatterRevisionValueSplit {
  prefix: string;
  quote: FrontmatterRevisionQuote;
  inner: string;
}

/**
 * Разбирает значение строки `revision:` во frontmatter (без завершающего `\r`).
 * Возвращает `null`, если строка не начинается с `revision:` либо значение
 * начинается с `"`/`'`, но не образует корректную пару внешних кавычек.
 */
export function parseFrontmatterRevisionValue(line: string): FrontmatterRevisionValueSplit | null {
  const m = line.match(/^(\s*revision:\s*)([\s\S]*)$/);
  if (!m) return null;
  const prefix = m[1];
  const rest = m[2];
  const first = rest[0];
  if (first !== '"' && first !== "'") {
    return { prefix, quote: "", inner: rest };
  }
  let i = 1;
  while (i < rest.length) {
    const ch = rest[i];
    if (first === '"' && ch === "\\") {
      i += 2;
      continue;
    }
    if (first === "'" && ch === "'" && rest[i + 1] === "'") {
      i += 2;
      continue;
    }
    if (ch === first) {
      if (i !== rest.length - 1) return null;
      return { prefix, quote: first, inner: rest.slice(1, i) };
    }
    i += 1;
  }
  return null;
}

export interface LeadingRevisionSplit {
  head: string;
  rev: string;
  tail: string;
}

export function extractLeadingRevision(
  line: string,
  zone: AdditiveHeaderLineZone,
): LeadingRevisionSplit | null {
  if (zone === "frontmatter-revision") {
    const parsed = parseFrontmatterRevisionValue(line);
    if (!parsed) return null;
    const m = parsed.inner.match(/^(\d+(?:\.\d+)*)(?![0-9.])([\s\S]*)$/);
    if (!m) return null;
    return { head: `${parsed.prefix}${parsed.quote}`, rev: m[1], tail: m[2] };
  }
  const m = REVISION_TOKEN_FIRST_RE.exec(line);
  if (!m || m.index === undefined) return null;
  const revStart = m.index + m[1].length;
  const revEnd = m.index + m[0].length;
  return {
    head: line.slice(0, revStart),
    rev: m[2],
    tail: line.slice(revEnd),
  };
}

function stripSharedLeadingMatch(
  re: RegExp,
  a: string,
  b: string,
  c: string,
  d: string,
): [string, string, string, string] | null {
  const ma = a.match(re);
  const mb = b.match(re);
  const mc = c.match(re);
  const md = d.match(re);
  if (!ma || !mb || !mc || !md) return null;
  if (ma[1] !== mb[1] || mb[1] !== mc[1] || mc[1] !== md[1]) return null;
  const len = ma[1].length;
  return [a.slice(len), b.slice(len), c.slice(len), d.slice(len)];
}

interface AdditiveHeaderLineEval {
  accepted: boolean;
  noRenumber: boolean;
  renumberSpec: boolean;
  renumberTarget: boolean;
  baseRev?: string;
  specRev?: string;
  targetRev?: string;
  resolvedRev?: string;
}

interface FileRenumbering {
  side: "spec" | "target";
  revX: string;
  resolvedRev: string;
  revSet: ReadonlySet<string>;
}

export interface SideLineSets {
  base: ReadonlySet<string>;
  spec: ReadonlySet<string>;
  target: ReadonlySet<string>;
}

function sameFileRenumbering(a: FileRenumbering, b: FileRenumbering): boolean {
  return a.side === b.side && a.revX === b.revX && a.resolvedRev === b.resolvedRev;
}

function extractUnambiguousRenumbering(
  ev: AdditiveHeaderLineEval,
): FileRenumbering | null {
  if (!ev.accepted || ev.noRenumber) return null;
  if (ev.renumberSpec === ev.renumberTarget) return null;
  if (!ev.baseRev || !ev.specRev || !ev.targetRev || !ev.resolvedRev) return null;
  const side: "spec" | "target" = ev.renumberSpec ? "spec" : "target";
  const revX = side === "spec" ? ev.specRev : ev.targetRev;
  if (revX === ev.resolvedRev) return null;
  return {
    side,
    revX,
    resolvedRev: ev.resolvedRev,
    revSet: new Set([ev.baseRev, ev.specRev, ev.targetRev, ev.resolvedRev]),
  };
}

export function isLineOwnedBySide(
  line: string,
  side: "spec" | "target",
  sets: SideLineSets | null,
): boolean {
  if (!sets) return false;
  if (sets.base.has(line)) return false;
  return side === "spec"
    ? sets.spec.has(line) && !sets.target.has(line)
    : sets.target.has(line) && !sets.spec.has(line);
}

function evaluateAdditiveHeaderLineMerge(params: {
  baseLine: string;
  specLine: string;
  targetLine: string;
  resolvedLine: string;
  zone: AdditiveHeaderLineZone;
}): AdditiveHeaderLineEval {
  const { baseLine, specLine, targetLine, resolvedLine, zone } = params;
  const reject: AdditiveHeaderLineEval = {
    accepted: false,
    noRenumber: false,
    renumberSpec: false,
    renumberTarget: false,
  };

  const baseCR = baseLine.endsWith("\r");
  const specCR = specLine.endsWith("\r");
  const targetCR = targetLine.endsWith("\r");
  const resCR = resolvedLine.endsWith("\r");
  if (baseCR === specCR && specCR === targetCR && resCR !== baseCR) return reject;
  if (resCR !== specCR && resCR !== targetCR) return reject;

  const b = stripTrailingCR(baseLine);
  const s = stripTrailingCR(specLine);
  const t = stripTrailingCR(targetLine);
  const r = stripTrailingCR(resolvedLine);

  const lb = extractLeadingRevision(b, zone);
  const ls = extractLeadingRevision(s, zone);
  const lt = extractLeadingRevision(t, zone);
  const lr = extractLeadingRevision(r, zone);

  const allowedNoteRevs = new Set<string>();
  if (lb) allowedNoteRevs.add(lb.rev);
  if (ls) allowedNoteRevs.add(ls.rev);
  if (lt) allowedNoteRevs.add(lt.rev);
  const allowedNoteBits = buildAllowedMergeNoteBits(allowedNoteRevs);

  let noRenumber = false;
  let renumberSpec = false;
  let renumberTarget = false;

  if (zone === "frontmatter-revision") {
    const sharedPrefix = stripSharedLeadingMatch(/^(\s*revision:\s*)/, b, s, t, r);
    if (!sharedPrefix) return reject;
    if (s === t) {
      const ok = r === s;
      return {
        accepted: ok,
        noRenumber: ok,
        renumberSpec: false,
        renumberTarget: false,
        baseRev: lb?.rev,
        specRev: ls?.rev,
        targetRev: lt?.rev,
        resolvedRev: lr?.rev,
      };
    }
    if (s === b) {
      const ok = r === t;
      return {
        accepted: ok,
        noRenumber: ok,
        renumberSpec: false,
        renumberTarget: false,
        baseRev: lb?.rev,
        specRev: ls?.rev,
        targetRev: lt?.rev,
        resolvedRev: lr?.rev,
      };
    }
    if (t === b) {
      const ok = r === s;
      return {
        accepted: ok,
        noRenumber: ok,
        renumberSpec: false,
        renumberTarget: false,
        baseRev: lb?.rev,
        specRev: ls?.rev,
        targetRev: lt?.rev,
        resolvedRev: lr?.rev,
      };
    }
    const pb = parseFrontmatterRevisionValue(b);
    const ps = parseFrontmatterRevisionValue(s);
    const pt = parseFrontmatterRevisionValue(t);
    const pr = parseFrontmatterRevisionValue(r);
    if (
      !pb ||
      !ps ||
      !pt ||
      !pr ||
      pb.quote !== ps.quote ||
      ps.quote !== pt.quote ||
      pt.quote !== pr.quote
    ) {
      return reject;
    }
    // Candidate 0: direct additive merge after identical `revision: ` prefix (no renumbering).
    if (
      verifyAdditiveTokensThreeWay(
        pb.inner,
        ps.inner,
        pt.inner,
        pr.inner,
        allowedNoteBits,
      )
    ) {
      noRenumber = true;
    }
  } else {
    if (
      !PREAMBLE_STATUS_PREFIX_RE.test(b.trimStart()) ||
      !PREAMBLE_STATUS_PREFIX_RE.test(s.trimStart()) ||
      !PREAMBLE_STATUS_PREFIX_RE.test(t.trimStart()) ||
      !PREAMBLE_STATUS_PREFIX_RE.test(r.trimStart())
    ) {
      return reject;
    }
    if (s === t) {
      const ok = r === s;
      return {
        accepted: ok,
        noRenumber: ok,
        renumberSpec: false,
        renumberTarget: false,
        baseRev: lb?.rev,
        specRev: ls?.rev,
        targetRev: lt?.rev,
        resolvedRev: lr?.rev,
      };
    }
    if (s === b) {
      const ok = r === t;
      return {
        accepted: ok,
        noRenumber: ok,
        renumberSpec: false,
        renumberTarget: false,
        baseRev: lb?.rev,
        specRev: ls?.rev,
        targetRev: lt?.rev,
        resolvedRev: lr?.rev,
      };
    }
    if (t === b) {
      const ok = r === s;
      return {
        accepted: ok,
        noRenumber: ok,
        renumberSpec: false,
        renumberTarget: false,
        baseRev: lb?.rev,
        specRev: ls?.rev,
        targetRev: lt?.rev,
        resolvedRev: lr?.rev,
      };
    }
    // Candidate 0: direct additive merge without renumbering.
    if (verifyAdditiveTokensThreeWay(b, s, t, r, allowedNoteBits)) {
      noRenumber = true;
    } else {
      const strippedLabel = stripSharedLeadingMatch(PREAMBLE_LABEL_COLON_RE, b, s, t, r);
      if (
        strippedLabel &&
        verifyAdditiveTokensThreeWay(
          strippedLabel[0],
          strippedLabel[1],
          strippedLabel[2],
          strippedLabel[3],
          allowedNoteBits,
        )
      ) {
        noRenumber = true;
      }
    }
  }

  // Leading revision number alignment & narrow renumbering (Candidates A, B, C).
  if (
    lb &&
    ls &&
    lt &&
    lr &&
    lb.head === ls.head &&
    ls.head === lt.head &&
    lt.head === lr.head &&
    VALID_REV_NUM_RE.test(lr.rev)
  ) {
    const alignedAllowedNoteRevs = new Set(allowedNoteRevs);
    alignedAllowedNoteRevs.add(lr.rev);
    const alignedAllowedNoteBits = buildAllowedMergeNoteBits(alignedAllowedNoteRevs);

    const verifyTailsDirect = (
      bTail: string,
      sTail: string,
      tTail: string,
      rTail: string,
    ): boolean => {
      if (zone === "frontmatter-revision" && bTail.trim() === "") {
        const sm = sTail.match(/^ \((.+)\)$/);
        const tm = tTail.match(/^ \((.+)\)$/);
        if (sm && tm) {
          const opt1 = ` (${sm[1]}; ${tm[1]})`;
          const opt2 = ` (${tm[1]}; ${sm[1]})`;
          if (
            rTail === opt1 ||
            rTail === opt2 ||
            matchTokenSegmentsWithNotes(
              [[tokenizeHeaderLine(opt1), tokenizeHeaderLine(opt2)]],
              tokenizeHeaderLine(rTail),
              alignedAllowedNoteBits,
            )
          ) {
            return true;
          }
        }
      }
      return verifyAdditiveTokensThreeWay(bTail, sTail, tTail, rTail, alignedAllowedNoteBits);
    };

    const tailVariants: Array<[string, string, string, string]> = [
      [lb.tail, ls.tail, lt.tail, lr.tail],
    ];
    const sepStripped = stripSharedLeadingMatch(
      HEADER_TAIL_SEP_RE,
      lb.tail,
      ls.tail,
      lt.tail,
      lr.tail,
    );
    if (sepStripped) {
      tailVariants.push(sepStripped);
    }

    const specChangedRev = ls.rev !== lb.rev;
    const targetChangedRev = lt.rev !== lb.rev;

    if (!specChangedRev && !targetChangedRev) {
      if (
        lr.rev === lb.rev &&
        tailVariants.some(([bt, st, tt, rt]) => verifyTailsDirect(bt, st, tt, rt))
      ) {
        noRenumber = true;
      }
    } else if (specChangedRev && !targetChangedRev) {
      if (
        lr.rev === ls.rev &&
        tailVariants.some(([bt, st, tt, rt]) => verifyTailsDirect(bt, st, tt, rt))
      ) {
        noRenumber = true;
      }
    } else if (!specChangedRev && targetChangedRev) {
      if (
        lr.rev === lt.rev &&
        tailVariants.some(([bt, st, tt, rt]) => verifyTailsDirect(bt, st, tt, rt))
      ) {
        noRenumber = true;
      }
    } else {
      // Both sides bumped the leading revision number:
      // Candidate A: no renumbering (resolvedRev matches specRev or targetRev).
      if (
        (lr.rev === ls.rev || lr.rev === lt.rev) &&
        tailVariants.some(([bt, st, tt, rt]) => verifyTailsDirect(bt, st, tt, rt))
      ) {
        noRenumber = true;
      }

      // Candidate B: renumber spec (ls.rev -> lr.rev) strictly inside spec's delta fragments.
      if (lr.rev !== ls.rev) {
        for (const [bt, st, tt, rt] of tailVariants) {
          const stPrime = renumberDeltaFragments(bt, st, ls.rev, lr.rev);
          if (stPrime !== null && verifyTailsDirect(bt, stPrime, tt, rt)) {
            renumberSpec = true;
            break;
          }
        }
      }

      // Candidate C: renumber target (lt.rev -> lr.rev) strictly inside target's delta fragments.
      if (lr.rev !== lt.rev) {
        for (const [bt, st, tt, rt] of tailVariants) {
          const ttPrime = renumberDeltaFragments(bt, tt, lt.rev, lr.rev);
          if (ttPrime !== null && verifyTailsDirect(bt, st, ttPrime, rt)) {
            renumberTarget = true;
            break;
          }
        }
      }
    }
  }

  return {
    accepted: noRenumber || renumberSpec || renumberTarget,
    noRenumber,
    renumberSpec,
    renumberTarget,
    baseRev: lb?.rev,
    specRev: ls?.rev,
    targetRev: lt?.rev,
    resolvedRev: lr?.rev,
  };
}

/**
 * orchestrator-release §2 п.6.3 / §9 (r11.22, PLUG-494; r11.30, PLUG-555):
 * Проверка однострочного аддитивного слияния для поля `revision:` YAML frontmatter
 * и преамбульной строки статуса/ревизии с узкой согласованной перенумерацией
 * ведущего номера ревизии и закрытым перечнем пометок сведения.
 */
export function verifyAdditiveHeaderLineMerge(params: {
  baseLine: string;
  specLine: string;
  targetLine: string;
  resolvedLine: string;
  zone: AdditiveHeaderLineZone;
}): boolean {
  return evaluateAdditiveHeaderLineMerge(params).accepted;
}

function linesEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function linesMatchAt(haystack: string[], start: number, needle: string[]): boolean {
  if (start < 0 || start + needle.length > haystack.length) return false;
  for (let i = 0; i < needle.length; i++) {
    if (haystack[start + i] !== needle[i]) return false;
  }
  return true;
}

export function stripCommonPrefixSuffixTriple(
  base: string[],
  spec: string[],
  target: string[],
): {
  prefix: string[];
  suffix: string[];
  baseCore: string[];
  specCore: string[];
  targetCore: string[];
} {
  let p = 0;
  const minLen = Math.min(base.length, spec.length, target.length);
  while (p < minLen && base[p] === spec[p] && spec[p] === target[p]) {
    p++;
  }
  let s = 0;
  while (
    s < minLen - p &&
    base[base.length - 1 - s] === spec[spec.length - 1 - s] &&
    spec[spec.length - 1 - s] === target[target.length - 1 - s]
  ) {
    s++;
  }
  return {
    prefix: base.slice(0, p),
    suffix: s > 0 ? base.slice(base.length - s) : [],
    baseCore: base.slice(p, base.length - s),
    specCore: spec.slice(p, spec.length - s),
    targetCore: target.slice(p, target.length - s),
  };
}

export function detectFrontmatterEnd(lines: string[]): number {
  if (lines.length < 2 || stripTrailingCR(lines[0]) !== "---") return -1;
  for (let i = 1; i < lines.length; i++) {
    if (stripTrailingCR(lines[i]) === "---") return i;
  }
  return -1;
}

export function detectFirstH2Index(lines: string[], startIndex: number): number {
  for (let i = startIndex; i < lines.length; i++) {
    if (/^##\s/.test(stripTrailingCR(lines[i]))) return i;
  }
  return lines.length;
}

export function extractYamlKey(line: string): string | null {
  const m = stripTrailingCR(line).match(/^([A-Za-z0-9_-]+)\s*:/);
  return m ? m[1] : null;
}

function verifySingleConflictHunk(params: {
  hunk: Diff3ConflictHunk;
  resolvedLines: string[];
  hunkStart: number;
  pubLines: string[];
  pubFrontmatterEnd: number;
  pubFirstH2: number;
  hasUntouchedFrontmatterOpening: boolean;
  renumbering?: FileRenumbering | null;
}): boolean {
  const {
    hunk,
    resolvedLines,
    hunkStart,
    pubLines,
    pubFrontmatterEnd,
    pubFirstH2,
    hasUntouchedFrontmatterOpening,
    renumbering = null,
  } = params;
  const { baseLines, specLines, targetLines } = hunk;
  const hunkEnd = hunkStart + resolvedLines.length;

  // Rule 1: purely additive multiline merge (anywhere in the file).
  // §44.4 п.6: при установленной перенумерации строки ядра перенумерованной стороны
  // могут отличаться только подстановкой номера; остальное (P, S, sep, другая сторона) — побайтово.
  const { prefix, suffix, baseCore, specCore, targetCore } =
    stripCommonPrefixSuffixTriple(baseLines, specLines, targetLines);
  if (
    resolvedLines.length >= prefix.length + suffix.length &&
    linesMatchAt(resolvedLines, 0, prefix) &&
    linesMatchAt(resolvedLines, resolvedLines.length - suffix.length, suffix)
  ) {
    const resCore = resolvedLines.slice(
      prefix.length,
      resolvedLines.length - suffix.length,
    );
    if (baseCore.length === 0) {
      const matchCorePart = (
        expected: string[],
        actual: string[],
        side: "spec" | "target",
      ): boolean => {
        if (expected.length !== actual.length) return false;
        const allowSub = renumbering !== null && renumbering.side === side;
        for (let i = 0; i < expected.length; i++) {
          if (actual[i] === expected[i]) continue;
          if (
            allowSub &&
            matchesRevisionSubsetSubstitution(
              expected[i],
              actual[i],
              renumbering.revX,
              renumbering.resolvedRev,
            )
          ) {
            continue;
          }
          return false;
        }
        return true;
      };

      const checkOrder = (
        first: { lines: string[]; side: "spec" | "target" },
        second: { lines: string[]; side: "spec" | "target" },
        sep: string[],
      ): boolean => {
        if (resCore.length !== first.lines.length + sep.length + second.lines.length) {
          return false;
        }
        const fSlice = resCore.slice(0, first.lines.length);
        const sepSlice = resCore.slice(first.lines.length, first.lines.length + sep.length);
        const sSlice = resCore.slice(first.lines.length + sep.length);
        return (
          matchCorePart(first.lines, fSlice, first.side) &&
          linesEqual(sepSlice, sep) &&
          matchCorePart(second.lines, sSlice, second.side)
        );
      };

      const specPart = { lines: specCore, side: "spec" as const };
      const targetPart = { lines: targetCore, side: "target" as const };
      if (
        checkOrder(specPart, targetPart, []) ||
        checkOrder(targetPart, specPart, [])
      ) {
        return true;
      }
      if (specCore.length > 0 && targetCore.length > 0) {
        const usesCR =
          specCore.every((l) => l.endsWith("\r")) &&
          targetCore.every((l) => l.endsWith("\r"));
        const blankLine = usesCR ? "\r" : "";
        if (
          checkOrder(specPart, targetPart, [blankLine]) ||
          checkOrder(targetPart, specPart, [blankLine])
        ) {
          return true;
        }
      }
    }
  }

  // Rule 2: YAML frontmatter (strictly between opening `---` at line 1 and first closing `---`).
  const isStrictlyInsideFrontmatter =
    hasUntouchedFrontmatterOpening &&
    pubFrontmatterEnd >= 2 &&
    hunkStart >= 1 &&
    hunkEnd <= pubFrontmatterEnd &&
    hunkEnd > hunkStart &&
    !baseLines.some((l) => stripTrailingCR(l) === "---") &&
    !specLines.some((l) => stripTrailingCR(l) === "---") &&
    !targetLines.some((l) => stripTrailingCR(l) === "---") &&
    !resolvedLines.some((l) => stripTrailingCR(l) === "---");

  if (
    isStrictlyInsideFrontmatter &&
    baseLines.length > 0 &&
    baseLines.length === specLines.length &&
    specLines.length === targetLines.length &&
    targetLines.length === resolvedLines.length
  ) {
    let allValid = true;
    for (let j = 0; j < baseLines.length; j++) {
      const kb = extractYamlKey(baseLines[j]);
      const ks = extractYamlKey(specLines[j]);
      const kt = extractYamlKey(targetLines[j]);
      const kr = extractYamlKey(resolvedLines[j]);
      if (!kb || kb !== ks || ks !== kt || kt !== kr) {
        allValid = false;
        break;
      }
      // §44.2 п.1: `date:` проверяется по правилу `updated:`
      if (kb === "updated" || kb === "date") {
        if (resolvedLines[j] !== specLines[j] && resolvedLines[j] !== targetLines[j]) {
          allValid = false;
          break;
        }
      } else if (kb === "revision") {
        if (
          !verifyAdditiveHeaderLineMerge({
            baseLine: baseLines[j],
            specLine: specLines[j],
            targetLine: targetLines[j],
            resolvedLine: resolvedLines[j],
            zone: "frontmatter-revision",
          })
        ) {
          allValid = false;
          break;
        }
      } else {
        // §44.2 п.2: неизменённая строка либо одинаковая правка обеими сторонами
        if (!(specLines[j] === targetLines[j] && resolvedLines[j] === specLines[j])) {
          allValid = false;
          break;
        }
      }
    }
    if (allValid) return true;
  }

  // Rule 3(б): single-line additive status/revision merge in preamble
  // (strictly after closing frontmatter `---`, before first `^##\s`, within 30 lines after frontmatter).
  if (
    baseCore.length === 1 &&
    specCore.length === 1 &&
    targetCore.length === 1 &&
    resolvedLines.length >= prefix.length + suffix.length &&
    linesMatchAt(resolvedLines, 0, prefix) &&
    linesMatchAt(resolvedLines, resolvedLines.length - suffix.length, suffix)
  ) {
    const resCore = resolvedLines.slice(
      prefix.length,
      resolvedLines.length - suffix.length,
    );
    if (resCore.length === 1) {
      const coreLineIdx = hunkStart + prefix.length;
      const afterFmStart = pubFrontmatterEnd >= 0 ? pubFrontmatterEnd + 1 : 0;
      const inPreamble =
        coreLineIdx >= afterFmStart &&
        coreLineIdx < pubFirstH2 &&
        coreLineIdx < afterFmStart + 30 &&
        coreLineIdx < pubLines.length;
      if (
        inPreamble &&
        verifyAdditiveHeaderLineMerge({
          baseLine: baseCore[0],
          specLine: specCore[0],
          targetLine: targetCore[0],
          resolvedLine: resCore[0],
          zone: "preamble-status",
        })
      ) {
        return true;
      }
    }
  }

  return false;
}

/**
 * §44.4 п.3: разбор однозначной перенумерации в одном ханке зон (а)/(б)
 * на конкретной позиции `hunkStart..hunkEnd` публикуемого файла.
 */
function inspectHunkRenumberingAt(params: {
  hunk: Diff3ConflictHunk;
  resolvedLines: string[];
  hunkStart: number;
  pubLines: string[];
  pubFrontmatterEnd: number;
  pubFirstH2: number;
  hasUntouchedFrontmatterOpening: boolean;
}): { zone: "a" | "b"; renumbering: FileRenumbering } | null {
  const {
    hunk,
    resolvedLines,
    hunkStart,
    pubLines,
    pubFrontmatterEnd,
    pubFirstH2,
    hasUntouchedFrontmatterOpening,
  } = params;
  const { baseLines, specLines, targetLines } = hunk;
  const hunkEnd = hunkStart + resolvedLines.length;

  // Zone (a): frontmatter `revision:`
  const isStrictlyInsideFrontmatter =
    hasUntouchedFrontmatterOpening &&
    pubFrontmatterEnd >= 2 &&
    hunkStart >= 1 &&
    hunkEnd <= pubFrontmatterEnd &&
    hunkEnd > hunkStart &&
    !baseLines.some((l) => stripTrailingCR(l) === "---") &&
    !specLines.some((l) => stripTrailingCR(l) === "---") &&
    !targetLines.some((l) => stripTrailingCR(l) === "---") &&
    !resolvedLines.some((l) => stripTrailingCR(l) === "---");

  if (
    isStrictlyInsideFrontmatter &&
    baseLines.length > 0 &&
    baseLines.length === specLines.length &&
    specLines.length === targetLines.length &&
    targetLines.length === resolvedLines.length
  ) {
    let allValid = true;
    const found: FileRenumbering[] = [];
    for (let j = 0; j < baseLines.length; j++) {
      const kb = extractYamlKey(baseLines[j]);
      const ks = extractYamlKey(specLines[j]);
      const kt = extractYamlKey(targetLines[j]);
      const kr = extractYamlKey(resolvedLines[j]);
      if (!kb || kb !== ks || ks !== kt || kt !== kr) {
        allValid = false;
        break;
      }
      if (kb === "updated" || kb === "date") {
        if (resolvedLines[j] !== specLines[j] && resolvedLines[j] !== targetLines[j]) {
          allValid = false;
          break;
        }
      } else if (kb === "revision") {
        const ev = evaluateAdditiveHeaderLineMerge({
          baseLine: baseLines[j],
          specLine: specLines[j],
          targetLine: targetLines[j],
          resolvedLine: resolvedLines[j],
          zone: "frontmatter-revision",
        });
        if (!ev.accepted) {
          allValid = false;
          break;
        }
        const rn = extractUnambiguousRenumbering(ev);
        if (rn) found.push(rn);
      } else {
        if (!(specLines[j] === targetLines[j] && resolvedLines[j] === specLines[j])) {
          allValid = false;
          break;
        }
      }
    }
    if (allValid && found.length > 0) {
      if (found.every((x) => sameFileRenumbering(x, found[0]))) {
        return { zone: "a", renumbering: found[0] };
      }
      return null;
    }
  }

  // Zone (b): preamble status line
  const { prefix, suffix, baseCore, specCore, targetCore } =
    stripCommonPrefixSuffixTriple(baseLines, specLines, targetLines);
  if (
    baseCore.length === 1 &&
    specCore.length === 1 &&
    targetCore.length === 1 &&
    resolvedLines.length >= prefix.length + suffix.length &&
    linesMatchAt(resolvedLines, 0, prefix) &&
    linesMatchAt(resolvedLines, resolvedLines.length - suffix.length, suffix)
  ) {
    const resCore = resolvedLines.slice(
      prefix.length,
      resolvedLines.length - suffix.length,
    );
    if (resCore.length === 1) {
      const coreLineIdx = hunkStart + prefix.length;
      const afterFmStart = pubFrontmatterEnd >= 0 ? pubFrontmatterEnd + 1 : 0;
      const inPreamble =
        coreLineIdx >= afterFmStart &&
        coreLineIdx < pubFirstH2 &&
        coreLineIdx < afterFmStart + 30 &&
        coreLineIdx < pubLines.length;
      if (inPreamble) {
        const ev = evaluateAdditiveHeaderLineMerge({
          baseLine: baseCore[0],
          specLine: specCore[0],
          targetLine: targetCore[0],
          resolvedLine: resCore[0],
          zone: "preamble-status",
        });
        const rn = extractUnambiguousRenumbering(ev);
        if (rn) {
          return { zone: "b", renumbering: rn };
        }
      }
    }
  }

  return null;
}

function combineZoneRenumberings(
  zoneA: FileRenumbering[],
  zoneB: FileRenumbering[],
): FileRenumbering | null {
  const uniqueOf = (list: FileRenumbering[]): FileRenumbering | "conflict" | null => {
    if (list.length === 0) return null;
    const first = list[0];
    for (let i = 1; i < list.length; i++) {
      if (!sameFileRenumbering(first, list[i])) return "conflict";
    }
    return first;
  };
  const ua = uniqueOf(zoneA);
  const ub = uniqueOf(zoneB);
  if (ua === "conflict" || ub === "conflict") return null;
  if (ua && ub) {
    return sameFileRenumbering(ua, ub) ? ua : null;
  }
  return ua ?? ub;
}

/**
 * §44.4 п.5: проверка одной строки `pubLine` (индекс `pubLineIdx`) против
 * строки `mergeLine` чистого сегмента `merge-file` при установленной перенумерации.
 */
function cleanSegmentLineMatches(params: {
  mergeLine: string;
  pubLine: string;
  pubLineIdx: number;
  pubFrontmatterEnd: number;
  pubFirstH2: number;
  hasUntouchedFrontmatterOpening: boolean;
  renumbering: FileRenumbering | null;
  sideLineSets: SideLineSets | null;
}): boolean {
  const {
    mergeLine,
    pubLine,
    pubLineIdx,
    pubFrontmatterEnd,
    pubFirstH2,
    hasUntouchedFrontmatterOpening,
    renumbering,
    sideLineSets,
  } = params;

  if (pubLine === mergeLine) return true;
  if (!renumbering) return false;
  if (pubLine.endsWith("\r") !== mergeLine.endsWith("\r")) return false;

  const l = stripTrailingCR(mergeLine);
  const r = stripTrailingCR(pubLine);

  const inZoneA =
    hasUntouchedFrontmatterOpening &&
    pubFrontmatterEnd >= 2 &&
    pubLineIdx >= 1 &&
    pubLineIdx < pubFrontmatterEnd &&
    extractYamlKey(mergeLine) === "revision" &&
    extractYamlKey(pubLine) === "revision";

  const afterFmStart = pubFrontmatterEnd >= 0 ? pubFrontmatterEnd + 1 : 0;
  const inZoneB =
    !inZoneA &&
    pubLineIdx >= afterFmStart &&
    pubLineIdx < pubFirstH2 &&
    pubLineIdx < afterFmStart + 30 &&
    PREAMBLE_STATUS_PREFIX_RE.test(l.trimStart()) &&
    PREAMBLE_STATUS_PREFIX_RE.test(r.trimStart());

  const ownedByX = isLineOwnedBySide(mergeLine, renumbering.side, sideLineSets);

  if (inZoneA || inZoneB) {
    const zone: AdditiveHeaderLineZone = inZoneA
      ? "frontmatter-revision"
      : "preamble-status";
    const allowedNoteBits = buildAllowedMergeNoteBits(renumbering.revSet);
    const tokMatcher = ownedByX
      ? (expectedTok: string, actualTok: string) =>
          matchesRevisionSubsetSubstitution(
            expectedTok,
            actualTok,
            renumbering.revX,
            renumbering.resolvedRev,
          )
      : (expectedTok: string, actualTok: string) => expectedTok === actualTok;

    const ll = extractLeadingRevision(l, zone);
    if (!ll) {
      return matchTokenSegmentsWithNotes(
        [[tokenizeHeaderLine(l)]],
        tokenizeHeaderLine(r),
        allowedNoteBits,
        tokMatcher,
      );
    }
    const lr = extractLeadingRevision(r, zone);
    if (!lr || ll.head !== lr.head) return false;
    const revOk =
      lr.rev === ll.rev ||
      (ll.rev === renumbering.revX && lr.rev === renumbering.resolvedRev);
    if (!revOk) return false;
    return matchTokenSegmentsWithNotes(
      [[tokenizeHeaderLine(ll.tail)]],
      tokenizeHeaderLine(lr.tail),
      allowedNoteBits,
      tokMatcher,
    );
  }

  // Outside zones (a)/(b): only lines belonging to side X may substitute revX -> resolvedRev.
  if (!ownedByX) return false;
  return matchesRevisionSubsetSubstitution(
    mergeLine,
    pubLine,
    renumbering.revX,
    renumbering.resolvedRev,
  );
}

/**
 * orchestrator-release §2 п.6 / §9 (r11.22, PLUG-494; r11.30, PLUG-555):
 * Верификация выравнивания чистых сегментов и допустимости каждого конфликтного ханка.
 */
export function verifyConflictResolution(params: {
  parsed: Extract<ParseDiff3Result, { ok: true }>;
  publishedText: string;
  baseEndsWithNewline?: boolean;
  specEndsWithNewline?: boolean;
  targetEndsWithNewline?: boolean;
  baseText?: string;
  specText?: string;
  targetText?: string;
}): ThreeWayDocVerifyResult {
  const { parsed, publishedText } = params;
  const { cleanSegments, hunks, endsWithNewline: mergeEndsWithNewline } = parsed;
  const k = hunks.length;
  const pubSplit = splitLinesExact(publishedText);
  const pubLines = pubSplit.lines;

  const c0 = cleanSegments[0];
  const ck = cleanSegments[k];

  // Trailing newline invariant.
  if (ck.length > 0) {
    if (pubSplit.endsWithNewline !== mergeEndsWithNewline) {
      const lineNum = Math.max(1, pubLines.length);
      return {
        ok: false,
        reason: "unexplained-clean-region",
        detail: "несовпадение завершающего перевода строки вне конфликтных ханков",
        lineRange: { start: lineNum, end: lineNum },
        sampleLines: pubLines.length > 0 ? [pubLines[pubLines.length - 1]] : [],
      };
    }
  } else {
    const allowedEof = new Set<boolean>();
    if (params.specEndsWithNewline !== undefined) allowedEof.add(params.specEndsWithNewline);
    if (params.targetEndsWithNewline !== undefined) allowedEof.add(params.targetEndsWithNewline);
    if (params.baseEndsWithNewline !== undefined) allowedEof.add(params.baseEndsWithNewline);
    if (allowedEof.size === 0) allowedEof.add(mergeEndsWithNewline);
    if (!allowedEof.has(pubSplit.endsWithNewline)) {
      const lineNum = Math.max(1, pubLines.length);
      return {
        ok: false,
        reason: "unexplained-clean-region",
        detail: "несовпадение завершающего перевода строки в конце файла",
        lineRange: { start: lineNum, end: lineNum },
        sampleLines: pubLines.length > 0 ? [pubLines[pubLines.length - 1]] : [],
      };
    }
  }

  if (pubLines.length < c0.length + ck.length) {
    const lineNum = Math.max(1, pubLines.length);
    return {
      ok: false,
      reason: "unexplained-clean-region",
      detail: "публикуемый документ короче суммы неизменённых префикса и суффикса",
      lineRange: { start: lineNum, end: lineNum },
      sampleLines: pubLines.slice(Math.max(0, pubLines.length - 3)),
    };
  }
  const suffixStart = pubLines.length - ck.length;

  const pubFrontmatterEnd = detectFrontmatterEnd(pubLines);
  const pubFirstH2 = detectFirstH2Index(
    pubLines,
    pubFrontmatterEnd >= 0 ? pubFrontmatterEnd + 1 : 0,
  );
  const hasUntouchedFrontmatterOpening =
    c0.length >= 1 &&
    pubLines.length >= 1 &&
    pubLines[0] === c0[0] &&
    stripTrailingCR(c0[0]) === "---";

  const sideLineSets: SideLineSets | null =
    params.baseText !== undefined &&
    params.specText !== undefined &&
    params.targetText !== undefined
      ? {
          base: new Set(splitLinesExact(params.baseText).lines),
          spec: new Set(splitLinesExact(params.specText).lines),
          target: new Set(splitLinesExact(params.targetText).lines),
        }
      : null;

  // Precompute max resolution lengths and minimum segment offsets for pruning.
  const maxResLens = hunks.map((h) => h.specLines.length + h.targetLines.length + 2);
  const minCleanAfter = new Array<number>(k + 1).fill(0);
  for (let i = k - 1; i >= 1; i--) {
    minCleanAfter[i] = minCleanAfter[i + 1] + cleanSegments[i].length;
  }
  const minStartForHunk = new Array<number>(k).fill(c0.length);
  for (let i = 1; i < k; i++) {
    minStartForHunk[i] = minStartForHunk[i - 1] + cleanSegments[i].length;
  }

  // §44.4 п.3: предварительный проход по конфликтным ханкам зон (а)/(б) до проверки
  // чистых сегментов и прочих ханков.
  const detectPreliminaryFileRenumbering = (): FileRenumbering | null => {
    const zoneA: FileRenumbering[] = [];
    const zoneB: FileRenumbering[] = [];
    const afterFmStart = pubFrontmatterEnd >= 0 ? pubFrontmatterEnd + 1 : 0;
    const preambleEnd = Math.min(pubFirstH2, afterFmStart + 30, pubLines.length);

    for (let i = 0; i < k; i++) {
      const hunk = hunks[i];
      const { baseLines, specLines, targetLines } = hunk;

      // Candidate positions for Zone (a): frontmatter hunk with `revision:` key.
      if (
        hasUntouchedFrontmatterOpening &&
        pubFrontmatterEnd >= 2 &&
        baseLines.length > 0 &&
        baseLines.length === specLines.length &&
        specLines.length === targetLines.length &&
        !baseLines.some((l) => stripTrailingCR(l) === "---") &&
        baseLines.some((l) => extractYamlKey(l) === "revision")
      ) {
        const len = baseLines.length;
        let lo = Math.max(1, minStartForHunk[i]);
        let hi = Math.min(
          pubFrontmatterEnd - len,
          suffixStart - minCleanAfter[i + 1] - len,
        );
        if (i === 0) {
          lo = Math.max(lo, c0.length);
          hi = Math.min(hi, c0.length);
        }
        if (i === k - 1) {
          lo = Math.max(lo, suffixStart - len);
          hi = Math.min(hi, suffixStart - len);
        }
        for (let pos = lo; pos <= hi; pos++) {
          const hit = inspectHunkRenumberingAt({
            hunk,
            resolvedLines: pubLines.slice(pos, pos + len),
            hunkStart: pos,
            pubLines,
            pubFrontmatterEnd,
            pubFirstH2,
            hasUntouchedFrontmatterOpening,
          });
          if (hit && hit.zone === "a") {
            zoneA.push(hit.renumbering);
          }
        }
      }

      // Candidate positions for Zone (b): preamble status hunk.
      const { prefix, suffix, baseCore, specCore, targetCore } =
        stripCommonPrefixSuffixTriple(baseLines, specLines, targetLines);
      if (
        baseCore.length === 1 &&
        specCore.length === 1 &&
        targetCore.length === 1 &&
        PREAMBLE_STATUS_PREFIX_RE.test(stripTrailingCR(baseCore[0]).trimStart()) &&
        PREAMBLE_STATUS_PREFIX_RE.test(stripTrailingCR(specCore[0]).trimStart()) &&
        PREAMBLE_STATUS_PREFIX_RE.test(stripTrailingCR(targetCore[0]).trimStart())
      ) {
        const len = prefix.length + 1 + suffix.length;
        let lo = Math.max(minStartForHunk[i], afterFmStart - prefix.length);
        let hi = Math.min(
          preambleEnd - 1 - prefix.length,
          suffixStart - minCleanAfter[i + 1] - len,
        );
        if (i === 0) {
          lo = Math.max(lo, c0.length);
          hi = Math.min(hi, c0.length);
        }
        if (i === k - 1) {
          lo = Math.max(lo, suffixStart - len);
          hi = Math.min(hi, suffixStart - len);
        }
        for (let pos = lo; pos <= hi; pos++) {
          const hit = inspectHunkRenumberingAt({
            hunk,
            resolvedLines: pubLines.slice(pos, pos + len),
            hunkStart: pos,
            pubLines,
            pubFrontmatterEnd,
            pubFirstH2,
            hasUntouchedFrontmatterOpening,
          });
          if (hit && hit.zone === "b") {
            zoneB.push(hit.renumbering);
          }
        }
      }
    }

    return combineZoneRenumberings(zoneA, zoneB);
  };

  const fileRenumbering = detectPreliminaryFileRenumbering();

  const matchesCleanLine = (mergeLine: string, pubLineIdx: number): boolean =>
    pubLineIdx >= 0 &&
    pubLineIdx < pubLines.length &&
    cleanSegmentLineMatches({
      mergeLine,
      pubLine: pubLines[pubLineIdx],
      pubLineIdx,
      pubFrontmatterEnd,
      pubFirstH2,
      hasUntouchedFrontmatterOpening,
      renumbering: fileRenumbering,
      sideLineSets,
    });

  const cleanSegmentMatchesAt = (start: number, seg: string[]): boolean => {
    if (start < 0 || start + seg.length > pubLines.length) return false;
    for (let i = 0; i < seg.length; i++) {
      if (!matchesCleanLine(seg[i], start + i)) return false;
    }
    return true;
  };

  // Prefix C_0.
  for (let i = 0; i < c0.length; i++) {
    if (!matchesCleanLine(c0[i], i)) {
      const lineNum = i + 1;
      return {
        ok: false,
        reason: "unexplained-clean-region",
        detail: "обнаружена правка в чистом сегменте до первого конфликта",
        lineRange: { start: lineNum, end: lineNum },
        sampleLines: pubLines.slice(i, Math.min(pubLines.length, i + 3)),
      };
    }
  }

  // Suffix C_k.
  for (let i = 0; i < ck.length; i++) {
    if (!matchesCleanLine(ck[i], suffixStart + i)) {
      const lineNum = suffixStart + i + 1;
      return {
        ok: false,
        reason: "unexplained-clean-region",
        detail: "обнаружена правка в чистом сегменте после последнего конфликта",
        lineRange: { start: lineNum, end: lineNum },
        sampleLines: pubLines.slice(
          suffixStart + i,
          Math.min(pubLines.length, suffixStart + i + 3),
        ),
      };
    }
  }

  const confirmAlignedRenumbering = (
    chosen: Array<{ start: number; end: number }>,
  ): boolean => {
    if (!fileRenumbering) return true;
    const zoneA: FileRenumbering[] = [];
    const zoneB: FileRenumbering[] = [];
    for (let i = 0; i < k; i++) {
      const hit = inspectHunkRenumberingAt({
        hunk: hunks[i],
        resolvedLines: pubLines.slice(chosen[i].start, chosen[i].end),
        hunkStart: chosen[i].start,
        pubLines,
        pubFrontmatterEnd,
        pubFirstH2,
        hasUntouchedFrontmatterOpening,
      });
      if (!hit) continue;
      if (hit.zone === "a") zoneA.push(hit.renumbering);
      else zoneB.push(hit.renumbering);
    }
    const confirmed = combineZoneRenumberings(zoneA, zoneB);
    return confirmed !== null && sameFileRenumbering(confirmed, fileRenumbering);
  };

  const findAlignment = (
    requireValidHunks: boolean,
  ): Array<{ start: number; end: number }> | null => {
    const failed = new Set<string>();
    const chosen: Array<{ start: number; end: number }> = new Array(k);

    function dfs(hunkIdx: number, hunkStart: number): boolean {
      const memoKey = `${hunkIdx}:${hunkStart}`;
      if (failed.has(memoKey)) return false;

      const hunk = hunks[hunkIdx];
      const maxLen = maxResLens[hunkIdx];

      if (hunkIdx === k - 1) {
        const resLen = suffixStart - hunkStart;
        if (resLen < 0 || resLen > maxLen) {
          failed.add(memoKey);
          return false;
        }
        if (requireValidHunks) {
          const ok = verifySingleConflictHunk({
            hunk,
            resolvedLines: pubLines.slice(hunkStart, suffixStart),
            hunkStart,
            pubLines,
            pubFrontmatterEnd,
            pubFirstH2,
            hasUntouchedFrontmatterOpening,
            renumbering: fileRenumbering,
          });
          if (!ok) {
            failed.add(memoKey);
            return false;
          }
        }
        chosen[hunkIdx] = { start: hunkStart, end: suffixStart };
        if (requireValidHunks && !confirmAlignedRenumbering(chosen)) {
          failed.add(memoKey);
          return false;
        }
        return true;
      }

      const nextClean = cleanSegments[hunkIdx + 1];
      const maxEnd = Math.min(
        hunkStart + maxLen,
        suffixStart - minCleanAfter[hunkIdx + 1],
      );
      for (let resEnd = hunkStart; resEnd <= maxEnd; resEnd++) {
        if (!cleanSegmentMatchesAt(resEnd, nextClean)) continue;
        if (requireValidHunks) {
          const ok = verifySingleConflictHunk({
            hunk,
            resolvedLines: pubLines.slice(hunkStart, resEnd),
            hunkStart,
            pubLines,
            pubFrontmatterEnd,
            pubFirstH2,
            hasUntouchedFrontmatterOpening,
            renumbering: fileRenumbering,
          });
          if (!ok) continue;
        }
        chosen[hunkIdx] = { start: hunkStart, end: resEnd };
        if (dfs(hunkIdx + 1, resEnd + nextClean.length)) {
          return true;
        }
      }
      failed.add(memoKey);
      return false;
    }

    return dfs(0, c0.length) ? chosen : null;
  };

  // Pass 1: find an alignment where every clean segment matches AND every hunk passes rules.
  if (findAlignment(true)) {
    return { ok: true, mode: "resolved-conflicts" };
  }

  // Pass 2: check if clean segments align at all (to distinguish clean-region edit vs invalid hunk).
  const cleanAligned = findAlignment(false);
  if (!cleanAligned) {
    // When there is a single conflict hunk and both C_0 and C_1 already matched
    // verbatim, the entire unexplained diff is strictly inside hunk #1 (e.g.
    // leftover 5-line conflict markers on a 1-line conflict exceeding the window).
    if (k === 1) {
      const startLine = Math.max(1, c0.length + 1);
      const endLine = Math.max(startLine, suffixStart);
      const resolvedSlice = pubLines.slice(c0.length, suffixStart);
      const samples =
        resolvedSlice.length > 0
          ? resolvedSlice.slice(0, 3)
          : pubLines.slice(
              Math.max(0, c0.length - 1),
              Math.min(pubLines.length, c0.length + 2),
            );
      return {
        ok: false,
        reason: "unexplained-conflict-hunk",
        detail: "конфликтный ханк #1 разрешён вне допустимых правил трёхсторонней сверки",
        lineRange: { start: startLine, end: endLine },
        sampleLines: samples,
      };
    }
    const startLine = Math.min(pubLines.length, c0.length + 1);
    const endLine = Math.max(startLine, suffixStart);
    return {
      ok: false,
      reason: "unexplained-clean-region",
      detail:
        "обнаружена правка вне конфликтных ханков или превышен допустимый размер разрешения",
      lineRange: { start: Math.max(1, startLine), end: Math.max(1, endLine) },
      sampleLines: pubLines.slice(
        Math.max(0, c0.length),
        Math.min(pubLines.length, c0.length + 3),
      ),
    };
  }

  // Report the first hunk that violated the closed ruleset.
  for (let i = 0; i < k; i++) {
    const { start, end } = cleanAligned[i];
    const resolvedSlice = pubLines.slice(start, end);
    const ok = verifySingleConflictHunk({
      hunk: hunks[i],
      resolvedLines: resolvedSlice,
      hunkStart: start,
      pubLines,
      pubFrontmatterEnd,
      pubFirstH2,
      hasUntouchedFrontmatterOpening,
      renumbering: fileRenumbering,
    });
    if (!ok) {
      const startLine = Math.max(1, start + 1);
      const endLine = Math.max(startLine, end);
      const samples =
        resolvedSlice.length > 0
          ? resolvedSlice.slice(0, 3)
          : pubLines.slice(Math.max(0, start - 1), Math.min(pubLines.length, start + 2));
      return {
        ok: false,
        reason: "unexplained-conflict-hunk",
        detail: `конфликтный ханк #${i + 1} разрешён вне допустимых правил трёхсторонней сверки`,
        lineRange: { start: startLine, end: endLine },
        sampleLines: samples,
      };
    }
  }

  return {
    ok: false,
    reason: "unexplained-conflict-hunk",
    detail: "разрешение конфликтного ханка не прошло проверку",
  };
}

type AcceptedBaseFailCode =
  | "no-base"
  | "bad-commit"
  | "not-ancestor"
  | "empty-diff"
  | "git-error";

type AcceptedBaseResult =
  | { ok: true; fullSha: string }
  | { ok: false; code: AcceptedBaseFailCode; raw: string | null };

interface SpecInTargetLogContext {
  kind: "gate" | "docs-gate";
  taskKey: string;
  log?: { info?(message: string): void };
}

type ThreeWayRemoteContext =
  | {
      ok: true;
      kind: "single";
      fullRemoteBaseSha: string;
      fullSpecSha: string;
      baseSha: string;
    }
  | {
      ok: true;
      kind: "criss-cross";
      fullRemoteBaseSha: string;
      fullSpecSha: string;
      mergeBases: string[];
      mergedTreeResult?:
        | { ok: true; treeOid: string }
        | Extract<ThreeWayDocVerifyResult, { ok: false }>;
    }
  | Extract<ThreeWayDocVerifyResult, { ok: false }>;

/** §44.1 п.8.2 (r34.71, PLUG-576): предел длины первородительской цепочки при частичном попадании. */
export const ACCEPTED_CHAIN_MAX = 500;
/** §44.1 п.8.8 (r34.71, PLUG-576): предел числа пунктов в блоке окна задания ревьюеру. */
export const ACCEPTED_WINDOW_ITEMS_MAX = 20;
/** §44.1 п.8.8 (r34.71, PLUG-576): предел числа строк текста («было» + «сейчас») на пункт окна. */
export const ACCEPTED_WINDOW_LINES_MAX = 40;

const PINNED_DIFF_U0_FLAGS = [
  "diff",
  "--patch",
  "-U0",
  "--inter-hunk-context=0",
  "--text",
  "--no-color",
  "--no-color-moved",
  "--no-color-moved-ws",
  "--no-ext-diff",
  "--no-textconv",
  "--no-renames",
  "--no-relative",
  "--diff-algorithm=myers",
  "--indent-heuristic",
] as const;

const PINNED_DIFF_QUIET_FLAGS = [
  "diff",
  "--quiet",
  "--no-renames",
  "--no-ext-diff",
  "--no-textconv",
  "--no-relative",
] as const;

/** §44.1 п.7.3 / п.8.1 (r34.71, PLUG-576): запись принятого диапазона задачи. */
export interface AcceptedRangeRecord {
  seq: number;
  baseSha: string;
  specSha: string;
}

/** §44.1 п.8.2 (r34.71, PLUG-576): участвующий принятый диапазон с границей попадания `e_i`. */
export interface ParticipatingAcceptedRange {
  baseSha: string;
  specSha: string;
  endSha: string;
  isLast: boolean;
}

export type AcceptedRangesSelectionResult =
  | { ok: true; ranges: ParticipatingAcceptedRange[] }
  | { ok: false; reason: "git-error"; detail: string };

export interface AcceptedWindowChangedItem {
  kind: "changed";
  path: string;
  lineStart: number;
  lineEnd: number;
  beforeLines: string[];
  afterLines: string[];
  fileDeleted?: boolean;
  linesTruncated?: boolean;
}

export interface AcceptedWindowDeletedRestoredItem {
  kind: "deletion-restored";
  path: string;
  lines: string[];
  countAtSpec: number;
  countAtBase: number;
  linesTruncated?: boolean;
}

export type AcceptedWindowItem =
  | AcceptedWindowChangedItem
  | AcceptedWindowDeletedRestoredItem;

/** §44.1 п.8.8 (r34.71, PLUG-576; r34.74, PLUG-604): поле `acceptedWindow` вложения раздачи `spec_review`. */
export interface AcceptedWindowAttachment {
  contractSpecSha: string;
  baseSha: string;
  outcome: "clean" | `shown ${number}`;
  comparedSpecSha?: string;
  items?: AcceptedWindowItem[];
  hiddenCount?: number;
  truncated?: boolean;
  diffPaths?: string[];
}

export interface ThreeWayRemoteCache {
  ctx?: ThreeWayRemoteContext;
  /** §44.1 п.7.3 (r34.70, PLUG-563): кэш пригодности базы принятого диапазона `r0`. */
  acceptedBase?: AcceptedBaseResult;
  /** §44.1 п.7.5 (r34.70, PLUG-563): пути `specPath`, содержащие `specSection` на `contract.specSha`. */
  sectionFile?: string[] | "git-error";
  /** §44.1 п.8.2 (r34.71, PLUG-576): кэш отбора участвующих принятых диапазонов на вызов гейта. */
  acceptedRanges?: AcceptedRangesSelectionResult;
}

export function readTaskAcceptedRangeRecords(
  store: DelegationStore,
  taskKey: string,
): AcceptedRangeRecord[] {
  if (typeof store.listSpecAcceptedRanges !== "function") return [];
  return store.listSpecAcceptedRanges(taskKey).map((r) => ({
    seq: r.seq,
    baseSha: r.base_sha,
    specSha: r.spec_sha,
  }));
}

/** §44.1 п.8.1 (А2): база последнего диапазона — самая новая запись с `spec_sha = specSha`, иначе `fallbackBaseSha`. */
export function resolveLastAcceptedBaseSha(
  records: ReadonlyArray<AcceptedRangeRecord> | undefined,
  specSha: string | null | undefined,
  fallbackBaseSha?: string | null,
): string | null {
  const normSpec = specSha?.trim().toLowerCase() ?? "";
  if (normSpec && records && records.length > 0) {
    let latest: AcceptedRangeRecord | null = null;
    for (const r of records) {
      if (r.specSha.trim().toLowerCase() === normSpec) {
        if (!latest || r.seq > latest.seq) {
          latest = r;
        }
      }
    }
    if (latest) {
      return latest.baseSha.trim() || null;
    }
  }
  return fallbackBaseSha?.trim() || null;
}

function logSpecInTargetOutcome(
  logCtx: SpecInTargetLogContext | undefined,
  docPath: string,
  res: ThreeWayDocVerifyResult,
): void {
  if (!logCtx?.log?.info) return;
  const outcome = res.ok ? res.mode : `refused ${res.reason}`;
  logCtx.log.info(
    `orchestrator: spec-in-target ${logCtx.kind} ${logCtx.taskKey} ${docPath}: ${outcome}`,
  );
}

function logSpecInTargetRangesOutcome(
  logCtx: SpecInTargetLogContext | undefined,
  docPath: string,
  outcome: "accepted-ranges-intact" | `refused ${string}`,
): void {
  if (!logCtx?.log?.info) return;
  logCtx.log.info(
    `orchestrator: spec-in-target ${logCtx.kind} ${logCtx.taskKey} ${docPath}: ${outcome}`,
  );
}

async function resolveAcceptedBase(params: {
  cmd: CmdRunner;
  cwd: string;
  acceptedBaseSha?: string | null;
  specSha: string;
  paths: string[];
  cache?: ThreeWayRemoteCache;
}): Promise<AcceptedBaseResult> {
  if (params.cache?.acceptedBase) return params.cache.acceptedBase;
  const store = (res: AcceptedBaseResult): AcceptedBaseResult => {
    if (params.cache) params.cache.acceptedBase = res;
    return res;
  };

  const raw = params.acceptedBaseSha?.trim() ?? "";
  if (!raw) {
    return store({ ok: false, code: "no-base", raw: null });
  }
  if (raw.startsWith("-")) {
    return store({ ok: false, code: "bad-commit", raw });
  }

  const revRes = await safeGitRun(
    params.cmd,
    ["rev-parse", "--verify", "--quiet", `${raw}^{commit}`],
    params.cwd,
  );
  if (!revRes || gitCheckFailed(revRes)) {
    return store({ ok: false, code: "git-error", raw });
  }
  const fullSha = revRes.stdout.trim().toLowerCase();
  if (revRes.exitCode !== 0 || !/^[0-9a-f]{40,64}$/.test(fullSha)) {
    return store({ ok: false, code: "bad-commit", raw });
  }

  const ancRes = await safeGitRun(
    params.cmd,
    ["merge-base", "--is-ancestor", fullSha, params.specSha],
    params.cwd,
  );
  if (!ancRes || gitCheckFailed(ancRes)) {
    return store({ ok: false, code: "git-error", raw });
  }
  if (ancRes.exitCode === 1) {
    return store({ ok: false, code: "not-ancestor", raw });
  }

  const uniquePaths = Array.from(new Set(params.paths.filter(Boolean)));
  if (uniquePaths.length === 0) {
    return store({ ok: false, code: "empty-diff", raw });
  }

  const diffRes = await safeGitRun(
    params.cmd,
    [
      "diff",
      "--quiet",
      "--no-renames",
      "--no-ext-diff",
      "--no-textconv",
      "--no-relative",
      fullSha,
      params.specSha,
      "--",
      ...uniquePaths.map((p) => `:(literal)${p}`),
    ],
    params.cwd,
  );
  if (!diffRes || gitCheckFailed(diffRes)) {
    return store({ ok: false, code: "git-error", raw });
  }
  if (diffRes.exitCode === 0) {
    return store({ ok: false, code: "empty-diff", raw });
  }

  return store({ ok: true, fullSha });
}

async function readCheckedBlob(
  cmd: CmdRunner,
  cwd: string,
  oid: string,
  label: string,
  docPath: string,
): Promise<
  | { ok: true; text: string }
  | Extract<ThreeWayDocVerifyResult, { ok: false }>
> {
  const sizeRes = await safeGitRun(cmd, ["cat-file", "-s", oid], cwd);
  if (!sizeRes || sizeRes.timedOut || sizeRes.exitCode !== 0) {
    return {
      ok: false,
      reason: "git-error",
      detail: `сбой git cat-file -s для блоба ${label} (${oid})`,
    };
  }
  const size = Number.parseInt(sizeRes.stdout.trim(), 10);
  if (!Number.isFinite(size) || size < 0) {
    return {
      ok: false,
      reason: "git-error",
      detail: `некорректный размер блоба ${label} (${oid})`,
    };
  }
  if (size > MAX_THREE_WAY_BLOB_BYTES) {
    return {
      ok: false,
      reason: "binary-or-too-large",
      detail: `размер блоба ${label} (${size} Б) превышает предел ${MAX_THREE_WAY_BLOB_BYTES} Б`,
    };
  }
  const blobRes = await safeGitRun(cmd, ["cat-file", "blob", oid], cwd);
  if (!blobRes || blobRes.timedOut || blobRes.exitCode !== 0) {
    return {
      ok: false,
      reason: "git-error",
      detail: `сбой чтения блоба ${label} (${oid})`,
    };
  }
  if (blobRes.stdout.includes("\0")) {
    return {
      ok: false,
      reason: "binary-or-too-large",
      detail: `обнаружен бинарный блоб (\\0) в ${label} для ${docPath}`,
    };
  }
  return { ok: true, text: blobRes.stdout };
}

async function resolveBugfixSectionFiles(
  cmd: CmdRunner,
  cwd: string,
  specSha: string,
  specFiles: string[],
  specSection: string,
): Promise<string[] | "git-error"> {
  const found: string[] = [];
  for (const sp of specFiles) {
    const entryRes = await readGitTreeEntry(cmd, cwd, specSha, sp);
    if (!entryRes.ok) {
      if (entryRes.reason === "git-error") return "git-error";
      continue;
    }
    if (!entryRes.entry || !isRegularFileEntry(entryRes.entry)) {
      continue;
    }
    const blobRes = await readCheckedBlob(cmd, cwd, entryRes.entry.oid, "spec", sp);
    if (!blobRes.ok) {
      if (blobRes.reason === "git-error") return "git-error";
      continue;
    }
    if (markdownSectionBody(blobRes.text, specSection) !== null) {
      found.push(sp);
    }
  }
  return found;
}

function isBlankSpecLine(line: string): boolean {
  return /^[ \t]*$/.test(stripTrailingCR(line));
}

/**
 * §44.1 п.7.4 (r34.71, PLUG-576): «часть без текста» — одно определение для
 * добавленных блоков и удалённых кусков (в том числе в п.8):
 * (1) нет ни одной буквы или цифры (\p{L}, \p{N});
 * (2) строка чистой разметки из HTML-тегов без атрибутов;
 * (3) открывающая строка блока кода со словом языка (```lang / ~~~lang).
 */
export function isTextlessSpecLine(line: string): boolean {
  const s = stripTrailingCR(line);
  if (!/[\p{L}\p{N}]/u.test(s)) return true;
  const trimmed = s.trim();
  if (/^(?:(?:<[A-Za-z0-9-]+>|<\/[A-Za-z0-9-]+>|<[A-Za-z0-9-]+\s*\/>)[ \t]*)+$/.test(trimmed)) {
    return true;
  }
  if (/^(?:`{3,}|~{3,})[A-Za-z0-9_+.-]*$/.test(trimmed)) {
    return true;
  }
  return false;
}

function nonEmptySampleLines(lines: string[]): string[] {
  return lines
    .filter((l) => !isBlankSpecLine(l))
    .slice(0, 3)
    .map(sanitizeDiagnosticLine);
}

function frontmatterSkipFlags(lines: string[]): boolean[] {
  const flags = new Array<boolean>(lines.length).fill(false);
  const fmEnd = detectFrontmatterEnd(lines);
  if (fmEnd < 0) return flags;
  for (let i = 1; i < fmEnd; i++) {
    if (/^(revision|updated|date):/.test(lines[i])) {
      flags[i] = true;
    }
  }
  return flags;
}

function extractDiffPieces(
  lines: string[],
  skipFlags: boolean[],
  from: number,
  to: number,
): Array<{ start: number; lines: string[] }> {
  const out: Array<{ start: number; lines: string[] }> = [];
  let cur: string[] = [];
  let pieceStart = from;
  const flush = () => {
    if (cur.some((l) => !isTextlessSpecLine(l))) {
      out.push({ start: pieceStart, lines: cur });
    }
    cur = [];
  };
  for (let i = from; i < to; i++) {
    if (skipFlags[i]) {
      flush();
      pieceStart = i + 1;
      continue;
    }
    if (cur.length === 0) pieceStart = i;
    cur.push(lines[i]);
  }
  flush();
  return out;
}

interface DiffU0Hunk {
  oS: number;
  oN: number;
  nS: number;
  nN: number;
}

function parseUnifiedDiffU0Hunks(
  stdout: string,
  oldLineCount: number,
  newLineCount: number,
  docPath: string,
):
  | { ok: true; hunks: DiffU0Hunk[] }
  | { ok: false; reason: "git-error"; detail: string } {
  const hunks: DiffU0Hunk[] = [];
  const hunkRe = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm;
  for (const m of stdout.matchAll(hunkRe)) {
    const oS = Number.parseInt(m[1], 10);
    const oN = m[2] === undefined ? 1 : Number.parseInt(m[2], 10);
    const nS = Number.parseInt(m[3], 10);
    const nN = m[4] === undefined ? 1 : Number.parseInt(m[4], 10);
    if (
      (nN > 0 && (nS < 1 || nS - 1 + nN > newLineCount)) ||
      (oN > 0 && (oS < 1 || oS - 1 + oN > oldLineCount))
    ) {
      return {
        ok: false,
        reason: "git-error",
        detail: `некорректные границы ханка git diff -U0 для ${docPath}`,
      };
    }
    hunks.push({ oS, oN, nS, nN });
  }
  return { ok: true, hunks };
}

/**
 * §44.1 п.8.3 (r34.71, PLUG-576): перенос 1-based номеров строк `X → Y` по ханкам `git diff -U0`.
 * Строка, попавшая в старую часть ханка (`oN > 0 && oS <= L < oS + oN`), выпадает;
 * остальные сдвигаются на сумму `(nN - oN)` всех ханков выше неё.
 */
function applyLineTransfer(
  lineNumbers: Iterable<number>,
  hunks: ReadonlyArray<DiffU0Hunk>,
): { transferred: Set<number>; lostByHunk: Map<number, number[]> } {
  const sorted = Array.from(new Set(lineNumbers)).sort((a, b) => a - b);
  const transferred = new Set<number>();
  const lostByHunk = new Map<number, number[]>();
  let hIdx = 0;
  let cumShift = 0;

  for (const line of sorted) {
    while (hIdx < hunks.length) {
      const h = hunks[hIdx]!;
      const above = h.oN === 0 ? line > h.oS : line >= h.oS + h.oN;
      if (!above) break;
      cumShift += h.nN - h.oN;
      hIdx++;
    }
    if (hIdx < hunks.length) {
      const h = hunks[hIdx]!;
      if (h.oN > 0 && line >= h.oS && line < h.oS + h.oN) {
        let arr = lostByHunk.get(hIdx);
        if (!arr) {
          arr = [];
          lostByHunk.set(hIdx, arr);
        }
        arr.push(line);
        continue;
      }
    }
    transferred.add(line + cumShift);
  }
  return { transferred, lostByHunk };
}

/**
 * §44.1 п.8.2 (r34.71, PLUG-576): отбор участвующих принятых диапазонов `(b_i, s_i)`
 * и вычисление границы попадания `e_i` (целиком или частью по `--first-parent`).
 * Выполняется один раз на вызов гейта/docs-gate (кэш `remoteCache.acceptedRanges`).
 */
async function selectAcceptedRanges(params: {
  cmd: CmdRunner;
  cwd: string;
  baseShaB: string;
  fullSpecSha: string;
  allContractPaths: string[];
  records?: ReadonlyArray<AcceptedRangeRecord>;
  fallbackBaseSha?: string | null;
  cache?: ThreeWayRemoteCache;
}): Promise<AcceptedRangesSelectionResult> {
  if (params.cache?.acceptedRanges) return params.cache.acceptedRanges;
  const store = (res: AcceptedRangesSelectionResult): AcceptedRangesSelectionResult => {
    if (params.cache) params.cache.acceptedRanges = res;
    return res;
  };

  const { cmd, cwd, baseShaB, fullSpecSha, allContractPaths, records, fallbackBaseSha, cache } =
    params;
  const normSpec = fullSpecSha.trim().toLowerCase();
  const normB = baseShaB.trim().toLowerCase();
  const uniquePaths = Array.from(new Set(allContractPaths.filter(Boolean)));
  const literalPaths = uniquePaths.map((p) => `:(literal)${p}`);

  // Build ordered candidate list: records by seq ASC + last range (A2) if not already in records.
  const sortedRecords = records ? [...records].sort((a, b) => a.seq - b.seq) : [];
  let latestMatchingSeq: number | null = null;
  for (const r of sortedRecords) {
    if (r.specSha.trim().toLowerCase() === normSpec) {
      if (latestMatchingSeq === null || r.seq > latestMatchingSeq) {
        latestMatchingSeq = r.seq;
      }
    }
  }

  const rawCandidates: Array<{ baseSha: string; specSha: string; isLast: boolean }> = [];
  for (const r of sortedRecords) {
    rawCandidates.push({
      baseSha: r.baseSha.trim(),
      specSha: r.specSha.trim(),
      isLast: latestMatchingSeq !== null && r.seq === latestMatchingSeq,
    });
  }
  if (latestMatchingSeq === null && fallbackBaseSha && fallbackBaseSha.trim()) {
    rawCandidates.push({
      baseSha: fallbackBaseSha.trim(),
      specSha: normSpec,
      isLast: true,
    });
  }

  // Deduplicate exact (baseSha, specSha) pairs preserving order and `isLast`.
  const candidates: Array<{ baseSha: string; specSha: string; isLast: boolean }> = [];
  const seenKeyToIdx = new Map<string, number>();
  for (const cand of rawCandidates) {
    if (!cand.baseSha || !cand.specSha) continue;
    const k = `${cand.baseSha.toLowerCase()}:${cand.specSha.toLowerCase()}`;
    const existingIdx = seenKeyToIdx.get(k);
    if (existingIdx !== undefined) {
      if (cand.isLast) candidates[existingIdx]!.isLast = true;
      continue;
    }
    seenKeyToIdx.set(k, candidates.length);
    candidates.push(cand);
  }

  const participating: ParticipatingAcceptedRange[] = [];
  const seenFullPairs = new Set<string>();

  for (const cand of candidates) {
    if (cand.baseSha.startsWith("-") || cand.specSha.startsWith("-")) continue;

    // Reuse cached resolveAcceptedBase for the last range when B === fullSpecSha to avoid duplicate git calls.
    if (cand.isLast && cache?.acceptedBase) {
      if (!cache.acceptedBase.ok) {
        if (cache.acceptedBase.code === "git-error") {
          return store({
            ok: false,
            reason: "git-error",
            detail: `сбой проверки пригодности базы принятого диапазона (${cache.acceptedBase.raw ?? "нет"})`,
          });
        }
        continue;
      }
      if (normB === normSpec) {
        const bFull = cache.acceptedBase.fullSha;
        const pairKey = `${bFull}:${normSpec}:${normSpec}`;
        if (!seenFullPairs.has(pairKey)) {
          seenFullPairs.add(pairKey);
          participating.push({
            baseSha: bFull,
            specSha: normSpec,
            endSha: normSpec,
            isLast: true,
          });
        }
        continue;
      }
    }

    // 1. Resolve b_i commit
    const bRev = await safeGitRun(
      cmd,
      ["rev-parse", "--verify", "--quiet", `${cand.baseSha}^{commit}`],
      cwd,
    );
    if (!bRev || gitCheckFailed(bRev)) {
      return store({
        ok: false,
        reason: "git-error",
        detail: `сбой git rev-parse для базы принятого диапазона ${cand.baseSha}`,
      });
    }
    const bFull = bRev.stdout.trim().toLowerCase();
    if (bRev.exitCode !== 0 || !/^[0-9a-f]{40,64}$/.test(bFull)) {
      continue;
    }

    // 2. Resolve s_i commit
    let sFull = cand.specSha.toLowerCase();
    if (sFull !== normSpec) {
      const sRev = await safeGitRun(
        cmd,
        ["rev-parse", "--verify", "--quiet", `${cand.specSha}^{commit}`],
        cwd,
      );
      if (!sRev || gitCheckFailed(sRev)) {
        return store({
          ok: false,
          reason: "git-error",
          detail: `сбой git rev-parse для принятой редакции диапазона ${cand.specSha}`,
        });
      }
      sFull = sRev.stdout.trim().toLowerCase();
      if (sRev.exitCode !== 0 || !/^[0-9a-f]{40,64}$/.test(sFull)) {
        continue;
      }
    }

    if (bFull === sFull) continue;

    // 3. b_i must be an ancestor of s_i
    const bAncS = await safeGitRun(
      cmd,
      ["merge-base", "--is-ancestor", bFull, sFull],
      cwd,
    );
    if (!bAncS || gitCheckFailed(bAncS)) {
      return store({
        ok: false,
        reason: "git-error",
        detail: `сбой проверки предка ${bFull} для ${sFull}`,
      });
    }
    if (bAncS.exitCode === 1) continue;

    // 4. s_i must be an ancestor of contract.specSha (or equal)
    if (sFull !== normSpec) {
      const sAncSpec = await safeGitRun(
        cmd,
        ["merge-base", "--is-ancestor", sFull, normSpec],
        cwd,
      );
      if (!sAncSpec || gitCheckFailed(sAncSpec)) {
        return store({
          ok: false,
          reason: "git-error",
          detail: `сбой проверки предка ${sFull} для ${normSpec}`,
        });
      }
      if (sAncSpec.exitCode === 1) continue;
    }

    // 5. Compute boundary e_i in B
    let eFull: string | null = null;
    if (sFull === normB) {
      eFull = sFull;
    } else {
      const sAncB = await safeGitRun(
        cmd,
        ["merge-base", "--is-ancestor", sFull, normB],
        cwd,
      );
      if (!sAncB || gitCheckFailed(sAncB)) {
        return store({
          ok: false,
          reason: "git-error",
          detail: `сбой проверки предка ${sFull} для общей базы ${normB}`,
        });
      }
      if (sAncB.exitCode === 0) {
        eFull = sFull;
      } else {
        // Partial landing: walk first-parent chain b_i..s_i (newest first)
        const revListRes = await safeGitRun(
          cmd,
          [
            "rev-list",
            "--first-parent",
            `--max-count=${ACCEPTED_CHAIN_MAX + 1}`,
            `${bFull}..${sFull}`,
          ],
          cwd,
        );
        if (!revListRes || revListRes.timedOut || revListRes.exitCode !== 0) {
          return store({
            ok: false,
            reason: "git-error",
            detail: `сбой git rev-list --first-parent ${bFull}..${sFull}`,
          });
        }
        const commits = revListRes.stdout
          .split(/\r?\n/)
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean);
        if (!commits.every((c) => /^[0-9a-f]{40,64}$/.test(c))) {
          return store({
            ok: false,
            reason: "git-error",
            detail: `некорректный вывод git rev-list --first-parent ${bFull}..${sFull}`,
          });
        }
        if (commits.length > ACCEPTED_CHAIN_MAX) {
          const hintSuffix = cand.isLast
            ? "; выход — новое принятие спеки задачи"
            : "";
          return store({
            ok: false,
            reason: "git-error",
            detail: `первородительская цепочка ${bFull}..${sFull} длиннее ${ACCEPTED_CHAIN_MAX} коммитов${hintSuffix}`,
          });
        }
        for (const c of commits) {
          if (c === sFull) continue;
          if (c === normB) {
            eFull = c;
            break;
          }
          const cAncB = await safeGitRun(
            cmd,
            ["merge-base", "--is-ancestor", c, normB],
            cwd,
          );
          if (!cAncB || gitCheckFailed(cAncB)) {
            return store({
              ok: false,
              reason: "git-error",
              detail: `сбой проверки предка ${c} для общей базы ${normB}`,
            });
          }
          if (cAncB.exitCode === 0) {
            eFull = c;
            break;
          }
        }
      }
    }

    if (!eFull || uniquePaths.length === 0) continue;

    // 6. Diff b_i -> e_i across contract paths must be non-empty
    const diffRes = await safeGitRun(
      cmd,
      [...PINNED_DIFF_QUIET_FLAGS, bFull, eFull, "--", ...literalPaths],
      cwd,
    );
    if (!diffRes || gitCheckFailed(diffRes)) {
      return store({
        ok: false,
        reason: "git-error",
        detail: `сбой git diff --quiet между ${bFull} и ${eFull}`,
      });
    }
    if (diffRes.exitCode === 0) continue;

    const pairKey = `${bFull}:${sFull}:${eFull}`;
    if (!seenFullPairs.has(pairKey)) {
      seenFullPairs.add(pairKey);
      participating.push({
        baseSha: bFull,
        specSha: sFull,
        endSha: eFull,
        isLast: cand.isLast,
      });
    }
  }

  return store({ ok: true, ranges: participating });
}

/**
 * §44.1 п.8.3–8.4 (r34.71, PLUG-576): сбор принятых блоков (в координатах `coordSha`)
 * и удалённых кусков по всем участвующим диапазонам для одного пути `docPath`.
 */
async function collectAcceptedBlocksAndDeletions(params: {
  cmd: CmdRunner;
  cwd: string;
  docPath: string;
  coordSha: string;
  ranges: ReadonlyArray<ParticipatingAcceptedRange>;
  prefetchedCoordEntry?: GitTreeEntry | null;
  prefetchedCoordText?: string | null;
}): Promise<
  | {
      ok: true;
      blocks: Array<{ start: number; lines: string[] }>;
      acceptedLineNumbers: Set<number>;
      deleted: Array<{ at: number; lines: string[]; endSha: string }>;
      coordLines: string[];
    }
  | Extract<ThreeWayDocVerifyResult, { ok: false }>
> {
  const { cmd, cwd, docPath, coordSha, ranges } = params;
  const normCoord = coordSha.trim().toLowerCase();

  const entryCache = new Map<string, GitTreeEntry | null>();
  const blobCache = new Map<string, string>();
  if (params.prefetchedCoordEntry !== undefined) {
    entryCache.set(normCoord, params.prefetchedCoordEntry);
    if (params.prefetchedCoordEntry && params.prefetchedCoordText !== undefined && params.prefetchedCoordText !== null) {
      blobCache.set(params.prefetchedCoordEntry.oid, params.prefetchedCoordText);
    }
  }

  const getEntry = async (
    rev: string,
    label: string,
  ): Promise<
    | { ok: true; entry: GitTreeEntry | null }
    | Extract<ThreeWayDocVerifyResult, { ok: false }>
  > => {
    const key = rev.trim().toLowerCase();
    if (entryCache.has(key)) {
      return { ok: true, entry: entryCache.get(key) ?? null };
    }
    const res = await readGitTreeEntry(cmd, cwd, key, docPath);
    if (!res.ok) return res;
    if (res.entry && !isRegularFileEntry(res.entry)) {
      return {
        ok: false,
        reason: "invalid-file-mode",
        detail: `недопустимый режим файла ${res.entry.mode} на ${label} ${key} для ${docPath}`,
      };
    }
    entryCache.set(key, res.entry);
    return { ok: true, entry: res.entry };
  };

  const getText = async (
    entry: GitTreeEntry | null,
    label: string,
  ): Promise<
    | { ok: true; text: string | null }
    | Extract<ThreeWayDocVerifyResult, { ok: false }>
  > => {
    if (!entry) return { ok: true, text: null };
    if (blobCache.has(entry.oid)) {
      return { ok: true, text: blobCache.get(entry.oid)! };
    }
    const res = await readCheckedBlob(cmd, cwd, entry.oid, label, docPath);
    if (!res.ok) return res;
    blobCache.set(entry.oid, res.text);
    return { ok: true, text: res.text };
  };

  const coordEntryRes = await getEntry(normCoord, "базе");
  if (!coordEntryRes.ok) return coordEntryRes;
  const coordTextRes = await getText(coordEntryRes.entry, "base");
  if (!coordTextRes.ok) return coordTextRes;
  const coordLines = coordTextRes.text !== null ? splitLinesExact(coordTextRes.text).lines : [];

  const unionLinesAtCoord = new Set<number>();
  const allDeleted: Array<{ at: number; lines: string[]; endSha: string }> = [];

  for (const r of ranges) {
    const bEntryRes = await getEntry(r.baseSha, "базе принятого диапазона");
    if (!bEntryRes.ok) return bEntryRes;
    const eEntryRes = await getEntry(r.endSha, "границе принятого диапазона");
    if (!eEntryRes.ok) return eEntryRes;

    const bEntry = bEntryRes.entry;
    const eEntry = eEntryRes.entry;
    if (!bEntry && !eEntry) continue;
    if (bEntry && eEntry && bEntry.oid === eEntry.oid) continue;

    const bTextRes = await getText(bEntry, "r0");
    if (!bTextRes.ok) return bTextRes;
    const eTextRes = await getText(eEntry, "end");
    if (!eTextRes.ok) return eTextRes;

    const bText = bTextRes.text;
    const eText = eTextRes.text;
    const bLines = bText !== null ? splitLinesExact(bText).lines : [];
    const eLines = eText !== null ? splitLinesExact(eText).lines : [];
    const bFlags = frontmatterSkipFlags(bLines);
    const eFlags = frontmatterSkipFlags(eLines);

    let addedAtEnd = new Set<number>();
    let deletedInRange: Array<{ at: number; lines: string[]; endSha: string }> = [];

    if (bText === null && eText !== null) {
      for (let i = 0; i < eLines.length; i++) {
        if (!eFlags[i]) addedAtEnd.add(i + 1);
      }
    } else if (bText !== null && eText === null) {
      for (const pc of extractDiffPieces(bLines, bFlags, 0, bLines.length)) {
        deletedInRange.push({ at: 1, lines: pc.lines, endSha: r.endSha });
      }
    } else if (bText !== null && eText !== null && bText !== eText) {
      const diffRes = await safeGitRun(
        cmd,
        [...PINNED_DIFF_U0_FLAGS, r.baseSha, r.endSha, "--", `:(literal)${docPath}`],
        cwd,
      );
      if (!diffRes || diffRes.timedOut || diffRes.exitCode !== 0) {
        return {
          ok: false,
          reason: "git-error",
          detail: `сбой git diff -U0 между ${r.baseSha} и ${r.endSha} для ${docPath}`,
        };
      }
      const parsedHunks = parseUnifiedDiffU0Hunks(
        diffRes.stdout,
        bLines.length,
        eLines.length,
        docPath,
      );
      if (!parsedHunks.ok) return parsedHunks;
      if (parsedHunks.hunks.length === 0) {
        return {
          ok: false,
          reason: "git-error",
          detail: `блобы ${r.baseSha} и ${r.endSha} для ${docPath} различаются, но git diff -U0 не вернул ханков`,
        };
      }
      for (const h of parsedHunks.hunks) {
        if (h.nN > 0) {
          for (let i = h.nS - 1; i < h.nS - 1 + h.nN; i++) {
            if (!eFlags[i]) addedAtEnd.add(i + 1);
          }
        }
        if (h.oN > 0) {
          const atLine = Math.max(1, h.nS);
          for (const pc of extractDiffPieces(bLines, bFlags, h.oS - 1, h.oS - 1 + h.oN)) {
            deletedInRange.push({ at: atLine, lines: pc.lines, endSha: r.endSha });
          }
        }
      }
    }

    // Partial landing: keep only lines/deletions that survived e_i -> s_i
    if (r.endSha !== r.specSha && (addedAtEnd.size > 0 || deletedInRange.length > 0)) {
      const sEntryRes = await getEntry(r.specSha, "принятой редакции диапазона");
      if (!sEntryRes.ok) return sEntryRes;
      const sEntry = sEntryRes.entry;
      const sTextRes = await getText(sEntry, "spec");
      if (!sTextRes.ok) return sTextRes;
      const sText = sTextRes.text;
      const sLines = sText !== null ? splitLinesExact(sText).lines : [];

      if (addedAtEnd.size > 0) {
        if (!sEntry) {
          addedAtEnd = new Set<number>();
        } else if (eEntry && sEntry.oid !== eEntry.oid && eText !== null && sText !== null && eText !== sText) {
          const esDiff = await safeGitRun(
            cmd,
            [...PINNED_DIFF_U0_FLAGS, r.endSha, r.specSha, "--", `:(literal)${docPath}`],
            cwd,
          );
          if (!esDiff || esDiff.timedOut || esDiff.exitCode !== 0) {
            return {
              ok: false,
              reason: "git-error",
              detail: `сбой git diff -U0 между ${r.endSha} и ${r.specSha} для ${docPath}`,
            };
          }
          const esHunks = parseUnifiedDiffU0Hunks(
            esDiff.stdout,
            eLines.length,
            sLines.length,
            docPath,
          );
          if (!esHunks.ok) return esHunks;
          if (esHunks.hunks.length === 0) {
            return {
              ok: false,
              reason: "git-error",
              detail: `блобы ${r.endSha} и ${r.specSha} для ${docPath} различаются, но git diff -U0 не вернул ханков`,
            };
          }
          const { lostByHunk } = applyLineTransfer(addedAtEnd, esHunks.hunks);
          const lostSet = new Set<number>();
          for (const arr of lostByHunk.values()) {
            for (const l of arr) lostSet.add(l);
          }
          if (lostSet.size > 0) {
            const survived = new Set<number>();
            for (const l of addedAtEnd) {
              if (!lostSet.has(l)) survived.add(l);
            }
            addedAtEnd = survived;
          }
        }
      }

      if (deletedInRange.length > 0) {
        deletedInRange = deletedInRange.filter(
          (dl) =>
            countOverlappingLineSubarrays(sLines, dl.lines) <=
            countOverlappingLineSubarrays(eLines, dl.lines),
        );
      }
    }

    // Transfer addedAtEnd from e_i -> coordSha
    if (addedAtEnd.size > 0) {
      if (r.endSha === normCoord) {
        for (const l of addedAtEnd) unionLinesAtCoord.add(l);
      } else if (coordEntryRes.entry && eEntry) {
        if (coordEntryRes.entry.oid === eEntry.oid) {
          for (const l of addedAtEnd) unionLinesAtCoord.add(l);
        } else if (eText !== null && coordTextRes.text !== null && eText !== coordTextRes.text) {
          const ebDiff = await safeGitRun(
            cmd,
            [...PINNED_DIFF_U0_FLAGS, r.endSha, normCoord, "--", `:(literal)${docPath}`],
            cwd,
          );
          if (!ebDiff || ebDiff.timedOut || ebDiff.exitCode !== 0) {
            return {
              ok: false,
              reason: "git-error",
              detail: `сбой git diff -U0 между ${r.endSha} и ${normCoord} для ${docPath}`,
            };
          }
          const ebHunks = parseUnifiedDiffU0Hunks(
            ebDiff.stdout,
            eLines.length,
            coordLines.length,
            docPath,
          );
          if (!ebHunks.ok) return ebHunks;
          if (ebHunks.hunks.length === 0) {
            return {
              ok: false,
              reason: "git-error",
              detail: `блобы ${r.endSha} и ${normCoord} для ${docPath} различаются, но git diff -U0 не вернул ханков`,
            };
          }
          const { transferred } = applyLineTransfer(addedAtEnd, ebHunks.hunks);
          for (const l of transferred) {
            if (l >= 1 && l <= coordLines.length) unionLinesAtCoord.add(l);
          }
        }
      }
    }

    allDeleted.push(...deletedInRange);
  }

  // Group unionLinesAtCoord into maximal contiguous blocks; drop blocks without text.
  const sortedCoord = Array.from(unionLinesAtCoord).sort((a, b) => a - b);
  const blocks: Array<{ start: number; lines: string[] }> = [];
  const acceptedLineNumbers = new Set<number>();

  let runStart = -1;
  let runLines: string[] = [];
  let prevLine = -2;
  const flushRun = () => {
    if (runLines.length > 0 && runLines.some((l) => !isTextlessSpecLine(l))) {
      blocks.push({ start: runStart - 1, lines: runLines });
      for (let i = 0; i < runLines.length; i++) {
        acceptedLineNumbers.add(runStart + i);
      }
    }
    runStart = -1;
    runLines = [];
  };

  for (const lineNum of sortedCoord) {
    if (lineNum < 1 || lineNum > coordLines.length) continue;
    if (runLines.length === 0) {
      runStart = lineNum;
      runLines = [coordLines[lineNum - 1]!];
    } else if (lineNum === prevLine + 1) {
      runLines.push(coordLines[lineNum - 1]!);
    } else {
      flushRun();
      runStart = lineNum;
      runLines = [coordLines[lineNum - 1]!];
    }
    prevLine = lineNum;
  }
  flushRun();

  return {
    ok: true,
    blocks,
    acceptedLineNumbers,
    deleted: allDeleted,
    coordLines,
  };
}

/**
 * §44.1 п.8.3–8.4 (r34.71, PLUG-576): проверка целости всех участвующих принятых
 * диапазонов (блоки в координатах `B` + удалённые куски) в файле целевой ветки.
 */
async function verifyAcceptedRangesIntegrity(params: {
  cmd: CmdRunner;
  cwd: string;
  docPath: string;
  baseShaB: string;
  fullSpecSha: string;
  specSha: string;
  baseEntry: GitTreeEntry | null;
  targetOid: string;
  ranges: ReadonlyArray<ParticipatingAcceptedRange>;
}): Promise<ThreeWayDocVerifyResult> {
  const { cmd, cwd, docPath, baseShaB, fullSpecSha, specSha, baseEntry, targetOid, ranges } =
    params;
  const normB = baseShaB.trim().toLowerCase();
  const normSpec = fullSpecSha.trim().toLowerCase();
  const isLegacySingle =
    normB === normSpec &&
    ranges.length === 1 &&
    ranges[0]!.endSha === normSpec;

  const targetBlob = await readCheckedBlob(cmd, cwd, targetOid, "target", docPath);
  if (!targetBlob.ok) return targetBlob;
  const targetLines = splitLinesExact(targetBlob.text).lines;

  const collected = await collectAcceptedBlocksAndDeletions({
    cmd,
    cwd,
    docPath,
    coordSha: normB,
    ranges,
    prefetchedCoordEntry: baseEntry,
  });
  if (!collected.ok) return collected;

  let pos = 0;
  for (const b of collected.blocks) {
    const at = findLineSubarrayFrom(targetLines, b.lines, pos);
    if (at < 0) {
      const startLine = b.start + 1;
      const endLine = b.start + b.lines.length;
      const coordLabel = isLegacySingle
        ? `редакция ${specSha}`
        : `общая база ${normB}`;
      return {
        ok: false,
        reason: "accepted-block-missing",
        detail: `принятый блок строк ${startLine}–${endLine} ${docPath} (${coordLabel}) не найден в целевой ветке непрерывным куском в прежнем порядке`,
        lineRange: { start: startLine, end: endLine },
        sampleLines: nonEmptySampleLines(b.lines),
      };
    }
    pos = at + b.lines.length;
  }

  for (const dl of collected.deleted) {
    if (
      countOverlappingLineSubarrays(targetLines, dl.lines) >
      countOverlappingLineSubarrays(collected.coordLines, dl.lines)
    ) {
      const delRefLabel = isLegacySingle ? specSha : dl.endSha;
      return {
        ok: false,
        reason: "accepted-deletion-restored",
        detail: `удалённый принятой редакцией кусок ${docPath} (около строки ${dl.at} редакции ${delRefLabel}) встречается в целевой ветке чаще, чем в принятой редакции`,
        lineRange: { start: dl.at, end: dl.at },
        sampleLines: nonEmptySampleLines(dl.lines),
      };
    }
  }

  return { ok: true, mode: "accepted-diff-intact" };
}

function truncateWindowItemLines(item: AcceptedWindowItem): {
  item: AcceptedWindowItem;
  truncated: boolean;
} {
  if (item.kind === "deletion-restored") {
    if (item.lines.length <= ACCEPTED_WINDOW_LINES_MAX) {
      return { item, truncated: false };
    }
    return {
      item: {
        ...item,
        lines: item.lines.slice(0, ACCEPTED_WINDOW_LINES_MAX),
        linesTruncated: true,
      },
      truncated: true,
    };
  }
  const total = item.beforeLines.length + item.afterLines.length;
  if (total <= ACCEPTED_WINDOW_LINES_MAX) {
    return { item, truncated: false };
  }
  const half = Math.floor(ACCEPTED_WINDOW_LINES_MAX / 2);
  let beforeBudget = Math.min(item.beforeLines.length, half);
  let afterBudget = Math.min(item.afterLines.length, half);
  const rem = ACCEPTED_WINDOW_LINES_MAX - beforeBudget - afterBudget;
  if (rem > 0) {
    if (item.beforeLines.length > beforeBudget) {
      const add = Math.min(rem, item.beforeLines.length - beforeBudget);
      beforeBudget += add;
    } else if (item.afterLines.length > afterBudget) {
      const add = Math.min(rem, item.afterLines.length - afterBudget);
      afterBudget += add;
    }
  }
  return {
    item: {
      ...item,
      beforeLines: item.beforeLines.slice(0, beforeBudget),
      afterLines: item.afterLines.slice(0, afterBudget),
      linesTruncated: true,
    },
    truncated: true,
  };
}

/**
 * §44.1 п.8.8 (r34.71, PLUG-576; r34.74, PLUG-604): расчёт окна принятых строк
 * между сверяемой принятой редакцией `C` (содержащейся в базе ревью `baseSha`)
 * и базой ревью `baseSha` для блока «Изменённые принятые строки».
 */
export async function computeAcceptedWindow(params: {
  cmd: CmdRunner;
  cwd: string;
  contractSpecSha: string;
  baseSha: string;
  contractPaths: string[];
  acceptedBaseSha?: string | null;
  acceptedRangeRecords?: ReadonlyArray<AcceptedRangeRecord>;
}): Promise<
  | { ok: true; window: AcceptedWindowAttachment }
  | { ok: false; reason: "git-error"; detail: string }
> {
  const { cmd, cwd, contractPaths, acceptedRangeRecords } = params;
  const resolveCommit = async (
    raw: string,
    label: string,
  ): Promise<{ ok: true; sha: string } | { ok: false; reason: "git-error"; detail: string }> => {
    const trimmed = raw.trim().toLowerCase();
    if (/^[0-9a-f]{40,64}$/.test(trimmed)) return { ok: true, sha: trimmed };
    const res = await safeGitRun(
      cmd,
      ["rev-parse", "--verify", "--quiet", `${raw.trim()}^{commit}`],
      cwd,
    );
    if (
      !res ||
      res.timedOut ||
      res.exitCode !== 0 ||
      !/^[0-9a-f]{40,64}$/i.test(res.stdout.trim())
    ) {
      return {
        ok: false,
        reason: "git-error",
        detail: `не удалось разрешить коммит ${label} (${raw})`,
      };
    }
    return { ok: true, sha: res.stdout.trim().toLowerCase() };
  };

  const specRes = await resolveCommit(params.contractSpecSha, "contractSpecSha");
  if (!specRes.ok) return specRes;
  const baseRes = await resolveCommit(params.baseSha, "baseSha");
  if (!baseRes.ok) return baseRes;

  const fullSpecSha = specRes.sha;
  const fullBaseSha = baseRes.sha;

  // Base R is ancestor of contractSpecSha (or equal) -> clean without transfer git calls.
  if (fullBaseSha === fullSpecSha) {
    return {
      ok: true,
      window: { contractSpecSha: fullSpecSha, baseSha: fullBaseSha, outcome: "clean" },
    };
  }
  const ancRes = await safeGitRun(
    cmd,
    ["merge-base", "--is-ancestor", fullBaseSha, fullSpecSha],
    cwd,
  );
  if (!ancRes || gitCheckFailed(ancRes)) {
    return {
      ok: false,
      reason: "git-error",
      detail: `сбой git merge-base --is-ancestor ${fullBaseSha} ${fullSpecSha}`,
    };
  }
  if (ancRes.exitCode === 0) {
    return {
      ok: true,
      window: { contractSpecSha: fullSpecSha, baseSha: fullBaseSha, outcome: "clean" },
    };
  }

  const uniquePaths = Array.from(new Set(contractPaths.filter(Boolean)));
  if (uniquePaths.length === 0) {
    return {
      ok: true,
      window: { contractSpecSha: fullSpecSha, baseSha: fullBaseSha, outcome: "clean" },
    };
  }

  // §44.1 п.8.8 (2) (r34.74, PLUG-604): выбор сверяемой редакции C —
  // только принятые редакции, являющиеся предком базы ревью R (или равные R).
  let comparedSpecSha: string | null = null;
  const specAncBase = await safeGitRun(
    cmd,
    ["merge-base", "--is-ancestor", fullSpecSha, fullBaseSha],
    cwd,
  );
  if (!specAncBase || gitCheckFailed(specAncBase)) {
    return {
      ok: false,
      reason: "git-error",
      detail: `сбой git merge-base --is-ancestor ${fullSpecSha} ${fullBaseSha}`,
    };
  }
  if (specAncBase.exitCode === 0) {
    comparedSpecSha = fullSpecSha;
  } else if (acceptedRangeRecords && acceptedRangeRecords.length > 0) {
    const recordsDesc = [...acceptedRangeRecords].sort((a, b) => b.seq - a.seq);
    for (const r of recordsDesc) {
      const rawBase = r.baseSha.trim();
      const rawSpec = r.specSha.trim();
      if (!rawBase || !rawSpec || rawBase.startsWith("-") || rawSpec.startsWith("-")) {
        continue;
      }
      let sFull = rawSpec.toLowerCase();
      if (sFull === fullSpecSha) {
        continue;
      }
      const sRev = await safeGitRun(
        cmd,
        ["rev-parse", "--verify", "--quiet", `${rawSpec}^{commit}`],
        cwd,
      );
      if (!sRev || gitCheckFailed(sRev)) {
        return {
          ok: false,
          reason: "git-error",
          detail: `сбой git rev-parse для принятой редакции диапазона ${rawSpec}`,
        };
      }
      sFull = sRev.stdout.trim().toLowerCase();
      if (sRev.exitCode !== 0 || !/^[0-9a-f]{40,64}$/.test(sFull)) {
        continue;
      }
      if (sFull === fullSpecSha) {
        continue;
      }

      if (sFull !== fullBaseSha) {
        const sAncBase = await safeGitRun(
          cmd,
          ["merge-base", "--is-ancestor", sFull, fullBaseSha],
          cwd,
        );
        if (!sAncBase || gitCheckFailed(sAncBase)) {
          return {
            ok: false,
            reason: "git-error",
            detail: `сбой git merge-base --is-ancestor ${sFull} ${fullBaseSha}`,
          };
        }
        if (sAncBase.exitCode === 1) continue;
      }

      const sAncSpec = await safeGitRun(
        cmd,
        ["merge-base", "--is-ancestor", sFull, fullSpecSha],
        cwd,
      );
      if (!sAncSpec || gitCheckFailed(sAncSpec)) {
        return {
          ok: false,
          reason: "git-error",
          detail: `сбой git merge-base --is-ancestor ${sFull} ${fullSpecSha}`,
        };
      }
      if (sAncSpec.exitCode === 1) continue;

      const bRev = await safeGitRun(
        cmd,
        ["rev-parse", "--verify", "--quiet", `${rawBase}^{commit}`],
        cwd,
      );
      if (!bRev || gitCheckFailed(bRev)) {
        return {
          ok: false,
          reason: "git-error",
          detail: `сбой git rev-parse для базы принятого диапазона ${rawBase}`,
        };
      }
      const bFull = bRev.stdout.trim().toLowerCase();
      if (bRev.exitCode !== 0 || !/^[0-9a-f]{40,64}$/.test(bFull) || bFull === sFull) {
        continue;
      }
      const bAncS = await safeGitRun(
        cmd,
        ["merge-base", "--is-ancestor", bFull, sFull],
        cwd,
      );
      if (!bAncS || gitCheckFailed(bAncS)) {
        return {
          ok: false,
          reason: "git-error",
          detail: `сбой проверки предка ${bFull} для ${sFull}`,
        };
      }
      if (bAncS.exitCode === 1) continue;

      if (comparedSpecSha === null) {
        comparedSpecSha = sFull;
      } else if (sFull !== comparedSpecSha) {
        const cAncS = await safeGitRun(
          cmd,
          ["merge-base", "--is-ancestor", comparedSpecSha, sFull],
          cwd,
        );
        if (!cAncS || gitCheckFailed(cAncS)) {
          return {
            ok: false,
            reason: "git-error",
            detail: `сбой git merge-base --is-ancestor ${comparedSpecSha} ${sFull}`,
          };
        }
        if (cAncS.exitCode === 0) {
          comparedSpecSha = sFull;
        }
      }
    }
  }

  if (!comparedSpecSha || comparedSpecSha === fullBaseSha) {
    return {
      ok: true,
      window: { contractSpecSha: fullSpecSha, baseSha: fullBaseSha, outcome: "clean" },
    };
  }

  const effectiveLastBase = resolveLastAcceptedBaseSha(
    acceptedRangeRecords,
    comparedSpecSha,
    comparedSpecSha === fullSpecSha ? params.acceptedBaseSha : null,
  );
  const sel = await selectAcceptedRanges({
    cmd,
    cwd,
    baseShaB: comparedSpecSha,
    fullSpecSha: comparedSpecSha,
    allContractPaths: uniquePaths,
    records: acceptedRangeRecords,
    fallbackBaseSha: effectiveLastBase,
  });
  if (!sel.ok) return sel;
  if (sel.ranges.length === 0) {
    return {
      ok: true,
      window: { contractSpecSha: fullSpecSha, baseSha: fullBaseSha, outcome: "clean" },
    };
  }

  const allItems: AcceptedWindowItem[] = [];

  for (const docPath of uniquePaths) {
    const specEntryRes = await readGitTreeEntry(cmd, cwd, comparedSpecSha, docPath);
    if (!specEntryRes.ok) {
      return { ok: false, reason: "git-error", detail: specEntryRes.detail };
    }
    const baseEntryRes = await readGitTreeEntry(cmd, cwd, fullBaseSha, docPath);
    if (!baseEntryRes.ok) {
      return { ok: false, reason: "git-error", detail: baseEntryRes.detail };
    }
    if (
      (specEntryRes.entry && !isRegularFileEntry(specEntryRes.entry)) ||
      (baseEntryRes.entry && !isRegularFileEntry(baseEntryRes.entry))
    ) {
      return {
        ok: false,
        reason: "git-error",
        detail: `недопустимый режим файла ${docPath} при расчёте окна`,
      };
    }

    const collected = await collectAcceptedBlocksAndDeletions({
      cmd,
      cwd,
      docPath,
      coordSha: comparedSpecSha,
      ranges: sel.ranges,
      prefetchedCoordEntry: specEntryRes.entry,
    });
    if (!collected.ok) {
      return { ok: false, reason: "git-error", detail: collected.detail };
    }

    let baseText: string | null = null;
    if (baseEntryRes.entry) {
      const bBlob = await readCheckedBlob(cmd, cwd, baseEntryRes.entry.oid, "base", docPath);
      if (!bBlob.ok) {
        return { ok: false, reason: "git-error", detail: bBlob.detail };
      }
      baseText = bBlob.text;
    }
    const baseLines = baseText !== null ? splitLinesExact(baseText).lines : [];

    // 1. Lost accepted lines in comparedSpecSha (C) -> R
    if (collected.acceptedLineNumbers.size > 0) {
      if (!baseEntryRes.entry) {
        const sorted = Array.from(collected.acceptedLineNumbers).sort((a, b) => a - b);
        allItems.push({
          kind: "changed",
          path: docPath,
          lineStart: sorted[0]!,
          lineEnd: sorted[sorted.length - 1]!,
          beforeLines: sorted.map((l) => collected.coordLines[l - 1]!),
          afterLines: [],
          fileDeleted: true,
        });
      } else if (specEntryRes.entry && baseEntryRes.entry.oid !== specEntryRes.entry.oid) {
        const diffRes = await safeGitRun(
          cmd,
          [...PINNED_DIFF_U0_FLAGS, comparedSpecSha, fullBaseSha, "--", `:(literal)${docPath}`],
          cwd,
        );
        if (!diffRes || diffRes.timedOut || diffRes.exitCode !== 0) {
          return {
            ok: false,
            reason: "git-error",
            detail: `сбой git diff -U0 между ${comparedSpecSha} и ${fullBaseSha} для ${docPath}`,
          };
        }
        const parsedHunks = parseUnifiedDiffU0Hunks(
          diffRes.stdout,
          collected.coordLines.length,
          baseLines.length,
          docPath,
        );
        if (!parsedHunks.ok) return parsedHunks;
        const { lostByHunk } = applyLineTransfer(
          collected.acceptedLineNumbers,
          parsedHunks.hunks,
        );
        const hunkIndices = Array.from(lostByHunk.keys()).sort((a, b) => a - b);
        for (const hIdx of hunkIndices) {
          const lostLines = lostByHunk.get(hIdx)!;
          const h = parsedHunks.hunks[hIdx]!;
          const beforeLines = lostLines.map((l) => collected.coordLines[l - 1]!);
          if (beforeLines.every(isTextlessSpecLine)) continue;
          const afterLines =
            h.nN > 0 ? baseLines.slice(h.nS - 1, h.nS - 1 + h.nN) : [];
          allItems.push({
            kind: "changed",
            path: docPath,
            lineStart: lostLines[0]!,
            lineEnd: lostLines[lostLines.length - 1]!,
            beforeLines,
            afterLines,
          });
        }
      }
    }

    // 2. Deleted pieces of participating ranges that appear more often in R than in comparedSpecSha (C)
    for (const dl of collected.deleted) {
      const countAtSpec = countOverlappingLineSubarrays(collected.coordLines, dl.lines);
      const countAtBase = countOverlappingLineSubarrays(baseLines, dl.lines);
      if (countAtBase > countAtSpec) {
        allItems.push({
          kind: "deletion-restored",
          path: docPath,
          lines: dl.lines,
          countAtSpec,
          countAtBase,
        });
      }
    }
  }

  if (allItems.length === 0) {
    return {
      ok: true,
      window: { contractSpecSha: fullSpecSha, baseSha: fullBaseSha, outcome: "clean" },
    };
  }

  const totalCount = allItems.length;
  const hiddenCount = Math.max(0, totalCount - ACCEPTED_WINDOW_ITEMS_MAX);
  let anyLinesTruncated = false;
  const shownItems = allItems.slice(0, ACCEPTED_WINDOW_ITEMS_MAX).map((it) => {
    const t = truncateWindowItemLines(it);
    if (t.truncated) anyLinesTruncated = true;
    return t.item;
  });
  const truncated = hiddenCount > 0 || anyLinesTruncated;
  const diffPaths = truncated
    ? Array.from(new Set(allItems.map((it) => it.path)))
    : undefined;

  return {
    ok: true,
    window: {
      contractSpecSha: fullSpecSha,
      baseSha: fullBaseSha,
      outcome: `shown ${totalCount}`,
      ...(comparedSpecSha !== fullSpecSha ? { comparedSpecSha } : {}),
      items: shownItems,
      ...(truncated ? { truncated: true, hiddenCount, diffPaths } : {}),
    },
  };
}

/**
 * §44.1 п.8.8 (4) (r34.71, PLUG-576; r34.74, PLUG-604): форматирование обязательного блока
 * «Изменённые принятые строки задачи» в `specReviewPrompt`.
 */
export function formatAcceptedWindowPrompt(
  window: AcceptedWindowAttachment | null | undefined,
): string | undefined {
  if (!window || window.outcome === "clean") return undefined;
  const match = /^shown (\d+)$/.exec(window.outcome);
  const totalCount = match ? Number.parseInt(match[1]!, 10) : (window.items?.length ?? 0);
  if (totalCount <= 0) return undefined;

  const comparedSha = window.comparedSpecSha?.trim() || window.contractSpecSha;
  const items = window.items ?? [];
  const lines: string[] = [
    `Изменённые принятые строки задачи (после принятой редакции ${comparedSha}, до базы ревью ${window.baseSha}):`,
  ];

  items.forEach((item, idx) => {
    const num = idx + 1;
    if (item.kind === "changed") {
      lines.push(`${num}. ${item.path}, строки ${item.lineStart}–${item.lineEnd}:`);
      lines.push("было:");
      for (const l of item.beforeLines) lines.push(`  | ${stripTrailingCR(l)}`);
      if (item.fileDeleted) {
        lines.push("сейчас: файл удалён");
      } else if (item.afterLines.length === 0) {
        lines.push("сейчас: строки удалены");
      } else {
        lines.push("сейчас:");
        for (const l of item.afterLines) lines.push(`  | ${stripTrailingCR(l)}`);
      }
    } else {
      lines.push(
        `${num}. ${item.path} (удалённый кусок возвращён; в принятой редакции: ${item.countAtSpec}, в базе ревью: ${item.countAtBase}):`,
      );
      for (const l of item.lines) lines.push(`  | ${stripTrailingCR(l)}`);
    }
  });

  const shownCount = items.length;
  const hiddenCount = window.hiddenCount ?? Math.max(0, totalCount - shownCount);
  const anyLinesTruncated = items.some((it) => Boolean(it.linesTruncated));
  const isTruncated = Boolean(window.truncated || hiddenCount > 0 || anyLinesTruncated);
  const diffPaths =
    window.diffPaths && window.diffPaths.length > 0
      ? window.diffPaths
      : Array.from(new Set(items.map((it) => it.path)));

  if (isTruncated) {
    const prefix =
      hiddenCount > 0
        ? anyLinesTruncated
          ? `показано ${shownCount} из ${totalCount} пунктов, строки обрезаны`
          : `показано ${shownCount} из ${totalCount} пунктов`
        : `показаны все ${totalCount} пунктов, строки обрезаны`;
    lines.push(
      `${prefix}; остальное запроси у координатора (редакции ${comparedSha} → ${window.baseSha}, пути: ${diffPaths.join(", ")})`,
    );
    lines.push(
      `Обязательно: по каждому пункту напиши в отчёте, согласна ли с ним спека задачи; недостающее ищи в комментариях задачи, в записи «Скрытые пункты окна ${comparedSha} → ${window.baseSha}»; если записи с этими SHA нет — блокер «нужны скрытые пункты окна ${comparedSha} → ${window.baseSha}» и вердикт CHANGES; несогласие — блокер и вердикт CHANGES; вердикт OK означает «согласованы все ${totalCount} пунктов, в том числе скрытые».`,
    );
  } else {
    lines.push(
      "Обязательно: по каждому пункту напиши в отчёте, согласна ли с ним спека задачи; несогласие — блокер и вердикт CHANGES; вердикт OK означает «все пункты согласованы».",
    );
  }

  return lines.join("\n");
}

function findLineSubarrayFrom(
  hay: string[],
  needle: string[],
  from: number,
): number {
  if (needle.length === 0) return from;
  outer: for (let i = from; i + needle.length <= hay.length; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (hay[i + j] !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
}

function countOverlappingLineSubarrays(hay: string[], needle: string[]): number {
  if (needle.length === 0 || needle.length > hay.length) return 0;
  let count = 0;
  for (let i = 0; (i = findLineSubarrayFrom(hay, needle, i)) >= 0; i++) {
    count++;
  }
  return count;
}

function markdownSectionLineRange(
  text: string,
  specSection: string,
): { start: number; end: number } | undefined {
  const clean = specSection.replace(/^§\s*/, "").trim();
  if (!clean) return undefined;
  const escaped = clean.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const headRe = new RegExp(`^(#{1,6})\\s*(?:§\\s*)?${escaped}\\.?(?=\\s|$)`);
  const lines = splitLinesExact(text).lines;
  let fence = false;
  let start = -1;
  let level = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^(```|~~~)/.test(line)) {
      fence = !fence;
      continue;
    }
    if (fence) continue;
    if (start < 0) {
      const h = line.match(headRe);
      if (h) {
        start = i;
        level = h[1].length;
      }
      continue;
    }
    const m = line.match(/^(#{1,6})\s/);
    if (m && m[1].length <= level) {
      return { start: start + 1, end: i };
    }
  }
  return start < 0 ? undefined : { start: start + 1, end: lines.length };
}

/**
 * §44.1 п.7.2–7.5 (r34.70, PLUG-563): шаги режима «спека уже в цели».
 */
async function verifyDocSpecInTarget(params: {
  cmd: CmdRunner;
  cwd: string;
  docPath: string;
  docKind: "spec" | "adr";
  contractKind: "behavior_change" | "bugfix";
  specSha: string;
  fullSpecSha: string;
  publishedSha: string;
  publishedOid: string;
  specEntry: GitTreeEntry;
  specOid: string;
  targetOid: string | null;
  acceptedBaseSha?: string | null;
  acceptedRangeRecords?: ReadonlyArray<AcceptedRangeRecord>;
  specSection?: string;
  allContractPaths: string[];
  remoteCache?: ThreeWayRemoteCache;
}): Promise<ThreeWayDocVerifyResult> {
  const {
    cmd,
    cwd,
    docPath,
    docKind,
    contractKind,
    specSha,
    fullSpecSha,
    publishedSha,
    publishedOid,
    specEntry,
    specOid,
    targetOid,
    acceptedBaseSha,
    acceptedRangeRecords,
    specSection,
    allContractPaths,
    remoteCache,
  } = params;

  if (!targetOid) {
    return {
      ok: false,
      reason: "modify-delete-conflict",
      detail: `целевая ветка удалила ${docPath}, но на публикуемом коммите файл изменён сверх принятой редакции`,
    };
  }

  if (publishedOid !== targetOid) {
    return {
      ok: false,
      reason: "target-mismatch",
      detail: `версия ${docPath} на ${publishedSha} не совпадает с целевой веткой`,
    };
  }

  if (contractKind === "bugfix") {
    const trimmedSection = specSection?.trim();
    if (!trimmedSection) {
      return { ok: true, mode: "target-only" };
    }
    const sectionFiles = remoteCache?.sectionFile;
    if (sectionFiles === "git-error") {
      return {
        ok: false,
        reason: "git-error",
        detail: `сбой чтения файлов спецификации при поиске раздела ${trimmedSection} на ${specSha}`,
      };
    }
    if (!sectionFiles || sectionFiles.length === 0) {
      return {
        ok: false,
        reason: "spec-section-changed",
        detail: `раздел ${trimmedSection} не найден в принятой редакции`,
      };
    }
    if (docKind !== "spec" || !sectionFiles.includes(docPath)) {
      return { ok: true, mode: "target-only" };
    }
    const specBlob = await readCheckedBlob(cmd, cwd, specOid, "spec", docPath);
    if (!specBlob.ok) return specBlob;
    const pubBlob = await readCheckedBlob(cmd, cwd, publishedOid, "published", docPath);
    if (!pubBlob.ok) return pubBlob;

    const specBody = markdownSectionBody(specBlob.text, trimmedSection);
    if (specBody === null) {
      return {
        ok: false,
        reason: "spec-section-changed",
        detail: `раздел ${trimmedSection} не найден в принятой редакции`,
      };
    }
    const pubBody = markdownSectionBody(pubBlob.text, trimmedSection);
    if (pubBody === null) {
      return {
        ok: false,
        reason: "spec-section-changed",
        detail: `раздел ${trimmedSection} не найден`,
      };
    }
    if (specBody !== pubBody) {
      const range = markdownSectionLineRange(specBlob.text, trimmedSection);
      const mismatch = findFirstLineMismatch(specBody, pubBody);
      return {
        ok: false,
        reason: "spec-section-changed",
        detail: `раздел ${trimmedSection} в ${docPath} изменён по сравнению с принятой редакцией (${specSha})`,
        lineRange: range,
        sampleLines:
          mismatch.sampleLines.length > 0
            ? nonEmptySampleLines(mismatch.sampleLines)
            : nonEmptySampleLines(splitLinesExact(pubBody).lines),
      };
    }
    return { ok: true, mode: "section-intact" };
  }

  // behavior_change: resolve last range base r0 (A2), select all participating accepted ranges,
  // and verify accepted blocks + deletions across the whole chain in target (§44.1 пп. 7.3, 8.2–8.5).
  const effectiveLastBaseSha = resolveLastAcceptedBaseSha(
    acceptedRangeRecords,
    fullSpecSha,
    acceptedBaseSha,
  );
  const ab = await resolveAcceptedBase({
    cmd,
    cwd,
    acceptedBaseSha: effectiveLastBaseSha,
    specSha: fullSpecSha,
    paths: allContractPaths,
    cache: remoteCache,
  });
  if (!ab.ok) {
    if (ab.code === "git-error") {
      return {
        ok: false,
        reason: "git-error",
        detail: `сбой проверки пригодности базы принятого диапазона (${ab.raw ?? "нет"})`,
      };
    }
    return {
      ok: false,
      reason: "accepted-base-unknown",
      detail: `спека уже в целевой ветке, база принятого диапазона ${ab.raw ?? "нет"} непригодна (${ab.code}); действует строгое сравнение`,
    };
  }

  const sel = await selectAcceptedRanges({
    cmd,
    cwd,
    baseShaB: fullSpecSha,
    fullSpecSha,
    allContractPaths,
    records: acceptedRangeRecords,
    fallbackBaseSha: effectiveLastBaseSha,
    cache: remoteCache,
  });
  if (!sel.ok) return sel;

  return verifyAcceptedRangesIntegrity({
    cmd,
    cwd,
    docPath,
    baseShaB: fullSpecSha,
    fullSpecSha,
    specSha,
    baseEntry: specEntry,
    targetOid,
    ranges: sel.ranges,
  });
}

async function resolveThreeWayRemoteContext(params: {
  cmd: CmdRunner;
  cwd: string;
  specSha: string;
  publishedSha: string;
  remoteBaseSha?: string | null;
  cache?: ThreeWayRemoteCache;
}): Promise<ThreeWayRemoteContext> {
  if (params.cache?.ctx) return params.cache.ctx;

  const storeResult = (res: ThreeWayRemoteContext): ThreeWayRemoteContext => {
    if (params.cache) params.cache.ctx = res;
    return res;
  };

  const rawRemote = params.remoteBaseSha?.trim();
  if (!rawRemote) {
    return storeResult({
      ok: false,
      reason: "no-remote-base",
      detail: "целевая ветка remoteBaseSha не передана для трёхсторонней сверки",
    });
  }

  const revRes = await safeGitRun(
    params.cmd,
    ["rev-parse", "--verify", "--quiet", `${rawRemote}^{commit}`],
    params.cwd,
  );
  if (!revRes || revRes.timedOut) {
    return storeResult({
      ok: false,
      reason: "git-error",
      detail: `сбой git rev-parse для remoteBaseSha ${rawRemote}`,
    });
  }
  const fullRemoteBaseSha = revRes.stdout.trim().toLowerCase();
  if (revRes.exitCode !== 0 || !/^[0-9a-f]{40,64}$/.test(fullRemoteBaseSha)) {
    return storeResult({
      ok: false,
      reason: "invalid-remote-base",
      detail: `невалидный коммит целевой ветки remoteBaseSha (${rawRemote})`,
    });
  }

  const ancRes = await safeGitRun(
    params.cmd,
    ["merge-base", "--is-ancestor", fullRemoteBaseSha, params.publishedSha],
    params.cwd,
  );
  if (!ancRes || gitCheckFailed(ancRes)) {
    return storeResult({
      ok: false,
      reason: "git-error",
      detail: `сбой проверки предка remoteBaseSha ${fullRemoteBaseSha} в ${params.publishedSha}`,
    });
  }
  if (ancRes.exitCode === 1) {
    return storeResult({
      ok: false,
      reason: "remote-base-not-ancestor",
      detail: `целевая ветка ${fullRemoteBaseSha} не является предком публикуемого коммита ${params.publishedSha}`,
    });
  }

  const mbRes = await safeGitRun(
    params.cmd,
    ["merge-base", "--all", params.specSha, fullRemoteBaseSha],
    params.cwd,
  );
  if (!mbRes || mbRes.timedOut) {
    return storeResult({
      ok: false,
      reason: "git-error",
      detail: `сбой git merge-base --all для ${params.specSha} и ${fullRemoteBaseSha}`,
    });
  }
  const mergeBases = Array.from(
    new Set(
      mbRes.stdout
        .split(/\r?\n/)
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean),
    ),
  );
  if (
    mbRes.exitCode !== 0 ||
    mergeBases.length === 0 ||
    !mergeBases.every((s) => /^[0-9a-f]{40,64}$/.test(s))
  ) {
    return storeResult({
      ok: false,
      reason: "merge-base-failed",
      detail: `не удалось определить общую базу merge-base между ${params.specSha} и ${fullRemoteBaseSha}`,
    });
  }

  if (mergeBases.includes(fullRemoteBaseSha)) {
    return storeResult({
      ok: false,
      reason: "target-not-advanced",
      detail: `целевая ветка ${fullRemoteBaseSha} уже является предком принятой редакции ${params.specSha}`,
    });
  }

  const trimmedSpecSha = params.specSha.trim().toLowerCase();
  let fullSpecSha = trimmedSpecSha;
  if (!/^[0-9a-f]{40,64}$/.test(fullSpecSha)) {
    const specRevRes = await safeGitRun(
      params.cmd,
      ["rev-parse", "--verify", "--quiet", `${params.specSha}^{commit}`],
      params.cwd,
    );
    if (
      !specRevRes ||
      specRevRes.timedOut ||
      specRevRes.exitCode !== 0 ||
      !/^[0-9a-f]{40,64}$/i.test(specRevRes.stdout.trim())
    ) {
      return storeResult({
        ok: false,
        reason: "git-error",
        detail: `сбой git rev-parse для сокращённого specSha ${params.specSha}`,
      });
    }
    fullSpecSha = specRevRes.stdout.trim().toLowerCase();
  }

  if (mergeBases.length > 1) {
    return storeResult({
      ok: true,
      kind: "criss-cross",
      fullRemoteBaseSha,
      fullSpecSha,
      mergeBases,
    });
  }

  return storeResult({
    ok: true,
    kind: "single",
    fullRemoteBaseSha,
    fullSpecSha,
    baseSha: mergeBases[0],
  });
}

function findFirstLineMismatch(
  expectedText: string,
  actualText: string,
): { lineRange: { start: number; end: number }; sampleLines: string[] } {
  const exp = splitLinesExact(expectedText);
  const act = splitLinesExact(actualText);
  const maxLen = Math.max(exp.lines.length, act.lines.length);
  for (let i = 0; i < maxLen; i++) {
    if (exp.lines[i] !== act.lines[i]) {
      return {
        lineRange: { start: i + 1, end: i + 1 },
        sampleLines: act.lines.slice(i, Math.min(act.lines.length, i + 3)),
      };
    }
  }
  const eofLine = Math.max(1, act.lines.length);
  return {
    lineRange: { start: eofLine, end: eofLine },
    sampleLines: act.lines.length > 0 ? [act.lines[act.lines.length - 1]] : [],
  };
}

/**
 * orchestrator-release §2 п.3–6 / §9 (r11.22, PLUG-494):
 * Пофайловая трёхсторонняя сверка документа относительно `B = merge-base(specSha, remoteBaseSha)`
 * через `git merge-file --diff3` (и clean-only fallback `git merge-tree --write-tree` при criss-cross).
 */
export async function reconcileReleaseDocThreeWay(params: {
  cmd: CmdRunner;
  cwd: string;
  docPath: string;
  specSha: string;
  publishedSha: string;
  publishedOid: string;
  remoteBaseSha?: string | null;
  remoteCache?: ThreeWayRemoteCache;
  docKind?: "spec" | "adr";
  contractKind?: "behavior_change" | "bugfix";
  acceptedBaseSha?: string | null;
  acceptedRangeRecords?: ReadonlyArray<AcceptedRangeRecord>;
  specSection?: string;
  allContractPaths?: string[];
  specInTargetLog?: SpecInTargetLogContext;
}): Promise<ThreeWayDocVerifyResult> {
  const { cmd, cwd, docPath, specSha, publishedSha, publishedOid, remoteBaseSha, remoteCache } =
    params;

  const ctx = await resolveThreeWayRemoteContext({
    cmd,
    cwd,
    specSha,
    publishedSha,
    remoteBaseSha,
    cache: remoteCache,
  });
  if (!ctx.ok) return ctx;

  // Step 3 criss-cross branch (mergeBases.length > 1): clean-only merge-tree + ls-tree mode check.
  if (ctx.kind === "criss-cross") {
    if (!ctx.mergedTreeResult) {
      const mtRes = await safeGitRun(
        cmd,
        ["merge-tree", "--write-tree", specSha, ctx.fullRemoteBaseSha],
        cwd,
      );
      if (!mtRes || gitCheckFailed(mtRes)) {
        ctx.mergedTreeResult = {
          ok: false,
          reason: "git-error",
          detail: "сбой git merge-tree --write-tree при множественных merge-base",
        };
      } else if (mtRes.exitCode === 1) {
        ctx.mergedTreeResult = {
          ok: false,
          reason: "criss-cross-conflict",
          detail: "конфликт слияния при множественных merge-base (criss-cross merge)",
        };
      } else {
        const treeOid = (mtRes.stdout.split(/\r?\n/)[0] ?? "").trim().toLowerCase();
        if (!/^[0-9a-f]{40,64}$/.test(treeOid)) {
          ctx.mergedTreeResult = {
            ok: false,
            reason: "git-error",
            detail: "некорректный tree OID от git merge-tree --write-tree",
          };
        } else {
          ctx.mergedTreeResult = { ok: true, treeOid };
        }
      }
    }
    if (!ctx.mergedTreeResult.ok) return ctx.mergedTreeResult;

    const mergedEntryRes = await readGitTreeEntry(
      cmd,
      cwd,
      ctx.mergedTreeResult.treeOid,
      docPath,
    );
    if (!mergedEntryRes.ok) return mergedEntryRes;
    if (!mergedEntryRes.entry) {
      return {
        ok: false,
        reason: "criss-cross-conflict",
        detail: `документ ${docPath} отсутствует в чистом дереве criss-cross слияния`,
      };
    }
    if (!isRegularFileEntry(mergedEntryRes.entry)) {
      return {
        ok: false,
        reason: "invalid-file-mode",
        detail: `недопустимый режим объекта ${mergedEntryRes.entry.mode} в дереве criss-cross слияния для ${docPath}`,
      };
    }
    if (mergedEntryRes.entry.oid !== publishedOid) {
      return {
        ok: false,
        reason: "criss-cross-conflict",
        detail: `содержимое ${docPath} на ${publishedSha} не совпадает с чистым criss-cross слиянием`,
      };
    }
    return { ok: true, mode: "criss-cross-clean" };
  }

  // Step 4: single merge-base B.
  const { baseSha, fullRemoteBaseSha, fullSpecSha } = ctx;
  const targetDiff = await safeGitRun(
    cmd,
    ["diff", "--quiet", baseSha, fullRemoteBaseSha, "--", `:(literal)${docPath}`],
    cwd,
  );
  if (!targetDiff || gitCheckFailed(targetDiff)) {
    return {
      ok: false,
      reason: "git-error",
      detail: `сбой git diff между базой ${baseSha} и целевой веткой ${fullRemoteBaseSha} для ${docPath}`,
    };
  }
  if (targetDiff.exitCode === 0) {
    return {
      ok: false,
      reason: "target-unchanged",
      detail: `целевая ветка не изменяла ${docPath} после общей базы ${baseSha}`,
    };
  }

  const specInTarget = baseSha === fullSpecSha;

  const [baseEntryRes, specEntryRes, targetEntryRes] = await Promise.all([
    specInTarget ? Promise.resolve(null) : readGitTreeEntry(cmd, cwd, baseSha, docPath),
    readGitTreeEntry(cmd, cwd, specSha, docPath),
    readGitTreeEntry(cmd, cwd, fullRemoteBaseSha, docPath),
  ]);
  if (baseEntryRes && !baseEntryRes.ok) return baseEntryRes;
  if (!specEntryRes.ok) return specEntryRes;
  if (!targetEntryRes.ok) return targetEntryRes;

  const specEntry = specEntryRes.entry;
  const baseEntry = specInTarget ? specEntry : baseEntryRes!.entry;
  const targetEntry = targetEntryRes.entry;

  if (baseEntry && !isRegularFileEntry(baseEntry)) {
    return {
      ok: false,
      reason: "invalid-file-mode",
      detail: `недопустимый режим файла ${baseEntry.mode} на базе ${baseSha} для ${docPath}`,
    };
  }
  if (!specEntry || !isRegularFileEntry(specEntry)) {
    return {
      ok: false,
      reason: "invalid-file-mode",
      detail: specEntry
        ? `недопустимый режим файла ${specEntry.mode} на принятой редакции ${specSha} для ${docPath}`
        : `документ ${docPath} отсутствует в дереве принятой редакции ${specSha}`,
    };
  }
  if (targetEntry && !isRegularFileEntry(targetEntry)) {
    return {
      ok: false,
      reason: "invalid-file-mode",
      detail: `недопустимый режим файла ${targetEntry.mode} на целевой ветке ${fullRemoteBaseSha} для ${docPath}`,
    };
  }

  const baseOid = baseEntry?.oid ?? null;
  const specOid = specEntry.oid;
  const targetOid = targetEntry?.oid ?? null;

  // §44.1 п.7 / release §2 п.3a (r34.70 / r11.34, PLUG-563): режим «спека уже в цели».
  // При B === contract.specSha ветки target-only (для behavior_change), task-changes-dropped
  // и шаги 5–6 (git merge-file, правила ханков) не выполняются.
  if (specInTarget) {
    const modeRes = await verifyDocSpecInTarget({
      cmd,
      cwd,
      docPath,
      docKind: params.docKind ?? "spec",
      contractKind: params.contractKind ?? "behavior_change",
      specSha,
      fullSpecSha,
      publishedSha,
      publishedOid,
      specEntry,
      specOid,
      targetOid,
      acceptedBaseSha: params.acceptedBaseSha,
      acceptedRangeRecords: params.acceptedRangeRecords,
      specSection: params.specSection,
      allContractPaths: params.allContractPaths ?? [docPath],
      remoteCache,
    });
    logSpecInTargetOutcome(params.specInTargetLog, docPath, modeRes);
    return modeRes;
  }

  // §44.1 п.8.5 / release §2 п.3b (r34.71 / r11.35, PLUG-576): при B !== contract.specSha
  // проверяем участвующие принятые диапазоны до ветки target-only, task-changes-dropped и пп. 5–6.
  if ((params.contractKind ?? "behavior_change") === "behavior_change") {
    const effectiveLastBaseSha = resolveLastAcceptedBaseSha(
      params.acceptedRangeRecords,
      fullSpecSha,
      params.acceptedBaseSha,
    );
    const sel = await selectAcceptedRanges({
      cmd,
      cwd,
      baseShaB: baseSha,
      fullSpecSha,
      allContractPaths: params.allContractPaths ?? [docPath],
      records: params.acceptedRangeRecords,
      fallbackBaseSha: effectiveLastBaseSha,
      cache: remoteCache,
    });
    if (!sel.ok) return sel;
    if (sel.ranges.length > 0) {
      if (!targetOid) {
        for (const r of sel.ranges) {
          const pathDiff = await safeGitRun(
            cmd,
            [...PINNED_DIFF_QUIET_FLAGS, r.baseSha, r.endSha, "--", `:(literal)${docPath}`],
            cwd,
          );
          if (!pathDiff || gitCheckFailed(pathDiff)) {
            const errRes: ThreeWayDocVerifyResult = {
              ok: false,
              reason: "git-error",
              detail: `сбой git diff между ${r.baseSha} и ${r.endSha} для ${docPath}`,
            };
            logSpecInTargetRangesOutcome(params.specInTargetLog, docPath, "refused git-error");
            return errRes;
          }
          if (pathDiff.exitCode === 1) {
            const delRes: ThreeWayDocVerifyResult = {
              ok: false,
              reason: "modify-delete-conflict",
              detail: `целевая ветка удалила ${docPath}, который изменял принятый диапазон задачи`,
            };
            logSpecInTargetRangesOutcome(
              params.specInTargetLog,
              docPath,
              "refused modify-delete-conflict",
            );
            return delRes;
          }
        }
      } else {
        const rangeRes = await verifyAcceptedRangesIntegrity({
          cmd,
          cwd,
          docPath,
          baseShaB: baseSha,
          fullSpecSha,
          specSha,
          baseEntry,
          targetOid,
          ranges: sel.ranges,
        });
        if (!rangeRes.ok) {
          logSpecInTargetRangesOutcome(
            params.specInTargetLog,
            docPath,
            `refused ${rangeRes.reason}`,
          );
          return rangeRes;
        }
        logSpecInTargetRangesOutcome(
          params.specInTargetLog,
          docPath,
          "accepted-ranges-intact",
        );
      }
    }
  }

  if (!baseOid && targetOid) {
    return {
      ok: false,
      reason: "add-add-conflict",
      detail: `файл ${docPath} независимо создан и в задаче, и в целевой ветке (add/add конфликт)`,
    };
  }
  if (baseOid && !targetOid) {
    return {
      ok: false,
      reason: "modify-delete-conflict",
      detail: `целевая ветка удалила ${docPath}, но на публикуемом коммите файл изменён сверх принятой редакции`,
    };
  }
  if (!baseOid || !targetOid) {
    return {
      ok: false,
      reason: "target-unchanged",
      detail: `целевая ветка не содержит изменений ${docPath} относительно базы ${baseSha}`,
    };
  }

  // Foreign/unchanged document (baseOid === specOid): accept iff publishedOid === targetOid.
  if (baseOid === specOid) {
    if (publishedOid === targetOid) {
      return { ok: true, mode: "target-only" };
    }
    return {
      ok: false,
      reason: "target-mismatch",
      detail: `задача не меняла ${docPath}, но версия на ${publishedSha} не совпадает с целевой веткой`,
    };
  }

  // Task changed docPath, but published matches target verbatim (--theirs dropped task changes).
  if (publishedOid === targetOid) {
    return {
      ok: false,
      reason: "task-changes-dropped",
      detail: `версия ${docPath} на ${publishedSha} совпадает с целевой веткой и утрачивает принятые правки задачи`,
    };
  }

  // Step 5: check blob sizes (<= 4 MiB) and read contents.
  const oids: Array<{ label: string; oid: string }> = [
    { label: "base", oid: baseOid },
    { label: "spec", oid: specOid },
    { label: "target", oid: targetOid },
    { label: "published", oid: publishedOid },
  ];
  for (const item of oids) {
    const sizeRes = await safeGitRun(cmd, ["cat-file", "-s", item.oid], cwd);
    if (!sizeRes || sizeRes.timedOut || sizeRes.exitCode !== 0) {
      return {
        ok: false,
        reason: "git-error",
        detail: `сбой git cat-file -s для блоба ${item.label} (${item.oid})`,
      };
    }
    const size = Number.parseInt(sizeRes.stdout.trim(), 10);
    if (!Number.isFinite(size) || size < 0) {
      return {
        ok: false,
        reason: "git-error",
        detail: `некорректный размер блоба ${item.label} (${item.oid})`,
      };
    }
    if (size > MAX_THREE_WAY_BLOB_BYTES) {
      return {
        ok: false,
        reason: "binary-or-too-large",
        detail: `размер блоба ${item.label} (${size} Б) превышает предел ${MAX_THREE_WAY_BLOB_BYTES} Б`,
      };
    }
  }

  const blobTexts: Record<string, string> = {};
  for (const item of oids) {
    const blobRes = await safeGitRun(cmd, ["cat-file", "blob", item.oid], cwd);
    if (!blobRes || blobRes.timedOut || blobRes.exitCode !== 0) {
      return {
        ok: false,
        reason: "git-error",
        detail: `сбой чтения блоба ${item.label} (${item.oid})`,
      };
    }
    if (blobRes.stdout.includes("\0")) {
      return {
        ok: false,
        reason: "binary-or-too-large",
        detail: `обнаружен бинарный блоб (\\0) в ${item.label} для ${docPath}`,
      };
    }
    blobTexts[item.label] = blobRes.stdout;
  }

  const baseText = blobTexts.base;
  const specText = blobTexts.spec;
  const targetText = blobTexts.target;
  const publishedText = blobTexts.published;
  const markerSize = computeSafeMarkerSize(baseText, specText, targetText);

  let mergeRes: { exitCode: number; stdout: string; stderr: string; timedOut?: boolean } | null =
    null;
  let tmpDir: string | null = null;
  try {
    tmpDir = await mkdtemp(join(tmpdir(), "bb-orch-docs-gate-"));
    const specTmp = join(tmpDir, "spec");
    const baseTmp = join(tmpDir, "base");
    const targetTmp = join(tmpDir, "target");
    await Promise.all([
      writeFile(specTmp, specText, "utf8"),
      writeFile(baseTmp, baseText, "utf8"),
      writeFile(targetTmp, targetText, "utf8"),
    ]);
    mergeRes = await safeGitRun(
      cmd,
      [
        "merge-file",
        "--diff3",
        `--marker-size=${markerSize}`,
        "-p",
        "-L",
        "__ORCH_SPEC__",
        "-L",
        "__ORCH_BASE__",
        "-L",
        "__ORCH_TARGET__",
        specTmp,
        baseTmp,
        targetTmp,
      ],
      cwd,
    );
  } catch (err) {
    return {
      ok: false,
      reason: "git-error",
      detail: `ошибка подготовки временных файлов для git merge-file: ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    if (tmpDir) {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  if (
    !mergeRes ||
    mergeRes.timedOut ||
    mergeRes.exitCode < 0 ||
    mergeRes.exitCode > 127 ||
    (mergeRes.exitCode === 127 && mergeRes.stdout.length === 0)
  ) {
    return {
      ok: false,
      reason: "git-error",
      detail: `сбой git merge-file для ${docPath} (exitCode=${mergeRes?.exitCode ?? "null"})`,
    };
  }

  if (mergeRes.exitCode === 0) {
    if (mergeRes.stdout === publishedText) {
      return { ok: true, mode: "clean-merge" };
    }
    const mismatch = findFirstLineMismatch(mergeRes.stdout, publishedText);
    return {
      ok: false,
      reason: "unexplained-clean-region",
      detail: "содержимое документа отличается от чистого трёхстороннего слияния",
      lineRange: mismatch.lineRange,
      sampleLines: mismatch.sampleLines,
    };
  }

  // 1 <= exitCode <= 127 (with non-empty stdout when exitCode === 127).
  const parsed = parseDiff3MergeOutput(mergeRes.stdout, markerSize);
  if (!parsed.ok || parsed.hunks.length === 0) {
    return {
      ok: false,
      reason: "git-error",
      detail: parsed.ok
        ? `git merge-file вернул код ${mergeRes.exitCode}, но маркеры конфликта отсутствуют`
        : parsed.detail,
    };
  }
  if (
    mergeRes.exitCode > MAX_THREE_WAY_CONFLICT_HUNKS ||
    parsed.hunks.length > MAX_THREE_WAY_CONFLICT_HUNKS
  ) {
    return {
      ok: false,
      reason: "too-many-conflicts",
      detail: `число конфликтных ханков (${Math.max(mergeRes.exitCode, parsed.hunks.length)}) превышает предел ${MAX_THREE_WAY_CONFLICT_HUNKS}`,
    };
  }
  if (mergeRes.exitCode < 127 && parsed.hunks.length !== mergeRes.exitCode) {
    return {
      ok: false,
      reason: "git-error",
      detail: `число разобранных ханков (${parsed.hunks.length}) не совпадает с кодом выхода git merge-file (${mergeRes.exitCode})`,
    };
  }

  return verifyConflictResolution({
    parsed,
    publishedText,
    baseEndsWithNewline: baseText.endsWith("\n"),
    specEndsWithNewline: specText.endsWith("\n"),
    targetEndsWithNewline: targetText.endsWith("\n"),
    baseText,
    specText,
    targetText,
  });
}

/**
 * orchestrator-release §2 / §9 (r11.22, PLUG-494; r11.30, PLUG-555):
 * Единая процедура сверки одного документа договора (`specFiles` или `adrFiles`)
 * на точном `publishedSha` (существование/режим, быстрый путь, трёхсторонняя сверка).
 */
export async function verifyReleaseDocumentAtPublishedSha(params: {
  cmd: CmdRunner;
  cwd: string;
  docPath: string;
  docKind: "spec" | "adr";
  contractKind: "behavior_change" | "bugfix";
  specSha: string;
  publishedSha: string;
  remoteBaseSha?: string | null;
  allPeerPaths: string[];
  remoteCache?: ThreeWayRemoteCache;
  acceptedBaseSha?: string | null;
  acceptedRangeRecords?: ReadonlyArray<AcceptedRangeRecord>;
  specSection?: string;
  allContractPaths?: string[];
  specInTargetLog?: SpecInTargetLogContext;
}): Promise<ThreeWayDocVerifyResult & { deleted?: boolean }> {
  const {
    cmd,
    cwd,
    docPath,
    docKind,
    contractKind,
    specSha,
    publishedSha,
    remoteBaseSha,
    allPeerPaths,
    remoteCache,
    acceptedBaseSha,
    acceptedRangeRecords,
    specSection,
    allContractPaths,
    specInTargetLog,
  } = params;

  // Step 1: check existence & file mode on publishedSha via git ls-tree -z.
  const pubEntryRes = await readGitTreeEntry(cmd, cwd, publishedSha, docPath);
  if (!pubEntryRes.ok) return pubEntryRes;

  const pubEntry = pubEntryRes.entry;
  if (!pubEntry) {
    // Narrow exception for a foreign document polluted into contract and deleted on origin/<target>.
    if (contractKind === "behavior_change" && remoteBaseSha && remoteBaseSha.trim()) {
      const ctx = await resolveThreeWayRemoteContext({
        cmd,
        cwd,
        specSha,
        publishedSha,
        remoteBaseSha,
        cache: remoteCache,
      });
      if (!ctx.ok) {
        if (ctx.reason === "git-error") return ctx;
        return {
          ok: false,
          reason: ctx.reason,
          detail: ctx.detail,
          deleted: true,
        };
      }
      if (ctx.kind === "single") {
        const specInTarget = ctx.baseSha === ctx.fullSpecSha;
        const [baseEntryRes, specEntryRes, targetEntryRes] = await Promise.all([
          specInTarget ? Promise.resolve(null) : readGitTreeEntry(cmd, cwd, ctx.baseSha, docPath),
          readGitTreeEntry(cmd, cwd, specSha, docPath),
          readGitTreeEntry(cmd, cwd, ctx.fullRemoteBaseSha, docPath),
        ]);
        if (baseEntryRes && !baseEntryRes.ok) return baseEntryRes;
        if (!specEntryRes.ok) return specEntryRes;
        if (!targetEntryRes.ok) return targetEntryRes;

        const specEntry = specEntryRes.entry;
        const baseEntry = specInTarget ? specEntry : baseEntryRes!.entry;
        const targetEntry = targetEntryRes.entry;

        if (
          (baseEntry && !isRegularFileEntry(baseEntry)) ||
          (specEntry && !isRegularFileEntry(specEntry)) ||
          (targetEntry && !isRegularFileEntry(targetEntry))
        ) {
          return {
            ok: false,
            reason: "invalid-file-mode",
            detail: `недопустимый режим объекта при проверке удаления ${docPath}`,
          };
        }

        const effectiveLastBaseSha = resolveLastAcceptedBaseSha(
          acceptedRangeRecords,
          ctx.fullSpecSha,
          acceptedBaseSha,
        );
        const contractPathsForRanges = allContractPaths ?? allPeerPaths;

        if (specInTarget) {
          // §44.1 пп. 7.6, 8.5 / release §2 п.1 (r34.71, PLUG-576): последний диапазон пригоден
          // и дифф b_i -> e_i по пути пуст у всех участвующих диапазонов.
          let res: ThreeWayDocVerifyResult & { deleted?: boolean } = {
            ok: false,
            reason: "modify-delete-conflict",
            detail: `документ ${docPath} отсутствует на публикуемом коммите ${publishedSha}`,
            deleted: true,
          };
          if (baseEntry !== null && specEntry !== null && targetEntry === null) {
            const ab = await resolveAcceptedBase({
              cmd,
              cwd,
              acceptedBaseSha: effectiveLastBaseSha,
              specSha: ctx.fullSpecSha,
              paths: contractPathsForRanges,
              cache: remoteCache,
            });
            if (!ab.ok) {
              if (ab.code === "git-error") {
                res = {
                  ok: false,
                  reason: "git-error",
                  detail: `сбой проверки пригодности базы принятого диапазона (${ab.raw ?? "нет"})`,
                };
              }
            } else {
              const sel = await selectAcceptedRanges({
                cmd,
                cwd,
                baseShaB: ctx.baseSha,
                fullSpecSha: ctx.fullSpecSha,
                allContractPaths: contractPathsForRanges,
                records: acceptedRangeRecords,
                fallbackBaseSha: effectiveLastBaseSha,
                cache: remoteCache,
              });
              if (!sel.ok) {
                res = sel;
              } else {
                let pathUntouched = true;
                for (const r of sel.ranges) {
                  const pathDiff = await safeGitRun(
                    cmd,
                    [...PINNED_DIFF_QUIET_FLAGS, r.baseSha, r.endSha, "--", `:(literal)${docPath}`],
                    cwd,
                  );
                  if (!pathDiff || gitCheckFailed(pathDiff)) {
                    res = {
                      ok: false,
                      reason: "git-error",
                      detail: `сбой git diff между ${r.baseSha} и ${r.endSha} для ${docPath}`,
                    };
                    pathUntouched = false;
                    break;
                  }
                  if (pathDiff.exitCode !== 0) {
                    pathUntouched = false;
                    break;
                  }
                }
                if (pathUntouched) {
                  if (docKind === "adr") {
                    res = { ok: true, mode: "target-deleted-foreign" };
                  } else {
                    for (const peer of allPeerPaths) {
                      if (peer === docPath) continue;
                      const peerRes = await readGitTreeEntry(cmd, cwd, publishedSha, peer);
                      if (!peerRes.ok) {
                        res = peerRes;
                        break;
                      }
                      if (peerRes.entry && isRegularFileEntry(peerRes.entry)) {
                        res = { ok: true, mode: "target-deleted-foreign" };
                        break;
                      }
                    }
                  }
                }
              }
            }
          }
          logSpecInTargetOutcome(specInTargetLog, docPath, res);
          return res;
        }

        // B !== contract.specSha: select accepted ranges in step 1 (release §2 п.1, §44.1 п.8.5).
        const sel = await selectAcceptedRanges({
          cmd,
          cwd,
          baseShaB: ctx.baseSha,
          fullSpecSha: ctx.fullSpecSha,
          allContractPaths: contractPathsForRanges,
          records: acceptedRangeRecords,
          fallbackBaseSha: effectiveLastBaseSha,
          cache: remoteCache,
        });
        if (!sel.ok) return sel;

        if (
          baseEntry !== null &&
          specEntry !== null &&
          baseEntry.oid === specEntry.oid &&
          targetEntry === null
        ) {
          let pathUntouched = true;
          for (const r of sel.ranges) {
            const pathDiff = await safeGitRun(
              cmd,
              [...PINNED_DIFF_QUIET_FLAGS, r.baseSha, r.endSha, "--", `:(literal)${docPath}`],
              cwd,
            );
            if (!pathDiff || gitCheckFailed(pathDiff)) {
              logSpecInTargetRangesOutcome(specInTargetLog, docPath, "refused git-error");
              return {
                ok: false,
                reason: "git-error",
                detail: `сбой git diff между ${r.baseSha} и ${r.endSha} для ${docPath}`,
              };
            }
            if (pathDiff.exitCode !== 0) {
              pathUntouched = false;
              break;
            }
          }
          if (pathUntouched && sel.ranges.length > 0) {
            // §44.1 п.8.5 (PLUG-576): строка журнала при B ≠ contract.specSha, если участвовал
            // хотя бы один диапазон; дальнейший исход этой строкой не пишется.
            logSpecInTargetRangesOutcome(specInTargetLog, docPath, "accepted-ranges-intact");
          }
          if (!pathUntouched) {
            logSpecInTargetRangesOutcome(
              specInTargetLog,
              docPath,
              "refused modify-delete-conflict",
            );
            return {
              ok: false,
              reason: "modify-delete-conflict",
              detail: `документ ${docPath} отсутствует на публикуемом коммите ${publishedSha}`,
              deleted: true,
            };
          }
          if (docKind === "adr") {
            return { ok: true, mode: "target-deleted-foreign" };
          }
          // For specFiles: at least one other file in specFiles must still exist as a regular file on publishedSha.
          for (const peer of allPeerPaths) {
            if (peer === docPath) continue;
            const peerRes = await readGitTreeEntry(cmd, cwd, publishedSha, peer);
            if (!peerRes.ok) return peerRes;
            if (peerRes.entry && isRegularFileEntry(peerRes.entry)) {
              return { ok: true, mode: "target-deleted-foreign" };
            }
          }
        }
      }
    }
    return {
      ok: false,
      reason: "modify-delete-conflict",
      detail: `документ ${docPath} отсутствует на публикуемом коммите ${publishedSha}`,
      deleted: true,
    };
  }

  if (!isRegularFileEntry(pubEntry)) {
    return {
      ok: false,
      reason: "invalid-file-mode",
      detail: `объект ${docPath} на ${publishedSha} имеет недопустимый режим ${pubEntry.mode} (${pubEntry.type})`,
    };
  }

  // Step 2: fast path (byte-identical between specSha and publishedSha).
  const diffRes = await safeGitRun(
    cmd,
    ["diff", "--quiet", specSha, publishedSha, "--", `:(literal)${docPath}`],
    cwd,
  );
  if (!diffRes || gitCheckFailed(diffRes)) {
    return {
      ok: false,
      reason: "git-error",
      detail: `сбой git diff --quiet для ${docPath}`,
    };
  }
  if (diffRes.exitCode === 0) {
    return { ok: true, mode: "fast-path" };
  }

  // Steps 3–6: three-way reconciliation against target branch remoteBaseSha.
  return reconcileReleaseDocThreeWay({
    cmd,
    cwd,
    docPath,
    specSha,
    publishedSha,
    publishedOid: pubEntry.oid,
    remoteBaseSha,
    remoteCache,
    docKind,
    contractKind,
    acceptedBaseSha,
    acceptedRangeRecords,
    specSection,
    allContractPaths: allContractPaths ?? allPeerPaths,
    specInTargetLog,
  });
}

/** §44 (PLUG-555): алиас единой процедуры трёхсторонней сверки документа. */
export const verifyDocumentThreeWay = verifyReleaseDocumentAtPublishedSha;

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

    const adrFiles = splitDocPaths(contract.adrPath);
    const allContractPaths = Array.from(new Set([...specFiles, ...adrFiles]));
    const remoteCache: ThreeWayRemoteCache = {};
    if (isBugfix && contract.specSection?.trim() && input.remoteBaseSha?.trim()) {
      remoteCache.sectionFile = await resolveBugfixSectionFiles(
        cmd,
        cwd,
        contract.specSha,
        specFiles,
        contract.specSection,
      );
    }
    const docsGateLog: SpecInTargetLogContext | undefined = input.log
      ? { kind: "docs-gate", taskKey: input.taskKey, log: input.log }
      : undefined;
    const docsAcceptedRangeRecords = !isBugfix
      ? readTaskAcceptedRangeRecords(input.store, input.taskKey)
      : undefined;
    const docsLastAcceptedBaseSha = !isBugfix
      ? resolveLastAcceptedBaseSha(
          docsAcceptedRangeRecords,
          contract.specSha,
          contract.preparedBaseSha,
        )
      : contract.preparedBaseSha;

    for (const sp of specFiles) {
      const checkRes = await verifyReleaseDocumentAtPublishedSha({
        cmd,
        cwd,
        docPath: sp,
        docKind: "spec",
        contractKind: contract.kind,
        specSha: contract.specSha,
        publishedSha: input.publishedSha,
        remoteBaseSha: input.remoteBaseSha,
        allPeerPaths: specFiles,
        allContractPaths,
        acceptedBaseSha: docsLastAcceptedBaseSha,
        acceptedRangeRecords: docsAcceptedRangeRecords,
        specSection: contract.specSection,
        remoteCache,
        specInTargetLog: docsGateLog,
      });
      if (!checkRes.ok) {
        if (checkRes.deleted) {
          throw new OrchestratorError(
            "spec-gate-violation",
            `spec-gate-violation: спецификация ${sp} была удалена при сведении ветки релиза ${input.taskKey} (${formatThreeWayRejectDiagnostic(checkRes)})`,
          );
        }
        throw await releaseSpecDriftError(
          input,
          contract,
          `spec-gate-violation: спецификация ${sp} была изменена при сведении ветки релиза ${input.taskKey} без нового согласования`,
          checkRes,
        );
      }
    }

    for (const ap of adrFiles) {
      const checkRes = await verifyReleaseDocumentAtPublishedSha({
        cmd,
        cwd,
        docPath: ap,
        docKind: "adr",
        contractKind: contract.kind,
        specSha: contract.specSha,
        publishedSha: input.publishedSha,
        remoteBaseSha: input.remoteBaseSha,
        allPeerPaths: adrFiles,
        allContractPaths,
        acceptedBaseSha: docsLastAcceptedBaseSha,
        acceptedRangeRecords: docsAcceptedRangeRecords,
        specSection: contract.specSection,
        remoteCache,
        specInTargetLog: docsGateLog,
      });
      if (!checkRes.ok) {
        if (checkRes.deleted) {
          throw new OrchestratorError(
            "spec-gate-violation",
            `spec-gate-violation: файл ADR ${ap} был удален при сведении ветки релиза ${input.taskKey} (${formatThreeWayRejectDiagnostic(checkRes)})`,
          );
        }
        throw await releaseSpecDriftError(
          input,
          contract,
          `spec-gate-violation: файл ADR ${ap} был изменен при сведении ветки релиза ${input.taskKey} без нового согласования`,
          checkRes,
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

import type { CmdRunner } from "./cmd.js";
import type { DelegationStore, TaskQueueRow } from "./store.js";
import type { Policy } from "./policy.js";
import { isSpecLevel } from "./policy.js";
import {
  findVerifiedCodeTip,
  inspectSpecReviewRange,
  isAdmissibleAmendBase,
  isRealResultSha,
  resolveSpecAmendBaselineSha,
} from "./spec-gate.js";

export type SpecAmendRecoveryOutcome =
  | "already-valid"
  | "recovered"
  | "reset"
  | "not-active"
  | "code-tip-selected";

export type SpecAmendRecoveryResult =
  | {
      ok: true;
      outcome: SpecAmendRecoveryOutcome;
      preSpecAmendSha?: string;
      task: TaskQueueRow;
      nextCommand?: string;
      nextStep: string;
      written?: boolean;
    }
  | {
      ok: false;
      reason: "git-error" | "spec-amend-code-tip-ambiguous" | "code-tip-invalid" | "invalid-status";
      candidates?: string[];
      nextCommand?: string;
      nextStep: string;
    };

export interface SpecAmendRecoveryDeps {
  store: DelegationStore;
  cmd: CmdRunner;
  repoRoot: string;
  policy?: Policy | null;
  mode?: "off" | "shadow" | "strict";
  now?: () => number;
}

function parsePayload(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function clearSpecAmendCycleFields(payload: Record<string, unknown>): void {
  for (const key of [
    "pre_spec_amend_sha", "previous_spec_sha", "spec_amend_origin",
    "spec_amend_from_node", "spec_amend_started_at", "spec_amend_design_pass",
  ]) delete payload[key];
}

function appendSpecAmendHistory(payload: Record<string, unknown>, entry: Record<string, unknown>): void {
  const old = Array.isArray(payload.spec_amend_history) ? payload.spec_amend_history : [];
  payload.spec_amend_history = [...old.slice(-9), entry];
}

function deleteRecoveryDiagnostics(payload: Record<string, unknown>): void {
  for (const key of [
    "spec_review_verdict", "spec_review_blockers", "spec_gate_error", "spec_gate_hint",
  ]) delete payload[key];
}

function statusOnlyStep(task: TaskQueueRow): string {
  const blocked = task.status === "blocked" ? "; blocked — resume владельца" : "";
  return `цикл правки не открыт, восстанавливать нечего; узел ${task.node}/${task.status}${blocked}; bb orchestrator status ${task.task_key}`;
}

function normalRecoveredStep(task: TaskQueueRow): string {
  const blocked = task.status === "blocked" ? "; blocked — resume владельца" : "";
  return `база цикла восстановлена; узел ${task.node}/${task.status} продолжает штатный порядок${blocked}; bb orchestrator status ${task.task_key}`;
}

function resetFallbackStep(task: TaskQueueRow): string {
  const blocked = task.status === "blocked" ? "; blocked — resume владельца" : "";
  return `ошибочный цикл правки сброшен; узел ${task.node}/${task.status} продолжает штатный порядок${blocked}; bb orchestrator status ${task.task_key}`;
}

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

function newestSpecWriterSha(
  deps: SpecAmendRecoveryDeps,
  task: TaskQueueRow,
  preSha: string,
): string | null {
  const payload = parsePayload(task.payload);
  const startedAt = typeof payload.spec_amend_started_at === "number" ? payload.spec_amend_started_at : 0;
  const rows = deps.store.delegationsByTask(task.task_key)
    .filter((row) =>
      row.status === "done" &&
      isSpecLevel(deps.policy, row.level) &&
      (row.created_at ?? 0) >= startedAt &&
      typeof row.result_sha === "string" &&
      /^[0-9a-f]{40}$/i.test(row.result_sha) &&
      row.result_sha !== preSha,
    )
    .sort((a, b) => {
      const ta = a.finished_at ?? a.updated_at ?? 0;
      const tb = b.finished_at ?? b.updated_at ?? 0;
      if (tb !== ta) return tb - ta;
      return b.id - a.id;
    });
  return rows[0]?.result_sha ?? null;
}

/** PLUG-480 §31.9 п.5: deterministic next operator step after recovery. */
export async function specAmendNextStep(
  deps: SpecAmendRecoveryDeps,
  task: TaskQueueRow,
  outcome: SpecAmendRecoveryOutcome,
  preSha?: string | null,
  codeTip?: string | null,
): Promise<{ nextCommand?: string; nextStep: string }> {
  const key = task.task_key;
  const mode = deps.mode ?? "shadow";
  if (outcome === "not-active") {
    return { nextStep: statusOnlyStep(task) };
  }
  if (outcome === "code-tip-selected") {
    if (mode === "shadow") {
      return {
        nextCommand: `bb orchestrator delegate ${key} --level spec --from ${codeTip}`,
        nextStep: "выбранная кодовая вершина записана; перепиши спецификацию от неё",
      };
    }
    if (
      ["code", "checks", "review", "design_check"].includes(task.node) &&
      (task.status === "running" || task.status === "stalled")
    ) {
      return {
        nextCommand: `bb orchestrator reject ${key} --target spec --reason spec-amend-code-tip-selected`,
        nextStep: `выбранная кодовая вершина записана; верни задачу в spec, затем выполни bb orchestrator delegate ${key} --level spec --from ${codeTip}`,
      };
    }
    return { nextStep: normalRecoveredStep(task) };
  }
  if (outcome === "reset") {
    if (mode === "shadow" || (task.node === "spec" && task.status === "running")) {
      return {
        nextCommand: `bb orchestrator delegate ${key} --level spec`,
        nextStep: "ошибочный цикл правки сброшен; продолжи спецификацию докодовым порядком без --from",
      };
    }
    if (mode === "strict" && task.node === "spec_review" && task.status === "running") {
      return {
        nextCommand: "bb orchestrator run-queue",
        nextStep: "ошибочный цикл правки сброшен; конвейер продолжит докодовый порядок",
      };
    }
    return { nextStep: resetFallbackStep(task) };
  }

  const pre = preSha ?? null;
  if (!pre) return { nextStep: normalRecoveredStep(task) };
  const s2 = newestSpecWriterSha(deps, task, pre);
  let usableS2: string | null = null;
  if (s2) {
    const ancestor = await gitIsAncestor(deps.cmd, deps.repoRoot, pre, s2);
    if (ancestor === "yes") {
      const range = await inspectSpecReviewRange(deps.cmd, deps.repoRoot, pre, s2);
      if (range.ok) usableS2 = s2;
    }
  }

  if (mode === "shadow") {
    if (usableS2) {
      return {
        nextCommand: `bb orchestrator delegate ${key} --level review --kind spec_review --base-sha ${pre} --from ${usableS2}`,
        nextStep: "база цикла восстановлена; проверь чистый документационный диапазон правки",
      };
    }
    return {
      nextCommand: `bb orchestrator delegate ${key} --level spec --from ${pre}`,
      nextStep: "база цикла восстановлена; перепиши спецификацию от доказанной кодовой вершины",
    };
  }

  if (task.node === "spec" && task.status === "running") {
    if (usableS2) {
      return {
        nextCommand: "bb orchestrator run-queue",
        nextStep: "база цикла восстановлена; конвейер примет результат писателя против восстановленной базы",
      };
    }
    return {
      nextCommand: `bb orchestrator delegate ${key} --level spec --from ${pre}`,
      nextStep: "база цикла восстановлена; перепиши спецификацию от доказанной кодовой вершины",
    };
  }
  if (task.node === "spec_review") {
    if (usableS2 && task.status === "running") {
      return {
        nextCommand: "bb orchestrator run-queue",
        nextStep: "база цикла восстановлена; конвейер продолжит проверку правки",
      };
    }
    if (!usableS2 && (task.status === "running" || task.status === "stalled")) {
      return {
        nextCommand: `bb orchestrator reject ${key} --target spec --reason spec-amend-base-recovered`,
        nextStep: `база цикла восстановлена, но результат писателя не является чистым docs-потомком; после возврата выполни bb orchestrator delegate ${key} --level spec --from ${pre}`,
      };
    }
    return { nextStep: normalRecoveredStep(task) };
  }
  return { nextStep: normalRecoveredStep(task) };
}

function ambiguousNextStep(taskKey: string, candidates: string[]): string {
  const commands = candidates
    .map((sha) => `bb orchestrator recover-spec-amend ${taskKey} --code-tip ${sha}`)
    .join("; ");
  return `расходящиеся кодовые вершины: ${candidates.join(", ")}; выбери проверенную вершину командой ${commands}`;
}

/** PLUG-480 §31.9 п.4: deterministic non-destructive repair of an open amendment cycle. */
export async function recoverSpecAmendState(
  deps: SpecAmendRecoveryDeps,
  task: TaskQueueRow,
  opts: { actor: string; codeTip?: string; dryRun?: boolean },
): Promise<SpecAmendRecoveryResult> {
  const now = deps.now ? deps.now() : Date.now();
  const payload = parsePayload(task.payload);
  const pre = typeof payload.pre_spec_amend_sha === "string" ? payload.pre_spec_amend_sha : null;
  let baseline = resolveSpecAmendBaselineSha(deps.store, task);

  // §31.9 п.4.1: without an open cycle there is nothing to repair.  In
  // particular, opening a new post-code amendment must not be blocked by
  // unrelated candidate verification before `pre` exists.
  if (!pre && opts.codeTip === undefined) {
    return {
      ok: true,
      outcome: "not-active",
      task,
      nextStep: statusOnlyStep(task),
    };
  }

  // When checking an already-open amendment cycle, task_spec_contracts.spec_sha
  // (after spec_review OK materialization before spec_review -> code) or
  // task.spec_sha (after spec node writes an in-cycle draft with no prior
  // contract) can already sit on top of `pre`.  Pass the pre-amendment baseline
  // S1 via findVerifiedCodeTip's explicit baselineSha option so `pre` is not
  // falsely discarded as an ancestor of the revision built on top of it.
  if (pre && baseline && baseline !== pre) {
    const contractRaw = deps.store.getSpecContract(task.task_key)?.spec_sha;
    const contractSha = typeof contractRaw === "string" && isRealResultSha(contractRaw) ? contractRaw : null;
    const prevRaw = payload.previous_spec_sha;
    const prevSha = typeof prevRaw === "string" && isRealResultSha(prevRaw) ? prevRaw : null;
    const materializedOnTop = contractSha === baseline && prevSha !== null && prevSha !== baseline;
    const draftWithoutContract = !contractSha && !prevSha;
    if ((materializedOnTop || draftWithoutContract) && isRealResultSha(pre)) {
      const preExists = await gitCommitExists(deps.cmd, deps.repoRoot, pre);
      if (preExists === "error") {
        return {
          ok: false,
          reason: "git-error",
          nextCommand: `bb orchestrator recover-spec-amend ${task.task_key}`,
          nextStep: "временная ошибка git; состояние не изменено, повтори восстановление",
        };
      }
      if (preExists === "yes") {
        const preIsAncestorOfBaseline = await gitIsAncestor(deps.cmd, deps.repoRoot, pre, baseline);
        if (preIsAncestorOfBaseline === "error") {
          return {
            ok: false,
            reason: "git-error",
            nextCommand: `bb orchestrator recover-spec-amend ${task.task_key}`,
            nextStep: "временная ошибка git; состояние не изменено, повтори восстановление",
          };
        }
        if (preIsAncestorOfBaseline === "yes") {
          baseline = materializedOnTop ? prevSha : null;
        }
      }
    }
  }

  const tip = await findVerifiedCodeTip(deps.store, deps.cmd, deps.repoRoot, task, deps.policy, { baselineSha: baseline });
  if (!tip.ok) {
    if (tip.reason === "git-error") {
      return {
        ok: false,
        reason: "git-error",
        nextCommand: `bb orchestrator recover-spec-amend ${task.task_key}`,
        nextStep: "временная ошибка git; состояние не изменено, повтори восстановление",
      };
    }
    if (!opts.codeTip) {
      return {
        ok: false,
        reason: "spec-amend-code-tip-ambiguous",
        candidates: tip.candidates,
        nextStep: ambiguousNextStep(task.task_key, tip.candidates),
      };
    }
    if (!tip.candidates.includes(opts.codeTip)) {
      return {
        ok: false,
        reason: "code-tip-invalid",
        candidates: tip.candidates,
        nextStep: `--code-tip обязан быть одним из кандидатов: ${tip.candidates.join(", ")}`,
      };
    }
  } else if (opts.codeTip !== undefined) {
    return {
      ok: false,
      reason: "code-tip-invalid",
      ...(tip.candidates.length > 0 ? { candidates: tip.candidates } : {}),
      nextStep: "--code-tip допускается только при расходящихся кодовых вершинах (ambiguous); расхождения нет, состояние не изменено",
    };
  }

  let selectedTip: string | null = null;
  let selectionRejected: string[] = [];
  if (!tip.ok && opts.codeTip) {
    selectedTip = opts.codeTip;
    selectionRejected = tip.candidates.filter((sha) => sha !== opts.codeTip);
  }
  const effectiveCodeSha = selectedTip ?? (tip.ok ? tip.sha : null);

  let outcome: SpecAmendRecoveryOutcome = "already-valid";
  let invalidReason: string | null = null;
  let effectivePre = pre;
  if (pre) {
    if (effectiveCodeSha) {
      const admissible = await isAdmissibleAmendBase(
        deps.store,
        deps.cmd,
        deps.repoRoot,
        task,
        deps.policy,
        pre,
        { baselineSha: baseline, codeTip: effectiveCodeSha },
      );
      if (!admissible.ok) {
        if (admissible.reason === "git-error") {
          return {
            ok: false,
            reason: "git-error",
            nextCommand: `bb orchestrator recover-spec-amend ${task.task_key}`,
            nextStep: "ошибка git при проверке базы цикла; состояние не изменено, повтори восстановление",
          };
        }
        return {
          ok: false,
          reason: "spec-amend-code-tip-ambiguous",
          candidates: admissible.candidates ?? [],
          nextStep: ambiguousNextStep(task.task_key, admissible.candidates ?? []),
        };
      }
      if (!admissible.admissible) {
        outcome = "recovered";
        invalidReason = admissible.reason;
        effectivePre = effectiveCodeSha;
      }
    } else {
      const exists = await gitCommitExists(deps.cmd, deps.repoRoot, pre);
      if (exists === "error") {
        return {
          ok: false,
          reason: "git-error",
          nextCommand: `bb orchestrator recover-spec-amend ${task.task_key}`,
          nextStep: "ошибка git при проверке базы цикла; состояние не изменено, повтори восстановление",
        };
      }
      let legacyValid = exists === "yes";
      if (legacyValid && baseline) {
        const ancestor = await gitIsAncestor(deps.cmd, deps.repoRoot, baseline, pre);
        if (ancestor === "error") {
          return {
            ok: false,
            reason: "git-error",
            nextCommand: `bb orchestrator recover-spec-amend ${task.task_key}`,
            nextStep: "ошибка git при проверке базы цикла; состояние не изменено, повтори восстановление",
          };
        }
        legacyValid = ancestor === "yes";
      }
      if (!legacyValid) {
        outcome = "reset";
        effectivePre = null;
      }
    }
  } else if (selectedTip) {
    outcome = "code-tip-selected";
  }

  const step = await specAmendNextStep(
    deps,
    task,
    outcome,
    effectivePre,
    selectedTip ?? effectiveCodeSha,
  );
  if (opts.dryRun) {
    return {
      ok: true,
      outcome,
      preSpecAmendSha: effectivePre ?? undefined,
      task,
      nextCommand: step.nextCommand,
      nextStep: step.nextStep,
      written: false,
    };
  }
  if (outcome === "already-valid" && !selectedTip) {
    return {
      ok: true,
      outcome,
      preSpecAmendSha: pre ?? undefined,
      task,
      nextCommand: step.nextCommand,
      nextStep: step.nextStep,
      written: false,
    };
  }

  const nextPayload: Record<string, unknown> = { ...payload };
  if (selectedTip) {
    nextPayload.spec_amend_code_tip = {
      sha: selectedTip,
      rejected: selectionRejected,
      chosen_by: opts.actor,
      at: now,
    };
  }

  let reason = "spec-amend-code-tip-selected";
  let transitionPayload: Record<string, unknown> = {
    event: "spec_amend_code_tip_selected",
    code_tip: selectedTip,
    validation_outcome: outcome,
  };
  const updates: Partial<TaskQueueRow> = {
    payload: "",
    entered_at: task.entered_at,
  };
  if ((selectedTip || outcome === "recovered") && !isRealResultSha(task.result_sha) && effectiveCodeSha) {
    updates.result_sha = effectiveCodeSha;
  }

  if (outcome === "recovered" && effectiveCodeSha) {
    nextPayload.pre_spec_amend_sha = effectiveCodeSha;
    if (!nextPayload.previous_spec_sha && baseline) nextPayload.previous_spec_sha = baseline;
    deleteRecoveryDiagnostics(nextPayload);
    appendSpecAmendHistory(nextPayload, {
      pre_sha: effectiveCodeSha,
      replaced_invalid_pre_sha: pre,
      previous_spec_sha: nextPayload.previous_spec_sha ?? null,
      spec_sha: null,
      at: now,
      outcome: "recovered",
      actor: opts.actor,
    });
    if (!selectedTip) reason = "spec-amend-base-recovered";
    transitionPayload = {
      ...transitionPayload,
      ...(selectedTip
        ? { recovery_event: "spec_amend_recovered" }
        : { event: "spec_amend_recovered" }),
      invalid_pre_spec_amend_sha: pre,
      recovered_pre_spec_amend_sha: effectiveCodeSha,
      previous_spec_sha: nextPayload.previous_spec_sha ?? null,
      invalid_reason: invalidReason,
    };
  } else if (outcome === "reset") {
    appendSpecAmendHistory(nextPayload, {
      pre_sha: pre,
      previous_spec_sha: nextPayload.previous_spec_sha ?? null,
      spec_sha: null,
      at: now,
      outcome: "reset",
      reason: invalidReason ?? "invalid-without-code-tip",
      actor: opts.actor,
    });
    clearSpecAmendCycleFields(nextPayload);
    deleteRecoveryDiagnostics(nextPayload);
    reason = "spec-amend-cycle-reset";
    transitionPayload = {
      event: "spec_amend_cycle_reset",
      invalid_pre_spec_amend_sha: pre,
      previous_spec_sha: payload.previous_spec_sha ?? null,
    };
  }

  updates.payload = JSON.stringify(nextPayload);
  const tr = deps.store.transitionTask({
    taskKey: task.task_key,
    expectedNode: task.node,
    expectedStatus: task.status,
    toNode: task.node,
    toStatus: task.status,
    actor: opts.actor,
    reason,
    updates,
    transitionPayload: JSON.stringify(transitionPayload),
    timeoutSeconds: 0,
  }, now);
  if (!tr.ok || !tr.task) {
    return {
      ok: false,
      reason: "invalid-status",
      nextCommand: `bb orchestrator recover-spec-amend ${task.task_key}`,
      nextStep: "CAS-конфликт состояния задачи; повтори восстановление по свежему состоянию",
    };
  }
  return {
    ok: true,
    outcome,
    preSpecAmendSha: effectivePre ?? undefined,
    task: tr.task,
    nextCommand: step.nextCommand,
    nextStep: step.nextStep,
    written: true,
  };
}

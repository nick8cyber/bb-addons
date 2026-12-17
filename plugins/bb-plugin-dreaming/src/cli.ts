import type { PluginCliCommandInfo, PluginCliContext, PluginCliResult } from "@get-bb/plugin-sdk";
import type {
  ApplyProposalResult,
  RejectProposalResult,
  UndoProposalResult,
  UndoRunResult,
} from "./apply.js";
import type { GateSnapshot } from "./gates.js";
import type { DreamSignal } from "./scanner.js";
import type { DreamingSettings } from "./settings.js";
import type {
  DreamBackupRow,
  DreamDiaryRow,
  DreamProposalRow,
  DreamRunRow,
  ProposalStatus,
} from "./store.js";

const VALID_PROPOSAL_STATUSES: ReadonlySet<string> = new Set([
  "pending",
  "auto_applied",
  "applied",
  "rejected",
  "undone",
  "stale",
  "failed",
]);

export const DREAMING_CLI_COMMANDS: PluginCliCommandInfo[] = [
  {
    name: "status",
    summary: "Show settings, last run, proposal counts, and project gates",
    usage: "bb dreaming status [--json]",
  },
  {
    name: "run",
    summary: "Run Stage 1 pre-scan or a full dreaming cycle",
    usage: "bb dreaming run [--project <id>] [--scan-only] [--json]",
  },
  {
    name: "proposals",
    summary: "List dreaming proposals (defaults to pending)",
    usage: "bb dreaming proposals [--status pending|auto_applied|applied|rejected|undone|stale|failed] [--run <runId>] [--json]",
  },
  {
    name: "apply",
    summary: "Apply one proposal by id or all non-pinned pending proposals",
    usage: "bb dreaming apply <id> [--allow-pinned] [--json] | bb dreaming apply --all [--json]",
  },
  {
    name: "reject",
    summary: "Reject a pending proposal",
    usage: "bb dreaming reject <id> [--json]",
  },
  {
    name: "undo",
    summary: "Undo a single applied proposal or an entire dreaming run",
    usage: "bb dreaming undo <id> [--json] | bb dreaming undo --run <runId> [--json]",
  },
  {
    name: "diary",
    summary: "Inspect the dreaming event diary",
    usage: "bb dreaming diary [--limit N] [--json]",
  },
  {
    name: "backups",
    summary: "List available pre-mutation backups",
    usage: "bb dreaming backups [--json]",
  },
];

export interface DreamingCliEngine {
  getStatus(projectId?: string): Promise<{
    settings: DreamingSettings;
    lastRun: DreamRunRow | null;
    counts: Record<ProposalStatus, number>;
    running: boolean;
    runningRunId: number | null;
    gates: GateSnapshot | null;
  }>;
  runScanOnly(projectId: string): Promise<
    | { ok: true; runId: number; status: "succeeded"; signals: DreamSignal[] }
    | { ok: false; error: string }
  >;
  startFullRun(projectId: string): Promise<
    | { ok: true; runId: number; status: "running" }
    | { ok: false; error: string }
  >;
  listProposals(filter: { status?: ProposalStatus; runId?: number; limit?: number }): DreamProposalRow[];
  applyProposal(id: number, allowPinned: boolean): Promise<ApplyProposalResult>;
  applyAll(): Promise<{ results: Array<{ id: number; outcome: string; error?: string }> }>;
  rejectProposal(id: number): Promise<RejectProposalResult>;
  undoProposal(id: number): Promise<UndoProposalResult>;
  undoRun(runId: number): Promise<UndoRunResult>;
  listDiary(limit: number): DreamDiaryRow[];
  listBackups(limit: number): Array<DreamBackupRow & { undoAvailable: boolean }>;
}

function jsonOut(exitCode: number, data: unknown): PluginCliResult {
  return {
    exitCode,
    stdout: JSON.stringify(data) + "\n",
  };
}

function errorOut(exitCode: number, code: string, message: string, asJson: boolean): PluginCliResult {
  if (asJson) {
    return jsonOut(exitCode, { ok: false, error: code, message });
  }
  return {
    exitCode,
    stderr: `${code}: ${message}\n`,
  };
}

function parsePositiveInt(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) return null;
  return n;
}

function formatHelp(): string {
  const lines = ["BB Dreaming — memory & knowledge base consolidation", "", "Commands:"];
  for (const cmd of DREAMING_CLI_COMMANDS) {
    lines.push(`  ${cmd.usage}`);
    lines.push(`      ${cmd.summary}`);
  }
  return lines.join("\n") + "\n";
}

export async function executeDreamingCli(
  argv: readonly string[],
  ctx: PluginCliContext,
  engine: DreamingCliEngine,
): Promise<PluginCliResult> {
  const args = [...argv];
  const asJson = args.includes("--json");

  if (args.length === 0 || args[0] === "--help" || args[0] === "-h" || args[0] === "help") {
    return { exitCode: 0, stdout: formatHelp() };
  }

  const sub = args[0];
  const rest = args.slice(1);

  if (sub === "status") {
    for (const a of rest) {
      if (a !== "--json") {
        return errorOut(2, "invalid-arguments", `Неизвестный аргумент: ${a}`, asJson);
      }
    }
    const status = await engine.getStatus(ctx.projectId);
    if (asJson) {
      return jsonOut(0, { ok: true, ...status });
    }
    const lines = [
      `BB Dreaming`,
      `  scheduleEnabled: ${status.settings.scheduleEnabled}`,
      `  applyMode: ${status.settings.applyMode}`,
      `  running: ${status.running}${status.runningRunId ? ` (run #${status.runningRunId})` : ""}`,
      `  proposals: pending=${status.counts.pending}, auto_applied=${status.counts.auto_applied}, applied=${status.counts.applied}, rejected=${status.counts.rejected}, undone=${status.counts.undone}, stale=${status.counts.stale}, failed=${status.counts.failed}`,
    ];
    if (status.lastRun) {
      lines.push(
        `  lastRun: #${status.lastRun.id} (${status.lastRun.project_id}, ${status.lastRun.mode}, ${status.lastRun.status})`,
      );
    }
    if (status.gates) {
      lines.push(
        `  gates (${ctx.projectId}): open=${status.gates.open} [time=${status.gates.time.open}, activity=${status.gates.activity.open}, quiet=${status.gates.quiet.open}]`,
      );
    }
    return { exitCode: 0, stdout: lines.join("\n") + "\n" };
  }

  if (sub === "run") {
    let projectId = ctx.projectId;
    let scanOnly = false;
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i];
      if (a === "--json") continue;
      if (a === "--scan-only") {
        scanOnly = true;
        continue;
      }
      if (a === "--project") {
        const next = rest[++i];
        if (!next || next.startsWith("--")) {
          return errorOut(2, "invalid-arguments", "Укажите значение после --project", asJson);
        }
        projectId = next;
        continue;
      }
      return errorOut(2, "invalid-arguments", `Неизвестный аргумент: ${a}`, asJson);
    }

    if (!projectId) {
      return errorOut(2, "project-required", "Укажите проект через --project <id>", asJson);
    }

    if (scanOnly) {
      const res = await engine.runScanOnly(projectId);
      if (!res.ok) {
        return errorOut(1, res.error, `Не удалось выполнить сканирование (${res.error})`, asJson);
      }
      if (asJson) {
        return jsonOut(0, res);
      }
      const lines = [`Run #${res.runId} (scan-only): ${res.signals.length} signals`];
      for (const s of res.signals) {
        lines.push(`  [${s.code}] ${s.ref}: ${s.detail}`);
      }
      return { exitCode: 0, stdout: lines.join("\n") + "\n" };
    }

    const res = await engine.startFullRun(projectId);
    if (!res.ok) {
      return errorOut(1, res.error, `Прогон не запущен (${res.error})`, asJson);
    }
    if (asJson) {
      return jsonOut(0, { runId: res.runId, status: res.status });
    }
    return {
      exitCode: 0,
      stdout: `Запущен прогон #${res.runId} (status: ${res.status}). Итоги: bb dreaming status / diary\n`,
    };
  }

  if (sub === "proposals") {
    let status: ProposalStatus | undefined = "pending";
    let statusExplicit = false;
    let runId: number | undefined;
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i];
      if (a === "--json") continue;
      if (a === "--status") {
        const next = rest[++i];
        if (!next || !VALID_PROPOSAL_STATUSES.has(next)) {
          return errorOut(2, "invalid-arguments", `Неверный статус: ${next ?? ""}`, asJson);
        }
        status = next as ProposalStatus;
        statusExplicit = true;
        continue;
      }
      if (a === "--run") {
        const next = rest[++i];
        const parsed = next ? parsePositiveInt(next) : null;
        if (!parsed) {
          return errorOut(2, "invalid-arguments", "Флаг --run требует положительный номер прогона", asJson);
        }
        runId = parsed;
        continue;
      }
      return errorOut(2, "invalid-arguments", `Неизвестный аргумент: ${a}`, asJson);
    }

    // If --run is given without explicit --status, show all statuses of that run
    const filterStatus = runId !== undefined && !statusExplicit ? undefined : status;
    const rows = engine.listProposals({ status: filterStatus, runId, limit: 200 });
    if (asJson) {
      return jsonOut(0, {
        ok: true,
        proposals: rows.map((r) => ({
          id: r.id,
          runId: r.run_id,
          projectId: r.project_id,
          kind: r.kind,
          status: r.status,
          semanticTitle: r.semantic_title,
          themeId: r.theme_id,
          score: r.score,
          createdAt: r.created_at,
        })),
      });
    }
    if (rows.length === 0) {
      return { exitCode: 0, stdout: "Карточек не найдено.\n" };
    }
    const lines = rows.map(
      (r) =>
        `#${r.id} [${r.status}] (${r.kind}, score=${r.score}, theme=${r.theme_id}) ${r.semantic_title}`,
    );
    return { exitCode: 0, stdout: lines.join("\n") + "\n" };
  }

  if (sub === "apply") {
    let all = false;
    let allowPinned = false;
    let idStr: string | null = null;

    for (const a of rest) {
      if (a === "--json") continue;
      if (a === "--all") {
        all = true;
        continue;
      }
      if (a === "--allow-pinned") {
        allowPinned = true;
        continue;
      }
      if (a.startsWith("--")) {
        return errorOut(2, "invalid-arguments", `Неизвестный флаг: ${a}`, asJson);
      }
      if (idStr !== null) {
        return errorOut(2, "invalid-arguments", "Укажите ровно один идентификатор карточки", asJson);
      }
      idStr = a;
    }

    if (all && allowPinned) {
      return errorOut(
        2,
        "allow-pinned-requires-id",
        "Флаг --allow-pinned нельзя сочетать с --all; применяйте закреплённые карточки по одной",
        asJson,
      );
    }

    if (all && idStr !== null) {
      return errorOut(2, "invalid-arguments", "Нельзя указывать одновременно <id> и --all", asJson);
    }

    if (all) {
      const res = await engine.applyAll();
      if (asJson) {
        return jsonOut(0, { ok: true, results: res.results });
      }
      if (res.results.length === 0) {
        return { exitCode: 0, stdout: "Нет ожидающих карточек.\n" };
      }
      const lines = res.results.map(
        (r) => `#${r.id}: ${r.outcome}${r.error ? ` (${r.error})` : ""}`,
      );
      return { exitCode: 0, stdout: lines.join("\n") + "\n" };
    }

    if (!idStr) {
      return errorOut(2, "invalid-arguments", "Укажите <id> или --all", asJson);
    }
    const id = parsePositiveInt(idStr);
    if (!id) {
      return errorOut(2, "invalid-arguments", `Неверный id карточки: ${idStr}`, asJson);
    }

    const res = await engine.applyProposal(id, allowPinned);
    const ok = res.outcome === "applied" || res.outcome === "auto_applied";
    if (!ok) {
      return errorOut(1, res.error ?? res.outcome, `Карточка #${id} не применена (${res.outcome})`, asJson);
    }
    if (asJson) {
      return jsonOut(0, { ok: true, ...res });
    }
    return { exitCode: 0, stdout: `Карточка #${id} применена (${res.outcome}).\n` };
  }

  if (sub === "reject") {
    let idStr: string | null = null;
    for (const a of rest) {
      if (a === "--json") continue;
      if (a.startsWith("--") || idStr !== null) {
        return errorOut(2, "invalid-arguments", `Неверный аргумент: ${a}`, asJson);
      }
      idStr = a;
    }
    const id = idStr ? parsePositiveInt(idStr) : null;
    if (!id) {
      return errorOut(2, "invalid-arguments", "Укажите положительный <id> карточки", asJson);
    }
    const res = await engine.rejectProposal(id);
    if (res.outcome !== "rejected") {
      return errorOut(1, res.error ?? res.outcome, `Карточка #${id} не отклонена (${res.outcome})`, asJson);
    }
    if (asJson) {
      return jsonOut(0, { ok: true, ...res });
    }
    return { exitCode: 0, stdout: `Карточка #${id} отклонена.\n` };
  }

  if (sub === "undo") {
    let idStr: string | null = null;
    let runIdStr: string | null = null;

    for (let i = 0; i < rest.length; i++) {
      const a = rest[i];
      if (a === "--json") continue;
      if (a === "--run") {
        const next = rest[++i];
        if (!next || next.startsWith("--")) {
          return errorOut(2, "invalid-arguments", "Укажите номер прогона после --run", asJson);
        }
        runIdStr = next;
        continue;
      }
      if (a.startsWith("--")) {
        return errorOut(2, "invalid-arguments", `Неизвестный флаг: ${a}`, asJson);
      }
      if (idStr !== null) {
        return errorOut(2, "invalid-arguments", "Укажите ровно один идентификатор", asJson);
      }
      idStr = a;
    }

    if (idStr !== null && runIdStr !== null) {
      return errorOut(
        2,
        "undo-target-ambiguous",
        "Нельзя указывать одновременно <id> карточки и --run <runId>",
        asJson,
      );
    }

    if (runIdStr !== null) {
      const runId = parsePositiveInt(runIdStr);
      if (!runId) {
        return errorOut(2, "invalid-arguments", `Неверный номер прогона: ${runIdStr}`, asJson);
      }
      const res = await engine.undoRun(runId);
      if (res.outcome === "nothing-to-undo") {
        return errorOut(1, "nothing-to-undo", `В прогоне #${runId} нет применённых правок для отката`, asJson);
      }
      if (res.outcome === "partial") {
        if (asJson) {
          return jsonOut(1, { ok: false, error: "partial", ...res });
        }
        const lines = [
          `Частичный откат прогона #${runId}:`,
          ...res.results.map((r) => `  #${r.id}: ${r.outcome}${r.error ? ` (${r.error})` : ""}`),
        ];
        return { exitCode: 1, stderr: lines.join("\n") + "\n" };
      }
      if (asJson) {
        return jsonOut(0, { ok: true, ...res });
      }
      return { exitCode: 0, stdout: `Откачен прогон #${runId} (${res.results.length} правок).\n` };
    }

    if (!idStr) {
      return errorOut(2, "invalid-arguments", "Укажите <id> карточки или --run <runId>", asJson);
    }
    const id = parsePositiveInt(idStr);
    if (!id) {
      return errorOut(2, "invalid-arguments", `Неверный id карточки: ${idStr}`, asJson);
    }

    const res = await engine.undoProposal(id);
    if (res.outcome !== "undone") {
      return errorOut(1, res.error ?? res.outcome, `Не удалось откатить карточку #${id} (${res.outcome})`, asJson);
    }
    if (asJson) {
      return jsonOut(0, { ok: true, ...res });
    }
    return { exitCode: 0, stdout: `Карточка #${id} откачена.\n` };
  }

  if (sub === "diary") {
    let limit = 50;
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i];
      if (a === "--json") continue;
      if (a === "--limit") {
        const next = rest[++i];
        const parsed = next ? parsePositiveInt(next) : null;
        if (!parsed || parsed > 500) {
          return errorOut(2, "invalid-arguments", "Флаг --limit принимает целое число 1..500", asJson);
        }
        limit = parsed;
        continue;
      }
      return errorOut(2, "invalid-arguments", `Неизвестный аргумент: ${a}`, asJson);
    }
    const entries = engine.listDiary(limit);
    if (asJson) {
      return jsonOut(0, { ok: true, entries });
    }
    if (entries.length === 0) {
      return { exitCode: 0, stdout: "Дневник пуст.\n" };
    }
    const lines = entries.map(
      (e) => `${new Date(e.created_at).toISOString()} [${e.level}] ${e.event}: ${e.message}`,
    );
    return { exitCode: 0, stdout: lines.join("\n") + "\n" };
  }

  if (sub === "backups") {
    for (const a of rest) {
      if (a !== "--json") {
        return errorOut(2, "invalid-arguments", `Неизвестный аргумент: ${a}`, asJson);
      }
    }
    const backups = engine.listBackups(200);
    if (asJson) {
      return jsonOut(0, {
        ok: true,
        backups: backups.map((b) => ({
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
          undoAvailable: b.undoAvailable,
        })),
      });
    }
    if (backups.length === 0) {
      return { exitCode: 0, stdout: "Бэкапов нет.\n" };
    }
    const lines = backups.map(
      (b) =>
        `#${b.id} proposal=#${b.proposal_id} step=${b.step} ${b.target_kind}:${b.op} ${b.target_ref} undo=${b.undoAvailable ? "yes" : "no"}`,
    );
    return { exitCode: 0, stdout: lines.join("\n") + "\n" };
  }

  return errorOut(2, "unknown-command", `Неизвестная команда: ${sub}`, asJson);
}

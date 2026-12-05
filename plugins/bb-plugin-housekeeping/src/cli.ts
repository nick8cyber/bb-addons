import type { HousekeepingEngine } from "./engine.js";
import { validateConfig } from "./config.js";

export interface CliRunResult {
  exitCode: number;
  stdout: string;
  stderr?: string;
}

export function parseCliArgs(argv: string[]): {
  subcommand?: string;
  options: Record<string, string | boolean>;
  positionals: string[];
} {
  const options: Record<string, string | boolean> = {};
  const positionals: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      if (i + 1 < argv.length && !argv[i + 1].startsWith("-")) {
        options[key] = argv[++i];
      } else {
        options[key] = true;
      }
    } else if (arg.startsWith("-")) {
      const key = arg.slice(1);
      options[key] = true;
    } else {
      positionals.push(arg);
    }
  }

  const subcommand = positionals[0];
  return { subcommand, options, positionals: positionals.slice(1) };
}

export async function executeHousekeepingCli(
  argv: string[],
  engine: HousekeepingEngine,
): Promise<CliRunResult> {
  const { subcommand, options, positionals } = parseCliArgs(argv);
  const isJson = Boolean(options.json);

  try {
    switch (subcommand) {
      case "status": {
        const status = engine.getStatus();
        if (isJson) {
          return { exitCode: 0, stdout: JSON.stringify(status, null, 2) };
        }
        let out = `Housekeeping status:\n`;
        out += `  Enabled: ${status.enabled}\n`;
        out += `  Last run: ${status.lastRunAt ?? "Never"}\n`;
        out += `  Last status: ${status.lastRunStatus ?? "N/A"}\n`;
        out += `  Journal entries: ${status.recentJournalCount}\n\n`;
        out += `Modules:\n`;
        for (const [name, m] of Object.entries(status.modules)) {
          out += `  - ${name}: ${m.enabled ? "enabled" : "disabled"} [${m.mode}] (schedule: ${m.schedule ?? "none"})\n`;
        }
        return { exitCode: 0, stdout: out.trimEnd() };
      }

      case "report": {
        const targetModule = (options.module as string) || undefined;
        let results;
        // §9: `report --module M` is a diagnostic dry-run that runs M even when
        // M or the whole plugin is disabled; plain `report` runs only enabled
        // modules and nothing when `config.enabled: false`. Never apply.
        if (targetModule) {
          results = [await engine.runModule(targetModule, { diagnostic: true })];
        } else {
          results = await engine.runAll({ dryRun: true });
        }

        if (isJson) {
          return { exitCode: 0, stdout: JSON.stringify(results, null, 2) };
        }

        let out = `Housekeeping preview report (no changes applied):\n`;
        for (const r of results) {
          out += `  Module: ${r.module}\n`;
          out += `    Status: ${r.status}\n`;
          out += `    Items examined: ${r.itemsExamined}\n`;
          out += `    Items eligible: ${r.itemsActioned}\n`;
          if (r.protection) {
            out += `    Protection checked: automations=${r.protection.checked.automations}, orchestrator=${r.protection.checked.orchestrator}\n`;
            out += `    Protection unavailable: ${r.protection.unavailable.length}\n`;
            for (const w of r.protection.warnings) out += `      ! ${w}\n`;
          }
          if (r.candidateReport) {
            const c = r.candidateReport;
            out += `    Candidates: ${c.total} (hidden ${c.byVisibility.hidden}, visible ${c.byVisibility.visible}, unknown ${c.byVisibility.unknown}, nonHidden ${c.nonHidden})\n`;
          }
          if (r.error) out += `    Error: ${r.error}\n`;
          if (r.bytesFreed) {
            out += `    Estimated space to free: ${(r.bytesFreed / (1024 * 1024)).toFixed(1)} MB\n`;
          }
          if (r.skippedReasons && Object.keys(r.skippedReasons).length > 0) {
            out += `    Skipped breakdown:\n`;
            for (const [reason, count] of Object.entries(r.skippedReasons)) {
              out += `      * ${reason}: ${count}\n`;
            }
          }
          out += `\n`;
        }
        return { exitCode: 0, stdout: out.trimEnd() };
      }

      case "run": {
        const targetModule = (options.module as string) || undefined;
        const dryRun = Boolean(options["dry-run"]);
        // §9: `run` (with or without --dry-run) always honours `config.enabled`
        // and `modules[M].enabled`, and must not bypass a module configured as
        // `mode: "report"`. `--apply/--force` are intentionally not honored;
        // apply happens only for modules whose config mode is already apply.
        let results;
        if (targetModule) {
          results = [await engine.runModule(targetModule, { dryRun })];
        } else {
          results = await engine.runAll({ dryRun });
        }

        if (isJson) {
          return { exitCode: 0, stdout: JSON.stringify(results, null, 2) };
        }

        let out = `Housekeeping run finished (dryRun=${dryRun}):\n`;
        for (const r of results) {
          out += `  Module: ${r.module} [${r.mode}] -> status: ${r.status}, actioned: ${r.itemsActioned}/${r.itemsExamined}\n`;
        }
        return { exitCode: 0, stdout: out.trimEnd() };
      }

      case "journal": {
        const since = options.since as string | undefined;
        const targetModule = options.module as string | undefined;
        const limit = options.limit ? parseInt(String(options.limit), 10) : 50;

        const entries = engine.getJournal().list({ since, module: targetModule, limit });
        if (isJson) {
          return { exitCode: 0, stdout: JSON.stringify(entries, null, 2) };
        }

        if (entries.length === 0) {
          return { exitCode: 0, stdout: "Journal is empty." };
        }

        let out = `Housekeeping journal (showing ${entries.length} entries):\n`;
        for (const e of entries) {
          out += `  [${e.timestamp}] ${e.module} (${e.mode}): ${e.action} on ${e.targetType}:${e.targetId} -> ${e.status}`;
          if (e.reason) out += ` (${e.reason})`;
          out += `\n`;
        }
        return { exitCode: 0, stdout: out.trimEnd() };
      }

      case "config": {
        const sub = positionals[0];
        if (sub === "validate") {
          const res = validateConfig(engine.getConfig());
          if (isJson) {
            return { exitCode: res.valid ? 0 : 1, stdout: JSON.stringify(res, null, 2) };
          }
          if (res.valid) {
            return { exitCode: 0, stdout: "Configuration is valid." };
          } else {
            return {
              exitCode: 1,
              stdout: `Configuration validation failed:\n  - ${res.errors.join("\n  - ")}`,
            };
          }
        }
        return {
          exitCode: 1,
          stdout: 'Usage: bb housekeeping config validate [--json]',
        };
      }

      case "giant-thread-summary": {
        const threadId = positionals[0];
        if (!threadId) {
          return {
            exitCode: 1,
            stdout: "Error: Missing required argument <threadId>. Usage: bb housekeeping giant-thread-summary <threadId>",
          };
        }

        const summary = await engine.getGiantThreadSummary(threadId);
        if (isJson) {
          return { exitCode: 0, stdout: JSON.stringify(summary, null, 2) };
        }
        return { exitCode: 0, stdout: summary.summaryMarkdown };
      }

      case "help":
      case "--help":
      case "-h":
      default: {
        const helpText = `Usage: bb housekeeping <command> [options]

Commands:
  status                                 Show current status and schedule of modules
  report [--module M]                    Show what would be cleaned without taking action
  run [--module M] [--dry-run]           Execute housekeeping modules
  journal [--since 7d] [--module M] [--limit N]
                                         Inspect the audit journal of deletions
  config validate                        Validate housekeeping configuration schema
  giant-thread-summary <threadId>        Safely extract diagnostic handoff summary for a giant thread

Options:
  --json                                 Output result as JSON
  --module <name>                        Target a specific module
  --dry-run                              Run in report-only mode
`;
        return { exitCode: 0, stdout: helpText.trimEnd() };
      }
    }
  } catch (err) {
    const errorMsg = String(err);
    if (isJson) {
      return { exitCode: 1, stdout: JSON.stringify({ ok: false, error: errorMsg }, null, 2) };
    }
    return { exitCode: 1, stdout: `Error: ${errorMsg}` };
  }
}

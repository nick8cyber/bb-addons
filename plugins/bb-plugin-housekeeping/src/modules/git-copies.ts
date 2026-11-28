import type { HousekeepingConfig, ModuleExecutionResult } from "../types.js";
import type { JournalStore } from "../db.js";

export interface GitCopiesDeps {
  journal: JournalStore;
  nowMs?: () => number;
  isProjectManagedByOrchestrator?: (projectId: string) => boolean | Promise<boolean>;
  listProjectWorktrees?: (projectId: string, projectConfig: { baseBranch?: string; protectedBranches?: string[]; idleDays?: number }) => Promise<Array<{ path: string; branch: string; isClean: boolean; isMerged?: boolean; idleMs: number }>>;
  removeProjectWorktree?: (projectId: string, worktree: { path: string; branch: string }, projectConfig: { baseBranch?: string; protectedBranches?: string[]; idleDays?: number }) => Promise<void>;
  log?: {
    info(msg: string): void;
    warn(msg: string): void;
    error(msg: string): void;
  };
}

export async function runGitCopies(
  config: HousekeepingConfig,
  deps: GitCopiesDeps,
  modeOverride?: "report" | "apply",
): Promise<ModuleExecutionResult> {
  const modConfig = config.modules["git.copies"];
  const mode = modeOverride ?? modConfig.mode ?? "report";
  const nowMs = deps.nowMs ? deps.nowMs() : Date.now();
  const idleDays = modConfig.idleDays || 10;
  const idleMsThreshold = idleDays * 24 * 60 * 60 * 1000;

  const result: ModuleExecutionResult = {
    module: "git.copies",
    mode,
    ranAt: new Date(nowMs).toISOString(),
    status: "ok",
    itemsExamined: 0,
    itemsActioned: 0,
    skippedReasons: {},
  };

  const recordSkipReason = (reason: string) => {
    result.skippedReasons![reason] = (result.skippedReasons![reason] ?? 0) + 1;
  };

  const configuredProjects = Object.keys(modConfig.projects);
  for (const projectId of configuredProjects) {
    result.itemsExamined++;
    await new Promise((resolve) => setTimeout(resolve, 0));

    // §11.7 / §12.4: Boundary with orchestrator
    // If project is managed by orchestrator, intersection is a configuration error!
    if (!deps.isProjectManagedByOrchestrator) {
      recordSkipReason("Orchestrator project-boundary data unavailable");
      continue;
    }
    if (await deps.isProjectManagedByOrchestrator(projectId)) {
      const err = `Configuration error: Project ${projectId} is managed by orchestrator. Housekeeping git.copies is strictly for non-orchestrator projects. Skipping project.`;
      deps.log?.error(`[housekeeping] ${err}`);
      deps.journal.record({
        timestamp: new Date(nowMs).toISOString(),
        module: "git.copies",
        mode,
        action: "skip",
        targetId: projectId,
        targetType: "branch",
        status: "failed",
        reason: err,
      });
      recordSkipReason("Managed by orchestrator (boundary collision)");
      continue;
    }

    if (!deps.listProjectWorktrees) {
      recordSkipReason("Worktree inventory is unavailable");
      continue;
    }
    if (mode === "apply" && !deps.removeProjectWorktree) {
      recordSkipReason("Worktree removal callback is unavailable; refusing apply");
      continue;
    }

    const projectConfig = modConfig.projects[projectId] ?? {};
    const projectIdleDays = projectConfig.idleDays ?? idleDays;
    const projectIdleMsThreshold = projectIdleDays * 24 * 60 * 60 * 1000;

    const worktrees = await deps.listProjectWorktrees(projectId, projectConfig);
    for (const wt of worktrees) {
      // Invariant §5.6: Uncommitted work is never touched
      if (!wt.isClean) {
        recordSkipReason(`Worktree has uncommitted changes: ${wt.path}`);
        continue;
      }

      // Invariant §5.6: Only proven merged branches may be cleaned (fail-closed if undefined)
      if (wt.isMerged !== true) {
        recordSkipReason(`Worktree branch is not merged: ${wt.branch}`);
        continue;
      }

      if (wt.idleMs < projectIdleMsThreshold) {
        recordSkipReason(`Worktree idle duration too recent (< ${projectIdleDays}d)`);
        continue;
      }

      result.itemsActioned++;
      if (mode === "report") {
        deps.journal.record({
          timestamp: new Date(nowMs).toISOString(),
          module: "git.copies",
          mode: "report",
          action: "report",
          targetId: wt.path,
          targetType: "directory",
          status: "ok",
          reason: `Eligible clean worktree idle > ${projectIdleDays}d on branch ${wt.branch}`,
        });
      } else {
        try {
          await deps.removeProjectWorktree!(projectId, { path: wt.path, branch: wt.branch }, projectConfig);
          deps.journal.record({
            timestamp: new Date(nowMs).toISOString(),
            module: "git.copies",
            mode: "apply",
            action: "clean",
            targetId: wt.path,
            targetType: "directory",
            status: "ok",
            reason: `Pruned clean merged worktree idle > ${projectIdleDays}d on branch ${wt.branch}`,
          });
        } catch (err) {
          deps.journal.record({
            timestamp: new Date(nowMs).toISOString(),
            module: "git.copies",
            mode: "apply",
            action: "clean",
            targetId: wt.path,
            targetType: "directory",
            status: "failed",
            reason: String(err),
          });
        }
      }
    }
  }

  return result;
}

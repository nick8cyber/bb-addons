/**
 * `merge` — §14 (+ §16.2/§16.6): merge a finished round's result into the
 * coordinator's worktree. §25 (r33.4): any thread with the orchestrator
 * role may call it (the delegation's author no longer owns the merge);
 * the target copy is the CALLER's environment. Refusals carry codes:
 * `dirty-result`, `protected-branch`, `stale-result`, `stale-check-failed`,
 * `not-done`, `no-result`, `no-environment`, `dirty-coordinator`,
 * `detached-head`, `unknown-branch`, `result-missing`, `merge-in-progress`,
 * `already-merged`, `fix-delegated`, `merge-hook-failed`, `copy-not-restored`,
 * `copy-busy`, `nothing-to-merge`, `role-path-violation` (custom-roles §10.3).
 *
 * Order: row checks (done, result, `merged`/`fix-delegated` repeats) →
 * coordinator environment → copy lock (a lock file in the copy's git dir,
 * §14 check 4) → the row checks REPEAT under the lock (the row may have
 * changed while the call waited) → no unfinished merge/cherry-pick/
 * revert/rebase in the copy (`copy-busy`) → clean copy + on-branch →
 * target branch (`--into`, local branch only, never protected) → §16.2
 * stale check (result_sha vs the executor copy's HEAD; a confirmed-deleted
 * copy — 404 — skips it) → `git cat-file -e` → `git merge --no-ff --no-edit
 * -m "merge <KEY> r<N> (<sha7>)" <result_sha>` under the repo's configured
 * identity (never `--author`/`-c user.*`/`--no-verify`), with a ~10 min
 * ceiling for hooks. A conflict aborts back to a clean copy
 * (`merge_status = conflict`), tells the coordinator one line, and — when
 * the `mergeAutofix` setting is on and `--no-autofix` was not given —
 * delegates a fix round (same task and level, `--from result_sha`) and
 * records `fix-delegated`. A merge that stops without conflicted files
 * (hook refusal, timeout) is `merge-hook-failed` — no fix round. Whatever
 * failed, the copy must return to its original branch and HEAD with a
 * clean status, else `copy-not-restored`. The lock file records that
 * original branch and HEAD: a stale lock (dead owner) breaks only after
 * the copy is restored to them, and the break is an atomic rename — only
 * one process ever steals the file. `--dry-run` runs the checks and
 * `git merge-tree --write-tree refs/heads/<into> <sha>` only (exit 0
 * clean, 1 conflict, anything else is `git-failed`); the copy is not
 * touched.
 *
 * git operations run off the `delegate` queue (§16.8): the autofix
 * delegation itself goes through `delegate`, which is queued internally.
 */
import { publicResultNotAdmitted, requirePublicAdmission } from "./public-admission.js";
import {
  rolePackPinOf,
  rolePackViolationSummary,
  verifyRolePackPathsRange,
  type RolePackGateDeps,
} from "./role-pack-gate.js";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { readdir, readFile, readlink, realpath, stat as statP } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import {
  OrchestratorError,
  PLUGIN_DISPOSED_CODE,
  PLUGIN_RELOADING_CODE,
  isPluginDisposedError,
  isThreadDeletedError,
} from "./errors.js";
import {
  isLiveInstance,
  resolveInstanceState,
  type OrchestratorInstanceState,
} from "./instance-state.js";
import type { RepoProjectResolution } from "./release.js";
import { T_RU, type T } from "./i18n/index.js";
import { runChecked, type BbCli } from "./bb-cli.js";
import type { DelegationRow, DelegationStore } from "./store.js";
import {
  projectRepoPath,
  type BbProjectListItem,
} from "./delegate-base.js";
import type { ReleaseConfigLoad } from "./release-config.js";
import { resolveProject } from "./release-config.js";
import {
  fetchTargetBranch,
  isAncestor,
  mergeTreeEqualsRef,
  shaObjectExists,
  upstreamContains,
  upstreamMergedSha,
  type GitResult,
  type UpstreamGit,
} from "./upstream.js";

/**
 * §14 check 3 — protected branches refuse `merge` (code goes out through
 * `release` instead). The effective list comes from the janitor
 * `protectedBranches` setting via `MergeDeps.protectedBranches` (§17.3);
 * this constant is only the fallback when the setting is unset.
 */
export const DEFAULT_PROTECTED_BRANCHES = ["main", "master", "dev"] as const;

/** §14: merge hooks may run test suites — well above cmd's 60 s default. */
const MERGE_TIMEOUT_MS = 10 * 60_000;

/** §14 check 4: lock file inside the copy's git dir (per-worktree).
 * §16.6: `release` takes the same lock when it works inside the
 * coordinator's copy (merged_into publication). */
export const MERGE_LOCK_NAME = "orchestrator-merge.lock";

export interface MergeGitResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** `git` inside a worktree — shared by `merge` and `release`. */
export type MergeGit = (
  args: string[],
  opts?: { timeoutMs?: number },
) => Promise<MergeGitResult>;

export interface MergeParams {
  /** Task key (latest `done` delegation with a result) or delegation id. */
  ref: string;
  into?: string;
  noAutofix?: boolean;
  dryRun?: boolean;
  /** §14 `--mark-merged [sha]` (r34.1): mark the round merged in
   * upstream WITHOUT touching the coordinator copy — for external
   * PR/squash/rebase merges. `true` = verify `result_sha` on
   * `origin/<targetBranch>` (ancestor or merge-tree equal); a string
   * is the explicit upstream commit (must itself be on the target AND
   * contain the executor's changes). */
  markMerged?: boolean | string;
  /** The calling thread — §25 (r33.4): must carry the orchestrator role
   * (`callerIsCoordinator`), not necessarily be the delegation's author. */
  callerThreadId: string;
  /** §58.2 п.6: the task project the handler settled; null — none. */
  taskProjectId?: string | null;
}

export interface MergeDeps {
  store: DelegationStore;
  bbCli: BbCli;
  /** `git` inside a worktree; returns exit/stdout/stderr, never throws. */
  git(
    repo: string,
    args: string[],
    opts?: { timeoutMs?: number },
  ): Promise<MergeGitResult>;
  /** A thread's environment (SDK or `bb environment show`). */
  environment(threadId: string): Promise<{ path?: string | null } | null>;
  /** An environment by id — the §16.2 stale check on `result_env_id`. */
  environmentById?(envId: string): Promise<{ path?: string | null } | null>;
  threads: {
    send(args: {
      threadId: string;
      mode: "queue-if-active";
      input: unknown[];
    }): Promise<unknown>;
  };
  /**
   * §25 (r33.4): the caller gate — a thread whose role is `orchestrator`
   * may merge ANY delegation's result into its own copy (the
   * `coordinator_thread_id` author match is gone). Absent dep = the
   * pre-r33.4 author check.
   */
  callerIsCoordinator?(threadId: string): Promise<boolean>;
  /** orchestrator §47.7 п.1 (PLUG-558): detach a confirmed-gone coordinator. */
  markCoordinatorGone?(threadId: string): boolean | void;
  /** The §14 conflict-fix round: same task/level, `--from result_sha`. */
  delegate(input: {
    taskKey: string;
    level: string;
    from?: string;
    instructions?: string;
    projectId?: string | null;
  }): Promise<{ delegationId: number; threadId: string | null }>;
  /** §41.6 п.2: true when `projectConfigs` has any layer or invalid JSON.
   * When absent/false, `merge` skips repo-project resolution for policy selection. */
  hasProjectConfigs?: () => boolean;
  /** §41.6 п.2: pure repo-to-project resolver (`resolveRepoProjectId`, no leaks snapshot). */
  resolveRepoProject?: (
    repo: string,
    delegationProjectId: string,
  ) => Promise<RepoProjectResolution>;
  /**
   * §17.2 (e2e 1): force the delegation's bookkeeping up to date before
   * judging `done` — BB's outcome notice reaches the coordinator seconds
   * before the watchdog writes the status, and a `merge` issued on that
   * notice must re-check a fresh row instead of answering `not-found`.
   */
  syncRow?(row: DelegationRow): Promise<void>;
  /**
   * §17.2 r26 (PLUG-211 Б3): which levels count as the executor whose
   * NEWEST delegation a task ref is judged by — review and release-audit
   * rows share the task's delegation list but are never merge targets.
   * Absent dep = every level counts.
   */
  isExecutorLevel?(level: string, projectId?: string | null): boolean;
  protectedBranches?: readonly string[];
  /** custom-roles §10.3: gate deps (tests inject a git spy / env). */
  rolePackGate?: RolePackGateDeps;
  /** §16.6 + §41.9 п.6: `mergeAutofix` setting (per-project with global fallback) — off by default (report only). */
  mergeAutofix?: (projectId?: string | null) => boolean;
  /** §14 `--mark-merged` (r34.1): upstream-verification seams — bb
   * projects (for `projectRepoPath`), the host id, the release
   * config, and the settings-project resolver (defaults to the real
   * `settingsProjectId` against `deps.git`/`deps.bbCli`). Absent →
   * `--mark-merged` refuses `no-repo`. */
  upstream?: {
    projects(): Promise<BbProjectListItem[]>;
    localHostId(): Promise<string> | string;
    releaseConfig(): ReleaseConfigLoad;
    settingsProjectId?(
      repo: string,
      delegationProjectId: string | null,
      config: unknown,
    ): Promise<string>;
  };
  /** §16.6 `threadIds` of the project's release config: `false` → the
   * merge message drops the task key (`merge r<N> (<sha7>)`). Default
   * on when unset. §6 (r7): the settings project is resolved by the
   * repository (`repoPath`), `projectId` is only the fallback. */
  releaseThreadIds?: (
    repoPath: string,
    projectId: string | null,
  ) => boolean | Promise<boolean>;
  /** §5.6 п.4а (r34.1): productive merge marks the delegation's coordinator active. */
  markCoordinatorAction?: (threadId: string | undefined | null) => void;
  /** §48.1–§48.2 (r34.72, PLUG-595): владелец замка и состояние экземпляра. */
  instanceId?: string;
  instanceState?: OrchestratorInstanceState;
  now?: () => number;
  log?: { warn?(message: string): void };
  /** §18.1: the language catalog (defaults to T_RU). */
  t?: T;
}

export interface MergeDryRunOutcome {
  ok: true;
  dryRun: true;
  delegationId: number;
  taskKey: string;
  round: number;
  into: string;
  wouldConflict: boolean;
  conflictFiles: string[];
}

export interface MergeOutcome {
  ok: true;
  delegationId: number;
  taskKey: string;
  round: number;
  into: string;
  mergeStatus: "merged" | "conflict" | "fix-delegated" | "merged-upstream";
  mergedSha?: string;
  conflictFiles?: string[];
  fixDelegationId?: number;
  fixThreadId?: string | null;
  warning?: string;
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const sha7 = (sha: string) => sha.slice(0, 7);

type Git = MergeGit;

/**
 * §14 check 1 + repeat calls, as a reusable unit: they run before the
 * copy lock AND again under it — the row may have changed while the
 * call waited (`merged`/`fix-delegated` are terminal for `merge`; the
 * fix round's own row is what gets merged next). `--mark-merged`
 * (r34.1) runs the same row checks minus `result_dirty` — the
 * coordinator copy is not touched (spec: проверки 0 и 1).
 */
function assertMergeableRow(
  row: DelegationRow,
  t: T,
  opts?: { skipDirty?: boolean },
): string {
  if (row.status !== "done") {
    throw new OrchestratorError(
      "not-done",
      `delegation ${row.id} is ${row.status}, not done`,
      "merge works on finished rounds — see `bb orchestrator status`",
    );
  }
  // §4.1 r28.1: a «задача без кода» round that produced no commits has
  // nothing to merge — the refusal comes before the result checks.
  if (row.no_code === 1 && (row.result_commits ?? 0) === 0) {
    throw new OrchestratorError(
      "nothing-to-merge",
      t("mg.noCode"),
    );
  }
  if (!row.result_sha) {
    throw new OrchestratorError(
      "no-result",
      `delegation ${row.id} has no recorded round result`,
      "the watchdog could not read the executor worktree — check setup_errors in `bb orchestrator show`",
    );
  }
  if (row.result_dirty === 1 && !opts?.skipDirty) {
    throw new OrchestratorError(
      "dirty-result",
      t("mg.dirtyResult"),
      t("mg.dirtyResultHint"),
    );
  }
  // §14 (r34.1): 'merged' (local) and 'merged-upstream' (external
  // landing) both refuse — the work is already in its target.
  if (row.merge_status === "merged" || row.merge_status === "merged-upstream") {
    throw new OrchestratorError(
      "already-merged",
      t("mg.alreadyMerged", {
        id: row.id,
        into: row.merged_into ?? "?",
        sha: row.merged_sha ? sha7(row.merged_sha) : "?",
      }),
    );
  }
  if (row.merge_status === "fix-delegated") {
    throw new OrchestratorError(
      "fix-delegated",
      t("mg.fixDelegated", { id: row.id }),
      t("mg.fixDelegatedHint"),
    );
  }
  return row.result_sha;
}

/**
 * §14 `--mark-merged [sha]` (r34.1): the work is already in
 * `origin/<targetBranch>` — via a manual merge, a PR, a squash or a
 * rebase — so the row only needs the `merged-upstream` mark; the
 * coordinator copy is never touched.
 *
 * Resolution: `repoRoot = projectRepoPath(projects, projectId,
 * localHost, localHost)` → `no-repo`; missing release config →
 * `no-repo`; `settingsProjectId` → `resolveProject(...).target.branch`
 * (`main` fallback); `git fetch origin <targetBranch>`; then
 * М1: `sha` must be an ancestor of `origin/<target>` (explicit sha) or
 * `result_sha` ancestor/tree-equal (`upstreamContains`, no sha) →
 * `not-on-upstream`; М2 (explicit sha): `result_sha` is an ancestor of
 * `sha` OR `merge-tree --write-tree <sha> <result_sha>` produces
 * exactly `<sha>^{tree}` → `unrelated-sha`. Success writes
 * `merged-upstream`/`origin/<target>`/`merged_sha`/`merged_at` through
 * `markMergedUpstream` (atomic — a local merge landing meanwhile wins).
 */
async function runMarkMerged(
  row: DelegationRow,
  rowProjectId: string | null,
  markMerged: boolean | string,
  deps: MergeDeps,
  t: T,
): Promise<MergeOutcome> {
  const explicitSha = typeof markMerged === "string" ? markMerged : undefined;
  // Check 1 minus `result_dirty` — the coordinator copy is not touched.
  const resultSha = assertMergeableRow(row, t, { skipDirty: true });
  const u = deps.upstream;
  const noRepo = (detail: string) =>
    new OrchestratorError("no-repo", `no-repo: ${detail}`);
  if (!u) {
    throw noRepo(t("mg.noUpstreamSeam"));
  }
  const projects = await u.projects();
  const localHost = String((await u.localHostId()) ?? "");
  const repo = projectRepoPath(
    projects,
    rowProjectId ?? "",
    localHost,
    localHost,
  );
  if (!repo) {
    throw noRepo(t("mg.noRepoPath"));
  }
  const config = u.releaseConfig().config;
  if (!config) {
    throw noRepo(t("mg.noReleaseConfig"));
  }
  let pid: string;
  try {
    pid = u.settingsProjectId
      ? await u.settingsProjectId(repo, rowProjectId, config)
      : rowProjectId ?? "";
  } catch {
    throw noRepo(t("mg.settingsProjectUnknown"));
  }
  // §64.7 п.6: a mark is a merge as well — it opens the way to `release`.
  await requirePublicAdmission({ store: deps.store, repoRoot: repo, ref: resultSha, projectId: rowProjectId, t });
  const target = resolveProject(config, pid)?.target?.branch ?? "main";
  const git: UpstreamGit = (r, args, opts) => deps.git(r, args, opts);
  const fetch = await fetchTargetBranch(git, repo, target);
  if (fetch.exitCode !== 0) {
    throw new OrchestratorError(
      "git-failed",
      `git fetch origin ${target} failed (exit ${fetch.exitCode}): ` +
        (fetch.stderr || fetch.stdout).trim().slice(0, 200),
    );
  }
  let mergedSha: string;
  if (explicitSha !== undefined) {
    // М1: the named commit is on the target branch.
    if (!(await isAncestor(git, repo, explicitSha, `origin/${target}`))) {
      throw new OrchestratorError(
        "not-on-upstream",
        t("mg.shaNotOnUpstream", { sha: sha7(explicitSha), target }),
      );
    }
    // М2: it really carries the executor's changes — `result_sha` is
    // its ancestor, or a trial merge adds exactly nothing.
    const carries =
      (await isAncestor(git, repo, resultSha, explicitSha)) ||
      (await mergeTreeEqualsRef(git, repo, explicitSha, resultSha));
    if (!carries) {
      throw new OrchestratorError(
        "unrelated-sha",
        t("mg.unrelatedSha", { sha: sha7(explicitSha), result: sha7(resultSha) }),
      );
    }
    mergedSha = explicitSha;
  } else {
    // М1 without a sha: the result is on the target directly
    // (ancestor) or through a squash/rebase (tree-equal merge).
    if (!(await shaObjectExists(git, repo, resultSha))) {
      throw new OrchestratorError(
        "not-on-upstream",
        t("mg.resultNotOnUpstream", { sha: sha7(resultSha), target }),
      );
    }
    const c = await upstreamContains(git, repo, target, resultSha);
    if (!c.merged) {
      throw new OrchestratorError(
        "not-on-upstream",
        t("mg.resultNotOnUpstream", { sha: sha7(resultSha), target }),
      );
    }
    mergedSha = upstreamMergedSha(undefined, resultSha, c);
  }
  // §64.7 п.6: the commit the work has become may stand on another result.
  await requirePublicAdmission({ store: deps.store, repoRoot: repo, ref: mergedSha, projectId: rowProjectId, t });
  const marked = deps.store.markMergedUpstream(
    row.id,
    resultSha,
    `origin/${target}`,
    mergedSha,
  );
  if (!marked) {
    // Lost a race (a local merge landed, or the round re-ran) — the
    // authoritative refusal comes from a fresh row check.
    const fresh = deps.store.get(row.id);
    if (fresh) assertMergeableRow(fresh, t, { skipDirty: true });
    throw new OrchestratorError(
      "not-done",
      `delegation ${row.id} changed during --mark-merged`,
    );
  }
  return {
    ok: true,
    delegationId: row.id,
    taskKey: row.task_key,
    round: row.round,
    into: `origin/${target}`,
    mergeStatus: "merged-upstream",
    mergedSha,
  };
}

export async function runMerge(
  params: MergeParams,
  deps: MergeDeps,
): Promise<MergeOutcome | MergeDryRunOutcome> {
  const { store } = deps;
  const t = deps.t ?? T_RU;
  const ref = params.ref.trim();

  const numeric = /^\d+$/.test(ref);
  let row = numeric
    ? store.get(Number(ref))
    : store.latestDoneResultByTask(ref);
  if (!numeric) {
    // §17.2 (e2e 1 + PLUG-211 Б3): a task ref is judged by the NEWEST
    // executor delegation of any round — BB's outcome notice reaches the
    // coordinator seconds before the watchdog writes `done`, and a merge
    // issued on that notice must sync/answer by the newest round, not
    // echo the previous one's record (`already-merged` of round 1 while
    // round 2 still runs, or round 1's result after round 2 finished).
    const latest = store
      .delegationsByTask(ref)
      .find((r) => deps.isExecutorLevel?.(r.level, r.project_id) ?? true);
    if (latest) {
      let fresh = latest;
      if (
        (latest.status === "dispatching" || latest.status === "running") &&
        deps.syncRow
      ) {
        await deps.syncRow(latest).catch(() => {});
        fresh = store.get(latest.id) ?? latest;
      }
      if (fresh.status === "done") {
        row = fresh;
      } else if (fresh.status !== "cancelled") {
        // §17.2 (PLUG-215 С1): the newest round failed/stalled/quota or
        // is still dispatching/running — its predecessor's result is NOT
        // merged silently (review may have rejected that round, and a
        // `stalled` round can still revive to `done`, §16.2). The
        // refusal names `merge <id>` for the previous round; only a
        // `cancelled` newest round — one the coordinator retracted — falls
        // back on its own.
        const inflight =
          fresh.status === "dispatching" || fresh.status === "running";
        throw new OrchestratorError(
          "not-done",
          inflight
            ? t("mg.notDoneInflight", { id: fresh.id, status: fresh.status })
            : t("mg.notDoneFinished", { id: fresh.id, status: fresh.status }),
          row && row.id !== fresh.id
            ? t("mg.prevResultHint", { id: row.id })
            : t("mg.notDoneHint"),
        );
      }
      // `cancelled` newest round: the newest FINISHED round stays the
      // merge target — `row` from latestDoneResultByTask above.
    }
  }
  if (!row) {
    const latest = numeric
      ? undefined
      : store.delegationsByTask(ref)[0];
    if (latest) {
      throw new OrchestratorError(
        "not-done",
        t("mg.notDoneInflight", { id: latest.id, status: latest.status }),
        t("mg.notDoneHint"),
      );
    }
    throw new OrchestratorError(
      "not-found",
      t("mg.notFoundMsg", { ref: params.ref }),
      t("mg.notFoundHint"),
    );
  }
  // §17.2 (e2e 1): a numeric ref to a still-`running` row gets the same
  // sync-and-recheck before the `not-done` verdict.
  if (row.status === "running" && deps.syncRow) {
    await deps.syncRow(row).catch(() => {});
    row = store.get(row.id) ?? row;
  }
  // §25 (r33.4): the role decides, not the delegation's author — a
  // thread with the orchestrator role merges any delegation's result.
  const callerOk = deps.callerIsCoordinator
    ? await deps.callerIsCoordinator(params.callerThreadId)
    : params.callerThreadId === row.coordinator_thread_id;
  if (!callerOk) {
    throw new OrchestratorError(
      "not-a-coordinator",
      `thread ${params.callerThreadId} has no orchestrator role`,
      "only a thread with the orchestrator role may merge results",
    );
  }
  // §53.4 п.4 (PLUG-631): merging the task ends its «waiting for a human».
  if (!params.dryRun) store.clearCoordinatorWait(row.task_key);
  // §5.6 п.4а (r34.1): merge marks both caller and task coordinator active
  if (row.coordinator_thread_id) {
    deps.markCoordinatorAction?.(row.coordinator_thread_id);
  }
  // §58.5 «проект строки»: the round's own project, without it the task's.
  const rowProjectId = row.project_id ?? params.taskProjectId ?? null;
  // §14 `--mark-merged` (r34.1): only checks 0 (caller role) and 1
  // (row state, minus `result_dirty`) — helpers/environment/lock/
  // copy checks do not apply; no local merge happens.
  if (params.markMerged !== undefined && params.markMerged !== false) {
    return await runMarkMerged(row, rowProjectId, params.markMerged, deps, t);
  }
  // §19.1 (r33): a delegation's merge refuses while its helpers are
  // still active — their unmerged work would be left behind.
  const activeHelpers = store.activeHelpersByDelegation(row.id);
  if (activeHelpers.length) {
    throw new OrchestratorError(
      "helpers-active",
      `delegation ${row.id} has active helpers: ` +
        activeHelpers.map((h) => `helper#${h.id}`).join(", "),
      "wait for the helpers to finish or cancel them with `bb orchestrator helper cancel <id>`",
    );
  }
  const resultSha = assertMergeableRow(row, t);

  const env = await deps
    .environment(params.callerThreadId)
    .catch((e: unknown) => {
      throw new OrchestratorError(
        "environment-failed",
        `cannot read the coordinator environment: ${message(e)}`,
      );
    });
  if (!env?.path) {
    throw new OrchestratorError(
      "no-environment",
      `coordinator thread ${params.callerThreadId} has no worktree`,
      "merge runs inside the coordinator thread's environment",
    );
  }
  const repo = env.path;
  // `--into` must name a LOCAL branch — `check-ref-format --branch` validates
  // the name here, `show-ref` under the lock proves that the branch is there.
  let requestedInto: string | null = null;
  if (params.into?.trim()) {
    const fmt = await deps.git(repo, ["check-ref-format", "--branch", params.into.trim()]);
    requestedInto = fmt.exitCode === 0 ? fmt.stdout.trim().replace(/^refs\/heads\//, "") : "";
    if (!requestedInto) {
      throw new OrchestratorError(
        "unknown-branch",
        t("mg.intoNotBranch", { into: params.into.trim() }),
      );
    }
  }
  // §64.7 п.6 (r34.97): check result_sha, the copy's original HEAD (restore
  // target on conflict/failure), and the merge target BEFORE the lock,
  // `--dry-run`, switch or any hooks.
  await requirePublicAdmission({ store, repoRoot: repo, ref: resultSha, projectId: rowProjectId, t });
  const admittedHead = await requirePublicAdmission({
    store, repoRoot: repo, ref: "HEAD", projectId: rowProjectId, t,
  });
  const admittedTip = requestedInto
    ? await requirePublicAdmission({
        store, repoRoot: repo, ref: `refs/heads/${requestedInto}`, projectId: rowProjectId, t,
      })
    : admittedHead;
  // §41.6 п.2: When `projectConfigs` is non-empty, resolve the repository's
  // canonical bb project fail-closed (no silent fallback on git/list failure or
  // ambiguity; clean no-match falls back to delegation.project_id with warning).
  // A finished result still merges even if the project's policy layer is invalid;
  // `project-policy-invalid` stays on autofix `delegate`.
  const hasProjectConfigs = Boolean(deps.hasProjectConfigs?.());
  let effectiveProjectId: string | null = rowProjectId;
  if (hasProjectConfigs && deps.resolveRepoProject) {
    const res = await deps.resolveRepoProject(repo, rowProjectId ?? "");
    if (!res.ok) {
      if (res.kind === "failure" || res.kind === "ambiguous") {
        throw new OrchestratorError(
          "repo-project-unresolved",
          t("del.repoProjectUnresolved", {
            why: res.reason,
            delegation: rowProjectId ?? "—",
          }),
        );
      }
      deps.log?.warn?.(
        `orchestrator merge: repository project not matched (${res.reason}); using delegation project ${rowProjectId ?? "—"}`,
      );
      effectiveProjectId = rowProjectId;
    } else {
      effectiveProjectId = res.projectId;
      if (rowProjectId && res.projectId !== rowProjectId) {
        deps.log?.warn?.(
          `orchestrator merge: repository project ${res.projectId} differs from task project ${rowProjectId}; using ${res.projectId}`,
        );
      }
    }
  }
  const git: Git = (args, opts) => deps.git(repo, args, opts);
  const gitText = async (args: string[]): Promise<string> => {
    const r = await git(args);
    if (r.exitCode !== 0) {
      throw new OrchestratorError(
        "git-failed",
        `git ${args.join(" ")} failed (exit ${r.exitCode}): ${
          (r.stderr || r.stdout).trim() || "no output"
        }`,
      );
    }
    return r.stdout;
  };

  const gitDir = (await gitText(["rev-parse", "--absolute-git-dir"])).trim();
  const lockPath = join(gitDir, MERGE_LOCK_NAME);
  const instState = resolveInstanceState(
    deps.instanceState,
    deps.store,
    deps.instanceId,
  );
  const lockOwner = `${MERGE_COPY_LOCK_PREFIX}${instState.instanceId}:${randomBytes(12).toString("hex")}`;
  const releaseLock = await acquireCopyLock(git, repo, lockPath, {
    owner: lockOwner,
    label: `merge ${row.task_key}`,
    instanceState: instState,
    store: deps.store,
    gitDir,
    now: deps.now,
    t,
  });
  try {
    // §14: the row is re-read under the lock — a concurrent merge may
    // have finished (merged), delegated a fix round, or the round result
    // may have been recomputed while this call waited.
    const fresh = store.get(row.id);
    if (!fresh) {
      throw new OrchestratorError(
        "not-found",
        t("mg.rowVanished", { id: row.id }),
      );
    }
    const freshSha = assertMergeableRow(fresh, t);
    if (freshSha !== resultSha) {
      throw new OrchestratorError(
        "stale-result",
        t("mg.resultChanged", {
          id: row.id,
          fresh: sha7(freshSha),
          sha: sha7(resultSha),
        }),
        t("mg.resultChangedHint"),
      );
    }
    row = fresh;

    // custom-roles §10.3 п.8: a pinned round merges only after the path
    // gate passes on its result_sha in the coordinator repo.
    if (row.role_pack_rev != null) {
      const gate = await verifyRolePackPathsRange(
        {
          repoPath: repo,
          row: rolePackPinOf(row),
          rev: store.rolePackRevision(row.role_pack_rev),
          resultSha,
          remote: row.remote_host_id != null,
        },
        deps.rolePackGate ?? {},
      );
      if (!gate.ok) {
        throw new OrchestratorError(
          "role-path-violation",
          t("mg.rolePathViolation", {
            task: row.task_key,
            paths: rolePackViolationSummary(gate.violations),
          }),
        );
      }
    }

    // §14 check 2: no unfinished merge/cherry-pick/revert/rebase in the
    // coordinator copy. `merge --no-commit` leaves a clean status, so the
    // git-dir markers are checked before --porcelain.
    const busy = COPY_BUSY_MARKERS.filter((n) =>
      existsSync(join(gitDir, n)),
    );
    if (busy.length > 0) {
      throw new OrchestratorError(
        "copy-busy",
        t("mg.copyBusy", { ops: busy.join(", ") }),
        t("mg.copyBusyHint"),
      );
    }
    // The coordinator copy is clean and sits on a branch.
    const porcelain = await gitText(["status", "--porcelain"]);
    if (porcelain.trim()) {
      throw new OrchestratorError(
        "dirty-coordinator",
        t("mg.dirtyCoord"),
        t("mg.dirtyCoordHint"),
      );
    }
    // `--short` shortens ambiguously (a tag `work` turns `work` into
    // `heads/work`) — the full ref keeps the branch name exact, so the
    // protected-branch check and `refs/heads/<into>` cannot be shadowed.
    let currentBranch: string;
    try {
      const headRef = (await gitText(["symbolic-ref", "HEAD"])).trim();
      currentBranch = headRef.startsWith("refs/heads/")
        ? headRef.slice("refs/heads/".length)
        : headRef;
      if (!currentBranch) throw new Error("empty HEAD ref");
    } catch {
      throw new OrchestratorError(
        "detached-head",
        t("mg.detached"),
        t("mg.detachedHint"),
      );
    }
    // §14: the lock file carries the copy's original state — if this
    // process dies mid-merge, a stale-lock breaker restores the copy to
    // this branch and HEAD before removing the lock.
    const originalHead = (await gitText(["rev-parse", "HEAD"])).trim();
    recordLockState(lockPath, currentBranch, originalHead, { owner: lockOwner });

    // §14 check 3: the merge target is `--into` or the current branch.
    // `show-ref --verify refs/heads/<name>` proves that `--into` is a local
    // branch (ref forms, tags and SHAs are refused). The protected list sees
    // the normalized name.
    const into = requestedInto ?? currentBranch;
    const protectedBranches =
      deps.protectedBranches ?? DEFAULT_PROTECTED_BRANCHES;
    if (protectedBranches.includes(into)) {
      throw new OrchestratorError(
        "protected-branch",
        t("mg.protected", { into }),
        t("mg.protectedHint"),
      );
    }
    if (requestedInto) {
      const local = await git([
        "show-ref",
        "--verify",
        `refs/heads/${into}`,
      ]);
      if (local.exitCode !== 0) {
        throw new OrchestratorError(
          "unknown-branch",
          t("mg.intoNotLocal", { into }),
        );
      }
    }

    // §64.7 п.6 (r34.97): verify both the copy's original HEAD and the merge
    // target against the commits admitted before the lock. If neither was
    // pinned (stand without public rounds), pin the tips read under the lock.
    if (admittedHead && originalHead !== admittedHead) {
      throw publicResultNotAdmitted(t);
    }
    const pinnedTargetSha =
      into === currentBranch
        ? originalHead
        : (await gitText(["rev-parse", `refs/heads/${into}`])).trim();
    if (admittedTip && pinnedTargetSha !== admittedTip) {
      throw publicResultNotAdmitted(t);
    }

    // §16.2 & §6.3 п.4 (PLUG-486): the recorded result must still match —
    // local delegations check the executor worktree HEAD; remote delegations
    // check `refs/heads/<result_branch>` and `task_remote_epochs` locally.
    await checkStaleResult(row, resultSha, deps, repo);

    // The result must exist in the coordinator's repository (executor
    // worktrees share the object store; a foreign repo would not see it).
    const object = await git(["cat-file", "-e", resultSha]);
    if (object.exitCode !== 0) {
      throw new OrchestratorError(
        "result-missing",
        t("mg.resultMissing", { sha: sha7(resultSha) }),
        t("mg.resultMissingHint"),
      );
    }

    // §14 `--dry-run`: checks + merge-tree only; the copy is not touched.
    // `refs/heads/<into>` — a bare name is ambiguous with a tag. Exit 1
    // is a conflict; any other non-zero exit is a git failure, not a
    // conflict prediction.
    if (params.dryRun) {
      // §17.4 (мелко 11): the plugin's git floor is 2.39
      // (`merge-tree --write-tree` is 2.38, `patch-id --verbatim`
      // 2.39) — below it the dry-run refuses with a hint instead of a
      // bare `git: 'merge-tree' is not a git command`.
      const ver = await git(["--version"]);
      const vm = /git version (\d+)\.(\d+)/.exec(ver.stdout);
      if (
        ver.exitCode !== 0 ||
        !vm ||
        Number(vm[1]) < 2 ||
        (Number(vm[1]) === 2 && Number(vm[2]) < 39)
      ) {
        throw new OrchestratorError(
          "unsupported-git",
          t("mg.dryRunGit") +
            (vm
              ? t("mg.foundVersion", { v: `${vm[1]}.${vm[2]}` })
              : t("mg.versionUnread")),
          t("mg.dryRunGitHint"),
        );
      }
      const probe = await git([
        "merge-tree",
        "--write-tree",
        "--name-only",
        `refs/heads/${into}`,
        resultSha,
      ]);
      if (probe.exitCode !== 0 && probe.exitCode !== 1) {
        throw new OrchestratorError(
          "git-failed",
          `git merge-tree failed (exit ${probe.exitCode}): ` +
            `${(probe.stderr || probe.stdout).trim() || "no output"}`,
        );
      }
      // merge-tree output: the tree oid, then conflicted file names up
      // to the first blank line; informational messages follow it and
      // are not file names.
      const conflictFiles: string[] = [];
      for (const line of probe.stdout.split("\n").slice(1)) {
        if (!line.trim()) break;
        conflictFiles.push(line.trim());
      }
      return {
        ok: true,
        dryRun: true,
        delegationId: row.id,
        taskKey: row.task_key,
        round: row.round,
        into,
        wouldConflict: probe.exitCode === 1,
        conflictFiles: probe.exitCode === 1 ? conflictFiles : [],
      };
    }

    // §64.7 п.6 (r34.97): merge in detached HEAD at `pinnedTargetSha`, then
    // advance `refs/heads/<into>` via CAS `git update-ref` and attach HEAD
    // without checkout. Never check out a branch by name.
    let conflictFiles: string[] | null = null;
    let failure: OrchestratorError | null = null;
    const targetTip = pinnedTargetSha;
    let mergeSucceeded = false;
    try {
      if (into !== currentBranch) {
        const wtCheck = await branchCheckedOutElsewhere(git, into);
        if (wtCheck.error) {
          throw new OrchestratorError("git-failed", wtCheck.error);
        }
        if (wtCheck.checkedOut) {
          throw new OrchestratorError(
            "git-failed",
            `branch ${into} is already checked out in another worktree`,
          );
        }
        const curRef = await git(["rev-parse", "--verify", "--quiet", `refs/heads/${into}`]);
        if (curRef.exitCode !== 0 || curRef.stdout.trim() !== pinnedTargetSha) {
          throw mergeTargetMovedError(into, pinnedTargetSha, t);
        }
        assertLockOwned(lockPath, lockOwner, t);
        await gitText(["switch", "--detach", pinnedTargetSha]);
      } else {
        assertLockOwned(lockPath, lockOwner, t);
        await gitText(["update-ref", "--no-deref", "HEAD", pinnedTargetSha]);
      }
      // §16.6 `threadIds`: off → the merge message drops the task key
      // (`merge r<N> (<sha7>)`) so a public-facing release scan never
      // trips over the pipeline's own commit.
      const mergeMessage = ((await deps.releaseThreadIds?.(
        repo,
        rowProjectId,
      )) ?? true)
        ? `merge ${row.task_key} r${row.round} (${sha7(resultSha)})`
        : `merge r${row.round} (${sha7(resultSha)})`;
      assertLockOwned(lockPath, lockOwner, t);
      const mergeRes = await git(
        [
          "merge",
          "--no-ff",
          "--no-edit",
          "-m",
          mergeMessage,
          resultSha,
        ],
        { timeoutMs: MERGE_TIMEOUT_MS },
      );

      if (mergeRes.exitCode === 0) {
        const mergedSha = (await gitText(["rev-parse", "HEAD"])).trim();
        assertLockOwned(lockPath, lockOwner, t);
        const upd = await git([
          "update-ref",
          `refs/heads/${into}`,
          mergedSha,
          pinnedTargetSha,
        ]);
        if (upd.exitCode !== 0) {
          throw mergeTargetMovedError(into, pinnedTargetSha, t);
        }
        mergeSucceeded = true;

        // Attach HEAD back to `refs/heads/<into>` without checkout; if the
        // branch moved right after CAS, keep HEAD detached on `mergedSha` and
        // return a warning (the merge itself already landed).
        let attachWarning: string | undefined;
        const afterRef = await git(["rev-parse", "--verify", "--quiet", `refs/heads/${into}`]);
        const wtAfter = await branchCheckedOutElsewhere(git, into);
        if (
          afterRef.exitCode !== 0 ||
          afterRef.stdout.trim() !== mergedSha ||
          wtAfter.error ||
          wtAfter.checkedOut
        ) {
          attachWarning = t("mg.headNotAttached", { into, sha: sha7(mergedSha) });
        } else {
          const sym = await git(["symbolic-ref", "HEAD", `refs/heads/${into}`]);
          const attachedHead = sym.exitCode === 0 ? await git(["rev-parse", "HEAD"]) : null;
          if (sym.exitCode !== 0 || !attachedHead || attachedHead.exitCode !== 0 || attachedHead.stdout.trim() !== mergedSha) {
            await git(["update-ref", "--no-deref", "HEAD", mergedSha]).catch(() => {});
            attachWarning = t("mg.headNotAttached", { into, sha: sha7(mergedSha) });
          }
        }

        store.setMerged(row.id, { into, sha: mergedSha });
        // §24.2 (r33.5): the task's staged feature is in the target
        // branch now — it stops guarding releases.
        store.markStagedFeatureMerged(row.task_key);
        await comment(row, t("mg.mergedComment", { into, sha: sha7(mergedSha) }), deps);
        return {
          ok: true,
          delegationId: row.id,
          taskKey: row.task_key,
          round: row.round,
          into,
          mergeStatus: "merged",
          mergedSha,
          ...(attachWarning ? { warning: attachWarning } : {}),
        };
      }

      // Failure: conflicted files mean a real conflict; a merge that
      // stopped without any (hook refusal, timeout) is `merge-hook-failed`
      // and gets no fix round (§14).
      const unmerged = await unmergedFiles(git);
      if (unmerged.length > 0) {
        conflictFiles = unmerged;
      } else {
        failure = new OrchestratorError(
          "merge-hook-failed",
          t("mg.mergeHookFailed", {
            code: mergeRes.exitCode,
            detail: (mergeRes.stderr || mergeRes.stdout).trim() || "no output",
          }),
        );
      }
    } catch (e) {
      if (isPluginDisposedError(e)) {
        // §48.4 п.2–4 / §48.6 п.12 / §64.7 п.6: база закрылась во время или
        // после git merge. Переход и восстановление идут только по закреплённому
        // originalHead, без checkout по имени ветки.
        if (lockOwnedBy(lockPath, lockOwner)) {
          if (mergeSucceeded) {
            if (into !== currentBranch) {
              await switchToPinnedBranch(git, currentBranch, originalHead).catch(() => {});
            }
          } else {
            await restoreCopy(git, currentBranch, originalHead, t).catch(() => {});
          }
        }
        throw e;
      }
      failure =
        e instanceof OrchestratorError
          ? e
          : new OrchestratorError("git-failed", message(e));
    }

    // §48.4 п.4: перед изменением копии в catch/восстановлении сверяем owner.
    if (!lockOwnedBy(lockPath, lockOwner)) {
      throw new OrchestratorError(PLUGIN_DISPOSED_CODE, t("rel.pluginDisposed"));
    }

    // §14: whatever failed, the copy returns to the original branch and
    // HEAD with a clean status — abort a dangling merge, switch back.
    const restoreError = await restoreCopy(
      git,
      currentBranch,
      originalHead,
      t,
    );
    if (restoreError) {
      try {
        store.setMergeStatus(row.id, "failed");
      } catch (e) {
        if (isPluginDisposedError(e)) throw e;
        throw e;
      }
      throw new OrchestratorError(
        "copy-not-restored",
        t("mg.notRestored", { error: restoreError }),
        t("mg.manualFixHint", { repo }),
      );
    }
    if (failure) {
      store.setMergeStatus(row.id, "failed");
      throw failure;
    }

    store.setMergeStatus(row.id, "conflict");
    const base = {
      ok: true as const,
      delegationId: row.id,
      taskKey: row.task_key,
      round: row.round,
      into,
      conflictFiles: conflictFiles ?? [],
    };

    // §16.6 + §41.9 п.6: autofix needs the effective `mergeAutofix` setting AND no --no-autofix.
    const autofix = (deps.mergeAutofix?.(effectiveProjectId) ?? false) && !params.noAutofix;
    if (!autofix) {
      await notifyCoordinator(
        row,
        t("mg.conflictManual", {
          task: row.task_key,
          round: row.round,
          into,
          files: base.conflictFiles.length
            ? t("mg.conflictFiles", {
                files: base.conflictFiles.slice(0, 10).join(", "),
              })
            : "",
          sha: sha7(resultSha),
        }),
        deps,
      );
      return { ...base, mergeStatus: "conflict" };
    }

    // §14 autofix: a fix round on the same task and level continues from
    // the conflicted result; its instructions name the target tip to
    // merge — with an explicit `-m`, no branch names (§16.6).
    const fixInstructions = t("mg.fixInstructions", {
      into,
      sha: sha7(targetTip),
      tip: targetTip,
    });
    try {
      const fix = await deps.delegate({
        taskKey: row.task_key,
        level: row.level,
        from: resultSha,
        instructions: fixInstructions,
        ...(hasProjectConfigs && effectiveProjectId
          ? { projectId: effectiveProjectId }
          : {}),
      });
      store.setMergeStatus(row.id, "fix-delegated");
      await notifyCoordinator(
        row,
        t("mg.conflictFixDelegated", {
          task: row.task_key,
          round: row.round,
          into,
          id: fix.delegationId,
          thread: fix.threadId ?? "—",
        }),
        deps,
      );
      return {
        ...base,
        mergeStatus: "fix-delegated",
        fixDelegationId: fix.delegationId,
        fixThreadId: fix.threadId,
      };
    } catch (e) {
      const msg = message(e);
      store.addSetupError(row.id, "merge-autofix", msg);
      await notifyCoordinator(
        row,
        t("mg.conflictFixFailed", {
          task: row.task_key,
          round: row.round,
          into,
          msg: msg.slice(0, 200),
        }),
        deps,
      );
      return {
        ...base,
        mergeStatus: "conflict",
        warning: `autofix delegate failed: ${msg}`,
      };
    }
  } finally {
    releaseLock();
  }
}

function mergeTargetMovedError(into: string, expectedSha: string, t: T): OrchestratorError {
  return new OrchestratorError(
    "merge-target-moved",
    t("mg.targetMoved", { into, expected: sha7(expectedSha) }),
    t("mg.targetMovedHint"),
  );
}

/** Check via `git worktree list --porcelain` whether `refs/heads/<branch>` is
 * checked out in any worktree (called only when the current copy is NOT on
 * `branch`). */
async function branchCheckedOutElsewhere(
  git: Git,
  branch: string,
): Promise<{ checkedOut: boolean; error?: string }> {
  const wt = await git(["worktree", "list", "--porcelain"]);
  if (wt.exitCode !== 0) {
    return {
      checkedOut: false,
      error: `git worktree list --porcelain: ${(wt.stderr || wt.stdout).trim() || "no output"}`,
    };
  }
  const needle = `branch refs/heads/${branch}`;
  const checkedOut = wt.stdout.split("\n").some((line) => line.trim() === needle);
  return { checkedOut };
}

export type SwitchToPinnedBranchResult =
  | { ok: true }
  | { ok: false; kind: "moved"; actualSha: string | null; error: string }
  | { ok: false; kind: "checked-out-elsewhere"; error: string }
  | { ok: false; kind: "git-error"; error: string };

/**
 * §64.7 п.6 (r34.97): switch the copy onto `refs/heads/<branch>` ONLY at the
 * pinned `sha`, never by branch name:
 * 1. Already on `refs/heads/<branch>` → verify `HEAD === sha`, no checkout.
 * 2. Otherwise verify the branch is not checked out elsewhere and
 *    `refs/heads/<branch> === sha` before touching the copy.
 * 3. `git switch --detach <sha>`, then `git symbolic-ref HEAD refs/heads/<branch>`.
 * 4. Re-verify `HEAD === sha`; if the branch moved in between, detach HEAD back
 *    to `<sha>` without checkout (`git update-ref --no-deref HEAD <sha>`).
 */
export async function switchToPinnedBranch(
  git: Git,
  branch: string,
  sha: string,
): Promise<SwitchToPinnedBranchResult> {
  const fullRef = `refs/heads/${branch}`;
  const sym = await git(["symbolic-ref", "HEAD"]);
  const onRef = sym.exitCode === 0 ? sym.stdout.trim() : "";
  if (onRef === fullRef) {
    const tip = await git(["rev-parse", "HEAD"]);
    if (tip.exitCode !== 0) {
      return {
        ok: false,
        kind: "git-error",
        error: `git rev-parse HEAD: ${(tip.stderr || tip.stdout).trim() || "no output"}`,
      };
    }
    const actualSha = tip.stdout.trim();
    if (actualSha !== sha) {
      return {
        ok: false,
        kind: "moved",
        actualSha: actualSha || null,
        error: `HEAD ${actualSha ? sha7(actualSha) : "?"} ≠ ${sha7(sha)}`,
      };
    }
    return { ok: true };
  }

  const wt = await branchCheckedOutElsewhere(git, branch);
  if (wt.error) return { ok: false, kind: "git-error", error: wt.error };
  if (wt.checkedOut) {
    return {
      ok: false,
      kind: "checked-out-elsewhere",
      error: `branch ${branch} is already checked out in another worktree`,
    };
  }

  const ref = await git(["rev-parse", "--verify", "--quiet", fullRef]);
  if (ref.exitCode !== 0) {
    return {
      ok: false,
      kind: "moved",
      actualSha: null,
      error: `branch ${fullRef} is missing`,
    };
  }
  const refSha = ref.stdout.trim();
  if (refSha !== sha) {
    return {
      ok: false,
      kind: "moved",
      actualSha: refSha || null,
      error: `branch ${fullRef} moved: ${refSha ? sha7(refSha) : "?"} ≠ ${sha7(sha)}`,
    };
  }

  const sw = await git(["switch", "--detach", sha]);
  if (sw.exitCode !== 0) {
    return {
      ok: false,
      kind: "git-error",
      error: `git switch --detach ${sha7(sha)}: ${(sw.stderr || sw.stdout).trim() || "no output"}`,
    };
  }

  const attach = await git(["symbolic-ref", "HEAD", fullRef]);
  if (attach.exitCode !== 0) {
    return {
      ok: false,
      kind: "git-error",
      error: `git symbolic-ref HEAD ${fullRef}: ${(attach.stderr || attach.stdout).trim() || "no output"}`,
    };
  }

  const after = await git(["rev-parse", "HEAD"]);
  const afterSha = after.exitCode === 0 ? after.stdout.trim() : "";
  if (after.exitCode !== 0 || afterSha !== sha) {
    await git(["update-ref", "--no-deref", "HEAD", sha]).catch(() => {});
    return {
      ok: false,
      kind: "moved",
      actualSha: afterSha || null,
      error: `branch ${fullRef} moved during attach: ${afterSha ? sha7(afterSha) : "?"} ≠ ${sha7(sha)}`,
    };
  }
  return { ok: true };
}

/**
 * §14 + §64.7 п.6 (r34.97): the coordinator copy must come back to `branch` at
 * `head` with a clean `git status` after any failed merge. Switching always
 * goes through `switchToPinnedBranch` (by SHA, never by branch name). When
 * `head = null` (release started on the published branch, or legacy lock
 * without SHA), the branch's current tip is pinned only if a switch is needed.
 * If the original branch moved while `head !== null`, the copy stays detached
 * at `head` without checking out the moved branch tip, and an error string is
 * returned (`copy-not-restored`).
 */
export async function restoreCopy(
  git: Git,
  branch: string,
  head: string | null,
  t: T = T_RU,
): Promise<string | null> {
  const merging = await git(["rev-parse", "-q", "--verify", "MERGE_HEAD"]);
  if (merging.exitCode === 0) {
    if (head !== null) {
      const sym = await git(["symbolic-ref", "HEAD"]);
      if (sym.exitCode === 0 && sym.stdout.trim() === `refs/heads/${branch}`) {
        const curHead = await git(["rev-parse", "HEAD"]);
        if (curHead.exitCode !== 0 || curHead.stdout.trim() !== head) {
          await git(["update-ref", "--no-deref", "HEAD", head]);
        }
      }
    }
    const abort = await git(["merge", "--abort"]);
    if (abort.exitCode !== 0) {
      return (
        `git merge --abort: ` +
        `${(abort.stderr || abort.stdout).trim() || "no output"}`
      );
    }
  }
  const onBranch = await git(["symbolic-ref", "HEAD"]);
  const onName =
    onBranch.exitCode === 0 && onBranch.stdout.trim().startsWith("refs/heads/")
      ? onBranch.stdout.trim().slice("refs/heads/".length)
      : "";
  if (onName !== branch) {
    let targetSha = head;
    if (targetSha === null) {
      const ref = await git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
      if (ref.exitCode !== 0 || !ref.stdout.trim()) {
        return `branch refs/heads/${branch} is missing`;
      }
      targetSha = ref.stdout.trim();
    }
    const sw = await switchToPinnedBranch(git, branch, targetSha);
    if (!sw.ok) {
      if (sw.kind === "moved" && head !== null) {
        const curSym = await git(["symbolic-ref", "HEAD"]);
        const curTip = await git(["rev-parse", "HEAD"]);
        if (curSym.exitCode === 0 || curTip.exitCode !== 0 || curTip.stdout.trim() !== head) {
          await git(["switch", "--detach", head]);
        }
      }
      return sw.error;
    }
  }
  const status = await git(["status", "--porcelain"]);
  if (status.exitCode !== 0) {
    return (
      `git status: ` +
      `${(status.stderr || status.stdout).trim() || "no output"}`
    );
  }
  if (status.stdout.trim()) {
    const lines = status.stdout.trim().split("\n").slice(0, 5).join("; ");
    return t("mg.copyDirtyLines", { lines });
  }
  if (head !== null) {
    const tip = await git(["rev-parse", "HEAD"]);
    if (tip.exitCode !== 0 || tip.stdout.trim() !== head) {
      return `HEAD ${tip.stdout.trim() || "?"} ≠ ${sha7(head)}`;
    }
  }
  return null;
}

/** Conflicted (unmerged) paths of an in-progress merge; empty on error. */
async function unmergedFiles(git: Git): Promise<string[]> {
  const r = await git(["diff", "--name-only", "--diff-filter=U"]);
  if (r.exitCode !== 0) return [];
  return r.stdout
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** §14 check 2: git-dir markers of an unfinished operation (`copy-busy`). */
export const COPY_BUSY_MARKERS = [
  "MERGE_HEAD",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "rebase-merge",
  "rebase-apply",
] as const;

interface LockSyncInfo {
  kind: "merge" | "rebase" | "commit";
  branch: string;
  sha: string;
}

export interface LockInfo {
  pid: number;
  createdAtRaw: string;
  createdAtMs: number | null;
  branch: string | null;
  head: string | null;
  /** Токен экземпляра postPublish, live-checkout, merge, bootstrap или release. */
  owner: string | null;
  restoreReserved: boolean;
  sync: LockSyncInfo | null;
}

export type CopyLockKind =
  | "release"
  | "release-exec"
  | "merge"
  | "bootstrap"
  | "instance"
  | "unknown";

export type StaleLockReason =
  | "instance-gone"
  | "no-owner"
  | "pid-dead"
  | "pid-reused";

export const RELEASE_COPY_LOCK_PREFIX = "release:";
export const RELEASE_EXEC_COPY_LOCK_PREFIX = "release-exec:";
export const MERGE_COPY_LOCK_PREFIX = "merge:";
export const BOOTSTRAP_COPY_LOCK_PREFIX = "bootstrap:";

const LOCK_PREFIXES: ReadonlyArray<readonly [string, CopyLockKind]> = [
  [RELEASE_COPY_LOCK_PREFIX, "release"],
  [RELEASE_EXEC_COPY_LOCK_PREFIX, "release-exec"],
  [MERGE_COPY_LOCK_PREFIX, "merge"],
  [BOOTSTRAP_COPY_LOCK_PREFIX, "bootstrap"],
];

export function parseLockOwner(owner: string | null): {
  lockKind: CopyLockKind;
  instanceId: string | null;
} {
  if (!owner) return { lockKind: "unknown", instanceId: null };
  for (const [prefix, kind] of LOCK_PREFIXES) {
    if (owner.startsWith(prefix)) {
      const rest = owner.slice(prefix.length);
      const lastColon = rest.lastIndexOf(":");
      const inst = lastColon > 0 ? rest.slice(0, lastColon) : rest;
      return { lockKind: kind, instanceId: inst || null };
    }
  }
  return { lockKind: "instance", instanceId: owner };
}

function parseSyncLine(line: string | undefined): LockSyncInfo | null {
  if (!line || !line.startsWith("sync:")) return null;
  const rest = line.slice("sync:".length);
  const firstColon = rest.indexOf(":");
  const lastColon = rest.lastIndexOf(":");
  if (firstColon <= 0 || lastColon <= firstColon) return null;
  const kind = rest.slice(0, firstColon);
  const branch = rest.slice(firstColon + 1, lastColon);
  const sha = rest.slice(lastColon + 1).trim();
  if (
    (kind !== "merge" && kind !== "rebase" && kind !== "commit") ||
    !branch ||
    !sha
  ) {
    return null;
  }
  return { kind, branch, sha };
}

function formatSyncLine(sync: LockSyncInfo | null): string {
  return sync ? `sync:${sync.kind}:${sync.branch}:${sync.sha}` : "";
}

/** `pid\ntime\nbranch\nhead\n[owner]\n[reserved]\n[sync:<kind>:<branch>:<sha>]`. */
export function parseLock(content: string): LockInfo | null {
  const [pidText, timeText = "", branch, head, owner, reservation, syncLine] =
    content.split("\n");
  const pid = Number(pidText);
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const parsedTime = timeText ? Date.parse(timeText) : Number.NaN;
  return {
    pid,
    createdAtRaw: timeText,
    createdAtMs: Number.isFinite(parsedTime) ? parsedTime : null,
    branch: branch || null,
    head: head || null,
    owner: owner || null,
    restoreReserved: reservation === "reserved",
    sync: parseSyncLine(syncLine),
  };
}

export function readLockInfo(lockPath: string): LockInfo | null {
  try {
    return parseLock(readFileSync(lockPath, "utf8"));
  } catch {
    return null;
  }
}

/** §48.4 п.4: сверка владельца замка перед изменением копии. */
export function lockOwnedBy(lockPath: string, owner: string): boolean {
  return readLockInfo(lockPath)?.owner === owner;
}

export function assertLockOwned(
  lockPath: string,
  owner: string,
  t: T = T_RU,
): void {
  if (!lockOwnedBy(lockPath, owner)) {
    throw new OrchestratorError(PLUGIN_DISPOSED_CODE, t("rel.pluginDisposed"));
  }
}

function writeLockAtomic(lockPath: string, content: string): void {
  const pending = `${lockPath}.state-${randomBytes(6).toString("hex")}`;
  writeFileSync(pending, content, { flag: "wx" });
  try {
    renameSync(pending, lockPath);
  } finally {
    rmSync(pending, { force: true });
  }
}

function formatLockContent(fields: {
  pid: number;
  createdAtRaw: string;
  branch: string | null;
  head: string | null;
  owner: string;
  restoreReserved: boolean;
  sync: LockSyncInfo | null;
}): string {
  const lines = [
    String(fields.pid),
    fields.createdAtRaw,
    fields.branch ?? "",
    fields.head ?? "",
    fields.owner,
    fields.restoreReserved ? "reserved" : "",
  ];
  if (fields.sync) lines.push(formatSyncLine(fields.sync));
  return lines.join("\n") + "\n";
}

/**
 * §14 / §48.2 п.1: once the copy's original state is known it goes into our lock —
 * a stale-lock breaker restores the copy to it before removing the lock.
 * Always verifies `owner` match and writes atomically.
 */
export function recordLockState(
  lockPath: string,
  branch: string,
  head: string | null,
  opts: { owner: string; restoreReserved?: boolean },
): void {
  const owner = opts.owner;
  const current = readLockInfo(lockPath);
  if (current?.owner !== owner) {
    throw new Error(`copy lock changed: ${lockPath}`);
  }
  const content = formatLockContent({
    pid: current.pid,
    createdAtRaw: current.createdAtRaw || new Date().toISOString(),
    branch,
    head,
    owner,
    restoreReserved: Boolean(opts.restoreReserved),
    sync: current.sync,
  });
  writeLockAtomic(lockPath, content);
}

/**
 * §48.2 п.5: 7-я строка `sync:<merge|rebase|commit>:<ветка>:<SHA>` —
 * пишется непосредственно перед командой, двигающей ветку, только если
 * незаконченной операции в копии нет (`COPY_BUSY_MARKERS`).
 */
export function recordLockSync(
  lockPath: string,
  owner: string,
  gitDir: string,
  sync: LockSyncInfo,
): void {
  const current = readLockInfo(lockPath);
  if (current?.owner !== owner) {
    throw new OrchestratorError(
      PLUGIN_DISPOSED_CODE,
      `copy lock changed: ${lockPath}`,
    );
  }
  const busy = COPY_BUSY_MARKERS.some((m) => existsSync(join(gitDir, m)));
  if (busy) return;
  const content = formatLockContent({
    pid: current.pid,
    createdAtRaw: current.createdAtRaw || new Date().toISOString(),
    branch: current.branch,
    head: current.head,
    owner,
    restoreReserved: current.restoreReserved,
    sync,
  });
  writeLockAtomic(lockPath, content);
}

/** §48.2 п.5: снять 7-ю строку `sync:…` сразу после записи `pipeline_shas`
 * или отмены/холостого исхода. */
export function clearLockSync(lockPath: string, owner: string): void {
  const current = readLockInfo(lockPath);
  if (!current || current.owner !== owner || !current.sync) return;
  const content = formatLockContent({
    pid: current.pid,
    createdAtRaw: current.createdAtRaw || new Date().toISOString(),
    branch: current.branch,
    head: current.head,
    owner,
    restoreReserved: current.restoreReserved,
    sync: null,
  });
  writeLockAtomic(lockPath, content);
}

/**
 * §64.7 п.6 (r34.97): abort an in-progress `merge` or `rebase` without ever
 * overwriting a moved `refs/heads/<branch>` or checking out its moved tree.
 * When `refs/heads/<branch> !== sync.sha`:
 * - merge: detach HEAD to `sync.sha` via `update-ref --no-deref`, then `merge --abort`
 *   (or `reset --merge <sha>` if MERGE_HEAD is absent);
 * - rebase: `rebase --quit`, ensure HEAD is detached, then `reset --merge <sha>`.
 */
export async function abortSyncSafely(
  git: Git,
  gitDir: string | null,
  sync: { kind: "merge" | "rebase"; branch: string; sha: string },
): Promise<{ error: string | null; branchMoved: boolean }> {
  const ref = await git(["rev-parse", "--verify", "--quiet", `refs/heads/${sync.branch}`]);
  const branchMoved = ref.exitCode !== 0 || ref.stdout.trim() !== sync.sha;

  if (sync.kind === "merge") {
    const hasMerge = gitDir
      ? existsSync(join(gitDir, "MERGE_HEAD"))
      : (await git(["rev-parse", "-q", "--verify", "MERGE_HEAD"])).exitCode === 0;
    if (branchMoved) {
      const detach = await git(["update-ref", "--no-deref", "HEAD", sync.sha]);
      if (detach.exitCode !== 0) {
        return {
          branchMoved: true,
          error: `git update-ref --no-deref HEAD ${sha7(sync.sha)}: ${(detach.stderr || detach.stdout).trim() || "no output"}`,
        };
      }
      if (hasMerge) {
        const abort = await git(["merge", "--abort"]);
        if (abort.exitCode !== 0) {
          return {
            branchMoved: true,
            error: `git merge --abort: ${(abort.stderr || abort.stdout).trim() || "no output"}`,
          };
        }
      } else {
        const reset = await git(["reset", "--merge", sync.sha]);
        if (reset.exitCode !== 0) {
          return {
            branchMoved: true,
            error: `git reset --merge ${sha7(sync.sha)}: ${(reset.stderr || reset.stdout).trim() || "no output"}`,
          };
        }
      }
      return { error: null, branchMoved: true };
    }
    if (hasMerge) {
      const abort = await git(["merge", "--abort"]);
      if (abort.exitCode !== 0) {
        return {
          branchMoved: false,
          error: `git merge --abort: ${(abort.stderr || abort.stdout).trim() || "no output"}`,
        };
      }
    }
    return { error: null, branchMoved: false };
  }

  // rebase
  const hasRebase = gitDir
    ? existsSync(join(gitDir, "rebase-merge")) || existsSync(join(gitDir, "rebase-apply"))
    : true;
  if (branchMoved) {
    if (hasRebase) {
      const quit = await git(["rebase", "--quit"]);
      if (quit.exitCode !== 0) {
        return {
          branchMoved: true,
          error: `git rebase --quit: ${(quit.stderr || quit.stdout).trim() || "no output"}`,
        };
      }
    }
    const sym = await git(["symbolic-ref", "HEAD"]);
    if (sym.exitCode === 0) {
      const detach = await git(["update-ref", "--no-deref", "HEAD", sync.sha]);
      if (detach.exitCode !== 0) {
        return {
          branchMoved: true,
          error: `git update-ref --no-deref HEAD ${sha7(sync.sha)}: ${(detach.stderr || detach.stdout).trim() || "no output"}`,
        };
      }
    }
    const reset = await git(["reset", "--merge", sync.sha]);
    if (reset.exitCode !== 0) {
      return {
        branchMoved: true,
        error: `git reset --merge ${sha7(sync.sha)}: ${(reset.stderr || reset.stdout).trim() || "no output"}`,
      };
    }
    return { error: null, branchMoved: true };
  }
  if (hasRebase) {
    const abort = await git(["rebase", "--abort"]);
    if (abort.exitCode !== 0) {
      return {
        branchMoved: false,
        error: `git rebase --abort: ${(abort.stderr || abort.stdout).trim() || "no output"}`,
      };
    }
  }
  return { error: null, branchMoved: false };
}

/**
 * §48.2 п.5 + §64.7 п.6 (r34.97): отмена незаписанного коммита `release` по
 * 7-й строке `sync:…`. При незавершённом merge/rebase не перезаписывает
 * сдвинувшуюся ветку и не раскладывает её чужое дерево.
 */
export async function rollbackSyncState(
  git: Git,
  gitDir: string,
  sync: LockSyncInfo,
  _t: T = T_RU,
): Promise<string | null> {
  const hasMerge = existsSync(join(gitDir, "MERGE_HEAD"));
  const hasRebase =
    existsSync(join(gitDir, "rebase-merge")) ||
    existsSync(join(gitDir, "rebase-apply"));
  if (hasMerge) {
    const res = await abortSyncSafely(git, gitDir, { kind: "merge", branch: sync.branch, sha: sync.sha });
    return res.error;
  }
  if (hasRebase) {
    const res = await abortSyncSafely(git, gitDir, { kind: "rebase", branch: sync.branch, sha: sync.sha });
    return res.error;
  }
  const headRes = await git(["rev-parse", "HEAD"]);
  if (headRes.exitCode !== 0) {
    return (
      `git rev-parse HEAD: ` +
      `${(headRes.stderr || headRes.stdout).trim() || "no output"}`
    );
  }
  if (headRes.stdout.trim() === sync.sha) return null;

  const symRes = await git(["symbolic-ref", "HEAD"]);
  const onBranch =
    symRes.exitCode === 0
      ? symRes.stdout.trim().replace(/^refs\/heads\//, "")
      : "";
  if (onBranch !== sync.branch) return null;

  const prevRes = await git([
    "rev-parse",
    "--verify",
    "--quiet",
    `refs/heads/${sync.branch}@{1}`,
  ]);
  if (prevRes.exitCode !== 0 || prevRes.stdout.trim() !== sync.sha) {
    return null;
  }
  const resetFlag = sync.kind === "commit" ? "--soft" : "--keep";
  const resetRes = await git(["reset", resetFlag, sync.sha]);
  if (resetRes.exitCode !== 0) {
    return (
      `git reset ${resetFlag} ${sha7(sync.sha)}: ` +
      `${(resetRes.stderr || resetRes.stdout).trim() || "no output"}`
    );
  }
  return null;
}

// ── Время старта чужого процесса и проверка живого git (§48.2 пп. 2–3) ──

let cachedBootTimeSec: number | null | undefined;
let cachedClkTck: number | undefined;

async function linuxBootTimeSec(): Promise<number | null> {
  if (cachedBootTimeSec !== undefined) return cachedBootTimeSec;
  try {
    const stat = await readFile("/proc/stat", "utf8");
    const m = /^btime\s+(\d+)/m.exec(stat);
    cachedBootTimeSec = m ? Number(m[1]) : null;
  } catch {
    cachedBootTimeSec = null;
  }
  return cachedBootTimeSec;
}

async function linuxClkTck(): Promise<number> {
  if (cachedClkTck !== undefined) return cachedClkTck;
  try {
    const res = await execFileAsync("getconf", ["CLK_TCK"], 2_000);
    const n = res.ok ? Number(res.stdout.trim()) : NaN;
    cachedClkTck = Number.isFinite(n) && n > 0 ? n : 100;
  } catch {
    cachedClkTck = 100;
  }
  return cachedClkTck;
}

/** Время запуска процесса в unix ms (§48.2 п.2), либо null если не определено. */
export async function procStartEpochMs(pid: number): Promise<number | null> {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (process.platform === "linux") {
    const btime = await linuxBootTimeSec();
    if (btime === null) return null;
    try {
      const stat = await readFile(`/proc/${pid}/stat`, "utf8");
      const after = stat.slice(stat.lastIndexOf(")") + 1).trim().split(" ");
      const ticks = Number(after[19]);
      if (!Number.isFinite(ticks) || ticks < 0) return null;
      const tck = await linuxClkTck();
      return Math.round((btime + ticks / tck) * 1000);
    } catch {
      return null;
    }
  }
  if (process.platform === "darwin") {
    try {
      const res = await execFileAsync("ps", ["-o", "lstart=", "-p", String(pid)], 2_000);
      if (!res.ok) return null;
      const ms = Date.parse(res.stdout.trim());
      return Number.isFinite(ms) ? ms : null;
    } catch {
      return null;
    }
  }
  return null;
}

const PID_REUSE_TOLERANCE_MS = 2_000;
export const UNKNOWN_GIT_GRACE_MS = 15 * 60 * 1000;

export async function checkLockOwnerLiveness(
  info: LockInfo,
  callerInstanceId: string | null,
  getStartEpochMs: (pid: number) => number | null | Promise<number | null> = procStartEpochMs,
): Promise<{ alive: true } | { alive: false; reason: StaleLockReason }> {
  if (info.pid !== process.pid) {
    if (!pidAlive(info.pid)) {
      return { alive: false, reason: "pid-dead" };
    }
    if (info.createdAtMs !== null) {
      const startMs = await getStartEpochMs(info.pid);
      if (startMs !== null && startMs > info.createdAtMs + PID_REUSE_TOLERANCE_MS) {
        return { alive: false, reason: "pid-reused" };
      }
    }
    return { alive: true };
  }
  if (!info.owner) {
    return { alive: false, reason: "no-owner" };
  }
  const { instanceId } = parseLockOwner(info.owner);
  if (
    instanceId &&
    (isLiveInstance(instanceId) ||
      (callerInstanceId !== null && instanceId === callerInstanceId))
  ) {
    return { alive: true };
  }
  return { alive: false, reason: "instance-gone" };
}

/** §48.2 п.3: заведомо читающие подкоманды git копию не держат. */
export const READONLY_GIT_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "log",
  "diff",
  "show",
  "status",
  "blame",
  "grep",
  "cat-file",
  "rev-parse",
  "ls-files",
]);

const GIT_GLOBAL_OPTS_WITH_ARG = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--config-env",
  "--exec-path",
  "--list-cmds",
]);

function parseGitCommand(argv: readonly string[]): {
  isGit: boolean;
  subcommand: string;
  pathArgs: string[];
} {
  if (!argv.length) return { isGit: false, subcommand: "", pathArgs: [] };
  const bin = basename(argv[0]!);
  if (bin !== "git" && !bin.startsWith("git-")) {
    return { isGit: false, subcommand: "", pathArgs: [] };
  }
  const pathArgs: string[] = [];
  let subcommand = bin.startsWith("git-") ? bin.slice(4) : "";
  let i = 1;
  while (i < argv.length) {
    const arg = argv[i]!;
    if (!subcommand) {
      if (arg === "--") {
        i += 1;
        break;
      }
      if (arg === "-C" || arg === "--git-dir" || arg === "--work-tree") {
        if (i + 1 < argv.length) pathArgs.push(argv[i + 1]!);
        i += 2;
        continue;
      }
      if (
        arg.startsWith("--git-dir=") ||
        arg.startsWith("--work-tree=")
      ) {
        pathArgs.push(arg.slice(arg.indexOf("=") + 1));
        i += 1;
        continue;
      }
      if (arg.startsWith("-C") && arg.length > 2) {
        pathArgs.push(arg.slice(2));
        i += 1;
        continue;
      }
      if (GIT_GLOBAL_OPTS_WITH_ARG.has(arg)) {
        i += 2;
        continue;
      }
      if (arg.startsWith("-")) {
        i += 1;
        continue;
      }
      subcommand = arg;
      i += 1;
      continue;
    }
    if (!arg.startsWith("-")) {
      pathArgs.push(arg);
    } else if (
      arg.startsWith("--git-dir=") ||
      arg.startsWith("--work-tree=")
    ) {
      pathArgs.push(arg.slice(arg.indexOf("=") + 1));
    }
    i += 1;
  }
  return {
    isGit: true,
    subcommand: subcommand || "unknown",
    pathArgs,
  };
}

export type CopyHeldByGitResult =
  | { held: false }
  | { held: true; pid: number; subcommand: string }
  | { held: "unknown" };

function pathInsideOrEqual(candidate: string, targets: readonly string[]): boolean {
  for (const t of targets) {
    if (candidate === t || candidate.startsWith(t + "/")) return true;
  }
  return false;
}

async function normalizeCopyTargets(copyPath: string): Promise<{
  ok: true;
  exists: boolean;
  targets: string[];
} | { ok: false }> {
  const abs = resolve(copyPath);
  const targets = new Set<string>([abs]);
  try {
    const real = await realpath(abs);
    targets.add(real);
    return { ok: true, exists: true, targets: [...targets] };
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      try {
        const parentReal = await realpath(dirname(abs));
        targets.add(join(parentReal, basename(abs)));
      } catch {
        /* parent may not exist yet either */
      }
      return { ok: true, exists: false, targets: [...targets] };
    }
    return { ok: false };
  }
}

function execFileAsync(
  file: string,
  args: string[],
  timeoutMs = 5_000,
): Promise<{ stdout: string; ok: boolean }> {
  return new Promise((res) => {
    execFile(file, args, { encoding: "utf8", timeout: timeoutMs }, (err, stdout) => {
      if (err) res({ stdout: "", ok: false });
      else res({ stdout: stdout ?? "", ok: true });
    });
  });
}

/**
 * §48.2 п.3: проверяет, держит ли живой пишущий процесс `git` указанную копию
 * (рабочим каталогом внутри неё или путём копии среди аргументов).
 */
export async function copyHeldByGit(
  copyPath: string,
): Promise<CopyHeldByGitResult> {
  if (!copyPath) return { held: false };
  const norm = await normalizeCopyTargets(copyPath);
  if (!norm.ok) return { held: "unknown" };

  const matchArgPath = async (
    raw: string,
    cwd: string | null,
  ): Promise<boolean> => {
    if (!raw || raw.includes("://")) return false;
    const candidate = isAbsolute(raw)
      ? resolve(raw)
      : cwd
        ? resolve(cwd, raw)
        : null;
    if (!candidate) return false;
    if (pathInsideOrEqual(candidate, norm.targets)) return true;
    try {
      const real = await realpath(candidate);
      if (pathInsideOrEqual(real, norm.targets)) return true;
    } catch {
      /* candidate may not exist yet (e.g. git clone target) */
      try {
        const parentReal = await realpath(dirname(candidate));
        if (pathInsideOrEqual(join(parentReal, basename(candidate)), norm.targets)) {
          return true;
        }
      } catch {}
    }
    return false;
  };

  const uid = typeof process.getuid === "function" ? process.getuid() : -1;

  if (process.platform === "linux") {
    let entries: string[];
    try {
      entries = (await readdir("/proc")).filter((e) => /^\d+$/.test(e));
    } catch {
      return { held: "unknown" };
    }
    let incomplete = false;
    for (let offset = 0; offset < entries.length; offset += 64) {
      const batch = entries.slice(offset, offset + 64);
      const results = await Promise.all(
        batch.map(async (pidStr): Promise<CopyHeldByGitResult | null> => {
          const pid = Number(pidStr);
          if (pid === process.pid) return null;
          // §15.3 / §48.2 п.3: проверяем только процессы своего UID (чужой пользователь /
          // контейнерный git не может владеть нашей копией и даёт EACCES на /proc/<pid>/cwd).
          if (uid >= 0) {
            try {
              const st = await statP(`/proc/${pidStr}`);
              if (st.uid !== uid) return null;
            } catch {
              return null;
            }
          }
          let cmdBuf: Buffer;
          try {
            cmdBuf = await readFile(`/proc/${pidStr}/cmdline`);
          } catch (e) {
            const code = (e as NodeJS.ErrnoException).code;
            if (code !== "ENOENT" && code !== "ESRCH" && code !== "EACCES") {
              incomplete = true;
            }
            return null;
          }
          if (cmdBuf.length === 0) return null;
          const parts = cmdBuf.toString("utf8").split("\0");
          if (parts.length && parts[parts.length - 1] === "") parts.pop();
          const parsed = parseGitCommand(parts);
          if (!parsed.isGit) return null;
          if (READONLY_GIT_SUBCOMMANDS.has(parsed.subcommand)) return null;

          // Skip zombie processes
          try {
            const stat = await readFile(`/proc/${pidStr}/stat`, "utf8");
            const state = stat
              .slice(stat.lastIndexOf(")") + 1)
              .trim()
              .split(" ")[0];
            if (state === "Z" || state === "X") return null;
          } catch {
            return null;
          }

          let cwd: string | null = null;
          try {
            const rawCwd = await readlink(`/proc/${pidStr}/cwd`);
            cwd = await realpath(rawCwd).catch(() => rawCwd);
          } catch (e) {
            const code = (e as NodeJS.ErrnoException).code;
            if (code !== "ENOENT" && code !== "ESRCH" && code !== "EACCES") {
              incomplete = true;
            }
          }
          if (norm.exists && cwd && pathInsideOrEqual(cwd, norm.targets)) {
            return { held: true, pid, subcommand: parsed.subcommand };
          }
          for (const arg of parsed.pathArgs) {
            if (await matchArgPath(arg, cwd)) {
              return { held: true, pid, subcommand: parsed.subcommand };
            }
          }
          return null;
        }),
      );
      for (const r of results) {
        if (r && r.held === true) return r;
      }
    }
    return incomplete ? { held: "unknown" } : { held: false };
  }

  if (process.platform === "darwin") {
    const psArgs = uid >= 0 ? ["-u", String(uid), "-o", "pid=,args="] : ["-eo", "pid=,args="];
    const ps = await execFileAsync("ps", psArgs);
    if (!ps.ok) return { held: "unknown" };
    let incomplete = false;
    for (const line of ps.stdout.split("\n")) {
      const m = /^\s*(\d+)\s+(.+)$/.exec(line);
      if (!m) continue;
      const pid = Number(m[1]);
      if (pid === process.pid) continue;
      const argv = m[2]!.trim().split(/\s+/);
      const parsed = parseGitCommand(argv);
      if (!parsed.isGit || READONLY_GIT_SUBCOMMANDS.has(parsed.subcommand)) {
        continue;
      }
      let cwd: string | null = null;
      let lsof = await execFileAsync("/usr/sbin/lsof", [
        "-a",
        "-d",
        "cwd",
        "-Fn",
        "-p",
        String(pid),
      ]);
      if (!lsof.ok) {
        lsof = await execFileAsync("lsof", [
          "-a",
          "-d",
          "cwd",
          "-Fn",
          "-p",
          String(pid),
        ]);
      }
      if (lsof.ok) {
        const nLine = lsof.stdout.split("\n").find((l) => l.startsWith("n/"));
        if (nLine) cwd = await realpath(nLine.slice(1)).catch(() => nLine.slice(1));
      } else {
        incomplete = true;
      }
      if (norm.exists && cwd && pathInsideOrEqual(cwd, norm.targets)) {
        return { held: true, pid, subcommand: parsed.subcommand };
      }
      for (const arg of parsed.pathArgs) {
        if (await matchArgPath(arg, cwd)) {
          return { held: true, pid, subcommand: parsed.subcommand };
        }
      }
    }
    return incomplete ? { held: "unknown" } : { held: false };
  }

  return { held: "unknown" };
}

function recordBrokenLockEvent(
  store: DelegationStore | undefined,
  payload: {
    lock: CopyLockKind;
    reason: StaleLockReason;
    ageMs: number;
    restored: boolean;
  },
  nowMs: number,
): void {
  if (!store) return;
  try {
    store.recordTaskEvent("copy_lock.broken", payload, nowMs);
  } catch {
    /* §48.2 п.8: сбой записи захвату не мешает */
  }
}

export interface RestoreReleaseCopyLockOptions {
  repo?: string;
  gitDir?: string;
  instanceState?: OrchestratorInstanceState;
  instanceId?: string;
  store?: DelegationStore;
  now?: () => number;
  copyHeldByGit?: (copyPath: string) => Promise<CopyHeldByGitResult>;
  procStartEpochMs?: (pid: number) => number | null | Promise<number | null>;
}

/** Restore under the durable release lock, even after a plugin reload (§48.2 пп. 4–6). */
export async function restoreReleaseCopyLock(
  git: Git,
  lockPath: string,
  owner: string,
  branch: string,
  head: string | null,
  t: T,
  opts?: RestoreReleaseCopyLockOptions,
): Promise<string | null> {
  const nowFn = opts?.now ?? Date.now;
  const instState = opts?.instanceState;
  const alreadyHeld = instState?.heldCopyLocks.get(lockPath)?.owner === owner;
  if (!alreadyHeld) {
    if (instState?.isReloadGateClosed(nowFn())) {
      throw new OrchestratorError(
        PLUGIN_RELOADING_CODE,
        t("rel.pluginReloading"),
      );
    }
    if (instState?.heldCopyLocks.has(lockPath)) {
      return `copy lock is already held in this instance: ${lockPath}`;
    }
    instState?.heldCopyLocks.set(lockPath, {
      owner,
      label: "восстановление копии",
    });
  }
  try {
    let content: string;
    let recreated = false;
    try {
      content = readFileSync(lockPath, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      // The previous attempt can have verified the copy and removed the
      // lock just before BB exited. Recheck under a fresh exclusive lock.
      content = formatLockContent({
        pid: process.pid,
        createdAtRaw: new Date(nowFn()).toISOString(),
        branch,
        head,
        owner,
        restoreReserved: true,
        sync: null,
      });
      writeFileSync(lockPath, content, { flag: "wx" });
      recreated = true;
    }
    const lock = parseLock(content);
    if (!lock || lock.owner !== owner) {
      return `copy lock is held by another owner: ${lockPath}`;
    }
    const callerInstanceId =
      opts?.instanceId ?? instState?.instanceId ?? null;
    const ownerParsed = parseLockOwner(lock.owner);
    const liveness = recreated
      ? ({ alive: true } as const)
      : await checkLockOwnerLiveness(lock, callerInstanceId, opts?.procStartEpochMs);
    // §48.2 п.4: экземпляр-владелец не жив (или это сам вызывающий экземпляр).
    const isSameCaller =
      !recreated &&
      lock.pid === process.pid &&
      callerInstanceId !== null &&
      ownerParsed.instanceId === callerInstanceId;
    if (liveness.alive && !recreated && !isSameCaller) {
      return `copy lock is held by a live owner: ${lockPath}`;
    }
    // §48.2 п.3: живой пишущий git защищает копию.
    if (!recreated && opts?.repo) {
      const checkGit = opts.copyHeldByGit ?? copyHeldByGit;
      const gitHeld = await checkGit(opts.repo);
      if (gitHeld.held === true) {
        return `copy is held by live git (pid ${gitHeld.pid}, ${gitHeld.subcommand})`;
      }
      if (gitHeld.held === "unknown") {
        const ageMs =
          lock.createdAtMs !== null ? nowFn() - lock.createdAtMs : 0;
        if (lock.createdAtMs === null || ageMs < UNKNOWN_GIT_GRACE_MS) {
          return `cannot verify live git processes for ${opts.repo}`;
        }
      }
    }
    // §48.2 п.5: для копии координатора первый шаг — отмена sync:…
    let restoreHead = head;
    if (lock.sync) {
      const gitDir = opts?.gitDir ?? dirname(lockPath);
      const syncErr = await rollbackSyncState(git, gitDir, lock.sync, t);
      if (syncErr) return syncErr;
      if (restoreHead === null && branch === lock.sync.branch) {
        const ref = await git(["rev-parse", "--verify", "--quiet", `refs/heads/${lock.sync.branch}`]);
        if (ref.exitCode !== 0 || ref.stdout.trim() !== lock.sync.sha) {
          restoreHead = lock.sync.sha;
        }
      }
    }
    const error = await restoreCopy(git, branch, restoreHead, t);
    if (error) return error;
    if (readFileSync(lockPath, "utf8") !== content) {
      return `copy lock changed: ${lockPath}`;
    }
    rmSync(lockPath);
    if (!recreated && !liveness.alive) {
      const nowMs = nowFn();
      recordBrokenLockEvent(
        opts?.store,
        {
          lock: ownerParsed.lockKind,
          reason: liveness.reason,
          ageMs:
            lock.createdAtMs !== null
              ? Math.max(0, nowMs - lock.createdAtMs)
              : 0,
          restored: true,
        },
        nowMs,
      );
    }
    return null;
  } finally {
    if (!alreadyHeld) {
      const cur = instState?.heldCopyLocks.get(lockPath);
      if (cur?.owner === owner) instState?.heldCopyLocks.delete(lockPath);
    }
  }
}

export interface AcquireCopyLockOptions {
  /** §48.2 п.1: владелец замка обязателен. */
  owner: string;
  /** Подпись для selfReloadBlockers (§48.3 п.1). */
  label?: string;
  instanceState?: OrchestratorInstanceState;
  store?: DelegationStore;
  gitDir?: string;
  /** Каталог для проверки copyHeldByGit (для live-checkout — служебная копия). */
  gitCheckDir?: string;
  now?: () => number;
  t?: T;
  copyHeldByGit?: (copyPath: string) => Promise<CopyHeldByGitResult>;
  procStartEpochMs?: (pid: number) => number | null | Promise<number | null>;
}

/**
 * §14 check 4 + §48.2 (r34.72, PLUG-595): синхронный вход (ворота + heldCopyLocks),
 * владелец — экземпляр плагина, проверка живого пишущего git, отмена sync:…,
 * восстановление ветки без сверки HEAD, атомарное снятие протухшего замка и
 * запись события `copy_lock.broken`.
 */
export async function acquireCopyLock(
  git: Git,
  repo: string,
  lockPath: string,
  opts: AcquireCopyLockOptions,
): Promise<() => void> {
  const t = opts.t ?? T_RU;
  const nowFn = opts.now ?? Date.now;
  const owner = opts.owner;
  const instState = opts.instanceState;
  const label = opts.label ?? "восстановление копии";
  const inProgress = (extra?: string) =>
    new OrchestratorError(
      "merge-in-progress",
      extra
        ? `a merge is already running in ${repo} (${extra}; lock ${lockPath})`
        : `a merge is already running in ${repo} (lock ${lockPath})`,
    );

  // §48.2 п.6: один синхронный шаг до чтения замка, запуска git и любых изменений.
  if (instState?.isReloadGateClosed(nowFn())) {
    throw new OrchestratorError(
      PLUGIN_RELOADING_CODE,
      t("rel.pluginReloading"),
    );
  }
  if (instState?.heldCopyLocks.has(lockPath)) {
    throw inProgress();
  }
  instState?.heldCopyLocks.set(lockPath, { owner, label });

  const callerInstanceId =
    instState?.instanceId ?? parseLockOwner(owner).instanceId;
  const checkGit = opts.copyHeldByGit ?? copyHeldByGit;
  const gitCheckDir = opts.gitCheckDir ?? repo;
  let acquired = false;

  try {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        writeFileSync(
          lockPath,
          formatLockContent({
            pid: process.pid,
            createdAtRaw: new Date(nowFn()).toISOString(),
            branch: null,
            head: null,
            owner,
            restoreReserved: false,
            sync: null,
          }),
          { flag: "wx" },
        );
        acquired = true;
        return () => {
          const cur = instState?.heldCopyLocks.get(lockPath);
          if (cur?.owner === owner) {
            instState?.heldCopyLocks.delete(lockPath);
          }
          try {
            if (parseLock(readFileSync(lockPath, "utf8"))?.owner !== owner) {
              return;
            }
            rmSync(lockPath, { force: true });
          } catch {
            /* releasing the lock is best-effort */
          }
        };
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") {
          throw new OrchestratorError(
            "git-failed",
            `cannot create merge lock ${lockPath}: ${message(e)}`,
          );
        }
      }
      let content: string;
      try {
        content = readFileSync(lockPath, "utf8");
      } catch {
        continue; // vanished between create and read — retry
      }
      const info = parseLock(content);
      if (!info) {
        throw inProgress();
      }
      const liveness = await checkLockOwnerLiveness(
        info,
        callerInstanceId,
        opts.procStartEpochMs,
      );
      if (liveness.alive) {
        throw inProgress();
      }
      // A coordinator release owns restoration until its journal confirms
      // that every check group has stopped. Generic lock breakers must wait.
      if (info.restoreReserved) {
        throw inProgress();
      }
      // §48.2 п.3: живой пишущий git защищает копию даже при протухшем владельце.
      const gitHeld = await checkGit(gitCheckDir);
      if (gitHeld.held === true) {
        throw inProgress(`git pid ${gitHeld.pid} (${gitHeld.subcommand})`);
      }
      if (gitHeld.held === "unknown") {
        const ageMs =
          info.createdAtMs !== null ? nowFn() - info.createdAtMs : 0;
        if (info.createdAtMs === null || ageMs < UNKNOWN_GIT_GRACE_MS) {
          throw inProgress("live git check unavailable");
        }
      }
      // §48.2 п.4 + §64.7 п.6: сначала отмена sync:…, затем restoreCopy по SHA
      // из замка (`info.head`), чтобы не раскладывать сдвинувшуюся ветку по имени.
      let restored = false;
      let restoreHead = info.head;
      if (info.sync) {
        const gitDir = opts.gitDir ?? dirname(lockPath);
        const syncErr = await rollbackSyncState(git, gitDir, info.sync, t);
        if (syncErr) {
          throw new OrchestratorError(
            "copy-not-restored",
            t("mg.staleLock", {
              path: lockPath,
              target: `${info.sync.branch}@${sha7(info.sync.sha)}`,
              error: syncErr,
            }),
            t("mg.manualFixHint", { repo }),
          );
        }
        if (restoreHead === null && info.branch === info.sync.branch) {
          const ref = await git(["rev-parse", "--verify", "--quiet", `refs/heads/${info.sync.branch}`]);
          if (ref.exitCode !== 0 || ref.stdout.trim() !== info.sync.sha) {
            restoreHead = info.sync.sha;
          }
        }
        restored = true;
      }
      if (info.branch) {
        const restoreError = await restoreCopy(git, info.branch, restoreHead, t);
        if (restoreError) {
          throw new OrchestratorError(
            "copy-not-restored",
            t("mg.staleLock", {
              path: lockPath,
              target: info.branch,
              error: restoreError,
            }),
            t("mg.manualFixHint", { repo }),
          );
        }
        restored = true;
      }
      const stolen = `${lockPath}.stolen-${process.pid}-${attempt}-${randomBytes(4).toString("hex")}`;
      try {
        renameSync(lockPath, stolen);
      } catch {
        continue; // another breaker won or the owner released — retry
      }
      let stolenContent: string | null = null;
      try {
        stolenContent = readFileSync(stolen, "utf8");
      } catch {
        /* unreadable — treated as not ours */
      }
      if (stolenContent !== content) {
        try {
          renameSync(stolen, lockPath);
        } catch {
          /* a third party already claimed the path — leave it */
        }
        throw inProgress();
      }
      rmSync(stolen, { force: true });
      const nowMs = nowFn();
      const { lockKind } = parseLockOwner(info.owner);
      recordBrokenLockEvent(
        opts.store,
        {
          lock: lockKind,
          reason: liveness.reason,
          ageMs:
            info.createdAtMs !== null
              ? Math.max(0, nowMs - info.createdAtMs)
              : 0,
          restored,
        },
        nowMs,
      );
    }
    throw inProgress();
  } finally {
    if (!acquired) {
      const cur = instState?.heldCopyLocks.get(lockPath);
      if (cur?.owner === owner) {
        instState?.heldCopyLocks.delete(lockPath);
      }
    }
  }
}

/**
 * §14: the executor copy is confirmed deleted — `bb environment show`
 * answers `HTTP 404 environment_not_found`, a removed thread `thread not
 * found`. A gone copy's result can no longer change, so the §16.2 check
 * is skipped. Any other lookup error is `stale-check-failed`.
 */
export function isEnvironmentGone(e: unknown): boolean {
  return /environment_not_found|thread not found|HTTP 404/i.test(
    message(e),
  );
}

/**
 * §16.2: compare the recorded `result_sha` to the executor copy's HEAD.
 * The env comes from `result_env_id`, else the executor thread's
 * environment. A copy confirmed gone (no env record, no path, 404) skips
 * the check; a copy that cannot be read refuses `stale-check-failed`.
 */
async function checkStaleResult(
  row: DelegationRow,
  resultSha: string,
  deps: MergeDeps,
  repo?: string,
): Promise<void> {
  const t = deps.t ?? T_RU;
  // §6.3 п.4 (PLUG-486, ADR-0070): remote delegations NEVER look up local
  // `deps.environment`/`deps.environmentById` or run `deps.git(env.path, ...)`.
  // Verify against `refs/heads/<result_branch>` in the coordinator's local repo
  // and `task_remote_epochs.last_pulled_sha` instead.
  if (row.remote_host_id != null || row.remote_epoch != null) {
    if (row.result_branch && repo) {
      const ref = `refs/heads/${row.result_branch}`;
      const exists = await deps.git(repo, [
        "show-ref",
        "--verify",
        "--quiet",
        ref,
      ]);
      if (exists.exitCode === 0) {
        const rev = await deps.git(repo, [
          "rev-parse",
          "--verify",
          `${ref}^{commit}`,
        ]);
        if (rev.exitCode !== 0) {
          throw new OrchestratorError(
            "stale-check-failed",
            t("mg.readHeadFailed", {
              path: repo,
              detail: (rev.stderr || rev.stdout).trim() || "no output",
            }),
          );
        }
        const tip = rev.stdout.trim();
        if (tip !== resultSha) {
          throw new OrchestratorError(
            "stale-result",
            t("mg.staleResult", {
              head: tip.slice(0, 7),
              sha: sha7(resultSha),
            }),
            t("mg.staleResultHint"),
          );
        }
      }
    }
    const epochRow = deps.store.getRemoteEpoch(row.task_key);
    if (
      epochRow &&
      epochRow.active_delegation_id === row.id &&
      epochRow.last_pulled_sha &&
      epochRow.last_pulled_sha !== resultSha
    ) {
      throw new OrchestratorError(
        "stale-result",
        t("mg.staleResult", {
          head: epochRow.last_pulled_sha.slice(0, 7),
          sha: sha7(resultSha),
        }),
        t("mg.staleResultHint"),
      );
    }
    return;
  }
  const lookup = row.result_env_id
    ? () => deps.environmentById?.(row.result_env_id as string)
    : row.thread_id
      ? () => deps.environment(row.thread_id as string)
      : null;
  if (!lookup) return;
  let env: { path?: string | null } | null;
  try {
    env = (await lookup()) ?? null;
  } catch (e) {
    if (isEnvironmentGone(e)) return;
    throw new OrchestratorError(
      "stale-check-failed",
      t("mg.readCopyFailed", { error: message(e) }),
    );
  }
  if (!env?.path) return;
  const head = await deps.git(env.path, ["rev-parse", "HEAD"]);
  if (head.exitCode !== 0) {
    throw new OrchestratorError(
      "stale-check-failed",
      t("mg.readHeadFailed", {
        path: env.path,
        detail: (head.stderr || head.stdout).trim() || "no output",
      }),
    );
  }
  if (head.stdout.trim() !== resultSha) {
    throw new OrchestratorError(
      "stale-result",
      t("mg.staleResult", {
        head: head.stdout.trim().slice(0, 7),
        sha: sha7(resultSha),
      }),
      t("mg.staleResultHint"),
    );
  }
}

/** `[orchestrator] …` to the delegation's coordinator (§5.4 transport). */
async function notifyCoordinator(
  row: DelegationRow,
  text: string,
  deps: MergeDeps,
): Promise<void> {
  if (deps.store.isRoleDetached(row.coordinator_thread_id)) return;
  try {
    await deps.threads.send({
      threadId: row.coordinator_thread_id,
      mode: "queue-if-active",
      input: [{ type: "text", text: `[orchestrator] ${text}`, mentions: [] }],
    });
  } catch (e) {
    // §61.1 п.3 (PLUG-578): only confirmed deletion detaches a coordinator.
    if (isThreadDeletedError(e)) deps.markCoordinatorGone?.(row.coordinator_thread_id);
    deps.log?.warn?.(
      `orchestrator: notify ${row.coordinator_thread_id}: ${message(e)}`,
    );
  }
}

async function comment(
  row: DelegationRow,
  text: string,
  deps: MergeDeps,
): Promise<void> {
  try {
    await runChecked(deps.bbCli, [
      "tasks",
      "comment",
      row.task_key,
      "--body",
      text,
    ]);
  } catch (e) {
    deps.log?.warn?.(
      `orchestrator: comment on ${row.task_key}: ${message(e)}`,
    );
  }
}

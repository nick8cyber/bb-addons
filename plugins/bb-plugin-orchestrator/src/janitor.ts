/**
 * §15/§16 janitor — background cleanup of merged executor copies, their
 * branches and threads (ADR-0024, owner decision 11.11). Removes only
 * what is provably merged on `origin` and clean; unmerged or dirty copies
 * are only reported.
 *
 * §16.3: threads are removed by archiving only (`bb environment cleanup`
 * is never called — BB frees the copy once every thread of the env is
 * archived). Before archiving, the full cascade — children and hidden
 * forks recursively — is built and conditions 1–5 are checked for every
 * env of the cascade; condition 4 covers every non-archived cascade
 * member — including members with no env of their own — and every live
 * thread of those envs (`idle`/`error` only, `queuedWork = none`, no
 * active delegation, no pending request). `scope` picks the
 * candidates: `workers` (default) covers dispatch threads
 * (`originPluginId=tasks`) and threads with a parent; `all` also covers
 * root chats. A `bb/` branch is deleted only on a later run, once its
 * copy no longer exists. «Влита» is ancestry or `git cherry` with no
 * «+» (patch-id equivalence — a squash of several commits is not
 * recognized; such copies only go to the report).
 * Own commits are the *reachable* commits of the copy's branch:
 * `rev-list --count <«Created from»>..<tip>` (PLUG-195: strictly from
 * the creation entry — no reflog-type parsing). «Ничего не
 * теряется»: every commit the copy's HEAD or its branch ever pointed
 * at (the whole `git log -g`, plus the copy-scoped `refs/worktree/*`
 * and `refs/bisect/*` with their reflogs, PLUG-202/203) — and every
 * ancestor of those positions not on origin — is an ancestor of a
 * remote target or patch-equivalent (`patch-id --verbatim`, the
 * commit itself, `rev-list --no-walk`; an empty commit only as an
 * ancestor). `--stable` normalizes whitespace — a tab-vs-spaces
 * patch collides (PLUG-202) — so `git cherry` only pre-filters and
 * the verdict is the verbatim id.
 * The merge-tree content sign is NOT used for removal (PLUG-201):
 * merge drivers fake it — a configured `ours`, the built-in `union`
 * from `.gitattributes`, a driver name with `=` that `-c` cannot
 * express — three confirmed losses in a row. A commit that is neither
 * (a `reset`-orphaned or detached commit, an unpublished pre-amend
 * version, an «A» in a net-zero «A + revert A») keeps the copy
 * (`unpushed-commits`), or reports it once abandoned. The rule is
 * re-run immediately before archiving — together with the
 * unfinished merge/rebase/cherry-pick check — and for a copy-less
 * `bb/` branch — over the branch's own reflog before `update-ref -d`
 * against the verified tip (`branch-unpushed`), since deleting the
 * branch erases it. The content sign survives ONLY as a report
 * flag: a copy whose branch `git merge-tree --write-tree` (run with
 * attributes disabled — `--attr-source=<empty tree>` plus
 * `-c core.attributesFile=/dev/null`, so no merge driver can run)
 * reproduces the target tree while its commits failed is reported
 * «похоже, влито squash — проверьте и удалите вручную»
 * (`squash-suspect`), never removed. The file-content/`git cherry`
 * sign joins it as a second report-only flag (PLUG-250): every file
 * the tip changed against the merge-base equal to its version on a
 * target — or a `git cherry` with no «+» at all — is reported
 * «содержимое совпадает с целью — проверьте и удалите вручную»
 * (`content-on-target`), never removed. A copy carrying submodules
 * (`.gitmodules`, `$GIT_DIR/modules` or a gitlink `160000` index
 * entry, PLUG-203) is never removed — their objects live inside the
 * copy's git dir and no origin check covers them. The same holds for
 * nested git storage found by a full filesystem walk of the copy
 * (any `.git` below the root or a bare `HEAD`+`objects/`+`refs/`
 * layout, ignored directories included; `nested-repo`). `git
 * worktree prune` is never invoked — it erases the HEAD reflog of a
 * manually deleted copy, the last pointer to its commits (PLUG-203).
 *
 * §16.4: on `thread.archived` AND `thread.deleted` (r29) of an executor
 * whose copy is still dirty, the state is saved into
 * `refs/orchestrator/rescue/<thr>` (`-<N>` for a changed repeat
 * snapshot — trees `^{tree}`/`^2^{tree}`/`^3^{tree}` are compared and an
 * identical snapshot writes nothing) via a stash object including
 * untracked files (temporary index + `--pathspec-from-file`) —
 * unconditionally, even with the janitor disabled — and the
 * coordinator gets a restore command into a *new* worktree, plus a
 * line when the snapshot is incomplete or failed (`снимок НЕ удался
 * (<шаг>: <ошибка>)`). Silence only when another live thread shares
 * the env; a gone copy is journal-only. The ref is created atomically
 * (`update-ref <ref> <sha> ""`), rescues of one thread are serialized
 * by an in-plugin queue, and every attempt lands in the
 * `janitor_rescues` table that `janitor report` reads. The janitor
 * never deletes refs under `refs/orchestrator/`.
 *
 * «Влитая копия»: the copy's HEAD and the copy's own branch (the env's
 * `branchName`, when it exists and differs from the checked-out one)
 * are ancestors of remote-tracking refs only — `origin/<protected>` or
 * the env's `mergeBaseBranch` resolved under `refs/remotes/origin/` —
 * checked right after this run's successful `git fetch` (a failed
 * fetch skips the whole repository). Local-only merges never count.
 * Other local branches are shared repo-wide and do not belong to the
 * copy — an unmerged foreign branch never blocks a copy's removal.
 */
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
  type Dirent,
} from "node:fs";
import {
  lstat,
  readdir,
  readlink as readlinkP,
  realpath,
  rmdir,
  stat as statP,
} from "node:fs/promises";
import { execFile as nodeExecFile, spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { runJson, type BbCli, type BbCliResult } from "./bb-cli.js";
import { T_RU, type T } from "./i18n/index.js";
import { isDefaultCmdRunner, type CmdRunner } from "./cmd.js";
import { environmentShowVerdict } from "./coordinator-worktrees.js";
import {
  createGitLauncher,
  isGitLauncherFailedError,
  type GitLauncher,
  type GitLauncherOptions,
} from "./git-launcher.js";
import { createGitPool, mapOrdered } from "./git-pool.js";
import {
  buildPatchFormat,
  createCommitProps,
  type CommitPropsCache,
} from "./commit-props.js";
import type { JanitorConfig, JanitorConfigLoad } from "./janitor-config.js";
import {
  cleanupRemoteDelegationOrEnqueue,
  drainRemoteCleanupQueue,
} from "./remote-delegate.js";
import type { WorkerPoolHealth } from "./worker-pool.js";
import { sha256Hex } from "./worker-pool-contract.js";
import type {
  CoordinatorWorktreeStore,
  DelegationStore,
  JanitorItemRow,
  JanitorItemState,
  JanitorMergedProofRow,
  JanitorRescueRow,
  JanitorRunRow,
  JanitorStore,
  JanitorUpsertItemFields,
} from "./store.js";

const DAY_MS = 24 * 60 * 60_000;
const GIT_TIMEOUT_MS = 30_000;

/** §62.6 п.1 (PLUG-554): maximum concurrent read-only git commands per pass. */
export const JANITOR_GIT_POOL = 5;
/** §62.6 п.2 (PLUG-554): maximum concurrent `git fetch --prune origin` calls per pass. */
export const JANITOR_FETCH_POOL = 4;
/** §63.2 п.1 (PLUG-644): page size for `bb environment list --limit/--offset`. */
export const ENVS_PAGE = 1000;
/** §63.2 п.4 (PLUG-644): hard row ceiling per environment list pass. */
export const ENVS_MAX_ROWS = 20_000;
/** §63.4 (PLUG-644): max `bb environment show` gone-confirmations per pass. */
export const ENV_GONE_CHECKS_MAX = 20;
/** §63.5 (PLUG-644): max gap between checks before `afterMerge` restarts. */
export const MERGED_STREAK_GAP_MS = 48 * 3_600_000;

const FULL_SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const MERGED_PROOF_RETENTION_MS = 30 * DAY_MS;
const CASCADE_GRAPH_REUSE_MS = 10_000;
const LEDGER_BATCH_LIMIT = 100;

/** §62.10 п.2 (PLUG-554) & §63.6 (PLUG-644): per-pass timing and work counters (no paths, branches, or SHAs). */
export interface JanitorTimings {
  totalMs: number;
  envsMs: number;
  fetchMs: number;
  threadsMs: number;
  propsMs: number;
  copiesMs: number;
  fastMs: number;
  branchesMs: number;
  applyMs: number;
  ledgerMs: number;
  gitCommands: number;
  threadReads: number;
  cascades: number;
  envs: number;
  copies: number;
  branches: number;
  propsHits: number;
  propsMisses: number;
  launcherRestarts: number;
}

/**
 * §62.7 (PLUG-554): in-pass cache and batch writer for `janitor_items`.
 * Reads `janitor_items` once per pass, keeps O(1) indexes by `env_id` and
 * `branch`, batches normal rows (`kept`, `reported`, closing vanished rows)
 * in transactions of up to 100 via `upsertItems`, and writes `removing` /
 * `removed` rows immediately (propagating failures before deletion).
 */
export class JanitorLedger {
  private readonly store: JanitorStore;
  private readonly enabled: boolean;
  private readonly batchLimit: number;
  private readonly onFlushMs?: (ms: number) => void;
  private readonly byEnvId = new Map<string, JanitorItemRow>();
  private readonly byBranch = new Map<string, Set<string>>();
  private readonly pending = new Map<
    string,
    { envId: string; fields: JanitorUpsertItemFields; at: number }
  >();

  constructor(
    store: JanitorStore,
    opts: {
      enabled: boolean;
      batchLimit?: number;
      onFlushMs?: (ms: number) => void;
    },
  ) {
    this.store = store;
    this.enabled = opts.enabled;
    this.batchLimit = Math.max(1, opts.batchLimit ?? LEDGER_BATCH_LIMIT);
    this.onFlushMs = opts.onFlushMs;
    const t0 = performance.now();
    const initial = store.items();
    this.onFlushMs?.(performance.now() - t0);
    for (const row of initial) {
      this.indexRow(row);
    }
  }

  private indexRow(row: JanitorItemRow): void {
    const prev = this.byEnvId.get(row.env_id);
    if (prev?.branch && prev.branch !== row.branch) {
      const set = this.byBranch.get(prev.branch);
      if (set) {
        set.delete(row.env_id);
        if (set.size === 0) this.byBranch.delete(prev.branch);
      }
    }
    this.byEnvId.set(row.env_id, row);
    if (row.branch) {
      let set = this.byBranch.get(row.branch);
      if (!set) {
        set = new Set();
        this.byBranch.set(row.branch, set);
      }
      set.add(row.env_id);
    }
  }

  private mergeRow(
    envId: string,
    fields: JanitorUpsertItemFields,
    at: number,
  ): JanitorItemRow {
    const prev = this.byEnvId.get(envId);
    return {
      env_id: envId,
      project_id: fields.projectId ?? prev?.project_id ?? null,
      thread_id: fields.threadId ?? prev?.thread_id ?? null,
      path: fields.path ?? prev?.path ?? null,
      branch: fields.branch ?? prev?.branch ?? null,
      state: fields.state,
      reason:
        fields.reason !== undefined ? fields.reason : (prev?.reason ?? null),
      size_kb:
        fields.sizeKb !== undefined ? fields.sizeKb : (prev?.size_kb ?? null),
      first_seen_at:
        fields.firstSeenAt !== undefined
          ? fields.firstSeenAt
          : (prev?.first_seen_at ?? null),
      last_checked_at: at,
      removed_at:
        fields.removedAt !== undefined
          ? fields.removedAt
          : (prev?.removed_at ?? null),
      tip_sha: fields.tipSha ?? prev?.tip_sha ?? null,
    };
  }

  item(envId: string): JanitorItemRow | undefined {
    return this.byEnvId.get(envId);
  }

  items(): JanitorItemRow[] {
    return [...this.byEnvId.values()];
  }

  findBranchOwner(
    branch: string,
    excludeEnvId: string,
  ): JanitorItemRow | undefined {
    const ids = this.byBranch.get(branch);
    if (!ids) return undefined;
    for (const id of ids) {
      if (id !== excludeEnvId) return this.byEnvId.get(id);
    }
    return undefined;
  }

  pendingCount(): number {
    return this.pending.size;
  }

  upsert(envId: string, fields: JanitorUpsertItemFields, at: number): void {
    const merged = this.mergeRow(envId, fields, at);
    this.indexRow(merged);
    if (!this.enabled) return;
    this.pending.set(envId, {
      envId,
      fields: {
        projectId: merged.project_id,
        threadId: merged.thread_id,
        path: merged.path,
        branch: merged.branch,
        state: merged.state,
        reason: merged.reason,
        sizeKb: merged.size_kb,
        firstSeenAt: merged.first_seen_at,
        removedAt: merged.removed_at,
        tipSha: merged.tip_sha,
      },
      at,
    });
    if (this.pending.size >= this.batchLimit) {
      this.flush();
    }
  }

  /** §62.7 п.4: write `removing`/`removed` synchronously before/after deletion; errors propagate. */
  upsertImmediate(
    envId: string,
    fields: JanitorUpsertItemFields,
    at: number,
  ): void {
    const merged = this.mergeRow(envId, fields, at);
    if (this.enabled) {
      const t0 = performance.now();
      this.store.upsertItem(envId, fields, at);
      this.onFlushMs?.(performance.now() - t0);
    }
    this.pending.delete(envId);
    this.indexRow(merged);
  }

  flush(): void {
    if (!this.enabled || this.pending.size === 0) return;
    const entries = [...this.pending.values()];
    const t0 = performance.now();
    this.store.upsertItems(entries);
    this.onFlushMs?.(performance.now() - t0);
    this.pending.clear();
  }
}

/** release r11.39 «Уборка копий после итога» п.6 (PLUG-602): срок разбора
 * одной копии в `taskCleanup`, от начала её разбора. */
export const COPY_CLEANUP_MAX_MS = 120_000;
/** Там же: копия без живых тредов убирается и после срока — столько
 * получают подтверждающее чтение списка и `bb environment cleanup`. */
const COPY_REMOVE_MIN_MS = 60_000;
/** Срок команды `bb` по умолчанию (`createBbCli`). */
const BB_CLI_TIMEOUT_MS = 60_000;
/** Причины «не удалось узнать»: после срока копии они значат не факт о
 * копии, а оборванную сроком команду, — итогом становится `cleanup-timeout`. */
const COPY_UNPROVEN_REASONS = new Set([
  "threads-unknown",
  "interactions-pending",
  "process-unknown",
  "status-failed",
  "hidden-unknown",
  "unpushed-unknown",
  "archive-failed",
]);
/**
 * §15 cond 4 (ревизия 25): only `idle`/`error` threads are quiescent.
 * `active`, `pending`, `starting`, `stopping` and every unknown status
 * keep the copy.
 */
const QUIESCENT_THREAD_STATUSES = new Set(["idle", "error"]);
const BRANCH_PREFIX = "bb/";
/**
 * Kept-reasons meaning «could not evaluate», not a real env state —
 * they never clear the announced-abandoned list (§15, PLUG-192): a
 * transient failure must not cause the same env to be announced again.
 */
const TRANSIENT_KEEPS = new Set([
  "fetch-failed",
  "threads-unknown",
  "not-a-repo",
  "missing-path",
  "no-head",
  "status-failed",
  "unfinished-unknown",
  "unpushed-unknown",
  "archive-failed",
  "cascade-env-external",
  "cascade-changed",
  "interactions-pending",
  "submodules-unknown",
  "nested-unknown",
  "hidden-unknown",
]);

export interface JanitorLog {
  info?(message: string): void;
  warn?(message: string): void;
  error?(message: string): void;
}

export interface JanitorThreads {
  send(args: {
    threadId: string;
    mode: "queue-if-active";
    input: unknown[];
  }): Promise<unknown>;
  /**
   * §17.4 (С7): paged SDK `threads.list` — the janitor reads every
   * thread (live, archived, hidden) in bounded pages instead of one
   * `bb thread list --json` dump that stops fitting the CLI buffer at
   * ~5700 threads. Absent on older wiring → the CLI list is the
   * fallback.
   */
  list?(args: {
    includeHidden?: boolean;
    archived?: boolean;
    limit?: number;
    offset?: number;
  }): Promise<unknown>;
}

/** §15.2 r34.38: normative `git update-index` command forms — `--stdin`
 * is always the last argument. Tests import these constants verbatim. */
export const UPDATE_INDEX_CLEAR_FLAGS_ARGS = [
  "update-index",
  "--no-skip-worktree",
  "--no-assume-unchanged",
  "-z",
  "--stdin",
];
export const UPDATE_INDEX_ADD_REMOVE_ARGS = [
  "update-index",
  "--add",
  "--remove",
  "-z",
  "--stdin",
];
export const UPDATE_INDEX_FORCE_REMOVE_ARGS = [
  "update-index",
  "--force-remove",
  "-z",
  "--stdin",
];
export const UPDATE_INDEX_ADD_ARGS = [
  "update-index",
  "--add",
  "-z",
  "--stdin",
];

export interface PathInsideFsOps {
  realpath?(path: string): Promise<string>;
  lstat?(path: string): Promise<unknown>;
}

export interface PathInsideChecker {
  pathInside(
    parent: string,
    child: string,
    vanished?: Set<string>,
  ): Promise<boolean>;
  anyInside(
    parent: string,
    children: readonly string[],
    vanished?: Set<string>,
  ): Promise<boolean>;
  isEntryMissing(path: string): Promise<boolean>;
  forget(path: string): void;
}

type RequiredPathInsideFsOps = Required<PathInsideFsOps>;

const defaultPathInsideFs: RequiredPathInsideFsOps = {
  realpath: (path) => realpath(path) as Promise<string>,
  lstat: (path) => lstat(path),
};

const pathInsideFsOps = (
  fsOps: PathInsideFsOps = {},
): RequiredPathInsideFsOps => ({
  realpath: fsOps.realpath ?? defaultPathInsideFs.realpath,
  lstat: fsOps.lstat ?? defaultPathInsideFs.lstat,
});

const fsErrorCode = (e: unknown): string | undefined =>
  typeof e === "object" && e !== null && "code" in e
    ? String((e as { code?: unknown }).code)
    : undefined;

const isVanishedFsError = (e: unknown): boolean => {
  const code = fsErrorCode(e);
  return code === "ENOENT" || code === "ENOTDIR";
};

const isSymbolicLinkStat = (value: unknown): boolean => {
  if (typeof value !== "object" || value === null) return false;
  const fn = (value as { isSymbolicLink?: unknown }).isSymbolicLink;
  if (typeof fn !== "function") return false;
  try {
    return Boolean((fn as () => boolean).call(value));
  } catch {
    return false;
  }
};

export function createPathInsideChecker(
  fsOps: PathInsideFsOps = {},
  options: { cache?: boolean } = {},
): PathInsideChecker {
  const ops = pathInsideFsOps(fsOps);
  const cacheEnabled = options.cache !== false;
  const cache = new Map<
    string,
    { resolved: string; kind: "realpath" | "broken-symlink" } | { kind: "missing" }
  >();
  type ChildResolution =
    | { outcome: "resolved"; resolved: string }
    | { outcome: "missing" }
    | { outcome: "fail-closed" };
  const inFlightParents = new Map<string, Promise<string | null>>();
  const inFlightChildren = new Map<string, Promise<ChildResolution>>();
  const remember = (
    path: string,
    resolved: string,
    kind: "realpath" | "broken-symlink",
  ) => {
    if (cacheEnabled) cache.set(path, { resolved, kind });
  };
  const rememberMissing = (path: string) => {
    if (cacheEnabled) cache.set(path, { kind: "missing" });
  };
  const resolveParent = async (parent: string): Promise<string | null> => {
    if (cacheEnabled) {
      const hit = cache.get(parent);
      if (hit && hit.kind === "realpath") return hit.resolved;
      const pending = inFlightParents.get(parent);
      if (pending) return pending;
    }
    const p = (async (): Promise<string | null> => {
      try {
        const rp = await ops.realpath(parent);
        remember(parent, rp, "realpath");
        return rp;
      } catch {
        return null;
      }
    })();
    if (cacheEnabled) {
      inFlightParents.set(parent, p);
      void p.finally(() => inFlightParents.delete(parent));
    }
    return p;
  };
  const resolveChild = async (
    child: string,
    vanished?: Set<string>,
  ): Promise<ChildResolution> => {
    if (cacheEnabled) {
      const hit = cache.get(child);
      if (hit) {
        if (hit.kind === "missing") {
          vanished?.add(child);
          return { outcome: "missing" };
        }
        return { outcome: "resolved", resolved: hit.resolved };
      }
      const pending = inFlightChildren.get(child);
      if (pending) {
        const res = await pending;
        if (res.outcome === "missing") vanished?.add(child);
        return res;
      }
    }
    const p = (async (): Promise<ChildResolution> => {
      let realpathError: unknown;
      try {
        const rc = await ops.realpath(child);
        remember(child, rc, "realpath");
        return { outcome: "resolved", resolved: rc };
      } catch (e) {
        realpathError = e;
      }
      let lst: unknown;
      try {
        lst = await ops.lstat(child);
      } catch (e) {
        if (isVanishedFsError(e)) {
          rememberMissing(child);
          return { outcome: "missing" };
        }
        return { outcome: "fail-closed" };
      }
      if (isSymbolicLinkStat(lst) && fsErrorCode(realpathError) === "ENOENT") {
        let dirReal: string;
        try {
          dirReal = await ops.realpath(dirname(child));
        } catch {
          return { outcome: "fail-closed" };
        }
        const link = join(dirReal, basename(child));
        remember(child, link, "broken-symlink");
        return { outcome: "resolved", resolved: link };
      }
      return { outcome: "fail-closed" };
    })();
    if (cacheEnabled) {
      inFlightChildren.set(child, p);
      void p.finally(() => inFlightChildren.delete(child));
    }
    const res = await p;
    if (res.outcome === "missing") vanished?.add(child);
    return res;
  };
  const resolvedChildInside = async (
    rp: string,
    child: string,
    vanished?: Set<string>,
  ): Promise<boolean> => {
    const childResolution = await resolveChild(child, vanished);
    if (childResolution.outcome === "missing") return false;
    if (childResolution.outcome === "fail-closed") return true;
    const prefix = rp.endsWith("/") ? rp : `${rp}/`;
    return childResolution.resolved.startsWith(prefix);
  };
  return {
    async pathInside(parent, child, vanished) {
      const rp = await resolveParent(parent);
      if (rp === null) return true;
      return resolvedChildInside(rp, child, vanished);
    },
    async anyInside(parent, children, vanished) {
      const rp = await resolveParent(parent);
      if (rp === null) return true;
      let inside = false;
      for (const child of children) {
        if (await resolvedChildInside(rp, child, vanished)) inside = true;
      }
      return inside;
    },
    async isEntryMissing(path) {
      try {
        await ops.lstat(path);
        return false;
      } catch (e) {
        return isVanishedFsError(e);
      }
    },
    forget(path) {
      cache.delete(path);
    },
  };
}

export interface JanitorDeps {
  store: DelegationStore;
  janitor: JanitorStore;
  bbCli: BbCli;
  cmd: CmdRunner;
  threads: JanitorThreads;
  projectCoordinator?(projectId: string): Promise<string | null>;
  loadConfig(): JanitorConfigLoad | Promise<JanitorConfigLoad>;
  now?: () => number;
  log?: JanitorLog;
  /** §18.1: the language catalog (defaults to T_RU). */
  t?: T;
  /**
   * §15 cond 5 / §15.3 seam — default captures a 2 s cached snapshot of
   * same-uid process CWDs (`/proc` on Linux, `lsof -Fn` on macOS).
   * `{ fresh: true }` bypasses the cache at pre-archive call sites.
   * `null` means the check cannot prove anything — the copy is then
   * kept with `process-unknown`.
   */
  hasProcessIn?: (
    path: string,
    opts?: ProcessCwdProbeOptions,
  ) => Promise<boolean | null>;
  /**
   * §16.9 (r34.8, PLUG-392): coordinator worktree bindings — an env
   * with a binding in state ≠ `removed`/`env-removed` is never
   * archived or cleaned, and a branch bound anywhere but `removed` is
   * unconditionally excluded from the branch sweep (§7).
   */
  worktrees?: CoordinatorWorktreeStore;
  /**
   * §15 «что смотрит»: id of the host this bb runs on. Envs advertising a
   * different `hostId` are skipped entirely — their copies are
   * unreachable to `git -C` anyway. An empty answer cannot prove
   * remoteness, so nothing is filtered then.
   */
  localHostId?: () => string | Promise<string>;
  /** §15.2 п.5: optional base worktrees root to sweep for empty thr_<id>-<n> shells. */
  worktreesRoot?: string;
  /** §8.2 п.3 (PLUG-487): external worker pool health service for `remote_cleanup_queue` drainage & `taskCleanup`. */
  workerPoolHealth?: WorkerPoolHealth;
  pathFs?: PathInsideFsOps;
  /** Optional seam for `nestedStorageIn` directory reads (tests). */
  nestedReaddir?: (dir: string) => Promise<Dirent[]>;
  /** Internal test seam (T23) to compare pool concurrency (default `JANITOR_GIT_POOL`). */
  gitPoolLimit?: number;
  /** Optional test seam (PLUG-644 T27–T29) to observe or wrap the per-pass git launcher. */
  createLauncher?: (opts: GitLauncherOptions) => GitLauncher;
  /** Optional test hooks for deterministic branch-delete race verification (§15.2). */
  branchDeleteHooks?: {
    beforePrepare?: (ctx: {
      commonDir: string;
      branch: string;
      tipSha: string;
    }) => Promise<void> | void;
    /**
     * `true` drops stdin without `commit`; `"stall"` skips writing
     * `commit` yet waits for its reply, so the line timeout fires
     * after `prepare: ok` (the git-held lock must still be released).
     */
    beforeCommit?: (ctx: {
      commonDir: string;
      branch: string;
      tipSha: string;
    }) => Promise<boolean | "stall" | void> | boolean | "stall" | void;
    /** Overrides the per-line reply timeout (default 15 s). */
    lineTimeoutMs?: number;
  };
}

interface EnvDto {
  id: string;
  projectId?: string | null;
  hostId?: string | null;
  path?: string | null;
  branchName?: string | null;
  mergeBaseBranch?: string | null;
  status?: string | null;
  environmentProviderId?: string | null;
  managed?: boolean;
  createdAt?: number | null;
  updatedAt?: number | null;
  /**
   * §17.4 (мелко 8): env lifecycle — a `ready` env already under
   * teardown/retire (`phase` ≠ `active`) is being destroyed by BB
   * itself; its missing directory is not user-actionable. Absent on
   * older BB → treated as `active`.
   */
  lifecycle?: { phase?: string | null } | null;
}

interface ThreadDto {
  id: string;
  status?: string | null;
  /** §17.4 (PLUG-219): a thread created mid-listing is excused from the
   * two-pass comparison (it can legitimately appear in one pass only). */
  createdAt?: number | null;
  /** §15 cond 4: anything but `none` keeps the copy. */
  queuedWork?: string | null;
  /** `bb thread list` precomputes this; absent on older BB → CLI fallback. */
  hasPendingInteraction?: boolean | null;
  archivedAt?: number | null;
  /** §16.4 r29: soft-deleted threads may still be reported by some BB
   * versions — a set `deletedAt` counts as not-live. */
  deletedAt?: number | null;
  updatedAt?: number | null;
  environmentId?: string | null;
  parentThreadId?: string | null;
  sourceThreadId?: string | null;
  originPluginId?: string | null;
  /** §15.2: sidebar visibility; absent/unknown is fail-closed retention. */
  visibility?: string | null;
}

export interface JanitorRunOptions {
  /** `--dry-run`: a report-mode pass even under `mode: "apply"`. */
  dryRun?: boolean;
}

export interface JanitorReportedItem {
  envId: string;
  projectId: string | null;
  path: string | null;
  branch: string | null;
  threadId: string | null;
  reason: string;
  /** §17.4 (PLUG-218): the ledger's `tip_sha`, when the row carries one. */
  tipSha?: string | null;
  /** §16.3: true when this env was not already reported as abandoned. */
  isNew?: boolean;
}

/** §17.4 (ревью PLUG-218): one removal of the run — the SHAs that make
 * `git branch <name> <sha>` restore possible (recover until gc). */
export interface JanitorRemovedItem {
  envId: string;
  branch: string | null;
  /** Git common dir of the repo the branch lives(d) in. */
  repo: string | null;
  /** Branch tip; for a copy — its own-branch tip, else HEAD. */
  tipSha: string | null;
  /** Copy HEAD at archive — copies only. */
  headSha: string | null;
}

export interface JanitorRunSummary {
  /** True when the run deleted (apply mode and not --dry-run). */
  applied: boolean;
  skipped?:
    | "disabled"
    | "invalid-config"
    | "unsupported-git"
    | "environments-unproven"
    | "git-launcher-failed";
  removedCopies: number;
  removedBranches: number;
  archivedThreads: number;
  /** §15.2 п.5: empty `thr_<id>-<n>` parent shell directories removed via rmdir. */
  emptyShellsRemoved: number;
  freedKb: number;
  /** Copies eligible for removal (in report mode — would remove). */
  ready: number;
  /**
   * §17.4 (С9): the ready copies themselves — «готова к удалению»
   * (what `apply` would remove), listed by `janitor run` and persisted
   * as ledger rows in report mode so `janitor report` can show them.
   */
  readyItems: JanitorReportedItem[];
  /** §17.4 (PLUG-218): what was actually removed this run, with SHAs —
   * `janitor run --json` prints it. */
  removedItems: JanitorRemovedItem[];
  /** `bb/` branches without a copy, merged (deleted when applied). */
  orphanBranches: number;
  kept: Record<string, number>;
  reported: JanitorReportedItem[];
  errors: string[];
  runId?: number;
  /** §62.10 п.2 (PLUG-554): per-pass timings and counters. */
  timings?: JanitorTimings;
}

/** §15 (r33.7) / release §2 п.2 + ADR-0024 п.2: аргументы автоочистки
 * копий задачи после подтверждённой публикации. */
export interface TaskCleanupArgs {
  taskKey: string;
  /** Каталог копии выкладки — отсюда общий git-dir репозитория. */
  repoPath: string;
  /** Опубликованный коммит — гейт «100% подтверждение origin». */
  publishedSha: string;
  /** Целевая ветка (`main`, `dev`, …) — `origin/<targetBranch>`. */
  targetBranch: string;
  /** release r11.39 п.5: разобрано копий из найденных на диске. Первый
   * вызов — сразу после подсчёта (`done = 0`). */
  onProgress?: (done: number, total: number) => void;
  /** release r11.39 п.2: `true` — остановиться. Спрашивается перед каждой
   * копией и перед удалением каждой ветки. */
  shouldStop?: () => boolean;
}

/** release r11.39 п.7: этапы замера — непересекающиеся отрезки прохода. */
export type TaskCleanupStage =
  | "checks"
  | "threadList"
  | "rescue"
  | "archive"
  | "envCleanup"
  | "branches";

export interface TaskCleanupStats {
  /** Копий найдено на диске. */
  copies: number;
  maxCopyMs: number;
  stagesMs: Record<TaskCleanupStage, number>;
}

export interface TaskCleanupKept {
  kind: "env" | "branch";
  id: string;
  reason: string;
}

export interface TaskCleanupSummary {
  /** Очистка не запускалась вовсе — гейт origin не подтверждён. */
  blocked?: "fetch-failed" | "not-confirmed" | "no-repo";
  envsRemoved: number;
  branchesRemoved: number;
  threadsArchived: number;
  /** Сколько грязных копий спасено в `refs/orchestrator/rescue/*`. */
  rescued: number;
  /** Что осталось и почему — этап «мусор» пост-проверки (release §2). */
  kept: TaskCleanupKept[];
  /** release r11.39 п.2: заход остановлен по `shouldStop` — это не исход. */
  stopped?: boolean;
  /** release r11.39 п.7: числа для события `release.cleanup`. */
  stats?: TaskCleanupStats;
}

export interface JanitorReport {
  config: JanitorConfig | null;
  configErrors: { path: string; message: string }[];
  lastRun: JanitorRunRow | undefined;
  items: ReturnType<JanitorStore["items"]>;
  abandoned: JanitorReportedItem[];
  /** §17.4 (С9): ledger rows marked «готова к удалению». */
  ready: JanitorReportedItem[];
  /** §16.4 r29 (PLUG-240): the rescue ledger — every snapshot attempt
   * (and failure), read from the plugin store so saved work without a
   * reachable coordinator is still findable. */
  rescues: JanitorRescueRow[];
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Ждать не дольше `ms`; сама работа не отменяется. */
async function waitAtMost<R>(
  work: Promise<R>,
  ms: number,
): Promise<R | "timeout"> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), Math.max(0, ms));
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function gitOut(
  cmd: CmdRunner,
  cwd: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
  stdin?: string,
): Promise<string | null> {
  const res = await cmd.run("git", ["-C", cwd, ...args], {
    timeoutMs: GIT_TIMEOUT_MS,
    env,
    stdin,
  });
  return res.exitCode === 0 ? res.stdout : null;
}

async function gitOk(
  cmd: CmdRunner,
  cwd: string,
  args: string[],
): Promise<boolean> {
  const res = await cmd.run("git", ["-C", cwd, ...args], {
    timeoutMs: GIT_TIMEOUT_MS,
  });
  return res.exitCode === 0;
}

/** §16.4 r29: full result — failure lines carry the step's stderr. */
async function gitRes(
  cmd: CmdRunner,
  cwd: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
  stdin?: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const res = await cmd.run("git", ["-C", cwd, ...args], {
    timeoutMs: GIT_TIMEOUT_MS,
    env,
    stdin,
  });
  return { code: res.exitCode, stdout: res.stdout, stderr: res.stderr };
}

export interface ProcessCwdProbeOptions {
  fresh?: boolean;
}

export interface ProcessExecFileOptions {
  timeout: number;
  maxBuffer: number;
  encoding: "utf8";
}

export type ProcessExecFileFn = (
  file: string,
  args: string[],
  options: ProcessExecFileOptions,
) => Promise<{ stdout: string; stderr: string }>;

export interface ProcessCwdProbeDeps {
  platform?: NodeJS.Platform | string;
  uid?: number;
  now?: () => number;
  ttlMs?: number;
  procRoot?: string;
  readdir?: (path: string) => Promise<string[]>;
  stat?: (path: string) => Promise<{ uid: number }>;
  readlink?: (path: string) => Promise<string>;
  realpath?: (path: string) => Promise<string>;
  execFile?: ProcessExecFileFn;
}

export interface ProcessCwdProbe {
  hasProcessIn(
    root: string,
    opts?: ProcessCwdProbeOptions,
  ): Promise<boolean | null>;
  reset(): void;
}

const PROCESS_CWD_TTL_MS = 2_000;
const LSOF_TIMEOUT_MS = 10_000;
const LSOF_MAX_BUFFER = 8 * 1024 * 1024;
const LSOF_UNSAFE_PATH_RE = /[^\x20-\x7e]|\\/;
const DELETED_SUFFIX = " (deleted)";

const defaultExecFile: ProcessExecFileFn = (file, args, options) =>
  new Promise((resolve, reject) => {
    nodeExecFile(file, args, options, (err, stdout, stderr) => {
      if (err) {
        const e = err as NodeJS.ErrnoException & {
          code?: number | string | null;
          killed?: boolean;
          signal?: NodeJS.Signals | null;
          stdout?: string;
          stderr?: string;
        };
        e.stdout = typeof stdout === "string" ? stdout : String(stdout ?? "");
        e.stderr = typeof stderr === "string" ? stderr : String(stderr ?? "");
        reject(e);
        return;
      }
      resolve({
        stdout: typeof stdout === "string" ? stdout : String(stdout ?? ""),
        stderr: typeof stderr === "string" ? stderr : String(stderr ?? ""),
      });
    });
  });

/**
 * §15.3 п.4: parse `lsof -Fn` output — keep only `n<path>` lines with
 * non-empty path; ignore `p<pid>`, `f<fd>` and every other field.
 */
export function parseLsofCwd(stdout: string): string[] {
  const paths: string[] = [];
  for (const line of stdout.split("\n")) {
    if (!line.startsWith("n")) continue;
    const path = line.slice(1);
    if (path.length > 0) paths.push(path);
  }
  return paths;
}

/**
 * §15 cond 5 / §15.3 (PLUG-551, ADR-0091): cached snapshot of same-uid
 * process CWDs (`/proc/<pid>/cwd` on Linux, `lsof -Fn` without shell on
 * macOS, fail-closed `null` on other platforms without `/proc`).
 * Scan-stage callers share a 2 s snapshot; pre-archive call sites pass
 * `{ fresh: true }` to take a fresh snapshot without reading cache or
 * joining an earlier in-flight scan. Failed captures (`null`) are never
 * cached.
 */
export function createProcessCwdProbe(
  deps: ProcessCwdProbeDeps = {},
): ProcessCwdProbe {
  const platform = deps.platform ?? process.platform;
  const uid =
    deps.uid !== undefined
      ? deps.uid
      : typeof process.getuid === "function"
        ? process.getuid()
        : -1;
  const nowFn = deps.now ?? (() => performance.now());
  const ttlMs = deps.ttlMs ?? PROCESS_CWD_TTL_MS;
  const procRoot = deps.procRoot ?? "/proc";
  const readdirFn = deps.readdir ?? ((p: string) => readdir(p));
  const statFn = deps.stat ?? ((p: string) => statP(p));
  const readlinkFn = deps.readlink ?? ((p: string) => readlinkP(p));
  const realpathFn = deps.realpath ?? ((p: string) => realpath(p));
  const execFileFn = deps.execFile ?? defaultExecFile;

  interface CwdSnapshot {
    startedAt: number;
    seq: number;
    cwds: Set<string>;
  }

  let cached: CwdSnapshot | null = null;
  let inFlight: Promise<Set<string> | null> | null = null;
  let generation = 0;
  let nextSeq = 0;

  const captureProc = async (): Promise<Set<string> | null> => {
    let entries: string[];
    try {
      entries = await readdirFn(procRoot);
    } catch {
      return null;
    }
    const pids = entries.filter((e) => /^\d+$/.test(e));
    const cwds = new Set<string>();
    let scanned = 0;
    for (const pid of pids) {
      scanned += 1;
      if (scanned % 50 === 0) {
        await new Promise<void>((r) => setImmediate(r));
      }
      try {
        if (uid >= 0) {
          const st = await statFn(join(procRoot, pid));
          if (st.uid !== uid) continue;
        }
        const target = await readlinkFn(join(procRoot, pid, "cwd"));
        cwds.add(target);
        if (target.endsWith(DELETED_SUFFIX)) {
          const stripped = target.slice(0, -DELETED_SUFFIX.length);
          if (stripped) cwds.add(stripped);
        }
      } catch {
        // the process exited or the cwd is unreadable — skip
      }
    }
    return cwds;
  };

  const captureDarwin = async (): Promise<Set<string> | null> => {
    if (uid < 0) return null;
    const args = ["-a", "-d", "cwd", "-u", String(uid), "-w", "-Fn"];
    const options: ProcessExecFileOptions = {
      timeout: LSOF_TIMEOUT_MS,
      maxBuffer: LSOF_MAX_BUFFER,
      encoding: "utf8",
    };

    const runAttempt = async (
      bin: string,
    ): Promise<
      { ok: true; stdout: string } | { ok: false; enoent: boolean }
    > => {
      try {
        const res = await execFileFn(bin, args, options);
        return { ok: true, stdout: res.stdout };
      } catch (err) {
        const e = err as {
          code?: number | string | null;
          killed?: boolean;
          signal?: string | null;
          syscall?: string | null;
          stdout?: unknown;
          stderr?: unknown;
        } | null;
        if (e?.code === "ENOENT") {
          return { ok: false, enoent: true };
        }
        const stderrStr = typeof e?.stderr === "string" ? e.stderr : "";
        const hasNonStringStderr =
          e?.stderr !== undefined &&
          e?.stderr !== null &&
          typeof e.stderr !== "string";
        if (
          e != null &&
          e.code === 1 &&
          !e.killed &&
          !e.signal &&
          !e.syscall &&
          !hasNonStringStderr &&
          stderrStr.trim() === ""
        ) {
          return {
            ok: true,
            stdout: typeof e.stdout === "string" ? e.stdout : "",
          };
        }
        return { ok: false, enoent: false };
      }
    };

    let attempt = await runAttempt("/usr/sbin/lsof");
    if (!attempt.ok && attempt.enoent) {
      attempt = await runAttempt("lsof");
    }
    if (!attempt.ok) return null;

    const cwds = new Set<string>();
    for (const p of new Set(parseLsofCwd(attempt.stdout))) {
      cwds.add(p);
      try {
        const canon = await realpathFn(p);
        if (canon) cwds.add(canon);
      } catch {
        // realpath failed — keep raw path only
      }
    }
    return cwds;
  };

  const captureSnapshot = (): Promise<Set<string> | null> =>
    platform === "darwin" ? captureDarwin() : captureProc();

  const takeSnapshot = (shared: boolean): Promise<Set<string> | null> => {
    const myGen = generation;
    const seq = ++nextSeq;
    const startedAt = nowFn();
    let p: Promise<Set<string> | null> | null = null;
    p = (async (): Promise<Set<string> | null> => {
      try {
        const cwds = await captureSnapshot();
        if (cwds !== null && myGen === generation) {
          if (
            cached === null ||
            startedAt > cached.startedAt ||
            (startedAt === cached.startedAt && seq > cached.seq)
          ) {
            cached = { startedAt, seq, cwds };
          }
        }
        return cwds;
      } finally {
        if (shared && inFlight === p) {
          inFlight = null;
        }
      }
    })();
    if (shared) {
      inFlight = p;
    }
    return p;
  };

  const getSnapshot = (fresh: boolean): Promise<Set<string> | null> => {
    if (fresh) {
      return takeSnapshot(false);
    }
    if (cached !== null && nowFn() - cached.startedAt < ttlMs) {
      return Promise.resolve(cached.cwds);
    }
    if (inFlight !== null) {
      return inFlight;
    }
    return takeSnapshot(true);
  };

  const hasProcessIn = async (
    root: string,
    opts?: ProcessCwdProbeOptions,
  ): Promise<boolean | null> => {
    let realRoot: string;
    try {
      realRoot = await realpathFn(root);
    } catch (err) {
      if (isVanishedFsError(err)) return false;
      return null;
    }
    if (platform === "darwin") {
      if (uid < 0) return null;
      if (
        LSOF_UNSAFE_PATH_RE.test(root) ||
        LSOF_UNSAFE_PATH_RE.test(realRoot)
      ) {
        return null;
      }
    }
    const cwds = await getSnapshot(opts?.fresh === true);
    if (cwds === null) return null;
    const roots = realRoot === root ? [realRoot] : [realRoot, root];
    for (const r of roots) {
      if (cwds.has(r)) return true;
      const prefix = r.endsWith("/") ? r : `${r}/`;
      for (const c of cwds) {
        if (c.startsWith(prefix)) return true;
      }
    }
    return false;
  };

  const reset = (): void => {
    generation += 1;
    cached = null;
    inFlight = null;
  };

  return { hasProcessIn, reset };
}

const defaultProcessCwdProbe = createProcessCwdProbe();

export async function defaultHasProcessIn(
  root: string,
  opts?: ProcessCwdProbeOptions,
): Promise<boolean | null> {
  return defaultProcessCwdProbe.hasProcessIn(root, opts);
}

export function resetProcessCwdCache(): void {
  defaultProcessCwdProbe.reset();
}

/** `git worktree list --porcelain` → branches checked out per worktree. */
function parseWorktreeList(
  text: string,
): { worktrees: { path: string; branch: string | null; prunable: boolean }[] } {
  const worktrees: {
    path: string;
    branch: string | null;
    prunable: boolean;
  }[] = [];
  let cur: {
    path: string;
    branch: string | null;
    prunable: boolean;
  } | null = null;
  for (const line of text.split("\n")) {
    if (line.startsWith("worktree ")) {
      cur = {
        path: line.slice("worktree ".length),
        branch: null,
        prunable: false,
      };
      worktrees.push(cur);
    } else if (cur && line.startsWith("branch ")) {
      cur.branch = line.slice("branch ".length).replace(/^refs\/heads\//, "");
    } else if (cur && line.startsWith("prunable")) {
      cur.prunable = true;
    }
  }
  return { worktrees };
}

/**
 * §34.2 (r34.5, ADR-0037): Check whether a worktree path matches service worktree patterns:
 * wt/release, wt/sync, wt/<KEY>-<round>, worktrees/release-*, worktrees/sync-*, worktrees/<KEY>-*
 */
export function isServiceWorktreePath(worktreePath: string): {
  isService: boolean;
  taskKey?: string;
  isReleaseOrSync?: boolean;
} {
  const norm = worktreePath.replace(/\\/g, "/");
  // 1. Release or sync service worktrees:
  // wt/(release|sync)/<KEY>, wt/release, wt/sync, worktrees/(release|sync)-<KEY>
  const relSyncMatch =
    /(?:^|\/)(?:wt\/(?:release|sync)(?:\/([A-Za-z]+-\d+))?|worktrees\/(?:release|sync)(?:-([A-Za-z]+-\d+))?)$/.exec(
      norm,
    );
  if (relSyncMatch) {
    const key = (relSyncMatch[1] ?? relSyncMatch[2])?.toUpperCase();
    return { isService: true, isReleaseOrSync: true, taskKey: key };
  }
  // 2. Task round worktree: wt/<KEY>-<round>, wt/<KEY>, or worktrees/<KEY>-<round> (strictly digits for <round>)
  const taskMatch =
    /(?:^|\/)(?:wt\/([A-Za-z]+-\d+)(?:-\d+)?|worktrees\/([A-Za-z]+-\d+)-\d+)$/.exec(
      norm,
    );
  if (taskMatch) {
    const key = (taskMatch[1] ?? taskMatch[2])?.toUpperCase();
    return { isService: true, taskKey: key };
  }
  return { isService: false };
}

/**
 * §34.2 (r34.5, ADR-0037): Determine whether a service worktree is prunable.
 */
export async function evaluateServiceWorktreePrunable(
  wtPath: string,
  deps: {
    store?: DelegationStore;
    cmd: CmdRunner;
    now?: () => number;
  },
  timeoutMs: number = 2 * 3600_000,
): Promise<{ prunable: boolean; reason: string; taskKey?: string }> {
  const check = isServiceWorktreePath(wtPath);
  if (!check.isService) {
    return { prunable: false, reason: "not-service-worktree" };
  }
  const now = deps.now ? deps.now() : Date.now();

  // r11.18: a running project check keeps the release copy occupied even
  // after the release row itself became terminal (the SIGTERM→SIGKILL
  // window and recovery cleanup). Removing the cwd from under that group
  // is forbidden until the journal row leaves `running`.
  if (deps.store) {
    let canonical = wtPath;
    try {
      canonical = realpathSync(wtPath);
    } catch {}
    if (deps.store.hasRunningCheckForCwd(wtPath, canonical)) {
      return { prunable: false, reason: "check-running", taskKey: check.taskKey };
    }
    if (deps.store.hasPendingReleaseCopyRestore(canonical)) {
      return { prunable: false, reason: "copy-restore-pending", taskKey: check.taskKey };
    }
  }

  // If associated task exists in store:
  if (check.taskKey && deps.store) {
    const task = deps.store.getTask(check.taskKey);
    if (task) {
      if (task.status === "done" || task.status === "cancelled") {
        return {
          prunable: true,
          reason: `task-finished:${task.status}`,
          taskKey: check.taskKey,
        };
      }
      if (
        task.status === "running" ||
        task.status === "queued" ||
        task.status === "waiting_approval"
      ) {
        return { prunable: false, reason: "task-active", taskKey: check.taskKey };
      }
    }
  }

  // Condition 2: Release/sync completed, or Condition 3: Inactivity timeout
  try {
    const stat = statSync(wtPath);
    const mtime = stat.mtimeMs;
    const idleMs = now - mtime;
    if (idleMs > timeoutMs) {
      if (check.taskKey && deps.store) {
        const task = deps.store.getTask(check.taskKey);
        if (
          task &&
          (task.status === "running" ||
            task.status === "queued" ||
            task.status === "waiting_approval")
        ) {
          return { prunable: false, reason: "task-active", taskKey: check.taskKey };
        }
        const activeDelegations = deps.store
          .delegationsByTask(check.taskKey)
          .filter(
            (d) => d.status === "running" || d.status === "dispatching",
          );
        if (activeDelegations.length > 0) {
          return { prunable: false, reason: "delegation-active", taskKey: check.taskKey };
        }
      }
      return {
        prunable: true,
        reason: `idle-timeout:${Math.round(idleMs / 1000)}s`,
        taskKey: check.taskKey,
      };
    }
  } catch {
    return { prunable: true, reason: "missing-worktree-dir", taskKey: check.taskKey };
  }

  return { prunable: false, reason: "active-or-fresh", taskKey: check.taskKey };
}

type RefTxnOutcome =
  | { status: "committed" }
  | { status: "aborted" }
  | { status: "branch-moved"; detail: string }
  | { status: "no-ref-transaction"; detail: string }
  | { status: "failed"; detail: string };

/** §15.2: delete a branch inside git's own update-ref transaction. The
 * callback runs after `prepare`, while git holds the ref lock; its verdict
 * decides `commit` versus `abort`. */
async function updateRefDeleteTransaction(
  commonDir: string,
  branch: string,
  tipSha: string,
  verifyUnderLock: () => Promise<
    | { action: "commit" }
    | { action: "abort"; outcome: "held" | "pending"; reason: string }
  >,
  hooks?: JanitorDeps["branchDeleteHooks"],
): Promise<
  | RefTxnOutcome
  | { status: "verify-aborted"; outcome: "held" | "pending"; reason: string }
> {
  if (hooks?.beforePrepare) {
    await hooks.beforePrepare({ commonDir, branch, tipSha });
  }
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith("GIT_")) delete env[k];
  const child = spawn(
    "git",
    [
      "-c",
      "core.quotePath=false",
      "--git-dir",
      commonDir,
      "update-ref",
      "--stdin",
    ],
    { stdio: ["pipe", "pipe", "pipe"], env },
  );
  let stdoutBuf = "";
  let stderr = "";
  const waiters: {
    resolve: (line: string) => void;
    reject: (e: Error) => void;
    timer: NodeJS.Timeout;
  }[] = [];
  const lines: string[] = [];
  let closed = false;
  const pump = () => {
    for (;;) {
      const idx = stdoutBuf.indexOf("\n");
      if (idx < 0) return;
      const line = stdoutBuf.slice(0, idx).trim();
      stdoutBuf = stdoutBuf.slice(idx + 1);
      if (!line) continue;
      const w = waiters.shift();
      if (w) {
        clearTimeout(w.timer);
        w.resolve(line);
      } else {
        lines.push(line);
      }
    }
  };
  child.stdout.on("data", (d) => {
    stdoutBuf += String(d);
    pump();
  });
  child.stderr.on("data", (d) => {
    stderr += String(d);
  });
  const finish = new Promise<{ code: number | null }>((resolve) => {
    child.on("close", (code) => {
      closed = true;
      while (waiters.length) {
        const w = waiters.shift()!;
        clearTimeout(w.timer);
        w.reject(new Error(stderr.trim() || `update-ref exited ${code ?? "null"}`));
      }
      resolve({ code });
    });
  });
  const nextLine = () =>
    new Promise<string>((resolve, reject) => {
      if (lines.length) {
        resolve(lines.shift()!);
        return;
      }
      if (closed) {
        reject(new Error(stderr.trim() || "update-ref closed"));
        return;
      }
      const timer = setTimeout(() => {
        reject(new Error("timed out waiting for update-ref transaction"));
      }, hooks?.lineTimeoutMs ?? 15_000);
      waiters.push({ resolve, reject, timer });
    });
  const write = (line: string) =>
    new Promise<void>((resolve, reject) => {
      child.stdin.write(`${line}\n`, (e) => (e ? reject(e) : resolve()));
    });
  // A write racing git's exit surfaces as EPIPE on the stream; the
  // reply wait already reports the failure.
  child.stdin.on("error", () => {});
  const endStdin = () => {
    try {
      child.stdin.end();
    } catch {
      // already closed
    }
  };
  let prepared = false;
  try {
    await write("start");
    let startLine = "";
    try {
      startLine = await nextLine();
    } catch (e) {
      const msg = message(e);
      if (/unknown command|not a valid|unsupported|start/i.test(msg)) {
        return { status: "no-ref-transaction", detail: msg };
      }
      return { status: "failed", detail: msg };
    }
    if (!/^start: ok/.test(startLine)) {
      child.stdin.end();
      await finish;
      const detail = startLine || stderr.trim() || "start failed";
      if (/unknown command|not a valid|unsupported/i.test(detail)) {
        return { status: "no-ref-transaction", detail };
      }
      return { status: "failed", detail };
    }
    await write(`delete refs/heads/${branch} ${tipSha}`);
    await write("prepare");
    // §15.2: a refused `prepare` makes git die (exit 128) with the
    // reason on stderr and nothing on stdout — the reply wait then
    // rejects on close. Either channel is classified: only an
    // old-value mismatch (`... is at X but expected Y`) means the
    // branch moved (`branch-moved`). A lock held by another git
    // process (`cannot lock ref ...: Unable to create '...lock': File
    // exists`) is transient — it stays `failed` so the queue row keeps
    // `pending` / `branch-delete-failed` until the next pass
    // («Удаление» п.4).
    let prepareLine = "";
    try {
      prepareLine = await nextLine();
    } catch (e) {
      prepareLine = "";
      if (!closed) throw e;
    }
    if (!/^prepare: ok/.test(prepareLine)) {
      endStdin();
      await finish;
      const detail = [prepareLine, stderr.trim()].filter(Boolean).join("\n");
      if (/but expected/.test(detail)) {
        return { status: "branch-moved", detail };
      }
      return { status: "failed", detail: detail || "prepare failed" };
    }
    prepared = true;
    const verdict = await verifyUnderLock();
    if (verdict.action === "commit") {
      let stall = false;
      if (hooks?.beforeCommit) {
        const drop = await hooks.beforeCommit({ commonDir, branch, tipSha });
        if (drop === true) {
          endStdin();
          await finish;
          return { status: "aborted" };
        }
        stall = drop === "stall";
      }
      if (!stall) await write("commit");
      const line = await nextLine();
      child.stdin.end();
      await finish;
      if (/^commit: ok/.test(line)) return { status: "committed" };
      return { status: "failed", detail: line || stderr.trim() || "commit failed" };
    }
    await write("abort");
    await nextLine().catch(() => "abort: ok");
    child.stdin.end();
    await finish;
    return { status: "verify-aborted", outcome: verdict.outcome, reason: verdict.reason };
  } catch (e) {
    // §15.2 «Удаление» п.4: after `prepare: ok` git holds
    // `refs/heads/<branch>.lock`. Killing it outright would leave that
    // lock behind (and block every later ref update of the branch), so
    // stdin is closed without `commit` — git aborts the open
    // transaction itself and removes the lock. SIGKILL only if it does
    // not exit on its own.
    endStdin();
    if (!closed) {
      let timer: NodeJS.Timeout | undefined;
      const exited = await Promise.race([
        finish.then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), prepared ? 10_000 : 2_000);
        }),
      ]);
      if (timer) clearTimeout(timer);
      if (!exited) {
        try {
          child.kill("SIGKILL");
        } catch {
          // already gone
        }
      }
    }
    return { status: "failed", detail: message(e) || stderr.trim() || "transaction failed" };
  }
}

export function createJanitor(deps: JanitorDeps) {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? {};
  const t = deps.t ?? T_RU;
  const hasProcessIn = deps.hasProcessIn ?? defaultHasProcessIn;
  const pathFs = pathInsideFsOps(deps.pathFs);
  // §15 (ревизия 25): «--dry-run и mode: report не ставят first_seen_at
  // и не меняют состояние копий; служебные отметки отчёта (janitor_meta)
  // пишутся». The merged-sighting streak and the daily-notify watermark
  // also work inside such runs — mirrored in memory per process so the
  // DB is not required for a coherent preview.
  const firstSeenMem = new Map<
    string,
    { firstSeenAt: number; lastCheckedAt: number }
  >();
  const notifyMem = new Map<string, number>();
  // §16.3: «newly abandoned» tracking for report-mode runs — the DB is
  // not written, so the previous reported state lives in memory.
  const reportedMem = new Set<string>();
  // ...and the same for «already announced»: a daily-watermark-suppressed
  // env stays unannounced and is retried on a later run.
  const announcedMem = new Set<string>();

  /**
   * §63.2 (PLUG-644): paged two-pass proven read of `bb environment list --json`.
   * - Advances offset by actual received rows; only an empty page ends a pass.
   * - Rejects a pass on CLI error/timeout/buffer overflow, non-JSON/non-array,
   *   missing/non-string `id`, duplicate `id` within a pass, or > `ENVS_MAX_ROWS`.
   * - Reads twice back-to-back and compares `id` sets (excusing rows with
   *   `createdAt > firstStartedAt`); merges union taking pass-2 rows on overlap.
   * - One full pair retry on failure/mismatch; otherwise logs one line and returns `null`.
   */
  const listEnvironments = async (): Promise<EnvDto[] | null> => {
    type PassResult =
      | { ok: true; byId: Map<string, EnvDto> }
      | { ok: false; reason: string };

    const pass = async (): Promise<PassResult> => {
      const byId = new Map<string, EnvDto>();
      let offset = 0;
      let totalRows = 0;
      for (;;) {
        let res: BbCliResult;
        try {
          res = await deps.bbCli.run(
            [
              "environment",
              "list",
              "--json",
              "--limit",
              String(ENVS_PAGE),
              "--offset",
              String(offset),
            ],
            { timeoutMs: BB_CLI_TIMEOUT_MS },
          );
        } catch (e) {
          return { ok: false, reason: `page call threw at offset ${offset}: ${message(e)}` };
        }
        if (res.timedOut) {
          return { ok: false, reason: `page timed out at offset ${offset}` };
        }
        if (res.spawnError) {
          return {
            ok: false,
            reason: `page spawn error at offset ${offset}: ${res.spawnError}`,
          };
        }
        if (res.exitCode !== 0) {
          return {
            ok: false,
            reason: `page failed at offset ${offset} (exit ${res.exitCode}): ${
              res.stderr.trim() || res.stdout.trim() || "no output"
            }`.slice(0, 240),
          };
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(res.stdout.trim());
        } catch {
          return { ok: false, reason: `page at offset ${offset} was not valid JSON` };
        }
        if (!Array.isArray(parsed)) {
          return { ok: false, reason: `page at offset ${offset} was not an array` };
        }
        if (parsed.length === 0) {
          return { ok: true, byId };
        }
        totalRows += parsed.length;
        if (totalRows > ENVS_MAX_ROWS) {
          return {
            ok: false,
            reason: `environment list exceeded ${ENVS_MAX_ROWS} rows`,
          };
        }
        for (const item of parsed) {
          if (!item || typeof item !== "object" || Array.isArray(item)) {
            return {
              ok: false,
              reason: `invalid environment row at offset ${offset}`,
            };
          }
          const id = (item as { id?: unknown }).id;
          if (typeof id !== "string" || id.trim().length === 0) {
            return {
              ok: false,
              reason: `environment row missing string id at offset ${offset}`,
            };
          }
          if (byId.has(id)) {
            return {
              ok: false,
              reason: `duplicate environment id ${id} within pass at offset ${offset}`,
            };
          }
          byId.set(id, item as EnvDto);
        }
        offset += parsed.length;
      }
    };

    const sample = (ids: string[]) =>
      ids.slice(0, 10).join(",") +
      (ids.length > 10 ? ` +${ids.length - 10} more` : "");

    let lastIssue = "no pass completed";
    for (let attempt = 0; attempt < 2; attempt++) {
      const firstStartedAt = now();
      const first = await pass();
      if (!first.ok) {
        lastIssue = first.reason;
        continue;
      }
      const second = await pass();
      if (!second.ok) {
        lastIssue = second.reason;
        continue;
      }
      const bornDuring = (e: EnvDto | undefined) =>
        typeof e?.createdAt === "number" &&
        Number.isFinite(e.createdAt) &&
        e.createdAt > firstStartedAt;
      const onlyFirst = [...first.byId.keys()].filter(
        (id) => !second.byId.has(id) && !bornDuring(first.byId.get(id)),
      );
      const onlySecond = [...second.byId.keys()].filter(
        (id) => !first.byId.has(id) && !bornDuring(second.byId.get(id)),
      );
      if (onlyFirst.length === 0 && onlySecond.length === 0) {
        // Union with pass-2 rows winning on overlap (§63.2 п.6).
        return [...new Map([...first.byId, ...second.byId]).values()];
      }
      lastIssue =
        `pass sets differ (${first.byId.size} vs ${second.byId.size} ids; ` +
        `only-in-first: ${sample(onlyFirst) || "none"}; ` +
        `only-in-second: ${sample(onlySecond) || "none"})`;
    }
    log.warn?.(`orchestrator janitor: environment list unproven — ${lastIssue}`);
    return null;
  };

  /**
   * §16.3: one global list per run builds the cascade graph (children via
   * `parentThreadId`, hidden forks via `sourceThreadId`) and feeds every
   * env's thread checks. A failed list means nothing about threads is
   * provable — every env reports `threads-unknown`.
   * §17.4 (С7): the SDK list is paged — a single CLI dump stops fitting
   * its buffer at ~5700 threads and silently turned every env into
   * `threads-unknown`. Omitted `archived` returns live and archived
   * threads (the `--include-archived` semantic); deleted are always
   * excluded server-side. The one-shot CLI list stays as the fallback
   * when no SDK seam is wired.
   */
  const THREADS_PAGE = 200;
  const listThreads = async (): Promise<ThreadDto[] | null> => {
    // §17.4 (PLUG-213): offset paging races the server's ordering
    // (`projectId ASC`, pinned first, `createdAt DESC`, `id DESC`):
    // deleting or (un)pinning a thread on an already-read page shifts
    // later rows up and one is never read — a full-looking list with a
    // hole in it. `threads.count` cannot bracket the traversal: the
    // SDK wrapper drops `includeArchived`/`includeHidden` (live
    // measure 504 counted vs 2400 paged rows), so the whole list is
    // read TWICE and the deduplicated id sets compared. Different
    // sets → the pair is repeated once; still different → «список не
    // доказан» (threads-unknown) with the sizes and the differing ids
    // in the plugin journal. Without the seam the atomic one-shot CLI
    // list is the fallback.
    if (deps.threads.list) {
      const pass = async (): Promise<Map<string, ThreadDto> | null> => {
        const byId = new Map<string, ThreadDto>();
        for (let offset = 0; ; offset += THREADS_PAGE) {
          const page = await deps.threads.list!({
            includeHidden: true,
            limit: THREADS_PAGE,
            offset,
          });
          if (!Array.isArray(page)) return null;
          for (const t of page as ThreadDto[]) {
            if (t && typeof t.id === "string" && !byId.has(t.id)) {
              byId.set(t.id, t);
            }
          }
          if (page.length < THREADS_PAGE) break;
        }
        return byId;
      };
      const sample = (ids: string[]) =>
        ids.slice(0, 10).join(",") +
        (ids.length > 10 ? ` +${ids.length - 10} more` : "");
      let lastIssue = "no pass completed";
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          // §17.4 (ревью PLUG-218): a thread created after the first
          // pass began can legitimately sit in only one of the two
          // sets — it is excused from the comparison (a missing
          // createdAt cannot prove newness, so it still counts), yet
          // it joins the proven list via the union of both passes.
          const firstStartedAt = now();
          const first = await pass();
          if (first === null) {
            lastIssue = "a page was not an array";
            continue;
          }
          const second = await pass();
          if (second === null) {
            lastIssue = "a page was not an array";
            continue;
          }
          const bornDuring = (t: ThreadDto | undefined) =>
            t?.createdAt != null && t.createdAt > firstStartedAt;
          const onlyFirst = [...first.keys()].filter(
            (id) => !second.has(id) && !bornDuring(first.get(id)),
          );
          const onlySecond = [...second.keys()].filter(
            (id) => !first.has(id) && !bornDuring(second.get(id)),
          );
          if (onlyFirst.length === 0 && onlySecond.length === 0) {
            return [...new Map([...first, ...second]).values()];
          }
          lastIssue =
            `pass sets differ (${first.size} vs ${second.size} ids; ` +
            `only-in-first: ${sample(onlyFirst) || "none"}; ` +
            `only-in-second: ${sample(onlySecond) || "none"})`;
        } catch (e) {
          // a page call threw — the retry pair may still succeed
          lastIssue = `a page call failed: ${message(e)}`;
        }
      }
      deps.log?.warn?.(
        `orchestrator janitor: thread list unproven — ${lastIssue}`,
      );
      return null;
    }
    try {
      return await runJson<ThreadDto[]>(
        deps.bbCli,
        [
          "thread",
          "list",
          "--include-archived",
          "--include-hidden",
          "--json",
        ],
        { timeoutMs: 60_000 },
      );
    } catch {
      return null;
    }
  };

  const showEnvironment = async (envId: string): Promise<EnvDto | null> => {
    try {
      return await runJson<EnvDto>(
        deps.bbCli,
        ["environment", "show", envId, "--json"],
      );
    } catch {
      return null;
    }
  };

  /**
   * §15 cond 4: a request waiting on the thread blocks removal.
   * `bb thread interactions list` returns only awaiting requests; the
   * status check is a guard in case resolved history ever leaks in —
   * then only `pending`/`resolving` count. Items without a `status`
   * field are awaiting by contract.
   */
  const hasPendingInteraction = async (
    threadId: string,
    bbCli: BbCli = deps.bbCli,
  ): Promise<boolean> => {
    try {
      const list = await runJson<unknown[]>(
        bbCli,
        ["thread", "interactions", "list", threadId, "--json"],
      );
      if (!Array.isArray(list)) return false;
      return list.some((i) => {
        const status = (i as { status?: unknown } | null)?.status;
        return (
          status === undefined || status === "pending" || status === "resolving"
        );
      });
    } catch {
      // Cannot prove there is no pending request — assume there is one.
      return true;
    }
  };

  const keep = (
    summary: JanitorRunSummary,
    reason: string,
    n = 1,
  ) => {
    summary.kept[reason] = (summary.kept[reason] ?? 0) + n;
  };

  /**
   * Refs the copy's commits must be ancestors of: `origin/<protected>`
   * for every protected branch present on the remote, plus the env's
   * `mergeBaseBranch` taken strictly as a remote-tracking ref. A merge
   * into a local branch (§14, `bb orchestrator merge`) is not «влита»
   * until it reaches origin; bare SHAs and local-only names resolve to
   * nothing under `refs/remotes/origin/` and are ignored.
   */
  const targetRefs = async (
    env: EnvDto,
    repoDir: string,
    protectedTargets: string[],
    cmd: CmdRunner = deps.cmd,
    remoteTargetShas?: ReadonlyMap<string, string>,
  ): Promise<string[]> => {
    const targets = [...protectedTargets];
    const mbb = env.mergeBaseBranch?.trim();
    if (mbb) {
      const ref = mbb.startsWith("origin/")
        ? `refs/remotes/${mbb}`
        : `refs/remotes/origin/${mbb}`;
      const exists = remoteTargetShas
        ? remoteTargetShas.has(ref)
        : await gitOk(cmd, repoDir, ["rev-parse", "--verify", "--quiet", ref]);
      if (exists) {
        targets.push(ref);
      }
    }
    return [...new Set(targets)];
  };

  /**
   * §16.3 cond 2 (ревизия 25): the copy's own commits — only *reachable*
   * ones, `rev-list --count <start>..<tip>` of the copy's branch where
   * <start> is strictly the position of the reflog «Created from» entry
   * (PLUG-195: no reflog-type parsing — a `pull` or `Fast-forward`
   * record can never hide the count). No reflog, or no creation entry
   * in it → no own commits: undercounting only keeps a copy longer,
   * the «nothing lost» check below protects the commits themselves.
   */
  const countOwnCommitsStrict = async (
    env: EnvDto,
    path: string,
    ownBranch: string | undefined,
    cmd: CmdRunner = deps.cmd,
  ): Promise<number | null> => {
    const ref = ownBranch?.trim() || env.branchName?.trim();
    if (!ref) return 0;
    const reflog = await gitOut(cmd, path, [
      "log",
      "-g",
      "--format=%H%x00%gs",
      `refs/heads/${ref}`,
    ]);
    if (reflog === null) return null;
    if (!reflog) return 0;
    let base: string | undefined;
    for (const line of reflog.split("\n")) {
      const sep = line.indexOf("\0");
      if (sep < 0) continue;
      // newest → oldest: the first «branch: Created from» is the
      // latest (re)creation point of the branch. Anchored to the %gs
      // prefix — a commit message starting with «Created from» («commit:
      // Created from …») must not pose as a creation entry (PLUG-204).
      if (/^branch: Created from\b/.test(line.slice(sep + 1))) {
        base = line.slice(0, sep);
        break;
      }
    }
    if (!base) return 0;
    const nOut = await gitOut(cmd, path, [
      "rev-list",
      "--count",
      `${base}..${ref}`,
    ]);
    if (nOut === null) return null;
    return Number(nOut.trim()) || 0;
  };

  const countOwnCommits = async (
    env: EnvDto,
    path: string,
    ownBranch: string | undefined,
    cmd: CmdRunner = deps.cmd,
  ): Promise<number> => (await countOwnCommitsStrict(env, path, ownBranch, cmd)) ?? 0;

  const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

  interface SweepRuntime {
    cmd: CmdRunner;
    commitProps: CommitPropsCache;
    dry: boolean;
    at: number;
    /** Per canonical `commonDir`, map of remote ref (`refs/remotes/origin/...`) -> full SHA. */
    remoteTargetShasByRepo: Map<string, Map<string, string>>;
    /** Per canonical `commonDir`, whether repo is shallow / has grafts. */
    shallowByRepo: Map<string, boolean>;
    /** Cached `rev-list --no-merges --max-count=500 S..T` per `${canonDir}\0${S}\0${T}`. */
    windowCache: Map<string, Promise<string[] | null>>;
    /** Cached `rev-parse T^{tree}` per `${canonDir}\0${T}` (§62.5). */
    targetTreeCache: Map<string, Promise<string | null>>;
    /** Cached `merge-base --is-ancestor old cur` per `${canonDir}\0${old}\0${cur}` (§62.4 п.4). */
    targetAncestorCache: Map<string, Promise<boolean>>;
    /** §62.4 пп.1–2: batch ancestor results keyed by `${canonDir}\0${sha}\0${sortedTargetsKey}`. */
    batchAncestorCache: Map<string, boolean>;
    /** §62.4 п.6: mergedness cache keyed by `${canonDir}\0${sha}\0${sortedTargetsKey}`. */
    ancestorCache: Map<string, boolean>;
    /** Pre-loaded `janitor_merged_proofs` per `${canonDir}\0${sha}`. */
    proofsCache: Map<string, JanitorMergedProofRow[]>;
    /** Pending merged proof writes (flushed in batches). */
    pendingProofUpserts: Map<string, JanitorMergedProofRow>;
    /** Pending merged proof last_seen_at touches. */
    pendingProofTouches: Map<string, { commonDir: string; sha: string; targetRef: string }>;
  }

  const canonicalRepoDir = (dir: string): string => {
    try {
      return realpathSync(dir);
    } catch {
      return dir;
    }
  };

  const sortedTargetsKey = (targets: readonly string[]): string =>
    [...new Set(targets)].sort().join("\0");

  const resolveCommitSha = async (
    repoRoot: string,
    spec: string,
    cmd: CmdRunner,
    knownShas?: ReadonlyMap<string, string>,
  ): Promise<string | null> => {
    if (FULL_SHA_RE.test(spec)) return spec;
    const hit = knownShas?.get(spec);
    if (hit && FULL_SHA_RE.test(hit)) return hit;
    const out = (
      await gitOut(cmd, repoRoot, [
        "rev-parse",
        "--verify",
        "--quiet",
        `${spec}^{commit}`,
      ])
    )?.trim();
    return out && FULL_SHA_RE.test(out) ? out : null;
  };

  const resolveCommonDirFor = async (
    repoRoot: string,
    cmd: CmdRunner,
    hint?: string,
  ): Promise<string> => {
    if (hint) return canonicalRepoDir(hint);
    const out = (
      await gitOut(cmd, repoRoot, ["rev-parse", "--git-common-dir"])
    )?.trim();
    if (!out) return canonicalRepoDir(repoRoot);
    const resolved = isAbsolute(out) ? out : join(repoRoot, out);
    return canonicalRepoDir(resolved);
  };

  const makeFallbackRuntime = async (
    cmd: CmdRunner,
    dry = false,
  ): Promise<SweepRuntime> => {
    const gv = await gitVersion();
    const format = buildPatchFormat(gv?.raw ?? "unknown");
    return {
      cmd,
      commitProps: createCommitProps({
        cmd,
        store: deps.janitor,
        format,
        dryRun: dry,
        now,
        log,
        timeoutMs: GIT_TIMEOUT_MS,
      }),
      dry,
      at: now(),
      remoteTargetShasByRepo: new Map(),
      shallowByRepo: new Map(),
      windowCache: new Map(),
      targetTreeCache: new Map(),
      targetAncestorCache: new Map(),
      batchAncestorCache: new Map(),
      ancestorCache: new Map(),
      proofsCache: new Map(),
      pendingProofUpserts: new Map(),
      pendingProofTouches: new Map(),
    };
  };

  /**
   * §16.3 «ничего не теряется» / §62.2 п.5: an empty commit (`--allow-empty` —
   * its tree equals a parent's, or the empty tree at the root) has no
   * content of its own. Uses `commitProps.ensureMeta` when runtime is
   * provided; unproven emptiness stays `false` (patch-id decides).
   */
  const commitContentless = async (
    repoRoot: string,
    sha: string,
    cmd: CmdRunner = deps.cmd,
    rt?: SweepRuntime,
    commonDirHint?: string,
  ): Promise<boolean> => {
    if (rt && FULL_SHA_RE.test(sha)) {
      const commonDir = await resolveCommonDirFor(repoRoot, cmd, commonDirHint);
      const map = await rt.commitProps.ensureMeta(repoRoot, commonDir, [sha], cmd);
      return map.get(sha)?.contentless === true;
    }
    const line = (
      await gitOut(cmd, repoRoot, [
        "rev-list",
        "--parents",
        "-n",
        "1",
        sha,
      ])
    )?.trim();
    const tree = (
      await gitOut(cmd, repoRoot, ["rev-parse", `${sha}^{tree}`])
    )?.trim();
    if (!line || !tree) return false;
    const parents = line.split(/\s+/).slice(1);
    for (const p of parents.length ? parents : [EMPTY_TREE]) {
      const pt = (
        await gitOut(cmd, repoRoot, ["rev-parse", `${p}^{tree}`])
      )?.trim();
      if (pt && pt === tree) return true;
    }
    return false;
  };

  /**
   * §17.4 (мелко 11): the plugin's git floor — `patch-id --verbatim`
   * (2.39; `merge-tree --write-tree` is 2.38). Below it the janitor
   * refuses the run with a hint rather than evaluate on a git whose
   * «ничего не теряется» probe does not exist. `null` — the version
   * could not be read, also a refusal (the floor is unverifiable).
   */
  const MIN_GIT: readonly [number, number] = [2, 39];
  let gitVersionCached:
    | { major: number; minor: number; raw: string }
    | null
    | undefined;
  const gitVersion = async (): Promise<{
    major: number;
    minor: number;
    raw: string;
  } | null> => {
    if (gitVersionCached !== undefined) return gitVersionCached;
    const res = await deps.cmd.run("git", ["--version"], {
      timeoutMs: GIT_TIMEOUT_MS,
    });
    const m = /git version (\d+)\.(\d+)(?:\.(\d+))?/.exec(res.stdout);
    gitVersionCached =
      res.exitCode === 0 && m
        ? {
            major: Number(m[1]),
            minor: Number(m[2]),
            raw: m[3] !== undefined ? `${m[1]}.${m[2]}.${m[3]}` : `${m[1]}.${m[2]}`,
          }
        : null;
    return gitVersionCached;
  };
  const gitSupported = async (): Promise<boolean> => {
    const v = await gitVersion();
    return (
      !!v && (v.major > MIN_GIT[0] || (v.major === MIN_GIT[0] && v.minor >= MIN_GIT[1]))
    );
  };

  /**
   * §16.3 squash flag needs `--attr-source` — git ≥ 2.40 (PLUG-202).
   * Parsed once per janitor instance; an older git only loses the
   * flag (one journal line), never the run.
   */
  let attrSourceCached: boolean | undefined;
  const attrSource = async (): Promise<boolean> => {
    if (attrSourceCached !== undefined) return attrSourceCached;
    const v = await gitVersion();
    attrSourceCached =
      !!v && (v.major > 2 || (v.major === 2 && v.minor >= 40));
    if (!attrSourceCached) {
      log.warn?.(t("jn.attrSourceWarn"));
    }
    return attrSourceCached;
  };

  const getTargetTree = async (
    repoRoot: string,
    commonDir: string,
    targetRef: string,
    cmd: CmdRunner,
    rt?: SweepRuntime,
  ): Promise<string | null> => {
    const known = rt?.remoteTargetShasByRepo.get(commonDir);
    const targetSha = await resolveCommitSha(repoRoot, targetRef, cmd, known);
    const spec = targetSha ?? targetRef;
    const key = `${commonDir}\0${spec}`;
    const hit = rt?.targetTreeCache.get(key);
    if (hit) return hit;
    const p = (async () =>
      (
        await gitOut(cmd, repoRoot, [
          "--literal-pathspecs",
          "rev-parse",
          `${spec}^{tree}`,
        ])
      )?.trim() || null)();
    rt?.targetTreeCache.set(key, p);
    return p;
  };

  const getPatchWindow = async (
    repoRoot: string,
    commonDir: string,
    tipSha: string,
    targetSha: string,
    cmd: CmdRunner,
    rt?: SweepRuntime,
    useCache = true,
  ): Promise<string[] | null> => {
    const key = `${commonDir}\0${tipSha}\0${targetSha}`;
    if (useCache && rt) {
      const hit = rt.windowCache.get(key);
      if (hit) return hit;
    }
    const p = (async (): Promise<string[] | null> => {
      const out = await gitOut(cmd, repoRoot, [
        "rev-list",
        "--no-merges",
        "--max-count=500",
        `${tipSha}..${targetSha}`,
      ]);
      if (out === null) return null;
      return out
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => FULL_SHA_RE.test(l));
    })();
    if (useCache && rt) rt.windowCache.set(key, p);
    return p;
  };

  /**
   * §16.3 the report flag, the ONLY surviving use of the content sign
   * (PLUG-201): `git merge-tree --write-tree <target> <sha>`
   * reproducing `<target>^{tree}` proves merging <sha> adds nothing —
   * «похоже, влито squash». §62.5: target tree is cached once per pass.
   */
  const mergeTreeEquals = async (
    repoRoot: string,
    target: string,
    sha: string,
    cmd: CmdRunner = deps.cmd,
    rt?: SweepRuntime,
    commonDirHint?: string,
  ): Promise<boolean> => {
    if (!(await attrSource())) return false;
    const mergedTree = (
      await gitOut(cmd, repoRoot, [
        "--literal-pathspecs",
        `--attr-source=${EMPTY_TREE}`,
        "-c",
        "core.attributesFile=/dev/null",
        "merge-tree",
        "--write-tree",
        target,
        sha,
      ])
    )
      ?.split("\n")[0]
      ?.trim();
    if (!mergedTree) return false;
    const commonDir = await resolveCommonDirFor(repoRoot, cmd, commonDirHint);
    const targetTree = await getTargetTree(repoRoot, commonDir, target, cmd, rt);
    return !!targetTree && mergedTree === targetTree;
  };

  /**
   * §16.3 the report flag: true when any given tip merges into any
   * target as a no-op (`mergeTreeEquals`) — «похоже, влито squash».
   */
  const contentSquashedOn = async (
    repoRoot: string,
    shas: string[],
    targets: string[],
    cmd: CmdRunner = deps.cmd,
    rt?: SweepRuntime,
    commonDirHint?: string,
  ): Promise<boolean> => {
    const commonDir = commonDirHint ? canonicalRepoDir(commonDirHint) : null;
    const tKey = sortedTargetsKey(targets);
    for (const sha of shas) {
      const knownNotAnc =
        commonDir && rt
          ? rt.batchAncestorCache.get(`${commonDir}\0${sha}\0${tKey}`) === false
          : false;
      for (const t of targets) {
        if (
          !knownNotAnc &&
          (await gitOk(cmd, repoRoot, [
            "--literal-pathspecs",
            "merge-base",
            "--is-ancestor",
            sha,
            t,
          ]))
        ) {
          continue;
        }
        if (await mergeTreeEquals(repoRoot, t, sha, cmd, rt, commonDir ?? undefined)) {
          return true;
        }
      }
    }
    return false;
  };

  const isTargetAncestorCached = async (
    repoRoot: string,
    commonDir: string,
    oldTargetSha: string,
    curTargetSha: string,
    cmd: CmdRunner,
    rt: SweepRuntime,
  ): Promise<boolean> => {
    if (oldTargetSha === curTargetSha) return true;
    const key = `${commonDir}\0${oldTargetSha}\0${curTargetSha}`;
    const hit = rt.targetAncestorCache.get(key);
    if (hit) return hit;
    const p = gitOk(cmd, repoRoot, [
      "merge-base",
      "--is-ancestor",
      oldTargetSha,
      curTargetSha,
    ]);
    rt.targetAncestorCache.set(key, p);
    return p;
  };

  /**
   * §62.4 (PLUG-554): batch ancestor check for tips sharing the same target
   * set via one `git rev-list --stdin` command (without `--ignore-missing`).
   * Any failure falls back to per-tip `git merge-base --is-ancestor`.
   */
  const batchCheckAncestors = async (
    repoRoot: string,
    commonDir: string,
    tips: readonly string[],
    targets: readonly string[],
    rt: SweepRuntime,
    concurrency: number,
  ): Promise<void> => {
    const canonDir = canonicalRepoDir(commonDir);
    const uniqueTips = [...new Set(tips.filter((s) => FULL_SHA_RE.test(s)))];
    if (uniqueTips.length === 0) return;
    const tKey = sortedTargetsKey(targets);
    const missingTips = uniqueTips.filter(
      (tip) => !rt.batchAncestorCache.has(`${canonDir}\0${tip}\0${tKey}`),
    );
    if (missingTips.length === 0) return;

    const known = rt.remoteTargetShasByRepo.get(canonDir);
    const targetShas: string[] = [];
    for (const ref of [...new Set(targets)]) {
      const sha = await resolveCommitSha(repoRoot, ref, rt.cmd, known);
      if (sha) targetShas.push(sha);
    }
    if (targetShas.length === 0) {
      for (const tip of missingTips) {
        rt.batchAncestorCache.set(`${canonDir}\0${tip}\0${tKey}`, false);
      }
      return;
    }

    const stdin = `${[...missingTips, "--not", ...targetShas].join("\n")}\n`;
    const res = await rt.cmd.run("git", ["-C", repoRoot, "rev-list", "--stdin"], {
      timeoutMs: GIT_TIMEOUT_MS,
      stdin,
    });
    const batchOk =
      res.exitCode === 0 && !res.timedOut && !res.signal && !res.spawnError;
    if (batchOk) {
      const notAnc = new Set<string>();
      for (const line of res.stdout.split("\n")) {
        const s = line.trim();
        if (s) notAnc.add(s);
      }
      for (const tip of missingTips) {
        const isAnc = !notAnc.has(tip);
        rt.batchAncestorCache.set(`${canonDir}\0${tip}\0${tKey}`, isAnc);
        if (isAnc) {
          rt.ancestorCache.set(`${canonDir}\0${tip}\0${tKey}`, true);
        }
      }
      return;
    }

    // §62.4 п.2 fallback: per-tip `merge-base --is-ancestor`.
    await mapOrdered(missingTips, concurrency, async (tip) => {
      let isAnc = false;
      for (const tSha of targetShas) {
        if (
          await gitOk(rt.cmd, repoRoot, [
            "merge-base",
            "--is-ancestor",
            tip,
            tSha,
          ])
        ) {
          isAnc = true;
          break;
        }
      }
      rt.batchAncestorCache.set(`${canonDir}\0${tip}\0${tKey}`, isAnc);
      if (isAnc) {
        rt.ancestorCache.set(`${canonDir}\0${tip}\0${tKey}`, true);
      }
    });
  };

  /**
   * §16.3 / §62.4 «влита»: ancestry (from batch or per-target check),
   * scan-stage `janitor_merged_proofs` (explicitly filtered to the current
   * allowed `targets` set), or `patchEquivalent` across the full commit
   * chain against a single target.
   */
  const shaMergedIn = async (
    repoRoot: string,
    shaOrRef: string,
    targets: string[],
    rt?: SweepRuntime,
    commonDirHint?: string,
    opts?: { useProofs?: boolean },
  ): Promise<boolean> => {
    if (targets.length === 0) return false;
    const cmd = rt?.cmd ?? deps.cmd;
    const commonDir = await resolveCommonDirFor(repoRoot, cmd, commonDirHint);
    const sha = await resolveCommitSha(repoRoot, shaOrRef, cmd);
    if (!sha) return false;

    const tKey = sortedTargetsKey(targets);
    const cacheKey = `${commonDir}\0${sha}\0${tKey}`;
    if (rt?.ancestorCache.get(cacheKey) === true) return true;

    const batchHit = rt?.batchAncestorCache.get(cacheKey);
    if (batchHit === true) {
      rt!.ancestorCache.set(cacheKey, true);
      return true;
    }
    if (batchHit === undefined) {
      for (const t of targets) {
        if (await gitOk(cmd, repoRoot, ["merge-base", "--is-ancestor", sha, t])) {
          rt?.ancestorCache.set(cacheKey, true);
          return true;
        }
      }
    }

    // §62.4 п.4 (T19–T20): scan-stage merged proofs, explicitly filtered to
    // the current allowed `targets` set (including `mergeBaseBranch` isolation).
    const useProofs = opts?.useProofs !== false;
    if (useProofs && rt) {
      const shallow =
        rt.shallowByRepo.get(commonDir) ??
        (await rt.commitProps.isRepoShallow(repoRoot, commonDir, cmd));
      if (!shallow) {
        const proofKey = `${commonDir}\0${sha}`;
        let rows = rt.proofsCache.get(proofKey);
        if (rows === undefined) {
          try {
            rows = deps.janitor.getMergedProofs(commonDir, [sha]).get(sha) ?? [];
          } catch (e) {
            log.warn?.(
              `orchestrator janitor: merged proofs read failed: ${message(e)}`,
            );
            rows = [];
          }
          rt.proofsCache.set(proofKey, rows);
        }
        const allowedTargets = new Set(targets);
        const knownTargets = rt.remoteTargetShasByRepo.get(commonDir);
        const remaining: JanitorMergedProofRow[] = [];
        let matched = false;
        for (const row of rows) {
          if (!allowedTargets.has(row.target_ref)) {
            remaining.push(row);
            continue;
          }
          const curTargetSha = await resolveCommitSha(
            repoRoot,
            row.target_ref,
            cmd,
            knownTargets,
          );
          if (
            curTargetSha &&
            (await isTargetAncestorCached(
              repoRoot,
              commonDir,
              row.target_sha,
              curTargetSha,
              cmd,
              rt,
            ))
          ) {
            remaining.push(row);
            if (!rt.dry && rt.at - row.last_seen_at >= DAY_MS) {
              rt.pendingProofTouches.set(
                `${commonDir}\0${sha}\0${row.target_ref}`,
                { commonDir, sha, targetRef: row.target_ref },
              );
            }
            matched = true;
            break;
          } else {
            // Target was rewritten or removed — drop stale proof row.
            if (!rt.dry) {
              try {
                deps.janitor.deleteMergedProof(commonDir, sha, row.target_ref);
              } catch (e) {
                log.warn?.(
                  `orchestrator janitor: merged proof delete failed: ${message(e)}`,
                );
              }
            }
          }
        }
        if (matched) {
          rt.ancestorCache.set(cacheKey, true);
          return true;
        }
        rt.proofsCache.set(proofKey, remaining);
      }
    }

    const matchedTarget = await patchEquivalentTarget(
      repoRoot,
      sha,
      targets,
      cmd,
      rt,
      commonDir,
    );
    if (matchedTarget !== null) {
      if (rt) {
        rt.ancestorCache.set(cacheKey, true);
        const shallow =
          rt.shallowByRepo.get(commonDir) ??
          (await rt.commitProps.isRepoShallow(repoRoot, commonDir, cmd));
        if (!shallow && !rt.dry) {
          const knownTargets = rt.remoteTargetShasByRepo.get(commonDir);
          const curTargetSha = await resolveCommitSha(
            repoRoot,
            matchedTarget,
            cmd,
            knownTargets,
          );
          if (curTargetSha) {
            const proofRow: JanitorMergedProofRow = {
              common_dir: commonDir,
              sha,
              target_ref: matchedTarget,
              target_sha: curTargetSha,
              last_seen_at: rt.at,
            };
            rt.pendingProofUpserts.set(
              `${commonDir}\0${sha}\0${matchedTarget}`,
              proofRow,
            );
            const proofKey = `${commonDir}\0${sha}`;
            const curList = (rt.proofsCache.get(proofKey) ?? []).filter(
              (r) => r.target_ref !== matchedTarget,
            );
            curList.push(proofRow);
            rt.proofsCache.set(proofKey, curList);
          }
        }
      }
      return true;
    }
    return false;
  };

  /**
   * §62.13: retained only for the legacy path without `CmdRunner.pipe`.
   */
  const patchIdOf = async (
    repoRoot: string,
    spec: string,
    cmd: CmdRunner = deps.cmd,
  ): Promise<string | null> => {
    const diff = await gitOut(cmd, repoRoot, [
      "log",
      "-p",
      "--no-merges",
      "-n",
      "1",
      spec,
    ]);
    if (diff === null) return null;
    const res = await cmd.run(
      "git",
      ["-C", repoRoot, "patch-id", "--verbatim"],
      { timeoutMs: GIT_TIMEOUT_MS, stdin: diff },
    );
    if (res.exitCode !== 0) return null;
    return res.stdout.split("\n")[0]?.split(/\s+/)[0]?.trim() || null;
  };

  /**
   * §62.13: retained only for the legacy path without `CmdRunner.pipe`.
   */
  const patchIdsIn = async (
    repoRoot: string,
    range: string,
    cmd: CmdRunner = deps.cmd,
  ): Promise<Set<string> | null> => {
    const diff = await gitOut(cmd, repoRoot, [
      "log",
      "-p",
      "--no-merges",
      "--max-count=500",
      range,
    ]);
    if (diff === null) return null;
    const res = await cmd.run(
      "git",
      ["-C", repoRoot, "patch-id", "--verbatim"],
      { timeoutMs: GIT_TIMEOUT_MS, stdin: diff },
    );
    if (res.exitCode !== 0) return null;
    const ids = new Set<string>();
    for (const l of res.stdout.split("\n")) {
      const id = l.split(/\s+/)[0]?.trim();
      if (id) ids.add(id);
    }
    return ids;
  };

  /**
   * §62.3 (PLUG-554): returns the single target ref `T` in `targets` for
   * which ALL of the following hold (or `null` otherwise):
   * 1. `S` is not a merge commit and has a non-empty `verbatim_patch_id`.
   * 2. Window `W = rev-list --no-merges --max-count=500 S..T` contains `S`'s
   *    `verbatim_patch_id`.
   * 3. Chain `C = rev-list --no-merges T..S`: every commit in `C` has a
   *    non-empty `verbatim_patch_id` that is also present in `W`.
   * Any failed command or uncomputed patch-id returns `null` for that target.
   */
  const patchEquivalentTarget = async (
    repoRoot: string,
    shaOrRef: string,
    targets: string[],
    cmd: CmdRunner = deps.cmd,
    rt?: SweepRuntime,
    commonDirHint?: string,
  ): Promise<string | null> => {
    if (targets.length === 0) return null;
    const sha = await resolveCommitSha(repoRoot, shaOrRef, cmd);
    if (!sha) return null;

    // Fallback path when tests supply a custom CmdRunner without `pipe` AND no runtime.
    if (!rt && typeof cmd.pipe !== "function") {
      const merge = (
        await gitOut(cmd, repoRoot, [
          "rev-list",
          "--no-walk",
          "--min-parents=2",
          sha,
        ])
      )?.trim();
      if (merge) return null;
      const ownId = await patchIdOf(repoRoot, sha, cmd);
      if (!ownId) return null;
      for (const t of targets) {
        const ids = await patchIdsIn(repoRoot, `${sha}..${t}`, cmd);
        if (!ids || !ids.has(ownId)) continue;
        const chainOut = await gitOut(cmd, repoRoot, [
          "rev-list",
          "--no-merges",
          `${t}..${sha}`,
        ]);
        if (chainOut === null) continue;
        const chain = chainOut
          .split("\n")
          .map((l) => l.trim())
          .filter(Boolean);
        let allOk = true;
        for (const c of chain) {
          const cid = c === sha ? ownId : await patchIdOf(repoRoot, c, cmd);
          if (!cid || !ids.has(cid)) {
            allOk = false;
            break;
          }
        }
        if (allOk) return t;
      }
      return null;
    }

    const activeRt = rt ?? (await makeFallbackRuntime(cmd, false));
    const commonDir = await resolveCommonDirFor(repoRoot, cmd, commonDirHint);
    const metaMap = await activeRt.commitProps.ensureMeta(
      repoRoot,
      commonDir,
      [sha],
      cmd,
    );
    const meta = metaMap.get(sha);
    if (!meta || meta.isMerge !== false) return null;

    const tipPropsMap = await activeRt.commitProps.ensurePatchIds(
      repoRoot,
      commonDir,
      [sha],
      cmd,
    );
    const ownVerbatim = tipPropsMap.get(sha)?.verbatimPatchId;
    if (!ownVerbatim) return null;

    const knownTargets = activeRt.remoteTargetShasByRepo.get(commonDir);
    const useWinCache = cmd === activeRt.cmd;

    for (const t of targets) {
      const targetSha = await resolveCommitSha(repoRoot, t, cmd, knownTargets);
      if (!targetSha) continue;

      const windowShas = await getPatchWindow(
        repoRoot,
        commonDir,
        sha,
        targetSha,
        cmd,
        activeRt,
        useWinCache,
      );
      if (windowShas === null || windowShas.length === 0) continue;

      const missingWin: string[] = [];
      let foundOwnInWin = false;
      for (const wSha of windowShas) {
        const cached = activeRt.commitProps.getCached(commonDir, wSha);
        if (cached && cached.verbatimPatchId !== null) {
          if (cached.verbatimPatchId === ownVerbatim) foundOwnInWin = true;
        } else {
          missingWin.push(wSha);
        }
      }
      if (missingWin.length > 0) {
        await activeRt.commitProps.ensurePatchIds(
          repoRoot,
          commonDir,
          missingWin,
          cmd,
        );
        if (!foundOwnInWin) {
          for (const wSha of missingWin) {
            if (
              activeRt.commitProps.getCached(commonDir, wSha)
                ?.verbatimPatchId === ownVerbatim
            ) {
              foundOwnInWin = true;
              break;
            }
          }
        }
      }
      if (!foundOwnInWin) continue;

      const windowVerbatim = new Set<string>();
      for (const wSha of windowShas) {
        const v = activeRt.commitProps.getCached(commonDir, wSha)?.verbatimPatchId;
        if (v) windowVerbatim.add(v);
      }

      const chainOut = await gitOut(cmd, repoRoot, [
        "rev-list",
        "--no-merges",
        `${targetSha}..${sha}`,
      ]);
      if (chainOut === null) continue;
      const chainShas = chainOut
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => FULL_SHA_RE.test(l));

      const chainProps =
        chainShas.length > 0
          ? await activeRt.commitProps.ensurePatchIds(
              repoRoot,
              commonDir,
              chainShas,
              cmd,
            )
          : tipPropsMap;

      let allMatch = true;
      for (const cSha of chainShas) {
        const cv = chainProps.get(cSha)?.verbatimPatchId;
        if (!cv || !windowVerbatim.has(cv)) {
          allMatch = false;
          break;
        }
      }
      if (allMatch) return t;
    }
    return null;
  };

  const patchEquivalent = async (
    repoRoot: string,
    sha: string,
    targets: string[],
    cmd: CmdRunner = deps.cmd,
    rt?: SweepRuntime,
    commonDirHint?: string,
  ): Promise<boolean> =>
    (await patchEquivalentTarget(
      repoRoot,
      sha,
      targets,
      cmd,
      rt,
      commonDirHint,
    )) !== null;

  /**
   * §16.3 (PLUG-250): the file-content sign — every file <base>..<tip>
   * changed exists on <target> at <tip>'s own version (blob equality:
   * `git diff <target> <tip> -- <files>` is empty).
   */
  const contentOn = async (
    repoRoot: string,
    base: string,
    tip: string,
    target: string,
    cmd: CmdRunner = deps.cmd,
  ): Promise<boolean> => {
    const files = await gitOut(cmd, repoRoot, [
      "--literal-pathspecs",
      "diff",
      "--name-only",
      "--no-renames",
      "-z",
      base,
      tip,
    ]);
    if (files === null) return false;
    const paths = files.split("\0").filter(Boolean);
    if (!paths.length) return false;
    for (let i = 0; i < paths.length; i += 200) {
      const d = await gitOut(cmd, repoRoot, [
        "--literal-pathspecs",
        "diff",
        "--name-only",
        "--no-renames",
        target,
        tip,
        "--",
        ...paths.slice(i, i + 200),
      ]);
      if (d === null || d.trim() !== "") return false;
    }
    return true;
  };

  /**
   * §16.3 (PLUG-250): the branch-level file-content sign — <tip>'s
   * whole change against the merge-base sits on a target (a commit
   * rebuilt on merge, a full-content squash). Report flag only.
   */
  const tipContentOn = async (
    repoRoot: string,
    tip: string,
    targets: string[],
    cmd: CmdRunner = deps.cmd,
  ): Promise<boolean> => {
    for (const t of targets) {
      const mb = (
        await gitOut(cmd, repoRoot, [
          "--literal-pathspecs",
          "merge-base",
          tip,
          t,
        ])
      )
        ?.split("\n")[0]
        ?.trim();
      if (!mb) continue;
      if (await contentOn(repoRoot, mb, tip, t, cmd)) return true;
    }
    return false;
  };

  /**
   * §16.3 (PLUG-250) / §62.5 (PLUG-554): the report flag «содержимое
   * совпадает с целью» — checks `stable_patch_id` of every commit in chain
   * `T..S` against the 500-commit window `S..T` (empty chain → true), or
   * file-content equality (`tipContentOn`). Never invokes `git cherry`.
   */
  const contentOrPatchOn = async (
    repoRoot: string,
    shas: string[],
    targets: string[],
    cmd: CmdRunner = deps.cmd,
    rt?: SweepRuntime,
    commonDirHint?: string,
  ): Promise<boolean> => {
    const activeRt = rt ?? (await makeFallbackRuntime(cmd, false));
    const commonDir = await resolveCommonDirFor(repoRoot, cmd, commonDirHint);
    const knownTargets = activeRt.remoteTargetShasByRepo.get(commonDir);
    const tKey = sortedTargetsKey(targets);
    const useWinCache = cmd === activeRt.cmd;

    for (const sha of shas) {
      const knownNotAnc =
        activeRt.batchAncestorCache.get(`${commonDir}\0${sha}\0${tKey}`) ===
        false;
      for (const t of targets) {
        if (
          !knownNotAnc &&
          (await gitOk(cmd, repoRoot, [
            "--literal-pathspecs",
            "merge-base",
            "--is-ancestor",
            sha,
            t,
          ]))
        ) {
          continue;
        }
        const targetSha = await resolveCommitSha(repoRoot, t, cmd, knownTargets);
        if (!targetSha) continue;

        const windowShas = await getPatchWindow(
          repoRoot,
          commonDir,
          sha,
          targetSha,
          cmd,
          activeRt,
          useWinCache,
        );
        const chainOut = await gitOut(cmd, repoRoot, [
          "rev-list",
          "--no-merges",
          `${targetSha}..${sha}`,
        ]);
        if (windowShas === null || chainOut === null) continue;
        const chainShas = chainOut
          .split("\n")
          .map((l) => l.trim())
          .filter((l) => FULL_SHA_RE.test(l));
        if (chainShas.length === 0) return true;

        const allNeeded = [...new Set([...windowShas, ...chainShas])];
        const props = await activeRt.commitProps.ensurePatchIds(
          repoRoot,
          commonDir,
          allNeeded,
          cmd,
        );
        const windowStable = new Set<string>();
        for (const wSha of windowShas) {
          const sid = props.get(wSha)?.stablePatchId;
          if (sid) windowStable.add(sid);
        }
        let allStableMatch = true;
        for (const cSha of chainShas) {
          const sid = props.get(cSha)?.stablePatchId;
          if (!sid || !windowStable.has(sid)) {
            allStableMatch = false;
            break;
          }
        }
        if (allStableMatch) return true;
      }
      if (await tipContentOn(repoRoot, sha, targets, cmd)) return true;
    }
    return false;
  };

  /**
   * §16.3 (ревизия 25) «ничего не теряется» / §62.3: every commit in the
   * reflogs and every reachable ancestor not on origin must be proven safe
   * by `patchEquivalent` (`verbatim_patch_id`). Always reads reflogs and
   * `rev-list --not` fresh; immutable commit properties may come from cache.
   */
  const reflogPositionsSafe = async (
    cwd: string,
    refs: string[],
    repoRoot: string,
    targets: string[],
    extraTips: string[] = [],
    /**
     * §15 (r33.7): позиции, чьи достижимые коммиты считаются покрытыми
     * (публикация задачи + tip_sha в базе и журнале). Проверяются
     * только коммиты вне их достижимости — сироты reflog.
     */
    coveredTips: string[] = [],
    /** release r11.39 п.6: команды со сроком копии. */
    cmd: CmdRunner = deps.cmd,
    rt?: SweepRuntime,
    commonDirHint?: string,
  ): Promise<"ok" | "lost" | "unknown"> => {
    const shas = new Set<string>(extraTips);
    for (const ref of refs) {
      const out = await gitOut(cmd, cwd, [
        "log",
        "-g",
        "--format=%H",
        ref,
      ]);
      if (out === null) return "unknown";
      for (const l of out.split("\n")) {
        const s = l.trim();
        if (s) shas.add(s);
      }
      const tip = (
        await gitOut(cmd, cwd, [
          "rev-parse",
          "--verify",
          "--quiet",
          ref,
        ])
      )?.trim();
      if (!tip) return "unknown";
      shas.add(tip);
    }
    const pending = new Set<string>();
    const list = [...shas];
    for (let i = 0; i < list.length; i += 200) {
      const out = await gitOut(cmd, repoRoot, [
        "rev-list",
        ...list.slice(i, i + 200),
        "--not",
        ...targets,
        ...coveredTips,
      ]);
      if (out === null) return "unknown";
      for (const l of out.split("\n")) {
        const s = l.trim();
        if (s) pending.add(s);
      }
    }
    if (!pending.size) return "ok";
    const pendingList = [...pending];
    const activeRt = rt ?? (await makeFallbackRuntime(cmd, false));
    const commonDir = await resolveCommonDirFor(repoRoot, cmd, commonDirHint);
    await activeRt.commitProps.ensureMeta(repoRoot, commonDir, pendingList, cmd);
    await activeRt.commitProps.ensurePatchIds(repoRoot, commonDir, pendingList, cmd);
    try {
      for (const sha of pendingList) {
        if (await commitContentless(repoRoot, sha, cmd, activeRt, commonDir)) {
          return "lost";
        }
        if (
          await patchEquivalent(repoRoot, sha, targets, cmd, activeRt, commonDir)
        ) {
          continue;
        }
        return "lost";
      }
      return "ok";
    } finally {
      if (!rt) activeRt.commitProps.flush();
    }
  };

  /**
   * «Ничего не теряется» for a working copy.
   */
  const nothingLost = async (
    env: EnvDto,
    path: string,
    ownBranch: string | undefined,
    repoRoot: string,
    targets: string[],
    coveredTips: string[] = [],
    cmd: CmdRunner = deps.cmd,
    rt?: SweepRuntime,
    commonDirHint?: string,
  ): Promise<"ok" | "lost" | "unknown"> => {
    const refs = ["HEAD"];
    for (const b of [env.branchName?.trim(), ownBranch?.trim()]) {
      if (!b) continue;
      const ref = `refs/heads/${b}`;
      if (refs.includes(ref)) continue;
      if (
        await gitOk(cmd, path, [
          "rev-parse",
          "--verify",
          "--quiet",
          ref,
        ])
      ) {
        refs.push(ref);
      }
    }
    const extra = await gitOut(cmd, path, [
      "for-each-ref",
      "--format=%(refname)",
      "refs/worktree/",
      "refs/bisect/",
    ]);
    if (extra === null) return "unknown";
    for (const r of extra
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)) {
      if (!refs.includes(r)) refs.push(r);
    }
    return reflogPositionsSafe(
      path,
      refs,
      repoRoot,
      targets,
      [],
      coveredTips,
      cmd,
      rt,
      commonDirHint,
    );
  };

  type ReflogProof = "ok" | "reflog-disabled" | "reflog-unknown";

  /** §15.2 r34.38: prove that reflogs mean what their content says. */
  const reflogProof = async (
    path: string,
    branch?: string,
    cmd: CmdRunner = deps.cmd,
  ): Promise<ReflogProof> => {
    const cfg = await gitRes(cmd, path, [
      "config",
      "--get",
      "core.logAllRefUpdates",
    ]);
    if (cfg.code === 0) {
      const v = cfg.stdout.trim().toLowerCase();
      if (["false", "no", "off", "0"].includes(v)) return "reflog-disabled";
      if (!["true", "yes", "on", "1", "always"].includes(v)) {
        return "reflog-unknown";
      }
    } else if (cfg.code === 1 && !cfg.stderr.trim()) {
      const bare = (
        await gitOut(cmd, path, ["rev-parse", "--is-bare-repository"])
      )?.trim();
      if (bare !== "false") return "reflog-unknown";
    } else {
      return "reflog-unknown";
    }
    if (branch?.trim()) {
      const ref = `refs/heads/${branch.trim()}`;
      if (!(await gitOk(cmd, path, ["reflog", "exists", ref]))) {
        return "reflog-unknown";
      }
      const entries = await gitOut(cmd, path, [
        "reflog",
        "show",
        "--format=%H %gs",
        ref,
      ]);
      const lines = entries?.split("\n").filter(Boolean) ?? [];
      if (!lines.length) return "reflog-unknown";
      const oldest = lines[lines.length - 1]!;
      if (!/^[0-9a-f]{40} branch: Created from /.test(oldest)) {
        return "reflog-unknown";
      }
    }
    if (!(await gitOk(cmd, path, ["reflog", "exists", "HEAD"]))) {
      return "reflog-unknown";
    }
    const headEntries = await gitOut(cmd, path, [
      "reflog",
      "show",
      "--format=%H",
      "HEAD",
    ]);
    if (!headEntries?.trim()) return "reflog-unknown";
    return "ok";
  };

  interface ReflogWatermark {
    count: number;
    top: string;
    base: string;
  }

  /** §15.2: branch reflog watermark stored in janitor_branch_pending. */
  const reflogWatermark = async (
    cwd: string,
    branch: string,
    cmd: CmdRunner = deps.cmd,
  ): Promise<ReflogWatermark | null> => {
    const ref = `refs/heads/${branch}`;
    const countOut = await gitOut(cmd, cwd, [
      "reflog",
      "show",
      "--format=%H",
      ref,
    ]);
    if (countOut === null) return null;
    const count = countOut.split("\n").filter(Boolean).length;
    const all = await gitOut(cmd, cwd, [
      "reflog",
      "show",
      "--date=unix",
      "--format=%H %gd %gs",
      ref,
    ]);
    const lines = all?.split("\n").filter(Boolean) ?? [];
    if (!count || !lines.length) return null;
    return { count, top: lines[0]!, base: lines[lines.length - 1]! };
  };

  /**
   * §15 п.3 (PLUG-202): tracked files carrying `skip-worktree` or
   * `assume-unchanged` (`git ls-files -v` — tag `S` or a lowercase
   * letter) are invisible to `git status`, so a dirty one must be
   * found by comparing the disk content (`git hash-object`) to the
   * index blob. A flagged file missing on disk (sparse-checkout out
   * of the cone) is skipped; a probe failure returns null — nothing
   * is proven (`hidden-unknown`).
   */
  const nulList = (out: string | null): string[] | null =>
    out === null ? null : out.split("\0").filter(Boolean);

  const stdinPaths = (paths: string[]): string =>
    paths.length ? `${paths.join("\0")}\0` : "";

  /** Cone-mode inclusion: root files, files under a listed directory and
   * files directly in a parent directory of a listed directory. */
  const pathInSparseCone = (file: string, dirs: string[]): boolean => {
    if (!file.includes("/")) return true;
    const dir = file.slice(0, file.lastIndexOf("/"));
    for (const raw of dirs) {
      const d = raw.replace(/^\/+|\/+$/g, "");
      if (!d) continue;
      if (file === d || file.startsWith(`${d}/`)) return true;
      let cur = d;
      while (cur.includes("/")) {
        cur = cur.slice(0, cur.lastIndexOf("/"));
        if (dir === cur) return true;
      }
    }
    return false;
  };

  /**
   * §15.2 r34.38: tracked files carrying `skip-worktree` or
   * `assume-unchanged` are compared through a temporary index (never by
   * `hash-object` — a symlink's content is its target text). The real
   * index is copied before `write-tree`, so even cache-tree/mtime side
   * effects never reach the working copy. Null means nothing is proven.
   */
  const hiddenChangedFiles = async (
    path: string,
    /** release r11.39 п.6: команды со сроком копии. */
    cmd: CmdRunner = deps.cmd,
  ): Promise<{ changed: string[]; deleted: string[] } | null> => {
    const verbose = await gitOut(cmd, path, ["ls-files", "-v", "-z"]);
    if (verbose === null) return null;
    const flagged: { path: string; skip: boolean }[] = [];
    for (const rec of verbose.split("\0")) {
      if (!rec) continue;
      const tag = rec[0]!;
      if (tag === "S" || (tag >= "a" && tag <= "z")) {
        flagged.push({ path: rec.slice(2), skip: tag === "S" || tag === "s" });
      }
    }
    if (!flagged.length) return { changed: [], deleted: [] };
    for (const f of flagged) {
      try {
        if ((await lstat(join(path, f.path))).isDirectory()) return null;
      } catch {
        // missing on disk is handled by update-index --add --remove + sparse check
      }
    }
    const paths = flagged.map((f) => f.path);

    const indexPathRaw = await gitOut(cmd, path, [
      "rev-parse",
      "--git-path",
      "index",
    ]);
    if (!indexPathRaw) return null;
    const indexPath = isAbsolute(indexPathRaw.trim())
      ? indexPathRaw.trim()
      : join(path, indexPathRaw.trim());
    const tmpDir = mkdtempSync(join(tmpdir(), "jan-hidden-"));
    try {
      const realCopy = join(tmpDir, "real-index");
      try {
        copyFileSync(indexPath, realCopy);
      } catch {
        return null;
      }
      const ireal = (
        await gitOut(cmd, path, ["write-tree"], {
          GIT_INDEX_FILE: realCopy,
        })
      )?.trim();
      if (!ireal) return null;

      const cIndex = join(tmpDir, "probe-index");
      if (
        (await gitOut(cmd, path, ["read-tree", ireal], {
          GIT_INDEX_FILE: cIndex,
        })) === null
      ) {
        return null;
      }
      const env = { GIT_INDEX_FILE: cIndex };
      const stdin = stdinPaths(paths);
      if (
        (await gitOut(
          cmd,
          path,
          [...UPDATE_INDEX_CLEAR_FLAGS_ARGS],
          env,
          stdin,
        )) === null
      ) {
        return null;
      }
      if (
        (await gitOut(
          cmd,
          path,
          [...UPDATE_INDEX_ADD_REMOVE_ARGS],
          env,
          stdin,
        )) === null
      ) {
        return null;
      }
      const ctree = (
        await gitOut(cmd, path, ["write-tree"], env)
      )?.trim();
      if (!ctree) return null;
      const diff = await gitOut(cmd, path, [
        "diff-tree",
        "-r",
        "-z",
        "--no-renames",
        "--name-status",
        ireal,
        ctree,
      ]);
      if (diff === null) return null;
      const recs = diff.split("\0").filter(Boolean);
      const changed = new Set<string>();
      const deletedCandidates = new Set<string>();
      for (let i = 0; i + 1 < recs.length; i += 2) {
        const st = recs[i]!;
        const file = recs[i + 1]!;
        if (!paths.includes(file)) return null;
        if (st === "M" || st === "T") changed.add(file);
        else if (st === "D") deletedCandidates.add(file);
        else return null;
      }
      if (recs.length % 2 !== 0) return null;

      const deleted = new Set<string>();
      if (deletedCandidates.size) {
        const boolConfig = async (
          key: string,
        ): Promise<boolean | null | undefined> => {
          const r = await gitRes(cmd, path, [
            "config",
            "--type=bool",
            "--get",
            key,
          ]);
          if (r.code !== 0) return undefined; // absent — simply «off»
          const v = r.stdout.trim().toLowerCase();
          if (v === "true" || v === "yes" || v === "on" || v === "1") return true;
          if (v === "false" || v === "no" || v === "off" || v === "0" || v === "") {
            return false;
          }
          return null;
        };
        const sparse = await boolConfig("core.sparseCheckout");
        const cone = await boolConfig("core.sparseCheckoutCone");
        if (sparse === null || cone === null) return null;
        let coneDirs: string[] | null = null;
        if (sparse === true) {
          if (cone !== true) return null;
          const list = await gitRes(cmd, path, ["sparse-checkout", "list"]);
          if (list.code !== 0) return null;
          coneDirs = list.stdout
            .split("\n")
            .map((l) => l.trim())
            .filter(Boolean);
          if (!coneDirs.length) return null;
        }
        for (const file of deletedCandidates) {
          const meta = flagged.find((f) => f.path === file);
          const provablyOutside =
            meta?.skip === true &&
            sparse === true &&
            cone === true &&
            coneDirs !== null &&
            !pathInSparseCone(file, coneDirs);
          if (!provablyOutside) deleted.add(file);
        }
      }
      return {
        changed: [...changed].sort(),
        deleted: [...deleted].sort(),
      };
    } finally {
      try {
        rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // temp cleanup is best-effort
      }
    }
  };

  /**
   * §15 п.3 (PLUG-203, грубое правило): nested git storage anywhere
   * under the copy means commits no origin check can see. The whole
   * copy is walked on the filesystem — `git status` never sees an
   * ignored bare clone — including ignored and untracked directories;
   * symlinks are never followed. A `.git` entry (file or directory)
   * below the root, or a directory with bare-storage structure
   * (`HEAD` + `objects/` + `refs/`), keeps the copy (`nested-repo`).
   * The copy's own `.git` at the root — a file for a linked worktree,
   * a directory for a main checkout — is skipped whole. A failed
   * read, a walk past depth 20 or the time budget proves nothing →
   * null (`nested-unknown`), the copy stays.
   * §17.4 (С8): the walk is async — sync `readdirSync` over a whole
   * copy blocked the server process for up to the 20 s budget (the
   * plugin shares it, twice per copy). Each directory yields to the
   * event loop; the budget, depth cap and `nested-unknown` verdict are
   * unchanged.
   */
  /**
   * §15 п.3 / §15.3 п.5 (PLUG-551, ADR-0091): nested git storage
   * walk. Outside `node_modules`, walks all directories; inside a
   * `node_modules` directory at depth ≥ 1, checks only `node_modules`
   * itself, `@scope` dirs, package roots (`<pkg>` / `@scope/<pkg>`)
   * and nested `node_modules` inside package roots (without descending
   * into package internals). Symlinks are never followed. Yields to
   * the event loop once per 32 directories read. Any read failure,
   * depth > 20 or 20 s budget overrun returns `null` (`nested-unknown`).
   */
  const NESTED_SCAN_MS = 20_000;
  const NESTED_MAX_DEPTH = 20;
  const NESTED_YIELD_EVERY = 32;
  const readNestedDir =
    deps.nestedReaddir ??
    ((dir: string) => readdir(dir, { withFileTypes: true }));
  const nestedStorageIn = async (
    path: string,
  ): Promise<boolean | null> => {
    const deadline = Date.now() + NESTED_SCAN_MS;
    let dirsRead = 0;

    const readEntries = async (dir: string): Promise<Dirent[] | null> => {
      let entries: Dirent[];
      try {
        entries = await readNestedDir(dir);
      } catch {
        return null;
      }
      dirsRead += 1;
      if (dirsRead % NESTED_YIELD_EVERY === 0) {
        await new Promise<void>((r) => setImmediate(r));
      }
      return entries;
    };

    const hasNestedGitOrBare = (
      entries: Dirent[],
      allowRootGit: boolean,
    ): boolean => {
      let bareHead = false;
      let bareObjects = false;
      let bareRefs = false;
      for (const e of entries) {
        if (e.name === ".git" && !allowRootGit) return true;
        if (e.name === "HEAD" && !e.isDirectory()) bareHead = true;
        else if (e.name === "objects" && e.isDirectory()) bareObjects = true;
        else if (e.name === "refs" && e.isDirectory()) bareRefs = true;
      }
      return bareHead && bareObjects && bareRefs;
    };

    const walkPackageRoot = async (
      pkgDir: string,
      depth: number,
    ): Promise<boolean | null> => {
      if (depth > NESTED_MAX_DEPTH || Date.now() > deadline) return null;
      const entries = await readEntries(pkgDir);
      if (entries === null) return null;
      if (hasNestedGitOrBare(entries, false)) return true;
      for (const e of entries) {
        if (e.name === "node_modules" && e.isDirectory()) {
          const found = await walkNodeModules(
            join(pkgDir, e.name),
            depth + 1,
          );
          if (found !== false) return found;
        }
      }
      return false;
    };

    const walkScopeDir = async (
      scopeDir: string,
      depth: number,
    ): Promise<boolean | null> => {
      if (depth > NESTED_MAX_DEPTH || Date.now() > deadline) return null;
      const entries = await readEntries(scopeDir);
      if (entries === null) return null;
      if (hasNestedGitOrBare(entries, false)) return true;
      for (const e of entries) {
        if (!e.isDirectory()) continue;
        const found = await walkPackageRoot(join(scopeDir, e.name), depth + 1);
        if (found !== false) return found;
      }
      return false;
    };

    const walkNodeModules = async (
      nmDir: string,
      depth: number,
    ): Promise<boolean | null> => {
      if (depth > NESTED_MAX_DEPTH || Date.now() > deadline) return null;
      const entries = await readEntries(nmDir);
      if (entries === null) return null;
      if (hasNestedGitOrBare(entries, false)) return true;
      for (const e of entries) {
        if (!e.isDirectory()) continue;
        const child = join(nmDir, e.name);
        const found = e.name.startsWith("@")
          ? await walkScopeDir(child, depth + 1)
          : await walkPackageRoot(child, depth + 1);
        if (found !== false) return found;
      }
      return false;
    };

    const walk = async (dir: string, depth: number): Promise<boolean | null> => {
      if (depth > NESTED_MAX_DEPTH || Date.now() > deadline) return null;
      const entries = await readEntries(dir);
      if (entries === null) return null;
      if (hasNestedGitOrBare(entries, depth === 0)) return true;
      for (const e of entries) {
        if (e.name === ".git") {
          // The copy's own `.git` at the root is its own storage, not
          // a nested repository — it is not entered either.
          if (depth === 0) continue;
          return true;
        }
        if (!e.isDirectory()) continue;
        const child = join(dir, e.name);
        const found =
          e.name === "node_modules"
            ? await walkNodeModules(child, depth + 1)
            : await walk(child, depth + 1);
        if (found !== false) return found;
      }
      return false;
    };
    return walk(path, 0);
  };

  /**
   * §16.3 (PLUG-199): submodule objects live in the copy's own git dir
   * (`$GIT_DIR/modules/<name>` — inside `<common>/worktrees/<id>/` for a
   * linked worktree) and die with it, outside every origin check — a
   * copy carrying submodules is never removed. Presence is proven by
   * `.gitmodules` at the copy root or a `modules/` dir under the
   * worktree's git dir; a failed `--git-dir` probe proves nothing —
   * `null` keeps the copy.
   */
  const copyHasSubmodules = async (
    path: string,
    gitDir?: string | null,
    cmd: CmdRunner = deps.cmd,
  ): Promise<boolean | null> => {
    if (existsSync(join(path, ".gitmodules"))) return true;
    const staged = await gitOut(cmd, path, ["ls-files", "-s"]);
    if (staged === null) return null;
    if (staged.split("\n").some((l) => l.startsWith("160000 "))) {
      return true;
    }
    let dir = gitDir;
    if (dir === undefined) {
      const raw = await gitOut(cmd, path, [
        "rev-parse",
        "--git-dir",
      ]);
      if (raw === null) return null;
      dir = raw.trim();
      if (dir && !isAbsolute(dir)) dir = join(path, dir);
    }
    if (!dir) return null;
    return existsSync(join(dir, "modules"));
  };

  const unfinishedOp = async (
    path: string,
    gitDir?: string | null,
    cmd: CmdRunner = deps.cmd,
  ): Promise<boolean | null> => {
    let dir = gitDir;
    if (dir === undefined) {
      const raw = await gitOut(cmd, path, [
        "rev-parse",
        "--git-dir",
      ]);
      if (raw === null) return null;
      dir = raw.trim();
      if (dir && !isAbsolute(dir)) dir = join(path, dir);
    }
    if (!dir) return null;
    return (
      ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REBASE_HEAD", "REVERT_HEAD"].some(
        (f) => existsSync(join(dir, f)),
      ) ||
      existsSync(join(dir, "rebase-merge")) ||
      existsSync(join(dir, "rebase-apply"))
    );
  };

  const run = async (
    opts: JanitorRunOptions = {},
  ): Promise<JanitorRunSummary> => {
    const runWallStart = performance.now();
    const at = now();
    const timings: JanitorTimings = {
      totalMs: 0,
      envsMs: 0,
      fetchMs: 0,
      threadsMs: 0,
      propsMs: 0,
      copiesMs: 0,
      fastMs: 0,
      branchesMs: 0,
      applyMs: 0,
      ledgerMs: 0,
      gitCommands: 0,
      threadReads: 0,
      cascades: 0,
      envs: 0,
      copies: 0,
      branches: 0,
      propsHits: 0,
      propsMisses: 0,
      launcherRestarts: 0,
    };
    const summary: JanitorRunSummary = {
      applied: false,
      removedCopies: 0,
      removedBranches: 0,
      archivedThreads: 0,
      emptyShellsRemoved: 0,
      freedKb: 0,
      ready: 0,
      readyItems: [],
      removedItems: [],
      orphanBranches: 0,
      kept: {},
      reported: [],
      errors: [],
      timings,
    };

    const cfgLoad = await deps.loadConfig();
    if (cfgLoad.errors.length) {
      for (const e of cfgLoad.errors) {
        log.warn?.(`orchestrator janitor: ${e.path}: ${e.message}`);
      }
      summary.skipped = "invalid-config";
      summary.errors = cfgLoad.errors.map((e) => `${e.path}: ${e.message}`);
      timings.totalMs = Math.max(0, Math.round(performance.now() - runWallStart));
      return summary;
    }
    const cfg = cfgLoad.config;
    // A --dry-run pass reads everything and writes nothing, so it is
    // allowed even while the janitor is disabled — that is how the user
    // previews what enabling it would do (§6 janitor run --dry-run).
    if (!cfg?.enabled && !opts.dryRun) {
      summary.skipped = "disabled";
      timings.totalMs = Math.max(0, Math.round(performance.now() - runWallStart));
      return summary;
    }
    const effective: JanitorConfig = cfg ?? {
      enabled: false,
      mode: "report",
      afterMergeMs: 10 * 3_600_000,
      abandonedAfterMs: 10 * 86_400_000,
      serviceWorktreeTimeoutMs: 2 * 3_600_000,
      afterZeroCommitFinishMs: 3_600_000,
      supersededAfterTaskDoneMs: 48 * 3_600_000,
      intervalMinutes: 60,
      excludeProjects: [],
      protectedBranches: ["main", "master", "dev"],
      deleteBranches: false,
      scope: "workers",
    };
    const apply = effective.enabled && effective.mode === "apply" && !opts.dryRun;
    summary.applied = apply;

    // §15: «--dry-run ничего не пишет и ничего не отправляет» — no run
    // row, no janitor_meta marks, no coordinator messages; the pass is
    // a pure preview. In-memory streak mirrors still advance so
    // repeated dry-runs of one process behave like real runs.
    const dry = opts.dryRun === true;
    const runId = dry ? undefined : deps.janitor.startRun(at);
    summary.runId = runId;

    const finish = (error?: string) => {
      timings.totalMs = Math.max(0, Math.round(performance.now() - runWallStart));
      if (runId !== undefined) {
        deps.janitor.finishRun(
          runId,
          {
            removed: summary.removedCopies + summary.removedBranches,
            kept: Object.values(summary.kept).reduce((a, b) => a + b, 0),
            freedKb: summary.freedKb,
            error: error ?? null,
          },
          now(),
        );
      }
      const keptText = Object.entries(summary.kept)
        .map(([r, n]) => `${r}=${n}`)
        .join(" ");
      log.info?.(
        `[orchestrator] janitor: removed ${summary.removedCopies} copies, ` +
          `${summary.removedBranches} branches, ${summary.archivedThreads} threads, ` +
          `${summary.emptyShellsRemoved} empty shells, ` +
          `freed ${Math.round(summary.freedKb / 1024)} MB` +
          (keptText ? `; kept: ${keptText}` : "") +
          (error ? `; error: ${error}` : ""),
      );
      // §62.10 п.2 (T33) & §63.6 (T25): one journal line with all timings fields; no ids, paths, branches, or SHAs.
      log.info?.(
        `[orchestrator] janitor timings: ` +
          `totalMs=${timings.totalMs} envsMs=${timings.envsMs} ` +
          `fetchMs=${timings.fetchMs} threadsMs=${timings.threadsMs} ` +
          `propsMs=${timings.propsMs} copiesMs=${timings.copiesMs} ` +
          `fastMs=${timings.fastMs} branchesMs=${timings.branchesMs} ` +
          `applyMs=${timings.applyMs} ledgerMs=${timings.ledgerMs} ` +
          `gitCommands=${timings.gitCommands} threadReads=${timings.threadReads} ` +
          `cascades=${timings.cascades} envs=${timings.envs} ` +
          `copies=${timings.copies} branches=${timings.branches} ` +
          `propsHits=${timings.propsHits} propsMisses=${timings.propsMisses} ` +
          `launcherRestarts=${timings.launcherRestarts}`,
      );
    };

    // §17.4 (мелко 11, PLUG-212): below the git floor the «ничего не
    // теряется» probe (`patch-id --verbatim`) does not exist — refuse
    // the whole pass with a hint rather than collect misleading
    // verdicts.
    const gv = await gitVersion();
    if (!(await gitSupported())) {
      const text = t("jn.unsupportedGit", {
        maj: MIN_GIT[0],
        min: MIN_GIT[1],
        found: gv
          ? t("jn.foundVersion", { v: `${gv.major}.${gv.minor}` })
          : t("jn.versionFailed"),
      });
      summary.skipped = "unsupported-git";
      summary.errors.push(text);
      log.warn?.(`orchestrator janitor: ${text}`);
      finish(text);
      return summary;
    }

    try {
      const ctx = await runBody(
        effective,
        apply,
        summary,
        dry,
        timings,
        buildPatchFormat(gv?.raw ?? "unknown"),
      );
      // §63.3 / §63.6 А п.5: unproven environment list or fatal launcher failure
      // cancels the pass completely — no remote queue drain, no coordinator notify.
      if (
        summary.skipped === "environments-unproven" ||
        summary.skipped === "git-launcher-failed"
      ) {
        finish(summary.skipped);
        return summary;
      }
      // §8.2 п.3 (PLUG-487, Б3): drain `remote_cleanup_queue` strictly when
      // `!opts.dryRun && apply` (never in `--dry-run`, `mode: "report"`, or `enabled: false`).
      if (!dry && apply && deps.workerPoolHealth) {
        await drainRemoteCleanupQueue({
          store: deps.store,
          workerPoolHealth: deps.workerPoolHealth,
          now: now(),
          recordEvent: (kind, payload) =>
            deps.store.recordTaskEvent(kind, payload, now()),
          log,
        });
      }
      // The daily «брошено» message is report output — it goes out in
      // report and apply modes (never on --dry-run), with the
      // janitor_meta marks persisted so a restart cannot resend it.
      if (!dry) await notifyCoordinators(summary, ctx);
      finish();
    } catch (e) {
      if (isGitLauncherFailedError(e)) {
        summary.skipped = "git-launcher-failed";
        summary.errors.push(e.message);
        finish("git-launcher-failed");
        return summary;
      }
      const text = message(e);
      summary.errors.push(text);
      finish(text);
    }
    return summary;
  };

  /** Run output the notify step needs (§15, PLUG-192). */
  interface RunContext {
    /**
     * Envs that got a definite, non-transient outcome this run — only
     * those may leave the announced-abandoned list. Transient results
     * (`fetch-failed`, `threads-unknown`, `not-a-repo`, `missing-path`,
     * a failed `git status`/reflog/probe, a failed archive) leave it
     * untouched, so a flapping run cannot cause a repeat announcement.
     */
    definite: Set<string>;
    /** Every env id BB reported — an id absent here no longer exists. */
    allEnvIds: Set<string>;
  }
  const runBody = async (
    cfg: JanitorConfig,
    apply: boolean,
    summary: JanitorRunSummary,
    dry: boolean,
    timings: JanitorTimings,
    patchFormat: string,
  ): Promise<RunContext> => {
    const ctx: RunContext = {
      definite: new Set(),
      allEnvIds: new Set(),
    };
    const at = now();
    const persist = apply;
    const primaryPathChecker = createPathInsideChecker(pathFs, { cache: true });
    const freshPathChecker = () =>
      createPathInsideChecker(pathFs, { cache: false });
    const ledger = !dry;

    // §62.6: bounded pool for read-only git commands + pass-level counters.
    const gitPoolLimit = Math.max(1, deps.gitPoolLimit ?? JANITOR_GIT_POOL);
    const gitPool = createGitPool(gitPoolLimit);
    let envsMsAccum = 0;
    let fetchMsAccum = 0;
    let threadsMsAccum = 0;
    let propsMsAccum = 0;
    let copiesMsAccum = 0;
    let fastMsAccum = 0;
    let branchesMsAccum = 0;
    let applyMsAccum = 0;
    let ledgerMsAccum = 0;
    let launcher: GitLauncher | null = null;

    const assertLauncherAlive = (): void => {
      if (launcher?.failed()) {
        throw launcher.fatalError()!;
      }
    };

    const runCmd: CmdRunner = {
      run: (file, args, opts) => {
        if (basename(file) === "git") {
          assertLauncherAlive();
          timings.gitCommands += 1;
          const target = launcher ?? deps.cmd;
          return gitPool.run(() => target.run(file, args, opts));
        }
        return deps.cmd.run(file, args, opts);
      },
      ...(typeof deps.cmd.pipe === "function" || deps.createLauncher
        ? {
            pipe: (source, sinks, opts) => {
              if (basename(source.file) === "git") {
                assertLauncherAlive();
                timings.gitCommands += 1;
              }
              const target = launcher ?? deps.cmd;
              if (typeof target.pipe !== "function") {
                throw new Error("cmd runner does not support pipe");
              }
              return gitPool.run(() => target.pipe!(source, sinks, opts));
            },
          }
        : {}),
    };

    // §62.7: read `janitor_items` once per pass; batch normal writes; flush in finally.
    const ledgerCache = new JanitorLedger(deps.janitor, {
      enabled: ledger,
      batchLimit: LEDGER_BATCH_LIMIT,
      onFlushMs: (ms) => {
        ledgerMsAccum += ms;
      },
    });

    const commitProps = createCommitProps({
      cmd: runCmd,
      store: deps.janitor,
      format: patchFormat,
      dryRun: dry,
      now,
      log,
      timeoutMs: GIT_TIMEOUT_MS,
      concurrency: gitPoolLimit,
      onStats: {
        hit: (n) => {
          timings.propsHits += n;
        },
        miss: (n) => {
          timings.propsMisses += n;
        },
      },
      onWorkMs: (ms) => {
        propsMsAccum += ms;
      },
    });

    const rt: SweepRuntime = {
      cmd: runCmd,
      commitProps,
      dry,
      at,
      remoteTargetShasByRepo: new Map(),
      shallowByRepo: new Map(),
      windowCache: new Map(),
      targetTreeCache: new Map(),
      targetAncestorCache: new Map(),
      batchAncestorCache: new Map(),
      ancestorCache: new Map(),
      proofsCache: new Map(),
      pendingProofUpserts: new Map(),
      pendingProofTouches: new Map(),
    };

    const flushCaches = () => {
      commitProps.flush();
      if (!dry) {
        if (rt.pendingProofUpserts.size > 0) {
          const rows = [...rt.pendingProofUpserts.values()];
          rt.pendingProofUpserts.clear();
          try {
            deps.janitor.upsertMergedProofs(rows);
          } catch (e) {
            log.warn?.(
              `orchestrator janitor: merged proofs write failed: ${message(e)}`,
            );
          }
        }
        if (rt.pendingProofTouches.size > 0) {
          const entries = [...rt.pendingProofTouches.values()];
          rt.pendingProofTouches.clear();
          try {
            deps.janitor.touchMergedProofs(entries, now());
          } catch (e) {
            log.warn?.(
              `orchestrator janitor: merged proofs touch failed: ${message(e)}`,
            );
          }
        }
      }
    };

    const syncTimings = () => {
      timings.envsMs = Math.max(0, Math.round(envsMsAccum));
      timings.fetchMs = Math.max(0, Math.round(fetchMsAccum));
      timings.threadsMs = Math.max(0, Math.round(threadsMsAccum));
      timings.propsMs = Math.max(0, Math.round(propsMsAccum));
      timings.copiesMs = Math.max(0, Math.round(copiesMsAccum));
      timings.fastMs = Math.max(0, Math.round(fastMsAccum));
      timings.branchesMs = Math.max(0, Math.round(branchesMsAccum));
      timings.applyMs = Math.max(0, Math.round(applyMsAccum));
      timings.ledgerMs = Math.max(0, Math.round(ledgerMsAccum));
      if (launcher) {
        timings.launcherRestarts = launcher.restarts();
      }
    };

    try {
    const exclude = new Set(cfg.excludeProjects);
    const localHost = deps.localHostId
      ? String((await deps.localHostId()) ?? "")
      : "";
    const envsStart = performance.now();
    const allEnvs = await listEnvironments();
    envsMsAccum += performance.now() - envsStart;
    if (allEnvs === null) {
      // §63.3: unproven list aborts before any git command, DB write, or message.
      summary.skipped = "environments-unproven";
      summary.errors.push("environments-unproven");
      return ctx;
    }
    timings.envs = allEnvs.length;
    for (const e of allEnvs) ctx.allEnvIds.add(e.id);

    // §63.6 А п.1: start out-of-process git launchers only after the env list is proven.
    if (deps.createLauncher) {
      launcher = deps.createLauncher({
        log,
        onRestart: (n) => {
          timings.launcherRestarts = n;
        },
      });
    } else if (isDefaultCmdRunner(deps.cmd)) {
      launcher = createGitLauncher({
        log,
        onRestart: (n) => {
          timings.launcherRestarts = n;
        },
      });
    }

    // §15.2 п.5: durable registry of worktrees roots for empty shell cleanup.
    // Corrupt meta skips shell cleanup without overwriting the stored value.
    let worktreesRootsCorrupt = false;
    const worktreesRoots = new Set<string>();
    const rawShellRoots = deps.janitor.meta("worktreesRoots");
    if (rawShellRoots !== undefined && rawShellRoots.trim() !== "") {
      try {
        const parsed = JSON.parse(rawShellRoots) as unknown;
        if (
          !Array.isArray(parsed) ||
          parsed.some((x) => typeof x !== "string" || !x.trim())
        ) {
          worktreesRootsCorrupt = true;
        } else {
          for (const r of parsed as string[]) worktreesRoots.add(r);
        }
      } catch {
        worktreesRootsCorrupt = true;
      }
    }
    if (!worktreesRootsCorrupt) {
      const addShellRoot = (raw: string) => {
        try {
          worktreesRoots.add(realpathSync(raw));
        } catch {
          worktreesRoots.add(raw);
        }
      };
      for (const e of allEnvs) {
        if (
          e.managed === true &&
          e.environmentProviderId === "git-worktree" &&
          typeof e.path === "string" &&
          e.path.length > 0 &&
          (!localHost || !e.hostId || e.hostId === localHost)
        ) {
          const shell = dirname(e.path);
          if (/^thr_[a-z0-9]+-\d+$/.test(basename(shell))) {
            addShellRoot(dirname(shell));
          }
        }
      }
      if (deps.worktreesRoot?.trim()) {
        addShellRoot(deps.worktreesRoot.trim());
      }
      if (!dry && worktreesRoots.size > 0) {
        deps.janitor.setMeta(
          "worktreesRoots",
          JSON.stringify([...worktreesRoots].slice(-500)),
        );
      }
    }
    // `bb/` branches belonging to envs the janitor must not touch —
    // excluded projects, and envs of other machines — stay out of the
    // branch sweep even when the repo itself is in scope.
    const excludedBranches = new Set(
      allEnvs
        .filter(
          (e) =>
            exclude.has(e.projectId ?? "") ||
            (!!localHost && !!e.hostId && e.hostId !== localHost),
        )
        .map((e) => e.branchName?.trim())
        .filter((b): b is string => !!b),
    );
    const envs = allEnvs.filter(
      (e) =>
        e.managed === true &&
        e.environmentProviderId === "git-worktree" &&
        e.status === "ready" &&
        typeof e.path === "string" &&
        e.path.length > 0 &&
        !exclude.has(e.projectId ?? "") &&
        // Envs of other machines are unreachable to `git -C` — without
        // the filter they only collect bogus `not-a-repo` rows.
        (!localHost || !e.hostId || e.hostId === localHost),
    );
    const envById = new Map(envs.map((e) => [e.id, e]));

    // §63.4 (PLUG-644): absence from `environment list` does not prove an env
    // is gone — confirm via `bb environment show <id> --json` parsed solely by
    // `environmentShowVerdict`, capped at `ENV_GONE_CHECKS_MAX` per pass
    // (coordinator bindings first, then `removing` ledger rows).
    let envGoneChecks = 0;
    const envGoneCache = new Map<string, "gone" | "alive" | "failed">();
    const confirmEnvGone = async (envId: string): Promise<boolean> => {
      const hit = envGoneCache.get(envId);
      if (hit !== undefined) return hit === "gone";
      if (envGoneChecks >= ENV_GONE_CHECKS_MAX) return false;
      envGoneChecks += 1;
      let res: BbCliResult;
      try {
        res = await deps.bbCli.run(
          ["environment", "show", envId, "--json"],
          { timeoutMs: BB_CLI_TIMEOUT_MS },
        );
      } catch {
        envGoneCache.set(envId, "failed");
        return false;
      }
      if (res.timedOut || res.spawnError) {
        envGoneCache.set(envId, "failed");
        return false;
      }
      const verdict = environmentShowVerdict(res);
      if (verdict === "gone") {
        envGoneCache.set(envId, "gone");
        return true;
      }
      if (verdict === "failed") {
        envGoneCache.set(envId, "failed");
        return false;
      }
      let parsed: EnvDto;
      try {
        const raw = JSON.parse(res.stdout.trim()) as unknown;
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          envGoneCache.set(envId, "failed");
          return false;
        }
        parsed = raw as EnvDto;
      } catch {
        envGoneCache.set(envId, "failed");
        return false;
      }
      if (parsed.status === "destroyed") {
        envGoneCache.set(envId, "gone");
        return true;
      }
      envGoneCache.set(envId, "alive");
      log.warn?.(
        `orchestrator janitor: список не показал живую среду ${envId}`,
      );
      return false;
    };

    // §16.9/§7 (r34.8, PLUG-392) & §63.4 (PLUG-644): coordinator bindings.
    // An env absent from the list closes `env-removed` ONLY after `show`
    // confirms `environment_not_found` or `status === "destroyed"`.
    // `--dry-run` asks `show` but does not write.
    if (deps.worktrees) {
      for (const b of deps.worktrees.envBindings()) {
        if (!ctx.allEnvIds.has(b.env_id)) {
          if (await confirmEnvGone(b.env_id)) {
            if (!dry) {
              deps.worktrees.setState(b.id, "env-removed", null, at);
            }
          }
        }
      }
    }
    // §16.9 п.1: bound coordinator envs and envs housing a live
    // coordinator-role thread are never archived or removed — the
    // janitor reports «coordinator-live» (or the held binding's own
    // reason) and moves on.
    const coordBoundEnvs = new Map<string, string>();
    if (deps.worktrees) {
      for (const b of deps.worktrees.envBindings()) {
        coordBoundEnvs.set(
          b.env_id,
          b.state === "held" && b.reason ? b.reason : "coordinator-live",
        );
      }
    }
    const coordBranches =
      deps.worktrees?.protectedBranches() ?? new Set<string>();

    const activeDelegations = (): Set<string> =>
      new Set(
        deps.store
          .listActive()
          .map((r) => r.thread_id)
          .filter((t): t is string => typeof t === "string"),
      );
    const delegatedThreads = activeDelegations();

    // §15 (r33.7, ADR-0024 п.4): «влита по задаче» — среда/ветка
    // промежуточного захода признаётся влитой, когда задача
    // подтверждённо опубликована на origin/<цель>: у её делегирования
    // есть запись `published` и её `published_sha` — предок
    // `origin/<target_branch>` (после успешного fetch прогона). Прямое
    // `merge-base --is-ancestor` для каждого промежуточного коммита не
    // требуется — re-review, доработки и squash-переписи с финальным
    // SHA не совпадают. Проверки безопасности (чистый `git status`,
    // процессы, сироты reflog — см. nothingLost) сохраняются полностью.
    const taskIndex = deps.store.delegationTaskIndex();
    const taskByEnv = new Map<string, string>();
    const taskByThread = new Map<string, string>();
    const taskByBranch = new Map<string, string>();
    for (const d of taskIndex) {
      if (d.envId) taskByEnv.set(d.envId, d.taskKey);
      if (d.threadId) taskByThread.set(d.threadId, d.taskKey);
      if (d.branch) taskByBranch.set(d.branch, d.taskKey);
    }
    const publishedByTask = new Map(
      deps.store.publishedReleases().map((r) => [r.taskKey, r]),
    );
    const supersededByTask = new Map(
      deps.store.completedReleases().map((r) => [r.taskKey, r]),
    );
    // §63.6 Б п.3: check task publication (`merge-base --is-ancestor published_sha
    // origin/<target>`) at most once per pass per `(repo, publishedSha, targetBranch)`.
    const releasePublishedCache = new Map<string, Promise<boolean>>();
    const isReleasePublishedOn = (
      repoRoot: string,
      commonDir: string,
      publishedSha: string,
      targetBranch: string,
    ): Promise<boolean> => {
      const key = `${canonicalRepoDir(commonDir)}\0${publishedSha}\0${targetBranch}`;
      let p = releasePublishedCache.get(key);
      if (!p) {
        p = gitOk(runCmd, repoRoot, [
          "merge-base",
          "--is-ancestor",
          publishedSha,
          `origin/${targetBranch}`,
        ]);
        releasePublishedCache.set(key, p);
      }
      return p;
    };
    const taskMergedOn = async (
      taskKey: string,
      repoRoot: string,
      commonDir?: string,
    ): Promise<boolean> => {
      const rel = publishedByTask.get(taskKey);
      if (!rel) return false;
      return isReleasePublishedOn(
        repoRoot,
        commonDir ?? repoRoot,
        rel.publishedSha,
        rel.targetBranch,
      );
    };
    const taskKeyOfEnv = (env: EnvDto): string | null => {
      const direct = taskByEnv.get(env.id);
      if (direct) return direct;
      // Старые делегирования без `result_env_id` — привязка через тред.
      for (const t of graph.byEnv.get(env.id) ?? []) {
        const k = taskByThread.get(t.id);
        if (k) return k;
      }
      return null;
    };

    // §16.3: one global thread list builds the cascade graph — children
    // via `parentThreadId`, hidden forks via `sourceThreadId`. The graph
    // is rebuilt right before archiving (§15 «Действие»): the run-start
    // snapshot is stale by then.
    interface ThreadGraph {
      all: ThreadDto[] | null;
      byId: Map<string, ThreadDto>;
      byEnv: Map<string, ThreadDto[]>;
      childrenOf: Map<string, ThreadDto[]>;
    }
    // §62.8 (PLUG-554): reuse closing thread read of a successful cascade as
    // the entry read of the next cascade (never the pass-start graph; invalidated
    // on archive/unarchive, rollback, >10 s elapsed, or unproven list).
    let reusableClosingGraph: { graph: ThreadGraph; startedAt: number } | null =
      null;
    let lastFetchStartedAt = 0;

    const fetchGraph = async (): Promise<ThreadGraph> => {
      reusableClosingGraph = null;
      lastFetchStartedAt = now();
      timings.threadReads += 1;
      const t0 = performance.now();
      const all = await listThreads();
      threadsMsAccum += performance.now() - t0;
      const g: ThreadGraph = {
        all,
        byId: new Map(),
        byEnv: new Map(),
        childrenOf: new Map(),
      };
      for (const t of all ?? []) {
        g.byId.set(t.id, t);
        if (t.environmentId) {
          const list = g.byEnv.get(t.environmentId) ?? [];
          list.push(t);
          g.byEnv.set(t.environmentId, list);
        }
        for (const p of [t.parentThreadId, t.sourceThreadId]) {
          if (p) {
            const list = g.childrenOf.get(p) ?? [];
            list.push(t);
            g.childrenOf.set(p, list);
          }
        }
      }
      return g;
    };

    const takeCascadeEntryGraph = async (): Promise<ThreadGraph> => {
      const candidate = reusableClosingGraph;
      reusableClosingGraph = null;
      if (
        candidate &&
        candidate.graph.all !== null &&
        now() - candidate.startedAt <= CASCADE_GRAPH_REUSE_MS
      ) {
        return candidate.graph;
      }
      return fetchGraph();
    };

    // §63.6 Б п.5–6: launch `fetchGraph()` in parallel with repo discovery
    // (1 combined `rev-parse` per copy, falling back to the 4 commands on
    // unborn HEAD / non-4-line output) and `git fetch --prune origin`, waiting
    // for both before scanning copies.
    interface RepoInfo {
      root: string;
      /** Shared git dir (canonical `realpath`) — branch reflogs live here. */
      commonDir: string;
      fetched: boolean;
      isShallow: boolean;
      protectedTargets: string[];
      localBranches: string[];
      localBranchShas: Map<string, string>;
      remoteTargetShas: Map<string, string>;
      openBranches: Set<string>;
      /** Live (non-prunable, existing) worktree paths of the repo. */
      worktreePaths: string[];
      worktreeBranches: Map<string, string | undefined>;
      /** `git worktree list` failed — the sweep cannot prove openness. */
      worktreeListFailed: boolean;
    }
    interface DiscoveredCopy {
      env: EnvDto;
      commonDir: string | null;
      root: string | null;
      head: string | null;
      gitDir: string | null;
      ownBranch: string | undefined;
    }
    const repos = new Map<string, { root: string; envs: EnvDto[] }>();
    const repoByEnv = new Map<string, RepoInfo | null>();
    const discoveredByEnv = new Map<string, DiscoveredCopy>();

    const refreshRepoWorktrees = async (repo: RepoInfo): Promise<void> => {
      const worktreeList = await gitOut(runCmd, repo.root, [
        "worktree",
        "list",
        "--porcelain",
      ]);
      repo.worktreeListFailed = worktreeList === null;
      const liveWorktrees = parseWorktreeList(worktreeList ?? "")
        .worktrees.filter((w) => !w.prunable && existsSync(w.path));
      repo.worktreePaths = liveWorktrees.map((w) => w.path);
      repo.worktreeBranches = new Map(
        liveWorktrees.map((w) => [w.path, w.branch ?? undefined]),
      );
      repo.openBranches = new Set(
        liveWorktrees
          .map((w) => w.branch)
          .filter((b): b is string => !!b),
      );
    };

    const graphPromise = fetchGraph();
    const repoPhasePromise = (async () => {
      const discoverStart = performance.now();
      const discovered = await mapOrdered(
        envs,
        gitPoolLimit,
        async (env): Promise<DiscoveredCopy> => {
          const path = env.path!;
          if (!existsSync(path)) {
            return {
              env,
              commonDir: null,
              root: null,
              head: null,
              gitDir: null,
              ownBranch: undefined,
            };
          }
          // §63.6 Б п.5: read all four basic git facts in one command.
          const combined = await gitOut(runCmd, path, [
            "rev-parse",
            "--git-common-dir",
            "--git-dir",
            "HEAD",
            "--symbolic-full-name",
            "HEAD",
          ]);
          if (combined !== null) {
            const lines = combined.replace(/\r?\n$/, "").split("\n");
            if (lines.length === 4) {
              const rawCommon = lines[0]!.trim();
              const rawGitDir = lines[1]!.trim();
              const headRaw = lines[2]!.trim();
              const symRef = lines[3]!.trim();
              if (rawCommon && rawGitDir && FULL_SHA_RE.test(headRaw)) {
                const absCommon = isAbsolute(rawCommon)
                  ? rawCommon
                  : join(path, rawCommon);
                const commonDir = canonicalRepoDir(absCommon);
                const root =
                  basename(commonDir) === ".git"
                    ? dirname(commonDir)
                    : commonDir;
                const gitDir = isAbsolute(rawGitDir)
                  ? rawGitDir
                  : join(path, rawGitDir);
                // Detached HEAD prints literal "HEAD"; only `refs/heads/<name>` is a branch.
                const ownBranch = symRef.startsWith("refs/heads/")
                  ? symRef.slice("refs/heads/".length)
                  : "";
                return { env, commonDir, root, head: headRaw, gitDir, ownBranch };
              }
            }
          }
          // Fallback: original four commands (e.g. unborn branch with no commits).
          const common = await gitOut(runCmd, path, [
            "rev-parse",
            "--git-common-dir",
          ]);
          if (common === null) {
            return {
              env,
              commonDir: null,
              root: null,
              head: null,
              gitDir: null,
              ownBranch: undefined,
            };
          }
          const absCommon = isAbsolute(common.trim())
            ? common.trim()
            : join(path, common.trim());
          const commonDir = canonicalRepoDir(absCommon);
          const root =
            basename(commonDir) === ".git" ? dirname(commonDir) : commonDir;
          const gitDirRaw = await gitOut(runCmd, path, ["rev-parse", "--git-dir"]);
          const gitDir = gitDirRaw
            ? isAbsolute(gitDirRaw.trim())
              ? gitDirRaw.trim()
              : join(path, gitDirRaw.trim())
            : null;
          const head =
            (await gitOut(runCmd, path, ["rev-parse", "--verify", "HEAD"]))?.trim() ||
            null;
          const ownBranch = (
            await gitOut(runCmd, path, ["branch", "--show-current"])
          )?.trim();
          return { env, commonDir, root, head, gitDir, ownBranch };
        },
      );
      copiesMsAccum += performance.now() - discoverStart;

      for (const d of discovered) {
        discoveredByEnv.set(d.env.id, d);
        if (!d.commonDir || !d.root) {
          repoByEnv.set(d.env.id, null);
          continue;
        }
        const slot = repos.get(d.commonDir) ?? { root: d.root, envs: [] };
        slot.envs.push(d.env);
        repos.set(d.commonDir, slot);
      }

      // §16.3: previously seen roots are kept in `janitor_meta` for branch sweep.
      try {
        const seen = JSON.parse(deps.janitor.meta("repoRoots") ?? "[]") as {
          common: string;
          root: string;
        }[];
        for (const r of seen) {
          const canonCommon = canonicalRepoDir(r.common);
          if (!repos.has(canonCommon) && existsSync(r.root)) {
            repos.set(canonCommon, { root: r.root, envs: [] });
          }
        }
      } catch {
        // a corrupt meta value just means fewer sweep candidates
      }

      // §62.6 п.2: parallel `git fetch --prune origin` (up to JANITOR_FETCH_POOL = 4)
      // inside the read pool; per-repo reads begin only after that repo's fetch.
      const repoEntries = [...repos.entries()];
      const fetchPhaseStart = performance.now();
      const fetchedInfos = await mapOrdered(
        repoEntries,
        Math.min(JANITOR_FETCH_POOL, gitPoolLimit),
        async ([commonDir, { root }]) => {
          const info: RepoInfo = {
            root,
            commonDir,
            fetched: await gitOk(runCmd, root, ["fetch", "--prune", "origin"]),
            isShallow: false,
            protectedTargets: [],
            localBranches: [],
            localBranchShas: new Map(),
            remoteTargetShas: new Map(),
            openBranches: new Set(),
            worktreePaths: [],
            worktreeBranches: new Map(),
            worktreeListFailed: false,
          };
          if (info.fetched) {
            // One `for-each-ref` reads all local branches + SHAs and all origin targets + SHAs.
            const refsOut =
              (await gitOut(runCmd, root, [
                "for-each-ref",
                "--format=%(refname)%00%(objectname)",
                "refs/heads",
                "refs/remotes/origin",
              ])) ?? "";
            for (const line of refsOut.split("\n")) {
              const sep = line.indexOf("\0");
              if (sep < 0) continue;
              const ref = line.slice(0, sep).trim();
              const sha = line.slice(sep + 1).trim();
              if (!ref || !FULL_SHA_RE.test(sha)) continue;
              if (ref.startsWith("refs/heads/")) {
                const short = ref.slice("refs/heads/".length);
                info.localBranches.push(short);
                info.localBranchShas.set(short, sha);
              } else if (ref.startsWith("refs/remotes/origin/")) {
                info.remoteTargetShas.set(ref, sha);
              }
            }
            for (const b of cfg.protectedBranches) {
              const ref = `refs/remotes/origin/${b}`;
              if (info.remoteTargetShas.has(ref)) {
                info.protectedTargets.push(ref);
              }
            }
            await refreshRepoWorktrees(info);
            info.isShallow = await commitProps.isRepoShallow(
              root,
              commonDir,
              runCmd,
            );
          }
          return info;
        },
      );
      fetchMsAccum += performance.now() - fetchPhaseStart;
      return { repoEntries, fetchedInfos };
    })();

    const [graph, { repoEntries, fetchedInfos }] = await Promise.all([
      graphPromise,
      repoPhasePromise,
    ]);
    // §62.8 п.2: pass-start graph is never eligible for cascade entry reuse.
    reusableClosingGraph = null;
    let latestGraph = graph;

    // §16.9 п.1 (r34.8): a cascade holding a live coordinator-role
    // thread or a bound env is never archived — the coordinator copy
    // is the integration point its delegates publish into.
    const coordCascadeBlock = (
      memberList: ThreadDto[],
      envs: Map<string, EnvDto>,
    ): { env: string | null; reason: string } | null => {
      for (const t of memberList) {
        if (deps.store.threadRole(t.id)?.role === "orchestrator") {
          return {
            env: t.environmentId ?? null,
            reason: "coordinator-live",
          };
        }
      }
      for (const eid of envs.keys()) {
        const held = coordBoundEnvs.get(eid);
        if (held) return { env: eid, reason: held };
      }
      return null;
    };
    const coordHeldEnvReason = (envId: string): string | null =>
      coordBoundEnvs.get(envId) ??
      ((latestGraph.byEnv.get(envId) ?? []).some(
        (t) =>
          !t.archivedAt &&
          !t.deletedAt &&
          deps.store.threadRole(t.id)?.role === "orchestrator",
      )
        ? "coordinator-live"
        : null);
    const liveThreadsOf = (
      envId: string,
      g?: ThreadGraph,
    ): ThreadDto[] =>
      ((g ?? latestGraph).byEnv.get(envId) ?? []).filter(
        (t) => !t.archivedAt,
      );

    const pickThreadId = (env: EnvDto): string | null => {
      const list = latestGraph.byEnv.get(env.id) ?? [];
      const live = list.filter((t) => !t.archivedAt);
      return (
        live.find((t) => delegatedThreads.has(t.id))?.id ??
        live[0]?.id ??
        list[0]?.id ??
        ledgerCache.item(env.id)?.thread_id ??
        null
      );
    };

    const resetStreak = (env: EnvDto) => {
      if (persist) {
        const prev = ledgerCache.item(env.id);
        if (prev?.first_seen_at != null) {
          ledgerCache.upsert(
            env.id,
            {
              projectId: env.projectId ?? null,
              path: env.path ?? null,
              branch: env.branchName ?? null,
              state: prev.state,
              firstSeenAt: null,
            },
            now(),
          );
        }
      } else {
        firstSeenMem.delete(env.id);
      }
    };

    const repoInfos: RepoInfo[] = [];
    const seenRoots: { common: string; root: string }[] = [];
    for (let i = 0; i < repoEntries.length; i++) {
      const [commonDir, { root, envs: repoEnvs }] = repoEntries[i]!;
      const info = fetchedInfos[i]!;
      if (!info.fetched) {
        for (const env of repoEnvs) resetStreak(env);
      } else {
        rt.remoteTargetShasByRepo.set(commonDir, info.remoteTargetShas);
        rt.shallowByRepo.set(commonDir, info.isShallow);
      }
      for (const env of repoEnvs) repoByEnv.set(env.id, info);
      repoInfos.push(info);
      seenRoots.push({ common: commonDir, root });
    }
    if (!dry) {
      deps.janitor.setMeta(
        "repoRoots",
        JSON.stringify(seenRoots.slice(-500)),
      );
    }

    const reportedNow: {
      env: EnvDto;
      reason: string;
      threadId: string | null;
      isNew: boolean;
    }[] = [];
    const archivedNow = new Set<string>();
    const processedThreads = new Set<string>();
    const envBlocked = new Map<string, string>();
    const preArchiveShas = new Map<
      string,
      { tipSha: string | null; headSha: string | null }
    >();

    const pruneRepoWorktreePaths = async (
      repo: RepoInfo,
      vanished: ReadonlySet<string>,
    ) => {
      if (vanished.size === 0) return;
      repo.worktreePaths = repo.worktreePaths.filter((p) => !vanished.has(p));
      for (const path of vanished) primaryPathChecker.forget(path);
      // §62.9: re-read worktree list after vanished dir is detected.
      await refreshRepoWorktrees(repo);
    };
    const nestedInRepoWorktrees = async (
      repo: RepoInfo,
      parent: string,
      checker: PathInsideChecker = primaryPathChecker,
    ): Promise<boolean> => {
      const snapshot = [...repo.worktreePaths];
      const vanished = new Set<string>();
      const nested = await checker.anyInside(parent, snapshot, vanished);
      await pruneRepoWorktreePaths(repo, vanished);
      return nested;
    };
    const pruneArchivedMemberEnvs = async (memberEnvs: Map<string, EnvDto>) => {
      const reposToRefresh = new Set<RepoInfo>();
      for (const env of memberEnvs.values()) {
        const path = env.path;
        if (!path) continue;
        primaryPathChecker.forget(path);
        const missing = await primaryPathChecker.isEntryMissing(path);
        const repo = repoByEnv.get(env.id);
        if (repo && missing) reposToRefresh.add(repo);
      }
      // §62.9: re-read worktree list after copy removal / vanished dir.
      for (const repo of reposToRefresh) {
        await refreshRepoWorktrees(repo);
      }
    };

    const markReported = (env: EnvDto, reason: string) => {
      const prevReported = ledger
        ? ledgerCache.item(env.id)?.state === "reported"
        : reportedMem.has(env.id);
      reportedMem.add(env.id);
      reportedNow.push({
        env,
        reason,
        threadId: pickThreadId(env),
        isNew: !prevReported,
      });
      keep(summary, reason);
      if (ledger) {
        ledgerCache.upsert(
          env.id,
          {
            projectId: env.projectId ?? null,
            path: env.path ?? null,
            branch: env.branchName ?? null,
            threadId: pickThreadId(env),
            state: "reported",
            reason,
          },
          at,
        );
      }
    };

    const writeKept = (
      env: EnvDto,
      reason: string,
      firstSeenAt?: number | null,
    ) => {
      reportedMem.delete(env.id);
      if (!persist && firstSeenAt == null) firstSeenMem.delete(env.id);
      keep(summary, reason);
      if (ledger) {
        ledgerCache.upsert(
          env.id,
          {
            projectId: env.projectId ?? null,
            path: env.path ?? null,
            branch: env.branchName ?? null,
            threadId: pickThreadId(env),
            state: "kept",
            reason,
            ...(persist && firstSeenAt !== undefined
              ? { firstSeenAt }
              : {}),
          },
          at,
        );
      }
    };

    interface EnvFacts {
      ready: boolean;
      reason: string;
      reported: boolean;
      firstSeenAt: number | null;
      headSha?: string;
      coveredTips?: string[];
    }
    type CheckStage = "scan" | "pre-archive";
    // §63.6 Б п.1 (PLUG-644): per-copy scan-stage Promise caches shared across
    // `computeFacts`, `evaluateZeroFast`, and `evaluateSupersededFast`. Stored
    // as Promises so concurrent callers never duplicate work; NEVER used pre-archive.
    const scanNestedWalkPromises = new Map<string, Promise<boolean | null>>();
    const nestedStorageInRun = async (
      path: string,
      opts: { fresh?: boolean } = { fresh: true },
    ): Promise<boolean | null> => {
      const fresh = opts.fresh ?? true;
      if (fresh) return nestedStorageIn(path);
      let key: string;
      try {
        key = await realpath(path);
      } catch {
        return nestedStorageIn(path);
      }
      let p = scanNestedWalkPromises.get(key);
      if (!p) {
        p = nestedStorageIn(path);
        scanNestedWalkPromises.set(key, p);
      }
      return p;
    };

    const scanOwnCommitsCache = new Map<string, Promise<number | null>>();
    const scanOwnCommits = (
      env: EnvDto,
      path: string,
      ownBranch: string | undefined,
    ): Promise<number | null> => {
      let p = scanOwnCommitsCache.get(env.id);
      if (!p) {
        p = countOwnCommitsStrict(env, path, ownBranch, runCmd);
        scanOwnCommitsCache.set(env.id, p);
      }
      return p;
    };

    const scanUnfinishedCache = new Map<string, Promise<boolean | null>>();
    const scanUnfinishedOp = (
      envId: string,
      path: string,
      gitDir: string | null,
    ): Promise<boolean | null> => {
      let p = scanUnfinishedCache.get(envId);
      if (!p) {
        p = gitDir ? unfinishedOp(path, gitDir, runCmd) : Promise.resolve(null);
        scanUnfinishedCache.set(envId, p);
      }
      return p;
    };

    const scanSubmodulesCache = new Map<string, Promise<boolean | null>>();
    const scanSubmodules = (
      envId: string,
      path: string,
      gitDir: string | null,
    ): Promise<boolean | null> => {
      let p = scanSubmodulesCache.get(envId);
      if (!p) {
        p = copyHasSubmodules(path, gitDir, runCmd);
        scanSubmodulesCache.set(envId, p);
      }
      return p;
    };

    const scanHiddenCache = new Map<
      string,
      Promise<{ changed: string[]; deleted: string[] } | null>
    >();
    const scanHiddenChanged = (
      envId: string,
      path: string,
    ): Promise<{ changed: string[]; deleted: string[] } | null> => {
      let p = scanHiddenCache.get(envId);
      if (!p) {
        p = hiddenChangedFiles(path, runCmd);
        scanHiddenCache.set(envId, p);
      }
      return p;
    };

    const scanReflogProofCache = new Map<string, Promise<ReflogProof>>();
    const scanReflogProof = (
      envId: string,
      path: string,
      branch: string | undefined,
    ): Promise<ReflogProof> => {
      const key = `${envId}\0${branch ?? ""}`;
      let p = scanReflogProofCache.get(key);
      if (!p) {
        p = reflogProof(path, branch, runCmd);
        scanReflogProofCache.set(key, p);
      }
      return p;
    };

    // Scan-stage basic git facts per copy (`head`, `gitDir`, `ownBranch` came from
    // the combined `rev-parse` in discover; only `git status` is read here).
    interface ScanCopyBasics {
      head: string | null;
      statusText: string | null;
      gitDir: string | null;
      ownBranch: string | undefined;
    }
    const scanBasicsCache = new Map<string, ScanCopyBasics>();
    const copyBasicsStart = performance.now();
    await mapOrdered(envs, gitPoolLimit, async (env) => {
      const path = env.path!;
      if (!existsSync(path)) return;
      const repo = repoByEnv.get(env.id);
      if (!repo || !repo.fetched || graph.all === null) return;
      const disc = discoveredByEnv.get(env.id);
      const head = disc?.head ?? null;
      if (!head) {
        scanBasicsCache.set(env.id, {
          head: null,
          statusText: null,
          gitDir: disc?.gitDir ?? null,
          ownBranch: disc?.ownBranch,
        });
        return;
      }
      const statusText = await gitOut(runCmd, path, [
        "status",
        "--porcelain",
        "--untracked-files=all",
        "--ignore-submodules=none",
      ]);
      scanBasicsCache.set(env.id, {
        head,
        statusText,
        gitDir: disc?.gitDir ?? null,
        ownBranch: disc?.ownBranch,
      });
    });
    copiesMsAccum += performance.now() - copyBasicsStart;

    // §62.4 п.1 & §62.3: batch ancestor checks + pre-warm target top-500 maps,
    // tip commit props, and `janitor_merged_proofs` per repo.
    const preWarmRepo = async (repo: RepoInfo): Promise<void> => {
      if (!repo.fetched) return;
      const tipGroups = new Map<
        string,
        { targets: string[]; tips: Set<string> }
      >();
      const addTip = (tip: string | null | undefined, targets: string[]) => {
        if (!tip || !FULL_SHA_RE.test(tip)) return;
        const tKey = sortedTargetsKey(targets);
        let grp = tipGroups.get(tKey);
        if (!grp) {
          grp = { targets: [...new Set(targets)], tips: new Set() };
          tipGroups.set(tKey, grp);
        }
        grp.tips.add(tip);
      };

      // Copy tips for this repo.
      for (const env of envs) {
        if (repoByEnv.get(env.id) !== repo) continue;
        const b = scanBasicsCache.get(env.id);
        if (!b?.head) continue;
        const targets = await targetRefs(
          env,
          repo.root,
          repo.protectedTargets,
          runCmd,
          repo.remoteTargetShas,
        );
        addTip(b.head, targets);
        const envBranch = env.branchName?.trim();
        if (envBranch && envBranch !== b.ownBranch) {
          const sha = repo.localBranchShas.get(envBranch);
          if (sha) addTip(sha, targets);
        }
      }

      // Candidate `bb/` branch tips for this repo (if worktree list succeeded).
      if (!repo.worktreeListFailed) {
        for (const branch of repo.localBranches) {
          if (coordBranches.has(branch)) continue;
          if (!branch.startsWith(BRANCH_PREFIX)) continue;
          if (cfg.protectedBranches.includes(branch)) continue;
          if (excludedBranches.has(branch)) continue;
          if (repo.openBranches.has(branch)) continue;
          const sha = repo.localBranchShas.get(branch);
          if (sha) addTip(sha, repo.protectedTargets);
        }
      }

      if (tipGroups.size === 0) return;

      for (const { targets, tips } of tipGroups.values()) {
        await batchCheckAncestors(
          repo.root,
          repo.commonDir,
          [...tips],
          targets,
          rt,
          gitPoolLimit,
        );
      }

      // Collect all non-ancestor tips and the unique target SHAs they compare against.
      const nonAncTips = new Set<string>();
      const neededTargetShas = new Set<string>();
      for (const [tKey, { targets, tips }] of tipGroups) {
        for (const tip of tips) {
          if (
            rt.batchAncestorCache.get(`${repo.commonDir}\0${tip}\0${tKey}`) !==
            true
          ) {
            nonAncTips.add(tip);
            for (const ref of targets) {
              const tSha = repo.remoteTargetShas.get(ref);
              if (tSha) neededTargetShas.add(tSha);
            }
          }
        }
      }
      if (nonAncTips.size === 0) return;

      const tipList = [...nonAncTips];
      // Pre-load `janitor_merged_proofs` for all non-ancestor tips of this repo in 1 query.
      if (!repo.isShallow) {
        try {
          const loaded = deps.janitor.getMergedProofs(repo.commonDir, tipList);
          for (const tip of tipList) {
            rt.proofsCache.set(`${repo.commonDir}\0${tip}`, loaded.get(tip) ?? []);
          }
        } catch (e) {
          log.warn?.(
            `orchestrator janitor: merged proofs batch read failed: ${message(e)}`,
          );
        }
      }

      // §62.3 bullet 1: fetch top 500 non-merge commits once per unique (repo, targetSha).
      const targetCommitUnion = new Set<string>(tipList);
      await mapOrdered([...neededTargetShas], gitPoolLimit, async (tSha) => {
        const out = await gitOut(runCmd, repo.root, [
          "rev-list",
          "--no-merges",
          "--max-count=500",
          tSha,
        ]);
        if (!out) return;
        for (const line of out.split("\n")) {
          const s = line.trim();
          if (FULL_SHA_RE.test(s)) targetCommitUnion.add(s);
        }
      });

      // Compute missing `is_merge`/`contentless` for tips + missing patch-ids for tips & target top-500.
      await commitProps.ensureMeta(repo.root, repo.commonDir, tipList, runCmd);
      await commitProps.ensurePatchIds(
        repo.root,
        repo.commonDir,
        [...targetCommitUnion],
        runCmd,
      );
    };

    await mapOrdered(repoInfos, gitPoolLimit, preWarmRepo);

    // §62.6 п.3: deduplicate concurrent `envFacts` calls by Promise.
    const factsPromises = new Map<string, Promise<EnvFacts>>();
    const envFacts = (env: EnvDto): Promise<EnvFacts> => {
      const hit = factsPromises.get(env.id);
      if (hit) return hit;
      const p = computeFacts(env);
      factsPromises.set(env.id, p);
      return p;
    };

    const computeFacts = async (env: EnvDto): Promise<EnvFacts> => {
      const bad = (reason: string, reported = false): EnvFacts => ({
        ready: false,
        reason,
        reported,
        firstSeenAt: null,
      });
      const path = env.path!;
      if (!existsSync(path) && (!env.hostId || env.hostId === localHost)) {
        const phase = env.lifecycle?.phase;
        const destroying = phase != null && phase !== "active";
        const threadsClear =
          graph.all !== null &&
          (graph.byEnv.get(env.id) ?? [])
            .filter((t) => !t.archivedAt)
            .every(
              (t) =>
                !delegatedThreads.has(t.id) &&
                (graph.childrenOf.get(t.id) ?? []).every(
                  (c) => !!c.archivedAt,
                ),
            );
        return bad("missing-dir", !destroying && threadsClear);
      }
      const repo = repoByEnv.get(env.id);
      if (repo === null || repo === undefined) return bad("not-a-repo");
      if (!repo.fetched) return bad("fetch-failed");
      if (graph.all === null) return bad("threads-unknown");

      const cachedBasics = scanBasicsCache.get(env.id);
      const head =
        cachedBasics !== undefined
          ? cachedBasics.head
          : (await gitOut(runCmd, path, ["rev-parse", "--verify", "HEAD"]))?.trim() ||
            null;
      if (!head) return bad("no-head");

      const statusText =
        cachedBasics !== undefined
          ? cachedBasics.statusText
          : await gitOut(runCmd, path, [
              "status",
              "--porcelain",
              "--untracked-files=all",
              "--ignore-submodules=none",
            ]);
      const statusFailed = statusText === null;
      const dirty = statusText !== null && statusText.trim().length > 0;
      const gitDir =
        cachedBasics !== undefined
          ? cachedBasics.gitDir
          : await (async () => {
              const raw = await gitOut(runCmd, path, ["rev-parse", "--git-dir"]);
              return raw
                ? isAbsolute(raw.trim())
                  ? raw.trim()
                  : join(path, raw.trim())
                : null;
            })();
      const unfinished = await scanUnfinishedOp(env.id, path, gitDir);

      const ownBranch =
        cachedBasics !== undefined
          ? cachedBasics.ownBranch
          : (await gitOut(runCmd, path, ["branch", "--show-current"]))?.trim();

      const envThreadList = graph.byEnv.get(env.id) ?? [];
      const liveThreads = envThreadList.filter((t) => !t.archivedAt);
      const lastActivity = envThreadList.length
        ? Math.max(...envThreadList.map((t) => t.updatedAt ?? 0))
        : (env.updatedAt ?? 0);
      const abandoned = at - lastActivity > cfg.abandonedAfterMs;
      const allArchived = envThreadList.length > 0 && liveThreads.length === 0;

      const shas = [head];
      const envBranch = env.branchName?.trim();
      if (envBranch && envBranch !== ownBranch) {
        const sha =
          repo.localBranchShas.get(envBranch) ??
          (
            await gitOut(runCmd, repo.root, [
              "rev-parse",
              "--verify",
              "--quiet",
              `refs/heads/${envBranch}`,
            ])
          )?.trim();
        if (sha) shas.push(sha);
      }
      const targets = await targetRefs(
        env,
        repo.root,
        repo.protectedTargets,
        runCmd,
        repo.remoteTargetShas,
      );
      let merged = targets.length > 0;
      if (merged) {
        for (const sha of new Set(shas)) {
          const ok = await shaMergedIn(
            repo.root,
            sha,
            targets,
            rt,
            repo.commonDir,
            { useProofs: true },
          );
          if (!ok) {
            merged = false;
            break;
          }
        }
      }

      let taskMerged = false;
      if (!merged) {
        const taskKey = taskKeyOfEnv(env);
        if (taskKey && (await taskMergedOn(taskKey, repo.root, repo.commonDir))) {
          merged = true;
          taskMerged = true;
        }
      }

      if (!merged) {
        const reason = allArchived
          ? "abandoned-archived"
          : !abandoned
            ? "not-merged"
            : dirty || unfinished === true
              ? "abandoned-dirty"
              : "abandoned-unmerged";
        if (reason === "not-merged" || reason === "abandoned-unmerged") {
          if (
            await contentOrPatchOn(
              repo.root,
              shas,
              targets,
              runCmd,
              rt,
              repo.commonDir,
            )
          ) {
            return bad("content-on-target", true);
          }
          if (
            await contentSquashedOn(
              repo.root,
              shas,
              targets,
              runCmd,
              rt,
              repo.commonDir,
            )
          ) {
            return bad("squash-suspect", true);
          }
        }
        return bad(reason, reason.startsWith("abandoned"));
      }

      // §63.5 (PLUG-644): trust `first_seen_at` only if checked recently
      // (within max(48h, 3 * intervalMinutes)); otherwise restart the clock.
      const maxStreakGapMs = Math.max(
        MERGED_STREAK_GAP_MS,
        3 * cfg.intervalMinutes * 60_000,
      );
      const prev = ledgerCache.item(env.id);
      const mem = firstSeenMem.get(env.id);
      const prevFirstSeen =
        prev?.first_seen_at != null &&
        prev.last_checked_at != null &&
        at - prev.last_checked_at <= maxStreakGapMs
          ? prev.first_seen_at
          : null;
      const memFirstSeen =
        mem && at - mem.lastCheckedAt <= maxStreakGapMs
          ? mem.firstSeenAt
          : null;
      const firstSeenAt = prevFirstSeen ?? memFirstSeen ?? at;
      if (!persist) {
        firstSeenMem.set(env.id, { firstSeenAt, lastCheckedAt: at });
      }
      const after = (reason: string, reported = false): EnvFacts => ({
        ready: false,
        reason,
        reported,
        firstSeenAt,
      });
      if (at - firstSeenAt < cfg.afterMergeMs) return after("merged-wait");

      const ownWork = ((await scanOwnCommits(env, path, ownBranch)) ?? 0) > 0;
      if (!ownWork && !abandoned) return after("no-commits-fresh");
      if (statusFailed) return after("status-failed");
      if (dirty)
        return after(abandoned ? "abandoned-dirty" : "dirty", abandoned);
      if (unfinished === null) return after("unfinished-unknown");
      if (unfinished) return after("unfinished-op");
      if (repo.worktreeListFailed) return after("nested-unknown");
      if (await nestedInRepoWorktrees(repo, path)) {
        return after(
          abandoned ? "abandoned-nested-worktree" : "nested-worktree",
          abandoned,
        );
      }
      const submodules = await scanSubmodules(env.id, path, gitDir);
      if (submodules === null) return after("submodules-unknown");
      if (submodules) {
        return after(
          abandoned ? "abandoned-submodules" : "has-submodules",
          abandoned,
        );
      }
      const nested = await nestedStorageInRun(path, { fresh: false });
      if (nested === null) return after("nested-unknown");
      if (nested) {
        return after(
          abandoned ? "abandoned-nested-repo" : "nested-repo",
          abandoned,
        );
      }
      const hidden = await scanHiddenChanged(env.id, path);
      if (hidden === null) return after("hidden-unknown");
      if (hidden.changed.length || hidden.deleted.length) {
        return after(
          abandoned ? "abandoned-hidden-changes" : "hidden-changes",
          abandoned,
        );
      }
      const lost = await nothingLost(
        env,
        path,
        ownBranch,
        repo.root,
        targets,
        taskMerged ? [...new Set(shas)] : [],
        runCmd,
        rt,
        repo.commonDir,
      );
      if (lost === "unknown") return after("unpushed-unknown");
      if (lost === "lost") {
        if (
          await contentOrPatchOn(
            repo.root,
            shas,
            targets,
            runCmd,
            rt,
            repo.commonDir,
          )
        ) {
          return after("content-on-target", true);
        }
        if (
          await contentSquashedOn(
            repo.root,
            shas,
            targets,
            runCmd,
            rt,
            repo.commonDir,
          )
        ) {
          return after("squash-suspect", true);
        }
        return abandoned
          ? after("abandoned-unpushed", true)
          : after("unpushed-commits");
      }
      const proc = await hasProcessIn(path);
      if (proc === null) return after("process-unknown");
      if (proc) return after("process-inside");
      return {
        ready: true,
        reason: "ready",
        reported: false,
        firstSeenAt,
        headSha: head,
        coveredTips: taskMerged ? [...new Set(shas)] : undefined,
      };
    };

    // §62.6 п.3: compute scan-stage copy facts in parallel (order-independent).
    const factsStart = performance.now();
    await mapOrdered(envs, gitPoolLimit, (env) => envFacts(env));
    copiesMsAccum += performance.now() - factsStart;
    timings.copies = envs.length;

    // §16.3: candidates are dispatch threads (`originPluginId=tasks`) and
    // threads with a parent — or, under `scope: "all"`, every unarchived
    // thread of a managed env. A candidate is a cascade root unless an
    // unarchived candidate ancestor already covers it.
    const isCandidate = (t: ThreadDto): boolean =>
      !t.archivedAt &&
      !processedThreads.has(t.id) &&
      !!t.environmentId &&
      envById.has(t.environmentId) &&
      (cfg.scope === "all" ||
        // §4 r30 д: own-spawn executors carry `orchestrator`.
        t.originPluginId === "tasks" ||
        t.originPluginId === "orchestrator" ||
        !!t.parentThreadId);

    const hasCandidateAncestor = (t: ThreadDto): boolean => {
      const seen = new Set<string>();
      let cur: ThreadDto | undefined = t;
      while (cur) {
        const pid = cur.parentThreadId ?? cur.sourceThreadId;
        if (!pid || seen.has(pid)) return false;
        seen.add(pid);
        const p = graph.byId.get(pid);
        if (!p) return false;
        if (!p.archivedAt && isCandidate(p)) return true;
        cur = p;
      }
      return false;
    };
    const isCascadeRoot = (t: ThreadDto): boolean =>
      isCandidate(t) && !hasCandidateAncestor(t);

    const cascadeOf = (
      g: ThreadGraph,
      root: ThreadDto,
    ): ThreadDto[] => {
      const out: ThreadDto[] = [];
      const seen = new Set<string>([root.id]);
      const queue = [root];
      while (queue.length) {
        const t = queue.shift()!;
        out.push(t);
        for (const c of g.childrenOf.get(t.id) ?? []) {
          if (!seen.has(c.id)) {
            seen.add(c.id);
            queue.push(c);
          }
        }
      }
      return out;
    };

    const blame = (env: EnvDto, reason: string, blameEnvId: string | null) =>
      envBlocked.set(
        env.id,
        !blameEnvId || blameEnvId === env.id ? reason : `cascade:${reason}`,
      );

    /**
     * §15 cond 4 (ревизия 25): the quiescence set is every non-archived
     * cascade member — *including members with no env of their own* — and
     * every live thread of each member env (they share the copy; a
     * blocking thread outside the cascade still blocks the archive).
     */
    const cond4Threads = (
      members: ThreadDto[],
      memberEnvs: Map<string, EnvDto>,
      g: ThreadGraph,
    ): { thread: ThreadDto; env: string | null }[] => {
      const out: { thread: ThreadDto; env: string | null }[] = [];
      const seen = new Set<string>();
      for (const t of members) {
        seen.add(t.id);
        out.push({ thread: t, env: t.environmentId ?? null });
      }
      for (const e of memberEnvs.values()) {
        for (const t of liveThreadsOf(e.id, g)) {
          if (seen.has(t.id)) continue;
          seen.add(t.id);
          out.push({ thread: t, env: e.id });
        }
      }
      return out;
    };
    const checkCond4 = async (
      list: { thread: ThreadDto; env: string | null }[],
      delegated: Set<string>,
    ): Promise<{ reason: string; env: string | null } | null> => {
      for (const { thread: t, env } of list) {
        if (!QUIESCENT_THREAD_STATUSES.has(t.status ?? "")) {
          return { reason: "threads-active", env };
        }
        if (t.queuedWork !== "none") {
          return { reason: "queued-work", env };
        }
        if (delegated.has(t.id)) {
          return { reason: "delegation-active", env };
        }
      }
      for (const { thread: t, env } of list) {
        const pending =
          typeof t.hasPendingInteraction === "boolean"
            ? t.hasPendingInteraction
            : await hasPendingInteraction(t.id);
        if (pending) return { reason: "interactions-pending", env };
      }
      return null;
    };

    /** §15.2 п.1: the single visibility gate of every automatic archive.
     * Only owner-archived/deleted threads or strictly hidden live threads
     * pass; every unknown shape is fail-closed retention. */
    const checkVisibilityGate = (
      list: { thread: ThreadDto; env: string | null }[],
    ): { reason: string; env: string | null } | null => {
      for (const { thread: t, env } of list) {
        if (t.archivedAt != null || t.deletedAt != null) continue;
        if (t.visibility === "hidden") continue;
        if (t.visibility === "visible") return { reason: "visible-thread", env };
        return { reason: "visibility-unknown", env };
      }
      return null;
    };

    /**
     * §15 «Действие» / §15.2 п.1: archive a verified cascade only through
     * a fresh gate immediately before every `bb thread archive` call.
     * Visibility, quiescence, cascade membership and the delegation state
     * are proven again against a freshly rebuilt graph. A newly appeared
     * member was never copy-checked, so it cancels the whole series;
     * already archived members roll back exactly like an archive failure.
     * The optional copy proof runs inside that sequence; because the proof
     * itself may take minutes, the cheap thread-state gate is repeated
     * after it, with no git work in between, immediately before archive.
     */
    const archiveCascadeGuarded = async (
      root: ThreadDto,
      verifiedMembers: ThreadDto[],
      verifiedEnvs: Map<string, EnvDto>,
      preReleaseCheck?: (
        envId: string,
        g: ThreadGraph,
      ) => Promise<{ ok: true } | { ok: false; reason: string }>,
    ): Promise<
      | { ok: true }
      | { ok: false; reason: string; env: string | null }
    > => {
      const verifiedIds = new Set(verifiedMembers.map((t) => t.id));
      const done: string[] = [];
      const doneSet = new Set<string>();
      let rollbackGraph: ThreadGraph | null = null;
      const rollback = async () => {
        const rolledBack = (u: string) => {
          doneSet.delete(u);
          // The refresh below proves the rollback before the settle pass;
          // keep the run-local archive bookkeeping in step (PLUG-204).
          archivedNow.delete(u);
          summary.archivedThreads -= 1;
        };
        for (const u of [...done].reverse()) {
          const seen = rollbackGraph?.byId.get(u);
          if (seen && seen.archivedAt == null) {
            rolledBack(u);
            continue;
          }
          reusableClosingGraph = null;
          const back = await deps.bbCli.run(["thread", "unarchive", u]);
          if (back.exitCode !== 0) {
            log.warn?.(
              `orchestrator janitor: unarchive ${u} failed: ` +
                (back.stderr.trim() || `exit ${back.exitCode}`),
            );
          } else {
            rolledBack(u);
          }
        }
        if (done.length > 0) {
          const refreshed = await fetchGraph();
          latestGraph = refreshed;
          rollbackGraph = refreshed;
        }
      };
      const fail = async (
        reason: string,
        env: string | null,
      ): Promise<{ ok: false; reason: string; env: string | null }> => {
        reusableClosingGraph = null;
        await rollback();
        return { ok: false, reason, env };
      };

      type ArchiveGate =
        | { ok: false; reason: string; env: string | null }
        | {
            ok: true;
            cascade: ThreadDto[];
            liveCascade: ThreadDto[];
            next: ThreadDto | null;
          };
      const readArchiveGate = async (g: ThreadGraph): Promise<ArchiveGate> => {
        if (g.all === null) return { ok: false, reason: "threads-unknown", env: null };
        const freshRoot = g.byId.get(root.id);
        if (!freshRoot) return { ok: false, reason: "threads-unknown", env: null };
        const cascade = cascadeOf(g, freshRoot);
        const liveCascade = cascade.filter(
          (t) => !t.archivedAt,
        );
        if (liveCascade.some((t) => !verifiedIds.has(t.id))) {
          return { ok: false, reason: "cascade-changed", env: null };
        }
        for (const t of liveCascade) {
          const eid = t.environmentId;
          if (!eid) continue;
          if (!envById.has(eid)) {
            return { ok: false, reason: "cascade-env-external", env: null };
          }
          if (!verifiedEnvs.has(eid)) {
            return { ok: false, reason: "cascade-changed", env: eid };
          }
        }
        const coordBlock = coordCascadeBlock(liveCascade, verifiedEnvs);
        if (coordBlock) {
          return { ok: false, reason: coordBlock.reason, env: coordBlock.env };
        }
        const cond = cond4Threads(liveCascade, verifiedEnvs, g);
        const blocked = await checkCond4(cond, activeDelegations());
        if (blocked) return { ok: false, reason: blocked.reason, env: blocked.env };
        const visibility = checkVisibilityGate(cond);
        if (visibility) {
          return { ok: false, reason: visibility.reason, env: visibility.env };
        }
        if (liveCascade.some((t) => doneSet.has(t.id))) {
          return { ok: false, reason: "cascade-changed", env: null };
        }
        const liveIds = new Set(liveCascade.map((t) => t.id));
        const next = [...cascade].reverse().find((t) => liveIds.has(t.id)) ?? null;
        return { ok: true, cascade, liveCascade, next };
      };

      for (;;) {
        const fresh = await fetchGraph();
        const closingStartedAt = lastFetchStartedAt;
        latestGraph = fresh;
        rollbackGraph = fresh;
        const gate = await readArchiveGate(fresh);
        if (!gate.ok) return fail(gate.reason, gate.env);
        let next = gate.next;
        if (!next) {
          // §62.8 п.1: closing read of a successful cascade is eligible as the
          // entry read of the next cascade within 10 s (until next archive/unarchive).
          if (fresh.all !== null) {
            reusableClosingGraph = { graph: fresh, startedAt: closingStartedAt };
          }
          return { ok: true };
        }
        // The fast-path git proof belongs to the archive call that can
        // release this copy: the last live, non-deleted thread of its env.
        const nextEnvId = next.environmentId ?? null;
        let proofRan = false;
        if (nextEnvId && preReleaseCheck && verifiedEnvs.has(nextEnvId)) {
          const envLive = (fresh.byEnv.get(nextEnvId) ?? []).filter(
            (t) => !t.archivedAt && !t.deletedAt,
          );
          if (envLive.length === 1 && envLive[0]?.id === next.id) {
            const proven = await preReleaseCheck(nextEnvId, fresh);
            if (!proven.ok) return fail(proven.reason, nextEnvId);
            proofRan = true;
          }
        }
        if (proofRan) {
          const postProof = await fetchGraph();
          latestGraph = postProof;
          rollbackGraph = postProof;
          const postGate = await readArchiveGate(postProof);
          if (!postGate.ok) return fail(postGate.reason, postGate.env);
          if (
            !postGate.next ||
            postGate.next.id !== next.id ||
            (postGate.next.environmentId ?? null) !== nextEnvId
          ) {
            return fail("cascade-changed", nextEnvId);
          }
          next = postGate.next;
        }
        reusableClosingGraph = null;
        const res = await deps.bbCli.run(["thread", "archive", next.id]);
        if (res.exitCode !== 0) {
          return fail("archive-failed", root.environmentId ?? null);
        }
        done.push(next.id);
        doneSet.add(next.id);
        archivedNow.add(next.id);
        summary.archivedThreads += 1;
      }
    };

    /**
     * §16.3: evaluate one cascade — every unarchived member's env must
     * pass conditions 1–5 and no member may have a blocking status, an
     * active delegation or a pending request. A pass archives all
     * members (children first, the root last); a failed archive rolls
     * the already-archived members back. `bb environment cleanup` is
     * never called — BB frees the copy once every env thread is archived.
     */
    /** §62.4 п.5: pre-archive rechecks resolve protectedTargets and mergeBaseBranch fresh. */
    const freshTargetRefs = async (
      env: EnvDto,
      repoRoot: string,
    ): Promise<string[]> => {
      const freshProtected: string[] = [];
      for (const b of cfg.protectedBranches) {
        const ref = `refs/remotes/origin/${b}`;
        if (
          await gitOk(runCmd, repoRoot, [
            "rev-parse",
            "--verify",
            "--quiet",
            ref,
          ])
        ) {
          freshProtected.push(ref);
        }
      }
      return targetRefs(env, repoRoot, freshProtected, runCmd);
    };

    const evalCascade = async (root: ThreadDto): Promise<void> => {
      timings.cascades += 1;
      const members = cascadeOf(graph, root).filter(
        (t) => !t.archivedAt,
      );
      for (const t of members) processedThreads.add(t.id);
      const memberEnvs = new Map<string, EnvDto>();
      const note = (reason: string, blameEnvId: string | null) => {
        for (const e of memberEnvs.values()) blame(e, reason, blameEnvId);
      };
      let external = false;
      for (const t of members) {
        const eid = t.environmentId;
        if (!eid) continue;
        const e = envById.get(eid);
        if (!e) {
          external = true;
          break;
        }
        memberEnvs.set(eid, e);
      }
      if (external) {
        // A cascade member lives in an env outside the managed set — its
        // copy cannot be verified, so the whole cascade stays.
        note("cascade-env-external", null);
        return;
      }
      const coordBlock = coordCascadeBlock(members, memberEnvs);
      if (coordBlock) {
        note(coordBlock.reason, coordBlock.env);
        return;
      }
      const blocked = await checkCond4(
        cond4Threads(members, memberEnvs, graph),
        delegatedThreads,
      );
      if (blocked) {
        note(blocked.reason, blocked.env);
        return;
      }
      const initialCond4 = cond4Threads(members, memberEnvs, graph);
      const visibilityBlocked = checkVisibilityGate(initialCond4);
      if (visibilityBlocked) {
        note(visibilityBlocked.reason, visibilityBlocked.env);
        return;
      }
      for (const e of memberEnvs.values()) {
        const f = await envFacts(e);
        if (!f.ready) {
          note(f.reason, e.id);
          return;
        }
      }
      if (!apply) return; // report mode: counted via «ready» below

      // §15 «Действие» / §62.8: re-read cascade threads (or reuse the closing
      // read of the previous successful cascade within 10 s), then repeat all
      // fresh pre-archive git & process checks before archiving.
      const fresh = await takeCascadeEntryGraph();
      latestGraph = fresh;
      const freshRoot = fresh.all === null ? undefined : fresh.byId.get(root.id);
      if (!freshRoot || freshRoot.archivedAt) {
        note("threads-unknown", null);
        return;
      }
      const freshMembers = cascadeOf(fresh, freshRoot).filter(
        (t) => !t.archivedAt,
      );
      for (const t of freshMembers) processedThreads.add(t.id);
      const freshEnvs = new Map<string, EnvDto>();
      let externalFresh = false;
      for (const t of freshMembers) {
        const eid = t.environmentId;
        if (!eid) continue;
        const e = envById.get(eid);
        if (!e) {
          externalFresh = true;
          break;
        }
        freshEnvs.set(eid, e);
      }
      if (externalFresh) {
        note("cascade-env-external", null);
        return;
      }
      const coordBlockFresh = coordCascadeBlock(freshMembers, freshEnvs);
      if (coordBlockFresh) {
        note(coordBlockFresh.reason, coordBlockFresh.env);
        return;
      }
      const blockedFresh = await checkCond4(
        cond4Threads(freshMembers, freshEnvs, fresh),
        activeDelegations(),
      );
      if (blockedFresh) {
        note(blockedFresh.reason, blockedFresh.env);
        return;
      }
      const visibilityBlockedFresh = checkVisibilityGate(
        cond4Threads(freshMembers, freshEnvs, fresh),
      );
      if (visibilityBlockedFresh) {
        note(visibilityBlockedFresh.reason, visibilityBlockedFresh.env);
        return;
      }
      for (const e of freshEnvs.values()) {
        const f = await envFacts(e);
        if (!f.ready) {
          note(f.reason, e.id);
          return;
        }
      }
      for (const e of freshEnvs.values()) {
        const st = await gitOut(runCmd, e.path!, [
          "status",
          "--porcelain",
          "--untracked-files=all",
          "--ignore-submodules=none",
        ]);
        if (st === null) {
          note("status-failed", e.id);
          return;
        }
        if (st.trim()) {
          note("dirty", e.id);
          return;
        }
        const unfin = await unfinishedOp(e.path!, undefined, runCmd);
        if (unfin !== false) {
          note(unfin === null ? "unfinished-unknown" : "unfinished-op", e.id);
          return;
        }
        const f = await envFacts(e);
        const head = (
          await gitOut(runCmd, e.path!, ["rev-parse", "--verify", "HEAD"])
        )?.trim();
        if (!head || head !== f.headSha) {
          note("head-changed", e.id);
          return;
        }
        const repo = repoByEnv.get(e.id);
        if (!repo || !repo.fetched) {
          note("fetch-failed", e.id);
          return;
        }
        const ownBranch = (
          await gitOut(runCmd, e.path!, ["branch", "--show-current"])
        )?.trim();
        const targets = await freshTargetRefs(e, repo.root);
        const lost = await nothingLost(
          e,
          e.path!,
          ownBranch,
          repo.root,
          targets,
          f.coveredTips ?? [],
          runCmd,
          rt,
          repo.commonDir,
        );
        if (lost !== "ok") {
          note(lost === "lost" ? "unpushed-commits" : "unpushed-unknown", e.id);
          return;
        }
        const sub = await copyHasSubmodules(e.path!, undefined, runCmd);
        if (sub !== false) {
          note(sub === null ? "submodules-unknown" : "has-submodules", e.id);
          return;
        }
        // §15 п.3 / §62.9: prune any copy dirs that vanished lazily since scan,
        // then always read a fresh `git worktree list` before archiving.
        if (await nestedInRepoWorktrees(repo, e.path!)) {
          note("nested-worktree", e.id);
          return;
        }
        const freshWtl = await gitOut(runCmd, repo.root, [
          "worktree",
          "list",
          "--porcelain",
        ]);
        if (freshWtl === null) {
          note("nested-unknown", e.id);
          return;
        }
        const freshWtPaths = parseWorktreeList(freshWtl)
          .worktrees.filter((w) => !w.prunable && existsSync(w.path))
          .map((w) => w.path);
        const nestedChecker = freshPathChecker();
        if (await nestedChecker.anyInside(e.path!, freshWtPaths)) {
          note("nested-worktree", e.id);
          return;
        }
        const nRepo = await nestedStorageInRun(e.path!, { fresh: true });
        if (nRepo !== false) {
          note(nRepo === null ? "nested-unknown" : "nested-repo", e.id);
          return;
        }
        const hid = await hiddenChangedFiles(e.path!, runCmd);
        if (hid === null || hid.changed.length || hid.deleted.length) {
          note(hid === null ? "hidden-unknown" : "hidden-changes", e.id);
          return;
        }
        const proc = await hasProcessIn(e.path!, { fresh: true });
        if (proc === null) {
          note("process-unknown", e.id);
          return;
        }
        if (proc) {
          note("process-inside", e.id);
          return;
        }
      }

      // §62.7 пп.3–4: flush pending normal rows and write `removing` immediately BEFORE archive.
      ledgerCache.flush();
      for (const e of freshEnvs.values()) {
        const f = await envFacts(e);
        const eRepo = repoByEnv.get(e.id);
        const eBranch = e.branchName?.trim();
        const eTip = eBranch
          ? (
              await gitOut(runCmd, eRepo?.root ?? e.path!, [
                "rev-parse",
                "--verify",
                "--quiet",
                `refs/heads/${eBranch}`,
              ])
            )?.trim() || null
          : null;
        const copyTip = eTip ?? f.headSha ?? null;
        log.info?.(
          `orchestrator janitor: removing copy ` +
            `${eRepo?.commonDir ?? e.path}:${eBranch ?? "-"} ` +
            `at ${copyTip ?? "-"} head ${f.headSha ?? "-"}`,
        );
        preArchiveShas.set(e.id, {
          tipSha: copyTip,
          headSha: f.headSha ?? null,
        });
        if (ledger) {
          ledgerCache.upsertImmediate(
            e.id,
            {
              projectId: e.projectId ?? null,
              path: e.path ?? null,
              branch: e.branchName ?? null,
              threadId: pickThreadId(e),
              state: "kept",
              reason: "removing",
              tipSha: copyTip,
            },
            at,
          );
        }
      }

      const archived = await archiveCascadeGuarded(
        root,
        freshMembers,
        freshEnvs,
      );
      if (!archived.ok) {
        note(archived.reason, archived.env);
        return;
      }
      await pruneArchivedMemberEnvs(freshEnvs);
    };

    // ── §15.2 fast paths: zero-commit finish and superseded rounds ─────

    const allDelegationRows = deps.store.list();
    const setupErrorsOf = (
      row: (typeof allDelegationRows)[number],
    ): { step?: string; message?: string }[] | null => {
      try {
        const parsed = JSON.parse(row.setup_errors) as unknown;
        return Array.isArray(parsed)
          ? (parsed as { step?: string; message?: string }[])
          : null;
      } catch {
        return null;
      }
    };
    const hasSetupStep = (
      row: (typeof allDelegationRows)[number],
      step: string,
    ): boolean | null => {
      const errors = setupErrorsOf(row);
      if (errors === null) return null;
      return errors.some((e) => e?.step === step);
    };
    const activeStatus = (status: string) =>
      status === "dispatching" || status === "running";

    type DelegationFinality =
      | {
          ok: true;
          row: (typeof allDelegationRows)[number];
          t0: number;
          decidedAt: number | null;
        }
      | { ok: false; reason: string; row?: (typeof allDelegationRows)[number] };

    /** §5.4/§15.2 condition 2: terminal AND final by positive durable
     * evidence. Rows from before r34.38 deliberately fail closed. */
    const delegationFinality = (
      row: (typeof allDelegationRows)[number] | undefined,
      rows: typeof allDelegationRows = allDelegationRows,
    ): DelegationFinality => {
      if (!row) return { ok: false, reason: "delegation-unknown" };
      if (activeStatus(row.status)) {
        return { ok: false, reason: "delegation-active", row };
      }
      const errors = setupErrorsOf(row);
      if (errors === null) return { ok: false, reason: "delegation-unknown", row };
      if (
        errors.some((e) => e?.step === "reissue-pending") ||
        errors.some((e) => e?.step === "coordinator-cancel-pending")
      ) {
        return { ok: false, reason: "reissue-undecided", row };
      }
      if (
        rows.some(
          (r) => r.reissue_of === row.id && activeStatus(r.status),
        )
      ) {
        return { ok: false, reason: "reissue-undecided", row };
      }
      if (
        row.status === "done" ||
        row.status === "reissued" ||
        row.status === "cancelled"
      ) {
        return {
          ok: true,
          row,
          t0: row.finished_at ?? row.updated_at,
          decidedAt: null,
        };
      }
      if (
        row.status !== "stalled" &&
        row.status !== "quota" &&
        row.status !== "failed"
      ) {
        return { ok: false, reason: "delegation-active", row };
      }
      if (row.finished_at == null) {
        return { ok: false, reason: "reissue-undecided", row };
      }
      const mark = errors.filter((e) => e?.step === "chain-exhausted").at(-1);
      const m = /^(.+)@(\d+)$/.exec(mark?.message ?? "");
      if (!m) return { ok: false, reason: "reissue-undecided", row };
      const decidedAt = Number(m[2]);
      if (!Number.isFinite(decidedAt) || decidedAt < row.finished_at) {
        return { ok: false, reason: "reissue-undecided", row };
      }
      return {
        ok: true,
        row,
        t0: Math.max(row.finished_at, decidedAt),
        decidedAt,
      };
    };

    const delegationForEnv = (
      env: EnvDto,
      g: ThreadGraph,
      rows: typeof allDelegationRows = allDelegationRows,
    ): ((typeof allDelegationRows)[number] | undefined) => {
      const threadIds = new Set((g.byEnv.get(env.id) ?? []).map((t) => t.id));
      return rows.find(
        (r) =>
          r.result_env_id === env.id ||
          (r.thread_id !== null && threadIds.has(r.thread_id)),
      );
    };
    const activeDelegationForEnv = (
      env: EnvDto,
      g: ThreadGraph,
      rows: typeof allDelegationRows = allDelegationRows,
    ): boolean => {
      const threadIds = new Set((g.byEnv.get(env.id) ?? []).map((t) => t.id));
      return rows.some(
        (r) =>
          activeStatus(r.status) &&
          (r.result_env_id === env.id ||
            (r.thread_id !== null && threadIds.has(r.thread_id))),
      );
    };

    interface FastEval {
      ready: boolean;
      kind: "zero" | "superseded" | null;
      reason: string;
      headSha?: string;
      envBranchSha?: string | null;
      coveredTips?: string[];
      fingerprint?: SnapshotFingerprint | null;
      delegation?: (typeof allDelegationRows)[number];
      release?: ReturnType<typeof deps.store.completedReleases>[number];
      coverRefs?: { ref: string; sha: string; target: string }[];
      dirty?: boolean;
    }
    const fastNo = (reason: string): FastEval => ({
      ready: false,
      kind: null,
      reason,
    });

    const gitBasicsForFast = async (
      env: EnvDto,
      repo: RepoInfo,
      checker: PathInsideChecker = primaryPathChecker,
      stage: CheckStage = "pre-archive",
    ): Promise<
      | {
          ok: true;
          head: string;
          ownBranch: string | undefined;
          envBranchSha: string | null;
          dirty: boolean;
          hidden: { changed: string[]; deleted: string[] };
        }
      | { ok: false; reason: string }
    > => {
      const path = env.path!;
      const cached = stage === "scan" ? scanBasicsCache.get(env.id) : undefined;
      const head =
        cached !== undefined
          ? cached.head
          : (await gitOut(runCmd, path, ["rev-parse", "--verify", "HEAD"]))?.trim() ||
            null;
      if (!head) return { ok: false, reason: "no-head" };
      const statusText =
        cached !== undefined
          ? cached.statusText
          : await gitOut(runCmd, path, [
              "status",
              "--porcelain",
              "--untracked-files=all",
              "--ignore-submodules=none",
            ]);
      if (statusText === null) return { ok: false, reason: "status-failed" };
      const gitDir =
        cached !== undefined
          ? cached.gitDir
          : await (async () => {
              const raw = await gitOut(runCmd, path, ["rev-parse", "--git-dir"]);
              return raw
                ? isAbsolute(raw.trim())
                  ? raw.trim()
                  : join(path, raw.trim())
                : null;
            })();
      const unfinished =
        stage === "scan"
          ? await scanUnfinishedOp(env.id, path, gitDir)
          : gitDir
            ? await unfinishedOp(path, gitDir, runCmd)
            : null;
      if (unfinished !== false) {
        return {
          ok: false,
          reason: unfinished === null ? "unfinished-unknown" : "unfinished-op",
        };
      }
      // §62.9 (T30): scan uses the shared repo worktree snapshot; pre-archive
      // prunes any copy dirs that vanished lazily since scan, then ALWAYS reads
      // a fresh `git worktree list --porcelain`.
      if (stage === "scan") {
        if (repo.worktreeListFailed) return { ok: false, reason: "nested-unknown" };
        if (await nestedInRepoWorktrees(repo, path, checker)) {
          return { ok: false, reason: "nested-worktree" };
        }
      } else {
        if (await nestedInRepoWorktrees(repo, path)) {
          return { ok: false, reason: "nested-worktree" };
        }
        const freshWtl = await gitOut(runCmd, repo.root, [
          "worktree",
          "list",
          "--porcelain",
        ]);
        if (freshWtl === null) return { ok: false, reason: "nested-unknown" };
        const freshWtPaths = parseWorktreeList(freshWtl)
          .worktrees.filter((w) => !w.prunable && existsSync(w.path))
          .map((w) => w.path);
        if (await checker.anyInside(path, freshWtPaths)) {
          return { ok: false, reason: "nested-worktree" };
        }
      }
      const submodules =
        stage === "scan"
          ? await scanSubmodules(env.id, path, gitDir)
          : await copyHasSubmodules(path, gitDir, runCmd);
      if (submodules !== false) {
        return {
          ok: false,
          reason: submodules === null ? "submodules-unknown" : "has-submodules",
        };
      }
      const nested = await nestedStorageInRun(path, {
        fresh: stage !== "scan",
      });
      if (nested !== false) {
        return { ok: false, reason: nested === null ? "nested-unknown" : "nested-repo" };
      }
      const hidden =
        stage === "scan"
          ? await scanHiddenChanged(env.id, path)
          : await hiddenChangedFiles(path, runCmd);
      if (hidden === null) return { ok: false, reason: "hidden-unknown" };
      const ownBranch =
        cached !== undefined
          ? cached.ownBranch
          : (await gitOut(runCmd, path, ["branch", "--show-current"]))?.trim();
      const envBranch = env.branchName?.trim();
      const envBranchSha = envBranch
        ? stage === "scan" && repo.localBranchShas.has(envBranch)
          ? repo.localBranchShas.get(envBranch)!
          : (
              await gitOut(runCmd, repo.root, [
                "rev-parse",
                "--verify",
                "--quiet",
                `refs/heads/${envBranch}`,
              ])
            )?.trim() || null
        : null;
      return {
        ok: true,
        head,
        ownBranch,
        envBranchSha,
        dirty: statusText.trim().length > 0,
        hidden,
      };
    };

    /** §15.2 п.3: archive-only fast path for terminal zero-commit rounds. */
    const evaluateZeroFast = async (
      env: EnvDto,
      g: ThreadGraph,
      rows: typeof allDelegationRows = allDelegationRows,
      checker: PathInsideChecker = primaryPathChecker,
      stage: CheckStage = "pre-archive",
    ): Promise<FastEval> => {
      const repo = repoByEnv.get(env.id);
      if (!env.path || !existsSync(env.path) || !repo || !repo.fetched) {
        return fastNo("fetch-failed");
      }
      const del = delegationForEnv(env, g, rows);
      if (!del) return fastNo("not-fast-path");
      const cachedBasics = stage === "scan" ? scanBasicsCache.get(env.id) : undefined;
      const curBranch =
        cachedBasics !== undefined
          ? cachedBasics.ownBranch
          : (await gitOut(runCmd, env.path!, ["branch", "--show-current"]))?.trim();
      const own =
        stage === "scan"
          ? await scanOwnCommits(env, env.path!, curBranch)
          : await countOwnCommitsStrict(env, env.path!, curBranch, runCmd);
      if (own === null) return fastNo("reflog-unknown");
      if (own > 0) return fastNo("not-fast-path");
      const basics = await gitBasicsForFast(env, repo, checker, stage);
      if (!basics.ok) return fastNo(basics.reason);
      if (
        basics.dirty ||
        basics.hidden.changed.length ||
        basics.hidden.deleted.length
      ) {
        return fastNo("not-fast-path");
      }
      const fin = delegationFinality(del, rows);
      if (!fin.ok) return fastNo(fin.reason);
      if (activeDelegationForEnv(env, g, rows)) return fastNo("delegation-active");
      const branch = env.branchName?.trim() || basics.ownBranch?.trim();
      const proof =
        stage === "scan"
          ? await scanReflogProof(env.id, env.path!, branch)
          : await reflogProof(env.path!, branch, runCmd);
      if (proof !== "ok") return fastNo(proof);
      const targets =
        stage === "scan"
          ? await targetRefs(
              env,
              repo.root,
              repo.protectedTargets,
              runCmd,
              repo.remoteTargetShas,
            )
          : await freshTargetRefs(env, repo.root);
      const lost = await nothingLost(
        env,
        env.path!,
        basics.ownBranch,
        repo.root,
        targets,
        [],
        runCmd,
        rt,
        repo.commonDir,
      );
      if (lost !== "ok") {
        return fastNo(lost === "lost" ? "unpushed-commits" : "unpushed-unknown");
      }
      const proc =
        stage === "scan"
          ? await hasProcessIn(env.path!)
          : await hasProcessIn(env.path!, { fresh: true });
      if (proc !== false) {
        return fastNo(proc === null ? "process-unknown" : "process-inside");
      }
      if (at - fin.t0 < cfg.afterZeroCommitFinishMs) {
        return { ...fastNo("zero-commit-wait"), delegation: fin.row };
      }
      // §63.6 Б п.4: skip `snapshotFingerprint` on scan (cleanliness is already
      // proven by `git status` + `hiddenChangedFiles`); pre-archive still takes
      // and compares two fresh fingerprints before archiving.
      let fingerprint: SnapshotFingerprint | null = null;
      if (stage !== "scan") {
        fingerprint = await snapshotFingerprint(env.path!);
        const headTree = fingerprint
          ? await revParse(env.path!, `${fingerprint.head}^{tree}`)
          : null;
        if (
          !fingerprint ||
          fingerprint.head !== basics.head ||
          !headTree ||
          fingerprint.workTree !== headTree ||
          fingerprint.indexTree !== headTree ||
          fingerprint.untrackedTree !== null
        ) {
          return fastNo("hidden-unknown");
        }
      }
      return {
        ready: true,
        kind: "zero",
        reason: "zero-commit-ready",
        headSha: basics.head,
        envBranchSha: basics.envBranchSha,
        coveredTips: [...new Set([basics.head, basics.envBranchSha].filter((x): x is string => !!x))],
        fingerprint,
        delegation: fin.row,
        coverRefs: [],
      };
    };

    /** §15.2 п.4: intermediate rounds of an already published task. */
    const evaluateSupersededFast = async (
      env: EnvDto,
      g: ThreadGraph,
      readOnly = false,
      rows: typeof allDelegationRows = allDelegationRows,
      checker: PathInsideChecker = primaryPathChecker,
      stage: CheckStage = "pre-archive",
    ): Promise<FastEval> => {
      const repo = repoByEnv.get(env.id);
      if (!env.path || !existsSync(env.path) || !repo || !repo.fetched) {
        return fastNo("fetch-failed");
      }
      const del = delegationForEnv(env, g, rows);
      if (!del) return fastNo("not-fast-path");
      const taskKey = del.task_key;
      const rel = supersededByTask.get(taskKey);
      if (!rel) return fastNo("not-fast-path");
      const target = `origin/${rel.targetBranch}`;
      const confirmed =
        stage === "scan"
          ? await isReleasePublishedOn(
              repo.root,
              repo.commonDir,
              rel.publishedSha,
              rel.targetBranch,
            )
          : await gitOk(runCmd, repo.root, [
              "merge-base",
              "--is-ancestor",
              rel.publishedSha,
              target,
            ]);
      if (!confirmed) return fastNo("not-fast-path");
      let completedAt = rel.completedAt;
      if (completedAt == null) {
        if (!readOnly && rel.targetAction === "pr" && apply && !dry) {
          if (deps.store.backfillPrClosedAt(rel.id, at)) completedAt = at;
        }
        if (completedAt == null) return fastNo("superseded-time-unknown");
      }
      if (
        del.created_at >= completedAt ||
        (del.turn_started_at != null && del.turn_started_at > completedAt) ||
        env.createdAt == null ||
        env.createdAt >= completedAt ||
        rows.some(
          (r) => r.task_key === taskKey && r.created_at >= completedAt,
        )
      ) {
        return fastNo("not-fast-path");
      }
      if (activeDelegationForEnv(env, g, rows)) return fastNo("delegation-active");
      const basics = await gitBasicsForFast(env, repo, checker, stage);
      if (!basics.ok) return fastNo(basics.reason);
      const branchName = env.branchName?.trim();
      if (
        (branchName && branchName === rel.branch) ||
        basics.head === rel.publishedSha ||
        (rel.headSha && basics.head === rel.headSha)
      ) {
        return fastNo("not-fast-path");
      }
      const fin = delegationFinality(del, rows);
      if (!fin.ok) return fastNo(fin.reason);
      if (fin.row.finished_at == null || fin.row.finished_at > completedAt) {
        return fastNo("not-fast-path");
      }
      if (at - completedAt < cfg.supersededAfterTaskDoneMs) {
        return {
          ...fastNo("superseded-wait"),
          dirty:
            basics.dirty ||
            basics.hidden.changed.length > 0 ||
            basics.hidden.deleted.length > 0,
          delegation: fin.row,
          release: rel,
        };
      }
      const proc =
        stage === "scan"
          ? await hasProcessIn(env.path!)
          : await hasProcessIn(env.path!, { fresh: true });
      if (proc !== false) {
        return fastNo(proc === null ? "process-unknown" : "process-inside");
      }
      const branch = branchName || basics.ownBranch?.trim();
      const proof =
        stage === "scan"
          ? await scanReflogProof(env.id, env.path!, branch)
          : await reflogProof(env.path!, branch, runCmd);
      if (proof !== "ok") return fastNo(proof);
      const coveredTips = [
        ...new Set([basics.head, basics.envBranchSha].filter((x): x is string => !!x)),
      ];
      const baseTargets =
        stage === "scan"
          ? await targetRefs(
              env,
              repo.root,
              repo.protectedTargets,
              runCmd,
              repo.remoteTargetShas,
            )
          : await freshTargetRefs(env, repo.root);
      const targets = [...new Set([...baseTargets, target])];
      const lost = await nothingLost(
        env,
        env.path!,
        basics.ownBranch,
        repo.root,
        targets,
        coveredTips,
        runCmd,
        rt,
        repo.commonDir,
      );
      if (lost !== "ok") {
        return fastNo(lost === "lost" ? "unpushed-commits" : "unpushed-unknown");
      }
      return {
        ready: true,
        kind: "superseded",
        reason: "superseded-ready",
        headSha: basics.head,
        envBranchSha: basics.envBranchSha,
        coveredTips,
        delegation: fin.row,
        release: rel,
      };
    };

    const evaluateFast = async (
      env: EnvDto,
      g: ThreadGraph,
      readOnly = false,
      rows: typeof allDelegationRows = allDelegationRows,
      checker: PathInsideChecker = primaryPathChecker,
      stage: CheckStage = "pre-archive",
    ): Promise<FastEval> => {
      const zero = await evaluateZeroFast(env, g, rows, checker, stage);
      if (zero.ready) return zero;
      const superseded = await evaluateSupersededFast(
        env,
        g,
        readOnly,
        rows,
        checker,
        stage,
      );
      if (superseded.ready) return superseded;
      // Clean zero-commit rounds keep their more specific 1h verdict;
      // otherwise the superseded verdict explains the 48h path.
      return zero.reason !== "not-fast-path" ? zero : superseded;
    };

    /** Write a snapshot ref under refs/orchestrator/rescue only when no
     * existing snapshot of this thread carries the same fingerprint. */
    const writeSilentSnapshotRef = async (
      env: EnvDto,
      threadId: string,
      build: SnapshotBuild,
    ): Promise<{ ref: string; sha: string; created: boolean } | null> => {
      if (!build.sha || !build.fingerprint) return null;
      const base = `${RESCUE_PREFIX}${threadId}`;
      const existing = await listRescueRefs(env.path!, threadId);
      for (const ref of existing) {
        if (await sameFingerprintAsRef(env.path!, build.fingerprint, ref)) {
          const sha = await revParse(env.path!, ref);
          return sha ? { ref, sha, created: false } : null;
        }
      }
      const maxN = existing.reduce((m, r) => Math.max(m, rescueN(base, r)), 0);
      let n = maxN === 0 ? 1 : maxN + 1;
      let candidate = maxN === 0 ? base : `${base}-${maxN + 1}`;
      for (let attempt = 0; attempt < 64; attempt++) {
        const r = await gitRes(deps.cmd, env.path!, [
          "update-ref",
          candidate,
          build.sha,
          "",
        ]);
        if (r.code === 0) return { ref: candidate, sha: build.sha, created: true };
        const occupiedFp = await fingerprintOfRef(env.path!, candidate);
        if (!occupiedFp) return null;
        if (sameFingerprint(build.fingerprint, occupiedFp)) {
          const sha = await revParse(env.path!, candidate);
          return sha ? { ref: candidate, sha, created: false } : null;
        }
        candidate = `${base}-${++n}`;
      }
      return null;
    };

    /** §15.2 п.4: silent full insurance of a superseded copy. */
    const insureSuperseded = async (
      env: EnvDto,
      fe: FastEval,
    ): Promise<FastEval | "tree-changed" | null> => {
      if (!fe.release) return null;
      // §16.4: the snapshot lives under the delegation's thread (the
      // cascade root) — the archive hook of that thread then matches it.
      // A child or fork listed first on the env must not pull it aside.
      const threadId = fe.delegation?.thread_id ?? pickThreadId(env) ?? env.id;
      const build = await buildSnapshot(env.path!, threadId);
      if (build.partial) return null;
      const coverRefs: { ref: string; sha: string; target: string }[] = [];
      const target = `origin/${fe.release.targetBranch}`;
      let snapshotRef: string | null = null;
      if (build.sha) {
        const written = await writeSilentSnapshotRef(env, threadId, build);
        if (!written) return null;
        snapshotRef = written.ref;
        coverRefs.push({ ref: written.ref, sha: written.sha, target });
        if (written.created) {
          deps.janitor.addRescue(
            {
              threadId,
              ref: written.ref,
              repoRoot: repoByEnv.get(env.id)?.root ?? null,
              reason: "superseded",
              notified: true,
            },
            at,
          );
        }
      }
      const fp = build.fingerprint;
      for (const tip of fe.coveredTips ?? []) {
        if (
          await gitOk(deps.cmd, env.path!, [
            "merge-base",
            "--is-ancestor",
            tip,
            target,
          ])
        ) {
          continue;
        }
        if (
          snapshotRef &&
          (await gitOk(deps.cmd, env.path!, [
            "merge-base",
            "--is-ancestor",
            tip,
            snapshotRef,
          ]))
        ) {
          continue;
        }
        const ref = `refs/orchestrator/rescue-tip/${threadId}/${tip}`;
        const wr = await gitRes(deps.cmd, env.path!, [
          "update-ref",
          ref,
          tip,
          "",
        ]);
        let created = wr.code === 0;
        if (!created) {
          const existing = await revParse(env.path!, ref);
          if (existing !== tip) return null;
        }
        coverRefs.push({ ref, sha: tip, target });
        if (created) {
          deps.janitor.addRescue(
            {
              threadId,
              ref,
              repoRoot: repoByEnv.get(env.id)?.root ?? null,
              reason: "superseded-tip",
              notified: true,
            },
            at,
          );
        }
      }
      // The tree must be byte-for-byte the state we just insured
      // (§15.2 п.4 «tree-changed»): refs stay, the next run starts over.
      const nowFp = await snapshotFingerprint(env.path!);
      if (!nowFp || !sameFingerprint(nowFp, fp)) return "tree-changed";
      return { ...fe, fingerprint: fp, coverRefs };
    };

    /** §15.2 п.4: after insurance, every covered tip must be reachable
     * either from the release target or from an already written, unchanged
     * rescue ref of this thread. A missing or moved ref proves nothing. */
    const coverRefsProven = async (
      env: EnvDto,
      fe: FastEval,
    ): Promise<boolean> => {
      if (!fe.release) return false;
      const target = `origin/${fe.release.targetBranch}`;
      const refs: string[] = [];
      for (const c of fe.coverRefs ?? []) {
        if (c.target !== target) return false;
        const sha = await revParse(env.path!, c.ref);
        if (sha !== c.sha) return false;
        refs.push(c.ref);
      }
      for (const tip of fe.coveredTips ?? []) {
        if (
          await gitOk(deps.cmd, env.path!, [
            "merge-base",
            "--is-ancestor",
            tip,
            target,
          ])
        ) {
          continue;
        }
        let covered = false;
        for (const ref of refs) {
          if (
            await gitOk(deps.cmd, env.path!, [
              "merge-base",
              "--is-ancestor",
              tip,
              ref,
            ])
          ) {
            covered = true;
            break;
          }
        }
        if (!covered) return false;
      }
      return true;
    };

    /**
     * §15.2 п.3–4: the mutable git state that no fingerprint describes —
     * HEAD and the env branch tip, the per-worktree reflogs, reflog
     * orphans outside the targets (`nothingLost`, with the `coveredTips`
     * exclusions of the evaluation) and live processes. Always run after
     * the fingerprint comparison, so a change between the two is seen.
     */
    const finalGitProof = async (
      env: EnvDto,
      expected: FastEval,
      extraTarget: string | null,
    ): Promise<{ ok: true } | { ok: false; reason: string }> => {
      const repo = repoByEnv.get(env.id);
      if (!repo || !repo.fetched) return { ok: false, reason: "fetch-failed" };
      const head = (
        await gitOut(runCmd, env.path!, ["rev-parse", "--verify", "HEAD"])
      )?.trim();
      const envBranch = env.branchName?.trim();
      const envBranchSha = envBranch
        ? (
            await gitOut(runCmd, repo.root, [
              "rev-parse",
              "--verify",
              "--quiet",
              `refs/heads/${envBranch}`,
            ])
          )?.trim() || null
        : null;
      if (
        !head ||
        head !== expected.headSha ||
        envBranchSha !== (expected.envBranchSha ?? null)
      ) {
        return { ok: false, reason: "head-changed" };
      }
      const ownBranch = (
        await gitOut(runCmd, env.path!, ["branch", "--show-current"])
      )?.trim();
      const proof = await reflogProof(
        env.path!,
        envBranch || ownBranch?.trim(),
        runCmd,
      );
      if (proof !== "ok") return { ok: false, reason: proof };
      const targets = [
        ...new Set([
          ...(await freshTargetRefs(env, repo.root)),
          ...(extraTarget ? [extraTarget] : []),
        ]),
      ];
      const lost = await nothingLost(
        env,
        env.path!,
        ownBranch,
        repo.root,
        targets,
        expected.kind === "superseded" ? (expected.coveredTips ?? []) : [],
        runCmd,
        rt,
        repo.commonDir,
      );
      if (lost !== "ok") {
        return {
          ok: false,
          reason: lost === "lost" ? "unpushed-commits" : "unpushed-unknown",
        };
      }
      const proc = await hasProcessIn(env.path!, { fresh: true });
      if (proc !== false) {
        return {
          ok: false,
          reason: proc === null ? "process-unknown" : "process-inside",
        };
      }
      return { ok: true };
    };

    /**
     * §15.2 п.4 «Пре-архивная перепроверка»: insurance itself takes time,
     * so the whole safety matrix is proven again only after the rescue
     * refs exist. In particular `nothingLost` is meaningful only once the
     * `coveredTips` exclusions are backed by those refs; the delegation
     * rows are read fresh too — a reissue or revival during the snapshot
     * cancels the archive.
     */
    const recheckSupersededFinal = async (
      env: EnvDto,
      insured: FastEval,
      g: ThreadGraph,
    ): Promise<
      | { ok: true; fe: FastEval }
      | { ok: false; reason: string }
    > => {
      if (!insured.delegation || !insured.release) {
        return { ok: false, reason: "rescue-failed" };
      }
      const freshRows = deps.store.list();
      const again = await evaluateSupersededFast(
        env,
        g,
        false,
        freshRows,
        freshPathChecker(),
      );
      if (!again.ready || again.kind !== "superseded") {
        return {
          ok: false,
          reason: again.reason === "not-fast-path" ? "tree-changed" : again.reason,
        };
      }
      if (
        again.delegation?.id !== insured.delegation.id ||
        again.release?.id !== insured.release.id
      ) {
        return { ok: false, reason: "delegation-unknown" };
      }
      if (!(await coverRefsProven(env, insured))) {
        return { ok: false, reason: "rescue-failed" };
      }
      const fp = await snapshotFingerprint(env.path!);
      if (!sameFingerprint(fp, insured.fingerprint ?? null)) {
        return { ok: false, reason: "tree-changed" };
      }
      if (
        again.headSha !== insured.headSha ||
        again.envBranchSha !== insured.envBranchSha
      ) {
        return { ok: false, reason: "head-changed" };
      }

      // The fingerprint does not describe reflogs or processes. Repeat
      // those after it as well: `A → X → A` keeps HEAD and every tree
      // component unchanged, so only this last reflog scan sees `X`.
      const proven = await finalGitProof(
        env,
        insured,
        `origin/${insured.release.targetBranch}`,
      );
      if (!proven.ok) return proven;
      return {
        ok: true,
        fe: {
          ...insured,
          delegation: again.delegation ?? insured.delegation,
          fingerprint: fp,
        },
      };
    };

    /**
     * §15.2 п.3 «Пре-архивная перепроверка» for a zero-commit copy: the
     * evaluation is repeated on fresh delegation rows, its fingerprint
     * must equal the one the decision was made on, and the git state the
     * fingerprint does not cover is proven once more after it.
     */
    const recheckZeroFinal = async (
      env: EnvDto,
      expected: FastEval,
      g: ThreadGraph,
    ): Promise<
      | { ok: true; fe: FastEval }
      | { ok: false; reason: string }
    > => {
      if (!expected.delegation) return { ok: false, reason: "delegation-unknown" };
      const again = await evaluateZeroFast(
        env,
        g,
        deps.store.list(),
        freshPathChecker(),
      );
      if (!again.ready || again.kind !== "zero") {
        return {
          ok: false,
          reason: again.reason === "not-fast-path" ? "tree-changed" : again.reason,
        };
      }
      if (again.delegation?.id !== expected.delegation.id) {
        return { ok: false, reason: "delegation-unknown" };
      }
      if (!sameFingerprint(again.fingerprint ?? null, expected.fingerprint ?? null)) {
        return { ok: false, reason: "tree-changed" };
      }
      if (
        again.headSha !== expected.headSha ||
        (again.envBranchSha ?? null) !== (expected.envBranchSha ?? null)
      ) {
        return { ok: false, reason: "head-changed" };
      }
      const proven = await finalGitProof(env, expected, null);
      if (!proven.ok) return proven;
      return { ok: true, fe: { ...expected, delegation: again.delegation } };
    };

    const fastCompleted = new Map<string, EnvFacts & { branchQueued?: boolean }>();
    const fastSeen = new Map<string, FastEval>();

    // §63.6 Б п.2 & п.7: pre-filter fast-path cascades without git, then
    // evaluate eligible copies in parallel (read-only: `pr_closed_at` backfill
    // stays in the sequential loop below).
    const precomputedFast = new Map<string, FastEval>();
    const precheckedCond4 = new Map<string, boolean>();
    if (graph.all !== null) {
      const fastPhaseStart = performance.now();
      const seenFastRoots = new Set<string>();
      const fastCandidateEnvMap = new Map<string, EnvDto>();
      for (const env of envs) {
        for (const t of graph.byEnv.get(env.id) ?? []) {
          if (!isCascadeRoot(t) || seenFastRoots.has(t.id)) continue;
          seenFastRoots.add(t.id);
          const members = cascadeOf(graph, t).filter((m) => !m.archivedAt);
          const memberEnvs = new Map<string, EnvDto>();
          let external = false;
          for (const m of members) {
            const eid = m.environmentId;
            if (!eid) continue;
            const e = envById.get(eid);
            if (!e) {
              external = true;
              break;
            }
            memberEnvs.set(eid, e);
          }
          if (external || !memberEnvs.size) continue;
          if (coordCascadeBlock(members, memberEnvs)) continue;
          const cond = cond4Threads(members, memberEnvs, graph);
          const condBlocked = (await checkCond4(cond, delegatedThreads)) !== null;
          precheckedCond4.set(t.id, condBlocked);
          if (condBlocked) continue;
          for (const e of memberEnvs.values()) {
            // §63.6 Б п.7: skip missing dirs, non-repos, and failed-fetch repos.
            const repo = repoByEnv.get(e.id);
            if (!e.path || !existsSync(e.path) || !repo || !repo.fetched) {
              continue;
            }
            if (!fastCandidateEnvMap.has(e.id)) {
              fastCandidateEnvMap.set(e.id, e);
            }
          }
        }
      }
      const fastCandidates = [...fastCandidateEnvMap.values()];
      const preResults = await mapOrdered(
        fastCandidates,
        gitPoolLimit,
        (e) =>
          evaluateFast(
            e,
            graph,
            true,
            allDelegationRows,
            primaryPathChecker,
            "scan",
          ),
      );
      for (let i = 0; i < fastCandidates.length; i++) {
        precomputedFast.set(fastCandidates[i]!.id, preResults[i]!);
      }
      fastMsAccum += performance.now() - fastPhaseStart;
    }

    /** §15.2: evaluate and archive one cascade through a fast path. */
    const evalFastCascade = async (root: ThreadDto): Promise<boolean> => {
      const members = cascadeOf(graph, root).filter(
        (t) => !t.archivedAt,
      );
      const memberEnvs = new Map<string, EnvDto>();
      for (const t of members) {
        const eid = t.environmentId;
        if (!eid) continue;
        const e = envById.get(eid);
        if (!e) return false;
        memberEnvs.set(eid, e);
      }
      if (!memberEnvs.size) return false;
      const note = (reason: string, blameEnvId: string | null) => {
        for (const e of memberEnvs.values()) blame(e, reason, blameEnvId);
      };
      if (coordCascadeBlock(members, memberEnvs)) return false;
      const cond = cond4Threads(members, memberEnvs, graph);
      const cachedCondBlocked = precheckedCond4.get(root.id);
      if (
        cachedCondBlocked !== undefined
          ? cachedCondBlocked
          : (await checkCond4(cond, delegatedThreads)) !== null
      ) {
        return false;
      }
      const visBlocked = checkVisibilityGate(cond);
      const initial = new Map<string, FastEval>();
      const readOnly = !apply || dry || !!visBlocked;
      for (const e of memberEnvs.values()) {
        const repo = repoByEnv.get(e.id);
        let fe: FastEval;
        if (!e.path || !existsSync(e.path) || !repo || !repo.fetched) {
          fe = fastNo("fetch-failed");
        } else {
          const cached = precomputedFast.get(e.id);
          if (
            cached &&
            !(
              !readOnly &&
              cached.reason === "superseded-time-unknown"
            )
          ) {
            fe = cached;
          } else {
            fe = await evaluateFast(
              e,
              graph,
              readOnly,
              allDelegationRows,
              primaryPathChecker,
              "scan",
            );
          }
        }
        if (visBlocked) {
          if (fe.ready) fastSeen.set(e.id, fastNo(visBlocked.reason));
          continue;
        }
        fastSeen.set(e.id, fe);
        if (!fe.ready) return false;
        initial.set(e.id, fe);
      }
      if (visBlocked) return false;
      if (!apply) {
        for (const t of members) processedThreads.add(t.id);
        for (const [envId, fe] of initial) {
          fastCompleted.set(envId, {
            ready: true,
            reason: fe.reason,
            reported: false,
            firstSeenAt: null,
            headSha: fe.headSha,
          });
        }
        return true;
      }

      // §62.8: reuse closing graph of the previous successful cascade if eligible.
      timings.cascades += 1;
      const fresh = await takeCascadeEntryGraph();
      latestGraph = fresh;
      const freshRoot = fresh.all === null ? undefined : fresh.byId.get(root.id);
      if (!freshRoot || freshRoot.archivedAt) {
        note("threads-unknown", null);
        return true;
      }
      const freshMembers = cascadeOf(fresh, freshRoot).filter(
        (t) => !t.archivedAt,
      );
      const freshEnvs = new Map<string, EnvDto>();
      for (const t of freshMembers) {
        const eid = t.environmentId;
        if (!eid) continue;
        const e = envById.get(eid);
        if (!e) {
          note("cascade-env-external", null);
          return true;
        }
        freshEnvs.set(eid, e);
      }
      for (const t of freshMembers) processedThreads.add(t.id);
      if (coordCascadeBlock(freshMembers, freshEnvs)) return false;
      const freshCond = cond4Threads(freshMembers, freshEnvs, fresh);
      const blockedFresh = await checkCond4(freshCond, activeDelegations());
      if (blockedFresh) {
        note(blockedFresh.reason, blockedFresh.env);
        return true;
      }
      const visibilityFresh = checkVisibilityGate(freshCond);
      if (visibilityFresh) {
        note(visibilityFresh.reason, visibilityFresh.env);
        return true;
      }

      const finalEvals = new Map<string, FastEval>();
      for (const e of freshEnvs.values()) {
        const init = initial.get(e.id);
        const headBeforeEval = (
          await gitOut(runCmd, e.path!, ["rev-parse", "--verify", "HEAD"])
        )?.trim();
        const repoForHead = repoByEnv.get(e.id);
        const branchForHead = e.branchName?.trim();
        const envBranchShaNow =
          branchForHead && repoForHead
            ? (
                await gitOut(runCmd, repoForHead.root, [
                  "rev-parse",
                  "--verify",
                  "--quiet",
                  `refs/heads/${branchForHead}`,
                ])
              )?.trim() || null
            : null;
        if (
          !headBeforeEval ||
          (init?.headSha && headBeforeEval !== init.headSha) ||
          (init && envBranchShaNow !== init.envBranchSha)
        ) {
          note("head-changed", e.id);
          return true;
        }
        if (init?.kind === "zero") {
          const st = await gitOut(runCmd, e.path!, [
            "status",
            "--porcelain",
            "--untracked-files=all",
            "--ignore-submodules=none",
          ]);
          if (st === null) {
            note("status-failed", e.id);
            return true;
          }
          if (st.trim()) {
            note("tree-changed", e.id);
            return true;
          }
          const hid = await hiddenChangedFiles(e.path!, runCmd);
          if (!hid || hid.changed.length || hid.deleted.length) {
            note(!hid ? "hidden-unknown" : "hidden-changes", e.id);
            return true;
          }
        }
        const fe = await evaluateFast(e, fresh, false, deps.store.list(), freshPathChecker(), "pre-archive");
        if (!fe.ready) {
          note(fe.reason === "not-fast-path" ? "tree-changed" : fe.reason, e.id);
          return true;
        }
        const head = (
          await gitOut(runCmd, e.path!, ["rev-parse", "--verify", "HEAD"])
        )?.trim();
        const expectedHead = init?.headSha ?? fe.headSha;
        if (
          !head ||
          head !== expectedHead ||
          (init && fe.envBranchSha !== init.envBranchSha)
        ) {
          note("head-changed", e.id);
          return true;
        }
        const proof = await reflogProof(
          e.path!,
          e.branchName?.trim() || undefined,
          runCmd,
        );
        if (proof !== "ok") {
          note(proof, e.id);
          return true;
        }
        if (fe.kind === "zero") {
          const hid = await hiddenChangedFiles(e.path!, runCmd);
          if (!hid || hid.changed.length || hid.deleted.length) {
            note(!hid ? "hidden-unknown" : "hidden-changes", e.id);
            return true;
          }
          const fp = await snapshotFingerprint(e.path!);
          const expectedFp = init?.fingerprint ?? fe.fingerprint ?? null;
          if (!sameFingerprint(fp, expectedFp)) {
            note("tree-changed", e.id);
            return true;
          }
        } else {
          const insured = await insureSuperseded(e, fe);
          if (insured === "tree-changed") {
            note("tree-changed", e.id);
            return true;
          }
          if (!insured) {
            note("rescue-failed", e.id);
            return true;
          }
          const rechecked = await recheckSupersededFinal(e, insured, fresh);
          if (!rechecked.ok) {
            note(rechecked.reason, e.id);
            return true;
          }
          finalEvals.set(e.id, rechecked.fe);
          continue;
        }
        finalEvals.set(e.id, fe);
      }

      const queueSeeds: {
        env: EnvDto;
        fe: FastEval;
        watermark: ReflogWatermark;
        branch: string;
        tip: string;
        repo: RepoInfo;
      }[] = [];
      ledgerCache.flush();
      for (const e of freshEnvs.values()) {
        const fe = finalEvals.get(e.id)!;
        const repo = repoByEnv.get(e.id);
        if (!repo) {
          note("fetch-failed", e.id);
          return true;
        }
        const branch = e.branchName?.trim();
        if (apply && cfg.deleteBranches && branch) {
          const tip = fe.envBranchSha ?? null;
          const watermark = tip ? await reflogWatermark(e.path!, branch, runCmd) : null;
          if (!tip || !watermark) {
            note("reflog-unknown", e.id);
            return true;
          }
          queueSeeds.push({ env: e, fe, watermark, branch, tip, repo });
        }
        const copyTip = fe.envBranchSha ?? fe.headSha ?? null;
        log.info?.(
          `orchestrator janitor: removing copy ` +
            `${repo.commonDir}:${branch ?? "-"} at ${copyTip ?? "-"} head ${fe.headSha ?? "-"}`,
        );
        preArchiveShas.set(e.id, {
          tipSha: copyTip,
          headSha: fe.headSha ?? null,
        });
        if (ledger) {
          ledgerCache.upsertImmediate(
            e.id,
            {
              projectId: e.projectId ?? null,
              path: e.path ?? null,
              branch: e.branchName ?? null,
              threadId: pickThreadId(e),
              state: "kept",
              reason: "removing",
              tipSha: copyTip,
            },
            at,
          );
        }
      }

      const archived = await archiveCascadeGuarded(
        root,
        freshMembers,
        freshEnvs,
        async (envId, g) => {
          const e = freshEnvs.get(envId);
          const fe = finalEvals.get(envId);
          if (!e || !fe) return { ok: false as const, reason: "cascade-changed" };
          const rechecked =
            fe.kind === "superseded"
              ? await recheckSupersededFinal(e, fe, g)
              : await recheckZeroFinal(e, fe, g);
          if (!rechecked.ok) return rechecked;
          finalEvals.set(envId, rechecked.fe);
          return { ok: true as const };
        },
      );
      if (!archived.ok) {
        note(archived.reason, archived.env);
        return true;
      }
      await pruneArchivedMemberEnvs(freshEnvs);

      // All archive calls succeeded — now the queue rows (see above).
      for (const seed of queueSeeds) {
        let commonReal = seed.repo.commonDir;
        let rootReal = seed.repo.root;
        try {
          commonReal = realpathSync(seed.repo.commonDir);
          rootReal = realpathSync(seed.repo.root);
        } catch {
          // realpath failure must not lose the already archived copy;
          // the raw verified path is still durable enough for the queue.
        }
        deps.janitor.addBranchPending(
          {
            envId: seed.env.id,
            threadId: pickThreadId(seed.env),
            taskKey: seed.fe.delegation?.task_key ?? null,
            repoCommonDir: commonReal,
            repoRoot: rootReal,
            branch: seed.branch,
            tipSha: seed.tip,
            reflogCount: seed.watermark.count,
            reflogTop: seed.watermark.top,
            reflogBase: seed.watermark.base,
            coverRefs: seed.fe.coverRefs ?? [],
          },
          at,
        );
      }
      for (const e of freshEnvs.values()) {
        const fe = finalEvals.get(e.id)!;
        fastCompleted.set(e.id, {
          ready: true,
          reason: fe.reason,
          reported: false,
          firstSeenAt: null,
          headSha: fe.headSha,
          coveredTips: fe.coveredTips,
          branchQueued: queueSeeds.some((q) => q.env.id === e.id),
        });
      }
      return true;
    };

    const applyPhaseStart = performance.now();
    // Drive fast-path candidate roots before the ordinary 10h/10d path.
    // A cascade that does not qualify simply falls through unchanged.
    if (graph.all !== null) {
      for (const env of envs) {
        for (const t of graph.byEnv.get(env.id) ?? []) {
          if (isCascadeRoot(t) && !processedThreads.has(t.id)) {
            await evalFastCascade(t);
          }
        }
      }
    }

    // Drive every candidate root once. Cascades partition the unarchived
    // forest (each thread has at most one topmost ancestor), so env
    // iteration order does not matter.
    for (const env of envs) {
      if (fastCompleted.has(env.id)) continue;
      if (!(await envFacts(env)).ready) continue;
      for (const t of graph.byEnv.get(env.id) ?? []) {
        if (isCascadeRoot(t) && !processedThreads.has(t.id)) {
          await evalCascade(t);
        }
      }
    }

    // Per-env outcomes. `definite` records envs whose outcome is a real
    // evaluation (not a transient failure) — only they may leave the
    // announced-abandoned list in the notify step.
    const settle = (env: EnvDto, reason: string) => {
      if (!TRANSIENT_KEEPS.has(reason.replace(/^cascade:/, ""))) {
        ctx.definite.add(env.id);
      }
      // §17.4 (ревью PLUG-221): a «removing copy» journal line needs
      // its pair when the run keeps the copy — otherwise the journal
      // claims «removing» for a copy that is still there (a failed
      // archive, a thread outside the cascade holding the copy).
      const pre = preArchiveShas.get(env.id);
      if (pre) {
        log.info?.(
          `orchestrator janitor: kept copy ` +
            `${repoByEnv.get(env.id)?.commonDir ?? env.path}:` +
            `${env.branchName?.trim() ?? "-"} ` +
            `at ${pre.tipSha ?? "-"} (removal cancelled: ${reason})`,
        );
      }
    };
    for (const env of envs) {
      const coordReason = coordHeldEnvReason(env.id);
      if (coordReason) {
        writeKept(env, coordReason);
        settle(env, coordReason);
        continue;
      }
      const fastEval = fastCompleted.get(env.id);
      const facts = fastEval ?? (await envFacts(env));
      if (!facts.ready) {
        const fastBlocked = envBlocked.get(env.id);
        const fastHold = fastSeen.get(env.id);
        let effectiveReason = fastBlocked ?? facts.reason;
        if (
          !fastBlocked &&
          fastHold &&
          !fastHold.ready &&
          fastHold.reason !== "not-fast-path" &&
          !(
            fastHold.reason === "superseded-wait" &&
            facts.reason === "merged-wait" &&
            !fastHold.dirty
          ) &&
          ["fetch-failed", "missing-dir", "not-a-repo", "threads-unknown", "no-head"].every(
            (base) => fastHold.reason !== base || facts.reason === base,
          )
        ) {
          effectiveReason = fastHold.reason;
        }
        if (effectiveReason === "fetch-failed") {
          // The streak reset already wrote the row — overwriting it
          // would lose the previous reason («merged-wait») that explains
          // the paused clock.
          keep(summary, effectiveReason);
          continue;
        }
        if (facts.reported && !fastBlocked && effectiveReason === facts.reason) {
          markReported(env, effectiveReason);
        } else {
          writeKept(env, effectiveReason, facts.firstSeenAt);
        }
        settle(env, effectiveReason);
        continue;
      }
      const envThreadList = latestGraph.byEnv.get(env.id) ?? [];
      const blocked = envBlocked.get(env.id);
      // Threads that stayed out of every evaluated cascade — out-of-scope
      // root chats under `scope: workers`, or members of a cascade that
      // already failed (they stay `processed` but unarchived).
      const unhandled = envThreadList.filter(
        (t) => !t.archivedAt && !processedThreads.has(t.id),
      );
      if (envThreadList.length === 0) {
        writeKept(env, "no-threads", facts.firstSeenAt);
        settle(env, "no-threads");
        continue;
      }
      if (unhandled.length > 0 || blocked) {
        writeKept(
          env,
          blocked ?? "threads-remaining",
          facts.firstSeenAt,
        );
        settle(env, blocked ?? "threads-remaining");
        continue;
      }
      const remaining = liveThreadsOf(env.id);
      if (!apply) {
        // Report mode (nothing is archived) — «готова к удалению».
        // §17.4 (С9): the item itself, not only the count — `janitor
        // run` prints the list and `janitor report` reads the rows.
        const readyReason = fastEval ? facts.reason : "merged-ready";
        summary.ready += 1;
        summary.readyItems.push({
          envId: env.id,
          projectId: env.projectId ?? null,
          path: env.path ?? null,
          branch: env.branchName ?? null,
          threadId: pickThreadId(env),
          reason: readyReason,
        });
        writeKept(env, readyReason, facts.firstSeenAt);
        settle(env, readyReason);
        continue;
      }
      if (remaining.length > 0) {
        // §17.4 (С9, PLUG-212): apply leaves the copy — live threads
        // (a brand-new env thread outside the archived cascade,
        // PLUG-192) still hold it. Not «готова к удалению»: kept with
        // its own reason, like the unhandled-threads case above.
        writeKept(env, "threads-remaining", facts.firstSeenAt);
        settle(env, "threads-remaining");
        continue;
      }
      {
        // §16.3: every thread of the env is archived — BB frees the copy
        // itself (deferred branch deletion happens in the sweep below
        // once the worktree is actually gone).
        const sizeText = await deps.cmd.run("du", ["-sk", env.path!], {
          timeoutMs: GIT_TIMEOUT_MS,
        });
        const sizeKb =
          sizeText.exitCode === 0
            ? Number(sizeText.stdout.split(/\s+/)[0]) || 0
            : 0;
        summary.removedCopies += 1;
        summary.ready += 1;
        summary.freedKb += sizeKb;
        reportedMem.delete(env.id);
        // §17.4 (ревью PLUG-218/220): recoverability — the copy's HEAD
        // and its branch tip were journaled and stamped BEFORE the
        // archive (a copy whose threads were already archived before
        // this run never saw that write — its tip is resolved here);
        // the settle write only flips the row to «removed» so the
        // branch restores with `git branch <name> <sha>` while gc
        // keeps the objects.
        const pre = preArchiveShas.get(env.id);
        const repo = repoByEnv.get(env.id);
        const envBranch = env.branchName?.trim();
        const branchTip = pre
          ? pre.tipSha
          : envBranch
            ? (
                await gitOut(deps.cmd, repo?.root ?? env.path!, [
                  "rev-parse",
                  "--verify",
                  "--quiet",
                  `refs/heads/${envBranch}`,
                ])
              )?.trim() || null
            : null;
        const copyTip = pre?.tipSha ?? branchTip ?? facts.headSha ?? null;
        const headSha = pre?.headSha ?? facts.headSha ?? null;
        log.info?.(
          `orchestrator janitor: removed copy ` +
            `${repo?.commonDir ?? env.path}:${envBranch ?? "-"} ` +
            `at ${copyTip ?? "-"} head ${headSha ?? "-"}`,
        );
        summary.removedItems.push({
          envId: env.id,
          branch: env.branchName ?? null,
          repo: repo?.commonDir ?? null,
          tipSha: copyTip,
          headSha,
        });
        ledgerCache.upsertImmediate(
          env.id,
          {
            projectId: env.projectId ?? null,
            path: env.path ?? null,
            branch: env.branchName ?? null,
            threadId: pickThreadId(env),
            state: "removed",
            reason: fastEval?.branchQueued ? "branch-delete-pending" : "removed",
            firstSeenAt: facts.firstSeenAt,
            removedAt: at,
            sizeKb,
            tipSha: copyTip,
          },
          at,
        );
        ctx.definite.add(env.id);
      }
    }

    for (const i of ledgerCache.items()) {
      if (
        i.state === "kept" &&
        i.reason === "removing" &&
        !i.env_id.startsWith("branch:") &&
        !ctx.allEnvIds.has(i.env_id)
      ) {
        // §63.4: confirm absence via `bb environment show` before closing.
        if (!(await confirmEnvGone(i.env_id))) continue;
        ctx.definite.add(i.env_id);
        if (ledger) {
          ledgerCache.upsert(
            i.env_id,
            { state: "removed", reason: "removed", removedAt: at },
            at,
          );
        }
        let repoCommon: string | null = null;
        if (i.path) {
          const match = repoInfos.find(
            (r) =>
              i.path === r.root ||
              i.path!.startsWith(r.root + "/") ||
              i.path === r.commonDir ||
              i.path!.startsWith(r.commonDir + "/"),
          );
          if (match) repoCommon = match.commonDir;
        }
        if (!repoCommon && seenRoots.length === 1) {
          repoCommon = seenRoots[0].common;
        }
        const repoLabel = repoCommon ?? i.path ?? i.env_id;
        log.info?.(
          `orchestrator janitor: removed copy ` +
            `${repoLabel}:${i.branch ?? "-"} ` +
            `at ${i.tip_sha ?? "-"} (env gone)`,
        );
        summary.removedItems.push({
          envId: i.env_id,
          branch: i.branch ?? null,
          repo: repoCommon,
          tipSha: i.tip_sha ?? null,
          headSha: null,
        });
        summary.removedCopies += 1;
      }
    }

    // §15.2: process the durable deferred branch-deletion queue BEFORE the
    // regular branch sweep so held branches are never touched by it. This
    // pass is independent of BB's environment list — rows are addressed
    // by the repository common dir recorded at archive time.
    const realCommon = (dir: string): string => {
      try {
        return realpathSync(dir);
      } catch {
        return dir;
      }
    };
    if (apply && cfg.deleteBranches) {
      for (const row of deps.janitor.pendingBranches()) {
        const finishRow = (
          state: "deleted" | "held" | "repo-gone",
          reason: string,
        ) => deps.janitor.setBranchPendingState(row.id, state, reason, at);
        const waitRow = (reason: string) =>
          deps.janitor.touchBranchPending(row.id, reason, at);
        if (!existsSync(row.repo_common_dir)) {
          finishRow("repo-gone", "repo-gone");
          continue;
        }
        const commonProbe = await gitOut(deps.cmd, row.repo_common_dir, [
          "rev-parse",
          "--git-common-dir",
        ]);
        if (!commonProbe) {
          waitRow("repo-unknown");
          continue;
        }
        const probePath = isAbsolute(commonProbe.trim())
          ? commonProbe.trim()
          : join(row.repo_common_dir, commonProbe.trim());
        let sameRepo = false;
        try {
          sameRepo = realpathSync(probePath) === realpathSync(row.repo_common_dir);
        } catch {
          sameRepo = false;
        }
        if (!sameRepo) {
          waitRow("repo-unknown");
          continue;
        }

        const envRecord = row.env_id
          ? allEnvs.find((e) => e.id === row.env_id)
          : undefined;
        const copyStillThere = !!envRecord?.path && existsSync(envRecord.path);
        const ref = `refs/heads/${row.branch}`;
        const branchOpen = async (): Promise<boolean | null> => {
          const wtl = await gitOut(deps.cmd, row.repo_common_dir, [
            "worktree",
            "list",
            "--porcelain",
          ]);
          if (wtl === null) return null;
          return parseWorktreeList(wtl).worktrees.some(
            (w) => w.branch === row.branch,
          );
        };
        const open = await branchOpen();
        if (copyStillThere || open === null || open) {
          waitRow(open === null ? "repo-unknown" : "branch-open");
          continue;
        }
        const currentTip = (
          await gitOut(deps.cmd, row.repo_common_dir, [
            "rev-parse",
            "--verify",
            "--quiet",
            ref,
          ])
        )?.trim();
        if (!currentTip) {
          finishRow("deleted", "branch-deleted");
          if (row.env_id && ledgerCache.item(row.env_id)) {
            ledgerCache.upsertImmediate(
              row.env_id,
              {
                state: "removed",
                reason: "branch-deleted",
                removedAt: at,
                tipSha: row.tip_sha,
              },
              at,
            );
          }
          continue;
        }
        if (currentTip !== row.tip_sha) {
          finishRow("held", "branch-moved");
          continue;
        }
        if (cfg.protectedBranches.includes(row.branch)) {
          finishRow("held", "branch-protected");
          continue;
        }

        const queueReflogState = async (): Promise<
          | { ok: true; watermark: ReflogWatermark }
          | { ok: false; reason: "reflog-unknown" | "branch-reflog-changed" }
        > => {
          const cfgRes = await gitRes(deps.cmd, row.repo_common_dir, [
            "config",
            "--get",
            "core.logAllRefUpdates",
          ]);
          if (cfgRes.code === 0) {
            const v = cfgRes.stdout.trim().toLowerCase();
            if (["false", "no", "off", "0"].includes(v)) {
              return { ok: false, reason: "reflog-unknown" };
            }
            if (!["true", "yes", "on", "1", "always"].includes(v)) {
              return { ok: false, reason: "reflog-unknown" };
            }
          } else if (!(cfgRes.code === 1 && !cfgRes.stderr.trim())) {
            return { ok: false, reason: "reflog-unknown" };
          } else {
            const bare = (
              await gitOut(deps.cmd, row.repo_common_dir, [
                "rev-parse",
                "--is-bare-repository",
              ])
            )?.trim();
            if (bare !== "false") return { ok: false, reason: "reflog-unknown" };
          }
          if (
            !(await gitOk(deps.cmd, row.repo_common_dir, [
              "reflog",
              "exists",
              ref,
            ]))
          ) {
            return { ok: false, reason: "reflog-unknown" };
          }
          const watermark = await reflogWatermark(row.repo_common_dir, row.branch);
          if (!watermark) return { ok: false, reason: "reflog-unknown" };
          if (
            watermark.count !== row.reflog_count ||
            watermark.top !== row.reflog_top ||
            watermark.base !== row.reflog_base
          ) {
            return { ok: false, reason: "branch-reflog-changed" };
          }
          return { ok: true, watermark };
        };

        const reflogState = await queueReflogState();
        if (!reflogState.ok) {
          finishRow("held", reflogState.reason);
          continue;
        }

        let coverRefs: { ref: string; sha: string; target: string }[] = [];
        try {
          const parsed = JSON.parse(row.cover_refs) as unknown;
          if (Array.isArray(parsed)) {
            coverRefs = parsed.filter(
              (x): x is { ref: string; sha: string; target: string } =>
                !!x &&
                typeof (x as { ref?: unknown }).ref === "string" &&
                typeof (x as { sha?: unknown }).sha === "string" &&
                typeof (x as { target?: unknown }).target === "string",
            );
          }
        } catch {
          coverRefs = [];
        }
        const targets: string[] = [];
        let coverBad = false;
        for (const c of coverRefs) {
          const sha = (
            await gitOut(deps.cmd, row.repo_common_dir, [
              "rev-parse",
              "--verify",
              "--quiet",
              c.ref,
            ])
          )?.trim();
          if (sha !== c.sha) {
            coverBad = true;
            break;
          }
          targets.push(c.ref, c.target);
        }
        if (coverBad) {
          finishRow("held", "branch-unpushed");
          continue;
        }
        for (const b of cfg.protectedBranches) {
          const remote = `origin/${b}`;
          if (
            await gitOk(deps.cmd, row.repo_common_dir, [
              "rev-parse",
              "--verify",
              "--quiet",
              remote,
            ])
          ) {
            targets.push(remote);
          }
        }
        const safe = await reflogPositionsSafe(
          row.repo_common_dir,
          [ref],
          row.repo_root,
          [...new Set(targets)],
          [],
          [],
          runCmd,
          rt,
          row.repo_common_dir,
        );
        if (safe !== "ok") {
          finishRow("held", safe === "lost" ? "branch-unpushed" : "reflog-unknown");
          continue;
        }

        const verifyUnderLock = async () => {
          const state = await queueReflogState();
          if (!state.ok) {
            return {
              action: "abort" as const,
              outcome: "held" as const,
              reason: state.reason,
            };
          }
          const openNow = await branchOpen();
          if (openNow !== false) {
            return {
              action: "abort" as const,
              outcome: "pending" as const,
              reason: openNow === null ? "repo-unknown" : "branch-open",
            };
          }
          return { action: "commit" as const };
        };
        ledgerCache.flush();
        const tx = await updateRefDeleteTransaction(
          row.repo_common_dir,
          row.branch,
          row.tip_sha,
          verifyUnderLock,
          deps.branchDeleteHooks,
        );
        if (tx.status === "committed") {
          finishRow("deleted", "branch-deleted");
          if (row.env_id && ledgerCache.item(row.env_id)) {
            ledgerCache.upsertImmediate(
              row.env_id,
              {
                state: "removed",
                reason: "branch-deleted",
                removedAt: at,
                tipSha: row.tip_sha,
              },
              at,
            );
          }
          summary.removedBranches += 1;
          summary.removedItems.push({
            envId: row.env_id ?? `branch:${row.repo_common_dir}:${row.branch}`,
            branch: row.branch,
            repo: row.repo_common_dir,
            tipSha: row.tip_sha,
            headSha: null,
          });
        } else if (tx.status === "verify-aborted") {
          if (tx.outcome === "held") finishRow("held", tx.reason);
          else waitRow(tx.reason);
        } else if (tx.status === "branch-moved") {
          finishRow("held", "branch-moved");
        } else if (tx.status === "no-ref-transaction") {
          finishRow("held", "git-no-ref-transaction");
        } else if (tx.status === "aborted") {
          waitRow("branch-delete-failed");
        } else {
          waitRow("branch-delete-failed");
        }
      }
    }

    const queuedOrHeldBranches = new Set<string>();
    for (const q of deps.janitor.branchPendingRows()) {
      if (q.state === "pending" || q.state === "held") {
        queuedOrHeldBranches.add(`${q.repo_common_dir}\0${q.branch}`);
        queuedOrHeldBranches.add(`${realCommon(q.repo_common_dir)}\0${q.branch}`);
      }
    }

    // «Ветки без копий»: local `bb/` branches merged on origin (ancestor
    // or patch-equivalent) and not checked out anywhere are deleted
    // (apply mode only) — on a *later* run than the copy's own
    // archiving, once BB has freed the worktree. Deleting a branch
    // erases its own reflog, where a `reset`-orphaned commit may have
    // its only reference — so the «nothing lost» rule is re-checked
    // over that reflog first (§15, PLUG-195); a failure — or no merge
    // at all — keeps the branch (`branch-unpushed`, idle over
    // `abandonedAfter` → the «брошено» report). People's other
    // branches and rescue refs under `refs/orchestrator/` are never
    // touched (§16).
    applyMsAccum += performance.now() - applyPhaseStart;

    const reportedBranches: {
      name: string;
      envId: string;
      projectId: string | null;
      threadId: string | null;
      isNew: boolean;
    }[] = [];
    for (const repo of repoInfos) {
      const {
        fetched,
        root,
        commonDir,
        protectedTargets,
        localBranches,
        localBranchShas,
        openBranches,
        worktreeListFailed,
      } = repo;
      if (!fetched || worktreeListFailed) continue;
      for (const b of localBranches) {
        ctx.definite.add(`branch:${commonDir}:${b}`);
      }
      const prefix = `branch:${commonDir}:`;
      const present = new Set(localBranches);
      for (const i of ledgerCache.items()) {
        if (
          i.env_id.startsWith(prefix) &&
          !present.has(i.env_id.slice(prefix.length))
        ) {
          ctx.definite.add(i.env_id);
          if (ledger) {
            ledgerCache.upsert(
              i.env_id,
              { state: "removed", reason: "removed" },
              at,
            );
          }
        }
      }

      const candidateBranches = localBranches.filter(
        (branch) =>
          !coordBranches.has(branch) &&
          branch.startsWith(BRANCH_PREFIX) &&
          !cfg.protectedBranches.includes(branch) &&
          !excludedBranches.has(branch) &&
          !openBranches.has(branch) &&
          !queuedOrHeldBranches.has(`${commonDir}\0${branch}`) &&
          !queuedOrHeldBranches.has(`${realCommon(commonDir)}\0${branch}`),
      );
      timings.branches += candidateBranches.length;

      // §62.6 п.6: compute only `merged` in parallel; tip read, reflogPositionsSafe,
      // fresh `worktree list`, ledger flush/removing, and `update-ref -d` run sequentially.
      const branchScanStart = performance.now();
      const mergedResults = await mapOrdered(
        candidateBranches,
        gitPoolLimit,
        async (branch) => {
          const tipSpec = localBranchShas.get(branch) ?? branch;
          let merged = await shaMergedIn(
            root,
            tipSpec,
            protectedTargets,
            rt,
            commonDir,
            { useProofs: true },
          );
          let taskMergedBranch = false;
          if (!merged) {
            const tk = taskByBranch.get(branch);
            if (tk && (await taskMergedOn(tk, root, commonDir))) {
              merged = true;
              taskMergedBranch = true;
            }
          }
          return { branch, merged, taskMergedBranch };
        },
      );
      branchesMsAccum += performance.now() - branchScanStart;

      const branchApplyStart = performance.now();
      for (const { branch, merged, taskMergedBranch } of mergedResults) {
        const tip = merged
          ? (
              await gitOut(runCmd, root, [
                "rev-parse",
                "--verify",
                "--quiet",
                `refs/heads/${branch}`,
              ])
            )?.trim()
          : null;
        const safe = !merged
          ? ("lost" as const)
          : tip
            ? await reflogPositionsSafe(
                root,
                [`refs/heads/${branch}`],
                root,
                protectedTargets,
                [],
                taskMergedBranch ? [tip] : [],
                runCmd,
                rt,
                commonDir,
              )
            : "unknown";
        const envId = `branch:${commonDir}:${branch}`;
        if (safe !== "ok") {
          keep(summary, "branch-unpushed");
          let lastActivity = 0;
          try {
            lastActivity = statSync(
              join(commonDir, "logs", "refs", "heads", branch),
            ).mtimeMs;
          } catch {
            // no reflog file → no provable idle time
          }
          const abandoned =
            lastActivity > 0 && at - lastActivity > cfg.abandonedAfterMs;
          const prevItem = ledgerCache.item(envId);
          const prevReported = ledger
            ? prevItem?.state === "reported"
            : reportedMem.has(envId);
          if (abandoned) {
            reportedMem.add(envId);
            const owner = ledgerCache.findBranchOwner(branch, envId);
            reportedBranches.push({
              name: branch,
              envId,
              projectId: owner?.project_id ?? prevItem?.project_id ?? null,
              threadId: owner?.thread_id ?? prevItem?.thread_id ?? null,
              isNew: !prevReported,
            });
          } else {
            reportedMem.delete(envId);
          }
          if (ledger) {
            ledgerCache.upsert(
              envId,
              {
                branch,
                state: abandoned ? "reported" : "kept",
                reason: "branch-unpushed",
              },
              at,
            );
          }
          continue;
        }
        reportedMem.delete(envId);
        // §62.9 (T30): always read fresh `git worktree list` right before `update-ref -d`.
        let openedNow = false;
        let relistFailed = false;
        if (apply && cfg.deleteBranches) {
          const freshWtl = await gitOut(runCmd, root, [
            "worktree",
            "list",
            "--porcelain",
          ]);
          if (freshWtl === null) {
            relistFailed = true;
          } else {
            openedNow = parseWorktreeList(freshWtl)
              .worktrees.filter((w) => !w.prunable && existsSync(w.path))
              .some((w) => w.branch === branch);
          }
        }
        if (openedNow || relistFailed) {
          keep(summary, openedNow ? "branch-open" : "branch-delete-failed");
          continue;
        }
        summary.orphanBranches += 1;
        const branchOwner =
          ledgerCache.item(envId) ?? ledgerCache.findBranchOwner(branch, envId);
        const willDelete = apply && cfg.deleteBranches;
        if (cfg.deleteBranches && !willDelete) {
          summary.readyItems.push({
            envId,
            projectId: branchOwner?.project_id ?? null,
            path: null,
            branch,
            threadId: branchOwner?.thread_id ?? null,
            reason: "merged-ready",
          });
        }
        if (!cfg.deleteBranches) keep(summary, "branch-kept-config");
        let deleted = false;
        if (willDelete) {
          log.info?.(
            `orchestrator janitor: removing branch ` +
              `${commonDir}:${branch} at ${tip}`,
          );
          // §62.7 пп.3–4 (T26): flush batch, write `removing` immediately BEFORE `update-ref -d`.
          ledgerCache.flush();
          if (ledger) {
            ledgerCache.upsertImmediate(
              envId,
              {
                projectId: branchOwner?.project_id ?? null,
                threadId: branchOwner?.thread_id ?? null,
                branch,
                state: "kept",
                reason: "removing",
                tipSha: tip ?? null,
              },
              at,
            );
          }
          assertLauncherAlive();
          // §63.6 А п.3: mutating ref updates run directly via `deps.cmd`, never the launcher.
          if (
            await gitOk(deps.cmd, root, [
              "update-ref",
              "-d",
              `refs/heads/${branch}`,
              tip!,
            ])
          ) {
            summary.removedBranches += 1;
            deleted = true;
            log.info?.(
              `orchestrator janitor: removed branch ` +
                `${commonDir}:${branch} at ${tip}`,
            );
            summary.removedItems.push({
              envId,
              branch,
              repo: commonDir,
              tipSha: tip ?? null,
              headSha: null,
            });
          } else {
            keep(summary, "branch-delete-failed");
          }
        }
        if (ledger) {
          const itemFields: JanitorUpsertItemFields = {
            projectId: branchOwner?.project_id ?? null,
            threadId: branchOwner?.thread_id ?? null,
            branch,
            state: deleted ? "removed" : "kept",
            reason: deleted
              ? "removed"
              : willDelete
                ? "branch-delete-failed"
                : cfg.deleteBranches
                  ? "merged-ready"
                  : "branch-kept-config",
            removedAt: deleted ? at : null,
            tipSha: deleted ? tip : null,
          };
          if (deleted || willDelete) {
            ledgerCache.upsertImmediate(envId, itemFields, at);
          } else {
            ledgerCache.upsert(envId, itemFields, at);
          }
        }
      }
      applyMsAccum += performance.now() - branchApplyStart;
    }

    const tailApplyStart = performance.now();
    {
      const stillPresent = new Set(
        repoInfos
          .filter((r) => r.fetched && !r.worktreeListFailed)
          .flatMap((r) => r.localBranches),
      );
      for (const i of ledgerCache.items()) {
        if (!i.env_id.startsWith("branch:")) continue;
        const rest = i.env_id.slice("branch:".length);
        if (rest.startsWith("/") || rest.includes(":")) continue;
        if (stillPresent.has(rest)) continue;
        ctx.definite.add(i.env_id);
        if (ledger) {
          ledgerCache.upsert(
            i.env_id,
            { state: "removed", reason: "removed" },
            at,
          );
        }
      }
    }

    for (const row of deps.janitor.branchPendingRows()) {
      if (row.state !== "held") continue;
      if (!existsSync(row.repo_common_dir)) continue;
      const ref = `refs/heads/${row.branch}`;
      const stillExists = await gitOk(runCmd, row.repo_common_dir, [
        "rev-parse",
        "--verify",
        "--quiet",
        ref,
      ]);
      const itemId = `branch:${row.repo_common_dir}:${row.branch}`;
      ctx.definite.add(itemId);
      if (!stillExists) {
        if (apply) {
          deps.janitor.setBranchPendingState(row.id, "deleted", "branch-deleted", at);
        }
        if (ledger && ledgerCache.item(itemId)) {
          ledgerCache.upsert(itemId, { state: "removed", reason: "removed" }, at);
        }
        reportedMem.delete(itemId);
        continue;
      }
      const holdReason = row.reason ?? "held";
      const prevItem = ledgerCache.item(itemId);
      const prevReported = ledger
        ? prevItem?.state === "reported"
        : reportedMem.has(itemId);
      reportedMem.add(itemId);
      keep(summary, holdReason);
      const owner = row.env_id ? ledgerCache.item(row.env_id) : undefined;
      reportedBranches.push({
        name: row.branch,
        envId: itemId,
        projectId: owner?.project_id ?? prevItem?.project_id ?? null,
        threadId: row.thread_id ?? owner?.thread_id ?? prevItem?.thread_id ?? null,
        isNew: !prevReported,
      });
      if (ledger) {
        ledgerCache.upsert(
          itemId,
          {
            projectId: owner?.project_id ?? null,
            threadId: row.thread_id ?? owner?.thread_id ?? null,
            branch: row.branch,
            state: "reported",
            reason: holdReason,
          },
          at,
        );
      }
    }

    // §15 / §34.2 / §62.9: Cleanup service worktrees
    for (const repo of repoInfos) {
      if (repo.worktreeListFailed) continue;
      for (const wtPath of [...repo.worktreePaths]) {
        if (wtPath === repo.root) continue;
        const check = isServiceWorktreePath(wtPath);
        if (!check.isService) continue;

        const evalRes = await evaluateServiceWorktreePrunable(
          wtPath,
          {
            store: deps.store,
            cmd: runCmd,
            now: () => at,
          },
          cfg.serviceWorktreeTimeoutMs,
        );

        if (evalRes.prunable) {
          if (evalRes.taskKey && deps.store) {
            const task = deps.store.getTask(evalRes.taskKey);
            if (task?.project_id && cfg.excludeProjects.includes(task.project_id)) {
              keep(summary, "excluded-project");
              continue;
            }
          }

          const isLiveEnv = allEnvs.some((e) => e.path === wtPath);
          if (isLiveEnv) {
            keep(summary, "live-environment");
            continue;
          }

          const statusText = await gitOut(runCmd, wtPath, [
            "status",
            "--porcelain",
            "--untracked-files=all",
            "--ignore-submodules=none",
          ]);
          if (statusText === null || statusText.trim().length > 0) {
            keep(summary, "service-worktree-dirty");
            continue;
          }

          const envId = `service-wt:${wtPath}`;
          if (apply) {
            log.info?.(
              `orchestrator janitor: removing service worktree ${wtPath} (${evalRes.reason})`,
            );
            ledgerCache.flush();
            assertLauncherAlive();
            // §63.6 А п.3: mutating worktree removals run directly via `deps.cmd`, never the launcher.
            const rmRes = await gitOut(deps.cmd, repo.root, [
              "worktree",
              "remove",
              "--force",
              wtPath,
            ]);
            if (rmRes !== null) {
              summary.removedCopies += 1;
              log.info?.(`orchestrator janitor: removed service worktree ${wtPath}`);
              summary.removedItems.push({
                envId,
                branch: null,
                repo: repo.commonDir,
                tipSha: null,
                headSha: null,
              });
              if (ledger) {
                ledgerCache.upsertImmediate(
                  envId,
                  {
                    path: wtPath,
                    state: "removed",
                    reason: "janitor: service-worktree-pruned",
                    removedAt: at,
                  },
                  at,
                );
              }
              if (evalRes.taskKey && deps.store) {
                deps.store.recordTaskEvent(
                  "task.janitor_pruned",
                  {
                    task: evalRes.taskKey,
                    taskKey: evalRes.taskKey,
                    path: wtPath,
                    reason: "janitor: service-worktree-pruned",
                  },
                  at,
                );
              }
              // §62.9: re-read worktree list after removing a copy in this repo.
              await refreshRepoWorktrees(repo);
            } else {
              keep(summary, "service-worktree-remove-failed");
            }
          } else {
            summary.ready += 1;
            summary.readyItems.push({
              envId,
              projectId: null,
              path: wtPath,
              branch: null,
              reason: "service-worktree-prunable",
              threadId: null,
              isNew: true,
            });
            if (ledger) {
              ledgerCache.upsert(
                envId,
                {
                  path: wtPath,
                  state: "reported",
                  reason: "service-worktree-prunable",
                },
                at,
              );
            }
          }
        }
      }
    }

    for (const { env, reason, threadId, isNew } of reportedNow) {
      const item = ledgerCache.item(env.id);
      summary.reported.push({
        envId: env.id,
        projectId: env.projectId ?? null,
        path: env.path ?? null,
        branch: env.branchName ?? item?.branch ?? null,
        threadId: item?.thread_id ?? threadId,
        reason,
        isNew,
      });
    }
    for (const b of reportedBranches) {
      summary.reported.push({
        envId: b.envId,
        projectId: b.projectId,
        path: null,
        branch: b.name,
        threadId: b.threadId,
        reason: ledgerCache.item(b.envId)?.reason ?? "branch-unpushed",
        isNew: b.isNew,
      });
    }
    applyMsAccum += performance.now() - tailApplyStart;

    // §15.2 п.5: non-recursive rmdir of empty `thr_<id>-<n>` parent shells
    // across durable worktreesRoots, after BB has deleted the nested copy.
    if (apply && !dry && !worktreesRootsCorrupt && worktreesRoots.size > 0) {
      const protectedShells = new Set<string>();
      for (const e of allEnvs) {
        if (!e.path) continue;
        const phase = e.lifecycle?.phase;
        const activeOrPresent =
          existsSync(e.path) || phase == null || phase === "active";
        if (!activeOrPresent) continue;
        const parent = dirname(e.path);
        protectedShells.add(parent);
        try {
          protectedShells.add(realpathSync(parent));
        } catch {
          // unresolvable parent path keeps the raw path protection
        }
      }
      for (const root of worktreesRoots) {
        if (!existsSync(root)) continue;
        let entries: import("node:fs").Dirent[];
        try {
          entries = await readdir(root, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const entry of entries) {
          if (!/^thr_[a-z0-9]+-\d+$/.test(entry.name)) continue;
          if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
          const shellPath = join(root, entry.name);
          let st: Awaited<ReturnType<typeof lstat>>;
          try {
            st = await lstat(shellPath);
          } catch {
            continue;
          }
          if (!st.isDirectory() || st.isSymbolicLink()) continue;
          if (at - st.mtimeMs < 15 * 60_000) continue;
          let shellReal = shellPath;
          try {
            shellReal = realpathSync(shellPath);
          } catch {
            // keep raw shellPath
          }
          if (
            protectedShells.has(shellPath) ||
            protectedShells.has(shellReal)
          ) {
            continue;
          }
          try {
            await rmdir(shellPath);
            summary.emptyShellsRemoved += 1;
          } catch {
            // ENOENT, ENOTEMPTY, EBUSY, EACCES safely leave non-empty/busy dirs intact
          }
        }
      }
    }
      // §62.2 п.6 & §62.4 п.4: prune commit props & merged proofs unused for 30 days.
      if (!dry) {
        commitProps.prune();
        try {
          deps.janitor.pruneMergedProofs(now() - MERGED_PROOF_RETENTION_MS);
        } catch (e) {
          log.warn?.(
            `orchestrator janitor: merged proofs prune failed: ${message(e)}`,
          );
        }
      }
      return ctx;
    } finally {
      if (launcher) {
        try {
          await launcher.close();
        } catch (e) {
          log.warn?.(
            `orchestrator janitor: git launcher close failed: ${message(e)}`,
          );
        }
      }
      flushCaches();
      try {
        ledgerCache.flush();
      } catch (e) {
        log.warn?.(
          `orchestrator janitor: ledger flush failed: ${message(e)}`,
        );
      }
      syncTimings();
    }
  };
  /** §16.3: at most one «брошено» message per coordinator per day, and
   * only while *newly* abandoned envs appear. Announcement state is
   * tracked separately from the reported ledger — an env suppressed by
   * the daily watermark stays unannounced and joins the next day's
   * message rather than being dropped. Other threads are never
   * written to. The watermark and the announced set live in
   * `janitor_meta` (service state — written in report mode too, so a
   * plugin restart cannot resend a message early); item rows stay
   * apply-only. */
  const notifyCoordinators = async (
    summary: JanitorRunSummary,
    ctx: { definite: Set<string>; allEnvIds: Set<string> },
  ): Promise<void> => {
    let announced: Set<string>;
    try {
      announced = new Set([
        ...announcedMem,
        ...(JSON.parse(
          deps.janitor.meta("announcedAbandoned") ?? "[]",
        ) as string[]),
      ]);
    } catch {
      announced = new Set(announcedMem);
    }
    // §15: a copy that stopped being abandoned leaves the announced
    // list — but only when this run *proved* it (a definite outcome or
    // the env gone entirely). Transient failures (a failed fetch, an
    // unreadable thread list, a missing path) leave the list
    // untouched — otherwise the next run would re-announce the same
    // envs and the once-a-day limit would be broken (PLUG-192).
    const current = new Set(summary.reported.map((i) => i.envId));
    for (const id of [...announced]) {
      // A `branch:<commonDir>:<name>` id is never an env — «gone from
      // allEnvIds» cannot clear it. It drops only on a run that really
      // swept its repo (PLUG-197 PX6: a failed fetch must not cause a
      // repeat announcement).
      const proven = id.startsWith("branch:")
        ? ctx.definite.has(id)
        : ctx.definite.has(id) || !ctx.allEnvIds.has(id);
      if (!current.has(id) && proven) {
        announced.delete(id);
        announcedMem.delete(id);
      }
    }
    const persistAnnounced = () =>
      deps.janitor.setMeta(
        "announcedAbandoned",
        JSON.stringify([...announced].slice(-2000)),
      );
    if (!summary.reported.length) {
      persistAnnounced();
      return;
    }
    const fresh = summary.reported.filter((i) => !announced.has(i.envId));
    if (!fresh.length) {
      persistAnnounced();
      return;
    }
    const byCoordinator = new Map<string, JanitorReportedItem[]>();
    const projectTargets = new Map<string, string | null>();
    let skippedDetached = 0;
    for (const item of fresh) {
      const row = item.threadId ? deps.store.byThreadId(item.threadId) : undefined;
      if (!row?.coordinator_thread_id) continue;
      let coordinator: string | null = row.coordinator_thread_id;
      if (deps.store.isRoleDetached(coordinator)) {
        const projectId = row.project_id;
        if (projectId && !projectTargets.has(projectId)) {
          const target = await deps.projectCoordinator?.(projectId).catch(() => null);
          projectTargets.set(projectId, target ?? null);
        }
        coordinator = projectId ? projectTargets.get(projectId) ?? null : null;
        if (!coordinator) {
          skippedDetached++;
          continue;
        }
      }
      const list = byCoordinator.get(coordinator) ?? [];
      list.push(item);
      byCoordinator.set(coordinator, list);
    }
    for (const [coordinator, items] of byCoordinator) {
      if (deps.store.isRoleDetached(coordinator)) {
        skippedDetached += items.length;
        continue;
      }
      const key = `dailyNotify:${coordinator}`;
      const last = Math.max(
        Number(deps.janitor.meta(key) ?? 0),
        notifyMem.get(coordinator) ?? 0,
      );
      if (now() - last < DAY_MS) continue;
      // §15 «Ветки без копий» (PLUG-202): abandoned copy-less `bb/`
      // branches go into the message as a count with the first 10 —
      // the full list lives in `janitor report`.
      const copies = items.filter((i) => !i.envId.startsWith("branch:"));
      const branches = items.filter((i) => i.envId.startsWith("branch:"));
      const parts: string[] = [];
      if (copies.length) {
        const list = copies
          .slice(0, 8)
          .map(
            (i) =>
              (i.branch ?? i.path ?? i.envId) +
              // §16.3: the manual-check flags — «похоже, влито
              // squash» / «содержимое совпадает с целью».
              (i.reason === "squash-suspect"
                ? " (squash?)"
                : i.reason === "content-on-target"
                  ? " (content?)"
                  : ""),
          )
          .join(", ");
        parts.push(
          t("jn.newAbandonedCopies", { n: copies.length, list }) +
            (copies.length > 8
              ? t("jn.andMore", { n: copies.length - 8 })
              : ""),
        );
      }
      if (branches.length) {
        const names = branches
          .slice(0, 10)
          .map((b) => b.branch ?? b.envId)
          .join(", ");
        parts.push(
          t("jn.abandonedBranches", { n: branches.length, names }) +
            (branches.length > 10
              ? t("jn.andMore", { n: branches.length - 10 })
              : ""),
        );
      }
      try {
        await deps.threads.send({
          threadId: coordinator,
          mode: "queue-if-active",
          input: [
            {
              type: "text",
              text:
                t("jn.notify", { parts: parts.join("; ") }),
              mentions: [],
            },
          ],
        });
        notifyMem.set(coordinator, now());
        for (const item of items) {
          announced.add(item.envId);
          announcedMem.add(item.envId);
        }
        deps.janitor.setMeta(key, String(now()));
        persistAnnounced();
      } catch (e) {
        log.warn?.(`orchestrator janitor: notify ${coordinator}: ${message(e)}`);
      }
    }
    if (skippedDetached > 0) {
      log.info?.(`orchestrator janitor: notify skipped — coordinator detached (${skippedDetached} items)`);
    }
  };

  /**
   * §16.4: build the rescue commit for a dirty copy whose thread was
   * just archived. Tracked/staged state comes from `git stash create`;
   * untracked files go through a temporary index into a third-parent
   * commit — the resulting ref is a standard stash object restorable by
   * `git stash apply`. The untracked list can run to tens of thousands
   * of paths: it is fed via `--pathspec-from-file` (a NUL-separated temp
   * file), never argv. `partial` marks a best-effort snapshot — some
   * content could not be saved and the coordinator is told so.
   */
  interface SnapshotFingerprint {
    head: string;
    workTree: string;
    indexTree: string;
    untrackedTree: string | null;
  }
  interface SnapshotBuild {
    sha: string | null;
    partial: boolean;
    step?: string;
    error?: string;
    fingerprint: SnapshotFingerprint | null;
  }

  const sameFingerprint = (
    a: SnapshotFingerprint | null,
    b: SnapshotFingerprint | null,
  ): boolean =>
    !!a &&
    !!b &&
    a.head === b.head &&
    a.workTree === b.workTree &&
    a.indexTree === b.indexTree &&
    a.untrackedTree === b.untrackedTree;

  const revParse = async (path: string, rev: string): Promise<string | null> =>
    (
      await gitOut(deps.cmd, path, [
        "rev-parse",
        "--verify",
        "--quiet",
        rev,
      ])
    )?.trim() || null;

  /**
   * §15.2 r34.38 / §16.4: build the normative stash-shaped snapshot.
   * `S^1` is HEAD, `S^2` the index commit, optional `S^3` the untracked
   * (plus intent-to-add) commit. Hidden tracked edits/deletions are part
   * of the main tree, so the normative restore is exactly
   * `git worktree add <dir> <ref>^1` + `git stash apply --index <ref>`.
   */
  const buildSnapshot = async (
    path: string,
    threadId: string,
  ): Promise<SnapshotBuild> => {
    const fail = (
      step: string,
      error: string,
      sha: string | null = null,
    ): SnapshotBuild => ({ sha, partial: true, step, error, fingerprint: null });
    const headRes = await gitRes(deps.cmd, path, [
      "rev-parse",
      "--verify",
      "HEAD",
    ]);
    const head = headRes.code === 0 ? headRes.stdout.trim() : "";
    if (!head) {
      return {
        sha: null,
        partial: false,
        step: "rev-parse HEAD",
        error: headRes.stderr.trim() || `exit ${headRes.code}`,
        fingerprint: null,
      };
    }

    const itaOut = await gitOut(deps.cmd, path, [
      "diff-files",
      "-z",
      "--name-only",
      "--no-renames",
      "--diff-filter=A",
    ]);
    if (itaOut === null) return fail("intent-to-add", "git diff-files failed");
    const ita = itaOut.split("\0").filter(Boolean);

    const tmpDir = mkdtempSync(join(tmpdir(), "jan-snapshot-"));
    try {
      const indexPathRaw = await gitOut(deps.cmd, path, [
        "rev-parse",
        "--git-path",
        "index",
      ]);
      if (!indexPathRaw) return fail("index-copy", "git index path unknown");
      const indexPath = isAbsolute(indexPathRaw.trim())
        ? indexPathRaw.trim()
        : join(path, indexPathRaw.trim());
      const wIndex = join(tmpDir, "index-w");
      try {
        copyFileSync(indexPath, wIndex);
      } catch (e) {
        return fail("index-copy", message(e));
      }
      const wEnv = { GIT_INDEX_FILE: wIndex };
      if (
        ita.length &&
        (await gitOut(
          deps.cmd,
          path,
          [...UPDATE_INDEX_FORCE_REMOVE_ARGS],
          wEnv,
          stdinPaths(ita),
        )) === null
      ) {
        return fail("intent-to-add", "update-index --force-remove failed");
      }

      const stashRes = await gitRes(
        deps.cmd,
        path,
        ["stash", "create"],
        wEnv,
      );
      if (stashRes.code !== 0) {
        return fail(
          "stash create",
          stashRes.stderr.trim() || `exit ${stashRes.code}`,
        );
      }
      const w = stashRes.stdout.trim() || null;
      let indexCommit: string | null = null;
      let wBase: string | null = null;
      if (w) {
        indexCommit = await revParse(path, `${w}^2`);
        wBase = await revParse(path, `${w}^{tree}`);
      } else {
        const iTree = (
          await gitOut(deps.cmd, path, ["write-tree"], wEnv)
        )?.trim();
        if (!iTree) return fail("write-tree", "temporary index write failed");
        indexCommit = (
          await gitOut(deps.cmd, path, [
            "commit-tree",
            iTree,
            "-p",
            head,
            "-m",
            `orchestrator rescue (index) ${threadId}`,
          ])
        )?.trim() ?? null;
        wBase = indexCommit ? await revParse(path, `${indexCommit}^{tree}`) : null;
      }
      if (!indexCommit || !wBase) {
        return fail("index-commit", "snapshot index commit could not be built");
      }

      const hidden = await hiddenChangedFiles(path);
      const hiddenUnknown = hidden === null;
      let wTree = wBase;
      if (hidden && (hidden.changed.length || hidden.deleted.length)) {
        const aIndex = join(tmpDir, "index-a");
        if (
          (await gitOut(deps.cmd, path, ["read-tree", wBase], {
            GIT_INDEX_FILE: aIndex,
          })) === null
        ) {
          return fail("hidden-index", "read-tree failed");
        }
        const aEnv = { GIT_INDEX_FILE: aIndex };
        const both = [...new Set([...hidden.changed, ...hidden.deleted])];
        if (
          both.length &&
          (await gitOut(
            deps.cmd,
            path,
            [...UPDATE_INDEX_CLEAR_FLAGS_ARGS],
            aEnv,
            stdinPaths(both),
          )) === null
        ) {
          return fail("hidden-index", "update-index flag clearing failed");
        }
        if (
          hidden.deleted.length &&
          (await gitOut(
            deps.cmd,
            path,
            [...UPDATE_INDEX_FORCE_REMOVE_ARGS],
            aEnv,
            stdinPaths(hidden.deleted),
          )) === null
        ) {
          return fail("hidden-index", "update-index --force-remove failed");
        }
        if (
          hidden.changed.length &&
          (await gitOut(
            deps.cmd,
            path,
            [...UPDATE_INDEX_ADD_ARGS],
            aEnv,
            stdinPaths(hidden.changed),
          )) === null
        ) {
          return fail("hidden-index", "update-index --add failed");
        }
        wTree = (
          await gitOut(deps.cmd, path, ["write-tree"], aEnv)
        )?.trim() ?? "";
        if (!wTree) return fail("hidden-index", "write-tree failed");
      }

      const untrackedOut = await gitOut(deps.cmd, path, [
        "ls-files",
        "-z",
        "-o",
        "--exclude-standard",
      ]);
      if (untrackedOut === null) return fail("untracked", "git ls-files failed");
      const uFiles = new Set(untrackedOut.split("\0").filter(Boolean));
      for (const f of ita) {
        try {
          const st = await lstat(join(path, f));
          if (st.isFile() || st.isSymbolicLink()) uFiles.add(f);
        } catch {
          // an intent-to-add path deleted from disk has no content to save
        }
      }
      let untrackedCommit: string | null = null;
      let untrackedTree: string | null = null;
      if (uFiles.size) {
        const bIndex = join(tmpDir, "index-u");
        if (
          (await gitOut(deps.cmd, path, ["read-tree", "--empty"], {
            GIT_INDEX_FILE: bIndex,
          })) === null
        ) {
          return fail("untracked", "read-tree --empty failed", w);
        }
        const bEnv = { GIT_INDEX_FILE: bIndex };
        if (
          (await gitOut(
            deps.cmd,
            path,
            [...UPDATE_INDEX_ADD_ARGS],
            bEnv,
            stdinPaths([...uFiles].sort()),
          )) === null
        ) {
          return fail("untracked", "update-index --add failed", w);
        }
        untrackedTree = (
          await gitOut(deps.cmd, path, ["write-tree"], bEnv)
        )?.trim() ?? null;
        if (!untrackedTree) return fail("untracked", "write-tree failed", w);
        untrackedCommit = (
          await gitOut(deps.cmd, path, [
            "commit-tree",
            untrackedTree,
            "-m",
            `orchestrator rescue (untracked) ${threadId}`,
          ])
        )?.trim() ?? null;
        if (!untrackedCommit) return fail("untracked", "commit-tree failed", w);
      }

      const headTree = await revParse(path, `${head}^{tree}`);
      const indexTree = await revParse(path, `${indexCommit}^{tree}`);
      if (!headTree || !indexTree) {
        return fail("fingerprint", "tree resolution failed", w);
      }
      const fingerprint: SnapshotFingerprint = {
        head,
        workTree: wTree,
        indexTree,
        untrackedTree,
      };
      const clean =
        wTree === headTree && indexTree === headTree && !untrackedCommit;
      if (clean) {
        return {
          sha: null,
          partial: hiddenUnknown,
          step: hiddenUnknown ? "hidden" : "snapshot",
          error: hiddenUnknown ? "hidden files unproven" : "nothing to save",
          fingerprint: hiddenUnknown ? null : fingerprint,
        };
      }
      const args = [
        "commit-tree",
        wTree,
        "-p",
        head,
        "-p",
        indexCommit,
        ...(untrackedCommit ? ["-p", untrackedCommit] : []),
        "-m",
        `orchestrator rescue ${threadId}`,
      ];
      const sha = (
        await gitOut(deps.cmd, path, args)
      )?.trim() ?? null;
      if (!sha) return fail("commit-tree", "snapshot commit failed", w);
      return {
        sha,
        partial: hiddenUnknown,
        ...(hiddenUnknown
          ? { step: "hidden", error: "hidden files unproven", fingerprint: null }
          : { fingerprint }),
      };
    } finally {
      try {
        rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // temp cleanup is best-effort
      }
    }
  };

  /** §15.2: the fingerprint is built by exactly the same code as the
   * snapshot itself (steps 1–5), just without writing any ref. */
  const snapshotFingerprint = async (
    path: string,
  ): Promise<SnapshotFingerprint | null> =>
    (await buildSnapshot(path, "fingerprint")).fingerprint;

  const rescueCommit = async (
    path: string,
    threadId: string,
  ): Promise<{
    sha: string | null;
    partial: boolean;
    /** §16.4 r29 п.5: the failing step and its error for the
     * «снимок НЕ удался (<шаг>: <ошибка>)» coordinator line. */
    step?: string;
    error?: string;
    fingerprint?: SnapshotFingerprint | null;
  }> => buildSnapshot(path, threadId);

  const RESCUE_PREFIX = "refs/orchestrator/rescue/";
  const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  /** §16.4 r29 п.3: the snapshot number of a thread's rescue ref —
   * `refs/orchestrator/rescue/<id>` counts as 1, `<id>-N` as N; 0 for
   * anything else under the prefix. */
  const rescueN = (base: string, ref: string): number => {
    if (ref === base) return 1;
    const m = new RegExp(`^${escapeRe(base)}-(\\d+)$`).exec(ref);
    return m ? Number(m[1]) : 0;
  };

  /** §16.4 r29 п.3: all saved snapshots of a thread, oldest first —
   * `refs/orchestrator/rescue/<id>` counts as N=1, `<id>-N` as N. */
  const listRescueRefs = async (
    path: string,
    threadId: string,
  ): Promise<string[]> => {
    const out = await gitOut(deps.cmd, path, [
      "for-each-ref",
      "--format=%(refname)",
      RESCUE_PREFIX.replace(/\/$/, ""),
    ]);
    if (!out) return [];
    const base = `${RESCUE_PREFIX}${threadId}`;
    return out
      .split("\n")
      .map((r) => r.trim())
      .filter((r) => rescueN(base, r) > 0)
      .sort((a, b) => rescueN(base, a) - rescueN(base, b));
  };

  /** §15.2: read a snapshot ref's four-component fingerprint. */
  const fingerprintOfRef = async (
    path: string,
    ref: string,
  ): Promise<SnapshotFingerprint | null> => {
    const head = await revParse(path, `${ref}^1`);
    const workTree = await revParse(path, `${ref}^{tree}`);
    const indexTree = await revParse(path, `${ref}^2^{tree}`);
    const untrackedTree = await revParse(path, `${ref}^3^{tree}`);
    if (!head || !workTree || !indexTree) return null;
    return { head, workTree, indexTree, untrackedTree };
  };

  /** §16.4 r34.38: compare all four fingerprint components; unproven
   * sameness counts as different. */
  const sameSnapshot = async (
    path: string,
    a: string,
    b: string,
  ): Promise<boolean> =>
    sameFingerprint(
      await fingerprintOfRef(path, a),
      await fingerprintOfRef(path, b),
    );

  const sameFingerprintAsRef = async (
    path: string,
    fp: SnapshotFingerprint | null,
    ref: string,
  ): Promise<boolean> =>
    sameFingerprint(fp, await fingerprintOfRef(path, ref));

  /**
   * §16.4: `thread.archived` AND `thread.deleted` (r29) for an executor
   * thread — while BB still holds the copy (the ~5-minute window after
   * the first of the two events), a dirty state is committed to
   * `refs/orchestrator/rescue/<thread>` (`-<N>` for a changed repeat
   * snapshot) and the coordinator gets a restore command into a *new*
   * worktree (never the main checkout, where somebody else's work may
   * be in flight). Rescue is unconditional: it does not depend on
   * `janitor.enabled` or a valid config — a user who keeps the janitor
   * off still gets the safety net. Clean copies and non-executor
   * threads are no-ops; the janitor never deletes refs under
   * `refs/orchestrator/`.
   *
   * r29 п.2: the env phase is NOT checked (a still-active turn keeps
   * `phase=active` although BB retires the copy); silence only when
   * another LIVE thread shares the env — BB keeps a shared env. An
   * unproven thread list means rescue, a gone copy/env means silence
   * (journal only). r29 п.3: a snapshot identical to the latest saved
   * one writes no ref and sends no line. r29 п.4: the ref is created
   * atomically (`update-ref <ref> <sha> ""`), and rescues of one
   * thread are serialized by an in-plugin queue.
   */
  /**
   * §16.4/§15 r33.7: исход спасения — нужен автоочистке копий задачи
   * (`taskCleanup`), чтобы решить, убирать ли копию дальше: «failed»
   * копия остаётся нетронутой (ADR-0024 п.2), прочее — продолжить.
   */
  type RescueOutcome =
    | "skipped" // вне области/копии уже нет — спасать нечего
    | "clean" // спасать нечего — копия чистая
    | "unchanged" // то же состояние уже сохранено
    | "saved" // ref записан
    | "failed"; // снимок или запись ref не удались — копия остаётся

  const rescueOnGone = async (
    thread: {
      id: string;
      environmentId?: string | null;
      parentThreadId?: string | null;
      sourceThreadId?: string | null;
      originPluginId?: string | null;
    },
    cause: "archived" | "deleted",
    /**
     * §15 (r33.7): автоочистка сама убирает среду целиком — проверка
     * «другой живой тред среды» не применяется (живые треды этой же
     * среды архивируются тем же проходом, копия уходит в любом случае).
     */
    opts?: { assumeEnvEnds?: boolean },
  ): Promise<RescueOutcome> => {
    const reasonWord =
      cause === "deleted"
        ? t("jn.reasonDeleted")
        : t("jn.reasonArchived");
    // Scope check when the event carries the fields; absent fields mean
    // «unknown» — rescuing a dirty copy is harmless, so proceed.
    const fieldsKnown =
      thread.originPluginId !== undefined ||
      thread.parentThreadId !== undefined ||
      thread.sourceThreadId !== undefined;
    const worker =
      // §4 r30 д: own-spawn executors carry `orchestrator`.
      thread.originPluginId === "tasks" ||
      thread.originPluginId === "orchestrator" ||
      !!thread.parentThreadId ||
      !!thread.sourceThreadId;
    if (fieldsKnown && !worker) return "skipped";
    const envId = thread.environmentId;
    if (!envId) return "skipped";
    const env = await showEnvironment(envId);
    const path = env?.path;
    if (!path || !existsSync(path)) {
      // §16.4 r29 п.2: the copy/env is already gone (BB retired it
      // after an earlier archive) — silence, journal only.
      log.info?.(
        `orchestrator janitor: rescue ${thread.id} (${cause}): ` +
          `env ${envId} copy already gone`,
      );
      return "skipped";
    }
    const statusText = await gitOut(deps.cmd, path, [
      "status",
      "--porcelain",
      "--untracked-files=all",
      "--ignore-submodules=none",
    ]);
    if (statusText === null) return "failed";
    // §15 п.3 (PLUG-202): a copy whose only changes hide behind
    // `skip-worktree`/`assume-unchanged` looks clean to `git status`
    // but still holds work — rescue it the same way.
    if (!statusText.trim()) {
      const hidden = await hiddenChangedFiles(path);
      if (!hidden || (!hidden.changed.length && !hidden.deleted.length)) return "clean";
    }
    // §16.4 r29 п.2: another LIVE thread of the same env (not
    // archived, not deleted, not the event's own) keeps the env — BB
    // does not retire a shared copy, so nothing is at risk. The same
    // env-thread list the janitor itself uses; an unproven list means
    // rescue rather than silence.
    // §16.4 r29 п.2: «живой» only when the DTO proves it — a missing
    // `archivedAt` cannot prove «не в архиве» (нет поля → спасать,
    // ревью PLUG-240). `deletedAt` absent is the norm — deleted
    // threads are excluded from the list server-side; only a set one
    // disqualifies.
    const liveThread = (t: ThreadDto) =>
      t.archivedAt === null && !t.deletedAt;
    const threadsNow = await listThreads();
    if (
      !opts?.assumeEnvEnds &&
      threadsNow !== null &&
      threadsNow.some(
        (t) =>
          t.environmentId === envId &&
          t.id !== thread.id &&
          liveThread(t),
      )
    ) {
      return "skipped";
    }
    const coordinator =
      deps.store.byThreadId(thread.id)?.coordinator_thread_id ??
      thread.parentThreadId ??
      null;
    // §16.4 r29 п.6: the coordinator may be deleted by the same
    // cascade (r27 makes executors its children) — a proven-absent
    // coordinator or a failed send lands in the plugin journal (warn)
    // and the rescue table, so saved work is never lost silently.
    const coordDetached = () => coordinator !== null && deps.store.isRoleDetached(coordinator);
    const coordGone =
      coordDetached() || (
      coordinator !== null &&
      threadsNow !== null &&
      !threadsNow.some((t) => t.id === coordinator && liveThread(t)));
    let sendError: string | null = null;
    const sendLine = async (text: string): Promise<boolean> => {
      if (!coordinator || coordDetached()) return false;
      try {
        await deps.threads.send({
          threadId: coordinator,
          mode: "queue-if-active",
          input: [{ type: "text", text, mentions: [] }],
        });
        return true;
      } catch (e) {
        sendError = message(e);
        return false;
      }
    };
    const record = (r: {
      ref: string | null;
      repoRoot: string | null;
      notified: boolean;
      error?: string | null;
    }) => {
      const detached = coordDetached();
      if (detached) log.warn?.(`orchestrator janitor: rescue ${thread.id}: coordinator-detached`);
      try {
        deps.janitor.addRescue(
          {
            threadId: thread.id,
            ref: r.ref,
            repoRoot: r.repoRoot,
            // §7: the ledger `reason` is a machine contract
            // («заархивирован|удалён») — never the translated word.
            reason: cause === "deleted" ? "удалён" : "заархивирован",
            notified: r.notified && !detached,
            error: detached ? "coordinator-detached" : r.error ?? null,
          },
          now(),
        );
      } catch (e) {
        log.warn?.(
          `orchestrator janitor: rescue record ${thread.id}: ${message(e)}`,
        );
      }
      if (!r.notified && !detached) {
        log.warn?.(
          `orchestrator janitor: rescue ${thread.id}: ` +
            t("jn.rescueNotDelivered", {
              id: thread.id,
              reason:
                coordinator === null
                  ? t("jn.coordUnknown")
                  : coordGone
                    ? t("jn.coordDeleted", { id: coordinator })
                    : t("jn.lineNotDelivered", { id: coordinator }),
              err:
                coordinator !== null && !coordGone && sendError
                  ? ` (${sendError})`
                  : "",
              ref: r.ref ?? t("jn.snapFailed"),
              path,
            }),
        );
      }
    };
    const common = (
      await gitOut(deps.cmd, path, ["rev-parse", "--git-common-dir"])
    )?.trim();
    const commonDir = common
      ? isAbsolute(common)
        ? common
        : join(path, common)
      : path;
    const repoRoot =
      basename(commonDir) === ".git" ? dirname(commonDir) : commonDir;
    // POSIX single-quoting — the hint is a copy-paste shell command and
    // a repo path may contain spaces (PLUG-204).
    const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
    const failLine = (step: string, error: string) =>
      t("jn.failLine", {
        id: thread.id,
        reason: reasonWord,
        step,
        error,
        path,
      });
    const snap = await rescueCommit(path, thread.id);
    if (!snap.sha) {
      if (!snap.partial && snap.error === "nothing to save") return "clean";
      const step = snap.step ?? "snapshot";
      const error = snap.error ?? "unknown";
      const delivered = await sendLine(failLine(step, error));
      record({
        ref: null,
        repoRoot,
        notified: delivered && !coordGone,
        error: `${step}: ${error}`,
      });
      return "failed";
    }
    const refBase = `${RESCUE_PREFIX}${thread.id}`;
    const existing = await listRescueRefs(path, thread.id);
    // §16.4 r34.38: compare against EVERY snapshot ref of the thread,
    // not only the highest N — the janitor's silent superseded snapshot
    // may sit below later unrelated snapshots.
    let unchangedRef: string | null = null;
    for (const candidateRef of existing) {
      if (await sameSnapshot(path, snap.sha, candidateRef)) {
        unchangedRef = candidateRef;
        break;
      }
    }
    if (unchangedRef) {
      // Same content already saved — no ref, no ledger row, no line.
      log.info?.(
        `orchestrator janitor: rescue ${thread.id}: ` +
          `snapshot unchanged — already saved at ${unchangedRef}`,
      );
      return "unchanged";
    }
    // §16.4 r29 п.4: atomic create — `update-ref <ref> <sha> ""`
    // writes only when the ref is absent; a lost race (or a stale
    // candidate from listRescueRefs) is not a failure: compare with
    // the occupying ref, identical → done, different → try N+1.
    // §16.4 r29 п.3: the new ref is <id>-<maxN+1>, never a filled
    // hole (ревью PLUG-240) — a freed number reused later would
    // sit below the newest snapshot the п.3 comparison runs against.
    const maxN = existing.reduce(
      (m, r) => Math.max(m, rescueN(refBase, r)),
      0,
    );
    let n = maxN === 0 ? 1 : maxN + 1;
    let candidate = maxN === 0 ? refBase : `${refBase}-${maxN + 1}`;
    let ref: string | null = null;
    let updateErr: string | null = null;
    for (let attempt = 0; attempt < 64; attempt++) {
      const r = await gitRes(deps.cmd, path, [
        "update-ref",
        candidate,
        snap.sha,
        "",
      ]);
      if (r.code === 0) {
        ref = candidate;
        break;
      }
      const occupied = (
        await gitOut(deps.cmd, path, [
          "rev-parse",
          "--verify",
          "--quiet",
          candidate,
        ])
      )?.trim();
      if (!occupied) {
        updateErr = r.stderr.trim() || `exit ${r.code}`;
        break;
      }
      if (await sameSnapshot(path, snap.sha, candidate)) {
        log.info?.(
          `orchestrator janitor: rescue ${thread.id}: ` +
            `snapshot unchanged — already saved at ${candidate}`,
        );
        return "unchanged";
      }
      candidate = `${refBase}-${++n}`;
    }
    if (!ref) {
      const error = updateErr ?? "no free ref name";
      const delivered = await sendLine(failLine("update-ref", error));
      record({
        ref: null,
        repoRoot,
        notified: delivered && !coordGone,
        error: `update-ref: ${error}`,
      });
      return "failed";
    }
    // §16.4 r29 п.3: a repeat snapshot restores into its own
    // `<repo>-rescue-<id>-<N>` directory so it cannot collide with an
    // already-restored first snapshot.
    const suffix = ref === refBase ? "" : ref.slice(refBase.length);
    const rescueDir = join(
      dirname(repoRoot),
      `${basename(repoRoot)}-rescue-${thread.id}${suffix}`,
    );
    const delivered = await sendLine(
      t("jn.rescueLine", {
        id: thread.id,
        reason: reasonWord,
        partial: snap.partial ? t("jn.partialSuffix") : "",
        ref,
        repo: q(repoRoot),
        dir: q(rescueDir),
      }),
    );
    record({ ref, repoRoot, notified: delivered && !coordGone });
    return "saved";
  };

  /** §16.4 r29 п.4: rescue calls for one thread run one at a time —
   * a cascade (archive → delete, coordinator + children deleted
   * together) cannot interleave two snapshots of the same copy. */
  const rescueQueue = new Map<string, Promise<void>>();
  const onThreadGone = (
    thread: {
      id: string;
      environmentId?: string | null;
      parentThreadId?: string | null;
      sourceThreadId?: string | null;
      originPluginId?: string | null;
    },
    cause: "archived" | "deleted",
  ): Promise<void> => {
    const prev = rescueQueue.get(thread.id) ?? Promise.resolve();
    const next = prev
      .then(async () => {
        await rescueOnGone(thread, cause);
      })
      .catch((e) =>
        log.warn?.(
          `orchestrator janitor: rescue ${thread.id}: ${message(e)}`,
        ),
      );
    rescueQueue.set(thread.id, next);
    return next.finally(() => {
      if (rescueQueue.get(thread.id) === next) {
        rescueQueue.delete(thread.id);
      }
    });
  };
  const onThreadArchived = (thread: {
    id: string;
    environmentId?: string | null;
    parentThreadId?: string | null;
    sourceThreadId?: string | null;
    originPluginId?: string | null;
  }) => onThreadGone(thread, "archived");
  const onThreadDeleted = (thread: {
    id: string;
    environmentId?: string | null;
    parentThreadId?: string | null;
    sourceThreadId?: string | null;
    originPluginId?: string | null;
  }) => onThreadGone(thread, "deleted");

  /**
   * §15 (r33.7, ADR-0024 п.2) + release §2 п.2: автоочистка копий и
   * веток задачи после того, как шаги 6–7 выкладки подтвердили
   * `published_sha` на `origin/<target>`. Работает и при выключенном
   * уборщике — это часть конвейера выкладки, не фонового прогона.
   *
   * Гарантии «ничего не теряется»: (1) гейт повторяет fetch +
   * `merge-base --is-ancestor` сам — сбой сети блокирует всю очистку;
   * (2) грязная копия спасается в `refs/orchestrator/rescue/*` до
   * архива, сбой спасения — копия нетронута; (3) `tip_sha` каждой
   * удаляемой ветки (и копии) пишется в `janitor_items` и журнал до
   * удаления; (4) живой процесс, активный тред/делегирование или
   * сирота reflog вне вершин копии копию/ветку сохраняют — остатки
   * уходят в `kept`, который пост-проверка рапортует координатору.
   */
  const taskCleanup = async (
    args: TaskCleanupArgs,
  ): Promise<TaskCleanupSummary> => {
    const summary: TaskCleanupSummary = {
      envsRemoved: 0,
      branchesRemoved: 0,
      threadsArchived: 0,
      rescued: 0,
      kept: [],
    };
    const at = now();
    // release r11.39 п.7: этапы — отрезки между отметками одних часов,
    // поэтому их сумма не больше длительности прохода.
    const stats: TaskCleanupStats = {
      copies: 0,
      maxCopyMs: 0,
      stagesMs: {
        checks: 0,
        threadList: 0,
        rescue: 0,
        archive: 0,
        envCleanup: 0,
        branches: 0,
      },
    };
    summary.stats = stats;
    let stage: TaskCleanupStage = "checks";
    let stageAt = at;
    const enterStage = (next: TaskCleanupStage): void => {
      const n = now();
      stats.stagesMs[stage] += Math.max(0, n - stageAt);
      stageAt = n;
      stage = next;
    };
    const inStage = async <R>(
      next: TaskCleanupStage,
      run: () => Promise<R>,
    ): Promise<R> => {
      const prev = stage;
      enterStage(next);
      try {
        return await run();
      } finally {
        enterStage(prev);
      }
    };
    try {
      return await taskCleanupPass(args, summary, at, stats, enterStage, inStage);
    } finally {
      enterStage(stage);
    }
  };

  const taskCleanupPass = async (
    args: TaskCleanupArgs,
    summary: TaskCleanupSummary,
    at: number,
    stats: TaskCleanupStats,
    enterStage: (next: TaskCleanupStage) => void,
    inStage: <R>(next: TaskCleanupStage, run: () => Promise<R>) => Promise<R>,
  ): Promise<TaskCleanupSummary> => {
    const shouldStop = () => args.shouldStop?.() === true;
    // Гейт 1: fetch + 100%-е подтверждение на origin/<цель>.
    const fetchRes = await deps.cmd.run(
      "git",
      ["-C", args.repoPath, "fetch", "origin"],
      { timeoutMs: 180_000 },
    );
    if (fetchRes.exitCode !== 0) {
      summary.blocked = "fetch-failed";
      return summary;
    }
    const targetRef = `origin/${args.targetBranch}`;
    const confirmed = await gitOk(deps.cmd, args.repoPath, [
      "merge-base",
      "--is-ancestor",
      args.publishedSha,
      targetRef,
    ]);
    if (!confirmed) {
      summary.blocked = "not-confirmed";
      return summary;
    }
    const common = (
      await gitOut(deps.cmd, args.repoPath, [
        "rev-parse",
        "--git-common-dir",
      ])
    )?.trim();
    if (!common) {
      summary.blocked = "no-repo";
      return summary;
    }
    const commonDir = isAbsolute(common)
      ? common
      : join(args.repoPath, common);
    // Каталог для гит-операций фазы веток: `repoPath` — сама копия
    // выкладки — может уйти при `environment cleanup`, поэтому ветки
    // крутим из основного worktree (первый в `worktree list`), который
    // переживает очистку.
    const mainWorktree = (
      await gitOut(deps.cmd, args.repoPath, [
        "worktree",
        "list",
        "--porcelain",
      ])
    )
      ?.split("\n")
      .find((l) => l.startsWith("worktree "))
      ?.slice("worktree ".length)
      .trim();
    const branchCwd = mainWorktree ?? args.repoPath;
    const targets = [targetRef];
    const keepEnv = (id: string, reason: string) =>
      summary.kept.push({ kind: "env", id, reason });
    const keepBranch = (name: string, reason: string) =>
      summary.kept.push({ kind: "branch", id: name, reason });

    // Делегирования задачи → их среды и ветки.
    // §6.3 п.4 (PLUG-486): удалённые делегирования не добавляются в локальный
    // обход `envIds`/`existsSync(path)` (их каноническая ветка остаётся в `branchSet`).
    let delegations = deps.store.delegationsByTask(args.taskKey);
    const envIds = new Set<string>();
    const branchSet = new Set<string>();
    for (const d of delegations) {
      const isRemote = d.remote_host_id != null || d.remote_epoch != null;
      if (!isRemote && d.result_env_id) envIds.add(d.result_env_id);
      if (d.result_branch) branchSet.add(d.result_branch);
      // §8.2 п.1 (PLUG-487, Б3): clean up inactive remote delegations on task close
      // (strictly skipping active `running`/`dispatching` rows); offline/failed
      // workers are idempotently enqueued into `remote_cleanup_queue`.
      if (
        d.remote_host_id &&
        d.remote_epoch &&
        d.status !== "running" &&
        d.status !== "dispatching"
      ) {
        const repoKey = sha256Hex(`${d.project_id ?? ""}:${branchCwd}`);
        await cleanupRemoteDelegationOrEnqueue({
          store: deps.store,
          workerPoolHealth: deps.workerPoolHealth ?? null,
          hostId: d.remote_host_id,
          nodeId: d.remote_node_id,
          repoKey,
          delegationId: d.id,
          epoch: d.remote_epoch,
          worktreePath: d.remote_workspace_path ?? "",
          branch: d.result_branch ?? null,
          now: at,
          recordEvent: (kind, payload) =>
            deps.store.recordTaskEvent(kind, payload, at),
          log,
        });
      }
    }
    // Один список тредов на очистку: fallback «тред → среда» для старых
    // делегирований без result_env_id и проверка живых тредов среды.
    const threadsAll = await inStage("threadList", listThreads);
    if (threadsAll !== null) {
      const byId = new Map(threadsAll.map((x) => [x.id, x]));
      for (const d of delegations) {
        if (d.remote_host_id != null || d.remote_epoch != null) continue;
        if (!d.result_env_id && d.thread_id) {
          const eid = byId.get(d.thread_id)?.environmentId;
          if (eid) envIds.add(eid);
        }
      }
    }
    const liveThread = (x: ThreadDto) => !x.archivedAt && !x.deletedAt;
    const cascadeThreadsForEnv = (
      roots: ThreadDto[],
      all: ThreadDto[],
    ): ThreadDto[] => {
      const childrenOf = new Map<string, ThreadDto[]>();
      for (const t of all) {
        for (const p of [t.parentThreadId, t.sourceThreadId]) {
          if (!p) continue;
          const list = childrenOf.get(p) ?? [];
          list.push(t);
          childrenOf.set(p, list);
        }
      }
      const seen = new Set<string>();
      const out: ThreadDto[] = [];
      const queue = [...roots];
      for (const r of roots) seen.add(r.id);
      while (queue.length) {
        const cur = queue.shift()!;
        out.push(cur);
        for (const c of childrenOf.get(cur.id) ?? []) {
          if (!seen.has(c.id)) {
            seen.add(c.id);
            queue.push(c);
          }
        }
      }
      return out;
    };
    const taskVisibilityBlocked = (list: ThreadDto[]): string | null => {
      for (const x of list) {
        if (x.archivedAt != null || x.deletedAt != null) continue;
        if (x.visibility === "hidden") continue;
        if (x.visibility === "visible") return "visible-thread";
        return "visibility-unknown";
      }
      return null;
    };

    /** Разбор одной копии: убрать либо оставить с причиной. */
    const cleanCopy = async (
      envId: string,
      env: EnvDto,
      path: string,
    ): Promise<void> => {
      if (!existsSync(path)) return; // ушла, пока разбирали предыдущие
      // release r11.39 п.6: срок копии. Проверяется между шагами, а
      // каждая команда получает меньшее из своего срока и остатка.
      const startedAt = now();
      const left = () => COPY_CLEANUP_MAX_MS - (now() - startedAt);
      const expired = () => left() <= 0;
      const outOfTime: BbCliResult = {
        exitCode: 1,
        stdout: "",
        stderr: "copy cleanup time limit",
        timedOut: true,
      };
      const cmd: CmdRunner = {
        run: async (file, argv, o) =>
          expired()
            ? outOfTime
            : deps.cmd.run(file, argv, {
                ...o,
                timeoutMs: Math.min(o?.timeoutMs ?? GIT_TIMEOUT_MS, left()),
              }),
        ...(typeof deps.cmd.pipe === "function"
          ? {
              pipe: async (source, sinks, o) =>
                expired()
                  ? {
                      ok: false,
                      source: outOfTime,
                      sinks: sinks.map(() => outOfTime),
                      timedOut: true,
                    }
                  : deps.cmd.pipe!(source, sinks, {
                      ...o,
                      timeoutMs: Math.min(
                        o?.timeoutMs ?? GIT_TIMEOUT_MS,
                        left(),
                      ),
                    }),
            }
          : {}),
      };
      const bbCli: BbCli = {
        run: async (argv, o) =>
          expired()
            ? outOfTime
            : deps.bbCli.run(argv, {
                ...o,
                timeoutMs: Math.min(o?.timeoutMs ?? BB_CLI_TIMEOUT_MS, left()),
              }),
      };
      const keepCopy = (reason: string): void => {
        keepEnv(
          envId,
          expired() && COPY_UNPROVEN_REASONS.has(reason)
            ? "cleanup-timeout"
            : reason,
        );
      };
      // §16.9 (r34.8): the coordinator integration copy is never a
      // task-cleanup candidate — post-release cleanup keeps it.
      const coordEnv = deps.worktrees?.byEnv(envId);
      if (coordEnv && coordEnv.state !== "removed") {
        keepCopy("coordinator-live");
        return;
      }
      const envBranch = env?.branchName?.trim() || null;
      if (envBranch) branchSet.add(envBranch);
      if (threadsAll === null) {
        keepCopy("threads-unknown");
        return;
      }
      const envThreads = threadsAll.filter(
        (x) => x.environmentId === envId && liveThread(x),
      );
      const visBlocked = taskVisibilityBlocked(
        cascadeThreadsForEnv(envThreads, threadsAll),
      );
      if (visBlocked) {
        keepCopy(visBlocked);
        return;
      }
      // §16.9 п.1: a live coordinator-role thread protects its env and
      // branch even before a binding is registered (an executor
      // promoted to coordinator keeps its env until a dedicated
      // Worktree is created — §13.5 п.2).
      if (
        envThreads.some(
          (x) => deps.store.threadRole(x.id)?.role === "orchestrator",
        )
      ) {
        keepCopy("coordinator-live");
        if (envBranch) keepBranch(envBranch, "coordinator-live");
        return;
      }
      const activeDelegation = delegations.some(
        (d) =>
          (d.status === "dispatching" || d.status === "running") &&
          (d.result_env_id === envId ||
            envThreads.some((x) => x.id === d.thread_id)),
      );
      if (activeDelegation) {
        keepCopy("delegation-active");
        return;
      }
      const busy = envThreads.find(
        (x) =>
          !QUIESCENT_THREAD_STATUSES.has(x.status ?? "") ||
          x.queuedWork !== "none",
      );
      if (busy) {
        keepCopy("threads-active");
        return;
      }
      let pending = false;
      for (const x of envThreads) {
        const p =
          typeof x.hasPendingInteraction === "boolean"
            ? x.hasPendingInteraction
            : await hasPendingInteraction(x.id, bbCli);
        if (p) {
          pending = true;
          break;
        }
      }
      if (pending) {
        keepCopy("interactions-pending");
        return;
      }
      if (expired()) return keepCopy("cleanup-timeout");
      const proc = await hasProcessIn(path, { fresh: true });
      if (proc !== false) {
        keepCopy(proc === null ? "process-unknown" : "process-inside");
        return;
      }
      if (expired()) return keepCopy("cleanup-timeout");

      // Грязная копия — спасение до архива; сбой → копия нетронута.
      const statusText = await gitOut(cmd, path, [
        "status",
        "--porcelain",
        "--untracked-files=all",
        "--ignore-submodules=none",
      ]);
      if (statusText === null) {
        keepCopy("status-failed");
        return;
      }
      let dirty = statusText.trim().length > 0;
      if (!dirty) {
        // An unproven hidden-files check cannot call the copy clean —
        // it is kept, not archived (§15.2 «hidden-unknown»).
        const hidden = await hiddenChangedFiles(path, cmd);
        if (!hidden) {
          keepCopy("hidden-unknown");
          return;
        }
        dirty = hidden.changed.length > 0 || hidden.deleted.length > 0;
      }
      if (expired()) return keepCopy("cleanup-timeout");
      if (dirty) {
        const threadRef =
          delegations.find(
            (d) =>
              d.result_env_id === envId ||
              envThreads.some((x) => x.id === d.thread_id),
          )?.thread_id ??
          envThreads[0]?.id ??
          `env-${envId}`;
        // Спасение сроком копии не обрывается: полный снимок важнее.
        const outcome = await inStage("rescue", () => rescueOnGone(
          {
            id: threadRef,
            environmentId: envId,
            originPluginId: "orchestrator",
          },
          "archived",
          { assumeEnvEnds: true },
        ));
        if (outcome === "saved" || outcome === "unchanged") {
          summary.rescued += 1;
        } else if (outcome === "failed") {
          keepCopy("rescue-failed");
          return;
        }
        // «clean» — гонка с нашей проверкой: чистая копия идёт дальше.
        if (expired()) return keepCopy("cleanup-timeout");
      }

      // Сироты reflog вне вершин копии — по правилу «ничего не
      // теряется»: коммиты, достижимые из HEAD/ветки, покрыты
      // публикацией (вершина уходит в tip_sha), прочие проверяются.
      const headSha = (
        await gitOut(cmd, path, ["rev-parse", "--verify", "HEAD"])
      )?.trim();
      const ownBranch = (
        await gitOut(cmd, path, ["branch", "--show-current"])
      )?.trim();
      const tipSha = envBranch
        ? (
            await gitOut(cmd, path, [
              "rev-parse",
              "--verify",
              "--quiet",
              `refs/heads/${envBranch}`,
            ])
          )?.trim() || null
        : null;
      const coveredTips = [headSha, tipSha].filter(
        (x): x is string => !!x,
      );
      const refs: string[] = [];
      if (headSha) refs.push("HEAD");
      for (const b of [envBranch, ownBranch]) {
        if (!b) continue;
        const ref = `refs/heads/${b}`;
        if (refs.includes(ref)) continue;
        if (
          await gitOk(cmd, path, [
            "rev-parse",
            "--verify",
            "--quiet",
            ref,
          ])
        ) {
          refs.push(ref);
        }
      }
      const safe = refs.length
        ? await reflogPositionsSafe(
            path,
            refs,
            path,
            targets,
            [],
            coveredTips,
            cmd,
          )
        : "unknown";
      if (safe !== "ok") {
        keepCopy(
          safe === "lost" && !expired()
            ? "unpushed-commits"
            : "unpushed-unknown",
        );
        return;
      }
      if (expired()) return keepCopy("cleanup-timeout");

      // Вершины — в журнал и базу ДО архива (сбой ниже оставляет SHA).
      const tip = tipSha ?? headSha ?? null;
      log.info?.(
        `orchestrator janitor: removing copy ` +
          `${commonDir}:${envBranch ?? "-"} at ${tip ?? "-"} ` +
          `head ${headSha ?? "-"} (task ${args.taskKey} published)`,
      );
      deps.janitor.upsertItem(
        envId,
        {
          projectId: env?.projectId ?? null,
          path,
          branch: envBranch,
          threadId: envThreads[0]?.id ?? null,
          state: "kept",
          reason: "removing",
          tipSha: tip,
        },
        at,
      );
      // §15.2 п.1/§22 п.5: every archive call gets its own fresh gate —
      // a thread may become visible, active, delegated or gain a pending
      // interaction while the previous archive is running. Children go
      // before parents; a late refusal rolls the whole series back.
      const done: string[] = [];
      const doneSet = new Set<string>();
      let rollbackThreads: ThreadDto[] | null = null;
      const rollbackArchived = async () => {
        const rolledBack = (u: string) => {
          doneSet.delete(u);
          summary.threadsArchived -= 1;
        };
        for (const u of [...done].reverse()) {
          const seen = rollbackThreads?.find((x) => x.id === u);
          if (seen && seen.archivedAt == null) {
            rolledBack(u);
            continue;
          }
          const back = await deps.bbCli.run(["thread", "unarchive", u]);
          if (back.exitCode !== 0) {
            log.warn?.(
              `orchestrator janitor: unarchive ${u} failed: ` +
                (back.stderr.trim() || `exit ${back.exitCode}`),
            );
          } else {
            rolledBack(u);
          }
        }
      };
      let archiveBlock: string | null = null;
      // Архив, оборванный сроком: тред мог успеть уйти в архив.
      let archiveCut: string | null = null;
      // По последнему списку живых тредов в среде больше нет.
      let lastArchived = false;
      for (;;) {
        // Чтение списка через SDK своего срока не имеет — ждём не дольше
        // остатка. Копия уже без живых тредов убирается всегда, поэтому
        // подтверждающее чтение срок копии не отменяет.
        const freshThreads = await inStage("threadList", () =>
          waitAtMost(
            listThreads(),
            lastArchived ? Math.max(left(), COPY_REMOVE_MIN_MS) : left(),
          ),
        );
        rollbackThreads = freshThreads === "timeout" ? null : freshThreads;
        if (freshThreads === "timeout") {
          archiveBlock = "cleanup-timeout";
          break;
        }
        if (freshThreads === null) {
          archiveBlock = "threads-unknown";
          break;
        }
        const remaining = freshThreads.filter(
          (x) => x.environmentId === envId && liveThread(x),
        );
        if (remaining.length === 0) break;
        if (expired()) {
          archiveBlock = "cleanup-timeout";
          break;
        }
        const cascade = cascadeThreadsForEnv(remaining, freshThreads);
        const liveCascade = cascade.filter(liveThread);
        const visBlocked = taskVisibilityBlocked(cascade);
        if (visBlocked) {
          archiveBlock = visBlocked;
          break;
        }
        const coordBinding = deps.worktrees?.byEnv(envId);
        if (
          (coordBinding && coordBinding.state !== "removed") ||
          liveCascade.some(
            (x) => deps.store.threadRole(x.id)?.role === "orchestrator",
          )
        ) {
          archiveBlock = "coordinator-live";
          break;
        }
        const liveCascadeIds = new Set(liveCascade.map((x) => x.id));
        const activeDelegation = deps.store
          .listActive()
          .some(
            (d) =>
              d.result_env_id === envId ||
              (d.thread_id != null && liveCascadeIds.has(d.thread_id)),
          );
        if (activeDelegation) {
          archiveBlock = "delegation-active";
          break;
        }
        const busy = liveCascade.some(
          (x) =>
            !QUIESCENT_THREAD_STATUSES.has(x.status ?? "") ||
            x.queuedWork !== "none",
        );
        if (busy) {
          archiveBlock = "threads-active";
          break;
        }
        let pending = false;
        for (const x of liveCascade) {
          const p =
            typeof x.hasPendingInteraction === "boolean"
              ? x.hasPendingInteraction
              : await hasPendingInteraction(x.id, bbCli);
          if (p) {
            pending = true;
            break;
          }
        }
        if (pending) {
          archiveBlock = "interactions-pending";
          break;
        }
        if (liveCascade.some((x) => doneSet.has(x.id))) {
          archiveBlock = "cascade-changed";
          break;
        }

        const cascadeIds = new Set(cascade.map((x) => x.id));
        const childrenOf = new Map<string, ThreadDto[]>();
        for (const x of cascade) {
          for (const p of [x.parentThreadId, x.sourceThreadId]) {
            if (!p || !cascadeIds.has(p)) continue;
            const list = childrenOf.get(p) ?? [];
            list.push(x);
            childrenOf.set(p, list);
          }
        }
        const ordered: ThreadDto[] = [];
        const visited = new Set<string>();
        const visiting = new Set<string>();
        const visit = (x: ThreadDto) => {
          if (visited.has(x.id) || visiting.has(x.id)) return;
          visiting.add(x.id);
          for (const child of childrenOf.get(x.id) ?? []) visit(child);
          visiting.delete(x.id);
          visited.add(x.id);
          ordered.push(x);
        };
        for (const x of cascade) visit(x);
        const next = ordered.find(
          (x) => x.environmentId === envId && liveThread(x),
        );
        if (!next) break;
        if (expired()) {
          archiveBlock = "cleanup-timeout";
          break;
        }
        const res = await inStage("archive", () =>
          bbCli.run(["thread", "archive", next.id]),
        );
        if (res.exitCode !== 0) {
          archiveBlock = "archive-failed";
          if (res.timedOut) archiveCut = next.id;
          break;
        }
        lastArchived = !remaining.some(
          (x) => x.id !== next.id && !doneSet.has(x.id),
        );
        done.push(next.id);
        doneSet.add(next.id);
        summary.threadsArchived += 1;
      }
      if (archiveBlock) {
        // Причина — до отката: он сроком копии не ограничен и сам его тратит.
        keepCopy(archiveBlock);
        await inStage("archive", async () => {
          if (archiveCut) {
            await deps.bbCli.run(["thread", "unarchive", archiveCut]);
          }
          await rollbackArchived();
        });
        return;
      }
      const clean = await inStage("envCleanup", () =>
        deps.bbCli.run(["environment", "cleanup", envId], {
          timeoutMs: COPY_REMOVE_MIN_MS,
        }),
      );
      // Не уложилась — верим диску: удаление могло закончиться в BB. Без
      // отката: оно могло и продолжиться.
      if (clean.timedOut && existsSync(path)) {
        keepCopy("cleanup-timeout");
        return;
      }
      if (clean.exitCode !== 0 && !clean.timedOut) {
        keepCopy("cleanup-failed");
        log.warn?.(
          `orchestrator janitor: environment cleanup ${envId} ` +
            `failed: ${clean.stderr.trim() || `exit ${clean.exitCode}`}`,
        );
        return;
      }
      summary.envsRemoved += 1;
      log.info?.(
        `orchestrator janitor: removed copy ` +
          `${commonDir}:${envBranch ?? "-"} at ${tip} ` +
          `(task ${args.taskKey})`,
      );
      deps.janitor.upsertItem(
        envId,
        {
          projectId: env?.projectId ?? null,
          path,
          branch: envBranch,
          threadId: envThreads[0]?.id ?? null,
          state: "removed",
          reason: "removed",
          removedAt: at,
          tipSha: tip,
        },
        at,
      );
    };

    // release r11.39 п.5: сначала подсчёт — «N из M» считает только среды
    // с каталогом на диске.
    const copies: { envId: string; env: EnvDto; path: string }[] = [];
    for (const envId of envIds) {
      const env = await showEnvironment(envId);
      const path = env?.path ?? null;
      if (!env || !path || !existsSync(path)) continue; // копии уже нет
      copies.push({ envId, env, path });
    }
    stats.copies = copies.length;
    args.onProgress?.(0, copies.length);
    let processed = 0;
    for (const { envId, env, path } of copies) {
      if (shouldStop()) {
        summary.stopped = true;
        return summary;
      }
      // Координатор уже знает о выкладке и мог раздать доработку.
      delegations = deps.store.delegationsByTask(args.taskKey);
      const copyAt = now();
      try {
        await cleanCopy(envId, env, path);
      } finally {
        stats.maxCopyMs = Math.max(stats.maxCopyMs, now() - copyAt);
      }
      processed += 1;
      args.onProgress?.(processed, copies.length);
    }
    if (shouldStop()) {
      summary.stopped = true;
      return summary;
    }
    enterStage("branches");

    // Ветки задачи: записанные за делегированиями/средами плюс
    // `bb/<task>-*` — только локальные, tip фиксируется до удаления.
    const keyPrefix = `${BRANCH_PREFIX}${args.taskKey.toLowerCase()}-`;
    const allBranches = await gitOut(deps.cmd, branchCwd, [
      "for-each-ref",
      "--format=%(refname:short)",
      "refs/heads/",
    ]);
    for (const b of (allBranches ?? "")
      .split("\n")
      .map((x) => x.trim())
      .filter(Boolean)) {
      if (b.startsWith(keyPrefix)) branchSet.add(b);
    }
    // Свежий worktree list — ветка, открытая в оставшейся копии, не
    // удаляется (своя копия к этому моменту уже убрана или оставлена).
    const wtl = await gitOut(deps.cmd, branchCwd, [
      "worktree",
      "list",
      "--porcelain",
    ]);
    const openBranches =
      wtl === null
        ? null
        : new Set(
            parseWorktreeList(wtl)
              .worktrees.filter((w) => !w.prunable && existsSync(w.path))
              .map((w) => w.branch)
              .filter((b): b is string => !!b),
          );
    // §7/§16.9: coordinator-bound branches are unconditionally kept.
    const coordBranches =
      deps.worktrees?.protectedBranches() ?? new Set<string>();
    for (const branch of branchSet) {
      if (shouldStop()) {
        summary.stopped = true;
        return summary;
      }
      if (coordBranches.has(branch)) {
        keepBranch(branch, "coordinator-live");
        continue;
      }
      if (!branch.startsWith(BRANCH_PREFIX)) continue;
      if (branch === args.targetBranch) continue;
      if (openBranches === null) {
        keepBranch(branch, "branch-open-unknown");
        continue;
      }
      if (openBranches.has(branch)) continue;
      const itemId = `branch:${commonDir}:${branch}`;
      const tip = (
        await gitOut(deps.cmd, branchCwd, [
          "rev-parse",
          "--verify",
          "--quiet",
          `refs/heads/${branch}`,
        ])
      )?.trim();
      if (!tip) continue;
      // Сироты reflog ветки вне её вершины — как у уборщика (§15).
      const safe = await reflogPositionsSafe(
        branchCwd,
        [`refs/heads/${branch}`],
        branchCwd,
        targets,
        [],
        [tip],
      );
      if (safe !== "ok") {
        keepBranch(
          branch,
          safe === "lost" ? "unpushed-commits" : "unpushed-unknown",
        );
        continue;
      }
      const owner = deps.janitor
        .items()
        .find((i) => i.branch === branch && i.env_id !== itemId);
      log.info?.(
        `orchestrator janitor: removing branch ` +
          `${commonDir}:${branch} at ${tip} (task ${args.taskKey})`,
      );
      deps.janitor.upsertItem(
        itemId,
        {
          projectId: owner?.project_id ?? null,
          threadId: owner?.thread_id ?? null,
          branch,
          state: "kept",
          reason: "removing",
          tipSha: tip,
        },
        at,
      );
      const deleted = await gitOk(deps.cmd, branchCwd, [
        "update-ref",
        "-d",
        `refs/heads/${branch}`,
        tip,
      ]);
      if (!deleted) {
        keepBranch(branch, "branch-delete-failed");
        continue;
      }
      summary.branchesRemoved += 1;
      log.info?.(
        `orchestrator janitor: removed branch ` +
          `${commonDir}:${branch} at ${tip}`,
      );
      deps.janitor.upsertItem(
        itemId,
        {
          projectId: owner?.project_id ?? null,
          threadId: owner?.thread_id ?? null,
          branch,
          state: "removed",
          reason: "removed",
          removedAt: at,
          tipSha: tip,
        },
        at,
      );
    }
    return summary;
  };

  const report = async (): Promise<JanitorReport> => {
    const cfgLoad = await deps.loadConfig();
    const items = deps.janitor.items();
    const lastRun = deps.janitor.latestRun();
    // §17.4 (С9, PLUG-212): the report lists rows of the LAST run —
    // a row not refreshed by it (the env was deleted outside the
    // janitor, moved under an excluded project, or its verdict
    // changed) no longer claims «готова» or «брошено».
    const since = lastRun?.started_at ?? Number.NEGATIVE_INFINITY;
    const lastRunRow = (i: { last_checked_at: number | null }) =>
      i.last_checked_at != null && i.last_checked_at >= since;
    // §17.4 (ревью PLUG-220): `tip_sha` is a removal record — the
    // report shows it only on `removed` rows; a live row may still
    // carry an old deletion's SHA (`fields ?? prev` never erases) and
    // must not advertise it.
    const shownSha = (i: { state: string; tip_sha: string | null }) =>
      i.state === "removed" ? i.tip_sha : null;
    return {
      config: cfgLoad.config,
      configErrors: cfgLoad.errors,
      lastRun,
      items: items.map((i) =>
        i.state === "removed" ? i : { ...i, tip_sha: null },
      ),
      abandoned: items
        .filter((i) => i.state === "reported" && lastRunRow(i))
        .map((i) => ({
          envId: i.env_id,
          projectId: i.project_id,
          path: i.path,
          branch: i.branch,
          threadId: i.thread_id,
          reason: i.reason ?? "",
          tipSha: shownSha(i),
        })),
      // §17.4 (С9): «готова к удалению» rows — what `apply` would
      // remove. Written by report-mode and apply passes alike, so the
      // report answers «что удалится» in either mode.
      ready: items
        .filter(
          (i) =>
            i.state !== "removed" &&
            (i.reason === "merged-ready" ||
              i.reason === "zero-commit-ready" ||
              i.reason === "superseded-ready") &&
            lastRunRow(i),
        )
        .map((i) => ({
          envId: i.env_id,
          projectId: i.project_id,
          path: i.path,
          branch: i.branch,
          threadId: i.thread_id,
          reason: i.reason ?? "",
          tipSha: shownSha(i),
        })),
      rescues: deps.janitor.rescues(),
    };
  };

  return { run, report, onThreadArchived, onThreadDeleted, taskCleanup };
}

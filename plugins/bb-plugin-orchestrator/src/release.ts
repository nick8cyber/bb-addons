/**
 * `release` — deterministic publication pipeline (spec
 * orchestrator-release §1–§7). Steps 1–4 run inside the command call and
 * any failure is a refusal; step 5 (the release auditor) is dispatched as
 * a `release-audit` delegation and the command answers immediately;
 * `pumpReleases` — driven from the watchdog beats — reads the auditor's
 * strict JSON verdict and runs steps 6–7 after APPROVE.
 */
import { requirePublicAdmission } from "./public-admission.js";
import { createHash, randomBytes } from "node:crypto";
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  readlinkSync,
  rmSync,
  chmodSync,
  renameSync,
} from "node:fs";
import {
  access,
  readFile,
  realpath,
  stat,
  writeFile,
} from "node:fs/promises";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  planHeaderMerge,
  stageHeaderMerge,
  treeHoldsFiles,
  type HeaderMergeFile,
} from "./header-merge.js";
import {
  policyLoadRefusalError,
  type ProjectPolicyLoad,
} from "./project-config.js";
import {
  getPriority as osGetPriority,
  hostname as osHostname,
  setPriority as osSetPriority,
} from "node:os";
import { fileURLToPath } from "node:url";
import { TextDecoder } from "node:util";
import {
  isPluginDisposedError,
  isThreadDeletedError,
  OrchestratorError,
  PLUGIN_DISPOSED_CODE,
  PLUGIN_RELOADING_CODE,
} from "./errors.js";
import {
  SELF_RELOAD_GATE_TTL_MS,
  isLiveInstance,
  resolveInstanceState,
  type CleaningReleaseEntry,
  type OrchestratorInstanceState,
} from "./instance-state.js";
import type { WorkerPoolHealth } from "./worker-pool.js";
import {
  runReleaseChecksWithPool,
  checksFailedNotice,
  verifyLocalPrePublishIntegrity,
} from "./release-checks.js";
import {
  requireServerMetadataContracts,
  type ServerCapabilitiesProbe,
} from "./server-capabilities.js";
import { runHooksDoctor, HOOK_NAMES, type DoctorOptions, type DoctorResult } from "./hooks.js";
import {
  isLiveCheckoutMigrating,
  isLiveCheckoutPath,
  chmodRecursive,
  migrateLiveCopyNodeModules,
  liveCopyLockPath,
  beginPublish,
  issueLiveToken,
  revokeLiveToken,
  LIVE_TIMEOUTS,
} from "./live-checkout.js";
import { isCodePath, verifyReleaseDocumentsGate } from "./spec-gate.js";
import { resolveGitWorktreeRoot, type GitWorktreeRoot } from "./repo-root.js";
import type { WorkGraphMode } from "./workgraph.js";
import {
  abortSyncSafely,
  acquireCopyLock,
  assertLockOwned,
  clearLockSync,
  copyHeldByGit,
  lockOwnedBy,
  readLockInfo,
  recordLockState,
  recordLockSync,
  restoreReleaseCopyLock,
  rollbackSyncState,
  switchToPinnedBranch,
  RELEASE_COPY_LOCK_PREFIX,
  RELEASE_EXEC_COPY_LOCK_PREFIX,
  COPY_BUSY_MARKERS,
  MERGE_LOCK_NAME,
  UNKNOWN_GIT_GRACE_MS,
  type CopyHeldByGitResult,
  type MergeGit,
} from "./merge.js";
import {
  machineScan,
  parseAddedLines,
  hasBbIds,
  EMPTY_TREE_SHA,
  FULL_SHA_RE,
  RELEASE_DIFF_FLAGS,
  SCAN_DIFF_FLAGS,
  cleanScanGitEnv,
  readCommitMetaByShas,
  scanGitConfigArgs,
  scanReleaseRange,
  formatFinding,
  maskSecrets,
  type CommitMeta,
  type IdentityResolution,
  type ScanFinding,
} from "./scan.js";
import {
  DEFAULT_CHECKS_NICE,
  DEFAULT_PR_BODY,
  DEFAULT_TIMING,
  applyEffectiveReleasePublic,
  resolveProject,
  type LeakStrictness,
  type PrProviderLayer,
  type ReleaseConfig,
  type ReleaseConfigLoad,
  type ResolvedProject,
  type ResolvedPostPublishCommand,
  type ResolvedTiming,
} from "./release-config.js";
export { DEFAULT_ACCEPTANCE_DIR, normalizeAcceptanceDir, applyEffectiveReleasePublic } from "./release-config.js";
import {
  DEFAULT_KILL_GRACE_MS,
  defaultSpawner,
  globMatch,
  maskCommandOutput,
  cleanCommandDetail,
  cleanOutputLine,
  confirmGroupStopped,
  confirmGroupStoppedOnce,
  formatStageName,
  formatOutputPart,
  groupAlive,
  groupBelongsToCwd,
  killGroupOf,
  liveGroupMembers,
  procStartTime,
  type CommandRunner,
  type CommandSpawner,
  type SpawnedCommand,
  type SpawnResult,
} from "./commands.js";
import {
  isSpecLevel,
  levelRole,
  pickVerifiedRoute,
  type Policy,
  type PolicyLoad,
} from "./policy.js";
import {
  isZeroLeakRefusal,
  matchesConfidentialPaths,
  normalizeGitOrigin,
  withPresetSnapshot,
  withReleaseRepoBinding,
} from "./zero-leak-gate.js";
import { sandboxAdmission } from "./zero-leak-sandbox.js";
import {
  confirmTaskProjectOrThrow,
  settleTaskProject,
  type SettledTaskProject,
  type SettleTaskProjectDeps,
} from "./task-project.js";
import {
  ACTIVE_STATUSES,
  PROJECT_MOVED_STEP,
  RELEASE_CLEANUP_PREFIX,
  normalizeTaskKey,
} from "./store.js";
import type {
  CommandRunRow,
  CommandRunStatus,
  DelegationRow,
  DelegationStore,
  ReleaseRow,
  StagedFeatureRow,
} from "./store.js";
import {
  pluginNameForRepo,
  pluginNamesForPaths,
} from "./staged.js";
import { projectRepoPath } from "./delegate-base.js";
import {
  fetchTargetBranch,
  isAncestor as upstreamIsAncestor,
  mergeTreeEqualsRef,
  probeRemoteEmpty,
  type UpstreamGit,
} from "./upstream.js";
import { runChecked, runJson, type BbCli, type BbCliResult } from "./bb-cli.js";
import { createT, LANGS, T_RU, type T } from "./i18n/index.js";
import { recordReleaseNote, type KbConfig } from "./kb.js";
import type {
  TaskCleanupArgs,
  TaskCleanupStage,
  TaskCleanupSummary,
} from "./janitor.js";
import type { CmdRunner } from "./cmd.js";
import { isCoordinator, type ExecutorProbes, type ThreadFacts } from "./agent-config.js";
import { dispatchToRoute, readPresetSnapshotForAdmission, type DispatchStepsDeps } from "./delegate.js";
import type { WatchdogThreadEvent } from "./watchdog.js";

const AUDIT_LEVEL = "release-audit";
const TOKEN_TTL_MS = 5 * 60 * 1000;
// §17.3 (ревью PLUG-217): a queued client/turn/requested on a
// confirmed-stopped executor thread counts as a live turn only
// while it is this fresh — a request that never reached
// turn/started would otherwise refuse every release forever.
const STALE_TURN_REQUEST_MS = 2 * 60 * 1000;
/** §17.3: how long a release row may sit in `auditing` without its
 * audit delegation before the pump calls it dead (sync + checks +
 * dispatch window, with margin). */
const PACKET_DIFF_CAP = 200_000;
const ZERO_SHA = "0000000000000000000000000000000000000000";

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * PLUG-485 (§4.3 п.2) + §48.1 п.5 (PLUG-595): active `AbortController`s for
 * in-flight remote release checks live inside `OrchestratorInstanceState` so
 * stopping an old instance never aborts remote checks of a new instance.
 */
export function abortActiveReleaseChecks(
  state?: OrchestratorInstanceState | number,
  releaseId?: number,
): void {
  if (!state || typeof state === "number") return;
  const map = state.activeRemoteCheckAborts;
  if (releaseId !== undefined) {
    const ac = map.get(releaseId);
    if (ac) {
      map.delete(releaseId);
      ac.abort();
    }
    return;
  }
  for (const [, ac] of [...map.entries()]) {
    ac.abort();
  }
  map.clear();
}

function instOf(
  deps: Pick<ReleaseDeps, "instanceState" | "store" | "instanceId">,
): OrchestratorInstanceState {
  return resolveInstanceState(deps.instanceState, deps.store, deps.instanceId);
}

/**
 * r11.18 п.0: canonical key for a path that may not exist yet — realpath
 * of the nearest existing parent plus the untouched relative tail.
 */
export async function canonicalizeFuturePath(input: string): Promise<string> {
  const absolute = resolve(input);
  const tail: string[] = [];
  let cur = absolute;
  for (;;) {
    try {
      const real = await realpath(cur);
      return tail.length ? join(real, ...tail) : real;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") return absolute;
      const parent = dirname(cur);
      if (parent === cur) return absolute;
      tail.unshift(basename(cur));
      cur = parent;
    }
  }
}

/** Saved watchdog/restart reason first; a fully formatted fallback second —
 * never a raw i18n template with empty placeholders. */
function stoppedBeforeAuditText(t: T, row: ReleaseRow | null | undefined): string {
  if (row?.error) return row.error;
  return t("rel.stoppedBeforeAudit", {
    stage: row ? formatStageName(t, row) : t("rel.stage.unknown"),
    duration: t("rel.restartInterrupted"),
    output: row ? formatOutputPart(t, row) : t("rel.noOutput"),
  });
}

async function assertReleaseStartClear(
  deps: ReleaseDeps,
  repo: string,
  targetBranch: string,
  canonicalWorktreePath: string,
  t: T,
): Promise<void> {
  const lock = await resolveReleaseTargetLock(deps, repo, targetBranch, t);
  const candidates = [...new Set([repo, canonicalWorktreePath])];
  for (const worktreePath of candidates) {
    const conflict = deps.store.releaseStartConflict({
      targetBranch,
      repoRoot: lock.repoRoot,
      commonDir: lock.commonDir,
      repoRootAliases: lock.repoRootAliases,
      enforceLegacyTargetCheck: lock.enforceLegacyTargetCheck,
      confirmedForeignLegacyIds: lock.confirmedForeignLegacyIds,
      worktreePath,
    });
    if (!conflict) continue;
    if (conflict.kind === "target") {
      throw new OrchestratorError(
        "release-target-busy",
        t("store.busyTarget", {
          target: targetBranch,
          busyKey: conflict.taskKey,
        }),
      );
    }
    if (conflict.kind === "checks") {
      throw new OrchestratorError(
        "release-target-busy",
        t("rel.checksPending", {
          target: targetBranch,
          taskKey: conflict.taskKey,
        }),
      );
    }
    throw new OrchestratorError(
      "release-worktree-busy",
      t("rel.worktreeBusy", {
        path: worktreePath,
        busyKey: conflict.taskKey,
      }),
    );
  }
}

// ── Deps & small types ────────────────────────────────────────────────

export interface ReleaseThreadDto {
  id: string;
  /** §17.3 (ревью PLUG-216 п.2): the turn gate's primary signal —
   * `idle`/`error` mean no turn is in flight (the watchdog's §16.5
   * stop-confirm reads the same two). */
  status?: string | null;
  environmentPath?: string | null;
  environmentBranchName?: string | null;
  projectId?: string;
  parentThreadId?: string | null;
  title?: string | null;
  titleFallback?: string | null;
  originPluginId?: string | null;
  /** §16.1 confirmation: tombstones count as inactive without another
   * status interpretation. */
  deletedAt?: number | null;
  archivedAt?: number | null;
}

export interface ReleaseThreads {
  get(args: { threadId: string }): Promise<ReleaseThreadDto>;
  send(args: {
    threadId: string;
    mode: "queue-if-active";
    input: unknown[];
  }): Promise<unknown>;
  /** §17.3 (мелко 5): the thread's last output — the review verdict's
   * fallback source when the task carries no verdict comment. */
  output(args: { threadId: string }): Promise<{ output?: string | null } | null>;
  events: {
    list(args: {
      threadId: string;
      order?: "desc" | "asc";
      limit?: string;
      types?: readonly string[];
    }): Promise<WatchdogThreadEvent[]>;
  };
}

/** PLUG-229: an SDK thread carries `environmentId`, never
 * `environmentPath`/`environmentBranchName` — release reads those for
 * the executor's copy (and the coordinator's on a merged round, §14).
 * This wraps the SDK `threads.get` and fills them from
 * `bb environment show` (the same source `environmentOf` uses). A
 * failed show leaves them null, so release refuses with its honest
 * "no copy" error exactly like a thread without an environment. */
export const releaseThreadsGet =
  (
    sdkGet: (a: { threadId: string }) => Promise<unknown>,
    environmentFacts: (envId: string) => Promise<{
      path?: string | null;
      branchName?: string | null;
    }>,
  ): ReleaseThreads["get"] =>
  async (a) => {
    const t = (await sdkGet(a)) as ReleaseThreadDto & {
      environmentId?: string | null;
    };
    if (
      t.environmentId &&
      (t.environmentPath == null || t.environmentBranchName == null)
    ) {
      let environmentPath: string | null = null;
      let environmentBranchName: string | null = null;
      try {
        const env = await environmentFacts(t.environmentId);
        environmentPath = env.path ?? null;
        environmentBranchName = env.branchName ?? null;
      } catch {
        // show failed → null fields → the step-1 "no copy" refusal.
      }
      return { ...t, environmentPath, environmentBranchName };
    }
    return t;
  };

export interface ReleaseDeps {
  store: DelegationStore;
  bbCli: BbCli;
  cmd: CmdRunner;
  threads: ReleaseThreads;
  /** orchestrator §58.3 п.8: one line to the task's coordinator after a move. */
  notifyCoordinator?: (threadId: string, text: string) => Promise<void>;
  /** orchestrator §47.7 п.1 (PLUG-558): detach a confirmed-gone coordinator. */
  markCoordinatorGone?(threadId: string): boolean | void;
  /** orchestrator §60.9 п.2 (PLUG-565): the thread is being taken over. */
  deliveriesHeld?(threadId: string): boolean;
  /** The §4.3–4.6 dispatch steps deps (audit dispatch shares them). */
  stepsDeps: DispatchStepsDeps;
  /** ADR-0049: BB server write-once/atomic-spawn contract probe. */
  serverCapabilities?: ServerCapabilitiesProbe;
  loadPolicy(): Promise<PolicyLoad>;
  /** §41.7: optional per-project policy loader; absent → `loadPolicy()`. */
  loadPolicyForProject?(
    projectId: string | null | undefined,
  ): Promise<ProjectPolicyLoad>;
  loadReleaseConfig(): ReleaseConfigLoad;
  probes: ExecutorProbes;
  /** §5 token dir — where the shared pre-push hook looks for
   * `push-token.json`. Lazy: the server data dir is bind-gated. */
  hooksDir(): string;
  /** Directory for audit packet files the auditor reads. */
  packetDir(): string;
  /** §17.3 (С1): the delegate queue — release itself runs outside it;
   * only the audit dispatch is serialized against other dispatches. */
  enqueue<T>(fn: () => Promise<T>): Promise<T>;
  /** §18.2 (PLUG-245): общий запускатель журнальных команд. */
  commandRunner?: CommandRunner;
  /** §18.3 (ревью PLUG-248): команды провайдера PR — тот же запускатель
   * (своя группа, SIGTERM→SIGKILL); seam для тестов. */
  spawn?: CommandSpawner;
  /** Срок SIGTERM→SIGKILL у команд провайдера (умолчание
   * DEFAULT_KILL_GRACE_MS); в тестах — короткий. */
  killGraceMs?: number;
  alive?: (pgid: number) => boolean;
  killGroup?: (pgid: number, signal: "SIGTERM" | "SIGKILL") => void;
  procStart?: (pid: number, pgid?: number) => string | null;
  groupBelongsToCwd?: (
    pgid: number,
    targetCwd: string,
  ) => boolean | null | Promise<boolean | null>;
  sleep?: (ms: number) => Promise<void>;
  /** §2 r11.18: срок таймаута проверок напрямую в мс для тестов. */
  checkTimeoutMs?: number;
  /** §2 r11.22 (PLUG-483): доступ к cgroup v2 и приоритету проверок шага 3. */
  checkIsolation?: CheckIsolationDeps;
  /** §38 (PLUG-485): опциональный пул внешних воркеров для стадии checks. */
  workerPoolHealth?: WorkerPoolHealth;
  /** §18.2: срок хранения записей журнала, дни (default 30). */
  commandRetentionDays?: () => number;
  /** §18.1 (PLUG-247a): catalog lookup — default the historical (ru)
   * texts. */
  t?: T;
  /** PLUG-245 Б2: токен владельца замка копии postPublish — экземпляр
   * плагина, не pid: после перезагрузки плагина в том же процессе старый
   * замок чужой и ломается без restoreCopy. */
  instanceId?: string;
  /** §48.1 п.5 (r34.72, PLUG-595): состояние экземпляра плагина. */
  instanceState?: OrchestratorInstanceState;
  /** §6 (r8): this machine's bb hostId — a project source counts only
   * when its path's hostId is this host. */
  localHostId?: () => string | Promise<string>;
  /** §15 (r33.7) + release §2 п.2: автоочистка копий и веток задачи
   * после подтверждённой публикации — работу делает уборщик (rescue,
   * tip_sha, архив, environment cleanup). Внутри свой гейт
   * «100% подтверждение origin». */
  taskCleanup?: (args: TaskCleanupArgs) => Promise<TaskCleanupSummary>;
  /** release r11.39 п.2: уборщик уже создан. `false` — метка уборки ждёт
   * следующего такта; нет функции — готов. */
  taskCleanupReady?: () => boolean;
  /** §26 (r33.8, ADR-0028): KB configuration for release gate and postPublish. */
  kbConfig?: () => KbConfig;
  hostname?: string;
  now?: () => number;
  markCoordinatorAction?: (threadId: string | undefined | null) => void;
  workGraphMode?: WorkGraphMode | ((projectId?: string) => WorkGraphMode);
  /** §24.1: проверка наличия хуков перед шагом 6. */
  hooksDoctor?: (opts: DoctorOptions) => Promise<DoctorResult>;
  /** r11.40 (PLUG-609): держит ли копию живой пишущий `git`; по умолчанию
   * `copyHeldByGit` из merge.ts, подмена — для тестов. */
  copyHeldByGit?: (copyPath: string) => Promise<CopyHeldByGitResult>;
  /** §24.1 п.1: служебные живые копии проекта репозитория из принятой
   * настройки (`postPublish.checkout`) — doctor проверяет и их. */
  liveCheckoutsFor?: (repo: string) => string[];
  /** §24.1 п.1: строка владельцу (doctor: локальный core.hooksPath). */
  notifyOwner?: (line: string) => Promise<boolean>;
  log?: {
    info?(m: string): void;
    warn?(m: string): void;
    error?(m: string): void;
  };
}

interface TaskShow {
  task?: { id?: string; key?: string; title?: string; status?: string };
  comments?: {
    id?: string;
    kind?: string;
    threadId?: string | null;
    body?: string;
    createdAt?: string;
  }[];
}

export interface ReleaseInput {
  signal?: AbortSignal;
  taskKey: string;
  caller: ThreadFacts;
  noDocs?: string;
  noAdr?: string;
  kb?: string;
  noKb?: string;
  /** §2 шаг 0.1 (r11.4): `--force-drop-unmerged <причина>` — снять
   * блокировку unmerged-ui и перевести незамерженные UI-фичи того же
   * плагина в `dropped`. */
  forceDropUnmerged?: string;
  /** §58.2 п.6: the CLI's settlement; absent — step 1 settles itself. */
  taskProject?: SettledTaskProject;
}

export interface ReleaseResult {
  ok: true;
  releaseId: number;
  taskKey: string;
  /** `auditing` — the machine scan went to the release-auditor;
   * `published` — §2 п.0.2 (r11.9): the `merged-upstream` path finished
   * synchronously (no audit is ever dispatched). */
  status: "auditing" | "published";
  auditThreadId: string | null;
  warnings: ScanFinding[];
  /** §6 (r7): the bb project whose settings the release used — the
   * project's own entry in the release config. */
  settingsProjectId: string;
  /** §6 (r7): the delegation's project (`executor.project_id`) — named
   * alongside the settings project in the output. */
  delegationProjectId: string;
}

// ── Git helpers ────────────────────────────────────────────────────────

async function git(
  deps: ReleaseDeps,
  repo: string,
  args: string[],
  opts: { allowFail?: boolean; timeoutMs?: number } = {},
): Promise<string> {
  const t = deps.t ?? T_RU;
  const res = await deps.cmd.run("git", ["-C", repo, ...args], {
    timeoutMs: opts.timeoutMs ?? 120_000,
  });
  if (res.exitCode !== 0 && !opts.allowFail) {
    throw new OrchestratorError(
      "git-failed",
      t("rel.gitFailed", {
        cmd: args.join(" "),
        code: res.exitCode,
        out:
          res.stderr.trim() || res.stdout.trim() || t("rel.noOutput"),
      }),
    );
  }
  return res.stdout.trim();
}

async function gitTreePathExists(
  deps: ReleaseDeps,
  repo: string,
  sha: string,
  path: string,
): Promise<boolean> {
  const out = await git(deps, repo, ["ls-tree", "--full-tree", sha, "--", `:(literal)${path}`], {
    timeoutMs: 30_000,
  });
  return /^(040000|100644|100755) /.test(out);
}

/** §17.3 (ревью PLUG-216 Б1): the stable patch-id of one commit — a
 * rebase rewrite changes the sha but keeps the diff, a foreign commit's
 * id never matches the pre-rebase set. Empty diffs (merge commits,
 * empty commits) yield no id. */
async function patchId(
  deps: ReleaseDeps,
  repo: string,
  sha: string,
): Promise<string | null> {
  const diff = await deps.cmd.run(
    "git",
    ["-C", repo, "show", "--format=", sha],
    { timeoutMs: 30_000 },
  );
  if (diff.exitCode !== 0) return null;
  const id = await deps.cmd.run(
    "git",
    ["-C", repo, "patch-id", "--stable"],
    { timeoutMs: 30_000, stdin: diff.stdout },
  );
  if (id.exitCode !== 0) return null;
  return id.stdout.trim().split(/\s+/)[0] || null;
}

/**
 * §17.3 (ревью PLUG-217): identity of a patch-id-less commit —
 * author + message. A rebase keeps or drops empty-diff commits, so a
 * post-rebase commit without a patch-id must match one of the
 * pre-rebase ones by identity, not just by head count.
 */
async function emptyCommitKey(
  deps: ReleaseDeps,
  repo: string,
  sha: string,
): Promise<string> {
  return git(deps, repo, [
    "log",
    "-1",
    "--format=%an%x00%ae%x00%B",
    sha,
  ]);
}

// ── Step 0 (r8): проект настройки по репозиторию, падает закрыто ──────

interface BbProjectListItem {
  id?: string;
  gitRemoteUrl?: string | null;
  sources?: {
    type?: string;
    path?: string | null;
    isDefault?: boolean;
    hostId?: string | null;
  }[];
}

/** §18.3/§2 п.0: the repo's MAIN worktree dir of a copy (realpath of the
 * confirmed work root). §35.7: единая проверка рабочего корня
 * (`resolveGitWorktreeRoot`) — при `separate-git-dir`, внешнем `.git` и
 * подмодуле корень берётся у `rev-parse --show-toplevel`, а не из первой
 * записи `worktree list` (она указывает на каталог метаданных). Если корень
 * подтвердить невозможно (`bare`, связанный worktree с вынесенными
 * метаданными, сбой git/realpath) — отказ `release-refused`: собственный
 * путь копии НЕ подставляется, иначе две выкладки из разных копий одного
 * репозитория могли бы одновременно занять одну цель (§2 п.0). */
export async function repoMainDir(
  deps: Pick<ReleaseDeps, "cmd"> & { t?: T },
  repo: string,
): Promise<string> {
  const root = await resolveGitWorktreeRoot(deps.cmd, repo);
  if (root.repoRoot) return root.repoRoot;
  throw new OrchestratorError(
    "release-refused",
    (deps.t ?? T_RU)("rel.repoRootUnconfirmed", { path: repo }),
  );
}

// §18.3 / PLUG-457 (#678): у переходных записей, начатых до обновления
// (`host_id == null || common_dir == null`), сохранённый `repo_root` мог
// указывать на каталог метаданных (`separate-git-dir`), а не на рабочий
// корень. Для таких записей подтверждаем рабочий корень по `repo_path`.
const isLegacyReleaseRow = (row: ReleaseRow): boolean =>
  row.host_id == null || row.common_dir == null;

const releaseProviderWorkDir = async (
  deps: ReleaseDeps,
  row: ReleaseRow,
  repoPath: string,
): Promise<string> => {
  if (row.repo_root && !isLegacyReleaseRow(row)) {
    return row.repo_root;
  }
  return repoMainDir(deps, repoPath);
};

/** §18.3 / PLUG-457 (#678): подтверждённый рабочий корень переходной записи;
 * `null`, если копия уже удалена или корень не подтверждён. */
const legacyReleaseWorkRoot = async (
  deps: Pick<ReleaseDeps, "cmd">,
  row: ReleaseRow,
): Promise<string | null> => {
  if (!isLegacyReleaseRow(row)) return null;
  const root = await resolveGitWorktreeRoot(deps.cmd, row.repo_path).catch(
    () => null,
  );
  return root?.repoRoot ?? null;
};

/** §2 п.0 / PLUG-457: итог проверки принадлежности активной выкладки к цели
 * (repo_root + target_branch) новой версии плагина. */
interface ReleaseTargetLock {
  repoRoot: string;
  /** PLUG-457/#668: realpath `--git-common-dir` — идентичность цели для
   * копий с вынесенными метаданными (`separate-git-dir`). Подтверждается
   * обязательно: без него резервирование цели fail-closed (§2 п.0). */
  commonDir: string;
  repoRootAliases: string[];
  enforceLegacyTargetCheck: true;
  /** Активные legacy-строки, принадлежность которых ДРУГОМУ репозиторию
   * доказана; остальные legacy-строки блокируют цель fail-closed. */
  confirmedForeignLegacyIds: number[];
}

/** PLUG-457: безопасно определить корень репозитория активной legacy-строки
 * (до PLUG-457 `repo_root`/`host_id` могли быть пустыми). Путь удалён,
 * недоступен или корень не подтверждён → `null` — принадлежность НЕ доказана. */
async function resolveLegacyReleaseRoot(
  deps: Pick<ReleaseDeps, "cmd">,
  row: ReleaseRow,
): Promise<GitWorktreeRoot | null> {
  const attempt = async (
    path: string | null | undefined,
  ): Promise<GitWorktreeRoot | null> => {
    if (!path) return null;
    try {
      const root = await resolveGitWorktreeRoot(deps.cmd, path);
      return root.repoRoot ? root : null;
    } catch {
      return null;
    }
  };
  const fromPath = await attempt(row.repo_path);
  // §2 п.0 (аудит выкладки PLUG-457): `repo_root` старого формата НЕ служит
  // доказательством принадлежности другому репозиторию. Старая версия
  // обрезала пробелы (`trim()`), поэтому значение могло совпасть с соседним
  // каталогом без завершающего пробела, и активная legacy-запись ошибочно
  // исключалась из блокировки цели. Подтвердить принадлежность можно только
  // по доступной рабочей копии `repo_path`; иначе — `null` (fail-closed).
  return fromPath;
}

/** §2 п.0 / PLUG-457: единая проверка цели выкладки перед захватом.
 *
 * Возвращает ключ цели новой версии (`repoRoot`) и legacy-ключи того же
 * репозитория, чтобы захват видел активную выкладку, начатую ДО обновления
 * плагина (`separate-git-dir`: старая версия писала каталог метаданных).
 * Активная legacy-строка, чью принадлежность нельзя безопасно определить,
 * остаётся блокирующей: транзакция `releaseStartConflict`/`insertRelease`
 * отклоняет вторую выкладку в ту же ветку fail-closed. */
async function resolveReleaseTargetLock(
  deps: Pick<ReleaseDeps, "cmd" | "store">,
  repo: string,
  targetBranch: string,
  t: T,
): Promise<ReleaseTargetLock> {
  const root = await resolveGitWorktreeRoot(deps.cmd, repo);
  // §2 п.0 / аудит выкладки #669: оба ключа цели (`repoRoot` и `commonDir`)
  // обязательны. Резервировать цель с неполным ключом нельзя: иначе вторая
  // выкладка с неподтверждённым `common_dir` пройдёт мимо блокировки.
  if (!root.repoRoot || !root.commonDir) {
    throw new OrchestratorError(
      "release-refused",
      t("rel.repoRootUnconfirmed", { path: repo }),
    );
  }
  const repoRoot = root.repoRoot;
  const commonDir = root.commonDir;
  const repoRootAliases = root.legacyRepoRoots ?? [];
  const confirmedForeignLegacyIds: number[] = [];
  for (const row of deps.store.activeTargetReleases(targetBranch)) {
    if (
      row.repo_root !== null &&
      row.host_id !== null &&
      row.common_dir !== null
    ) {
      continue;
    }
    // §2 п.0: сохранённый `repo_root` legacy-строки НЕ доказывает
    // принадлежность — старая версия обрезала пробелы, и значение могло
    // совпасть с нашим корнем. Принадлежность подтверждается только
    // доступной рабочей копией `repo_path`.
    const other = await resolveLegacyReleaseRoot(deps, row);
    // §2 п.0 / аудит выкладки #669: принадлежность чужому репозиторию
    // доказывается только при подтверждении ОБОИХ ключей. Если `.git`
    // переходной записи не удалось разрешить (`other.commonDir` не
    // подтверждён) — запись остаётся блокирующей (fail-closed).
    if (!other?.repoRoot || !other.commonDir) continue;
    // §2 п.0 / #667: `repoRootAliases` — это исторические пути метаданных
    // (`separate-git-dir`), по которым новая версия лишь СОПОСТАВЛЯЕТ старый
    // `releases.repo_root` при SQL-проверке. Для доказательства чужой
    // принадлежности они не годятся: самостоятельный репозиторий 2 внутри
    // каталога метаданных `meta` репозитория 1 даёт `other.repoRoot = meta`,
    // совпадающий с legacy-ключом репозитория 1. Сравниваем ТОЛЬКО
    // подтверждённую идентичность Git-репозитория: рабочее дерево
    // (`repoRoot`) либо общий каталог метаданных (`commonDir`).
    const sameRepo =
      other.repoRoot === repoRoot || other.commonDir === commonDir;
    if (sameRepo) continue;
    confirmedForeignLegacyIds.push(row.id);
    if (row.repo_root === null) {
      deps.store.setReleaseRepoRoot(row.id, other.repoRoot!);
    }
  }
  return {
    repoRoot,
    commonDir,
    repoRootAliases,
    enforceLegacyTargetCheck: true,
    confirmedForeignLegacyIds,
  };
}

/** §6 (r8) п.3: a remote url reduced to `host/path` — the scheme and
 * `git@host:` forms both lose their transport, userinfo and port are
 * dropped, the host is lowercased, `.git` and trailing slashes go away.
 * A local path (no host) normalizes to null. */
export function normalizeGitRemoteUrl(raw: string): string | null {
  const s = raw.trim();
  if (!s) return null;
  let host = "";
  let path = "";
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(s)) {
    try {
      const u = new URL(s);
      host = u.hostname;
      path = u.pathname;
    } catch {
      return null;
    }
  } else {
    const m = /^(?:[^@\s]+@)?([^:\s]+):(.+)$/.exec(s);
    if (!m) return null;
    host = m[1]!;
    path = m[2]!;
  }
  host = host.toLowerCase();
  path = path.replace(/^\/+/, "").replace(/\/+$/, "").replace(/\.git$/i, "");
  return host && path ? `${host}/${path}` : null;
}

/**
 * §6 (r8): which project's settings a release runs under — the bb
 * project of the REPOSITORY, resolved once on step 1 and recorded in
 * the release row. The main checkout dir of the executor's copy (first
 * `git worktree list` record, compared by realpath) decides; with no
 * path match the copy's `origin` is compared against project
 * `gitRemoteUrl`s — such a candidate counts only with an explicit
 * `projects` entry and a path that exists on this machine. One
 * candidate wins; several resolve to the delegation's project when it
 * is among them, else `release-settings-ambiguous`; none —
 * `release-settings-unknown`. Any git/`bb project list`/realpath
 * failure refuses the same way — the gate fails CLOSED, never silently
 * substituting the delegation project (ADR-0018, дополнение r8). The
 * remote url never reaches messages (it may carry a token).
 */
export type RepoProjectResolution =
  | { ok: true; projectId: string }
  | { ok: false; kind: "failure"; reason: string }
  | { ok: false; kind: "no-match"; reason: string }
  | { ok: false; kind: "ambiguous"; candidates: string[]; reason: string };

/**
 * §41.6 п.2: Pure repository-to-project resolution extracted from
 * `settingsProjectId` without writing `orchestrator-leaks.json`.
 * Keeps the exact release §6 rules (worktree root → `bb project list` →
 * main `local_path` realpath → `origin` fallback → delegation tie-break).
 */
export async function resolveRepoProjectId(
  deps: Pick<ReleaseDeps, "cmd" | "bbCli" | "localHostId" | "t">,
  repo: string,
  delegationProjectId: string,
  config: ReleaseConfig | null,
): Promise<RepoProjectResolution> {
  const t = deps.t ?? T_RU;

  // §6 п.1 / §35.7: единая проверка рабочего корня (`resolveGitWorktreeRoot`).
  // При `separate-git-dir` это истинный `show-toplevel`, а не каталог
  // метаданных из первой записи `worktree list`. Сбой проверки (ошибка
  // `worktree list`, `rev-parse` или realpath) — немедленный отказ §6 п.5 до
  // `bb project list` и поиска по `origin`: проект настройки неизвестен.
  // `bare`/связанный worktree с вынесенными метаданными (`noMainWorktree`) —
  // не сбой, а отсутствие пути: `mainDir = null`, дальше штатный §6 п.3.
  const rootResolution = await resolveGitWorktreeRoot(deps.cmd, repo);
  if (!rootResolution.repoRoot && !rootResolution.noMainWorktree) {
    return {
      ok: false,
      kind: "failure",
      reason:
        rootResolution.failureReason === "realpath-failed"
          ? t("rel.realpathFailed")
          : t("rel.worktreeListFailed", {
              code: rootResolution.gitExitCode ?? 1,
            }),
    };
  }
  const mainDir = rootResolution.repoRoot ?? null;

  const listRes = await deps.bbCli.run(["project", "list", "--json"], {
    timeoutMs: 15_000,
  });
  if (listRes.exitCode !== 0) {
    return {
      ok: false,
      kind: "failure",
      reason: t("rel.projectListFailed", { code: listRes.exitCode }),
    };
  }
  let projects: BbProjectListItem[];
  try {
    const parsed: unknown = JSON.parse(listRes.stdout);
    if (!Array.isArray(parsed)) throw new Error("not an array");
    projects = parsed as BbProjectListItem[];
  } catch {
    return {
      ok: false,
      kind: "failure",
      reason: t("rel.projectListJson"),
    };
  }

  const localHost = deps.localHostId
    ? String((await deps.localHostId()) ?? "")
    : "";
  // §6 п.2: the project's MAIN path on THIS host — the default
  // local_path source whose hostId is this host (an unset hostId is a
  // pre-hostfield record). Secondary sources never count.
  const mainPathOf = (p: BbProjectListItem): string | null => {
    for (const s of p.sources ?? []) {
      if (s.type !== "local_path" || !s.path || s.isDefault !== true) continue;
      if (s.hostId && s.hostId !== localHost) continue;
      return s.path;
    }
    return null;
  };

  const candidates = new Set<string>();
  if (mainDir) {
    let root: string;
    try {
      root = await realpath(mainDir);
    } catch {
      return {
        ok: false,
        kind: "failure",
        reason: t("rel.realpathFailed"),
      };
    }
    for (const p of projects) {
      if (!p.id) continue;
      const mainPath = mainPathOf(p);
      if (!mainPath) continue;
      try {
        if ((await realpath(mainPath)) === root) candidates.add(p.id);
      } catch {
        // §6 п.2: a path missing on this machine is no candidate and no error.
      }
    }
  }

  // §6 п.3: only with NO path candidates — the copy's `origin` against
  // normalized project gitRemoteUrls.
  if (!candidates.size) {
    const remote = await deps.cmd.run(
      "git",
      ["-C", repo, "remote", "get-url", "origin"],
      { timeoutMs: 30_000 },
    );
    if (remote.exitCode !== 0) {
      return {
        ok: false,
        kind: "failure",
        reason: t("rel.remoteUrlFailed", { code: remote.exitCode }),
      };
    }
    const want = normalizeGitRemoteUrl(remote.stdout);
    if (want) {
      for (const p of projects) {
        // an explicit `projects` entry is required (§6 п.3)
        if (!p.id || !config?.projects?.[p.id]) continue;
        const their = p.gitRemoteUrl
          ? normalizeGitRemoteUrl(p.gitRemoteUrl)
          : null;
        if (!their || their !== want) continue;
        const mainPath = mainPathOf(p);
        if (!mainPath || !existsSync(mainPath)) continue;
        candidates.add(p.id);
      }
    }
  }

  // §6 п.4: one candidate → it; several → the delegation's project if
  // among them, else ambiguous; none → no-match.
  if (candidates.size === 1) {
    return { ok: true, projectId: [...candidates][0]! };
  }
  if (candidates.size > 1) {
    if (delegationProjectId && candidates.has(delegationProjectId)) {
      return { ok: true, projectId: delegationProjectId };
    }
    const sorted = [...candidates].sort();
    return {
      ok: false,
      kind: "ambiguous",
      candidates: sorted,
      reason: t("rel.settingsAmbiguous", {
        list: sorted.join(", "),
        delegation: delegationProjectId,
      }),
    };
  }
  return {
    ok: false,
    kind: "no-match",
    reason: t("rel.settingsNoMatch"),
  };
}

export async function settingsProjectId(
  deps: Pick<ReleaseDeps, "cmd" | "bbCli" | "localHostId" | "t">,
  repo: string,
  delegationProjectId: string,
  config: ReleaseConfig | null,
): Promise<string> {
  const t = deps.t ?? T_RU;
  const resolved = await resolveRepoProjectId(
    deps,
    repo,
    delegationProjectId,
    config,
  );
  if (!resolved.ok) {
    if (resolved.kind === "ambiguous") {
      throw new OrchestratorError(
        "release-settings-ambiguous",
        resolved.reason,
        t("rel.settingsAmbiguousHint"),
      );
    }
    throw new OrchestratorError(
      "release-settings-unknown",
      t("rel.settingsUnknown", {
        why: resolved.reason,
        delegation: delegationProjectId,
      }),
      t("rel.settingsUnknownHint"),
    );
  }
  // §22.1: the resolved `leaks` settings feed the shared `pre-commit`
  // gate via a snapshot in the COMMON git dir.
  if (config) {
    try {
      await writeLeaksSnapshot(deps, repo, resolveProject(config, resolved.projectId));
    } catch {
      // the hook scans with built-in rules without a snapshot
    }
  }
  return resolved.projectId;
}

/** §22.1: `<git common dir>/orchestrator-leaks.json` — the settings
 * snapshot the shared `pre-commit` gate scans with. Carries only what
 * the staged-diff rules need: `allow` places, `machine`/`bbIds`
 * strictness, `threadIds`, `allowedEmails`, the host name for the
 * machine-binding rule and `excluded` (a fully excluded project skips
 * the scan entirely). */
export async function writeLeaksSnapshot(
  deps: Pick<ReleaseDeps, "cmd">,
  repo: string,
  project: ResolvedProject,
): Promise<void> {
  const common = await deps.cmd.run(
    "git",
    ["-C", repo, "rev-parse", "--path-format=absolute", "--git-common-dir"],
    { timeoutMs: 15_000 },
  );
  if (common.exitCode !== 0) return;
  const payload = {
    version: 1,
    allow: project.leaks.allow,
    machine: project.leaks.machine,
    bbIds: project.leaks.bbIds,
    threadIds: project.threadIds,
    allowedEmails: project.allowedEmails,
    hostname: osHostname(),
    excluded: project.excluded,
    targetBranch: project.target?.branch ?? "main",
    updatedAt: Date.now(),
  };
  writeFileSync(
    join(common.stdout.trim(), "orchestrator-leaks.json"),
    `${JSON.stringify(payload)}\n`,
  );
}

// ── Step 1: приёмка ────────────────────────────────────────────────────

const TASK_KEY_RE = /^[A-Za-z][A-Za-z0-9]*-[0-9]+$/;

/** §58.4: one card read gives the key, the comments and the project. The
 * CLI settles before the graph gate and passes the answer in. */
async function resolveTask(
  deps: ReleaseDeps,
  input: Pick<ReleaseInput, "taskKey" | "taskProject">,
): Promise<{ key: string; show: TaskShow; taskProjectId: string | null }> {
  const settled = input.taskProject ?? (await settleReleaseProject(deps, input.taskKey));
  const { outcome } = settled;
  const card = outcome?.status === "confirmed" || outcome?.status === "unlinked" ? outcome.card : null;
  if (!card || !TASK_KEY_RE.test(settled.taskKey)) {
    throw new OrchestratorError(
      "task-not-found",
      `cannot resolve task "${input.taskKey}" to a key`,
    );
  }
  return {
    key: settled.taskKey.toUpperCase(),
    show: card as TaskShow,
    taskProjectId: settled.projectId,
  };
}

/** release §2 «Проект задачи»: read the card with retries, move foreign
 * records, refuse on silence (`task-project-unavailable`). */
export async function settleReleaseProject(
  deps: SettleTaskProjectDeps,
  taskKey: string,
): Promise<SettledTaskProject> {
  const outcome = await confirmTaskProjectOrThrow(deps.bbCli, taskKey.trim(), {
    ...deps,
    caller: "release",
  });
  return settleTaskProject(deps, { taskKey: outcome.taskKey, caller: "release", outcome });
}

/** Step-1 review verdict (§16.7 r25): the auditor ends its report with a
 * strict JSON line `{"verdict":"OK"|"CHANGES","blockers":<n>}`. Release
 * reads that line — prose «ОК» markers no longer count, and a report
 * without the line is not accepted. Scans the report for JSON lines and
 * judges by the last one. */
/** §17 r31: the strict JSON verdict line of a reviewer report —
 * "ok"/"not-ok" by the last verdict line, null when the body carries no
 * verdict line at all ("нет вердикта" is not "не ОК"). */
export function verdictInBody(body: string): "ok" | "not-ok" | null {
  const d = verdictDetailsInBody(body);
  if (!d) return null;
  // §16.7 (PLUG-186): the verdict line carries `blockers` — a missing
  // field is not an OK.
  return d.verdict === "OK" && d.blockers === 0 ? "ok" : "not-ok";
}

/** §18.5: сам вердикт (не только ok/not-ok) — для события
 * review.verdict. Тот же разбор, что verdictInBody: последняя
 * отдельная строка-JSON с verdict OK|CHANGES; blockers — число или
 * null. */
export type ReviewVerdictTarget = "code" | "design" | "spec";

export function isReviewVerdictTarget(value: unknown): value is ReviewVerdictTarget {
  return value === "code" || value === "design" || value === "spec";
}

export function verdictDetailsInBody(
  body: string,
): { verdict: "OK" | "CHANGES"; blockers: number | null; target?: ReviewVerdictTarget } | null {
  let verdict: "OK" | "CHANGES" | undefined;
  let blockers: number | null = null;
  let target: ReviewVerdictTarget | undefined;
  for (const raw of body.split("\n")) {
    const line = raw.trim();
    // §16.7/r31: только отдельная строка-JSON — хвост после прозы
    // вердиктом не считается (ревью PLUG-244 заход 1, Н8).
    if (!line.startsWith("{") || !line.endsWith("}")) continue;
    let parsed: { verdict?: unknown; blockers?: unknown; target?: unknown };
    try {
      parsed = JSON.parse(line) as {
        verdict?: unknown;
        blockers?: unknown;
        target?: unknown;
      };
    } catch {
      continue;
    }
    if (parsed.verdict !== "OK" && parsed.verdict !== "CHANGES") continue;
    verdict = parsed.verdict;
    blockers =
      typeof parsed.blockers === "number" ? parsed.blockers : null;
    // §16.7/§19.2 (PLUG-432): необязательный `target` — аддитивно.
    target = isReviewVerdictTarget(parsed.target) ? parsed.target : undefined;
  }
  if (verdict === undefined) return null;
  return { verdict, blockers, ...(target ? { target } : {}) };
}

export function reviewVerdictOk(body: string): boolean {
  return verdictInBody(body) === "ok";
}

async function reviewVerdict(
  deps: ReleaseDeps,
  show: TaskShow,
  delegation: DelegationRow,
): Promise<"ok" | "missing" | "not-ok"> {
  const comments = (show.comments ?? [])
    .filter((c) => c.kind === "agent" && c.threadId === delegation.thread_id)
    .sort((a, b) => (a.createdAt ?? "").localeCompare(b.createdAt ?? ""));
  const last = comments.at(-1);
  // §17 r31: a verdict line in the last agent comment decides; a
  // comment WITHOUT the JSON line falls through to the thread's last
  // message instead of counting "not OK".
  if (last?.body) {
    const v = verdictInBody(last.body);
    if (v) return v;
  }
  // §17.3 (мелко 5): no verdict comment — the reviewer's own thread
  // output is the fallback source (a report sent as the final message
  // without a task comment still counts).
  if (delegation.thread_id) {
    try {
      const res = await deps.threads.output({
        threadId: delegation.thread_id,
      });
      const out = res?.output;
      if (out) {
        const v = verdictInBody(out);
        if (v) return v;
      }
    } catch {
      // an unreadable thread output counts as no verdict
    }
  }
  return "missing";
}

/** §35.8: a spec-only review never proves code. The kind rides in the
 * dispatch attach; the bare level name covers legacy/explicit rows. */
function isSpecReviewDelegation(d: DelegationRow): boolean {
  if (d.level === "spec_review") return true;
  if (!d.attach) return false;
  try {
    const parsed = JSON.parse(d.attach) as { kind?: unknown } | null;
    return parsed?.kind === "spec_review";
  } catch {
    return false;
  }
}

async function reviewRefResolvesToSha(
  deps: ReleaseDeps,
  repo: string | null,
  ref: string,
  sha: string,
): Promise<boolean> {
  const clean = ref.trim();
  if (clean === sha) return true;
  if (!repo || clean.length < 7 || clean.length >= 40 || !/^[0-9a-fA-F]+$/.test(clean)) {
    return false;
  }
  const res = await deps.cmd.run(
    "git",
    ["-C", repo, "rev-parse", "--verify", "--quiet", `${clean}^{commit}`],
    { timeoutMs: 10_000 },
  );
  return res.exitCode === 0 && res.stdout.trim() === sha;
}

function releaseLevelRole(
  policy: Policy | null | undefined,
  level: string,
): string {
  return level === AUDIT_LEVEL ? "release-audit" : levelRole(policy, level);
}

/** custom-roles §12.1 п.11 / release §2 шаг 1: one review-row selector.
 * `release-audit` is NEVER a step-1 review, even when policy gives that
 * level role auditor; a pinned pack counts only when both the current
 * level role and the pinned revision archetype are auditor. */
export function isReleaseReviewRow(
  d: DelegationRow,
  policy: Policy | null | undefined,
  rolePackRevision?: (rev: number) => { extends?: string } | undefined,
): boolean {
  if (d.level === AUDIT_LEVEL) return false;
  if (levelRole(policy, d.level) !== "auditor") return false;
  if (d.role_pack_rev == null) return true;
  return rolePackRevision?.(d.role_pack_rev)?.extends === "auditor";
}

/** A code-level round with a result makes the task code-bearing even when
 * the final commit sitting on the branch tip is documentation-only. */
function hasCodeExecutorRound(
  policy: Policy | null | undefined,
  rows: DelegationRow[],
): boolean {
  return rows.some(
    (d) =>
      releaseLevelRole(policy, d.level) === "executor" &&
      !isSpecLevel(policy, d.level) &&
      (Boolean(d.result_sha) || (d.result_commits ?? 0) > 0),
  );
}

interface PublishRangeCodeCheck {
  checked: boolean;
  hasCode: boolean;
  gitError: boolean;
}

/** Inspect the publish range against the first usable target ref. The
 * merge-base diff is the range that would actually be published; absent or
 * unreadable refs leave the range unproven (`checked: false`). */
async function inspectPublishRangeForCode(
  deps: ReleaseDeps,
  repo: string,
  sha: string,
  targetBranch?: string,
): Promise<PublishRangeCodeCheck> {
  const refs = [
    ...(targetBranch ? [`origin/${targetBranch}`] : []),
    "origin/main",
    "main",
  ].filter((ref, index, all) => all.indexOf(ref) === index);
  let sawRef = false;
  let gitError = false;
  for (const ref of refs) {
    const exists = await deps.cmd.run(
      "git",
      ["-C", repo, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`],
      { timeoutMs: 10_000 },
    );
    if (exists.exitCode !== 0) continue;
    sawRef = true;
    const mergeBase = await deps.cmd.run(
      "git",
      ["-C", repo, "merge-base", ref, sha],
      { timeoutMs: 10_000 },
    );
    const base = mergeBase.stdout.trim().split("\n")[0]?.trim();
    if (mergeBase.exitCode !== 0 || !base) {
      gitError = true;
      continue;
    }
    const diff = await deps.cmd.run(
      "git",
      ["-C", repo, "diff", "--name-only", base, sha],
      { timeoutMs: 30_000 },
    );
    if (diff.exitCode !== 0) {
      gitError = true;
      continue;
    }
    const files = diff.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    return {
      checked: true,
      hasCode: files.some((file) => isCodePath(file)),
      gitError: false,
    };
  }
  return { checked: false, hasCode: false, gitError: gitError || !sawRef };
}

/** `spec_review` may satisfy the release review gate only for a branch
 * proven to carry no code: no code-level round in the task and no code path
 * in the target-relative publish diff. Every doubt is fail-closed. */
async function confirmedDocsOnlyRelease(
  deps: ReleaseDeps,
  policy: Policy | null | undefined,
  rows: DelegationRow[],
  opts: { repo?: string | null; sha?: string | null; targetBranch?: string },
): Promise<boolean> {
  if (hasCodeExecutorRound(policy, rows)) return false;
  if (!opts.repo || !opts.sha) return false;
  const range = await inspectPublishRangeForCode(
    deps,
    opts.repo,
    opts.sha,
    opts.targetBranch,
  );
  return range.checked && !range.hasCode;
}

async function configuredTargetBranchHint(
  deps: ReleaseDeps,
  projectId: string | null | undefined,
  repo?: string | null,
): Promise<string | undefined> {
  try {
    const cfg = deps.loadReleaseConfig().config;
    if (!cfg) return undefined;
    if (repo) {
      try {
        const settingsProject = await settingsProjectId(
          deps,
          repo,
          projectId ?? "",
          cfg,
        );
        return resolveProject(cfg, settingsProject).target.branch;
      } catch {
        return undefined;
      }
    }
    if (projectId && cfg.projects[projectId]?.target?.branch) {
      return cfg.projects[projectId].target.branch;
    }
    return cfg.defaults.target?.branch;
  } catch {
    return undefined;
  }
}

/** §2 step 1 — everything the pipeline refuses on, as one list. */
async function acceptTask(
  input: ReleaseInput,
  deps: ReleaseDeps,
): Promise<{
  taskKey: string;
  executor: DelegationRow;
  /** §58.2: the settled task project; null — none in the tracker or records. */
  taskProjectId: string | null;
}> {
  const t = deps.t ?? T_RU;
  const { key, show, taskProjectId } = await resolveTask(deps, input);
  const missing: string[] = [];

  // §2.3 r24: levels carry a `role` — executors do the work, auditor
  // levels (any name) review it; release-audit stays its own thing.
  const policy = (await deps.loadPolicy()).policy;
  const roleOf = (level: string) =>
    level === AUDIT_LEVEL ? "release-audit" : levelRole(policy, level);

  const taskDelegations = deps.store.delegationsByTask(key);
  let executor = taskDelegations.find(
    (d) => roleOf(d.level) === "executor" && d.status === "done",
  );
  if (!executor) missing.push(t("rel.missingNoDone"));
  // §4.1 r28.1: a «задача без кода» round that produced no commits has
  // nothing to publish — a hard refusal before the sha/review gate.
  if (
    executor &&
    executor.no_code === 1 &&
    (executor.result_commits ?? 0) === 0
  ) {
    // Release candidate provenance & successor contract (§31.9, release §2):
    // For transferred/legacy work on a fresh base where the verifier confirms a SHA (no_code=1, result_commits=0),
    // candidate selection requires:
    // 1. An existing release artifact for this task in the same project (store.latestReleaseByTask(key)).
    // 2. An accepted review strictly on candidateSha in the same project.
    // 3. Proven transfer from the release artifact to candidateSha:
    //    either identical, git ancestry, or tree diff restricted to non-production (tests/docs/fixtures) files.
    const candidateSha = executor.result_sha;
    let transferProven = false;
    let artifactProjectId: string | undefined;

    const prevRelease = deps.store.latestReleaseByTask(key);
    if (
      candidateSha &&
      candidateSha.length === 40 &&
      prevRelease?.head_sha &&
      prevRelease.project_id &&
      (!executor.project_id || executor.project_id === prevRelease.project_id)
    ) {
      artifactProjectId = prevRelease.project_id;
      const acceptedReview = deps.store.getLatestAcceptedReview?.(key, candidateSha);
      const reviewProjectMatches =
        acceptedReview &&
        (!acceptedReview.delegation.project_id ||
          acceptedReview.delegation.project_id === artifactProjectId);

      if (
        reviewProjectMatches &&
        acceptedReview.reviewedSha === candidateSha &&
        acceptedReview.delegation.status === "done"
      ) {
        if (prevRelease.head_sha === candidateSha) {
          transferProven = true;
        } else {
          // Resolve working copy to verify git tree relationship
          const execThread = executor.thread_id
            ? await deps.threads.get({ threadId: executor.thread_id }).catch(() => null)
            : null;
          const repo = execThread?.environmentPath ?? prevRelease.repo_root ?? prevRelease.repo_path;
          if (repo) {
            const chkPrev = await deps.cmd.run(
              "git",
              ["-C", repo, "cat-file", "-e", `${prevRelease.head_sha}^{commit}`],
              { timeoutMs: 10_000 },
            );
            const chkCand = await deps.cmd.run(
              "git",
              ["-C", repo, "cat-file", "-e", `${candidateSha}^{commit}`],
              { timeoutMs: 10_000 },
            );
            if (chkPrev.exitCode === 0 && chkCand.exitCode === 0) {
              const diffRes = await deps.cmd.run(
                "git",
                ["-C", repo, "diff", "--name-only", prevRelease.head_sha, candidateSha],
                { timeoutMs: 10_000 },
              );
              if (diffRes.exitCode === 0) {
                const changedFiles = diffRes.stdout
                  .trim()
                  .split("\n")
                  .map((s) => s.trim())
                  .filter(Boolean);
                const isTestOrDocFile = (file: string) =>
                  /((^|\/)(tests?|fixtures|docs|specs?)\/|\.(test|spec)\.[a-zA-Z0-9]+$|\.md$)/i.test(file);
                if (changedFiles.length > 0 && changedFiles.every(isTestOrDocFile)) {
                  transferProven = true;
                }
              }
            }
          }
        }
      }
    }

    if (transferProven && artifactProjectId) {
      executor = {
        ...executor,
        no_code: 0,
        result_commits: 1,
        project_id: artifactProjectId,
        coordinator_thread_id:
          executor.coordinator_thread_id ?? prevRelease?.coordinator_thread_id,
      };
    } else {
      throw new OrchestratorError(
        "release-refused",
        t("rel.noCode", { key }),
      );
    }
  }

  // §17.3 (Б4): the review gate is bound to the published sha — a
  // plain executor result needs an OK review on its `result_sha`
  // («Проверяемый итог: коммит <sha>» rides in the review's
  // `continue_from`). A merged result's gate needs the branch tip, so
  // it lives in `reviewGate` at the start of the pipeline (tip review OR
  // per-delegation `merged_sha` reviews, §17.3 по ревью PLUG-210).
  const requiredSha = executor
    ? executor.merge_status === "merged"
      ? executor.merged_sha
      : executor.result_sha
    : null;
  if (executor && !requiredSha) {
    missing.push(t("rel.missingNoSha"));
  } else if (executor && executor.merge_status !== "merged") {
    let execThreadCache: ReleaseThreadDto | null | undefined;
    let execThreadLoaded = false;
    const reviewRepo = async (): Promise<string | null> => {
      if (!execThreadLoaded) {
        execThreadLoaded = true;
        execThreadCache = executor.thread_id
          ? await deps.threads.get({ threadId: executor.thread_id }).catch(() => null)
          : null;
      }
      return execThreadCache?.environmentPath ?? null;
    };

    // Exact canonical full Git SHA match without prefix diluting. A plain
    // code review is always preferred; a spec-only review is considered
    // separately and only after the publish range is proven docs-only.
    const findReviewBound = async (
      specReviews: boolean,
    ): Promise<DelegationRow | undefined> => {
      const matchesKind = (d: DelegationRow) =>
        isReleaseReviewRow(d, policy, (rev) => deps.store.rolePackRevision(rev)) &&
        (specReviews ? isSpecReviewDelegation(d) : !isSpecReviewDelegation(d));
      const exact = taskDelegations.find(
        (d) => matchesKind(d) && d.continue_from === requiredSha,
      );
      if (exact || !requiredSha) return exact;
      const repo = await reviewRepo();
      if (!repo) return undefined;
      for (const d of taskDelegations) {
        if (!matchesKind(d) || !d.continue_from) continue;
        if (await reviewRefResolvesToSha(deps, repo, d.continue_from, requiredSha)) {
          return d;
        }
      }
      return undefined;
    };

    let review = await findReviewBound(false);
    if (
      !review &&
      taskDelegations.some(
        (d) => isReleaseReviewRow(d, policy, (rev) => deps.store.rolePackRevision(rev)) && isSpecReviewDelegation(d),
      )
    ) {
      const repo = await reviewRepo();
      const docsOnly = await confirmedDocsOnlyRelease(deps, policy, taskDelegations, {
        repo,
        sha: requiredSha,
        targetBranch: await configuredTargetBranchHint(
          deps,
          executor.project_id ?? taskProjectId,
          repo,
        ),
      });
      if (docsOnly) review = await findReviewBound(true);
    }
    if (!review) {
      missing.push(
        t("rel.missingNoReview", { sha7: requiredSha!.slice(0, 7) }),
      );
    } else if (review.status !== "done") {
      missing.push(
        t("rel.missingReviewStatus", {
          sha7: requiredSha!.slice(0, 7),
          level: review.level,
          status: review.status,
        }),
      );
    } else {
      const v = await reviewVerdict(deps, show, review);
      if (v === "missing") {
        missing.push(t("rel.verdictMissing"));
      } else if (v === "not-ok") {
        missing.push(t("rel.verdictNotOk"));
      }
    }
  }

  // §25 (r33.4): no `coordinator_thread_id` equality here — the
  // runRelease entry gate already proved the caller's orchestrator
  // role, and any orchestrator thread may release another
  // coordinator's delegation.
  if (missing.length) {
    throw new OrchestratorError(
      "release-refused",
      t("rel.acceptFailed", { key, missing: missing.join("; ") }),
    );
  }
  // §5.6 п.4а (r34.1): release marks both the caller and the delegation coordinator active
  if (executor?.coordinator_thread_id) {
    deps.markCoordinatorAction?.(executor.coordinator_thread_id);
  }
  return {
    taskKey: key,
    executor: executor!,
    taskProjectId,
  };
}

// ── Step 2: ветка / sync ───────────────────────────────────────────────

async function gitRefExists(
  deps: ReleaseDeps,
  repo: string,
  ref: string,
): Promise<boolean> {
  const res = await deps.cmd.run(
    "git",
    ["-C", repo, "rev-parse", "--verify", "--quiet", ref],
    { timeoutMs: 30_000 },
  );
  return res.exitCode === 0;
}

type ReleaseHeaderMerge =
  | { ok: true; files: HeaderMergeFile[]; oids: ReadonlyMap<string, string> }
  | { ok: false; detail?: string };

const HEADER_MERGE_LISTED_FILES = 5;

/**
 * §57.4 пп. 1–2 (r34.89, PLUG-607): finishes a merge stopped on document
 * headers only — writes, stages and commits it with the hooks on. Any refusal
 * leaves the abort to the caller.
 */
async function finishHeaderMerge(
  deps: ReleaseDeps,
  repo: string,
  opts: { message: string; lockHeld: () => boolean },
): Promise<ReleaseHeaderMerge> {
  const t = deps.t ?? T_RU;
  const plan = await planHeaderMerge(deps.cmd, repo, t);
  if (!plan.ok) {
    if (plan.bodyPaths.length > 0) {
      const more = plan.bodyPaths.length - HEADER_MERGE_LISTED_FILES;
      return {
        ok: false,
        detail: t("rel.mergeConflictFiles", {
          files:
            plan.bodyPaths.slice(0, HEADER_MERGE_LISTED_FILES).join(", ") +
            (more > 0 ? ` (+${more})` : ""),
        }),
      };
    }
    return {
      ok: false,
      detail: plan.reason ? t("rel.headerMergeFailed", { reason: plan.reason }) : undefined,
    };
  }
  if (!opts.lockHeld()) return { ok: false };
  const oids = await stageHeaderMerge(deps.cmd, repo, plan.files);
  if (!oids || !opts.lockHeld()) {
    return {
      ok: false,
      detail: t("rel.headerMergeFailed", { reason: t("hdr.writeFailed") }),
    };
  }
  // The server process may carry an agent's BB_THREAD_ID; the pre-commit role
  // rules judge that agent's copies, not the pipeline's own commit. The leak,
  // target and project hooks do not read it and still run.
  const commit = await deps.cmd.run("git", ["-C", repo, "commit", "-m", opts.message], {
    timeoutMs: 300_000,
    env: { BB_THREAD_ID: undefined },
  });
  if (commit.exitCode !== 0) {
    const out = (commit.stderr.trim() || commit.stdout.trim() || t("rel.noOutput")).slice(-400);
    return { ok: false, detail: t("rel.headerMergeCommitFailed", { out }) };
  }
  return { ok: true, files: plan.files, oids };
}

async function unreviewedMovedHeadError(
  deps: ReleaseDeps,
  repo: string,
  branch: string,
  taskKey: string,
  expectedSha: string,
  actualSha: string,
  t: T,
): Promise<OrchestratorError> {
  const extra = actualSha
    ? (
        await git(deps, repo, ["rev-list", `${expectedSha}..${actualSha}`], {
          allowFail: true,
        })
      )
        .split("\n")
        .filter(Boolean)
    : [];
  return new OrchestratorError(
    "unreviewed-commits",
    extra.length
      ? t("rel.syncCommitsExtra", {
          taskKey,
          branch,
          sha7: expectedSha.slice(0, 7),
          list: extra.map((x) => x.slice(0, 7)).join(", "),
        })
      : t("rel.syncCommitsHead", {
          taskKey,
          branch,
          sha7: expectedSha.slice(0, 7),
          head: actualSha ? actualSha.slice(0, 7) : "?",
        }),
    t("rel.syncCommitsHint"),
  );
}

async function assertExpectedHead(
  deps: ReleaseDeps,
  repo: string,
  branch: string,
  taskKey: string,
  expectedSha: string,
  t: T,
  verifyFlag = false,
): Promise<void> {
  const currentHead = await git(
    deps,
    repo,
    verifyFlag ? ["rev-parse", "--verify", "HEAD"] : ["rev-parse", "HEAD"],
  );
  if (currentHead !== expectedSha) {
    throw await unreviewedMovedHeadError(
      deps,
      repo,
      branch,
      taskKey,
      expectedSha,
      currentHead,
      t,
    );
  }
}

async function syncBranch(
  deps: ReleaseDeps,
  repo: string,
  branch: string,
  project: ResolvedProject,
  ctx: {
    taskKey: string;
    expectedSha: string;
    /** §64.7 п.6: the project of the target's admission. */
    projectId: string | null;
    lock?: { lockPath: string; owner: string; gitDir: string };
    /** Recorded if sync aborted on branch move so coordinator restore will not
     * check out the moved published branch. */
    onBranchMoved?: (sha: string) => void;
  },
): Promise<{
  baseSha: string;
  remoteBaseSha: string | null;
  postSyncSha: string;
  /** §17.3 (ревью PLUG-216 Б1): only the commits the pipeline itself
   * created during the sync — the merge commit, or the rewritten
   * commits a rebase produced (matched by patch-id). Never the whole
   * `expectedSha..HEAD` range: a foreign commit in it stays foreign. */
  pipelineShas: string[];
}> {
  const t = deps.t ?? T_RU;
  const mgit: MergeGit = (args, opts) =>
    deps.cmd.run("git", ["-C", repo, ...args], {
      timeoutMs: opts?.timeoutMs ?? 120_000,
    });
  const dirty = await git(deps, repo, ["status", "--porcelain"]);
  if (dirty) {
    throw new OrchestratorError(
      "release-refused",
      t("rel.dirty"),
      t("rel.dirtyHint"),
    );
  }
  await git(deps, repo, ["fetch", "origin"], { timeoutMs: 180_000 });
  // §17.3 (ревью PLUG-216 Б1): the step-1 gate vetted `expectedSha` —
  // between it and this fetch (the tasks show, the release row, up to
  // 180 s of network) a revived executor can land a commit no review
  // covers. Re-verify the tip BEFORE the pipeline mutates it.
  await assertExpectedHead(deps, repo, branch, ctx.taskKey, ctx.expectedSha, t);
  const target = `origin/${project.target.branch}`;
  const remoteBaseSha = (await gitRefExists(deps, repo, target))
    ? await git(deps, repo, ["rev-parse", target])
    : null;
  // §64.7 п.6: the target may have moved with this fetch. From here on the
  // checked commit is used, never the name again.
  if (remoteBaseSha) {
    await requirePublicAdmission({ store: deps.store, repoRoot: repo, ref: remoteBaseSha, projectId: ctx.projectId, t });
  }
  const pipelineShas: string[] = [];
  let verifiedTip = ctx.expectedSha;
  if (remoteBaseSha) {
    if (project.sync === "rebase") {
      // §2: rebase only for never-pushed branches.
      const remote = await git(
        deps,
        repo,
        ["ls-remote", "--heads", "origin", branch],
        { timeoutMs: 60_000 },
      );
      if (remote.trim()) {
        throw new OrchestratorError(
          "release-refused",
          t("rel.branchPushed", { branch }),
          t("rel.branchPushedHint"),
        );
      }
      // §17.3 (ревью PLUG-216 Б1): before the rebase, the patch-ids of
      // the range it will rewrite — after it, every commit over the
      // remote base must be one of those rewrites, or it is foreign.
      const preShas = (
        await git(deps, repo, [
          "rev-list",
          `${remoteBaseSha}..${ctx.expectedSha}`,
        ])
      )
        .split("\n")
        .filter(Boolean);
      const preIds = new Set<string>();
      const preNoId = new Map<string, number>();
      for (const sha of preShas) {
        const id = await patchId(deps, repo, sha);
        if (id) preIds.add(id);
        else {
          const key = await emptyCommitKey(deps, repo, sha);
          preNoId.set(key, (preNoId.get(key) ?? 0) + 1);
        }
      }
      if (ctx.lock) assertLockOwned(ctx.lock.lockPath, ctx.lock.owner, t);
      // §64.7 п.6 (r34.97): final HEAD check immediately before `git rebase`.
      await assertExpectedHead(deps, repo, branch, ctx.taskKey, ctx.expectedSha, t, true);
      if (ctx.lock) {
        recordLockSync(ctx.lock.lockPath, ctx.lock.owner, ctx.lock.gitDir, {
          kind: "rebase",
          branch,
          sha: ctx.expectedSha,
        });
      }
      const res = await deps.cmd.run(
        "git",
        ["-C", repo, "rebase", remoteBaseSha],
        { timeoutMs: 300_000 },
      );
      if (res.exitCode !== 0) {
        const curRef = await git(
          deps,
          repo,
          ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`],
          { allowFail: true },
        );
        const branchMoved = curRef !== ctx.expectedSha;
        if (!ctx.lock || lockOwnedBy(ctx.lock.lockPath, ctx.lock.owner)) {
          await abortSyncSafely(mgit, ctx.lock?.gitDir ?? null, {
            kind: "rebase",
            branch,
            sha: ctx.expectedSha,
          });
          if (ctx.lock) clearLockSync(ctx.lock.lockPath, ctx.lock.owner);
        }
        if (branchMoved) {
          ctx.onBranchMoved?.(ctx.expectedSha);
          throw await unreviewedMovedHeadError(
            deps,
            repo,
            branch,
            ctx.taskKey,
            ctx.expectedSha,
            curRef,
            t,
          );
        }
        throw new OrchestratorError(
          "release-refused",
          t("rel.rebaseConflict", { target }),
        );
      }
      const preShaSet = new Set(preShas);
      const head = await git(deps, repo, ["rev-parse", "HEAD"]);
      if (head === ctx.expectedSha && ctx.lock) {
        clearLockSync(ctx.lock.lockPath, ctx.lock.owner);
      }
      const postShas = (
        await git(deps, repo, ["rev-list", `${remoteBaseSha}..${head}`])
      )
        .split("\n")
        .filter(Boolean);
      const foreign: string[] = [];
      for (const sha of postShas) {
        const id = await patchId(deps, repo, sha);
        if (id && preIds.has(id)) continue;
        // an empty-diff commit carries no patch-id — allow it only if
        // the pre-rebase range had the same author+message commit (a
        // rebase drops or keeps them, but never creates new ones).
        if (!id) {
          const key = await emptyCommitKey(deps, repo, sha);
          const left = preNoId.get(key) ?? 0;
          if (left > 0) {
            preNoId.set(key, left - 1);
            continue;
          }
        }
        foreign.push(sha);
      }
      if (foreign.length) {
        throw new OrchestratorError(
          "unreviewed-commits",
          t("rel.rebaseForeign", {
            taskKey: ctx.taskKey,
            branch,
            list: foreign.map((x) => x.slice(0, 7)).join(", "),
          }),
          t("rel.stopHint"),
        );
      }
      // only genuinely rewritten commits are pipeline-made — an
      // unchanged sha (no-op rebase) is the executor's own work.
      pipelineShas.push(...postShas.filter((x) => !preShaSet.has(x)));
      verifiedTip = head;
    } else {
      // §16.6: an explicit `-m` — the default merge message embeds the
      // source and target branch names, which the leak scan must not see.
      if (ctx.lock) assertLockOwned(ctx.lock.lockPath, ctx.lock.owner, t);
      // §64.7 п.6 (r34.97): final HEAD check immediately before `git merge`.
      await assertExpectedHead(deps, repo, branch, ctx.taskKey, ctx.expectedSha, t, true);
      if (ctx.lock) {
        recordLockSync(ctx.lock.lockPath, ctx.lock.owner, ctx.lock.gitDir, {
          kind: "merge",
          branch,
          sha: ctx.expectedSha,
        });
      }
      const res = await deps.cmd.run(
        "git",
        [
          "-C",
          repo,
          "merge",
          "-m",
          `merge ${remoteBaseSha.slice(0, 7)}`,
          remoteBaseSha,
        ],
        { timeoutMs: 300_000 },
      );
      let headerMerge: Extract<ReleaseHeaderMerge, { ok: true }> | null = null;
      if (res.exitCode !== 0) {
        const lockHeld = () =>
          !ctx.lock || lockOwnedBy(ctx.lock.lockPath, ctx.lock.owner);
        // §64.7 п.6 (r34.97): if the published branch moved during `git merge`,
        // detach HEAD to `expectedSha` before `merge --abort` so the moved tip
        // is neither overwritten nor checked out.
        const curRef = await git(
          deps,
          repo,
          ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`],
          { allowFail: true },
        );
        if (curRef !== ctx.expectedSha) {
          if (lockHeld()) {
            await abortSyncSafely(mgit, ctx.lock?.gitDir ?? null, {
              kind: "merge",
              branch,
              sha: ctx.expectedSha,
            });
            if (ctx.lock) clearLockSync(ctx.lock.lockPath, ctx.lock.owner);
          }
          ctx.onBranchMoved?.(ctx.expectedSha);
          throw await unreviewedMovedHeadError(
            deps,
            repo,
            branch,
            ctx.taskKey,
            ctx.expectedSha,
            curRef,
            t,
          );
        }
        // §57.4 (PLUG-607): a conflict in document headers only is finished here.
        // A timed-out merge may still be half-written — nothing to build on.
        const attempt: ReleaseHeaderMerge =
          !res.timedOut && lockHeld()
            ? await finishHeaderMerge(deps, repo, {
                message: `merge ${remoteBaseSha.slice(0, 7)}`,
                lockHeld,
              })
            : { ok: false };
        if (!attempt.ok) {
          const afterAttemptRef = await git(
            deps,
            repo,
            ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`],
            { allowFail: true },
          );
          if (afterAttemptRef !== ctx.expectedSha) {
            if (lockHeld()) {
              await abortSyncSafely(mgit, ctx.lock?.gitDir ?? null, {
                kind: "merge",
                branch,
                sha: ctx.expectedSha,
              });
              if (ctx.lock) clearLockSync(ctx.lock.lockPath, ctx.lock.owner);
            }
            ctx.onBranchMoved?.(ctx.expectedSha);
            throw await unreviewedMovedHeadError(
              deps,
              repo,
              branch,
              ctx.taskKey,
              ctx.expectedSha,
              afterAttemptRef,
              t,
            );
          }
          // A commit that did land is undone by the release's own copy restore,
          // which needs the lock's `sync:` line.
          const head = await git(deps, repo, ["rev-parse", "HEAD"], { allowFail: true });
          const landed = head !== "" && head !== ctx.expectedSha;
          if (lockHeld() && !landed) {
            await git(deps, repo, ["merge", "--abort"], { allowFail: true });
            if (ctx.lock) clearLockSync(ctx.lock.lockPath, ctx.lock.owner);
          }
          throw new OrchestratorError(
            "release-refused",
            t("rel.mergeConflict", { target }) + (attempt.detail ? `; ${attempt.detail}` : ""),
          );
        }
        headerMerge = attempt;
      }
      // §17.3 (ревью PLUG-216 Б1): the only tips the sync may leave are
      // the pipeline's own merge commit (first parent the vetted tip,
      // second the remote base), a fast-forward onto the remote base,
      // or the unchanged `expectedSha`. Anything else is foreign work
      // landed mid-sync.
      const head = await git(deps, repo, ["rev-parse", "HEAD"]);
      if (head === ctx.expectedSha && ctx.lock) {
        clearLockSync(ctx.lock.lockPath, ctx.lock.owner);
      }
      if (head !== ctx.expectedSha) {
        const parents = (
          await git(deps, repo, ["rev-list", "--parents", "-n", "1", head])
        )
          .trim()
          .split(/\s+/);
        const isPipelineMerge =
          parents.length === 3 &&
          parents[1] === ctx.expectedSha &&
          parents[2] === remoteBaseSha;
        const isFastForward =
          head === remoteBaseSha &&
          (await isAncestor(deps, repo, ctx.expectedSha, remoteBaseSha));
        if (
          isPipelineMerge &&
          headerMerge &&
          !(await treeHoldsFiles(deps.cmd, repo, head, headerMerge.oids))
        ) {
          throw new OrchestratorError(
            "release-refused",
            `${t("rel.mergeConflict", { target })}; ${t("rel.headerMergeCommitDiffers")}`,
          );
        }
        if (isPipelineMerge) {
          pipelineShas.push(head);
          for (const file of headerMerge?.files ?? []) {
            deps.log?.info?.(
              `orchestrator: release ${ctx.taskKey}: header merged ${file.path} r${file.oldRev ?? "—"} -> r${file.newRev ?? "—"}`,
            );
          }
        }
        if (!isPipelineMerge && !isFastForward) {
          const extra = (
            await git(deps, repo, [
              "rev-list",
              `${ctx.expectedSha}..${head}`,
              "--not",
              remoteBaseSha,
            ])
          )
            .split("\n")
            .filter(Boolean);
          throw new OrchestratorError(
            "unreviewed-commits",
            t("rel.syncCommitsExtra", {
              taskKey: ctx.taskKey,
              branch,
              sha7: ctx.expectedSha.slice(0, 7),
              list: extra.length
                ? extra.map((x) => x.slice(0, 7)).join(", ")
                : head.slice(0, 7),
            }),
            t("rel.stopHint"),
          );
        }
        verifiedTip = head;
      } else {
        verifiedTip = ctx.expectedSha;
      }
    }
  }
  // §17.3 (ревью PLUG-216 Б1): the post-sync tip is the one sync itself
  // verified — not a fresh `rev-parse` whose tiny gap would let a commit
  // slipped in between pass the checks-window comparison below.
  const postSyncSha = verifiedTip;
  const baseSha = remoteBaseSha
    ? await git(deps, repo, ["merge-base", target, "HEAD"])
    : EMPTY_TREE_SHA;
  return { baseSha, remoteBaseSha, postSyncSha, pipelineShas };
}

// ── Step 3: проверки проекта ───────────────────────────────────────────

/** PLUG-288: how many trailing lines of EACH stream a failed check
 * report keeps. The old `stderr + stdout` tail mixed two independently
 * collected streams into one order (npm/tsc write to stderr, the check
 * script to stdout) and could push the failure summary out of the log. */
const CHECK_TAIL_LINES = 20;

/** PLUG-288: the summary line a checks script writes when a plugin
 * fails — `check-changed-plugins: FAILED: <plugin>` (the bare `FAILED:`
 * form is accepted too). Lifted into the report header so a long test
 * log cannot hide it beyond the tail. */
const CHECK_FAILED_LINE = /^\s*(?:[\w.-]+:\s*)?FAILED:/;

/** PLUG-288: one stream's tail with its own label — stdout and stderr
 * are reported as separate blocks, each in its original line order. */
function checkStreamTail(
  t: T,
  stream: "stdout" | "stderr",
  text: string,
): string {
  const trimmed = text.replace(/\s+$/, "");
  if (trimmed === "") return "";
  const lines = trimmed.split("\n").slice(-CHECK_TAIL_LINES);
  return t(
    stream === "stdout" ? "rel.checkStdout" : "rel.checkStderr",
    { lines: lines.length, tail: lines.join("\n") },
  );
}

/** PLUG-288: the whole refusal text: header (check, exit code, the
 * explicitly extracted failure line) followed by separate stdout and
 * stderr tails. */
export function formatCheckFailure(
  t: T,
  check: string,
  res: { stdout?: string; stderr?: string; exitCode: number | null },
  customHeader?: string,
): string {
  const stdout = res.stdout ?? "";
  const stderr = res.stderr ?? "";
  const failed = [
    ...new Set(
      `${stderr}\n${stdout}`
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => CHECK_FAILED_LINE.test(line)),
    ),
  ];
  const parts = [
    customHeader ?? t("rel.checkFailed", { check, code: res.exitCode }),
  ];
  parts.push(...failed);
  for (const stream of ["stdout", "stderr"] as const) {
    const block = checkStreamTail(
      t,
      stream,
      stream === "stdout" ? stdout : stderr,
    );
    if (block !== "") parts.push(block);
  }
  return parts.join("\n");
}

interface ReleaseCopyRestore {
  branch: string;
  head: string | null;
  lockPath: string;
  owner: string;
}

// §48.1 п.5: activeReleaseCopies and restoringReleaseCopies live in
// OrchestratorInstanceState (no module-level maps shared across instances).
function restorePendingReleaseCopy(
  deps: ReleaseDeps,
  row: ReleaseRow,
  restoreHeadOverride?: string | null,
): Promise<string | null> {
  const { restore_owner: owner, restore_branch: branch, restore_lock_path: lockPath } = row;
  if (owner === null || branch === null || lockPath === null) {
    return Promise.resolve(null);
  }
  const inst = instOf(deps);
  const inFlight = inst.restoringReleaseCopies.get(owner);
  if (inFlight) return inFlight;
  const restore = async () => {
    const mgit: MergeGit = (args, opts) =>
      deps.cmd.run("git", ["-C", row.repo_path, ...args], {
        timeoutMs: opts?.timeoutMs ?? 120_000,
      });
    try {
      const error = await restoreReleaseCopyLock(
        mgit,
        lockPath,
        owner,
        branch,
        row.restore_head ?? restoreHeadOverride ?? null,
        deps.t ?? T_RU,
        {
          repo: row.repo_path,
          instanceState: inst,
          instanceId: inst.instanceId,
          store: deps.store,
          now: deps.now,
        },
      );
      if (!error) deps.store.completeReleaseCopyRestore(row.id, owner);
      return error;
    } catch (e) {
      if (e instanceof OrchestratorError && e.code === PLUGIN_RELOADING_CODE) {
        // §48.3 п.8: ворота закрыты — насос ждёт следующего такта.
        return null;
      }
      if (isPluginDisposedError(e)) return null;
      throw e;
    }
  };
  const attempt = restore()
    .catch(message)
    .finally(() => {
      if (inst.restoringReleaseCopies.get(owner) === attempt) {
        inst.restoringReleaseCopies.delete(owner);
      }
    });
  inst.restoringReleaseCopies.set(owner, attempt);
  return attempt;
}

async function clearReleaseWorktreeAfterChecks(
  deps: ReleaseDeps,
  releaseId: number,
): Promise<void> {
  const inst = instOf(deps);
  const row = deps.store.getRelease(releaseId);
  if (!row || deps.store.releaseHasRunningChecks(releaseId)) return;
  if (row.restore_owner === null) {
    deps.store.clearReleaseWorktreePath(releaseId);
  } else if (!inst.activeReleaseCopies.has(row.restore_owner)) {
    const error = await restorePendingReleaseCopy(deps, row);
    if (error) {
      deps.log?.warn?.(`orchestrator release: restore copy ${row.repo_path}: ${error}`);
    }
  }
}

export const CHECK_LOCK_TIMEOUT_MAX_SEC = 7200;
const CHECKS_QUEUE_BUSY_PREFIX = "check-changed-plugins: run queue busy";
const OUTPUT_WRITE_WINDOW_MS = 5_000;

/** §2 r11.22 (PLUG-483): бюджет ожидания общего замка проверок (с) — половина
 * checksMinutes, но не выше верхней границы сценария (7200 с). */
export function checksLockTimeoutSec(checksMinutes: number): number {
  const raw = Math.floor(checksMinutes * 30);
  if (!Number.isFinite(raw) || raw < 0) return 0;
  return Math.min(raw, CHECK_LOCK_TIMEOUT_MAX_SEC);
}

/** §2 r11.22 (PLUG-483): окружение команд `checks` — бюджет ожидания замка и
 * удаление унаследованного BB_CHECK_LOCK_HELD (плагин замок не держит). */
export function checksLockEnv(checksMinutes: number): {
  env: Record<string, string>;
  unsetEnv: readonly string[];
} {
  return {
    env: {
      BB_CHECK_LOCK_TIMEOUT_SEC: String(checksLockTimeoutSec(checksMinutes)),
    },
    unsetEnv: ["BB_CHECK_LOCK_HELD"],
  };
}

function lastNonEmptyLine(text: string): string {
  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const trimmed = lines[i].trim();
    if (trimmed !== "") return trimmed;
  }
  return "";
}

/** §2 r11.22 (PLUG-483): сигнал отказа по очереди проверок — по последней
 * непустой строке stderr (при пустом stderr — по сведённому output). */
export function isChecksQueueBusy(
  res: Pick<SpawnResult, "output" | "stderr">,
): boolean {
  const stderr = res.stderr ?? "";
  const source = stderr.trim() !== "" ? stderr : res.output;
  return lastNonEmptyLine(source).startsWith(CHECKS_QUEUE_BUSY_PREFIX);
}

export interface CheckIsolationDeps {
  platform?: NodeJS.Platform;
  cgroupRoot?: string;
  readFile?: (path: string) => Promise<string>;
  access?: (path: string, mode: number) => Promise<void>;
  writeProcs?: (path: string, content: string) => Promise<void>;
  listGroupPids?: (
    pgid: number,
  ) => Promise<{ pids: string[]; complete: boolean }>;
  findNice?: () => Promise<string | null> | string | null;
  getPriority?: (pid?: number) => number;
  setPriority?: (pid: number, priority: number) => void;
}

export type ChecksCgroupDetection =
  | {
      enabled: true;
      serverGroupPath: string;
      agentsProcsPath: string;
    }
  | {
      enabled: false;
      reason:
        | "not-linux"
        | "no-cgroup-v2"
        | "not-server-group"
        | "agents-group-missing"
        | "agents-group-not-writable";
    };

function parseCgroupV2Path(content: string): string | null {
  const raw = content.replace(/\r?\n$/, "");
  const lines = raw === "" ? [] : raw.split(/\r?\n/);
  if (lines.length !== 1 || !lines[0].startsWith("0::")) return null;
  return lines[0].slice(3);
}

function parseProcStat(
  content: string,
): { state: string; pgid: number; startTime: string } | null {
  const idx = content.lastIndexOf(")");
  if (idx < 0) return null;
  const after = content.slice(idx + 1).trim().split(/\s+/);
  if (after.length < 20) return null;
  const pgid = Number(after[2]);
  const startTime = after[19];
  if (!Number.isFinite(pgid) || !startTime) return null;
  return { state: after[0], pgid, startTime };
}

async function defaultFindNice(): Promise<string | null> {
  if (process.platform === "win32") return null;
  const pathEnv = process.env.PATH ?? "";
  for (const dir of pathEnv.split(delimiter).filter(Boolean)) {
    const candidate = join(dir, "nice");
    try {
      const st = await stat(candidate);
      if (!st.isFile()) continue;
      await access(candidate, fsConstants.X_OK);
      return candidate;
    } catch {
      // keep searching PATH
    }
  }
  return null;
}

/** §2 r11.22 (PLUG-483): построение argv команды checks с nice -n (target − prio). */
export function niceCheckArgv(
  baseArgv: readonly string[],
  niceBin: string | null,
  currentPriority: number,
  targetPriority = DEFAULT_CHECKS_NICE,
): string[] {
  const delta = targetPriority - currentPriority;
  if (!niceBin || !Number.isFinite(delta) || delta <= 0) {
    return [...baseArgv];
  }
  return [niceBin, "-n", String(Math.trunc(delta)), ...baseArgv];
}

/** §2 r11.22 (PLUG-483): определение доступности переноса проверок из серверной
 * cgroup v2 (`…/server`) в соседнюю `../agents/cgroup.procs`. */
export async function detectChecksCgroup(
  deps?: CheckIsolationDeps,
): Promise<ChecksCgroupDetection> {
  const platform = deps?.platform ?? process.platform;
  if (platform !== "linux") {
    return { enabled: false, reason: "not-linux" };
  }
  const readFileFn = deps?.readFile ?? ((p: string) => readFile(p, "utf8"));
  const accessFn = deps?.access ?? access;

  let selfCgroupContent: string;
  try {
    selfCgroupContent = await readFileFn("/proc/self/cgroup");
  } catch {
    return { enabled: false, reason: "no-cgroup-v2" };
  }
  const groupPath = parseCgroupV2Path(selfCgroupContent);
  if (groupPath === null) {
    return { enabled: false, reason: "no-cgroup-v2" };
  }
  if (!groupPath.startsWith("/") || /[\x00-\x1f\x7f]/.test(groupPath)) {
    return { enabled: false, reason: "not-server-group" };
  }
  const segments = groupPath.slice(1).split("/");
  if (
    segments.length === 0 ||
    segments[segments.length - 1] !== "server" ||
    segments.some((s) => s === "" || s === "." || s === "..")
  ) {
    return { enabled: false, reason: "not-server-group" };
  }

  const cgroupRoot = (deps?.cgroupRoot ?? "/sys/fs/cgroup").replace(/\/+$/, "");
  try {
    await accessFn(`${cgroupRoot}/cgroup.controllers`, fsConstants.F_OK);
  } catch {
    return { enabled: false, reason: "no-cgroup-v2" };
  }

  const parentSegments = segments.slice(0, -1);
  const parentPath =
    parentSegments.length > 0 ? `/${parentSegments.join("/")}` : "";
  const agentsProcsPath = `${cgroupRoot}${parentPath}/agents/cgroup.procs`;
  try {
    await accessFn(agentsProcsPath, fsConstants.W_OK);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { enabled: false, reason: "agents-group-missing" };
    }
    return { enabled: false, reason: "agents-group-not-writable" };
  }

  return {
    enabled: true,
    serverGroupPath: groupPath,
    agentsProcsPath,
  };
}

export interface MoveToChecksCgroupParams {
  pid: number;
  pgid: number;
  leaderProcStart: string | null;
  serverGroupPath: string;
  agentsProcsPath: string;
}

export interface MoveToChecksCgroupResult {
  movedPids: number[];
  degradedError: string | null;
}

/** §2 r11.22 (PLUG-483): перенос лидера и до трёх сверок членов pgid из
 * серверной группы в `../agents/cgroup.procs` с перечитыванием /proc/<pid>/stat
 * непосредственно перед каждой записью. */
export async function moveToChecksCgroup(
  params: MoveToChecksCgroupParams,
  deps?: CheckIsolationDeps,
): Promise<MoveToChecksCgroupResult> {
  const { pid, pgid, leaderProcStart, serverGroupPath, agentsProcsPath } =
    params;
  const readFileFn = deps?.readFile ?? ((p: string) => readFile(p, "utf8"));
  const writeProcsFn =
    deps?.writeProcs ??
    ((p: string, content: string) => writeFile(p, content, "utf8"));
  const listGroupPidsFn = deps?.listGroupPids ?? liveGroupMembers;

  const movedPids: number[] = [];
  const movedSet = new Set<number>();
  if (pgid <= 0) return { movedPids, degradedError: null };

  const writePidVerified = async (
    targetPid: number,
    expectedStart: string,
  ): Promise<"moved" | "skipped" | { error: string }> => {
    let statContent: string;
    try {
      statContent = await readFileFn(`/proc/${targetPid}/stat`);
    } catch {
      return "skipped";
    }
    const parsed = parseProcStat(statContent);
    if (
      !parsed ||
      parsed.pgid !== pgid ||
      parsed.state === "Z" ||
      parsed.state === "X" ||
      parsed.startTime !== expectedStart
    ) {
      return "skipped";
    }
    try {
      await writeProcsFn(agentsProcsPath, `${targetPid}\n`);
      movedPids.push(targetPid);
      movedSet.add(targetPid);
      return "moved";
    } catch (e) {
      const code = (e as NodeJS.ErrnoException)?.code;
      if (code === "ESRCH") return "skipped";
      return { error: code || message(e) };
    }
  };

  if (pid > 0 && leaderProcStart !== null) {
    const leaderRes = await writePidVerified(pid, leaderProcStart);
    if (typeof leaderRes === "object") {
      return { movedPids, degradedError: leaderRes.error };
    }
  }

  for (let sweep = 0; sweep < 3; sweep++) {
    let pids: string[];
    try {
      ({ pids } = await listGroupPidsFn(pgid));
    } catch {
      break;
    }
    let foundServerMember = false;
    for (const pidStr of pids) {
      const memberPid = Number(pidStr);
      if (!Number.isFinite(memberPid) || memberPid <= 0) continue;
      if (movedSet.has(memberPid)) continue;

      let memberCgroup: string | null = null;
      try {
        memberCgroup = parseCgroupV2Path(
          await readFileFn(`/proc/${memberPid}/cgroup`),
        );
      } catch {
        continue;
      }
      if (memberCgroup !== serverGroupPath) continue;

      let memberStat: {
        state: string;
        pgid: number;
        startTime: string;
      } | null = null;
      try {
        memberStat = parseProcStat(await readFileFn(`/proc/${memberPid}/stat`));
      } catch {
        continue;
      }
      if (
        !memberStat ||
        memberStat.pgid !== pgid ||
        memberStat.state === "Z" ||
        memberStat.state === "X"
      ) {
        continue;
      }
      foundServerMember = true;

      const writeRes = await writePidVerified(memberPid, memberStat.startTime);
      if (typeof writeRes === "object") {
        return { movedPids, degradedError: writeRes.error };
      }
    }
    if (!foundServerMember) break;
  }

  return { movedPids, degradedError: null };
}

async function runProjectChecks(
  deps: ReleaseDeps,
  repo: string,
  checks: readonly string[],
  checksMinutes: number,
  releaseId: number,
  taskKey: string,
  checksNice: number,
): Promise<void> {
  if (checks.length === 0) return;

  const t = deps.t ?? T_RU;
  const now = deps.now ?? (() => Date.now());
  const spawner = deps.spawn ?? defaultSpawner;
  const killGrace = deps.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
  const aliveFn = deps.alive ?? groupAlive;
  const killGroupFn = deps.killGroup ?? killGroupOf;
  const belongsToCwdFn = deps.groupBelongsToCwd ?? groupBelongsToCwd;
  const procStartFn = deps.procStart ?? procStartTime;
  const sleepFn =
    deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const outputCap = 16 * 1024 * 1024;
  const checkCwd = await canonicalizeFuturePath(repo);

  const iso = deps.checkIsolation;
  const cgroupInfo = await detectChecksCgroup(iso);
  let cgroupEnabled = cgroupInfo.enabled;
  let cgroupWarned = false;

  let niceMode: number | "setPriority" | "off" = "off";
  let niceBin: string | null = null;
  let currentPriority: number | null = null;
  let setPriorityEnabled = false;
  let niceWarned = false;
  const getPriorityFn = iso?.getPriority ?? osGetPriority;
  const setPriorityFn = iso?.setPriority ?? osSetPriority;
  const findNiceFn = iso?.findNice ?? defaultFindNice;

  try {
    currentPriority = getPriorityFn();
    if (currentPriority >= checksNice) {
      niceMode = checksNice;
    } else {
      niceBin = await findNiceFn();
      if (niceBin) {
        niceMode = checksNice;
      } else {
        niceMode = "setPriority";
        setPriorityEnabled = true;
      }
    }
  } catch {
    niceMode = "off";
  }

  const cgroupLabel = cgroupInfo.enabled
    ? "agents"
    : `off:${cgroupInfo.reason}`;
  deps.log?.info?.(
    `orchestrator: release checks isolation: cgroup=${cgroupLabel}, nice=${niceMode}`,
  );

  const lockEnv = checksLockEnv(checksMinutes);
  const lockTimeoutSec = checksLockTimeoutSec(checksMinutes);

  const confirmCleanup = (
    active: SpawnedCommand,
    procStart: string | null,
  ): Promise<boolean> =>
    confirmGroupStopped(active.pgid, active.pid, procStart, checkCwd, {
      alive: deps.alive,
      killGroup: killGroupFn,
      procStart: procStartFn,
      groupBelongsToCwd: belongsToCwdFn,
      sleep: sleepFn,
      killGraceMs: killGrace,
      sameProcess: true,
    });
  const countGroupMembers = async (
    pgid: number,
    excludePid: number,
  ): Promise<number> => {
    const { pids } = await liveGroupMembers(pgid);
    return pids.filter((pid) => pid !== String(excludePid)).length;
  };
  const stoppedError = (): OrchestratorError => {
    const cur = deps.store.getRelease(releaseId);
    return new OrchestratorError(
      "release-refused",
      stoppedBeforeAuditText(t, cur),
    );
  };

  for (let i = 0; i < checks.length; i++) {
    // r11.18 п.3: штатная остановка сначала запрещает новые запуски.
    if (deps.commandRunner?.isStopped?.()) throw stoppedError();

    const check = checks[i];
    const detail = `${i + 1}/${checks.length} ${cleanCommandDetail(check)}`;
    const trans = deps.store.transitionReleaseStage(
      releaseId,
      "checks",
      detail,
      now(),
    );
    if (!trans.ok) throw stoppedError();

    const runKey = `${releaseId}:check:${i + 1}`;
    const recordArgv = ["/bin/sh", "-c", check];
    const spawnArgv =
      currentPriority !== null
        ? niceCheckArgv(recordArgv, niceBin, currentPriority, checksNice)
        : recordArgv;
    const runRow = deps.store.startCheckCommandRun(
      releaseId,
      trans.stageVersion,
      {
        source: "check",
        runKey,
        name: `check ${i + 1}/${checks.length}`,
        argv: recordArgv,
        cwd: checkCwd,
        timeoutSec: checksMinutes * 60,
      },
      now(),
    );
    if (!runRow) throw stoppedError();

    let collectedOutput = "";
    let stdout = "";
    let stderr = "";
    let lastOutputWrite: number | null = null;
    let lastWrittenOutputLine = "";
    let lastOutputLine = "";
    let outputFlushTimer: NodeJS.Timeout | undefined;
    let commandFinished = false;
    const clearOutputFlushTimer = (): void => {
      if (outputFlushTimer !== undefined) {
        clearTimeout(outputFlushTimer);
        outputFlushTimer = undefined;
      }
    };
    const outputDecoders = {
      stdout: new TextDecoder("utf-8"),
      stderr: new TextDecoder("utf-8"),
    };
    const partialLine = { stdout: "", stderr: "" };
    const cap = (v: string) =>
      v.length > outputCap ? v.slice(-outputCap) : v;
    const capPartial = (v: string) =>
      v.length > 4096 ? v.slice(-4096) : v;
    const noteOutputLine = (
      text: string,
      stream: "stdout" | "stderr",
    ): void => {
      const parts = (partialLine[stream] + text).split(/\r?\n/);
      partialLine[stream] = capPartial(parts.pop() ?? "");
      for (const part of parts) {
        const line = part.trim();
        if (line) lastOutputLine = line;
      }
      // До первого перевода строки и между ними последняя строка — текущий
      // незавершённый хвост; он же нужен сторожу у зависшей проверки.
      const current = partialLine[stream].trim();
      if (current) lastOutputLine = current;
    };
    const handleOutput = (
      text: string,
      stream: "stdout" | "stderr",
    ): void => {
      if (!text) return;
      collectedOutput = cap(collectedOutput + text);
      if (stream === "stdout") stdout = cap(stdout + text);
      else stderr = cap(stderr + text);
      noteOutputLine(text, stream);
    };

    let leaderExited = false;
    let leftoverAtExit = 0;
    let timeoutTimer: NodeJS.Timeout | undefined;
    let spawned: SpawnedCommand | undefined;
    const runningProc: {
      cmd?: SpawnedCommand;
      procStart: string | null;
    } = { procStart: null };
    const writeOutputLineNow = (line: string, nowMs: number): void => {
      lastOutputWrite = nowMs;
      lastWrittenOutputLine = line;
      let ok = true;
      try {
        ok = deps.store.updateReleaseOutputLine(
          releaseId,
          line,
          trans.stageVersion,
        );
      } catch (e) {
        if (isPluginDisposedError(e)) {
          clearOutputFlushTimer();
          return;
        }
        throw e;
      }
      if (!ok) {
        clearOutputFlushTimer();
        (spawned ?? runningProc.cmd)?.killGroup("SIGTERM");
      }
    };
    let cleanupPromise: Promise<boolean> | null = null;
    const beginCleanup = (): Promise<boolean> | null => {
      const cmd = runningProc.cmd;
      if (!cmd) return null;
      if (!cleanupPromise) {
        cleanupPromise = (async () => {
          // Снимок группы до первого сигнала сохраняет факт оставшихся
          // потомков даже если они умрут до позднего обхода; обход /proc
          // занимает миллисекунды и не является окном closeOutputDelayMs.
          leftoverAtExit = await countGroupMembers(cmd.pgid, cmd.pid);
          return await confirmGroupStoppedOnce(deps.store, runRow.id, () =>
            confirmCleanup(cmd, runningProc.procStart),
          );
        })().catch((e) => {
          deps.log?.warn?.(
            `orchestrator: check cleanup ${runKey}: ${message(e)}`,
          );
          return false;
        });
      }
      return cleanupPromise;
    };
    try {
      spawned = spawner({
        argv: spawnArgv,
        cwd: checkCwd,
        env: { ...lockEnv.env },
        unsetEnv: lockEnv.unsetEnv,
        resolveOnExit: true,
        closeOutputDelayMs: 5_000,
        outputCap,
        onExit: () => {
          leaderExited = true;
          commandFinished = true;
          clearOutputFlushTimer();
          if (timeoutTimer) clearTimeout(timeoutTimer);
          // Уборка оставшейся группы идёт параллельно с добором вывода:
          // потомок, удерживающий stdout, не откладывает SIGTERM на срок
          // closeOutputDelayMs.
          beginCleanup();
        },
        onOutput: (chunk, stream) => {
          const text = outputDecoders[stream].decode(chunk, { stream: true });
          handleOutput(text, stream);

          if (!commandFinished && lastOutputLine) {
            const lastLine = cleanOutputLine(lastOutputLine);
            const nowMs = now();
            const elapsed =
              lastOutputWrite === null
                ? OUTPUT_WRITE_WINDOW_MS
                : nowMs - lastOutputWrite;
            if (elapsed >= OUTPUT_WRITE_WINDOW_MS) {
              clearOutputFlushTimer();
              writeOutputLineNow(lastLine, nowMs);
            } else if (
              outputFlushTimer === undefined &&
              lastLine !== lastWrittenOutputLine
            ) {
              const remainingMs = Math.max(
                0,
                OUTPUT_WRITE_WINDOW_MS - elapsed,
              );
              outputFlushTimer = setTimeout(() => {
                outputFlushTimer = undefined;
                if (commandFinished || !lastOutputLine) return;
                const latest = cleanOutputLine(lastOutputLine);
                if (latest !== lastWrittenOutputLine) {
                  writeOutputLineNow(latest, now());
                }
              }, remainingMs);
              outputFlushTimer.unref?.();
            }
          }
        },
      });
    } catch (e) {
      commandFinished = true;
      clearOutputFlushTimer();
      const tail = maskCommandOutput((e as Error).message);
      deps.store.finishCommandRun(runRow.id, "failed", 127, tail, now());
      deps.store.failReleaseIfAuditing(releaseId, tail, checksFailedNotice(t, taskKey, tail));
      const cur = deps.store.getRelease(releaseId);
      throw new OrchestratorError("release-refused", cur?.error ?? tail);
    }

    const active = spawned;
    const pStart = active.pid > 0 ? procStartFn(active.pid) : null;
    runningProc.cmd = active;
    runningProc.procStart = pStart;
    deps.commandRunner?.markCheckLaunched?.(runRow.id);
    if (leaderExited) beginCleanup();
    const attached = deps.store.attachCheckProcess(
      releaseId,
      trans.stageVersion,
      runRow.id,
      active.pid,
      active.pgid,
      pStart,
    );
    if (!attached) {
      commandFinished = true;
      clearOutputFlushTimer();
      active.killGroup("SIGTERM");
      const stopped = await (beginCleanup() ?? confirmCleanup(active, pStart));
      if (stopped) {
        if (deps.store.interruptCommandRun(runRow.id, now())) {
          deps.commandRunner?.markCheckFinished?.(runRow.id);
        }
        await clearReleaseWorktreeAfterChecks(deps, releaseId);
      }
      throw stoppedError();
    }

    let timedOut = false;
    const timeoutMs = deps.checkTimeoutMs ?? checksMinutes * 60_000;
    timeoutTimer = setTimeout(() => {
      if (leaderExited) return;
      timedOut = true;
      commandFinished = true;
      clearOutputFlushTimer();
      // SIGKILL делегирован confirmGroupStopped: он перед сигналом заново
      // доказывает, что pgid всё ещё принадлежит этой проверке.
      beginCleanup();
    }, timeoutMs);
    timeoutTimer.unref?.();

    let res: {
      code: number | null;
      signal: string | null;
      output: string;
      stdout?: string;
      stderr?: string;
    };
    try {
      if (setPriorityEnabled && active.pid > 0) {
        try {
          setPriorityFn(active.pid, checksNice);
        } catch (e) {
          const code = (e as NodeJS.ErrnoException)?.code;
          if (code !== "ESRCH") {
            setPriorityEnabled = false;
            if (!niceWarned) {
              niceWarned = true;
              deps.log?.warn?.(
                `orchestrator: release checks isolation: nice degraded for ${taskKey}: ${code || message(e)}`,
              );
            }
          }
        }
      }
      if (
        cgroupEnabled &&
        cgroupInfo.enabled &&
        active.pid > 0 &&
        active.pgid > 0
      ) {
        try {
          const moveRes = await moveToChecksCgroup(
            {
              pid: active.pid,
              pgid: active.pgid,
              leaderProcStart: pStart,
              serverGroupPath: cgroupInfo.serverGroupPath,
              agentsProcsPath: cgroupInfo.agentsProcsPath,
            },
            iso,
          );
          if (moveRes.degradedError) {
            cgroupEnabled = false;
            if (!cgroupWarned) {
              cgroupWarned = true;
              deps.log?.warn?.(
                `orchestrator: release checks isolation: cgroup degraded for ${taskKey}: ${moveRes.degradedError}`,
              );
            }
          }
        } catch (e) {
          const code = (e as NodeJS.ErrnoException)?.code;
          if (code !== "ESRCH") {
            cgroupEnabled = false;
            if (!cgroupWarned) {
              cgroupWarned = true;
              deps.log?.warn?.(
                `orchestrator: release checks isolation: cgroup degraded for ${taskKey}: ${code || message(e)}`,
              );
            }
          }
        }
      }
      res = await active.done;
    } finally {
      commandFinished = true;
      clearOutputFlushTimer();
      clearTimeout(timeoutTimer);
    }
    for (const stream of ["stdout", "stderr"] as const) {
      handleOutput(outputDecoders[stream].decode(), stream);
    }

    const finalRaw = collectedOutput || res.output;
    let finalLastLine = lastOutputLine;
    if (!finalLastLine) {
      const finalLines = finalRaw
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      if (finalLines.length > 0) finalLastLine = finalLines[finalLines.length - 1];
    }
    if (finalLastLine) {
      deps.store.updateReleaseOutputLine(
        releaseId,
        cleanOutputLine(finalLastLine),
        trans.stageVersion,
      );
    }

    const stopped = await (beginCleanup() ?? confirmCleanup(active, pStart));

    let leftoverCount = leftoverAtExit;
    if (!stopped && active.pgid > 0 && aliveFn(active.pgid)) {
      const currentLeftover = await countGroupMembers(active.pgid, active.pid);
      if (currentLeftover > 0) {
        leftoverCount = Math.max(leftoverCount, currentLeftover);
      } else if (leftoverCount === 0) {
        leftoverCount = 1;
      }
    }

    const timeoutError = (): string => {
      const header = t("rel.checkTimeout", {
        command: check,
        min: checksMinutes,
      });
      return formatCheckFailure(
        t,
        check,
        {
          stdout: stdout !== "" ? stdout : (res.stdout ?? stdout),
          stderr: stderr !== "" ? stderr : (res.stderr ?? stderr),
          exitCode: res.code,
        },
        header,
      );
    };
    const failureError = (): string => {
      const effectiveStdout = stdout !== "" ? stdout : (res.stdout ?? "");
      const effectiveStderr = stderr !== "" ? stderr : (res.stderr ?? "");
      const queueBusy = isChecksQueueBusy({
        output: finalRaw,
        stderr: effectiveStderr,
      });
      const customHeader = queueBusy
        ? t("rel.checksQueueBusy", {
            command: check,
            sec: lockTimeoutSec,
          })
        : undefined;
      const tailStderr =
        effectiveStderr !== ""
          ? effectiveStderr
          : effectiveStdout === "" && finalRaw !== ""
            ? finalRaw
            : "";
      return formatCheckFailure(
        t,
        check,
        {
          stdout: effectiveStdout,
          stderr: tailStderr,
          exitCode: res.code,
        },
        customHeader,
      );
    };

    if (!stopped) {
      // Без доказанной остановки группы запись остаётся running, а путь
      // копии — зарезервированным: повтор и уборка ждут recover/сторож.
      const errMsg = timedOut
        ? timeoutError()
        : res.code !== 0
          ? failureError()
          : t("rel.procLeftoverWarn", { command: check, count: leftoverCount });
      if (timedOut || res.code !== 0) {
        deps.store.failReleaseIfAuditing(releaseId, errMsg, checksFailedNotice(t, taskKey, errMsg));
      }
      throw new OrchestratorError("release-refused", errMsg);
    }

    if (res.code === 0 && leftoverCount > 0 && !timedOut) {
      deps.log?.warn?.(
        t("rel.procLeftoverWarn", { command: check, count: leftoverCount }),
      );
    }

    const status: CommandRunStatus = timedOut
      ? "timeout"
      : res.code === 0
        ? "ok"
        : "failed";
    const tail = maskCommandOutput(finalRaw);
    // Выбор between the command's own outcome and interrupted is atomic
    // with the release state: a watchdog/stop failure that lands in this
    // window cannot be overwritten by a late exit code.
    deps.store.finishCheckCommandRun(
      releaseId,
      runRow.id,
      status,
      res.code,
      tail,
      now(),
    );
    deps.commandRunner?.markCheckFinished?.(runRow.id);

    const relAfter = deps.store.getRelease(releaseId);
    if (relAfter?.status !== "auditing") {
      await clearReleaseWorktreeAfterChecks(deps, releaseId);
      throw new OrchestratorError(
        "release-refused",
        stoppedBeforeAuditText(t, relAfter),
      );
    }

    if (timedOut) {
      const errMsg = timeoutError();
      deps.store.failReleaseIfAuditing(releaseId, errMsg, checksFailedNotice(t, taskKey, errMsg));
      throw new OrchestratorError("release-refused", errMsg);
    }

    if (res.code !== 0) {
      const errMsg = failureError();
      deps.store.failReleaseIfAuditing(releaseId, errMsg, checksFailedNotice(t, taskKey, errMsg));
      throw new OrchestratorError("release-refused", errMsg);
    }
  }
}

// ── Docs-not-needed & Adr-not-needed trailers (§3) ────────────────────

const DOCS_TRAILER_RE = /^Docs-not-needed\s*:/im;
const ADR_TRAILER_RE = /^Adr-not-needed\s*:/im;

async function applyReleaseTrailer(
  deps: ReleaseDeps,
  repo: string,
  regex: RegExp,
  trailerPrefix: string,
  reason: string,
  commitSubjectKey: "rel.docsTrailerCommit" | "rel.adrTrailerCommit",
  syncCtx?: { lockPath: string; owner: string; gitDir: string; branch: string; beforeSha: string },
): Promise<void> {
  const t = deps.t ?? T_RU;
  const body = await git(deps, repo, ["log", "-1", "--format=%B"]);
  if (regex.test(body)) return;
  // An already-published HEAD may not be amended (no force-push ever) —
  // the trailer lands in an empty commit instead.
  const published = await git(
    deps,
    repo,
    ["branch", "-r", "--contains", "HEAD"],
    { allowFail: true },
  );
  const trailer = `${trailerPrefix} ${reason}`;
  if (syncCtx) {
    assertLockOwned(syncCtx.lockPath, syncCtx.owner, t);
    recordLockSync(syncCtx.lockPath, syncCtx.owner, syncCtx.gitDir, {
      kind: "commit",
      branch: syncCtx.branch,
      sha: syncCtx.beforeSha,
    });
  }
  if (published.trim()) {
    await git(deps, repo, [
      "commit",
      "--allow-empty",
      "-m",
      t(commitSubjectKey),
      "-m",
      trailer,
    ]);
  } else {
    await git(deps, repo, [
      "commit",
      "--amend",
      "-m",
      body,
      "-m",
      trailer,
    ]);
  }
}

// ── Commit metadata + diff ─────────────────────────────────────────────

export async function commitRange(
  deps: Pick<ReleaseDeps, "cmd">,
  repo: string,
  baseSha: string,
  headSha: string,
): Promise<CommitMeta[]> {
  const scanEnv = cleanScanGitEnv(process.env);
  const cfgArgs = scanGitConfigArgs();
  const revRes = await deps.cmd.run(
    "git",
    ["-C", repo, ...cfgArgs, "rev-list", `${baseSha}..${headSha}`],
    { cleanEnv: true, env: scanEnv, timeoutMs: 120_000 },
  );
  if (revRes.exitCode !== 0 || revRes.timedOut) {
    throw new OrchestratorError(
      "scan-failed",
      `scan-failed: rev-list ${baseSha.slice(0, 8)}..${headSha.slice(0, 8)} failed`,
    );
  }
  const shas: string[] = [];
  for (const rawLine of revRes.stdout.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    if (!FULL_SHA_RE.test(line)) {
      throw new OrchestratorError(
        "scan-failed",
        `scan-failed: malformed rev-list SHA: ${line}`,
      );
    }
    shas.push(line);
  }
  return readCommitMetaByShas(deps.cmd, repo, shas, {
    env: scanEnv,
    cfgArgs,
    allowEncodingHeader: true,
  });
}

/**
 * §18.6: resolves the project's `commitIdentity` into the scan's
 * IdentityResolution — `unset` (nothing configured → the check warns),
 * `resolved` (a literal or a `"repo"` the repo config answers),
 * `repo-unset` (`"repo"` without user.name/user.email → the check
 * blocks) and `invalid` (an unparseable literal → blocks).
 */
export async function resolveCommitIdentity(
  deps: ReleaseDeps,
  repo: string,
  identity: string | undefined,
): Promise<IdentityResolution> {
  if (!identity) return { state: "unset" };
  if (identity !== "repo") {
    const m = /^([^\n<>]+?)\s*<([^\s<>]+@[^\s<>]+)>\s*$/.exec(identity);
    return m
      ? { state: "resolved", name: m[1]!, email: m[2]! }
      : { state: "invalid" };
  }
  const name = await git(deps, repo, ["config", "user.name"], {
    allowFail: true,
  });
  const email = await git(deps, repo, ["config", "user.email"], {
    allowFail: true,
  });
  if (!name.trim() || !email.trim()) return { state: "repo-unset" };
  return { state: "resolved", name: name.trim(), email: email.trim() };
}

// ── Step 5: audit packet + verdict ─────────────────────────────────────

/** Helper to identify code files (excluding docs, markdown, and tests at any depth). */
export function isCodeFile(path: string): boolean {
  if (path.startsWith("docs/")) return false;
  if (path.endsWith(".md")) return false;
  if (/(?:^|\/)[Tt]ests\//.test(path)) return false;
  if (/\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(path)) return false;
  return true;
}

/** Docs the auditor checks (§6 `docsMap`): the union of map entries whose
 * path prefix covers a changed file; without a map — the repo's whole
 * `docs/` + `README*` + ADR. When `opts.hasAdrDir` is true and code files changed,
 * `docs/adr/` is always included even under a narrow `docsMap`. */
export function docsForChanges(
  changed: readonly string[],
  docsMap: Record<string, string[]>,
  opts?: { hasAdrDir?: boolean },
): string[] | null {
  const keys = Object.keys(docsMap);
  if (!keys.length) return null;
  const docs = new Set<string>();
  for (const [prefix, list] of Object.entries(docsMap)) {
    if (changed.some((f) => f.startsWith(prefix))) {
      for (const d of list) docs.add(d);
    }
  }
  const hasCodeChange = changed.some(isCodeFile);
  if (opts?.hasAdrDir && hasCodeChange) {
    const alreadyCoversAdr = [...docs].some(
      (d) => d === "docs/" || d.startsWith("docs/adr"),
    );
    if (!alreadyCoversAdr) docs.add("docs/adr/");
  }
  return [...docs].sort();
}

export function buildAdrAuditNote(input: {
  changed: readonly string[];
  hasAdrDir: boolean;
  noDocs?: string;
  noAdr?: string;
  commits: readonly CommitMeta[];
  existingAdrIndexes?: readonly string[];
  t?: (key: string, vars?: Record<string, string | number>) => string;
}): string | null {
  const t = input.t ?? T_RU;
  if (!input.hasAdrDir) return null;
  const codeChanged = input.changed.some(isCodeFile);
  if (!codeChanged) return null;
  const adrTouched = input.changed.some((f) => f.startsWith("docs/adr/"));
  if (adrTouched) {
    if (input.existingAdrIndexes !== undefined) {
      if (input.existingAdrIndexes.length === 0) return null;
      const indexTouched = input.changed.some((f) =>
        input.existingAdrIndexes!.includes(f),
      );
      return indexTouched ? null : t("packet.adrIndexOutdated");
    }
    const indexTouched = input.changed.some(
      (f) => f === "docs/adr/README.md" || f === "docs/adr/decision-tree.md",
    );
    return indexTouched ? null : t("packet.adrIndexOutdated");
  }
  if (input.noAdr) return t("packet.adrOptOut", { reason: input.noAdr });
  if (input.noDocs) return null;
  if (
    input.commits.some(
      (c) => ADR_TRAILER_RE.test(c.body) || DOCS_TRAILER_RE.test(c.body),
    )
  ) {
    return null;
  }
  return t("packet.adrMissing");
}

export interface AuditVerdict {
  verdict: "APPROVE" | "REJECT";
  findings: {
    category?: string;
    file?: string;
    line?: number;
    problem?: string;
    fix?: string;
  }[];
  /** True when the agent's answer did not parse — counts as REJECT (§3). */
  unparseable: boolean;
}

/** §3: the auditor answers strict JSON; fences or prose around it are
 * tolerated on extraction, an unparseable verdict is a REJECT. */
export type ReviewVerdictRole = "auditor" | "release-audit";

export interface NormalizedReviewVerdict {
  verdict: string;
  blockers: number | null;
  audit?: AuditVerdict;
  /** §31.9 п. 8 (PLUG-432): optional return target of a CHANGES verdict. */
  target?: ReviewVerdictTarget;
}

/** ADR-0049 п.7: strict role-aware verdict validation. An invalid enum,
 * a missing/non-numeric `blockers` for an ordinary reviewer or invalid
 * `findings` for the release auditor mean "no verdict", never a REJECT. */
export function validRoleVerdictInText(
  text: string,
  role: ReviewVerdictRole,
  tr: T = T_RU,
): NormalizedReviewVerdict | null {
  if (role === "release-audit") {
    const audit = parseAuditVerdict(text, tr);
    if (audit.unparseable) return null;
    // parseAuditVerdict is intentionally forgiving for legacy callers;
    // the role validator requires an array-shaped findings payload only
    // when the field is present — and always for REJECT.
    let source = text.trim();
    const fence = /```(?:json)?\s*([\s\S]*?)```/.exec(source);
    if (fence) source = fence[1]!.trim();
    let parsed: unknown;
    try {
      parsed = JSON.parse(source);
    } catch {
      const start = source.indexOf("{");
      const end = source.lastIndexOf("}");
      if (start < 0 || end <= start) return null;
      try {
        parsed = JSON.parse(source.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    const findings = (parsed as { findings?: unknown })?.findings;
    // `findings` is mandatory only for REJECT. APPROVE may omit it or
    // carry an empty array; a present non-array is malformed for both.
    if (findings !== undefined && !Array.isArray(findings)) return null;
    if (audit.verdict === "REJECT" && !Array.isArray(findings)) return null;
    return { verdict: audit.verdict, blockers: null, audit };
  }
  const d = verdictDetailsInBody(text);
  if (!d || typeof d.blockers !== "number") return null;
  return { verdict: d.verdict, blockers: d.blockers, ...(d.target ? { target: d.target } : {}) };
}

export interface VerdictCommentLike {
  id?: string;
  kind?: string;
  threadId?: string | null;
  body?: string;
  createdAt?: string;
}

/** Comments fallback with the ADR tie-break: the LAST VALID comment of
 * the same thread and current turn by `(createdAt, id)` decides. */
export function validRoleVerdictInComments(
  comments: readonly VerdictCommentLike[],
  delegation: DelegationRow,
  role: ReviewVerdictRole,
  tr: T = T_RU,
): NormalizedReviewVerdict | null {
  const since = delegation.turn_started_at ?? 0;
  const valid: { c: VerdictCommentLike; v: NormalizedReviewVerdict }[] = [];
  for (const c of comments) {
    if (
      c.kind !== "agent" ||
      c.threadId !== delegation.thread_id ||
      typeof c.body !== "string" ||
      Date.parse(c.createdAt ?? "") < since
    ) {
      continue;
    }
    const v = validRoleVerdictInText(c.body, role, tr);
    if (v) valid.push({ c, v });
  }
  valid.sort(
    (a, b) =>
      (a.c.createdAt ?? "").localeCompare(b.c.createdAt ?? "") ||
      String(a.c.id ?? "").localeCompare(String(b.c.id ?? "")),
  );
  return valid.at(-1)?.v ?? null;
}

/** Immutable review.verdict emitted atomically with the delegation's
 * transition to done. The pump consumes it without network reads. */
export function immutableReviewVerdict(
  store: DelegationStore,
  delegation: DelegationRow,
  role: ReviewVerdictRole,
  tr: T = T_RU,
): NormalizedReviewVerdict | null {
  for (const ev of store.listEvents("review.verdict").reverse()) {
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(ev.payload) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (payload.delegationId !== delegation.id) continue;
    if (role === "release-audit") {
      if (payload.verdict !== "APPROVE" && payload.verdict !== "REJECT") return null;
      if (payload.findings !== undefined && !Array.isArray(payload.findings)) return null;
      if (payload.verdict === "REJECT" && !Array.isArray(payload.findings)) return null;
      return {
        verdict: payload.verdict,
        blockers: null,
        audit: {
          verdict: payload.verdict,
          findings: Array.isArray(payload.findings)
            ? (payload.findings as AuditVerdict["findings"])
            : [],
          unparseable: false,
        },
      };
    }
    if (
      (payload.verdict === "OK" || payload.verdict === "CHANGES") &&
      typeof payload.blockers === "number"
    ) {
      return {
        verdict: payload.verdict,
        blockers: payload.blockers,
        ...(isReviewVerdictTarget(payload.target) ? { target: payload.target } : {}),
      };
    }
    return null;
  }
  return null;
}

export function parseAuditVerdict(text: string, tr: T = T_RU): AuditVerdict {
  const fail = (): AuditVerdict => ({
    verdict: "REJECT",
    findings: [
      {
        category: "verdict",
        problem: tr("rel.verdictUnparsableProblem"),
        fix: tr("rel.verdictUnparsableFix"),
      },
    ],
    unparseable: true,
  });
  let t = text.trim();
  const fence = /```(?:json)?\s*([\s\S]*?)```/.exec(t);
  if (fence) t = fence[1]!.trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(t);
  } catch {
    const start = t.indexOf("{");
    const end = t.lastIndexOf("}");
    if (start < 0 || end <= start) return fail();
    try {
      parsed = JSON.parse(t.slice(start, end + 1));
    } catch {
      return fail();
    }
  }
  const v = (parsed as { verdict?: unknown; findings?: unknown }) ?? {};
  if (v.verdict !== "APPROVE" && v.verdict !== "REJECT") return fail();
  // Findings come straight from the agent — coerce optional fields to
  // their reported types so downstream code (maskSecrets, formatting)
  // never crashes on e.g. a numeric category.
  const findings = (
    Array.isArray(v.findings) ? (v.findings as Record<string, unknown>[]) : []
  ).map((f) => ({
    category: f?.category == null ? undefined : String(f.category),
    file: f?.file == null ? undefined : String(f.file),
    line: Number.isFinite(Number(f?.line)) ? Number(f.line) : undefined,
    problem: f?.problem == null ? undefined : String(f.problem),
    fix: f?.fix == null ? undefined : String(f.fix),
  }));
  return { verdict: v.verdict, findings, unparseable: false };
}

// ── §5 one-time push token ─────────────────────────────────────────────

/**
 * The shared pre-push hook lets a push through only with a one-time token
 * the plugin writes for this exact branch+commit: a `push-token-<id>.json`
 * file, mode 0600, in a 0700 dir — a file, not an agent env var (§5).
 * §16.6: the token binds the target BRANCH and the SHA, and every release
 * run writes its own file — two parallel releases never clobber each
 * other's marker. The hook scans the dir for the matching token.
 */
export function writePushToken(
  hooksDir: string,
  sha: string,
  branch: string,
  now = Date.now(),
): string {
  mkdirSync(hooksDir, { recursive: true, mode: 0o700 });
  chmodSync(hooksDir, 0o700);
  const token = randomBytes(24).toString("hex");
  const file = join(hooksDir, `push-token-${token.slice(0, 16)}.json`);
  writeFileSync(
    file,
    JSON.stringify({
      token,
      sha,
      branch,
      expiresAt: now + TOKEN_TTL_MS,
    }),
    { mode: 0o600 },
  );
  return file;
}

export function clearPushToken(file: string): void {
  try {
    rmSync(file, { force: true });
  } catch {
    // best-effort cleanup; the TTL bounds a stale token anyway
  }
}

/** The plugin's own hook source — `hooks/` next to `src/`. */
const PLUGIN_HOOKS_DIR = fileURLToPath(new URL("../hooks", import.meta.url));
const PLUGIN_HOOK = join(PLUGIN_HOOKS_DIR, "pre-push");

/** §18.1 (PLUG-247a): the hook's refusal texts are versioned with the
 * plugin language — the installed file carries the `MESSAGES` JSON of
 * the selected language. The hook source ships the Russian variant, so
 * `renderPrePush(T_RU)` is byte-identical to `hooks/pre-push`. */
const PRE_PUSH_MESSAGE_KEYS = [
  "expired",
  "wrongBranch",
  "wrongCommit",
  "noToken",
] as const;

/** §22.1: the `pre-commit` gate is language-versioned the same way —
 * finding format + type names (`hookPc.*` catalog keys). */
const PRE_COMMIT_MESSAGE_KEYS = [
  "finding",
  "findingWarn",
  "typeMachine",
  "typeThreadId",
  "typeEmail",
  "typeSecret",
  "targetBranch",
  "coordinatorNoCode",
  "coordinatorMixed",
  "helperNoCommit",
  "foreignCopy",
  "architectNoCode",
  "specNoCode",
  "dbUnavailable",
  "projectsRegistryMissing",
  "attributesUnsafe",
  "attributesHide",
  "patchHidden",
  "patchFailed",
  "patchTooLarge",
  "rolePackNoCommit",
  "rolePackPath",
  "rolePackMode",
] as const;

const PLUGIN_PRE_COMMIT = join(PLUGIN_HOOKS_DIR, "pre-commit");

function renderHook(
  sourcePath: string,
  keys: readonly string[],
  keyPrefix: string,
  t: T,
): Buffer {
  const src = readFileSync(sourcePath, "utf8");
  const messages: Record<string, string> = {};
  for (const k of keys) {
    // No params — the `{remote}`/`{file}`/`{line}`… placeholders must
    // survive for the hook's own runtime interpolation.
    messages[k] = t(`${keyPrefix}.${k}`);
  }
  const line = `const MESSAGES = ${JSON.stringify(messages)};`;
  // Note: render*(T_RU) reproduces the shipped source byte-for-byte,
  // so an unchanged result is correct, not an error.
  if (!/^const MESSAGES = .*;$/m.test(src)) {
    throw new Error(`${sourcePath} source has no MESSAGES block`);
  }
  return Buffer.from(
    src.replace(/^const MESSAGES = .*;$/m, () => line),
    "utf8",
  );
}

export function renderPrePush(t: T = T_RU): Buffer {
  return renderHook(PLUGIN_HOOK, PRE_PUSH_MESSAGE_KEYS, "hook", t);
}

/** §22.1: `renderPreCommit(T_RU)` is byte-identical to `hooks/pre-commit`. */
export function renderPreCommit(t: T = T_RU): Buffer {
  return renderHook(PLUGIN_PRE_COMMIT, PRE_COMMIT_MESSAGE_KEYS, "hookPc", t);
}

/** §18.1 (PLUG-247a): language change (or a plugin update) must rewrite
 * an installed `pre-push` so its texts match the selected language.
 * No installed file → nothing to sync (an absent guard stays absent).
 * Returns true when the file was rewritten. */
function syncInstalledHook(
  hooksDir: string,
  name: string,
  render: (t: T) => Buffer,
  t: T,
): boolean {
  const path = join(hooksDir, name);
  let installed: Buffer;
  try {
    installed = readFileSync(path);
  } catch {
    return false;
  }
  const current = render(t);
  if (installed.equals(current)) return false;
  // Atomic install: a crash mid-write must not leave a torn hook —
  // write the sibling temp file, then rename over the target.
  const tmp = `${path}.tmp-${process.pid}`;
  try {
    writeFileSync(tmp, current, { mode: 0o755 });
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  return true;
}

export function syncInstalledPrePush(hooksDir: string, t: T): boolean {
  return syncInstalledHook(hooksDir, "pre-push", renderPrePush, t);
}

/** §22.1 (ревью): `pre-commit` loads `leak-scan.ts` from its own
 * directory — a plugin update must copy the scanner beside an
 * installed gate, atomically like the gates themselves, or the hook
 * fails open. No installed `pre-commit` → nothing to sync. Returns
 * true when the file moved. */
export function syncInstalledLeakScan(hooksDir: string): boolean {
  return syncInstalledSupportFile(hooksDir, "leak-scan.ts");
}

/** §22.1 / §24.1: a module the installed hooks import from their own
 * directory (`leak-scan.ts`, `hook-lib.mjs`) follows a plugin update
 * atomically. No installed `pre-commit` → nothing installed, nothing
 * to sync. Returns true when the file moved. */
export function syncInstalledSupportFile(hooksDir: string, name: string): boolean {
  const preCommit = join(hooksDir, "pre-commit");
  if (!existsSync(preCommit)) return false;
  const path = join(hooksDir, name);
  const current = readFileSync(join(PLUGIN_HOOKS_DIR, name));
  try {
    if (readFileSync(path).equals(current)) return false;
  } catch {
    // missing — write it
  }
  const tmp = `${path}.tmp-${process.pid}`;
  try {
    writeFileSync(tmp, current);
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  return true;
}

/** §18.1 + §22.1: every language-versioned gate the installer drops
 * (`pre-push` AND `pre-commit`) — a language change or plugin update
 * rewrites each installed one, plus the scanner module `pre-commit`
 * loads. Returns true when any file moved. */
export function syncInstalledGateHooks(hooksDir: string, t: T): boolean {
  const a = syncInstalledHook(hooksDir, "pre-push", renderPrePush, t);
  const b = syncInstalledHook(hooksDir, "pre-commit", renderPreCommit, t);
  const c = syncInstalledLeakScan(hooksDir);
  const lib = syncInstalledSupportFile(hooksDir, "hook-lib.mjs");
  let d = false;
  let e = false;
  const postCheckoutSrc = join(PLUGIN_HOOKS_DIR, "post-checkout");
  const postCheckoutDst = join(hooksDir, "post-checkout");
  if (existsSync(postCheckoutSrc)) {
    try {
      const srcBuf = readFileSync(postCheckoutSrc);
      const dstBuf = existsSync(postCheckoutDst) ? readFileSync(postCheckoutDst) : null;
      if (!dstBuf || !dstBuf.equals(srcBuf)) {
        writeFileSync(postCheckoutDst, srcBuf, { mode: 0o755 });
        chmodSync(postCheckoutDst, 0o755);
        d = true;
      }
    } catch {}
  }
  const refTxSrc = join(PLUGIN_HOOKS_DIR, "reference-transaction");
  const refTxDst = join(hooksDir, "reference-transaction");
  if (existsSync(refTxSrc)) {
    try {
      const srcBuf = readFileSync(refTxSrc);
      const dstBuf = existsSync(refTxDst) ? readFileSync(refTxDst) : null;
      if (!dstBuf || !dstBuf.equals(srcBuf)) {
        writeFileSync(refTxDst, srcBuf, { mode: 0o755 });
        chmodSync(refTxDst, 0o755);
        e = true;
      }
    } catch {}
  }
  return a || b || c || lib || d || e;
}

/** §17.3 (Б2) & §24.1: standard names the installer covers — 27 standard hooks from HOOK_NAMES. */
function standardHookNames(): readonly string[] {
  return HOOK_NAMES;
}

/** §18.1: true when `installed` is a byte-for-byte `pre-push` rendered
 * under a language other than the current one — the shipped installer
 * drops exactly one variant regardless of the `language` setting. */
function isOtherLanguageRender(
  installed: Buffer,
  render: (t: T) => Buffer,
  t: T,
): boolean {
  for (const lang of LANGS) {
    if (lang === t.lang) continue;
    try {
      if (installed.equals(render(createT(lang)))) return true;
    } catch {
      // a broken rendering simply does not match
    }
  }
  return false;
}

/**
 * §16.6 (PLUG-189): a plugin update changes the hook but the installed
 * copy in `hooksDir` does not follow — a stale hook may reject every
 * push («no marker» for the new token file names). Release compares the
 * installed hook byte-for-byte with the plugin's and refuses early with
 * a reinstall hint. A missing hook is not an error: the gate is a
 * forgetfulness guard, an absent guard simply does not fire.
 */
export function assertInstalledHookFresh(deps: ReleaseDeps): void {
  const t = deps.t ?? T_RU;
  // §17.3 (Б2): the installer writes a wrapper under EVERY standard
  // name — `pre-push` is the gate, the rest are copies of `chain`. A
  // stale or missing file of any kind leaves local hooks silently
  // disabled; missing files count only when at least one wrapper exists
  // (no hooks installed at all = no guard, not an error).
  const dir = deps.hooksDir();
  const names = standardHookNames();
  const stale: string[] = [];
  const missing: string[] = [];
  let present = 0;
  for (const name of names) {
    let installed: Buffer;
    try {
      installed = readFileSync(join(dir, name));
    } catch {
      missing.push(name);
      continue;
    }
    present++;
    // §18.1 (PLUG-247a): the gates are language-versioned — compare an
    // installed `pre-push`/`pre-commit` with the current language's
    // rendering, not the Russian source bytes.
    const gateRender =
      name === "pre-push"
        ? renderPrePush
        : name === "pre-commit"
          ? renderPreCommit
          : null;
    let current: Buffer;
    try {
      if (gateRender) {
        current = gateRender(t);
      } else if (name === "post-checkout") {
        current = readFileSync(join(PLUGIN_HOOKS_DIR, "post-checkout"));
      } else if (name === "reference-transaction") {
        current = readFileSync(join(PLUGIN_HOOKS_DIR, "reference-transaction"));
      } else {
        current = readFileSync(join(PLUGIN_HOOKS_DIR, "chain"));
      }
    } catch {
      continue;
    }
    if (!installed.equals(current)) {
      // §18.1: the shipped installer copies the repo's gate sources as
      // is, so a fresh install may carry another language's MESSAGES —
      // that copy is still fresh; sync it to the current language in
      // place.
      if (gateRender && isOtherLanguageRender(installed, gateRender, t)) {
        try {
          syncInstalledHook(dir, name, gateRender, t);
        } catch {
          // a failed rewrite still leaves a working hook — not stale
        }
        continue;
      }
      stale.push(name);
    }
  }
  // §22.1: `pre-commit` imports `leak-scan.ts` from its own directory —
  // a stale or missing copy silently disables the staged scan (the hook
  // fails open). It is not language-versioned, so with `pre-commit`
  // installed the scanner is synced in place; a failed sync (or a stale
  // file without the gate) stays part of the freshness report.
  // §24.1: the same for `hook-lib.mjs`, which every hook imports.
  for (const scanName of ["leak-scan.ts", "hook-lib.mjs"]) {
    const scanFresh = () => {
      try {
        return readFileSync(join(dir, scanName)).equals(
          readFileSync(join(PLUGIN_HOOKS_DIR, scanName)),
        );
      } catch {
        return false;
      }
    };
    if (!scanFresh() && existsSync(join(dir, "pre-commit"))) {
      try {
        syncInstalledSupportFile(dir, scanName);
      } catch {
        // stays stale below
      }
    }
    if (!scanFresh() && present > 0) stale.push(scanName);
  }
  // §17.3 (ревью PLUG-214): `push-to-checkout` is retired — a leftover
  // wrapper still disables git's built-in worktree update on
  // updateInstead pushes. Its presence alone is a stale install.
  if (existsSync(join(dir, "push-to-checkout"))) {
    stale.push("push-to-checkout");
  }
  // §17.3 (ревью PLUG-210): a partial install (e.g. a pre-r26 one with
  // `pre-push` only) leaves every OTHER local hook dead — that is a
  // stale install, not «guard absent».
  const problems = [
    ...stale,
    ...(present > 0 && missing.length
      ? [t("rel.hookMissingWrappers", { missing: missing.join(", ") })]
      : []),
  ];
  if (problems.length) {
    throw new OrchestratorError(
      "hook-stale",
      t("rel.hookStale", { problems: problems.join(", ") }),
      t("rel.hookStaleHint", {
        installPath: join(PLUGIN_HOOKS_DIR, "install.mjs"),
        hooksDir: deps.hooksDir(),
      }),
    );
  }
}

// ── Notify / comment helpers ───────────────────────────────────────────

async function commentOnTask(
  deps: { bbCli: BbCli; log?: { warn?(m: string): void } },
  taskKey: string,
  text: string,
): Promise<void> {
  try {
    await runChecked(deps.bbCli, [
      "tasks",
      "comment",
      taskKey,
      "--body",
      text,
    ]);
  } catch (e) {
    deps.log?.warn?.(`orchestrator: release comment: ${message(e)}`);
  }
}

// ── runRelease: steps 1–5 dispatch ─────────────────────────────────────

/**
 * The `bb orchestrator release` entry: caller gate → приёмка → sync →
 * project checks → machine scan → audit dispatch. Throws
 * `OrchestratorError` on any step failure — the task stays with the
 * coordinator. Returns as soon as the audit thread is dispatched.
 */
/** (r11.7, orchestrator §26.5, ADR-0028) KB cleanliness gate:
 * При kb.enabled: true и requireCleanOnRelease: true (по умолчанию) проверяется git -C <kb.path> status --porcelain;
 * при наличии незакоммиченных изменений — отказ release-refused: uncommitted-kb: в базе знаний незакоммиченные файлы (<файлы>)
 * (при requireCleanOnRelease: false проверка только при наличии флага --kb).
 * Shared by the normal pipeline and the §2 п.0.2 `merged-upstream` path. */
async function assertKbCleanOnRelease(
  deps: ReleaseDeps,
  input: ReleaseInput,
): Promise<void> {
  const t = deps.t ?? T_RU;
  const kbCfg = deps.kbConfig?.();
  if (!kbCfg || !kbCfg.enabled) return;
  const shouldCheckClean = kbCfg.requireCleanOnRelease || Boolean(input.kb);
  if (!shouldCheckClean) return;
  const kbStatus = await deps.cmd.run("git", [
    "-C",
    kbCfg.path,
    "status",
    "--porcelain",
  ]);
  if (kbStatus.exitCode !== 0) {
    throw new OrchestratorError(
      "release-refused",
      t("rel.uncommittedKbFailed", {
        error: kbStatus.stderr.trim() || kbStatus.stdout.trim(),
      }),
    );
  }
  const dirtyLines = kbStatus.stdout
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  if (dirtyLines.length > 0) {
    const files = dirtyLines
      .map((l) => l.replace(/^[A-Z?!\s]+\s+/, ""))
      .join(", ");
    throw new OrchestratorError(
      "release-refused",
      t("rel.uncommittedKb", { files }),
    );
  }
}

export async function runRelease(
  input: ReleaseInput,
  deps: ReleaseDeps,
): Promise<ReleaseResult> {
  const t = deps.t ?? T_RU;
  if (!isCoordinator(input.caller, deps.probes)) {
    throw new OrchestratorError(
      "not-a-coordinator",
      `thread ${input.caller.threadId} is not a coordinator`,
      "release is only available to coordinator threads",
    );
  }

  const cfg = deps.loadReleaseConfig();
  if (cfg.empty) {
    throw new OrchestratorError(
      "release-disabled",
      t("rel.disabled"),
      t("rel.disabledHint"),
    );
  }
  if (!cfg.config) {
    const first = cfg.errors[0];
    throw new OrchestratorError(
      "release-config-invalid",
      t("rel.cfgInvalid", {
        detail: first ? `${first.path}: ${first.message}` : "invalid",
      }),
      t("rel.cfgInvalidHint"),
    );
  }

  // orchestrator §2 rev 20: the release-audit level must exist up front —
  // the checking agent is part of the pipeline, not an optional extra.
  const policyLoad = await deps.loadPolicy();
  if (!policyLoad.policy) {
    const first = policyLoad.errors[0];
    throw new OrchestratorError(
      "policy-invalid",
      `policy is not usable: ${first ? `${first.path}: ${first.message}` : "empty"}`,
    );
  }
  if (!policyLoad.policy.levels[AUDIT_LEVEL]) {
    throw new OrchestratorError(
      "release-level-missing",
      t("rel.auditLevelMissing", { level: AUDIT_LEVEL }),
      t("rel.auditLevelMissingHint"),
    );
  }
  if (policyLoad.policy.levels[AUDIT_LEVEL].autoFallback !== true) {
    throw new OrchestratorError(
      "policy.releaseAuditAutoFallbackRequired",
      "levels.release-audit.autoFallback: true required",
    );
  }
  await requireServerMetadataContracts(deps.serverCapabilities);

  // §16.6 (PLUG-189): a stale installed hook would refuse the §5 push
  // («no marker» for the new token file names) — refuse early with a
  // reinstall hint instead.
  assertInstalledHookFresh(deps);

  // Step 1 — приёмка.
  const { taskKey, executor, taskProjectId } = await acceptTask(input, deps);
  if (deps.store.activeReleaseByTask(taskKey)) {
    throw new OrchestratorError(
      "release-in-progress",
      t("rel.inProgress", { taskKey }),
    );
  }
  // §2 п.0.3 (r11.16, ADR-0049): any live delegation of the task owns the
  // partial unique index — starting the pipeline here would run steps 2–4
  // and only then crash on the audit insert. Refuse before git/checks and
  // before the merged-upstream fork; no releases row is created.
  const activeDelegation = deps.store.activeByTaskKey(taskKey);
  if (activeDelegation) {
    throw new OrchestratorError(
      "task-already-delegated",
      t("rel.taskDelegated", {
        id: activeDelegation.id,
        level: activeDelegation.level,
        status: activeDelegation.status,
      }),
      t("rel.taskDelegatedHint", { id: activeDelegation.id }),
    );
  }
  // orchestrator §53.4 п.4 (PLUG-631): the release ends the task's
  // «waiting for a human» mark.
  deps.store.clearCoordinatorWait(taskKey);
  // §2 п.0.2 (r11.9) + orchestrator §5.6 (r34.1): the result is already
  // on `origin/<target>` (external PR, squash, manual merge + the
  // `--mark-merged` mark). No copy, branch switch, local merge, project
  // checks or audit — steps 0/0.1 and the step-7 upstream proof run
  // before the task is closed.
  if (executor.merge_status === "merged-upstream") {
    return await runReleaseMergedUpstream(
      input,
      deps,
      cfg.config!,
      taskKey,
      executor,
      executor.project_id ?? taskProjectId ?? "",
    );
  }
  // §16.6: publish the branch that holds the task's result — a merged
  // round lives on `merged_into` in the coordinator's copy; anything else
  // still sits on the executor's own branch.
  let repo: string | null;
  let branch: string | null;
  if (executor.merge_status === "merged") {
    if (!executor.merged_into) {
      throw new OrchestratorError(
        "release-refused",
        t("rel.mergedNoBranch"),
      );
    }
    const coordThread = await deps.threads.get({
      threadId: input.caller.threadId,
    });
    repo = coordThread.environmentPath ?? null;
    branch = executor.merged_into;
    if (!repo) {
      throw new OrchestratorError(
        "release-refused",
        t("rel.mergedNoCopy"),
      );
    }
  } else {
    if (!executor.thread_id) {
      throw new OrchestratorError(
        "release-refused",
        t("rel.noExecThread"),
      );
    }
    const execThread = await deps.threads.get({
      threadId: executor.thread_id,
    });
    repo = execThread.environmentPath ?? null;
    branch = execThread.environmentBranchName ?? null;
    if (!repo || !branch) {
      throw new OrchestratorError(
        "release-refused",
        t("rel.noCopy"),
      );
    }
    // §17.3 (ревью PLUG-214): a running executor turn can commit onto
    // the branch while the pipeline's checks hold it — refuse at step 1
    // instead of publishing work no review covered.
    if (await executorTurnActive(deps, executor.thread_id)) {
      throw new OrchestratorError(
        "release-refused",
        t("rel.execTurn", { taskKey }),
        t("rel.execTurnHint"),
      );
    }
  }
  // §6 (r7): the settings project is the REPOSITORY's bb project — a
  // delegation dispatched from a parent project whose root sits above
  // the repo must not pick up the parent's settings. The merged and
  // executor copies are worktrees of one repo, so either copy's
  // `--git-common-dir` lands on the same main checkout.
  const recordedProjectId = executor.project_id ?? taskProjectId ?? "";
  const settingsProject = await settingsProjectId(
    deps,
    repo,
    recordedProjectId,
    cfg.config,
  );
  // §58.5: the task without a project anywhere is recorded under the
  // repository's, never the caller's.
  const delegationProjectId = recordedProjectId || settingsProject;
  if (delegationProjectId && settingsProject !== delegationProjectId) {
    deps.log?.warn?.(
      `orchestrator release: repository project ${settingsProject} differs from task project ${delegationProjectId}; using ${settingsProject}`,
    );
  }
  // §41.7 п.2: effective policy of the release repository's project (used for
  // release-audit level/route, confidentialPaths, and verifyReleaseDocumentsGate).
  let effectivePolicyLoad: PolicyLoad = policyLoad;
  if (deps.loadPolicyForProject) {
    const projLoad = await deps.loadPolicyForProject(settingsProject);
    if (!projLoad.policy) {
      throw policyLoadRefusalError(projLoad, t);
    }
    if (!projLoad.policy.levels[AUDIT_LEVEL]) {
      throw new OrchestratorError(
        "release-level-missing",
        t("rel.auditLevelMissing", { level: AUDIT_LEVEL }),
        t("rel.auditLevelMissingHint"),
      );
    }
    if (projLoad.policy.levels[AUDIT_LEVEL].autoFallback !== true) {
      throw new OrchestratorError(
        "policy.releaseAuditAutoFallbackRequired",
        "levels.release-audit.autoFallback: true required",
      );
    }
    effectivePolicyLoad = projLoad;
  }
  const project = resolveProject(cfg.config!, settingsProject);
  const commonDirRaw = await git(deps, repo, [
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  ]).catch(() => "");
  const repoRoot = commonDirRaw ? dirname(commonDirRaw) : repo;
  if (
    isLiveCheckoutMigrating(deps.store, repoRoot) ||
    isLiveCheckoutMigrating(deps.store, repo)
  ) {
    throw new OrchestratorError(
      "live-checkout-migrating",
      "live-checkout-migrating: идёт миграция служебной копии live-checkout",
    );
  }
  if (project.excluded) {
    throw new OrchestratorError(
      "release-excluded",
      t("rel.excluded", {
        project: settingsProject,
        delegation: delegationProjectId,
      }),
    );
  }
  // §18.6: requireNote — без явного --kb/--no-kb шаг 1 отказывает.
  if (project.requireNote && !input.kb && !input.noKb) {
    throw new OrchestratorError(
      "release-refused",
      t("rel.requireNote", { taskKey }),
    );
  }
  await assertKbCleanOnRelease(deps, input);
  // §18.3 + release §2 п.0 (r11): доступность провайдера PR — на шаге
  // 1, до платного аудита.
  if (project.target.action === "pr") {
    await checkPrProvider(deps, repo, project);
  }
  // §37.2 (PLUG-478): if target branch does not exist locally and origin is
  // provably empty, fail with `remote-empty` BEFORE lock/row/token/audit.
  const targetRefProbe = await deps.cmd.run(
    "git",
    ["-C", repo, "rev-parse", "--verify", "--quiet", `origin/${project.target.branch}`],
    { timeoutMs: 15_000 },
  );
  if (targetRefProbe.exitCode !== 0) {
    const remoteProbe = await probeRemoteEmpty(deps.cmd, repo);
    if (remoteProbe.state === "empty") {
      throw new OrchestratorError(
        "remote-empty",
        t("remoteEmpty.message"),
        t("remoteEmpty.hint"),
      );
    }
  }
  // §16.6 (PLUG-189): a merged result publishes from the COORDINATOR's
  // copy — under the same per-copy lock `merge` takes (§14 check 4: one
  // merge/release per copy at a time), with the busy/clean checks BEFORE
  // `git switch` and the copy restored to its original branch in
  // `finally`. PLUG-191: the executor's own worktree takes the same
  // lock — two parallel release runs of one task would otherwise race
  // `git merge`/`--amend`/`git switch` in the same directory. It records
  // NO state and is never restored: unlike the coordinator's, this copy
  // is not required clean up front, so a restore would either mask the
  // real error over pre-existing dirt or wedge a dirty worktree's lock.
  const coordinatorCopy = executor.merge_status === "merged";
  const mgit: MergeGit = (args, opts) =>
    deps.cmd.run("git", ["-C", repo, ...args], {
      timeoutMs: opts?.timeoutMs ?? 120_000,
    });
  const gitDir = await git(deps, repo, ["rev-parse", "--absolute-git-dir"]);
  const lockPath = join(gitDir, MERGE_LOCK_NAME);
  const canonicalWorktreePath = await canonicalizeFuturePath(repo);
  await assertReleaseStartClear(
    deps,
    repo,
    project.target.branch,
    canonicalWorktreePath,
    t,
  );
  const inst = instOf(deps);
  const owner = coordinatorCopy
    ? `${RELEASE_COPY_LOCK_PREFIX}${inst.instanceId}:${randomBytes(12).toString("hex")}`
    : `${RELEASE_EXEC_COPY_LOCK_PREFIX}${inst.instanceId}:${randomBytes(12).toString("hex")}`;
  const releaseLock = await acquireCopyLock(mgit, repo, lockPath, {
    owner,
    label: `release ${taskKey}`,
    instanceState: inst,
    store: deps.store,
    gitDir,
    now: deps.now,
    t,
  });
  if (coordinatorCopy) inst.activeReleaseCopies.add(owner);
  const releaseRef: { id?: number; reserved?: boolean; abortedBranchSha?: string } = {};
  let copyRestore: ReleaseCopyRestore | undefined;
  let disposedDuringRun = false;
  try {
    await assertReleaseStartClear(
      deps,
      repo,
      project.target.branch,
      canonicalWorktreePath,
      t,
    );
    if (coordinatorCopy) {
      const busy = COPY_BUSY_MARKERS.filter((n) =>
        existsSync(join(gitDir, n)),
      );
      if (busy.length) {
        throw new OrchestratorError(
          "copy-busy",
          t("rel.copyBusy", { ops: busy.join(", ") }),
          t("rel.copyBusyHint"),
        );
      }
      // §16.6: a dirty coordinator copy refuses BEFORE the switch —
      // uncommitted work must not travel onto merged_into.
      const porcelain = await git(deps, repo, ["status", "--porcelain"]);
      if (porcelain.trim()) {
        throw new OrchestratorError(
          "dirty-coordinator",
          t("rel.copyDirty"),
          t("rel.copyDirtyHint"),
        );
      }
      const headRef = await git(deps, repo, ["symbolic-ref", "HEAD"], {
        allowFail: true,
      });
      const currentBranch = headRef.startsWith("refs/heads/")
        ? headRef.slice("refs/heads/".length)
        : "";
      if (!currentBranch) {
        throw new OrchestratorError(
          "detached-head",
          t("rel.detached"),
          t("rel.detachedHint"),
        );
      }
      const originalHead = await git(deps, repo, ["rev-parse", "HEAD"]);
      // §16.6 (PLUG-191): when the copy already sits on the published
      // branch its tip legitimately advances (the sync merge is real
      // work) — record an EMPTY head so this run's restore AND a
      // stale-lock breaker check branch+clean only. A recorded HEAD the
      // copy can never return to would wedge the lock forever.
      const restoreHead = currentBranch === branch ? null : originalHead;
      recordLockState(lockPath, currentBranch, restoreHead, { owner });
      copyRestore = { branch: currentBranch, head: restoreHead, lockPath, owner };
    }
    // Переключение ветки выполняет runReleaseSteps только после
    // атомарной вставки резерва releases: отклонённая гонка не имеет
    // права менять HEAD или файлы своей копии.
    return await runReleaseSteps(
      {
        taskKey,
        executor,
        project,
        repo,
        branch,
        policyLoad: effectivePolicyLoad as PolicyLoad & { policy: Policy },
        settingsProjectId: settingsProject,
        delegationProjectId,
        taskProjectId,
        copyRestore,
        lockCtx: { lockPath, owner, gitDir },
      },
      input,
      deps,
      releaseRef,
    );
  } catch (e) {
    if (isPluginDisposedError(e)) disposedDuringRun = true;
    throw e;
  } finally {
    try {
      // §48.4 п.3: finally не зависит от базы — решение принимает состояние в памяти.
      if (!releaseRef.reserved) {
        if (lockOwnedBy(lockPath, owner)) {
          const lockInfo = readLockInfo(lockPath);
          if (lockInfo?.sync) {
            const syncErr = await rollbackSyncState(mgit, gitDir, lockInfo.sync, t).catch(message);
            if (syncErr) {
              deps.log?.warn?.(`orchestrator release: rollback sync ${repo}: ${syncErr}`);
            }
          }
        }
        releaseLock();
      } else if (disposedDuringRun) {
        // База закрыта, копия координатора зарезервирована (`reserved`):
        // замок остаётся журналу выкладок — восстановит новый экземпляр.
        const cur = inst.heldCopyLocks.get(lockPath);
        if (cur?.owner === owner) inst.heldCopyLocks.delete(lockPath);
      } else {
        let row: ReleaseRow | undefined;
        let hasRunningChecks = false;
        let dbClosed = false;
        try {
          row = releaseRef.id === undefined
            ? undefined
            : deps.store.getRelease(releaseRef.id);
          if (row?.restore_owner) {
            hasRunningChecks = deps.store.releaseHasRunningChecks(row.id);
          }
        } catch (dbErr) {
          if (isPluginDisposedError(dbErr)) dbClosed = true;
          else throw dbErr;
        }
        if (dbClosed) {
          const cur = inst.heldCopyLocks.get(lockPath);
          if (cur?.owner === owner) inst.heldCopyLocks.delete(lockPath);
        } else if (!row?.restore_owner) {
          if (lockOwnedBy(lockPath, owner)) {
            const lockInfo = readLockInfo(lockPath);
            if (lockInfo?.sync) {
              const syncErr = await rollbackSyncState(mgit, gitDir, lockInfo.sync, t).catch(message);
              if (syncErr) {
                deps.log?.warn?.(`orchestrator release: rollback sync ${repo}: ${syncErr}`);
              }
            }
          }
          releaseLock();
        } else if (hasRunningChecks) {
          // §48.2 п.6: замок `reserved`, оставленный до конца проверок, в heldCopyLocks не числится.
          const cur = inst.heldCopyLocks.get(lockPath);
          if (cur?.owner === owner) inst.heldCopyLocks.delete(lockPath);
          deps.log?.warn?.(
            `orchestrator release: copy restore deferred while checks finish in ${repo}`,
          );
        } else {
          try {
            const error = await restorePendingReleaseCopy(
              deps,
              row,
              row.restore_branch === branch ? releaseRef.abortedBranchSha : null,
            );
            if (error && row.status === "failed") {
              deps.log?.warn?.(`orchestrator release: restore copy ${repo}: ${error}`);
            } else if (error) {
              throw new OrchestratorError(
                "copy-not-restored",
                t("rel.copyNotRestored", { error }),
                t("rel.copyNotRestoredHint", { repo }),
              );
            }
          } finally {
            const cur = inst.heldCopyLocks.get(lockPath);
            if (cur?.owner === owner) inst.heldCopyLocks.delete(lockPath);
          }
        }
      }
    } finally {
      if (coordinatorCopy) inst.activeReleaseCopies.delete(owner);
    }
  }
}

// ── Step 1 (продолжение): гейт ревью по публикуемым SHA (§17.3) ──────

async function shaExists(
  deps: ReleaseDeps,
  repo: string,
  sha: string,
): Promise<boolean> {
  const res = await deps.cmd.run("git", ["-C", repo, "cat-file", "-e", sha], {
    timeoutMs: 30_000,
  });
  return res.exitCode === 0;
}

async function isAncestor(
  deps: ReleaseDeps,
  repo: string,
  ancestor: string,
  descendant: string,
): Promise<boolean> {
  const res = await deps.cmd.run(
    "git",
    ["-C", repo, "merge-base", "--is-ancestor", ancestor, descendant],
    { timeoutMs: 30_000 },
  );
  return res.exitCode === 0;
}

/** §24.2: читаемый список UI-файлов записи для строки отказа. */
function stagedUiFileList(row: StagedFeatureRow): string {
  try {
    const files = JSON.parse(row.ui_files ?? "[]") as unknown;
    if (Array.isArray(files)) {
      return files
        .filter((f): f is string => typeof f === "string")
        .slice(0, 10)
        .join(", ");
    }
  } catch {
    // битый JSON — имя файла в отказе не критично
  }
  return "";
}

/**
 * §2 шаг 0.1 (r11.5) / orchestrator §24.2 (r33.6): незамерженные
 * UI-фичи того же плагина. Плагин(ы) выкладываемой ветки — каждый
 * каталог `plugins/<name>/` в её диффе от merge-base с целевой веткой;
 * без такого диффа — имя плагина из собственной staged-записи задачи,
 * иначе имя пакета/каталога репозитория. Запись мешает выкладке, когда
 * её `result_sha` — не предок ни HEAD, ни `origin/<target>`
 * (`merge-base --is-ancestor` ≠ 0) и не покрыт опубликованным релизом
 * задачи. Сама выкладываемая задача не считается.
 */
async function unmergedUiFeatures(
  deps: ReleaseDeps,
  repo: string,
  project: ResolvedProject,
  taskKey: string,
): Promise<StagedFeatureRow[]> {
  const names = new Set<string>();
  let base: string | null = null;
  for (const ref of [
    `origin/${project.target.branch}`,
    project.target.branch,
  ]) {
    if (!(await gitRefExists(deps, repo, ref))) continue;
    const mb = await git(deps, repo, ["merge-base", ref, "HEAD"], {
      allowFail: true,
      timeoutMs: 30_000,
    });
    if (mb.trim()) {
      base = mb.trim();
      break;
    }
  }
  if (base) {
    const changed = (
      await git(deps, repo, ["diff", "--name-only", base, "HEAD"], {
        allowFail: true,
        timeoutMs: 60_000,
      })
    )
      .split("\n")
      .filter(Boolean);
    for (const n of pluginNamesForPaths(changed)) names.add(n);
  }
  if (!names.size) {
    const own = deps.store.stagedFeature(taskKey);
    names.add(own?.plugin_name ?? pluginNameForRepo(repo));
  }
  const self = normalizeTaskKey(taskKey);
  const seen = new Set<string>();
  const offenders: StagedFeatureRow[] = [];
  for (const name of names) {
    for (const row of deps.store.stagedFeaturesForPlugin(
      name,
      "in_review",
    )) {
      if (row.ui_touched !== 1 || row.task_key === self) continue;
      if (seen.has(row.task_key)) continue;
      // r11.5: пропуск только когда `result_sha` покрыт опубликованным
      // релизом — задача, опубликованная ранее и доработанная новым
      // заходом (новый sha старый релиз не содержит), сторожится снова.
      const publishedSha = deps.store.lastPublishedSha(row.task_key);
      if (
        publishedSha &&
        (await isAncestor(deps, repo, row.result_sha, publishedSha))
      )
        continue;
      if (await isAncestor(deps, repo, row.result_sha, "HEAD")) continue;
      // r11.5: коммит уже в `origin/<target>` — синк шага 2 подтянет
      // его в выкладываемую ветку, сброса интерфейса не будет.
      if (
        await isAncestor(
          deps,
          repo,
          row.result_sha,
          `origin/${project.target.branch}`,
        )
      )
        continue;
      seen.add(row.task_key);
      offenders.push(row);
    }
  }
  return offenders;
}

/** §17.3 (ревью PLUG-214): first parent of `sha` — the review gate
 * descends through the pipeline's own commits; null for a root. */
async function firstParent(
  deps: ReleaseDeps,
  repo: string,
  sha: string,
): Promise<string | null> {
  const line = await git(deps, repo, [
    "rev-list",
    "--parents",
    "-n",
    "1",
    sha,
  ]);
  return line.split(/\s+/)[1] ?? null;
}

/**
 * §17.3 (ревью PLUG-214): on the executor-branch path an in-flight turn
 * of the executor's thread refuses the release at step 1 — a commit it
 * lands while the pipeline runs would publish unreviewed. A queued
 * request counts as active too.
 *
 * §17.3 (ревью PLUG-216 п.2): the thread status is the PRIMARY signal —
 * a turn that died on `provider/error` without `turn/completed` leaves
 * `turn/started` newest in the journal and would refuse every retry
 * forever. The watchdog's stop-confirm (§16.5) reads `idle`/`error` as
 * "no turn". The journal is the second signal: on a stopped thread it
 * still sees a queued `client/turn/requested` the status does not show,
 * and with no readable status it keeps the old newest-event heuristic.
 */
async function executorTurnActive(
  deps: ReleaseDeps,
  threadId: string,
): Promise<boolean> {
  let stopped = false;
  try {
    const t = await deps.threads.get({ threadId });
    if (t.status && t.status !== "idle" && t.status !== "error") {
      return true;
    }
    stopped = t.status === "idle" || t.status === "error";
  } catch (e) {
    deps.log?.warn?.(
      `orchestrator: executor turn status ${threadId}: ${message(e)}`,
    );
  }
  try {
    const events = await deps.threads.events.list({
      threadId,
      order: "desc",
      limit: "20",
      types: [
        "turn/started",
        "turn/completed",
        "turn.failed",
        "turn/failed",
        "client/turn/requested",
      ],
    });
    const newest = events[0];
    // a confirmed-stopped thread: only a queued request can still start
    // a turn — a stale `turn/started` means the turn died unreported.
    // §17.3 (ревью PLUG-217): and only a FRESH one — the list is desc,
    // so a request heading it is already newer than any completed
    // turn; the 2-minute window is what lets a request that never
    // reached `turn/started` (provider dead, client gone) stop
    // refusing every release, which the gate exists to avoid.
    if (stopped) {
      if (newest?.type !== "client/turn/requested") return false;
      return (
        (deps.now?.() ?? Date.now()) - newest.createdAt <=
          STALE_TURN_REQUEST_MS
      );
    }
    return (
      newest?.type === "turn/started" ||
      newest?.type === "client/turn/requested"
    );
  } catch (e) {
    deps.log?.warn?.(
      `orchestrator: executor turn check ${threadId}: ${message(e)}`,
    );
    return false;
  }
}

/** Verdict of the review bound to `sha` under `taskKey` (§16.7). */
async function okReviewOn(
  deps: ReleaseDeps,
  policy: Policy,
  taskKey: string,
  sha: string,
  opts?: { allowSpecReview?: boolean },
): Promise<DelegationRow | undefined> {
  const reviews = deps.store
    .delegationsByTask(taskKey)
    .filter(
      (d) =>
        isReleaseReviewRow(d, policy, (rev) => deps.store.rolePackRevision(rev)) &&
        d.status === "done" &&
        d.continue_from === sha,
    );
  const review =
    reviews.find((d) => !isSpecReviewDelegation(d)) ??
    (opts?.allowSpecReview === true
      ? reviews.find((d) => isSpecReviewDelegation(d))
      : undefined);
  if (!review) return undefined;
  const show = await runJson<TaskShow>(deps.bbCli, [
    "tasks",
    "show",
    taskKey,
    "--json",
  ]).catch(() => ({ comments: [] }) as TaskShow);
  return (await reviewVerdict(deps, show, review)) === "ok"
    ? review
    : undefined;
}

/**
 * §17.3 (Б4, по ревью PLUG-210): the review gate is part of step 1 —
 * it runs BEFORE the pipeline mutates the branch (sync merge, checks,
 * docs trailer), so a refusal costs seconds, not a full check run.
 *
 * Executor branch: the tip must equal the reviewed `result_sha` modulo
 * the pipeline's own commits (a retry after a mid-run refusal has the
 * sync merge / docs trailer of the failed run on top — recorded in
 * `releases.pipeline_shas`, not foreign work).
 *
 * `merged_into` branch: an OK review on the TIP covers everything under
 * it (coordinator commits included — documents are the coordinator's
 * per release §1). Without one, every merged delegation whose
 * `merged_sha` sits on the tip but not on a published ref needs an OK
 * review on that `merged_sha`, and no commit may remain unexplained.
 */
async function reviewGate(
  deps: ReleaseDeps,
  ctx: {
    taskKey: string;
    executor: DelegationRow;
    project: ResolvedProject;
    repo: string;
    branch: string;
    tipSha: string;
    policy: Policy;
    /** The released project: its own merge records must be in the copy. */
    projectId: string;
  },
): Promise<void> {
  const t = deps.t ?? T_RU;
  const { taskKey, executor, project, repo, branch, tipSha, policy, projectId } = ctx;
  const pipeline = deps.store.pipelineShasForRepo(repo);

  if (executor.merge_status !== "merged") {
    const need = executor.result_sha!;
    if (!(await shaExists(deps, repo, need))) {
      throw new OrchestratorError(
        "release-refused",
        t("rel.resultMissing", {
          taskKey,
          sha7: need.slice(0, 7),
          repo,
        }),
      );
    }
    const taskRows = deps.store.delegationsByTask(taskKey);
    const reviewRows = taskRows.filter(
      (d) => isReleaseReviewRow(d, policy, (rev) => deps.store.rolePackRevision(rev)) && d.continue_from,
    );
    if (reviewRows.some((d) => isSpecReviewDelegation(d))) {
      let plainBound = false;
      let specBound = false;
      for (const d of reviewRows) {
        if (!(await reviewRefResolvesToSha(deps, repo, d.continue_from!, need))) {
          continue;
        }
        if (isSpecReviewDelegation(d)) specBound = true;
        else plainBound = true;
      }
      if (
        specBound &&
        !plainBound &&
        !(await confirmedDocsOnlyRelease(deps, policy, taskRows, {
          repo,
          sha: tipSha,
          targetBranch: project.target.branch,
        }))
      ) {
        throw new OrchestratorError(
          "release-refused",
          t("rel.missingNoReview", { sha7: need.slice(0, 7) }),
        );
      }
    }
    // «Опубликовано» — the same notRefs the merged path builds below:
    // the remote target plus every published tip recorded for this
    // copy. A sync merge now records ONLY its own merge commit in
    // pipeline_shas (ревью PLUG-216 Б1), so the origin range it pulled
    // in is excused by remote reachability instead — and a fast-forward
    // sync leaves the gate satisfied outright.
    const notRefs: string[] = [];
    const target = `origin/${project.target.branch}`;
    if (await gitRefExists(deps, repo, target)) notRefs.push(target);
    for (const sha of deps.store.publishedShasForRepo(repo)) {
      if (await shaExists(deps, repo, sha)) notRefs.push(sha);
    }
    const extra = (
      await git(deps, repo, [
        "rev-list",
        tipSha,
        "--not",
        need,
        ...notRefs,
      ])
    )
      .split("\n")
      .filter(Boolean)
      .filter((s) => !pipeline.has(s));
    if (extra.length) {
      throw new OrchestratorError(
        "unreviewed-commits",
        t("rel.unreviewed", {
          taskKey,
          branch,
          sha7: need.slice(0, 7),
          list: extra.map((x) => x.slice(0, 7)).join(", "),
        }),
        t("rel.unreviewedHint"),
      );
    }
    return;
  }

  // merged_into: an OK review on the tip covers everything below it —
  // and an OK review UNDER the tip counts when only the pipeline's own
  // commits separate it from the tip (ревью PLUG-214: a retry after a
  // mid-run refusal carries the failed run's sync merge on top, so the
  // reviewed tip is one first-parent step down).
  const allowSpecReview = await confirmedDocsOnlyRelease(
    deps,
    policy,
    deps.store.delegationsByTask(taskKey),
    { repo, sha: tipSha, targetBranch: project.target.branch },
  );
  let candidate: string | null = tipSha;
  const seen = new Set<string>();
  while (candidate && !seen.has(candidate)) {
    seen.add(candidate);
    const tipReviews = deps.store
      .delegationsByContinueFrom(candidate)
      .filter(
        (d) =>
          isReleaseReviewRow(d, policy, (rev) => deps.store.rolePackRevision(rev)) && d.status === "done",
      );
    const tipReview =
      tipReviews.find((d) => !isSpecReviewDelegation(d)) ??
      (allowSpecReview
        ? tipReviews.find((d) => isSpecReviewDelegation(d))
        : undefined);
    if (tipReview) {
      const tShow = await runJson<TaskShow>(deps.bbCli, [
        "tasks",
        "show",
        tipReview.task_key,
        "--json",
      ]).catch(() => ({ comments: [] }) as TaskShow);
      if ((await reviewVerdict(deps, tShow, tipReview)) === "ok") return;
    }
    if (!pipeline.has(candidate)) break;
    candidate = await firstParent(deps, repo, candidate);
  }

  // «Опубликовано» — reachable from the remote target or from a tip a
  // past release already pushed (`--not` refs; missing objects skipped).
  const notRefs: string[] = [];
  const target = `origin/${project.target.branch}`;
  if (await gitRefExists(deps, repo, target)) notRefs.push(target);
  for (const sha of deps.store.publishedShasForRepo(repo)) {
    if (await shaExists(deps, repo, sha)) notRefs.push(sha);
  }

  // Recorded merges that still need a review: the merge commit is on
  // the published tip AND unreachable from the published refs. A
  // recorded `merged_sha` absent from the copy is a clear refusal, not
  // a bare `rev-list` error — for the task's own rows and the project's
  // never-moved ones. Any other row without its commit here was merged in
  // another repository with a branch of the same name (§58.5): skipping it
  // hides nothing, an unexplained commit still refuses below.
  const unpublished: DelegationRow[] = [];
  for (const row of deps.store.mergedDelegationsInto(branch)) {
    if (!row.merged_sha) continue;
    if (!(await shaExists(deps, repo, row.merged_sha))) {
      const mustExist =
        row.task_key === taskKey ||
        (row.project_id === projectId && !deps.store.findSetupError(row, PROJECT_MOVED_STEP));
      if (!mustExist) continue;
      throw new OrchestratorError(
        "release-refused",
        t("rel.mergeCommitMissing", {
          taskKey,
          sha7: row.merged_sha.slice(0, 7),
          key: row.task_key,
          repo,
        }),
        t("rel.mergeCommitMissingHint"),
      );
    }
    if (!(await isAncestor(deps, repo, row.merged_sha, tipSha))) continue;
    if (notRefs.length) {
      const covered = await deps.cmd.run(
        "git",
        [
          "-C",
          repo,
          "rev-list",
          "--count",
          row.merged_sha,
          "--not",
          ...notRefs,
        ],
        { timeoutMs: 60_000 },
      );
      if (covered.exitCode === 0 && Number(covered.stdout.trim()) === 0) {
        continue; // already on a published ref
      }
    }
    unpublished.push(row);
  }

  // Every commit in the publish range must be explained: reachable from
  // neither the published refs nor an unpublished merge — and not one
  // of the pipeline's own recorded commits.
  const foreign = (
    await git(deps, repo, [
      "rev-list",
      tipSha,
      "--not",
      ...notRefs,
      ...unpublished.map((r) => r.merged_sha!),
    ])
  )
    .split("\n")
    .filter(Boolean)
    .filter((s) => !pipeline.has(s));
  if (foreign.length) {
    throw new OrchestratorError(
      "unreviewed-commits",
      t("rel.foreignCommits", {
        taskKey,
        branch,
        list: foreign.map((x) => x.slice(0, 7)).join(", "),
      }),
      t("rel.foreignCommitsHint", { taskKey, tip: tipSha }),
    );
  }

  for (const row of unpublished) {
    const label = `${row.task_key} → ${row.merged_sha!.slice(0, 7)}`;
    const hint = t("rel.mergedReviewHint", {
      key: row.task_key,
      sha: row.merged_sha,
    });
    const rReviews = deps.store
      .delegationsByTask(row.task_key)
      .filter(
        (d) =>
          isReleaseReviewRow(d, policy, (rev) => deps.store.rolePackRevision(rev)) &&
          d.continue_from === row.merged_sha,
      );
    const rReview =
      rReviews.find((d) => !isSpecReviewDelegation(d)) ??
      (allowSpecReview
        ? rReviews.find((d) => isSpecReviewDelegation(d))
        : undefined);
    if (!rReview) {
      throw new OrchestratorError(
        "unreviewed-commits",
        t("rel.noMergedReview", { taskKey, label }),
        hint,
      );
    }
    if (rReview.status !== "done") {
      throw new OrchestratorError(
        "unreviewed-commits",
        t("rel.mergedReviewStatus", {
          taskKey,
          label,
          status: rReview.status,
        }),
        hint,
      );
    }
    const rShow = await runJson<TaskShow>(deps.bbCli, [
      "tasks",
      "show",
      row.task_key,
      "--json",
    ]).catch(() => ({ comments: [] }) as TaskShow);
    const v = await reviewVerdict(deps, rShow, rReview);
    if (v !== "ok") {
      throw new OrchestratorError(
        "unreviewed-commits",
        t("rel.mergedReviewVerdict", {
          taskKey,
          label,
          word:
            v === "missing"
              ? t("rel.verdictMissingWord")
              : t("rel.verdictNotOkWord"),
        }),
        hint,
      );
    }
  }
}

// ── Steps 2–5: sync → checks → scan → audit dispatch ──────────────────

/**
 * §2 п.0.2 (r11.9) + orchestrator §5.6 (r34.1): выкладка результата,
 * уже лежащего в `origin/<target>` — внешний PR, squash-merge, ручной
 * merge + `bb orchestrator merge <KEY> --mark-merged`. Шаги 0 и 0.1
 * выполняются штатно (захват цели, UI-гейт, приёмочные проверки шага 1 —
 * гейт ревью на `result_sha` уже прошёл в acceptTask); шаги 2–5
 * пропускаются: копия координатора не переключается, локального merge и
 * прогона проверок/скана/аудита нет. Шаг 7 — проверка наличия
 * `merged_sha` на `origin/<target>` — выполняется ДО смены статуса;
 * задача переводится в done при любом целевом действии, PR не
 * открывается.
 */
async function runReleaseMergedUpstream(
  input: ReleaseInput,
  deps: ReleaseDeps,
  config: ReleaseConfig,
  taskKey: string,
  executor: DelegationRow,
  delegationProjectId: string,
): Promise<ReleaseResult> {
  const t = deps.t ?? T_RU;

  // Репозиторий — собственная копия проекта; копия исполнителя и
  // координатора не нужны.
  const listRes = await deps.bbCli.run(["project", "list", "--json"], {
    timeoutMs: 15_000,
  });
  let projects: BbProjectListItem[] = [];
  if (listRes.exitCode === 0) {
    try {
      const parsed: unknown = JSON.parse(listRes.stdout);
      if (Array.isArray(parsed)) {
        projects = parsed as BbProjectListItem[];
      }
    } catch {
      // нечитаемый список → repo не найден → отказ ниже
    }
  }
  const localHost = deps.localHostId
    ? String((await deps.localHostId()) ?? "")
    : "";
  const repo = projectRepoPath(
    projects,
    delegationProjectId,
    localHost,
    localHost,
  );
  if (!repo) {
    throw new OrchestratorError(
      "no-repo",
      t("rel.upstreamNoRepo", { project: delegationProjectId || "—" }),
    );
  }
  const settingsProject = await settingsProjectId(
    deps,
    repo,
    delegationProjectId,
    config,
  );
  if (delegationProjectId && settingsProject !== delegationProjectId) {
    deps.log?.warn?.(
      `orchestrator release: repository project ${settingsProject} differs from task project ${delegationProjectId}; using ${settingsProject}`,
    );
  }
  if (deps.loadPolicyForProject) {
    const projLoad = await deps.loadPolicyForProject(settingsProject);
    if (!projLoad.policy) {
      throw policyLoadRefusalError(projLoad, t);
    }
  }
  const project = resolveProject(config, settingsProject);
  if (
    isLiveCheckoutMigrating(deps.store, repo)
  ) {
    throw new OrchestratorError(
      "live-checkout-migrating",
      "live-checkout-migrating: идёт миграция служебной копии live-checkout",
    );
  }
  if (project.excluded) {
    throw new OrchestratorError(
      "release-excluded",
      t("rel.excluded", {
        project: settingsProject,
        delegation: delegationProjectId,
      }),
    );
  }
  // §64.7 п.6: the published work and the commit it became.
  for (const ref of new Set([executor.result_sha, executor.merged_sha])) {
    if (!ref) continue;
    await requirePublicAdmission({
      store: deps.store, repoRoot: repo, ref, projectId: delegationProjectId, t,
    });
  }
  if (project.requireNote && !input.kb && !input.noKb) {
    throw new OrchestratorError(
      "release-refused",
      t("rel.requireNote", { taskKey }),
    );
  }
  await assertKbCleanOnRelease(deps, input);

  const targetBranch = project.target.branch;
  const ugit: UpstreamGit = (r, args, opts) =>
    deps.cmd.run("git", ["-C", r, ...args], {
      timeoutMs: opts?.timeoutMs ?? 60_000,
    });

  // Шаг 0 — захват цели: одна выкладка на (repo_root, target_branch).
  const targetLock = await resolveReleaseTargetLock(deps, repo, targetBranch, t);
  const inst = instOf(deps);
  const nowMs = (deps.now ?? Date.now)();
  // §48.3 п.8: вторая точка проверки ворот — одним синхронным шагом с insertRelease.
  if (inst.isReloadGateClosed(nowMs)) {
    throw new OrchestratorError(PLUGIN_RELOADING_CODE, t("rel.pluginReloading"));
  }
  let release: ReleaseRow;
  try {
    release = deps.store.insertRelease(
      {
        taskKey,
        projectId: delegationProjectId,
        coordinatorThreadId: input.caller.threadId,
        repoPath: repo,
        branch: executor.merged_into ?? `origin/${targetBranch}`,
        // Результат уже на origin/<target> — запись ведёт себя как
        // push-выкладка: postCheck проверяет предка на цели, PR нет и
        // не открывается (действие проекта при этом значения не имеет).
        targetAction: "push",
        targetBranch,
        noDocsReason: input.noDocs ?? null,
        noAdrReason: input.noAdr ?? null,
        kbNote: input.kb ?? null,
        noKbReason: input.noKb ?? null,
        settingsProjectId: settingsProject,
        repoRoot: targetLock.repoRoot,
        commonDir: targetLock.commonDir,
        repoRootAliases: targetLock.repoRootAliases,
        enforceLegacyTargetCheck: targetLock.enforceLegacyTargetCheck,
        confirmedForeignLegacyIds: targetLock.confirmedForeignLegacyIds,
        hostId: localHost,
      },
      t,
    );
  } catch (e) {
    if (e instanceof OrchestratorError) throw e;
    if (/UNIQUE constraint/.test(message(e))) {
      throw new OrchestratorError(
        "release-in-progress",
        t("rel.inProgress", { taskKey }),
      );
    }
    throw e;
  }

  const markFailed = (e: unknown): void => {
    try {
      deps.store.updateRelease(release.id, {
        status: "failed",
        error: message(e),
      });
    } catch {
      // отказ ниже — авторитетный исход
    }
  };

  try {
    // Шаг 0.1 — гейт незамерженных UI-фич.
    const unmerged = await unmergedUiFeatures(
      deps,
      repo,
      project,
      taskKey,
    );
    if (unmerged.length) {
      if (input.forceDropUnmerged) {
        deps.store.updateRelease(release.id, {
          droppedUnmergedReason: input.forceDropUnmerged,
        });
        deps.store.metaSet(
          DROP_UNMERGED_META(release.id),
          JSON.stringify(unmerged.map((r) => r.task_key)),
        );
      } else {
        throw new OrchestratorError(
          "release-refused",
          unmerged
            .map((r) =>
              t("rel.unmergedUi", {
                key: r.task_key,
                files: stagedUiFileList(r),
                target: project.target.branch,
              }),
            )
            .join("\n"),
        );
      }
    }

    // Шаг 7 ДО смены статуса (п.0.2): опубликованный sha должен быть на
    // `origin/<target>` — предком (`merge-base --is-ancestor`) или
    // точным деревом пробного merge (`merge-tree --write-tree`, для
    // squash/rebase). Иначе release-refused: upstream-commit-missing —
    // задача не done, ветки и копии не трогаем.
    const mergedSha = executor.merged_sha ?? "";
    const targetRef = `origin/${targetBranch}`;
    const fetch = await fetchTargetBranch(ugit, repo, targetBranch);
    const landed =
      fetch.exitCode === 0 &&
      mergedSha !== "" &&
      ((await upstreamIsAncestor(ugit, repo, mergedSha, targetRef)) ||
        (executor.result_sha != null &&
          (await mergeTreeEqualsRef(
            ugit,
            repo,
            targetRef,
            executor.result_sha,
          ))));
    if (!landed) {
      throw new OrchestratorError(
        "release-refused",
        t("rel.upstreamCommitMissing", {
          taskKey,
          sha7: mergedSha.slice(0, 7) || "—",
          target: targetBranch,
        }),
      );
    }

    // Шаг 6: published_sha = merged_sha; задача done при любом целевом
    // действии (PR не открывается — код уже в цели).
    const parent = await ugit(
      repo,
      ["rev-parse", "--verify", "--quiet", `${mergedSha}^`],
      { timeoutMs: 30_000 },
    );
    // §48.3 п.1а: отметка завершения ставится одним синхронным шагом с записью published.
    let keepFinishMark = false;
    deps.store.updateRelease(release.id, {
      status: "published",
      headSha: executor.result_sha ?? null,
      publishedSha: mergedSha,
      remoteBaseSha:
        parent.exitCode === 0 && parent.stdout.trim()
          ? parent.stdout.trim()
          : mergedSha,
    });
    inst.finishingReleases.set(release.id, { taskKey, working: true });
    try {
      await runChecked(deps.bbCli, [
        "tasks",
        "update",
        taskKey,
        "--status",
        "done",
      ]).catch((e) =>
        deps.log?.warn?.(`release task status: ${message(e)}`),
      );

      const paused = await finishMergedUpstream(
        deps,
        deps.store.getRelease(release.id) ?? release,
        { alreadyEntered: true },
      );
      if (paused === "paused") keepFinishMark = true;
    } finally {
      if (!keepFinishMark) inst.finishingReleases.delete(release.id);
    }

    return {
      ok: true,
      releaseId: release.id,
      taskKey,
      status: "published",
      auditThreadId: null,
      warnings: [],
      settingsProjectId: settingsProject,
      delegationProjectId,
    };
  } catch (e) {
    if (!isPluginDisposedError(e)) markFailed(e);
    throw e;
  }
}

/** §2 п.0.2 (r11.9) + §48.3 п.1а: итог merged-upstream выкладки — та же доставка,
 * что у finishPublished, но ведущая строка «уже в <target>», задача уже
 * done и postPublish идёт принудительно (независимо от `on`). */
async function finishMergedUpstream(
  deps: ReleaseDeps,
  row: ReleaseRow,
  opts?: { alreadyEntered?: boolean },
): Promise<"done" | "paused" | "skipped"> {
  const t = deps.t ?? T_RU;
  const inst = instOf(deps);
  const nowMs = (deps.now ?? Date.now)();
  if (!opts?.alreadyEntered) {
    const entry = inst.finishingReleases.get(row.id);
    if (entry) {
      if (entry.working) return "skipped";
      entry.working = true;
    } else {
      if (inst.isReloadGateClosed(nowMs)) return "skipped";
      inst.finishingReleases.set(row.id, { taskKey: row.task_key, working: true });
    }
  }
  let keepMark = false;
  try {
    const fresh = deps.store.getRelease(row.id) ?? row;
    markPublishedFeatures(deps, fresh);
    const headSha = fresh.published_sha ?? "";
    let selfReload: { rootDir: string; expectedSha: string } | null = null;
    let ppSummary: string | null = null;
    const pp = await runPostPublishGuarded(deps, fresh, "release.published", {
      force: true,
    });
    if (!pp.done) {
      keepMark = true;
      const cur = inst.finishingReleases.get(fresh.id);
      if (cur) cur.working = false;
      return "paused";
    }
    await releasePostPublishLock(inst, fresh.id);
    ppSummary = pp.summary;
    selfReload = pp.selfReload;
    const checks = await postCheck(
      deps,
      fresh,
      headSha,
      fresh.target_branch,
      null,
    ).catch((e) => [t("rel.postCheckFail", { error: message(e) })]);
    const parts: string[] = [
      t("rel.publishedUpstream", {
        taskKey: fresh.task_key,
        sha7: headSha.slice(0, 7),
        branch: fresh.target_branch,
      }),
    ];
    if (fresh.kb_note) parts.push(t("rel.kbNote", { note: fresh.kb_note }));
    if (fresh.no_kb_reason) {
      parts.push(t("rel.kbNone", { reason: fresh.no_kb_reason }));
    }
    for (const m of checks) parts.push(t("rel.postCheck", { msg: m }));
    if (ppSummary) parts.push(ppSummary);
    // r11.39: уборка копий — при любом целевом действии, после итога.
    await deliverReleaseOutcome(deps, fresh, parts.join("\n"), selfReload, true);
    return "done";
  } finally {
    if (!keepMark) inst.finishingReleases.delete(row.id);
  }
}

async function runReleaseSteps(
  ctx: {
    taskKey: string;
    executor: DelegationRow;
    project: ResolvedProject;
    repo: string;
    branch: string;
    /** Already null-checked in `runRelease` — `policy` is present. */
    policyLoad: PolicyLoad & { policy: Policy };
    /** §6 (r7): the resolved settings project — reported in the result. */
    settingsProjectId: string;
    delegationProjectId: string;
    /** The project the graph mode follows; null — the global mode. */
    taskProjectId: string | null;
    copyRestore?: ReleaseCopyRestore;
    lockCtx: { lockPath: string; owner: string; gitDir: string };
  },
  input: ReleaseInput,
  deps: ReleaseDeps,
  releaseRef: { id?: number; reserved?: boolean; abortedBranchSha?: string },
): Promise<ReleaseResult> {
  const t = deps.t ?? T_RU;
  const now = deps.now ?? (() => Date.now());
  const { taskKey, executor, project, repo, branch, policyLoad, taskProjectId } = ctx;

  // Step 1 (продолжение приёмки) — гейт ревью по публикуемым SHA до
  // действий конвейера (§17.3, ревью PLUG-210 Б1/Б4): свежие refs origin
  // нужны для сверки «опубликовано», а отказ обходится секундами, а не
  // полным прогоном sync + проверок.
  await git(deps, repo, ["fetch", "origin"], { timeoutMs: 180_000 });
  // §64.7 п.6 (r34.97): full `refs/heads/<branch>` prevents a same-named tag
  // from shadowing the published branch; admit the coordinator's original HEAD
  // too when the copy will be switched.
  const preSyncSha = await git(deps, repo, ["rev-parse", `refs/heads/${branch}`]);
  const admissionRefs = [
    preSyncSha,
    `refs/remotes/origin/${project.target.branch}`,
    ...(ctx.copyRestore?.head ? [ctx.copyRestore.head] : []),
  ];
  for (const ref of new Set(admissionRefs)) {
    await requirePublicAdmission({
      store: deps.store, repoRoot: repo, ref, projectId: ctx.delegationProjectId, t,
    });
  }

  // §17.3 (ревью PLUG-214): the fast-forward gate against the task's
  // previous published tip belongs to step 1 — refusing here costs
  // seconds, not a full check run and an audit. A published sha absent
  // from this copy gets its own clear refusal, not a bare is-ancestor
  // failure.
  const prevPublished = deps.store.lastPublishedSha(taskKey);
  if (prevPublished && prevPublished !== preSyncSha) {
    if (!(await shaExists(deps, repo, prevPublished))) {
      throw new OrchestratorError(
        "release-refused",
        t("rel.prevPublishedMissing", {
          taskKey,
          sha8: prevPublished.slice(0, 8),
          repo,
        }),
        t("rel.prevPublishedMissingHint"),
      );
    }
    if (!(await isAncestor(deps, repo, prevPublished, preSyncSha))) {
      throw new OrchestratorError(
        "release-refused",
        t("rel.notFastForward", { sha8: prevPublished.slice(0, 8) }),
      );
    }
  }

  await reviewGate(deps, {
    taskKey,
    executor,
    project,
    repo,
    branch,
    tipSha: preSyncSha,
    policy: policyLoad.policy,
    projectId: ctx.delegationProjectId,
  });

  // §2 r10 п.0: target identity = the repo's MAIN worktree dir
  // (realpath of the first `git worktree list` record) + target branch —
  // different tasks share the repo via different executor copies, so
  // `repo_path` cannot be the key. The guarded insert below checks and
  // writes in one transaction. PLUG-457: legacy-ключи `separate-git-dir`
  // и fail-closed для неразрешённых активных legacy-выкладок в ту же ветку.
  const targetLock = await resolveReleaseTargetLock(deps, repo, project.target.branch, t);

  // The release row exists BEFORE the pipeline mutates the branch — its
  // `pipeline_shas` record survives a mid-run refusal, so the next run's
  // gate does not call the pipeline's own commits foreign.
  const hostId = await deps.localHostId?.();
  const worktreePath = await canonicalizeFuturePath(repo);
  const inst = instOf(deps);
  // §48.3 п.8: вторая точка проверки ворот — одним синхронным шагом с insertRelease.
  if (inst.isReloadGateClosed(now())) {
    throw new OrchestratorError(PLUGIN_RELOADING_CODE, t("rel.pluginReloading"));
  }
  let release: ReleaseRow;
  try {
    release = deps.store.insertRelease({
      taskKey,
      projectId: ctx.delegationProjectId,
      coordinatorThreadId: input.caller.threadId,
      repoPath: repo,
      branch,
      targetAction: project.target.action,
      targetBranch: project.target.branch,
      noDocsReason: input.noDocs ?? null,
      noAdrReason: input.noAdr ?? null,
      kbNote: input.kb ?? null,
      noKbReason: input.noKb ?? null,
      settingsProjectId: ctx.settingsProjectId,
      repoRoot: targetLock.repoRoot,
      commonDir: targetLock.commonDir,
      repoRootAliases: targetLock.repoRootAliases,
      enforceLegacyTargetCheck: targetLock.enforceLegacyTargetCheck,
      confirmedForeignLegacyIds: targetLock.confirmedForeignLegacyIds,
      worktreePath,
      copyRestore: ctx.copyRestore,
      now: now(),
      hostId,
    }, t);
    releaseRef.id = release.id;
  } catch (e) {
    if (e instanceof OrchestratorError) throw e;
    if (/UNIQUE constraint/.test(message(e))) {
      throw new OrchestratorError(
        "release-in-progress",
        t("rel.inProgress", { taskKey }),
      );
    }
    throw e;
  }

  try {
    // Резерв цели и копии уже записан атомарно. Только теперь конвейеру
    // разрешено менять HEAD/файлы рабочей копии.
    const restore = ctx.copyRestore;
    if (restore) {
      recordLockState(restore.lockPath, restore.branch, restore.head, {
        owner: restore.owner,
        restoreReserved: true,
      });
      releaseRef.reserved = true;
    }
    const mgit: MergeGit = (args, opts) =>
      deps.cmd.run("git", ["-C", repo, ...args], {
        timeoutMs: opts?.timeoutMs ?? 120_000,
      });
    assertLockOwned(ctx.lockCtx.lockPath, ctx.lockCtx.owner, t);
    const sw = await switchToPinnedBranch(mgit, branch, preSyncSha);
    if (!sw.ok) {
      if (sw.kind === "moved") {
        throw await unreviewedMovedHeadError(
          deps,
          repo,
          branch,
          taskKey,
          preSyncSha,
          sw.actualSha ?? "",
          t,
        );
      }
      throw new OrchestratorError("git-failed", sw.error);
    }

    // §2 шаг 0.1 (r11.4) / orchestrator §24.2 (r33.5): в том же плагине
    // нет незамерженных задач `in_review` с `ui_touched = 1`, чьи
    // коммиты отсутствуют в выкладываемой ветке — иначе публикация
    // производит скрытый откат их интерфейса. `--force-drop-unmerged
    // <причина>` снимает блокировку: причина в запись выкладки, а строки
    // фич — в `dropped` только после успешной публикации
    // (finishPublished): падение выкладки до неё оставляет их
    // `in_review`, и гейт сторожит их дальше.
    const unmerged = await unmergedUiFeatures(deps, repo, project, taskKey);
    if (unmerged.length) {
      if (input.forceDropUnmerged) {
        deps.store.updateRelease(release.id, {
          droppedUnmergedReason: input.forceDropUnmerged,
        });
        deps.store.metaSet(
          DROP_UNMERGED_META(release.id),
          JSON.stringify(unmerged.map((r) => r.task_key)),
        );
      } else {
        throw new OrchestratorError(
          "release-refused",
          unmerged
            .map((r) =>
              t("rel.unmergedUi", {
                key: r.task_key,
                files: stagedUiFileList(r),
                target: project.target.branch,
              }),
            )
            .join("\n"),
        );
      }
    }

    // Step 2 — sync по режиму проекта.
    // §16.6 (PLUG-194): a §14-merged result is synced by MERGE only —
    // `git rebase` flattens merge commits, silently dropping the
    // conflict-resolution edits that exist only in them.
    const syncTrans = deps.store.transitionReleaseStage(
      release.id,
      "sync",
      project.target.branch,
      now(),
    );
    if (!syncTrans.ok) {
      const cur = deps.store.getRelease(release.id);
      throw new OrchestratorError(
        "release-refused",
        stoppedBeforeAuditText(t, cur),
      );
    }
    const { baseSha, remoteBaseSha, postSyncSha, pipelineShas } =
      await syncBranch(
        deps,
        repo,
        branch,
        executor.merge_status === "merged"
          ? { ...project, sync: "merge" }
          : project,
        {
          taskKey,
          expectedSha: preSyncSha,
          projectId: ctx.delegationProjectId,
          lock: ctx.lockCtx,
          onBranchMoved: (sha) => {
            releaseRef.abortedBranchSha = sha;
          },
        },
      );
    deps.store.addReleasePipelineShas(release.id, pipelineShas);
    clearLockSync(ctx.lockCtx.lockPath, ctx.lockCtx.owner);

    // §2 / §31.9: verify accepted spec documents on exact postSyncSha
    const effectiveWorkGraphMode =
      typeof deps.workGraphMode === "function"
        ? (deps.workGraphMode as any)(taskProjectId)
        : deps.workGraphMode ??
          (deps.stepsDeps?.workGraphMode
            ? typeof deps.stepsDeps.workGraphMode === "function"
              ? (deps.stepsDeps.workGraphMode as any)(taskProjectId)
              : deps.stepsDeps.workGraphMode
            : undefined);

    const gateTrans = deps.store.transitionReleaseStage(
      release.id,
      "docs-gate",
      null,
      now(),
    );
    if (!gateTrans.ok) {
      const cur = deps.store.getRelease(release.id);
      throw new OrchestratorError(
        "release-refused",
        stoppedBeforeAuditText(t, cur),
      );
    }

    await verifyReleaseDocumentsGate({
      taskKey,
      store: deps.store,
      cmd: deps.cmd,
      repoRoot: repo,
      publishedSha: postSyncSha,
      remoteBaseSha,
      project,
      policy: ctx.policyLoad.policy,
      workGraphMode: effectiveWorkGraphMode,
      approvalMode: deps.stepsDeps?.approvalMode ?? null,
      projectId: ctx.settingsProjectId,
      log: deps.log,
    });
    // §17.3 (ревью PLUG-214): the tip the gate vetted — the checks
    // window (up to CHECK_TIMEOUT_MS) is long enough for a revived
    // executor to land a commit on the branch; only this sha may stand
    // when the checks finish.

    // Step 3 — проверки проекта (PLUG-485: пул внешних воркеров с очередью 60с и фоллбэком на PLUG-483).
    const checksAbort = new AbortController();
    inst.activeRemoteCheckAborts.set(release.id, checksAbort);
    if (deps.commandRunner?.isStopped?.()) checksAbort.abort();
    try {
      await runReleaseChecksWithPool({
        pool: deps.workerPoolHealth,
        store: deps.store,
        repo,
        repoRoot: targetLock.repoRoot,
        settingsProjectId: ctx.settingsProjectId,
        checks: project.checks,
        checksMinutes: project.timing.checksMinutes,
        releaseId: release.id,
        taskKey: input.taskKey,
        candidateSha: postSyncSha,
        baseSha: remoteBaseSha ?? undefined,
        targetBranch: project.target.branch,
        runLocalChecks: (remaining) =>
          runProjectChecks(
            deps,
            repo,
            remaining,
            project.timing.checksMinutes,
            release.id,
            input.taskKey,
            project.checksNice,
          ),
        formatCheckFailure,
        t,
        now,
        signal: checksAbort.signal,
        isStopped: () => Boolean(deps.commandRunner?.isStopped?.()),
        log: deps.log,
      });
    } finally {
      if (inst.activeRemoteCheckAborts.get(release.id) === checksAbort) {
        inst.activeRemoteCheckAborts.delete(release.id);
      }
    }

    const trailerTrans = deps.store.transitionReleaseStage(
      release.id,
      "docs-trailer",
      null,
      now(),
    );
    if (!trailerTrans.ok) {
      const cur = deps.store.getRelease(release.id);
      throw new OrchestratorError(
        "release-refused",
        stoppedBeforeAuditText(t, cur),
      );
    }

    const afterChecksSha = await git(deps, repo, ["rev-parse", "HEAD"]);
    if (afterChecksSha !== postSyncSha) {
      const extra = (
        await git(deps, repo, [
          "rev-list",
          `${postSyncSha}..${afterChecksSha}`,
        ])
      )
        .split("\n")
        .filter(Boolean);
      throw new OrchestratorError(
        "unreviewed-commits",
        t("rel.checksCommitsDuring", {
          taskKey,
          branch,
          list: extra.map((x) => x.slice(0, 7)).join(", "),
        }),
        t("rel.checksCommitsHint"),
      );
    }

    // §3 --no-docs → Docs-not-needed trailer (before sha capture).
    // §17.3 (ревью PLUG-216 Б1): the window between the checks check
    // and the trailer is guarded the same way — the tip must still be
    // the post-sync one.
    const preTrailerSha = await git(deps, repo, ["rev-parse", "HEAD"]);
    if (preTrailerSha !== postSyncSha) {
      const extra = (
        await git(deps, repo, [
          "rev-list",
          `${postSyncSha}..${preTrailerSha}`,
        ])
      )
        .split("\n")
        .filter(Boolean);
      throw new OrchestratorError(
        "unreviewed-commits",
        t("rel.checksCommitsAfter", {
          taskKey,
          branch,
          list: extra.map((x) => x.slice(0, 7)).join(", "),
        }),
        t("rel.stopHint"),
      );
    }
    // §17.3 (ревью PLUG-217 Б1): the audited/published tip is the last
    // one already verified — each trailer step is checked against it, and
    // no fresh rev-parse may pick up a commit slipped into the gap.
    let verifiedTip = preTrailerSha;
    const applyTrailer = async (
      regex: RegExp,
      trailerPrefix: string,
      reason: string,
      commitSubjectKey: "rel.docsTrailerCommit" | "rel.adrTrailerCommit",
    ) => {
      const beforeSha = verifiedTip;
      await applyReleaseTrailer(
        deps,
        repo,
        regex,
        trailerPrefix,
        reason,
        commitSubjectKey,
        { ...ctx.lockCtx, branch, beforeSha },
      );
      const afterSha = await git(deps, repo, ["rev-parse", "HEAD"]);
      if (afterSha !== beforeSha) {
        const sameTree =
          (await git(deps, repo, ["diff", ...RELEASE_DIFF_FLAGS, beforeSha, afterSha])) === "";
        const count = Number(
          await git(deps, repo, [
            "rev-list",
            "--count",
            `${beforeSha}..${afterSha}`,
          ]),
        );
        if (!sameTree || count !== 1) {
          throw new OrchestratorError(
            "unreviewed-commits",
            t("rel.trailerForeign", {
              taskKey,
              branch,
              head: afterSha.slice(0, 7),
            }),
            t("rel.stopHint"),
          );
        }
        deps.store.addReleasePipelineShas(release.id, [afterSha]);
        clearLockSync(ctx.lockCtx.lockPath, ctx.lockCtx.owner);
        verifiedTip = afterSha;
      } else {
        clearLockSync(ctx.lockCtx.lockPath, ctx.lockCtx.owner);
      }
    };

    if (input.noDocs) {
      await applyTrailer(
        DOCS_TRAILER_RE,
        "Docs-not-needed:",
        input.noDocs,
        "rel.docsTrailerCommit",
      );
    }
    if (input.noAdr) {
      await applyTrailer(
        ADR_TRAILER_RE,
        "Adr-not-needed:",
        input.noAdr,
        "rel.adrTrailerCommit",
      );
    }
    const headSha = verifiedTip;
    deps.store.updateRelease(release.id, { headSha, remoteBaseSha });

    // Step 4 — машинный скан категорий 1–4.
    const scanTrans = deps.store.transitionReleaseStage(
      release.id,
      "scan",
      null,
      now(),
    );
    if (!scanTrans.ok) {
      const cur = deps.store.getRelease(release.id);
      throw new OrchestratorError(
        "release-refused",
        stoppedBeforeAuditText(t, cur),
      );
    }
    // release §6 r11.21 (PLUG-466): confirmed repository visibility —
    // resolved ONCE per release before step 4 (fail-closed public) and
    // reused by step 4, the step 5 packet and step 7.
    const visibility = await resolveEffectiveReleasePublic({
      project,
      cmd: deps.cmd,
      repoRoot: repo,
    });
    releaseVisibilityCache.set(
      visibilityKey(release.id, repo, headSha),
      visibility,
    );
    // A refused/failed release never reaches step 7 — keep the cache
    // bounded (oldest first).
    while (releaseVisibilityCache.size > 256) {
      const oldest = releaseVisibilityCache.keys().next().value;
      if (oldest === undefined) break;
      releaseVisibilityCache.delete(oldest);
    }
    const effProject = applyEffectiveReleasePublic(project, visibility);
    // Scan the same Git patch the audit packet receives (§33.0, §37.11, §37.12).
    const commits = await commitRange(deps, repo, baseSha, headSha);
    const identity = await resolveCommitIdentity(
      deps,
      repo,
      project.commitIdentity,
    );
    const rangeScan = await scanReleaseRange(deps.cmd, {
      repoPath: repo,
      baseSha,
      headSha,
      commits,
      leaks: effProject.leaks,
      identity,
      hostname: deps.hostname ?? osHostname(),
      threadIds: project.threadIds,
      allowedTrailers: project.allowedTrailers,
      allowedEmails: project.allowedEmails,
      t,
    });
    const diff = rangeScan.diff;
    const findings = rangeScan.findings;
    const blockers = findings.filter((f) => f.severity === "block");
    const warnings = findings.filter((f) => f.severity === "warn");
    if (blockers.length) {
      // release §4 r11.29 (PLUG-548): a commit-identity blocker under a
      // resolved identity gets a repackaging hint naming the allowed
      // identity — checked on the full list, not the 20 printed lines.
      const commitIdentityHint =
        identity.state === "resolved" &&
        blockers.some((f) => f.rule === "commit-identity")
          ? t("rel.commitIdentityHint", {
              taskKey,
              expected: `${identity.name} <${identity.email}>`,
            })
          : undefined;
      throw new OrchestratorError(
        "release-refused",
        t("rel.scanBlockers", {
          taskKey,
          n: blockers.length,
          list: blockers
            .slice(0, 20)
            .map((f) => `- ${formatFinding(f, t)}`)
            .join("\n"),
        }),
        commitIdentityHint,
      );
    }

    const changedFiles = (
      await git(deps, repo, [
        ...scanGitConfigArgs(),
        "diff",
        ...SCAN_DIFF_FLAGS,
        "--name-only",
        baseSha,
        headSha,
      ])
    )
      .split("\n")
      .filter(Boolean);
    const hasAdrDir = await gitTreePathExists(deps, repo, headSha, "docs/adr");
    const existingAdrIndexes = [];
    for (const p of ["docs/adr/README.md", "docs/adr/decision-tree.md"]) {
      if (await gitTreePathExists(deps, repo, headSha, p)) {
        existingAdrIndexes.push(p);
      }
    }
    const mappedDocs = docsForChanges(changedFiles, project.docsMap, { hasAdrDir });
    const verifiedDocs = [];
    let hasUnconfirmedDocsMap = false;
    for (const path of mappedDocs ?? []) {
      const treePath = path.replace(/\/+$/, "");
      const safe = treePath && !isAbsolute(treePath) &&
        !/^[a-z]:|[\\\x00-\x1f\x7f]/i.test(treePath) &&
        !treePath.split("/").includes("..");
      if (safe && await gitTreePathExists(deps, repo, headSha, treePath)) {
        verifiedDocs.push(path);
      } else {
        hasUnconfirmedDocsMap = true;
      }
    }
    const auditPacket = await writeAuditPacket(deps, {
      release,
      commits,
      changed: changedFiles,
      diff,
      docs: mappedDocs === null ? null : verifiedDocs,
      findings,
      noDocs: input.noDocs,
      noAdr: input.noAdr,
      adrNote: buildAdrAuditNote({
        changed: changedFiles,
        hasAdrDir,
        noDocs: input.noDocs,
        noAdr: input.noAdr,
        commits,
        existingAdrIndexes,
        t: deps.t ?? T_RU,
      }),
      kb: input.kb,
      noKb: input.noKb,
      // §2 шаг 0.1 (r11.4): `--force-drop-unmerged` — обход гейта
      // виден аудитору: причина и сброшенные задачи — в пакете.
      forceDropUnmerged: input.forceDropUnmerged,
      droppedFeatures: input.forceDropUnmerged ? unmerged : [],
      baseSha,
      headSha,
      effectivePublic: visibility.effectivePublic,
      visibilitySource: visibility.source,
      leaks: {
        machine: effProject.leaks.machine,
        bbIds: effProject.leaks.bbIds,
      },
    });
    const packetPath = auditPacket.path;

    const dispatchTrans = deps.store.transitionReleaseStage(
      release.id,
      "audit-dispatch",
      null,
      now(),
    );
    if (!dispatchTrans.ok) {
      const cur = deps.store.getRelease(release.id);
      throw new OrchestratorError(
        "release-refused",
        stoppedBeforeAuditText(t, cur),
      );
    }

    // §33.0 r11.20: operator bypasses are untrusted metadata — both the
    // current invocation flags and trailers already present in the range
    // (a repeat release without the flag inherits the fact).
    const hasUntrustedOperatorMetadata =
      Boolean(input.forceDropUnmerged || input.noDocs || input.noAdr || input.kb || input.noKb) ||
      commits.some((c) => DOCS_TRAILER_RE.test(c.body) || ADR_TRAILER_RE.test(c.body));
    const auditProjectId = ctx.settingsProjectId ?? ctx.delegationProjectId;
    const releaseOrigin = normalizeGitOrigin(
      await git(deps, repo, ["remote", "get-url", "origin"]).catch(() => ""),
    );
    // Zero-Leak §3.2 п.1: a live preflight for this decision in
    // snapshot-sandbox mode (no cache); otherwise only quota holds count.
    const sandbox = await sandboxAdmission(deps.store, policyLoad.policy, { now: deps.now });
    const route = await pickVerifiedRoute(policyLoad.policy, AUDIT_LEVEL, {
      unavailableRoutes: new Set(policyLoad.unavailableRoutes),
      heldGroups: deps.store.heldGroups(deps.now?.() ?? Date.now(), sandbox.holdScope),
      zeroLeak: {
        projectId: auditProjectId,
        hasUntrustedOperatorMetadata,
        unconfirmedRepository: hasUnconfirmedDocsMap || !releaseOrigin,
        // Zero-Leak §3.2 п.3: the audited range `<base> <head>` is the
        // auditor's material — its changed files join the touch.
        touchesConfidentialPaths: matchesConfidentialPaths(
          changedFiles, policyLoad.policy.confidentialPaths,
        ),
        // §33.0 п.3: the live preflight + the route's sandbox hold; an
        // admitted public auditor runs only in `snapshot-sandbox`.
        sandboxAvailable: sandbox.available,
      },
    }, (name) => readPresetSnapshotForAdmission(deps.stepsDeps.bbCli, name, t).catch(() => null));
    if (route.warning) deps.log?.warn?.(`orchestrator: ${route.warning}`);
    if (!releaseOrigin) {
      throw new OrchestratorError(
        "release-repository-unconfirmed",
        "release repository origin cannot be verified",
      );
    }
    const rawCommonDir = await git(deps, repo, ["rev-parse", "--git-common-dir"]);
    const releaseCommonDir = await realpath(
      isAbsolute(rawCommonDir) ? rawCommonDir : resolve(repo, rawCommonDir),
    );
    const releaseRepoBinding = {
      project_id: auditProjectId,
      origin: releaseOrigin,
      git_common_dir: releaseCommonDir,
      has_untrusted_operator_metadata: hasUntrustedOperatorMetadata,
      has_unconfirmed_docs_map: hasUnconfirmedDocsMap,
      release_id: release.id,
      audit_base_sha: baseSha,
      audit_packet_sha256: auditPacket.sha256,
    };
    const auditAttach = withReleaseRepoBinding(
      withPresetSnapshot(null, route.snapshot),
      releaseRepoBinding,
    );
    // §17.3 (С1): only the audit dispatch is serialized on the delegate
    // queue — release itself runs outside it (the `bb orchestrator
    // release` CLI does not enqueue), so a release invoked while a
    // dispatch is in flight never deadlocks on its own queue. The audit
    // row INSERT rides inside too (ревью PLUG-210 мелко 9): else a long
    // queue leaves a `dispatching` row the watchdog's 5-minute sweep
    // could claim before it was ever dispatched.
    const { auditRow, res } = await deps.enqueue(async () => {
      // §43.3 п.4 (PLUG-553, вариант А): re-read coordinator_thread_id from
      // releases right before insertReleaseAuditBinding. If rebound while
      // steps 2–4 ran, audit runs under the live coordinator; if still
      // detached, close the release cleanly without spawning a review thread
      // or sending any notice to the detached thread.
      const latestRelease = deps.store.getRelease(release.id) ?? release;
      const auditCoordinatorId = latestRelease.coordinator_thread_id;
      if (deps.store.isRoleDetached(auditCoordinatorId)) {
        deps.store.failReleaseIfAuditing(release.id, "coordinator-detached");
        throw new OrchestratorError(
          "coordinator-detached",
          `coordinator thread ${auditCoordinatorId} role was removed before release-audit dispatch`,
        );
      }
      // ADR-0049 п.2/п.3: the first audit row, current/root ids and the
      // durable packet input are one SQLite transaction — no crash window
      // can expose an audit row without its release binding.
      const auditRow = deps.store.insertReleaseAuditBinding(
        release.id,
        {
          taskKey,
          projectId: auditProjectId,
          coordinatorThreadId: auditCoordinatorId,
          level: AUDIT_LEVEL,
          route: route.name,
          preset: route.route.preset,
          provider: route.route.provider,
          attach: auditAttach,
        },
        { auditPacketPath: packetPath, auditHeadSha: headSha },
      );
      const res = await dispatchToRoute(
        auditRow,
        {
          // §17.2 (PLUG-211 С4): a caller-initiated dispatch owns the
          // refusal comment.
          commentOnRefusal: true,
          // ADR-0049 п.4: a failed audit dispatch must not silently
          // remove the delegation row — the pump reads the terminal
          // failure and ends the release with a diagnostic notice.
          onDispatchFailure: "fail",
          auditRootDelegationId: auditRow.id,
        },
        {
          ...deps.stepsDeps,
          policy: deps.loadPolicyForProject
            ? () => policyLoad.policy
            : deps.stepsDeps.policy,
          loadPolicyForProject:
            deps.loadPolicyForProject ?? deps.stepsDeps.loadPolicyForProject,
        },
      );
      return { auditRow, res };
    });
    release = deps.store.getRelease(release.id) ?? release;
    return {
      ok: true,
      releaseId: release.id,
      taskKey,
      status: "auditing",
      auditThreadId: res.threadId,
      warnings,
      settingsProjectId: ctx.settingsProjectId,
      delegationProjectId: ctx.delegationProjectId,
    };
  } catch (e) {
    // §48.4 п.2: получив plugin-disposed, catch к базе не идёт; остальные
    // ошибки на закрытой базе превращаются в plugin-disposed на первом обращении.
    if (isPluginDisposedError(e)) throw e;
    // ADR-0049 п.0.3 вторая линия: a concurrent first dispatch won the
    // partial unique index at the step-5 audit insert — map the raw
    // sqlite error to the step-1 refusal instead of leaking it.
    const curRel = deps.store.getRelease(release.id) ?? release;
    if (curRel.stage !== "checks" && /UNIQUE constraint/.test(message(e))) {
      const winner = deps.store.activeByTaskKey(taskKey);
      deps.store.failReleaseIfAuditing(release.id, "task-already-delegated");
      throw new OrchestratorError(
        "task-already-delegated",
        winner
          ? t("rel.taskDelegated", {
              id: winner.id,
              level: winner.level,
              status: winner.status,
            })
          : t("rel.inProgress", { taskKey }),
        winner ? t("rel.taskDelegatedHint", { id: winner.id }) : undefined,
      );
    }
    // Any post-insert failure — sync conflict, a check, the scan, a
    // dispatch refusal — ends the release; the row still carries the
    // recorded `pipeline_shas` for the next run's gate. A transport/server
    // `dispatch-unknown` is the exception: the audit thread may exist on
    // the server, so the release stays `auditing` and the §7 exact
    // metadata reconcile owns the terminal decision.
    const dispatchCode = (e as { code?: string }).code;
    if (dispatchCode === "dispatch-unknown" || dispatchCode === "spawn-schema-rejected") {
      throw e;
    }
    const auditDelId = curRel.audit_delegation_id ?? release.audit_delegation_id;
    const isAuditDispatchFail =
      auditDelId != null &&
      (deps.store.get(auditDelId)?.status === "failed" ||
        (e as { code?: string }).code === "spawn_target_invalid" ||
        (e as { code?: string }).code === "spawn-schema-rejected" ||
        (e as { code?: string }).code === "dispatch-failed");
    const failure = isZeroLeakRefusal(e)
      ? `${dispatchCode}: ${message(e)}`
      : isAuditDispatchFail
        ? t("rel.auditDispatchFailed")
        : message(e).slice(0, 400);
    const transitioned = deps.store.failReleaseIfAuditing(
      release.id,
      failure,
      curRel.stage === "checks" ? checksFailedNotice(t, taskKey, failure) : undefined,
    );
    if (
      executor.merge_status !== "merged" &&
      !deps.store.releaseHasRunningChecks(release.id)
    ) {
      deps.store.clearReleaseWorktreePath(release.id);
    }
    const failed = deps.store.getRelease(release.id);
    if (failed?.status === "failed" && failed.notice_kind === "checks-failed" && failed.notice_text) {
      if (input.signal && !input.signal.aborted) {
        await commentOnTask(deps, taskKey, failed.notice_text);
        deps.store.confirmReleaseNotify(failed.id, failed.notice_text);
      } else {
        deps.store.releaseReleaseNotify(failed.id);
        await deliverReleaseNotice(deps, failed);
      }
    }
    // Если отказ уже записан (сторож/рестарт либо условный отказ самого
    // шага проверки), вызывающий получает именно сохранённую причину.
    // Если же этот catch только что записал первичный сбой, сохраняем
    // прежний контракт ошибки запуска/конвейера — в частности код и
    // машинную причину pre-spawn отказа раздачи аудита (PLUG-448).
    if (!transitioned) {
      const cur = deps.store.getRelease(release.id);
      const finalErr = cur?.error ?? failure;
      if (e instanceof OrchestratorError) {
        throw new OrchestratorError(e.code, finalErr, e.hint, e.details);
      }
      throw new OrchestratorError("release-refused", finalErr);
    }
    throw e;
  }
}

// ── Repository visibility (release §6 r11.21, PLUG-466) ────────────────

export type ReleaseVisibilitySource = "config" | "github" | "fail-closed";

export interface ReleaseVisibilityResult {
  effectivePublic: boolean;
  source: ReleaseVisibilitySource;
  detail:
    | "explicit-public"
    | "explicit-private"
    | "github-private"
    | "github-public"
    | "unconfirmed-default-public";
}

const UNCONFIRMED_PUBLIC: ReleaseVisibilityResult = {
  effectivePublic: true,
  source: "fail-closed",
  detail: "unconfirmed-default-public",
};

/** `owner/repo` of a `github.com` origin (HTTPS, scp-like SSH or
 * `ssh://`), else null. */
export function parseGithubOrigin(
  url: string | null | undefined,
): { owner: string; repo: string } | null {
  const u = (url ?? "").trim();
  if (!u) return null;
  const m =
    /^https?:\/\/(?:[^@/]+@)?github\.com(?::\d+)?\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(u) ??
    /^(?:[^@/]+@)?github\.com:([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(u) ??
    /^ssh:\/\/(?:[^@/]+@)?github\.com(?::\d+)?\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(u);
  if (!m) return null;
  const owner = m[1]!;
  const repo = m[2]!;
  const safe = /^[A-Za-z0-9_.-]+$/;
  if (!safe.test(owner) || !safe.test(repo)) return null;
  return { owner, repo };
}

/**
 * release §6 r11.21 (PLUG-466): the repository's confirmed visibility,
 * fail-closed. The project's OWN `public` (never `defaults.public`)
 * wins; otherwise only a confirmed `gh repo view --json isPrivate` →
 * `true` makes it private. A public answer, a non-GitHub or missing
 * origin, a `gh` error, a timeout or unreadable JSON all resolve to
 * public. Async only (§24.1).
 */
export async function resolveEffectiveReleasePublic(opts: {
  project: Pick<ResolvedProject, "ownPublic">;
  cmd: CmdRunner;
  repoRoot: string;
  originUrl?: string | null;
  timeoutMs?: number;
}): Promise<ReleaseVisibilityResult> {
  if (opts.project.ownPublic === true) {
    return { effectivePublic: true, source: "config", detail: "explicit-public" };
  }
  if (opts.project.ownPublic === false) {
    return { effectivePublic: false, source: "config", detail: "explicit-private" };
  }
  try {
    let origin = opts.originUrl;
    if (origin === undefined) {
      const r = await opts.cmd.run(
        "git",
        ["-C", opts.repoRoot, "remote", "get-url", "origin"],
        { timeoutMs: 15_000 },
      );
      origin = r.exitCode === 0 ? r.stdout.trim() : null;
    }
    const gh = parseGithubOrigin(origin);
    if (!gh) return UNCONFIRMED_PUBLIC;
    const r = await opts.cmd.run(
      "gh",
      ["repo", "view", `${gh.owner}/${gh.repo}`, "--json", "isPrivate"],
      { cwd: opts.repoRoot, timeoutMs: opts.timeoutMs ?? 10_000 },
    );
    if (r.exitCode !== 0 || r.timedOut) return UNCONFIRMED_PUBLIC;
    const parsed: unknown = JSON.parse(r.stdout);
    if (typeof parsed === "object" && parsed !== null) {
      const v = (parsed as { isPrivate?: unknown }).isPrivate;
      if (v === true) {
        return { effectivePublic: false, source: "github", detail: "github-private" };
      }
      if (v === false) {
        return { effectivePublic: true, source: "github", detail: "github-public" };
      }
    }
    return UNCONFIRMED_PUBLIC;
  } catch {
    return UNCONFIRMED_PUBLIC;
  }
}

/** Step 4's visibility, reused by step 7 of the same process (a
 * restarted pump without an entry resolves it anew — same rules). */
const releaseVisibilityCache = new Map<string, ReleaseVisibilityResult>();
/** Cache key: the release id alone is not unique across store instances
 * (tests, a recreated DB) — the copy and the scanned head pin it. */
const visibilityKey = (id: number, repo: string, headSha: string | null) =>
  `${id}\0${repo}\0${headSha ?? ""}`;

// ── Audit packet (§3 input) ────────────────────────────────────────────

export async function writeAuditPacket(
  deps: ReleaseDeps,
  input: {
    release: ReleaseRow;
    commits: CommitMeta[];
    changed: string[];
    diff: string;
    docs: string[] | null;
    findings: ScanFinding[];
    noDocs?: string;
    noAdr?: string;
    adrNote?: string | null;
    kb?: string;
    noKb?: string;
    forceDropUnmerged?: string;
    droppedFeatures?: StagedFeatureRow[];
    baseSha: string;
    headSha: string;
    /** release §3/§6 r11.21 (PLUG-466): confirmed visibility and the
     * effective leak policy — the auditor calibrates `machine`,
     * infrastructure `semantic` and `bbIds` by this header line. */
    effectivePublic: boolean;
    visibilitySource: ReleaseVisibilitySource;
    leaks: { machine: LeakStrictness; bbIds: LeakStrictness };
  },
): Promise<{ path: string; sha256: string }> {
  const t = deps.t ?? T_RU;
  const dir = deps.packetDir();
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `release-${input.release.id}-audit.md`);
  const truncated =
    input.diff.length > PACKET_DIFF_CAP
      ? input.diff.slice(0, PACKET_DIFF_CAP) +
        `\n\n[… diff truncated at ${PACKET_DIFF_CAP} chars …]`
      : input.diff;
  const body = [
    t("packet.title"),
    "",
    t("packet.range", { base: input.baseSha, head: input.headSha }),
    t("packet.visibility", {
      status: input.effectivePublic
        ? t("packet.visibilityPublic")
        : t("packet.visibilityPrivate"),
      source: input.visibilitySource,
      machine: input.leaks.machine,
      bbIds: input.leaks.bbIds,
    }),
    input.noDocs ? t("packet.noDocs", { text: input.noDocs }) : null,
    input.adrNote ? `- ${input.adrNote}` : null,
    input.kb ? t("packet.kb", { text: input.kb }) : null,
    input.noKb ? t("packet.noKb", { text: input.noKb }) : null,
    input.forceDropUnmerged
      ? t("packet.forceDropUnmerged", {
          reason: input.forceDropUnmerged,
          tasks: (input.droppedFeatures ?? [])
            .map((d) => `${d.task_key} (${stagedUiFileList(d) || "—"})`)
            .join("; "),
        })
      : null,
    "",
    t("packet.commits"),
    "",
    ...input.commits.map((c) => {
      const header =
        `- ${c.sha} author=${c.authorName} <${c.authorEmail}> ` +
        `committer=${c.committerName} <${c.committerEmail}>`;
      const decodedLines = c.body
        .split("\n")
        .map((l) => `    ${l}`)
        .join("\n");
      if (c.rawBody !== undefined && c.rawBody !== c.body) {
        const rawLines = c.rawBody
          .split("\n")
          .map((l) => `    ${l}`)
          .join("\n");
        return `${header}\n${decodedLines}\n    [raw-utf8]\n${rawLines}`;
      }
      return `${header}\n${decodedLines}`;
    }),
    "",
    t("packet.docs"),
    "",
    input.docs === null
      ? t("packet.noMap")
      : input.docs.length
        ? input.docs.map((d) => `- ${d}`).join("\n")
        : t("packet.noDocsTouched"),
    "",
    t("packet.findings"),
    "",
    input.findings.length
      ? input.findings.map((f) => `- ${formatFinding(f, t)}`).join("\n")
      : t("packet.none"),
    "",
    t("packet.diff"),
    "",
    "```diff",
    truncated,
    "```",
    "",
  ]
    .filter((l) => l !== null)
    .join("\n");
  // ADR-0049 п.3: the packet is the audit chain's ONLY input — write it
  // atomically (tmp + rename) so a redispatch never reads half a file or
  // duplicated content from a retried run appending again.
  const tmp = `${path}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, body, { encoding: "utf8", mode: 0o600 });
  renameSync(tmp, path);
  return { path, sha256: createHash("sha256").update(body, "utf8").digest("hex") };
}

// ── pump: verdict → publish → post-check (steps 5–7, фон) ─────────────

export interface PumpSummary {
  scanning: number;
  published: number;
  rejected: number;
  failed: number;
}

/** §2 r10 п.4: the audit gets 30 minutes from the FIRST audit dispatch
 * of this release — reissues are inside the budget, not an extension. */

/** §2 r10 п.3: how often a tracked PR is polled (`gh pr view`). */
/** §2 r10 п.3: 72 h — closed-wait window and the stale mark. */

/** The deps subset a release-notice delivery needs — pumpReleases and
 * the r31 watchdog share it. */
export interface ReleaseNoticeDeps {
  store: DelegationStore;
  threads: {
    send(args: {
      threadId: string;
      mode: "queue-if-active";
      input: unknown[];
    }): Promise<unknown>;
  };
  bbCli: BbCli;
  log?: { warn?(m: string): void };
  /** §36.4а HANDOFF п.3 (PLUG-564): HANDOFF reminder line for the release line. */
  handoffReminder?(threadId: string, text: string): { text: string; accepted: (at?: number) => void };
  /** orchestrator §47.7 п.1 (PLUG-558): a confirmed-gone coordinator thread
   * is detached by the rebinder (`markCoordinatorGone`). */
  markCoordinatorGone?(threadId: string): boolean | void;
  /** orchestrator §60.9 п.2 (PLUG-565): the thread is being taken over. */
  deliveriesHeld?(threadId: string): boolean;
}

/** orchestrator §47.7 п.2 (r11.33, PLUG-558): the notice text as a task
 * comment once per text — `release_notice_commented:<releaseId>` keeps the
 * hash of the commented text ("PR открыт" and then "PR влит" — two
 * comments; the same text again — none). The mark is written only after a
 * successful comment, so a failed comment retries on the next tick. */
async function commentReleaseNoticeOnce(
  deps: ReleaseNoticeDeps,
  row: Pick<ReleaseRow, "id" | "task_key">,
  text: string,
): Promise<void> {
  const key = `release_notice_commented:${row.id}`;
  const hash = createHash("sha256").update(text, "utf8").digest("hex").slice(0, 32);
  if (deps.store.metaGet(key) === hash) return;
  try {
    await runChecked(deps.bbCli, ["tasks", "comment", row.task_key, "--body", text]);
    deps.store.metaSet(key, hash);
  } catch (e) {
    deps.log?.warn?.(`orchestrator: release comment: ${message(e)}`);
  }
}

/** §2 п.5 / orchestrator §47.7 п.2: a withdrawn coordinator — comment once
 * unless the self-reload line is not ready yet (§45.6). */
async function commentForWithdrawnCoordinator(
  deps: ReleaseNoticeDeps,
  row: ReleaseRow,
): Promise<void> {
  if (row.notice_text == null || row.notice_kind === "self-reload-pending") return;
  if (row.notified_at != null && row.notified_at > 0) return;
  await commentReleaseNoticeOnce(deps, row, row.notice_text);
}

/** §2 r10 п.5: the outcome line is SAVED first (`notice_text`) and only
 * then sent — a tick retry resends the stored text, never reruns the
 * work that produced it. The send itself runs under a claim captured
 * before `threads.send` and confirmed after — a stale claim (2 min,
 * the claimResultDelivery protocol) is retaken by the next tick. A
 * gone coordinator thread is not an eternal retry: the text lands as
 * a task comment and the notice is confirmed (spec п.5). */
/** §2 п.5 (см. §61.1 / release r11.43): для снятия роли и закрытия доставки
 * нужно подтверждённое удаление треда (`isThreadDeletedError`), не общий
 * `not_found`: прочие ошибки — временный сбой с обычным повтором, а не
 * комментарий в задачу. */
export async function deliverReleaseNotice(
  deps: ReleaseNoticeDeps,
  row: ReleaseRow,
): Promise<boolean> {
  // §43.3 п.3 (PLUG-553): return false before claimReleaseNotify when the
  // coordinator is detached; notice_text and notified_at stay untouched.
  const current = deps.store.getRelease(row.id) ?? row;
  if (deps.store.isRoleDetached(current.coordinator_thread_id)) {
    // orchestrator §47.7 п.4: the comment once, before returning false;
    // notice_text and notified_at stay as they are.
    await commentForWithdrawnCoordinator(deps, current);
    return false;
  }
  // §59.3 п.3: mid-failover the notice waits, unclaimed, for whoever keeps the work.
  if (deps.store.isFailoverHandingOff(current.coordinator_thread_id)) return false;
  // §60.9 п.2: held by a takeover — nor a comment, the old one is not withdrawn yet.
  if (deps.deliveriesHeld?.(current.coordinator_thread_id)) return false;
  if (!deps.store.claimReleaseNotify(row.id)) return false;
  const fresh = deps.store.getRelease(row.id);
  const text = fresh?.notice_text;
  if (text == null || !fresh || deps.store.isRoleDetached(fresh.coordinator_thread_id) ||
      deps.store.isFailoverHandingOff(fresh.coordinator_thread_id)) {
    deps.store.releaseReleaseNotify(row.id);
    return false;
  }
  const decorated = deps.handoffReminder
    ? deps.handoffReminder(fresh.coordinator_thread_id, `[orchestrator] ${text}`)
    : { text: `[orchestrator] ${text}`, accepted: () => {} };
  const commentKey = `release_notice_commented:${row.id}`;
  try {
    await deps.threads.send({
      threadId: fresh.coordinator_thread_id,
      mode: "queue-if-active",
      input: [
        { type: "text", text: decorated.text, mentions: [] },
      ],
    });
    decorated.accepted();
  } catch (e) {
    if (isThreadDeletedError(e)) {
      // orchestrator §61.1 п.3 (release r11.43): only confirmed deletion
      // detaches the coordinator and falls back to a task comment.
      // detach it, comment once and release the claim at once: only the
      // line to the successor after the transfer is the delivery.
      deps.markCoordinatorGone?.(fresh.coordinator_thread_id);
      if (deps.store.isRoleDetached(fresh.coordinator_thread_id)) {
        deps.store.releaseReleaseNotify(row.id);
        await commentForWithdrawnCoordinator(deps, fresh);
        return false;
      }
      await commentOnTask(deps, row.task_key, text);
      deps.store.confirmReleaseNotify(row.id, text);
      deps.store.metaDelete(commentKey);
      return true;
    }
    deps.store.releaseReleaseNotify(row.id);
    deps.log?.warn?.(`orchestrator: release notify: ${message(e)}`);
    return false;
  }
  // The comment was already written while the coordinator was withdrawn —
  // the successor's delivery does not repeat it.
  const hash = createHash("sha256").update(text, "utf8").digest("hex").slice(0, 32);
  if (deps.store.metaGet(commentKey) !== hash) {
    await commentOnTask(deps, row.task_key, text);
  }
  deps.store.confirmReleaseNotify(row.id, text);
  deps.store.metaDelete(commentKey);
  return true;
}

/** ADR-0049 п.6/§16.1: drain a thread's BB provider-retry queue for the
 * orphan-cancellation pass. Returns true only after a post-cancel re-read
 * proves the queue empty; `no_pending_retry` means the row already fired
 * and is therefore drained, not a failure. */
async function drainAuditProviderRetries(
  deps: ReleaseDeps,
  threadId: string,
): Promise<true | string> {
  for (let attempt = 0; attempt < 3; attempt++) {
    let pending: unknown[];
    try {
      const status = await runJson<{ retries?: unknown[] }>(deps.bbCli, [
        "provider-retry",
        "status",
        threadId,
        "--json",
      ]);
      pending = status.retries ?? [];
    } catch (e) {
      return `provider-retry status: ${message(e)}`;
    }
    if (pending.length === 0) return true;
    let res;
    try {
      res = await deps.bbCli.run([
        "provider-retry",
        "cancel",
        threadId,
        "--json",
      ]);
    } catch (e) {
      return `provider-retry cancel: ${message(e)}`;
    }
    if (
      res.exitCode !== 0 &&
      !/no_pending_retry/i.test(`${res.stdout}
${res.stderr}`)
    ) {
      return `provider-retry cancel: ${res.stderr.trim() || res.stdout.trim() || `exit ${res.exitCode}`}`;
    }
  }
  return "provider-retry: queue still non-empty after cancels";
}

/** §16.1: BB exposes no bulk queue delete — list the rows, delete each
 * by exact `{threadId, queuedMessageId}`, then re-read. Any failure means
 * unconfirmed, never “probably empty”. */
async function drainAuditQueuedMessages(
  deps: ReleaseDeps,
  threadId: string,
  missingMeansEmpty = false,
): Promise<true | string> {
  const queue = deps.stepsDeps.threads.queuedMessages;
  const isMissing = (e: unknown) =>
    /not.?found|does not exist|deleted|archiv/i.test(message(e));
  let rows: unknown[];
  try {
    rows = (await queue?.list({ threadId })) ?? [];
  } catch (e) {
    if (missingMeansEmpty && isMissing(e)) return true;
    return `queuedMessages.list: ${message(e)}`;
  }
  if (rows.length > 0 && !queue?.delete) {
    return "queuedMessages.delete unavailable";
  }
  for (const entry of rows) {
    const id = (entry as { id?: unknown })?.id;
    if (typeof id !== "string" || !id) {
      return "queuedMessages.list: row without id";
    }
    try {
      await queue!.delete!({ threadId, queuedMessageId: id });
    } catch (e) {
      if (!(missingMeansEmpty && isMissing(e))) {
        return `queuedMessages.delete ${id}: ${message(e)}`;
      }
    }
  }
  try {
    rows = (await queue?.list({ threadId })) ?? [];
  } catch (e) {
    if (missingMeansEmpty && isMissing(e)) return true;
    return `queuedMessages re-read: ${message(e)}`;
  }
  return rows.length === 0
    ? true
    : `queuedMessages: queue still non-empty (${rows.length})`;
}

/** ADR-0049 п.6: a terminal release must not leave its audit chain
 * running — walk the `reissue_of` chain from the stored root and stop
 * every still-active member's thread. Cancellation completes only when
 * three facts are confirmed together after the stop: the thread is
 * inactive/gone, the provider-retry queue is empty, and the message
 * queue is empty. Any failure leaves `coordinator-cancel-pending` in
 * place, so the next terminal-release sweep repeats the reconcile. */
export async function cancelOrphanAuditChain(
  deps: ReleaseDeps,
  row: ReleaseRow,
): Promise<void> {
  const rootId = row.audit_root_delegation_id ?? row.audit_delegation_id;
  if (rootId == null) return;
  const root = deps.store.get(rootId);
  if (!root) return;
  const members = deps.store
    .delegationsByTask(row.task_key)
    .filter((d) => d.level === AUDIT_LEVEL)
    .filter((d) => {
      // chain membership: the root itself or a descendant of it
      let cur: typeof d | undefined = d;
      const seen = new Set<number>();
      while (cur) {
        if (cur.id === root.id) return true;
        if (cur.reissue_of == null || seen.has(cur.id)) return false;
        seen.add(cur.id);
        cur = deps.store.get(cur.reissue_of);
      }
      return false;
    });
  for (const d of members) {
    const isLive = d.status === "dispatching" || d.status === "running";
    if (!d.thread_id) {
      if (!isLive) continue;
      // Canonical cancellation protocol: the pending marker exists BEFORE
      // the first cleanup await. It is removed only by the atomic
      // completion write after all three confirmations below.
      deps.store.addSetupError(
        d.id,
        "coordinator-cancel-pending",
        "release-terminal",
      );
      if (d.setup_errors.includes('"step":"thread-not-created"')) {
        deps.store.completeCoordinatorCancel(d.id);
      } else if (d.setup_errors.includes('"step":"queue-waiting"')) {
        // `queue-waiting` is the durable pre-spawn proof: winning this CAS
        // means the busy-route queue handler cannot have entered spawn.
        // `queued_at` alone is only ordering state and proves nothing after
        // a restart. If the spawn-side CAS already won, cancellation loses
        // here and the row remains in the dispatch-unknown reconcile below.
        deps.store.cancelQueuedPreSpawn(d.id, "release-terminal");
      } else {
        deps.log?.warn?.(
          `orchestrator release: delegation #${d.id} cancellation waits for dispatch-unknown reconcile`,
        );
      }
      continue;
    }

    // Member has d.thread_id: whether active (dispatching/running) or terminal
    // (cancelled, reissued, stalled, quota, failed, done), check if stop was already confirmed.
    const alreadyConfirmed =
      d.setup_errors.includes('"step":"stop-confirmed"') ||
      (d.status === "cancelled" && d.setup_errors.includes('"step":"coordinator-cancel"'));
    if (alreadyConfirmed) continue;

    // Once the partial thread is linked, `running` is only the index-holding
    // cancellation state — never permission to treat the audit as live.
    if (isLive) {
      deps.store.addSetupError(
        d.id,
        "coordinator-cancel-pending",
        "release-terminal",
      );
      if (d.status === "dispatching") deps.store.setStatus(d.id, "running");
    }

    let failure: string | null = null;
    const noteFailure = (why: string) => {
      failure ??= why;
      deps.log?.warn?.(
        `orchestrator release: delegation #${d.id} cancel unconfirmed: ${why}`,
      );
    };

    // Pre-stop cleanup order is part of the protocol: queued input must
    // not fire while/after the stop, and BB's provider retry must not
    // resurrect the thread.
    const retriesBefore = await drainAuditProviderRetries(deps, d.thread_id);
    if (retriesBefore !== true) noteFailure(retriesBefore);
    const queueBefore = await drainAuditQueuedMessages(deps, d.thread_id);
    if (queueBefore !== true) noteFailure(queueBefore);

    if (!failure) {
      try {
        await deps.stepsDeps.threads.stop({ threadId: d.thread_id });
      } catch (e) {
        if (!/not.?found|does not exist|deleted|archiv/i.test(message(e))) {
          noteFailure(`threads.stop: ${message(e)}`);
        }
      }
    }

    // Post-stop control reads. Even when an earlier cleanup failed, run
    // the reads we can: the row remains pending either way, but a later
    // sweep starts from the freshest state rather than a cached assumption.
    let inactive = false;
    try {
      const thread = await deps.threads.get({ threadId: d.thread_id }).catch((e) => {
        if (/not.?found|does not exist|deleted|archiv/i.test(message(e))) return null;
        throw e;
      });
      inactive =
        thread == null ||
        thread.deletedAt != null ||
        thread.archivedAt != null ||
        thread.status === "idle" ||
        thread.status === "error";
      if (!inactive) {
        noteFailure(`thread status is ${thread?.status ?? "?"}, not stopped`);
      }
    } catch (e) {
      noteFailure(`threads.get: ${message(e)}`);
    }
    const retriesAfter = await drainAuditProviderRetries(deps, d.thread_id);
    if (retriesAfter !== true) noteFailure(retriesAfter);
    const queueAfter = await drainAuditQueuedMessages(deps, d.thread_id, true);
    if (queueAfter !== true) noteFailure(queueAfter);

    if (!failure && inactive) {
      if (isLive) {
        deps.store.completeCoordinatorCancel(d.id);
      } else {
        // ADR-0049: keep the original terminal status for already-terminal rows.
        // Record stop confirmation so subsequent passes do not repeat work.
        deps.store.addSetupError(d.id, "stop-confirmed", "release-terminal");
        deps.store.clearSetupError(d.id, "coordinator-cancel-pending");
        deps.store.clearSetupError(d.id, "watchdog-stop");
      }
    }
  }
}

export { cancelOrphanAuditChain as cleanupOrphanAuditChain };

const checkCleanupInFlight = new WeakMap<object, Map<number, Promise<void>>>();

/** r11.18: завершение группы проверки после зафиксированного отказа —
 * вне такта сторожа. interrupted и освобождение копии возможны только
 * после подтверждения остановки. */
async function terminateCheckRunAfterReleaseFailure(
  deps: ReleaseDeps,
  releaseId: number,
  cr: CommandRunRow,
): Promise<void> {
  const killGrace = deps.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
  const stopped = await confirmGroupStoppedOnce(deps.store, cr.id, () =>
    confirmGroupStopped(
      cr.pgid ?? -1,
      cr.pid,
      cr.proc_start,
      cr.cwd ?? "/",
      {
        alive: deps.alive,
        killGroup: deps.killGroup ?? killGroupOf,
        procStart: deps.procStart ?? procStartTime,
        groupBelongsToCwd: deps.groupBelongsToCwd ?? groupBelongsToCwd,
        sleep:
          deps.sleep ??
          ((ms: number) => new Promise((r) => setTimeout(r, ms))),
        killGraceMs: killGrace,
        sameProcess: false,
      },
    ),
  );
  if (!stopped) return;
  try {
    deps.store.interruptCommandRun(cr.id, deps.now?.() ?? Date.now());
    await clearReleaseWorktreeAfterChecks(deps, releaseId);
  } catch (e) {
    if (isPluginDisposedError(e)) return;
    throw e;
  }
}

function scheduleCheckRunCleanup(
  deps: ReleaseDeps,
  releaseId: number,
  cr: CommandRunRow,
): void {
  let byStore = checkCleanupInFlight.get(deps.store);
  if (!byStore) {
    byStore = new Map();
    checkCleanupInFlight.set(deps.store, byStore);
  }
  if (byStore.has(cr.id)) return;
  const run = terminateCheckRunAfterReleaseFailure(deps, releaseId, cr).catch(
    (err) => {
      if (isPluginDisposedError(err)) return;
      deps.log?.warn?.(
        `orchestrator: check cleanup ${cr.run_key}: ${message(err)}`,
      );
    },
  );
  byStore.set(cr.id, run);
  void run.finally(() => {
    if (byStore.get(cr.id) === run) byStore.delete(cr.id);
  });
}

/**
 * r11.40 «Повтор публикации после обрыва» п.1 (PLUG-609): строка прочитана
 * тактом уже в `publishing` — отправку мог начать прежний экземпляр, и она
 * ещё идёт. `true` — в этом такте строку пропустить; в базу ничего не пишем.
 */
async function publishRetryMustWait(
  deps: ReleaseDeps,
  row: ReleaseRow,
): Promise<boolean> {
  const res = await (deps.copyHeldByGit ?? copyHeldByGit)(row.repo_path);
  if (res.held === false) return false;
  if (res.held === "unknown") {
    const ageMs = (deps.now?.() ?? Date.now()) - row.updated_at;
    if (ageMs >= UNKNOWN_GIT_GRACE_MS) return false;
  }
  const { publishWaits } = instOf(deps);
  if (!publishWaits.has(row.id)) {
    publishWaits.add(row.id);
    deps.log?.info?.(
      `orchestrator release: publish retry of ${row.task_key} waits: ` +
        (res.held === true
          ? `git ${res.subcommand} (pid ${res.pid}) is still running in the copy`
          : "cannot check for running git processes"),
    );
  }
  return true;
}

/**
 * Driven from the watchdog beats: for every `auditing` release, look at
 * the latest `release-audit` delegation — `done` means the verdict is in
 * the thread journal; a terminal non-done status with no newer active
 * delegation means the chain is exhausted (§3).
 */
export async function pumpReleases(deps: ReleaseDeps): Promise<PumpSummary> {
  const t = deps.t ?? T_RU;
  const inst = instOf(deps);
  const s: PumpSummary = { scanning: 0, published: 0, rejected: 0, failed: 0 };
  // §48.3 п.1а: каждый такт удаляет отметки с working = false, у которых завершать больше нечего.
  for (const [id, entry] of [...inst.finishingReleases.entries()]) {
    if (entry.working) continue;
    const r = deps.store.getRelease(id);
    const stillFinishing =
      r != null &&
      (r.pr_state === "merging" ||
        (r.status === "published" &&
          r.notice_text == null &&
          r.notified_at == null));
    if (!stillFinishing) inst.finishingReleases.delete(id);
  }
  for (const row of deps.store.pendingReleaseCopyRestores()) {
    // Checks recovered at startup first record the refusal. Before then,
    // the previous pipeline can still be between commands in this copy.
    if (row.status === "auditing" && row.audit_delegation_id === null) continue;
    await clearReleaseWorktreeAfterChecks(deps, row.id);
  }
  // ADR-0049 / ADR-0079 recovery sweep (§40.4): select only terminal releases
  // that still need orphan-audit cleanup or have running check commands,
  // keeping a fallback to releasesByStatuses + runningChecksForRelease when
  // optional store methods are absent (e.g. mock stores in unit tests).
  let terminals: ReleaseRow[] | undefined;
  const allTerminals = () =>
    (terminals ??= deps.store.releasesByStatuses([
      "failed",
      "rejected",
      "published",
    ]));
  const auditTargets =
    typeof deps.store.terminalReleasesNeedingAuditCleanup === "function"
      ? deps.store.terminalReleasesNeedingAuditCleanup()
      : allTerminals();
  for (const terminal of auditTargets) {
    await cancelOrphanAuditChain(deps, terminal).catch((e) => {
      if (isPluginDisposedError(e)) throw e;
      deps.log?.warn?.(
        `orchestrator release: orphan audit sweep ${terminal.task_key}: ${message(e)}`,
      );
    });
  }
  const checks =
    typeof deps.store.runningChecksForTerminalReleases === "function"
      ? deps.store.runningChecksForTerminalReleases()
      : allTerminals().flatMap((t) =>
          deps.store
            .runningChecksForRelease(t.id)
            .map((run) => ({ releaseId: t.id, run })),
        );
  for (const { releaseId, run } of checks) {
    scheduleCheckRunCleanup(deps, releaseId, run);
  }
  // r11.39 п.2: уборку копий такт только запускает. До разбора
  // самоперезагрузок: продолженная в этом экземпляре уборка их держит.
  void pumpTaskCleanups(deps);
  // §2 r10 п.5 + §48.3 п.3: разбор самоперезагрузок — строго до досмотра pendingReleaseNotices.
  await resolvePendingSelfReloads(deps);
  for (const row of deps.store.pendingReleaseNotices()) {
    try {
      const fresh = deps.store.getRelease(row.id) ?? row;
      if (fresh.notice_kind === "self-reload-pending") continue;
      if (fresh.notice_kind === "self-reload" && fresh.notice_text != null) {
        // ревью PLUG-244 заход 4 (Н2): крах между сохранением строки и
        // `automation create` — автоматизации может не быть. create
        // повторно не выполняем (спека п.5): сохранённая строка уходит
        // обычной отправкой с пометкой «автоматизация не подтверждена».
        deps.store.setReleaseNotice(
          fresh.id,
          "published",
          fresh.notice_text + t("rel.selfReloadUnconfirmed"),
        );
      }
      if (fresh.notice_text != null) {
        await deliverReleaseNotice(
          deps,
          deps.store.getRelease(row.id) ?? fresh,
        );
      } else if (fresh.status === "published") {
        const latestDel = deps.store.latestDoneResultByTask(fresh.task_key);
        if (latestDel?.merge_status === "merged-upstream") {
          await finishMergedUpstream(deps, fresh);
        } else {
          await finishPublished(deps, fresh, null);
        }
      }
    } catch (e) {
      if (isPluginDisposedError(e)) throw e;
      deps.log?.warn?.(
        t("pp.reviewSweepError", { task: row.task_key, error: message(e) }),
      );
    }
  }
  // r11.39 п.4: вторая строка — строго после досмотра итогов.
  for (const { id, mark } of listCleanupMarks(deps)) {
    if (mark.state === "notice") await deliverCleanupNotice(deps, id);
  }
  const activeRows = deps.store.releasesByStatuses(["auditing", "publishing"]);
  // r11.40 п.1: строка вышла из `publishing` другим путём — отметка не нужна.
  for (const id of [...inst.publishWaits]) {
    if (!activeRows.some((r) => r.id === id && r.status === "publishing")) {
      inst.publishWaits.delete(id);
    }
  }
  for (const row of activeRows) {
    if (row.restore_owner !== null &&
        (row.status === "publishing" || row.audit_delegation_id !== null)) continue;
    s.scanning++;
    try {
      if (row.status === "auditing") {
        // §17.3 (ревью PLUG-210): the release row is inserted BEFORE the
        // audit dispatch — a fresh row without `audit_delegation_id` is
        // mid-pipeline, not a verdict (an older audit delegation's
        // verdict must never be read for it). A row still without the
        // audit after the pipeline's own timeout means the run died —
        // mark it failed so a retry is not blocked forever.
        if (!row.audit_delegation_id) {
          const timing = await releaseTiming(deps, row);
          const nowMs = deps.now?.() ?? Date.now();
          let timeoutMs: number;
          let stageStartTime: number;

          if (row.stage === "checks") {
            timeoutMs = (timing.checksMinutes + 5) * 60_000;
            stageStartTime = row.stage_at ?? row.created_at;
          } else if (row.stage !== null && row.stage !== undefined) {
            timeoutMs = timing.prepareMinutes * 60_000;
            stageStartTime = row.stage_at ?? row.created_at;
          } else {
            timeoutMs =
              Math.max(timing.prepareMinutes, timing.checksMinutes + 5) *
              60_000;
            stageStartTime = row.created_at;
          }

          const age = nowMs - stageStartTime;
          if (age > timeoutMs) {
            const idleMin = Math.max(1, Math.round(age / 60_000));
            const watchdogRes = deps.store.transitionReleaseWatchdog(
              row.id,
              row.stage_version ?? null,
              (r) => {
                const stageName = formatStageName(t, r);
                const outPart = formatOutputPart(t, r);
                const durationErr = t("rel.idleMin", { min: idleMin });
                const durationNotice = t("rel.idleMinNotice", { min: idleMin });
                const error = t("rel.stoppedBeforeAudit", {
                  stage: stageName,
                  duration: durationErr,
                  output: outPart,
                });
                const noticeText = t("rel.stoppedBeforeAuditNotice", {
                  taskKey: r.task_key,
                  stage: stageName,
                  duration: durationNotice,
                  output: outPart,
                });
                return {
                  error,
                  notice: { kind: "failed", text: noticeText },
                };
              },
            );

            if (watchdogRes.ok) {
              s.failed++;
              abortActiveReleaseChecks(inst, row.id);
              const runningChecks = deps.store.runningChecksForRelease(row.id);
              for (const cr of runningChecks) {
                scheduleCheckRunCleanup(deps, row.id, cr);
              }
              if (runningChecks.length === 0) {
                await clearReleaseWorktreeAfterChecks(deps, row.id);
              }
              await deliverReleaseNotice(deps, watchdogRes.row ?? row);
            }
          }
          continue;
        }
        // ADR-0049 п.4: the pump follows the CURRENT chain leaf
        // (`audit_delegation_id` moves atomically with every reissue) —
        // never the latest-by-task row, which split-brained the release
        // against the watchdog's successor chain.
        const delegation = deps.store.get(row.audit_delegation_id);
        if (!delegation) {
          if (
            deps.store.transitionReleaseStatus(
              row.id,
              ["auditing"],
              "failed",
              t("rel.auditLost"),
              {
                kind: "failed",
                text: t("rel.auditLostNotice", { taskKey: row.task_key }),
              },
            )
          ) {
            s.failed++;
            await deliverReleaseNotice(deps, row);
          }
          continue;
        }
        // ADR-0049 strict fail-closed branches, evaluated BEFORE the
        // reissue-pending/timeout ladder. These machine markers are
        // per-record exclusions from automatic reissue.
        const setupSteps = (() => {
          try {
            return new Set(
              (JSON.parse(delegation.setup_errors) as { step?: string }[])
                .map((e) => e?.step)
                .filter((x): x is string => typeof x === "string"),
            );
          } catch {
            return new Set<string>();
          }
        })();
        const reissuePending = delegation.setup_errors.includes(
          '"step":"reissue-pending"',
        );
        const dispatchFailed =
          setupSteps.has("spawn-schema-rejected") ||
          setupSteps.has("spawn_target_invalid") ||
          setupSteps.has("retry-exhausted:metadata-api-unavailable") ||
          setupSteps.has("thread-not-created");
        const sandboxStep = (["sandbox-not-implemented", "sandbox-unavailable", "route-unavailable"] as const)
          .find((step) => {
            const hit = deps.store.findSetupError(delegation, step);
            if (!hit) return false;
            if (step !== "route-unavailable") return true;
            try {
              return isZeroLeakRefusal({ code: step, ...(JSON.parse(hit.message) as object) });
            } catch {
              return false;
            }
          });
        const sandbox = sandboxStep ? deps.store.findSetupError(delegation, sandboxStep) : undefined;
        let sandboxMessage: string = sandboxStep ?? "sandbox-not-implemented";
        if (sandbox) {
          try {
            const error = JSON.parse(sandbox.message) as { message?: string };
            if (error.message) sandboxMessage += `: ${error.message}`;
          } catch {
            // The marker alone is sufficient to stop the audit chain.
          }
        }
        const failClosed = setupSteps.has("audit-input-lost")
          ? { reason: t("rel.auditInputLost"), text: "audit input lost" }
          : dispatchFailed
            ? { reason: t("rel.auditDispatchFailed"), text: "audit dispatch failed" }
            : setupSteps.has("review-verdict-unreadable")
              ? { reason: t("rel.auditUnreadable"), text: "review verdict unreadable" }
              : sandbox
                ? { reason: sandboxMessage, text: sandboxMessage }
                : null;
        if (failClosed) {
          if (
            deps.store.transitionReleaseStatus(
              row.id,
              ["auditing"],
              "failed",
              failClosed.reason,
              {
                kind: "failed",
                text: t("rel.auditFailClosedNotice", {
                  taskKey: row.task_key,
                  reason: failClosed.text,
                }),
              },
            )
          ) {
            s.failed++;
            await cancelOrphanAuditChain(deps, row);
            await deliverReleaseNotice(deps, row);
          }
          continue;
        }
        // ADR-0049 §3: strict order of pump checks.
        // Step 4: cancelled — release failed rel.auditCancelled immediately.
        // setup_errors markers are ignored (thread-not-created handled in failClosed).
        if (delegation.status === "cancelled") {
          if (
            deps.store.transitionReleaseStatus(
              row.id,
              ["auditing"],
              "failed",
              t("rel.auditOutcome", { status: "cancelled" }),
              {
                kind: "failed",
                text: t("rel.auditOutcomeNotice", {
                  taskKey: row.task_key,
                  status: "cancelled",
                  why: t("rel.auditCancelled"),
                }),
              },
            )
          ) {
            s.failed++;
            await cancelOrphanAuditChain(deps, row);
            await deliverReleaseNotice(deps, row);
          }
          continue;
        }

        // Step 5: reissued at the leaf — successor lost, release failed rel.auditExhausted immediately.
        if (delegation.status === "reissued") {
          if (
            deps.store.transitionReleaseStatus(
              row.id,
              ["auditing"],
              "failed",
              t("rel.auditReissueLost"),
              {
                kind: "failed",
                text: t("rel.auditOutcomeNotice", {
                  taskKey: row.task_key,
                  status: "reissued",
                  why: t("rel.auditExhausted", { level: AUDIT_LEVEL }),
                }),
              },
            )
          ) {
            s.failed++;
            await cancelOrphanAuditChain(deps, row);
            await deliverReleaseNotice(deps, row);
          }
          continue;
        }

        // Step 6-8: for non-terminal / in-flight delegations, check root timeout and active hold.
        // If the delegation is already done (Step 3), skip activeLike and evaluate the verdict below.
        if (delegation.status !== "done") {
          // §2 r10 п.4 / ADR-0049: the timeout counts from the chain ROOT
          // (audit_root_delegation_id) — reissues share the budget.
          const rootRow =
            (row.audit_root_delegation_id != null
              ? deps.store.get(row.audit_root_delegation_id)
              : undefined) ?? delegation;
          const auditT = await releaseTiming(deps, row);
          const timedOut =
            (deps.now?.() ?? Date.now()) - rootRow.created_at >
            auditT.auditTimeoutMinutes * 60_000;

          // Step 7: dispatching / running, or Step 8: in-flight reissue (stalled/quota/failed + reissue-pending)
          const activeLike =
            delegation.status === "dispatching" ||
            delegation.status === "running" ||
            (reissuePending &&
              (delegation.status === "stalled" ||
                delegation.status === "quota" ||
                delegation.status === "failed"));

          if (activeLike) {
            if (timedOut) {
              if (
                deps.store.transitionReleaseStatus(
                  row.id,
                  ["auditing"],
                  "failed",
                  t("rel.auditTimeout", { min: auditT.auditTimeoutMinutes }),
                  {
                    kind: "failed",
                    text: t("rel.auditTimeoutNotice", {
                      taskKey: row.task_key,
                      min: auditT.auditTimeoutMinutes,
                    }),
                  },
                )
              ) {
                s.failed++;
                await cancelOrphanAuditChain(deps, row);
                await deliverReleaseNotice(deps, row);
              }
            }
            continue;
          }

          // Step 9: stalled/quota/failed without reissue-pending — chain exhausted
          if (
            deps.store.transitionReleaseStatus(
              row.id,
              ["auditing"],
              "failed",
              t("rel.auditOutcome", { status: delegation.status }),
              {
                kind: "failed",
                text: t("rel.auditOutcomeNotice", {
                  taskKey: row.task_key,
                  status: delegation.status,
                  why: t("rel.auditExhausted", { level: AUDIT_LEVEL }),
                }),
              },
            )
          ) {
            s.failed++;
            await cancelOrphanAuditChain(deps, row);
            await deliverReleaseNotice(deps, row);
          }
          continue;
        }
        // ADR-0049/§16.7 unified source order: immutable review.verdict,
        // then threads.output, then valid task comments of THIS thread.
        // An unreadable source is a wait — never a fabricated REJECT —
        // and a comment-only APPROVE wins over unparseable output.
        let normalized = immutableReviewVerdict(
          deps.store,
          delegation,
          "release-audit",
          t,
        );
        let text: string | null = null;
        let sourceUnreadable = false;
        if (!normalized && delegation.thread_id) {
          try {
            const res = await deps.threads.output({
              threadId: delegation.thread_id,
            });
            text = res?.output ?? null;
            if (text) {
              normalized = validRoleVerdictInText(text, "release-audit", t);
            }
          } catch {
            sourceUnreadable = true;
          }
        }
        if (!normalized) {
          try {
            const show = await runJson<{ comments?: VerdictCommentLike[] }>(
              deps.bbCli,
              ["tasks", "show", row.task_key, "--json"],
            );
            normalized = validRoleVerdictInComments(
              show.comments ?? [],
              delegation,
              "release-audit",
              t,
            );
          } catch {
            sourceUnreadable = true;
          }
        }
        if (!normalized && sourceUnreadable) {
          // ADR-0049 п.7: ANY unreadable verdict source is a wait — never
          // a fallback parse of another payload into a fabricated REJECT.
          // The pump owns the durable bound for rows already `done` (the
          // watchdog no longer re-evaluates them); the terminal marker and
          // the release failure are written only after the configured
          // number of consecutive unreadable passes.
          const curRead = deps.store.get(delegation.id) ?? delegation;
          const prev = Number.parseInt(
            deps.store.findSetupError(curRead, "verdict-read-failure")?.message ?? "0",
            10,
          );
          const count = (Number.isFinite(prev) ? prev : 0) + 1;
          deps.store.setSetupError(delegation.id, "verdict-read-failure", String(count));
          const releaseProjectId = row.settings_project_id ?? row.project_id;
          const timingPolicy = deps.loadPolicyForProject
            ? (
                await deps
                  .loadPolicyForProject(releaseProjectId)
                  .catch(() => null)
              )?.policy ?? (await deps.loadPolicy()).policy
            : (await deps.loadPolicy()).policy;
          const maxAttempts = timingPolicy?.timing?.reviewVerdictMaxAttempts ?? 10;
          if (count > maxAttempts) {
            deps.store.addSetupError(
              delegation.id,
              "review-verdict-unreadable",
              `verdict unreadable after ${count} pump passes`,
            );
            if (
              deps.store.transitionReleaseStatus(
                row.id,
                ["auditing"],
                "failed",
                t("rel.auditUnreadable"),
                {
                  kind: "failed",
                  text: t("rel.auditFailClosedNotice", {
                    taskKey: row.task_key,
                    reason: "review verdict unreadable",
                  }),
                },
              )
            ) {
              s.failed++;
              await cancelOrphanAuditChain(deps, row);
              await deliverReleaseNotice(deps, row);
            }
          }
          continue;
        }
        if (normalized) {
          deps.store.clearSetupError(delegation.id, "verdict-read-failure");
        }
        const verdict =
          normalized?.audit ?? parseAuditVerdict(text ?? "", t);
        if (verdict.verdict === "REJECT") {
          const list = verdict.findings
            .slice(0, 15)
            .map(
              (f) =>
                `- ${maskSecrets(f.file ?? "?")}${f.line != null ? `:${f.line}` : ""} ` +
                `${maskSecrets(f.category ?? "")}: ${maskSecrets(f.problem ?? "")}` +
                (f.fix ? ` → ${maskSecrets(f.fix)}` : ""),
            )
            .join("\n");
          if (
            deps.store.transitionReleaseStatus(
              row.id,
              ["auditing"],
              "rejected",
              verdict.unparseable
                ? t("rel.rejectReasonUnparsable")
                : "REJECT",
              {
                kind: "rejected",
                text: t("rel.rejectNotice", {
                  taskKey: row.task_key,
                  unp: verdict.unparseable
                    ? t("rel.rejectUnparsableSuffix")
                    : "",
                  list: list || t("rel.noFindings"),
                }),
              },
            )
          ) {
            s.rejected++;
            await deliverReleaseNotice(deps, row);
          }
          continue;
        }
        deps.store.updateRelease(row.id, { status: "publishing" });
      } else if (await publishRetryMustWait(deps, row)) {
        continue;
      }
      inst.publishWaits.delete(row.id);
      // publishing (fresh or a retry after a crash mid-publish).
      await publishRelease(deps, deps.store.getRelease(row.id) ?? row, s);
    } catch (e) {
      if (isPluginDisposedError(e)) throw e;
      const cur = deps.store.getRelease(row.id) ?? row;
      // Уже конечная запись (успела опубликоваться или её отклонил
      // сторож) — строка принадлежит тому, кто перевёл статус.
      if (
        deps.store.transitionReleaseStatus(
          cur.id,
          ["auditing", "publishing"],
          "failed",
          message(e).slice(0, 400),
          {
            kind: "failed",
            text: t("rel.publishFailed", {
              taskKey: row.task_key,
              error: message(e),
            }),
          },
        )
      ) {
        s.failed++;
        await deliverReleaseNotice(deps, cur);
      }
    }
  }
  await prWatch(deps);
  // §2 п.6 (r11) + §48.3 п.1а: влитый PR — postPublish `on: merged` до строки «влит»;
  // журнальные команды в полёте — такт уходит, отметка finishingReleases остаётся с working=false.
  for (const row of deps.store.releasesByPrState("merging")) {
    const nowMs = (deps.now ?? Date.now)();
    const existingMark = inst.finishingReleases.get(row.id);
    if (existingMark) {
      if (existingMark.working) continue;
      existingMark.working = true;
    } else {
      if (inst.isReloadGateClosed(nowMs)) continue;
      inst.finishingReleases.set(row.id, { taskKey: row.task_key, working: true });
    }
    let keepFinishMark = false;
    try {
      const fresh = deps.store.getRelease(row.id) ?? row;
      const ppMarker = POSTPUBLISH_META(fresh.id);
      let ppMeta: PostPublishMeta = {};
      try {
        ppMeta = JSON.parse(
          deps.store.metaGet(ppMarker) ?? "{}",
        ) as PostPublishMeta;
      } catch {
        ppMeta = {};
      }
      if (fresh.notice_text != null || ppMeta.finish != null) {
        // Итог уже собран: строка в пути у досмотра либо доставлена и
        // стёрта confirm'ом — метка finish переживает оба состояния.
        // Добиваем только застрявший pr_state (рестарт между
        // сохранением строки и переходом): postPublish и дубль строки
        // не пересобираем.
        deps.store.transitionPrState(fresh.id, ["merging"], "merged");
        deps.store.metaDelete(ppMarker);
        continue;
      }
      const pp = await runPostPublishGuarded(deps, fresh, "pr.merged");
      if (!pp.done) {
        keepFinishMark = true;
        const curMark = inst.finishingReleases.get(fresh.id);
        if (curMark) curMark.working = false;
        continue;
      }
      // Замок копии не переживает итог postPublish — в том числе при
      // раннем done внутри runPostPublish (идемпотентно).
      await releasePostPublishLock(inst, fresh.id);
      const sha7 = (fresh.pr_merge_sha ?? "").slice(0, 7);
      const parts = [
        t("rel.prMerged", {
          taskKey: fresh.task_key,
          url: fresh.pr_url,
          sha: sha7 ? t("rel.prMergedSha", { sha7 }) : "",
        }),
      ];
      if (pp.summary) parts.push(pp.summary);
      const line = parts.join("\n");
      // r11.39: у `pr` уборка копий идёт при влитии — только тогда
      // published_sha достижим из origin/<target>.
      saveOutcomeWithCleanup(deps, fresh, true, (saveCleanupMark) => {
        if (pp.selfReload) {
          scheduleSelfReload(deps, fresh, line, pp.selfReload, "pr", {
            transitionPrMerged: true,
            saveCleanupMark,
          });
          return;
        }
        const finishMeta = JSON.stringify({ ...ppMeta, finish: line });
        deps.store.inTransaction(() => {
          deps.store.setReleaseNotice(fresh.id, "pr", line);
          deps.store.metaSet(ppMarker, finishMeta);
          deps.store.transitionPrState(fresh.id, ["merging"], "merged");
          deps.store.metaDelete(ppMarker);
          saveCleanupMark();
        });
      });
      if (!pp.selfReload) await deliverReleaseNotice(deps, fresh);
    } catch (e) {
      if (isPluginDisposedError(e)) throw e;
      deps.log?.warn?.(
        `orchestrator release: PR merged ${row.task_key}: ${message(e)}`,
      );
    } finally {
      if (!keepFinishMark) inst.finishingReleases.delete(row.id);
    }
  }
  // §18.2: чистка журнала и запуск очереди — каждый такт.
  const retentionDays = deps.commandRetentionDays?.() ?? 30;
  const pruneCutoff =
    (deps.now?.() ?? Date.now()) - retentionDays * 86_400_000;
  deps.store.pruneCommandRuns(pruneCutoff);
  // §18.5: срок хранения events тот же, что у журнала команд.
  deps.store.pruneEvents(pruneCutoff);
  await deps.commandRunner?.pump();
  return s;
}

/**
 * §2 r10 п.3: track every published row's PR to a terminal outcome —
 * one tracking record per pr_url (the newest; older rows go
 * `superseded`). `gh pr view` every 5 min; MERGED → «PR влит» + task
 * done; CLOSED → «PR закрыт без влития» + 72 h more for a reopen-merge;
 * 72 h open → one «PR висит 72 ч» line; 3 gh failures in a row → one
 * «слежение невозможно». Every line is claimed by the conditional
 * pr_state transition, not by notified_at.
 */
async function prWatch(deps: ReleaseDeps): Promise<void> {
  const t = deps.t ?? T_RU;
  const now = deps.now?.() ?? Date.now();
  for (const row of deps.store.trackedPrReleases()) {
    const prUrl = row.pr_url;
    if (!prUrl) continue;
    try {
      const newest = deps.store.latestReleaseByPrUrl(prUrl);
      if (newest && newest.id !== row.id) {
        deps.store.transitionPrState(row.id, ["open", "closed"], "superseded");
        continue;
      }
      // ревью PLUG-244 заход 4 (Н1): у записи недоставленная строка —
      // PR-переход откладывается, иначе setReleaseNotice затёр бы её
      // до доставки; досмотр донесёт текст, переход сделает следующий
      // такт.
      if (row.notice_text != null) continue;
      const timing = await releaseTiming(deps, row);
      if (
        row.pr_checked_at &&
        now - row.pr_checked_at < timing.prPollMinutes * 60_000
      ) {
        continue;
      }
      // §18.3: состояние — через провайдера проекта выкладки; любой
      // сбой/несоответствие контракту — ошибка провайдера, счётчик
      // до prErrorLimit тактов подряд.
      let view: PrView;
      try {
        // §2 п.3: `gh pr view <url>` идёт по URL вне копии выкладки —
        // рабочий каталог нужен только провайдеру `command`. Опрос GitHub
        // обязан работать и после удаления рабочей копии переходной записи.
        const project = await releaseProject(deps, row);
        const provType = project?.prProvider?.type ?? "github";
        const mainDir =
          provType === "command"
            ? await releaseProviderWorkDir(deps, row, row.repo_path)
            : "";
        view = await providerView(deps, prUrl, project, mainDir);
      } catch (e) {
        deps.store.recordPrCheck(row.id, true, now);
        const fresh = deps.store.getRelease(row.id);
        if ((fresh?.pr_error_count ?? 0) >= timing.prErrorLimit) {
          if (
            deps.store.transitionPrState(row.id, ["open", "closed"], "error")
          ) {
            deps.store.setReleaseNotice(
              row.id,
              "pr",
              t("rel.prWatchImpossible", {
                taskKey: row.task_key,
                error: maskCommandOutput(message(e)).slice(0, 200),
              }),
            );
            await deliverReleaseNotice(deps, row);
          }
        }
        continue;
      }
      const state = view.state;
      if (state === "MERGED") {
        // §48.3 п.1а: при закрытых воротах переход в merging не начинается
        // (и pr_checked_at не двигаем, чтобы следующий такт сразу подхватил MERGED).
        const inst = instOf(deps);
        if (inst.isReloadGateClosed(deps.now?.() ?? Date.now())) continue;
        deps.store.recordPrCheck(row.id, false, now);
        // §2 п.6 (r11) + §48.3 п.1а: «merging» и отметка завершения (working=false)
        // ставятся одним синхронным шагом до await tasks update.
        if (
          deps.store.transitionPrState(row.id, ["open", "closed"], "merging")
        ) {
          inst.finishingReleases.set(row.id, {
            taskKey: row.task_key,
            working: false,
          });
          deps.store.setPrMergeSha(row.id, view.mergeCommit);
          await runChecked(deps.bbCli, [
            "tasks", "update", row.task_key, "--status", "done",
          ]).catch((e) =>
            deps.log?.warn?.(`release task status: ${message(e)}`),
          );
        }
        continue;
      }
      deps.store.recordPrCheck(row.id, false, now);
      if (row.pr_state === "closed") {
        if (state === "OPEN") {
          deps.store.transitionPrState(row.id, ["closed"], "open", {
            prClosedAt: null,
          });
          continue;
        }
        if (
          row.pr_closed_at &&
          now - row.pr_closed_at >= timing.prReopenWatchHours * 3_600_000
        ) {
          deps.store.transitionPrState(row.id, ["closed"], "closed_final");
        }
        continue;
      }
      // pr_state === 'open'
      if (state === "CLOSED") {
        if (
          deps.store.transitionPrState(row.id, ["open"], "closed", {
            prClosedAt: now,
          })
        ) {
          deps.store.setReleaseNotice(
            row.id,
            "pr",
            t("rel.prClosed", { taskKey: row.task_key, url: prUrl }),
          );
          await deliverReleaseNotice(deps, row);
        }
        continue;
      }
      // still open — 72 h from the PR's publish (updated_at is frozen
      // for tracked rows: pr-watch writes do not bump it). «Дальше
      // молча» — флаг, не состояние: опрос до MERGED/CLOSED идёт дальше
      // (ревью PLUG-244 заход 1, Б5).
      if (
        !row.pr_stale_notified &&
        now - row.updated_at >= timing.prStaleHours * 3_600_000
      ) {
        if (deps.store.markPrStaleNotified(row.id)) {
          deps.store.setReleaseNotice(
            row.id,
            "pr",
            t("rel.prStale", {
              hours: timing.prStaleHours,
              taskKey: row.task_key,
              url: prUrl,
            }),
          );
          await deliverReleaseNotice(deps, row);
        }
      }
    } catch (e) {
      if (isPluginDisposedError(e)) throw e;
      deps.log?.warn?.(
        `orchestrator release: PR watch ${row.task_key}: ${message(e)}`,
      );
    }
  }
}

// ── Step 6: публикация ─────────────────────────────────────────────────

interface GhPr {
  number?: number;
  url?: string;
  body?: string;
  headRefName?: string;
  baseRefName?: string;
}

/** §18.3: оба маркера тела PR, которые разбор «чей PR» узнаёт —
 * прежний «Источник: bb тред» установки автора и `BB-Thread:` шаблона
 * по умолчанию (§18.6 prBody). */
const PR_THREAD_MARKER_RE =
  /(?:Источник:\s*bb тред|BB-Thread:)\s*(thr_[a-z0-9]+)/i;

/** §18.6: подстановки шаблона `prBody` — {thread}, {task}, {title}. */
export function renderPrBody(
  template: string,
  parts: { thread: string; task: string; title: string },
): string {
  return template
    .replaceAll("{thread}", parts.thread)
    .replaceAll("{task}", parts.task)
    .replaceAll("{title}", parts.title);
}

interface PrView {
  state: "OPEN" | "MERGED" | "CLOSED";
  mergeCommit: string | null;
}

/** §18.3 command: argv провайдера идёт без shell, каталог запуска —
 * основной каталог репозитория, таймаут `timing.prCommandTimeoutSec`.
 * Запуск — тем же запускателем, что команды postPublish (§18.5):
 * процесс в своей группе, по таймауту SIGTERM группе, затем SIGKILL
 * через killGraceMs — зависший внук не остаётся сиротой и такт не
 * висит на `close`. Журнал `command_runs` для них не ведётся. */
async function runPrProvider(
  deps: ReleaseDeps,
  spec: {
    argv: string[];
    cwd: string;
    env: Record<string, string>;
    stdin?: string;
    timeoutSec: number;
  },
): Promise<BbCliResult> {
  const spawner = deps.spawn ?? defaultSpawner;
  let spawned: SpawnedCommand;
  try {
    spawned = spawner({
      argv: spec.argv,
      cwd: spec.cwd,
      env: spec.env,
      stdin: spec.stdin,
    });
  } catch (e) {
    return { exitCode: 127, stdout: "", stderr: message(e) };
  }
  const killGrace = deps.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
  let timedOut = false;
  let termTimer: NodeJS.Timeout | undefined;
  const timeoutTimer = setTimeout(() => {
    timedOut = true;
    spawned.killGroup("SIGTERM");
    termTimer = setTimeout(
      () => spawned.killGroup("SIGKILL"),
      killGrace,
    );
  }, spec.timeoutSec * 1000);
  const res = await spawned.done;
  clearTimeout(timeoutTimer);
  clearTimeout(termTimer);
  return {
    exitCode:
      res.code ?? (timedOut ? 124 : res.signal !== null ? 1 : 127),
    stdout: res.stdout ?? res.output,
    stderr: timedOut
      ? `timed out after ${spec.timeoutSec * 1000}ms\n${res.stderr ?? ""}`
      : (res.stderr ?? ""),
    ...(timedOut ? { timedOut: true } : {}),
  };
}

const PR_VIEW_STATES = new Set(["OPEN", "MERGED", "CLOSED"]);

/** §18.3: состояние PR через провайдера проекта — `github` (`gh pr
 * view … --json state,mergedAt,mergeCommit`) или `command.view`
 * (ORCH_PR_URL → {"state","mergeCommit"}). Любое несоответствие
 * контракту — ошибка провайдера (идёт в `timing.prErrorLimit`); вывод,
 * попадающий в строки, — очисткой вывода команд (§18.5). */
async function providerView(
  deps: ReleaseDeps,
  prUrl: string,
  project: ResolvedProject | null,
  mainDir: string,
): Promise<PrView> {
  const t = deps.t ?? T_RU;
  const prov: Pick<PrProviderLayer, "type"> & Partial<PrProviderLayer> =
    project?.prProvider ?? { type: "github" };
  const timeoutSec = (project?.timing ?? DEFAULT_TIMING).prCommandTimeoutSec;
  const tail = (r: BbCliResult) =>
    maskCommandOutput(r.stderr || r.stdout) || t("rel.noOutput");
  if (prov.type === "command") {
    if (!prov.view?.length) {
      throw new Error(t("rel.viewNoCmd"));
    }
    const res = await runPrProvider(deps, {
      argv: prov.view,
      cwd: mainDir,
      env: { ORCH_PR_URL: prUrl },
      timeoutSec,
    });
    if (res.exitCode !== 0) {
      throw new Error(
        t("rel.viewExit", { code: res.exitCode, tail: tail(res) }),
      );
    }
    let parsed: { state?: unknown; mergeCommit?: unknown };
    try {
      parsed = JSON.parse(res.stdout) as typeof parsed;
    } catch {
      throw new Error(
        t("rel.viewNotJson", { out: maskCommandOutput(res.stdout) }),
      );
    }
    const state = String(parsed.state ?? "").toUpperCase();
    if (!PR_VIEW_STATES.has(state)) {
      throw new Error(
        t("rel.viewBadState", {
          state: maskCommandOutput(String(parsed.state ?? "")),
        }),
      );
    }
    return {
      state: state as PrView["state"],
      mergeCommit:
        typeof parsed.mergeCommit === "string" && parsed.mergeCommit
          ? parsed.mergeCommit
          : null,
    };
  }
  if (prov.type === "none") {
    throw new Error(t("rel.viewNone"));
  }
  const res = await deps.cmd.run(
    "gh",
    ["pr", "view", prUrl, "--json", "state,mergedAt,mergeCommit"],
    { timeoutMs: timeoutSec * 1000 },
  );
  if (res.exitCode !== 0) {
    throw new Error(`gh pr view ${prUrl}: ${tail(res)}`);
  }
  let view: { state?: string; mergeCommit?: { oid?: string } | null };
  try {
    view = JSON.parse(res.stdout) as typeof view;
  } catch {
    throw new Error(
      t("rel.ghViewNotJson", { out: maskCommandOutput(res.stdout) }),
    );
  }
  const state = (view.state ?? "").toUpperCase();
  if (!PR_VIEW_STATES.has(state)) {
    throw new Error(
      t("rel.ghViewBadState", {
        state: maskCommandOutput(view.state ?? ""),
      }),
    );
  }
  return {
    state: state as PrView["state"],
    mergeCommit: view.mergeCommit?.oid ?? null,
  };
}

async function ghJson<T>(
  deps: ReleaseDeps,
  repo: string,
  args: string[],
  timeoutMs = 60_000,
): Promise<T> {
  const res = await deps.cmd.run("gh", args, { cwd: repo, timeoutMs });
  if (res.exitCode !== 0) {
    throw new OrchestratorError(
      "gh-failed",
      `gh ${args.join(" ")} failed (exit ${res.exitCode}): ${res.stderr.trim().slice(0, 300)}`,
    );
  }
  return JSON.parse(res.stdout) as T;
}

/** §17.3 (Б1): `gh pr create` prints the PR URL as plain text on
 * stdout — it is NOT JSON. Read the first URL-looking token. */
async function ghText(
  deps: ReleaseDeps,
  repo: string,
  args: string[],
  timeoutMs = 60_000,
): Promise<string> {
  const res = await deps.cmd.run("gh", args, { cwd: repo, timeoutMs });
  if (res.exitCode !== 0) {
    throw new OrchestratorError(
      "gh-failed",
      `gh ${args.join(" ")} failed (exit ${res.exitCode}): ${res.stderr.trim().slice(0, 300)}`,
    );
  }
  return res.stdout;
}

const GH_PR_URL_RE = /https?:\/\/\S+/;

/** §18.3: первый URL в выводе провайдера; URL с учётными данными
 * (`user:pass@` в authority) — отказ, в записи, строки и комментарий
 * задачи он не попадает. */
function extractPrUrl(stdout: string, t: T): string | null {
  const url = GH_PR_URL_RE.exec(stdout)?.[0] ?? null;
  if (url && /^https?:\/\/[^/\s]*@/.test(url)) {
    throw new OrchestratorError(
      "release-refused",
      t("rel.prCredUrl"),
    );
  }
  return url;
}

/**
 * §5: write the one-time token for `branch`+`sha`, run `git push` (the
 * shared pre-push hook validates branch+sha+expiry and consumes the
 * file), then clean up whatever the hook did not consume (push refused
 * by the remote, or no hook installed).
 *
 * r11.40 «Повтор публикации после обрыва» п.2 (PLUG-609): отказ сверяется с
 * удалённой веткой. Она уже на публикуемом коммите — отправка состоялась
 * (её сделал другой процесс, или ответ не дошёл); иначе — исходный отказ.
 */
async function pushWithToken(
  deps: ReleaseDeps,
  repo: string,
  sha: string,
  branch: string,
  refspec: string,
): Promise<void> {
  const file = writePushToken(deps.hooksDir(), sha, branch, deps.now?.());
  try {
    await git(deps, repo, ["push", "origin", refspec], {
      timeoutMs: 300_000,
    });
  } catch (e) {
    if (!(await remoteBranchAt(deps, repo, sha, branch))) throw e;
    deps.log?.info?.(
      `orchestrator release: git push refused, but ${branch} is already ` +
        `at ${sha.slice(0, 7)} — treated as published`,
    );
  } finally {
    clearPushToken(file);
  }
}

/** Удалённая ветка стоит ровно на `sha`. Имя сверяется целиком: `ls-remote`
 * отбирает ссылки и по окончанию имени. Сбой запроса — «не подтверждено». */
async function remoteBranchAt(
  deps: ReleaseDeps,
  repo: string,
  sha: string,
  branch: string,
): Promise<boolean> {
  const ref = `refs/heads/${branch}`;
  try {
    const out = await git(deps, repo, ["ls-remote", "origin", ref], {
      timeoutMs: 60_000,
    });
    return out.split("\n").some((line) => {
      const [lineSha, lineRef] = line.split("\t");
      return lineSha === sha && lineRef === ref;
    });
  } catch {
    return false;
  }
}

/** §6 (r7) п.6: the resolved settings project of a release row — the
 * recorded `settings_project_id` wins; pre-r8 rows resolve anew (a
 * resolver error refuses the caller). No usable config → null. */
async function releaseProject(
  deps: ReleaseDeps,
  row: ReleaseRow,
): Promise<ResolvedProject | null> {
  const cfg = deps.loadReleaseConfig();
  if (!cfg.config) return null;
  const id =
    row.settings_project_id ??
    (await settingsProjectId(
      deps,
      row.repo_path,
      row.project_id,
      cfg.config,
    ));
  return resolveProject(cfg.config, id);
}

/** §18.3: исполняемый файл — абсолютный путь, относительный (от
 * каталога запуска) или имя, ищущееся по PATH. */
function executableExists(file: string, cwd: string): boolean {
  const candidates = file.includes("/")
    ? [isAbsolute(file) ? file : join(cwd, file)]
    : (process.env.PATH ?? "")
        .split(delimiter)
        .filter(Boolean)
        .map((d) => join(d, file));
  for (const p of candidates) {
    try {
      accessSync(p, fsConstants.X_OK);
      return true;
    } catch {
      /* next candidate */
    }
  }
  return false;
}

/** §18.3 + release §2 п.0 (r11): доступность провайдера PR — проверка
 * шага 1 ДО аудита: `github` — `gh` есть и авторизован (`gh auth
 * status`); `command` — исполняемые файлы create/view существуют;
 * `none` — проверять нечего. */
export async function checkPrProvider(
  deps: ReleaseDeps,
  repo: string,
  project: ResolvedProject,
): Promise<void> {
  const t = deps.t ?? T_RU;
  const prov = project.prProvider;
  if (prov.type === "none") return;
  const unavailable = (why: string) =>
    new OrchestratorError(
      "release-refused",
      t("rel.prUnavailable", { why }),
    );
  if (prov.type === "github") {
    const res = await deps.cmd.run("gh", ["auth", "status"], {
      cwd: repo,
      timeoutMs: project.timing.prCommandTimeoutSec * 1000,
    });
    if (res.exitCode !== 0) {
      throw unavailable(
        t("rel.ghNotAuth", {
          code: res.exitCode,
          tail:
            maskCommandOutput(res.stderr || res.stdout) ||
            t("rel.noOutput"),
        }),
      );
    }
    return;
  }
  const mainDir = await repoMainDir(deps, repo);
  for (const [kind, argv] of [
    ["create", prov.create],
    ["view", prov.view],
  ] as const) {
    if (!argv?.length) {
      throw unavailable(t("rel.cmdNotSet", { kind }));
    }
    if (!executableExists(argv[0]!, mainDir)) {
      throw unavailable(
        t("rel.cmdNotFound", { kind, file: argv[0] }),
      );
    }
  }
}

async function publishRelease(
  deps: ReleaseDeps,
  row: ReleaseRow,
  s: PumpSummary,
): Promise<void> {
  const repo = row.repo_path;

  // §24.1 п.1–2: метка публикации ставится ДО проверки миграции
  // (setup проверяет метки после своего замка — одна из сторон видит
  // другую), держится до конца шага 6; затем doctor по всем копиям.
  const endPublish = beginPublish(deps.store, repo, row.id);
  try {
    await publishReleaseLocked(deps, row, s, repo);
  } finally {
    endPublish();
  }
}

async function publishReleaseLocked(
  deps: ReleaseDeps,
  row: ReleaseRow,
  s: PumpSummary,
  repo: string,
): Promise<void> {
  const t = deps.t ?? T_RU;
  const doctorFn = deps.hooksDoctor ?? runHooksDoctor;
  const doctorRes = await doctorFn({
    hooksDir: deps.hooksDir(),
    repo,
    store: deps.store,
    liveCheckouts: deps.liveCheckoutsFor?.(repo) ?? [],
    ...(deps.notifyOwner ? { notifyOwner: deps.notifyOwner } : {}),
  });
  if (!doctorRes.ok) {
    throw new OrchestratorError(
      "hooks-missing",
      `hooks-missing: ${doctorRes.message}`,
    );
  }
  // §38 / §4.1 п.2 (PLUG-485, r38.3): быстрая сверка целостности объекта
  // публикуемого коммита по персистентной квитанции удалённых проверок.
  await verifyLocalPrePublishIntegrity({ store: deps.store, row, repo });
  const headSha = row.head_sha ?? (await git(deps, repo, ["rev-parse", "HEAD"]));

  if (row.target_action === "push") {
    if (!row.remote_base_sha) {
      deps.store.updateRelease(row.id, {
        remoteBaseSha: (await gitRefExists(
          deps,
          repo,
          `origin/${row.target_branch}`,
        ))
          ? await git(deps, repo, ["rev-parse", `origin/${row.target_branch}`])
          : ZERO_SHA,
      });
    }
    await pushWithToken(
      deps,
      repo,
      headSha,
      row.target_branch,
      `${headSha}:refs/heads/${row.target_branch}`,
    );
    deps.store.updateRelease(row.id, { publishedSha: headSha });
    await runChecked(deps.bbCli, [
      "tasks",
      "update",
      row.task_key,
      "--status",
      "done",
    ]).catch((e) => deps.log?.warn?.(`release task status: ${message(e)}`));
    deps.store.updateRelease(row.id, { status: "published" });
    s.published++;
    // §2 r10 п.1: ONE outcome line — post-check findings and the
    // postPublish result are folded into it (finishPublished).
    await finishPublished(deps, deps.store.getRelease(row.id) ?? row, null);
    return;
  }

  // action=pr — §16.6 `threadIds`: the thread-id marker line is
  // written only while the project allows thread ids. With it off the
  // local executor branch name (`bb/<key>-…-thr_…`) must not reach the
  // remote either — the published branch is a neutral `release/<sha7>`
  // recorded at the FIRST release of the task and reused by repeats
  // (one branch and one PR per task, §16.6), and the PR body is empty
  // (§18.6: the prBody template is not applied at all).
  // §18.3: how the PR is found, created and watched — the project's
  // `prProvider` (`github` default, `command`, `none`).
  const project = await releaseProject(deps, row);
  const threadIds = project?.threadIds ?? true;
  const prov = project?.prProvider ?? { type: "github" as const };
  const timing = project?.timing ?? DEFAULT_TIMING;
  // §16.6 (PLUG-194): a publish-branch name is written and reused only
  // in the `release/…` form — an executor branch name recorded while
  // threadIds was on must not be published after it flips off.
  const isPublishName = (b: string | null | undefined): b is string =>
    typeof b === "string" && b.startsWith("release/");
  // §17.3 (С4): a repeat release continues the SAME publication branch —
  // the name recorded at the first release wins over the branch the new
  // round happens to sit on, so the same PR is updated. A recorded
  // executor-branch name is reused only while `threadIds` is on (a flip
  // to off must not publish a `thr_…` name — PLUG-194).
  const recorded = row.publish_branch ?? deps.store.lastPublishBranch(row.task_key);
  const remoteBranch = threadIds
    ? (recorded ?? row.branch)
    : ([recorded].find(isPublishName) ?? `release/${headSha.slice(0, 7)}`);
  // §17.3 (С4): the reused branch fast-forwards from `published_sha` —
  // the new round continued from it (delegate continue point), so a
  // non-ancestor published tip means somebody rewrote the branch. The
  // baseline is the task's PREVIOUS published release — this row's
  // `published_sha` is still empty on a fresh run (ревью PLUG-210 мелко).
  const prevPublished =
    row.published_sha ?? deps.store.lastPublishedSha(row.task_key);
  if (prevPublished && prevPublished !== headSha) {
    const ff = await git(deps, repo, [
      "merge-base",
      "--is-ancestor",
      prevPublished,
      headSha,
    ])
      .then(() => true)
      .catch(() => false);
    if (!ff) {
      throw new OrchestratorError(
        "release-refused",
        t("rel.notFastForward", { sha8: prevPublished.slice(0, 8) }),
      );
    }
  }

  // §18.3: open PR of the publish branch (if any) + the «чей PR» check —
  // before the push, so a foreign PR refuses without touching the remote.
  const foreignPr = (url: string | null | undefined, src?: string) =>
    new OrchestratorError(
      "release-refused",
      t("rel.foreignPr", {
        url: url ?? "?",
        branch: remoteBranch,
        src: src ?? t("rel.noSrc"),
      }),
    );
  // §2 п.3: `command` работает в подтверждённом рабочем каталоге выкладки;
  // `github` получает исходный `repo` — он всегда используется в `ghJson`.
  const mainDir =
    prov.type === "command"
      ? await releaseProviderWorkDir(deps, row, repo)
      : repo;
  let existingUrl: string | null = null;
  if (prov.type === "github") {
    const prs = await ghJson<GhPr[]>(
      deps,
      repo,
      [
        "pr",
        "list",
        "--head",
        remoteBranch,
        "--state",
        "open",
        "--json",
        "number,url,body,headRefName,baseRefName",
        "--limit",
        "20",
      ],
      timing.prCommandTimeoutSec * 1000,
    );
    const existing = prs.find(
      (p) =>
        p.headRefName === remoteBranch && p.baseRefName === row.target_branch,
    );
    if (existing) {
      // §18.3 «чей PR»: с маркером — по нему (узнаются «Источник: bb
      // тред» и «BB-Thread:»); без маркера (threadIds off или шаблон
      // без {thread}) — по своим записям этой задачи этого
      // координатора.
      const src = PR_THREAD_MARKER_RE.exec(existing.body ?? "")?.[1];
      // §18.3 (ревью PLUG-248): маркер ожидаем, только если отрендеренный
      // шаблон prBody даёт один из двух разбираемых маркеров — свой
      // шаблон с {thread} в другом виде («Thread: {thread}») маркера не
      // создаёт, и «свой PR» определяется по записям.
      const markerExpected =
        threadIds &&
        PR_THREAD_MARKER_RE.test(
          renderPrBody(project?.prBody ?? DEFAULT_PR_BODY, {
            thread: "thr_x",
            task: row.task_key,
            title: "",
          }),
        );
      const foreign =
        src !== undefined
          ? !deps.store.coordinatorLineage(row.coordinator_thread_id).includes(src)
          : markerExpected
            ? true // our PRs always carry the marker — none means foreign
            : !existing.url ||
              !deps.store.prWasReleased(
                existing.url,
                row.coordinator_thread_id,
                row.task_key,
              );
      if (foreign) throw foreignPr(existing.url, src);
      existingUrl = existing.url ?? null;
    }
  } else if (prov.type === "command") {
    if (prov.find?.length) {
      // §18.3: `find` — URL открытого PR ветки или пусто; «чей PR» —
      // только по своим записям (тело через view не читается).
      const res = await runPrProvider(deps, {
        argv: prov.find,
        cwd: mainDir,
        env: { ORCH_BRANCH: remoteBranch, ORCH_TARGET: row.target_branch },
        timeoutSec: timing.prCommandTimeoutSec,
      });
      if (res.exitCode !== 0) {
        throw new OrchestratorError(
          "release-refused",
          t("rel.findExit", {
            code: res.exitCode,
            out:
              maskCommandOutput(res.stderr || res.stdout) ||
              t("rel.noOutput"),
          }),
        );
      }
      existingUrl = extractPrUrl(res.stdout, t);
      if (
        existingUrl &&
        !deps.store.prWasReleased(
          existingUrl,
          row.coordinator_thread_id,
          row.task_key,
        )
      ) {
        throw foreignPr(existingUrl);
      }
    } else {
      // §18.3: без `find` — переиспользуется pr_url прошлой выкладки
      // этой задачи и ветки ЭТИМ координатором, если `view` отвечает
      // OPEN; запись не своя (выкладывал другой координатор) — чужой
      // PR, переиспользования нет, новый create.
      const prevUrl = deps.store.lastPrUrl(row.task_key, remoteBranch);
      if (
        prevUrl &&
        deps.store.prWasReleased(
          prevUrl,
          row.coordinator_thread_id,
          row.task_key,
        )
      ) {
        let view: PrView;
        try {
          view = await providerView(deps, prevUrl, project, mainDir);
        } catch (e) {
          throw new OrchestratorError(
            "release-refused",
            t("rel.viewErr", { error: message(e) }),
          );
        }
        if (view.state === "OPEN") existingUrl = prevUrl;
      }
    }
  }
  // prov.type === "none": PR не ищется и не создаётся — только ветка.

  await pushWithToken(
    deps,
    repo,
    headSha,
    remoteBranch,
    `${headSha}:refs/heads/${remoteBranch}`,
  );
  deps.store.updateRelease(row.id, {
    publishedSha: headSha,
    // §17.3 (С4): the publication branch name is always recorded — the
    // repeat release reuses it (an executor-branch name only while
    // `threadIds` stays on, see the reuse check above).
    publishBranch: remoteBranch,
  });

  if (prov.type === "none") {
    // §18.3: ветка выпуска опубликована, PR не открывается и не
    // отслеживается — задачу в in_review, строка «ветка опубликована»
    // собирается в finishPublished.
    await runChecked(deps.bbCli, [
      "tasks",
      "update",
      row.task_key,
      "--status",
      "in_review",
    ]).catch((e) =>
      deps.log?.warn?.(`release task status: ${message(e)}`),
    );
    deps.store.updateRelease(row.id, { status: "published" });
    s.published++;
    await finishPublished(deps, deps.store.getRelease(row.id) ?? row, null);
    return;
  }

  let prUrl = existingUrl;
  if (!existingUrl) {
    // §16.6: with thread ids off the PR title never carries the task's
    // title or key — the HEAD commit subject when it is free of bb
    // identifiers (`thr_…`, tracker keys), else `release <sha7>`
    // (PLUG-194).
    const subject = threadIds
      ? null
      : await git(deps, repo, ["log", "-1", "--format=%s", headSha], {
          allowFail: true,
        });
    const title = threadIds
      ? ((
          await runJson<TaskShow>(deps.bbCli, [
            "tasks",
            "show",
            row.task_key,
            "--json",
          ]).catch(() => null)
        )?.task?.title ?? row.task_key)
      : subject && !hasBbIds(subject)
        ? subject
        : `release ${headSha.slice(0, 7)}`;
    // §18.6: тело — шаблон prBody проекта; при threadIds: false
    // шаблон не применяется — тело пустое.
    const body = threadIds
      ? renderPrBody(project?.prBody ?? DEFAULT_PR_BODY, {
          thread: row.coordinator_thread_id,
          task: row.task_key,
          title,
        })
      : "";
    if (prov.type === "command") {
      // §18.3: create — env + тело в stdin; ненулевой код — отказ, даже
      // если URL напечатан; нет URL — «PR не открыт: <вывод>» (ветка
      // уже запушена, повтор release откроет PR).
      const res = await runPrProvider(deps, {
        argv: prov.create!,
        cwd: mainDir,
        env: {
          ORCH_BRANCH: remoteBranch,
          ORCH_TARGET: row.target_branch,
          ORCH_TITLE: title,
        },
        stdin: body,
        timeoutSec: timing.prCommandTimeoutSec,
      });
      if (res.exitCode !== 0) {
        throw new OrchestratorError(
          "release-refused",
          t("rel.prCreateExit", {
            code: res.exitCode,
            out:
              maskCommandOutput(res.stderr || res.stdout) ||
              t("rel.noOutput"),
          }),
        );
      }
      prUrl = extractPrUrl(res.stdout, t);
      if (!prUrl) {
        throw new OrchestratorError(
          "release-refused",
          t("rel.prNoOutput", {
            out:
              maskCommandOutput(res.stdout || res.stderr) ||
              t("rel.prNoOutputWord"),
          }),
        );
      }
    } else {
      const created = await ghText(
        deps,
        repo,
        [
          "pr",
          "create",
          "--base",
          row.target_branch,
          "--head",
          remoteBranch,
          "--title",
          title,
          "--body",
          body,
        ],
        timing.prCommandTimeoutSec * 1000,
      );
      prUrl = extractPrUrl(created, t);
    }
  }
  deps.store.updateRelease(row.id, { prUrl });
  // §2 r10 п.3: this row tracks the PR; older published rows on the
  // same URL step aside (one tracking record per pr_url).
  deps.store.initPrTracking(row.id);
  if (prUrl) deps.store.supersedePrRows(prUrl, row.id);
  await runChecked(deps.bbCli, [
    "tasks",
    "update",
    row.task_key,
    "--status",
    "in_review",
  ]).catch((e) => deps.log?.warn?.(`release task status: ${message(e)}`));
  deps.store.updateRelease(row.id, { status: "published" });
  s.published++;
  await finishPublished(
    deps,
    deps.store.getRelease(row.id) ?? row,
    existingUrl !== null,
  );
}

// ── Уборка копий после итога (r11.39, PLUG-602) ───────────────────────

/** п.4: пауза перед единственным повтором. */
export const CLEANUP_RETRY_DELAY_MS = 600_000;
/** п.2: столько прерванных стартов подряд — и уборка больше не начинается. */
const CLEANUP_MAX_STARTS = 3;
/** п.4: временные причины — копию держит только что закончивший агент. */
const CLEANUP_TRANSIENT_REASONS: ReadonlySet<string> = new Set([
  "process-inside",
  "threads-active",
  "threads-unknown",
]);
/** §2 п.5: захват отправки старше двух минут перехватывается. */
const CLEANUP_CLAIM_TTL_MS = 120_000;

/** Метка уборки `release-cleanup:<releaseId>`: переживает перезагрузку. */
interface ReleaseCleanupMark {
  /** `pending` — убирать, `notice` — уборка закончена, ждёт строка `text`. */
  state: "pending" | "notice";
  /** Основной worktree: копия выкладки может уйти в этом же заходе. */
  repoPath: string | null;
  starts: number;
  retried: boolean;
  retryAt: number | null;
  text: string | null;
  claimedAt: number | null;
  /** Комментарий второй строки уже записан. */
  commented?: boolean;
  createdAt: number;
}

const cleanupKey = (id: number) => `${RELEASE_CLEANUP_PREFIX}${id}`;

function parseCleanupMark(raw: string): ReleaseCleanupMark | null {
  try {
    const m = JSON.parse(raw) as Partial<ReleaseCleanupMark> | null;
    if (!m || (m.state !== "pending" && m.state !== "notice")) return null;
    const num = (v: unknown) => (typeof v === "number" ? v : null);
    const str = (v: unknown) => (typeof v === "string" ? v : null);
    if (m.state === "notice" && str(m.text) === null) return null;
    return {
      state: m.state,
      repoPath: str(m.repoPath),
      starts: num(m.starts) ?? 0,
      retried: m.retried === true,
      retryAt: num(m.retryAt),
      text: str(m.text),
      claimedAt: num(m.claimedAt),
      ...(m.commented === true ? { commented: true } : {}),
      createdAt: num(m.createdAt) ?? 0,
    };
  } catch {
    return null;
  }
}

function readCleanupMark(
  store: DelegationStore,
  id: number,
): ReleaseCleanupMark | null {
  const raw = store.metaGet(cleanupKey(id));
  return raw === undefined ? null : parseCleanupMark(raw);
}

/** Дописать поля метки; удалённую (заменённую новой выкладкой) не воскрешает. */
function patchCleanupMark(
  store: DelegationStore,
  id: number,
  patch: Partial<ReleaseCleanupMark>,
): void {
  const mark = readCleanupMark(store, id);
  if (!mark) return;
  store.metaSet(cleanupKey(id), JSON.stringify({ ...mark, ...patch }));
}

/** Метки по возрастанию `releaseId`; нечитаемые и без выкладки — в `onBroken`. */
function listCleanupMarks(
  deps: Pick<ReleaseDeps, "store">,
  onBroken?: (key: string) => void,
): Array<{ id: number; row: ReleaseRow; mark: ReleaseCleanupMark }> {
  const out: Array<{ id: number; row: ReleaseRow; mark: ReleaseCleanupMark }> =
    [];
  for (const { key, value } of deps.store.metaListByPrefix(
    RELEASE_CLEANUP_PREFIX,
  )) {
    const id = Number(key.slice(RELEASE_CLEANUP_PREFIX.length));
    const row = Number.isInteger(id) ? deps.store.getRelease(id) : undefined;
    const mark = parseCleanupMark(value);
    if (!row || !mark) {
      onBroken?.(key);
      continue;
    }
    out.push({ id, row, mark });
  }
  return out.sort((a, b) => a.id - b.id);
}

/** У `pr` опубликованный коммит — pr_merge_sha (коммит влития на
 * origin/<target>); head_sha — лишь вершина ветки PR и при squash-merge
 * предком цели не является. */
const cleanupPublishedSha = (row: ReleaseRow): string | null =>
  row.pr_merge_sha ?? row.published_sha ?? row.head_sha ?? null;

/**
 * пп. 1, 3: снять отметку завершения и сохранить итог вместе с меткой
 * уборки. Запись в `cleaningReleases` ставится тем же синхронным шагом, что
 * снимает `finishingReleases`, до транзакции, — разрешению на
 * самоперезагрузку между ними не пройти. `save` обязан вызвать
 * `saveCleanupMark` внутри транзакции итога.
 */
function saveOutcomeWithCleanup(
  deps: ReleaseDeps,
  row: ReleaseRow,
  cleanup: boolean,
  save: (saveCleanupMark: () => void) => void,
): void {
  const inst = instOf(deps);
  const queued =
    cleanup && deps.taskCleanup !== undefined && !!cleanupPublishedSha(row);
  inst.finishingReleases.delete(row.id);
  if (!queued) {
    save(() => {});
    return;
  }
  inst.cleaningReleases.set(row.id, {
    taskKey: row.task_key,
    coordinatorThreadId: row.coordinator_thread_id,
    running: false,
    done: null,
    total: null,
  });
  try {
    save(() => {
      // Новая выкладка задачи убирает всё сама: прежняя метка уходит молча.
      for (const old of listCleanupMarks(deps)) {
        if (old.id !== row.id && old.row.task_key === row.task_key) {
          deps.store.metaDelete(cleanupKey(old.id));
        }
      }
      const mark: ReleaseCleanupMark = {
        state: "pending",
        repoPath: null,
        starts: 0,
        retried: false,
        retryAt: null,
        text: null,
        claimedAt: null,
        createdAt: (deps.now ?? Date.now)(),
      };
      deps.store.metaSet(cleanupKey(row.id), JSON.stringify(mark));
    });
  } catch (e) {
    inst.cleaningReleases.delete(row.id);
    throw e;
  }
  void pumpTaskCleanups(deps);
}

/**
 * п.2: исполнитель уборки — один на экземпляр, одна задача за раз. Его
 * запускают сохранение итога и каждый такт насоса, но никто не ждёт, поэтому
 * исключений наружу нет.
 */
export async function pumpTaskCleanups(deps: ReleaseDeps): Promise<void> {
  const inst = instOf(deps);
  if (!deps.taskCleanup || inst.cleanupPumpRunning) return;
  inst.cleanupPumpRunning = true;
  // Команды git и `bb` выгрузку плагина переживают: старый экземпляр обязан
  // сам заметить, что уборку уже ведёт новый.
  const wasLive = isLiveInstance(inst.instanceId);
  const unloaded = () => wasLive && !isLiveInstance(inst.instanceId);
  try {
    while (!unloaded()) {
      const next = nextTaskCleanup(deps);
      if (!next) return;
      await runTaskCleanupPass(deps, next, unloaded);
      if (unloaded()) return;
      if (readCleanupMark(deps.store, next.id)?.state === "notice") {
        await deliverCleanupNotice(deps, next.id);
      }
    }
  } catch (e) {
    if (isPluginDisposedError(e) || unloaded()) return;
    deps.log?.warn?.(`orchestrator release: copy cleanup: ${message(e)}`);
  } finally {
    inst.cleanupPumpRunning = false;
  }
}

/** п.2–3: выбрать следующую уборку и привести записи `cleaningReleases` в
 * порядок. Синхронно — между выбором и стартом ворота закрыться не могут. */
function nextTaskCleanup(
  deps: ReleaseDeps,
): { id: number; row: ReleaseRow; mark: ReleaseCleanupMark } | null {
  const t = deps.t ?? T_RU;
  const inst = instOf(deps);
  const nowMs = (deps.now ?? Date.now)();
  const gateClosed = inst.isReloadGateClosed(nowMs);
  const releasing = new Set(
    deps.store
      .releasesByStatuses(["auditing", "publishing"])
      .map((r) => r.task_key),
  );
  const queued = new Set<number>();
  let next: ReturnType<typeof nextTaskCleanup> = null;
  const marks = listCleanupMarks(deps, (key) => {
    // Иначе выкладка навсегда осталась бы незавершённой работой.
    deps.log?.warn?.(`orchestrator release: dropped broken mark ${key}`);
    deps.store.metaDelete(key);
  });
  for (const item of marks) {
    const { id, row, mark } = item;
    if (mark.state !== "pending") continue;
    // У задачи снова идёт выкладка — метка ждёт её конца.
    if (releasing.has(row.task_key)) continue;
    if (mark.retryAt !== null && nowMs < mark.retryAt) continue;
    if (mark.starts >= CLEANUP_MAX_STARTS) {
      patchCleanupMark(deps.store, id, {
        state: "notice",
        text: t("rel.cleanupFailed", {
          taskKey: row.task_key,
          error: t("rel.cleanupInterrupted", { n: CLEANUP_MAX_STARTS }),
        }),
      });
      continue;
    }
    if (!inst.cleaningReleases.has(id)) {
      // Продолжение в новом экземпляре или повтор: вход проверяет ворота,
      // как завершение выкладки. Повтор в очереди перезагрузку не держит.
      if (gateClosed) continue;
      if (!mark.retried) {
        inst.cleaningReleases.set(id, {
          taskKey: row.task_key,
          coordinatorThreadId: row.coordinator_thread_id,
          running: false,
          done: null,
          total: null,
        });
      }
    }
    queued.add(id);
    next ??= item;
  }
  for (const id of [...inst.cleaningReleases.keys()]) {
    if (!queued.has(id)) inst.cleaningReleases.delete(id);
  }
  return deps.taskCleanupReady?.() === false ? null : next;
}

/** п.2: каталог захода. `null` — рабочий корень переходной записи не
 * подтверждён: прежний `repo_root` (мог указывать на каталог метаданных) в
 * уборщик НЕ передаём, очистка fail-closed. */
async function taskCleanupWorkDir(
  deps: ReleaseDeps,
  row: ReleaseRow,
  mark: ReleaseCleanupMark,
): Promise<string | null> {
  if (mark.repoPath) return mark.repoPath;
  if (isLegacyReleaseRow(row)) return legacyReleaseWorkRoot(deps, row);
  const root = row.repo_root ?? row.repo_path;
  return repoMainDir(deps, root).catch(() => root);
}

/** Один заход уборки: старт, работа уборщика, исход в метку и событие. */
async function runTaskCleanupPass(
  deps: ReleaseDeps,
  { id, row, mark }: { id: number; row: ReleaseRow; mark: ReleaseCleanupMark },
  unloaded: () => boolean,
): Promise<void> {
  const t = deps.t ?? T_RU;
  const inst = instOf(deps);
  const now = deps.now ?? Date.now;
  const startedAt = now();
  const entry: CleaningReleaseEntry = {
    taskKey: row.task_key,
    coordinatorThreadId: row.coordinator_thread_id,
    running: true,
    done: null,
    total: null,
  };
  inst.cleaningReleases.set(id, entry);
  try {
    // Счёт — до работы: оборванный выгрузкой старт остаётся посчитанным.
    const starts = mark.starts + 1;
    patchCleanupMark(deps.store, id, { starts });
    let summary: TaskCleanupSummary | null = null;
    let blocked: string | null = null;
    let error: string | null = null;
    try {
      const repoPath = await taskCleanupWorkDir(deps, row, mark);
      if (unloaded()) return;
      if (repoPath === null) {
        blocked = t("rel.repoRootUnconfirmed", { path: row.repo_path });
      } else {
        patchCleanupMark(deps.store, id, { repoPath });
        summary = await deps.taskCleanup!({
          taskKey: row.task_key,
          repoPath,
          publishedSha: cleanupPublishedSha(row)!,
          targetBranch: row.target_branch,
          onProgress: (done, total) => {
            entry.done = done;
            entry.total = total;
          },
          shouldStop: () =>
            unloaded() ||
            deps.store.metaGet(cleanupKey(id)) === undefined ||
            deps.store
              .releasesByStatuses(["auditing", "publishing"])
              .some((r) => r.task_key === row.task_key),
        });
        blocked = summary.blocked ?? null;
      }
    } catch (e) {
      if (isPluginDisposedError(e) || unloaded()) return;
      error = message(e);
      deps.log?.warn?.(
        `orchestrator release: task cleanup ${row.task_key}: ${error}`,
      );
    }
    // Выгрузка — исход запишет новый экземпляр; метки нет — её заменила
    // метка новой выкладки задачи.
    if (unloaded() || !readCleanupMark(deps.store, id)) return;
    if (summary?.stopped) {
      patchCleanupMark(deps.store, id, { starts: mark.starts });
      return;
    }

    const kept = summary?.kept ?? [];
    const leftovers = kept.filter((k) => k.reason !== "coordinator-live");
    const outcome =
      error !== null
        ? "failed"
        : blocked !== null
          ? "blocked"
          : leftovers.length
            ? "kept"
            : "clean";
    const retry =
      outcome === "kept" &&
      !mark.retried &&
      leftovers.some((k) => CLEANUP_TRANSIENT_REASONS.has(k.reason));
    const taskKey = row.task_key;
    const text =
      outcome === "failed"
        ? t("rel.cleanupFailed", { taskKey, error })
        : outcome === "blocked"
          ? t("rel.cleanupBlocked", { taskKey, reason: blocked })
          : outcome === "kept"
            ? t("rel.cleanupKept", {
                taskKey,
                n: leftovers.length,
                list:
                  leftovers
                    .slice(0, 5)
                    .map((k) => `${k.kind} ${k.id}:${k.reason}`)
                    .join(", ") +
                  (leftovers.length > 5
                    ? t("rel.cleanupKeptMore", { n: leftovers.length - 5 })
                    : ""),
              })
            : null;
    const keptByReason: Record<string, number> = {};
    for (const k of kept) {
      keptByReason[k.reason] = (keptByReason[k.reason] ?? 0) + 1;
    }
    const noStages: Record<TaskCleanupStage, number> = {
      checks: 0,
      threadList: 0,
      rescue: 0,
      archive: 0,
      envCleanup: 0,
      branches: 0,
    };
    const endedAt = now();
    deps.store.inTransaction(() => {
      if (retry) {
        patchCleanupMark(deps.store, id, {
          retried: true,
          retryAt: endedAt + CLEANUP_RETRY_DELAY_MS,
          starts: 0,
        });
      } else if (text !== null) {
        patchCleanupMark(deps.store, id, { state: "notice", text });
      } else {
        deps.store.metaDelete(cleanupKey(id));
      }
      deps.store.recordTaskEvent(
        "release.cleanup",
        {
          task: taskKey,
          project: row.settings_project_id ?? row.project_id,
          releaseId: id,
          pass: mark.retried ? 2 : 1,
          outcome,
          copies: summary?.stats?.copies ?? entry.total ?? 0,
          removed: summary?.envsRemoved ?? 0,
          kept: keptByReason,
          timeouts: keptByReason["cleanup-timeout"] ?? 0,
          starts,
          durationMs: Math.max(0, endedAt - startedAt),
          maxCopyMs: summary?.stats?.maxCopyMs ?? 0,
          stagesMs: summary?.stats?.stagesMs ?? noStages,
        },
        endedAt,
      );
    });
  } finally {
    inst.cleaningReleases.delete(id);
  }
}

/**
 * п.4: вторая строка — только после доставки итога (`notified_at > 0`).
 * Правила — как у `deliverReleaseNotice`, но текст, захват и отметка
 * комментария лежат в самой метке: `notice_text` в это время занят итогом,
 * строкой перезагрузки или строкой PR. Подтверждение удаляет метку.
 */
export async function deliverCleanupNotice(
  deps: ReleaseNoticeDeps & Pick<ReleaseDeps, "now" | "instanceState">,
  id: number,
): Promise<boolean> {
  const inst = resolveInstanceState(deps.instanceState, deps.store);
  if (inst.cleanupNoticesInFlight.has(id)) return false;
  inst.cleanupNoticesInFlight.add(id);
  try {
    const nowMs = (deps.now ?? Date.now)();
    const row = deps.store.getRelease(id);
    const mark = readCleanupMark(deps.store, id);
    if (!row || mark?.state !== "notice" || mark.text === null) return false;
    if (row.notified_at == null || row.notified_at <= 0) return false;
    const text = mark.text;
    const comment = async (): Promise<void> => {
      if (readCleanupMark(deps.store, id)?.commented) return;
      try {
        await runChecked(deps.bbCli, [
          "tasks",
          "comment",
          row.task_key,
          "--body",
          text,
        ]);
        patchCleanupMark(deps.store, id, { commented: true });
      } catch (e) {
        if (isPluginDisposedError(e)) throw e;
        deps.log?.warn?.(`orchestrator: release comment: ${message(e)}`);
      }
    };
    /** orchestrator §47.7: строка ждёт преемника, комментарий — сразу. */
    const waitForSuccessor = async (): Promise<false> => {
      patchCleanupMark(deps.store, id, { claimedAt: null });
      await comment();
      return false;
    };
    const coordinator = row.coordinator_thread_id;
    if (deps.store.isRoleDetached(coordinator)) return await waitForSuccessor();
    if (deps.deliveriesHeld?.(coordinator)) return false; // orchestrator §60.9 п.2
    if (
      mark.claimedAt !== null &&
      nowMs - mark.claimedAt < CLEANUP_CLAIM_TTL_MS
    ) {
      return false;
    }
    patchCleanupMark(deps.store, id, { claimedAt: nowMs });
    const line = `[orchestrator] ${text}`;
    const decorated = deps.handoffReminder?.(coordinator, line) ?? {
      text: line,
      accepted: () => {},
    };
    try {
      await deps.threads.send({
        threadId: coordinator,
        mode: "queue-if-active",
        input: [{ type: "text", text: decorated.text, mentions: [] }],
      });
      decorated.accepted();
    } catch (e) {
      if (isPluginDisposedError(e)) throw e;
      if (!isThreadDeletedError(e)) {
        patchCleanupMark(deps.store, id, { claimedAt: null });
        deps.log?.warn?.(`orchestrator: release notify: ${message(e)}`);
        return false;
      }
      deps.markCoordinatorGone?.(coordinator);
      if (deps.store.isRoleDetached(coordinator)) return await waitForSuccessor();
    }
    await comment();
    deps.store.metaDelete(cleanupKey(id));
    return true;
  } finally {
    inst.cleanupNoticesInFlight.delete(id);
  }
}

/** п.5: уборка в `bb orchestrator status` и поле `cleanups` в `--json`. */
export interface ReleaseCleanupStatus {
  taskKey: string;
  releaseId: number;
  state: "queued" | "running" | "retry";
  done: number | null;
  total: number | null;
  retryAt: number | null;
}

export function releaseCleanupStatus(
  deps: Pick<
    ReleaseDeps,
    "store" | "instanceState" | "instanceId" | "now"
  >,
  filter: { coordinatorThreadId?: string; taskKey?: string } = {},
): ReleaseCleanupStatus[] {
  const inst = instOf(deps);
  const nowMs = (deps.now ?? Date.now)();
  const out: ReleaseCleanupStatus[] = [];
  for (const { id, row, mark } of listCleanupMarks(deps)) {
    if (mark.state !== "pending") continue;
    if (
      filter.coordinatorThreadId !== undefined &&
      row.coordinator_thread_id !== filter.coordinatorThreadId
    ) {
      continue;
    }
    if (filter.taskKey !== undefined && row.task_key !== filter.taskKey) {
      continue;
    }
    const entry = inst.cleaningReleases.get(id);
    const base = { taskKey: row.task_key, releaseId: id };
    if (entry?.running) {
      const { done, total } = entry;
      out.push({ ...base, state: "running", done, total, retryAt: null });
      continue;
    }
    const waits = mark.retryAt !== null && nowMs < mark.retryAt;
    out.push({
      ...base,
      state: waits ? "retry" : "queued",
      done: null,
      total: null,
      retryAt: waits ? mark.retryAt : null,
    });
  }
  return out;
}

export function releaseCleanupLine(
  c: ReleaseCleanupStatus,
  t: T,
  nowMs: number,
): string {
  const { taskKey, done, total } = c;
  if (c.retryAt !== null) {
    const min = Math.max(1, Math.ceil((c.retryAt - nowMs) / 60_000));
    return t("status.releaseCleanupRetry", { taskKey, min });
  }
  return done !== null && total !== null
    ? t("status.releaseCleanup", { taskKey, done, total })
    : t("status.releaseCleanupQueued", { taskKey });
}

/** §2 r10 п.1: the ONE outcome line — success fact, post-check
 * findings and the postPublish result in the same message, sent under
 * the notified_at claim. `prExisted` null → the досмотр tick recomputes
 * it («PR обновлён» needs the pre-existing-PR fact). */
async function finishPublished(
  deps: ReleaseDeps,
  row: ReleaseRow,
  prExisted: boolean | null,
): Promise<void> {
  const t = deps.t ?? T_RU;
  const inst = instOf(deps);
  const nowMs = (deps.now ?? Date.now)();
  const entry = inst.finishingReleases.get(row.id);
  if (entry) {
    if (entry.working) return;
    entry.working = true;
  } else {
    if (inst.isReloadGateClosed(nowMs)) return;
    inst.finishingReleases.set(row.id, { taskKey: row.task_key, working: true });
  }
  let keepMark = false;
  try {
    const fresh = deps.store.getRelease(row.id) ?? row;
    markPublishedFeatures(deps, fresh);
    const headSha = fresh.published_sha ?? fresh.head_sha ?? "";
    const pushedBranch =
      fresh.target_action === "push"
        ? fresh.target_branch
        : (fresh.publish_branch ?? fresh.branch);
    // §2 п.6 (r11): postPublish — до сбора строки и до пост-проверки;
    // журнальные команды в полёте → такт уходит, работа досматривается
    // следующим проходом (строка ещё не сохранена, отметка остаётся с working=false).
    let selfReload: { rootDir: string; expectedSha: string } | null = null;
    let ppSummary: string | null = null;
    {
      const pp = await runPostPublishGuarded(
        deps,
        fresh,
        "release.published",
      );
      if (!pp.done) {
        keepMark = true;
        const cur = inst.finishingReleases.get(fresh.id);
        if (cur) cur.working = false;
        return;
      }
      // Замок копии не переживает итог postPublish — в том числе при
      // раннем done внутри runPostPublish (идемпотентно).
      await releasePostPublishLock(inst, fresh.id);
      ppSummary = pp.summary;
      selfReload = pp.selfReload;
    }
    const checks = await postCheck(
      deps,
      fresh,
      headSha,
      pushedBranch,
      fresh.pr_url,
    ).catch((e) => [t("rel.postCheckFail", { error: message(e) })]);
    const parts: string[] = [];
    if (fresh.target_action === "push") {
      parts.push(
        t("rel.published", {
          taskKey: fresh.task_key,
          sha7: headSha.slice(0, 7),
          branch: fresh.target_branch,
        }),
      );
    } else if (!fresh.pr_url) {
      // §18.3 `none` (или провайдер, не вернувший URL): ветка легла, PR
      // нет и слежения нет — без строки «слежу до влития».
      const provType = await releaseProject(deps, fresh)
        .then((p) => p?.prProvider.type ?? "github")
        .catch(() => "github" as const);
      parts.push(
        provType === "none"
          ? t("rel.branchPublished", {
              taskKey: fresh.task_key,
              branch: pushedBranch,
            })
          : t("rel.prCreated", { taskKey: fresh.task_key }),
      );
    } else {
      const existed =
        prExisted ?? deps.store.otherReleaseByPrUrl(fresh.pr_url, fresh.id);
      parts.push(
        t("rel.prLine", {
          word: existed ? t("rel.prUpdated") : t("rel.prOpened"),
          taskKey: fresh.task_key,
          url: fresh.pr_url,
        }),
      );
    }
    if (fresh.kb_note) {
      parts.push(t("rel.kbNote", { note: fresh.kb_note }));
    }
    if (fresh.no_kb_reason) {
      parts.push(t("rel.kbNone", { reason: fresh.no_kb_reason }));
    }
    for (const m of checks) parts.push(t("rel.postCheck", { msg: m }));
    if (ppSummary) parts.push(ppSummary);
    // r11.39: уборка копий — после итога; у `pr` — при влитии, см. насос.
    await deliverReleaseOutcome(
      deps,
      fresh,
      parts.join("\n"),
      selfReload,
      fresh.target_action === "push",
    );
  } finally {
    if (!keepMark) inst.finishingReleases.delete(row.id);
  }
}

/** §2 шаг 0.1 (r11.5) / orchestrator §24.2 (r33.6): опубликованная
 * выкладка переводит свою запись plugin_staged_features в `merged` —
 * она перестаёт сторожить гейт unmerged-ui. Вызывается из всех путей
 * publishRelease, из досмотра уже опубликованных строк и из п.0.2
 * upstream-выкладки; идемпотентно. */
function markPublishedFeatures(deps: ReleaseDeps, fresh: ReleaseRow): void {
  deps.store.markStagedFeatureMerged(fresh.task_key);
  // §2 шаг 0.1 (r11.5): `--force-drop-unmerged` — сброшенные записи
  // уходят в `dropped` только после успешной публикации. Ключи лежат в
  // мете релиза с шага 0.1; идемпотентно (мета снимается сразу).
  const dropMeta = deps.store.metaGet(DROP_UNMERGED_META(fresh.id));
  if (!dropMeta) return;
  deps.store.metaDelete(DROP_UNMERGED_META(fresh.id));
  try {
    const keys = JSON.parse(dropMeta) as unknown;
    if (Array.isArray(keys)) {
      deps.store.markStagedFeaturesDropped(
        keys.filter((k): k is string => typeof k === "string"),
        fresh.dropped_unmerged_reason ?? "",
      );
    }
  } catch {
    // битый JSON мети — причина и задачи видны в записи выкладки
  }
}

/** §2 r10 п.5 + §48.3 п.1а, п.2: работа выполнена и текст собран —
 * сначала одним синхронным шагом снимаем отметку finishingReleases, затем
 * одной транзакцией сохраняем строку (а у самоперезагрузки — метку
 * selfreload_pending:<id>). Автоматизацию здесь никто не создаёт — это
 * делает только насос. */
async function deliverReleaseOutcome(
  deps: ReleaseDeps,
  fresh: ReleaseRow,
  line: string,
  selfReload: { rootDir: string; expectedSha: string } | null,
  /** r11.39: за этим итогом следует уборка копий задачи. */
  cleanup: boolean,
): Promise<void> {
  saveOutcomeWithCleanup(deps, fresh, cleanup, (saveCleanupMark) => {
    if (selfReload) {
      scheduleSelfReload(deps, fresh, line, selfReload, "published", {
        saveCleanupMark,
      });
      return;
    }
    deps.store.inTransaction(() => {
      deps.store.setReleaseNotice(fresh.id, "published", line);
      deps.store.metaDelete(POSTPUBLISH_META(fresh.id));
      saveCleanupMark();
    });
  });
  if (!selfReload) await deliverReleaseNotice(deps, fresh);
}

// ── postPublish (§6 r10, push only) ───────────────────────────────────

interface PostPublishResult {
  /** false — журнальные команды в полёте (queued/running) или замок
   * занят: насос не блокируется, итог собирает следующий такт. */
  done: boolean;
  summary: string | null;
  selfReload: { rootDir: string; expectedSha: string } | null;
}

const POSTPUBLISH_META = (id: number) => `release-pp:${id}`;
/** §2 шаг 0.1 (r11.5): task_keys сброшенных `--force-drop-unmerged`
 * фич — переводятся в `dropped` в finishPublished после публикации. */
const DROP_UNMERGED_META = (id: number) => `release-drop-unmerged:${id}`;

const releasePostPublishLock = async (
  state: OrchestratorInstanceState,
  id: number,
): Promise<void> => {
  const release = state.postPublishLocks.get(id);
  state.postPublishLocks.delete(id);
  await release?.();
};

/** Остановка плагина (§48.1 п.5): все замки копий postPublish снимаются
 * только у переданного экземпляра и чужого не касаются. */
export async function releaseAllPostPublishLocks(
  state?: OrchestratorInstanceState,
): Promise<void> {
  if (!state) return;
  const all = [...state.postPublishLocks.values()];
  state.postPublishLocks.clear();
  for (const release of all) await release();
}

/** §18.5 + PLUG-245 заход 3 (Б2): срок шагов postPublish — только на
 * ОЖИДАНИЕ (замок копии, очередь команд, удержание перезагрузки);
 * умолчание — timing.postPublishWaitMinutes (30 мин). Пока команда
 * выкладки запущена, итог не отдаётся и замок держится — её
 * ограничивает только свой timeoutSec (до 3600 с). Экспортируется для
 * тестов как дефолт срока. */
export const POSTPUBLISH_MAX_MS = 30 * 60 * 1000;

/** §18.2/§18.5: command-run skip/stop reasons — CANONICAL values stored
 * in `command_runs.output_tail` (tests and journal rows rely on them;
 * the display path localizes them via `ppReasonText`). */
const PP_REASON = {
  noCheckout: "нет checkout",
  copyNotUpdated: "копия не обновлена",
  skipWhen: "нет изменений по when",
  skippedSetting: "настройка сменилась",
  waitLock: "замка копии",
  waitQueue: "очереди команд",
  waitFinish: "завершения шагов",
  stoppedBy: (name: string) => `не прошла ${name}`,
  notWaited: (waiting: string) => `не дождались ${waiting}`,
} as const;

/** §18.1 (PLUG-247a): a stored canonical reason → the current-language
 * text for the outcome line; unknown tails (command output) verbatim. */
function ppReasonText(t: T, tail: string): string {
  if (tail === PP_REASON.noCheckout) return t("pp.noCheckout");
  if (tail === PP_REASON.copyNotUpdated) return t("pp.copyNotUpdated");
  if (tail === PP_REASON.skipWhen) return t("pp.skipWhen");
  if (tail === PP_REASON.skippedSetting) return t("cmd.skippedSetting");
  if (tail.startsWith("не прошла ")) {
    return t("pp.stoppedBy", { name: tail.slice("не прошла ".length) });
  }
  if (tail.startsWith("не дождались ")) {
    const w = tail.slice("не дождались ".length);
    const waiting =
      w === PP_REASON.waitLock
        ? t("pp.waitLock")
        : w === PP_REASON.waitQueue
          ? t("pp.waitQueue")
          : w === PP_REASON.waitFinish
            ? t("pp.waitFinish")
            : w;
    return t("pp.notWaited", { waiting });
  }
  return tail;
}

/** §18.2: «<name>: ok» / «<name>: пропущена — <reason>» / … — один
 * формат для строки итога и для строки истёкшего ожидания (заход 4). */
const commandRunBit = (t: T, name: string, r: CommandRunRow): string => {
  switch (r.status) {
    case "ok":
      return t("pp.cmdOk", { name });
    case "skipped":
      // §18.2: «<name>: нет checkout» — без «пропущена —».
      return r.output_tail === PP_REASON.noCheckout
        ? t("pp.cmdNoCheckout", { name })
        : t("pp.cmdSkipped", {
            name,
            tail: ppReasonText(t, r.output_tail ?? ""),
          });
    case "timeout":
      return t("pp.cmdTimeout", { name });
    case "interrupted":
      return t("pp.cmdInterrupted", { name });
    default:
      return t("pp.cmdFailed", {
        name,
        code: r.exit_code ?? "?",
        tail: r.output_tail ? `: ${r.output_tail}` : "",
      });
  }
};

/** Состояние копии в plugin_meta: base пишется один раз, результат ff
 * мемоизируется (поздний сбой fetch не отменяет уже сделанный ff). */
interface PostPublishMeta {
  startedAt?: number;
  /** §18.5: начало ТЕКУЩЕГО ожидания (замок/очередь/удержание);
   * обнуляется, пока идёт running команда этой выкладки. */
  waitSince?: number;
  base?: string;
  copy?: { head: string; changed: string[] };
  pub?: string[] | null;
  /** Собранная итоговая строка postPublish — переживает стирание
   * notice_text confirm'ом досмотра, чтобы merging-такт не
   * пересобирал итог и не слал дубль после краха. */
  finish?: string;
  /** §26 (r33.8, ADR-0028): результат автозаписи в KB. */
  kbResult?: string;
}

// §6 r11: манифест зависимостей считается строго в rootDir плагина или
// в корне копии — вложенные package.json (фикстуры) не триггерят.
const LOCKFILE_NAMES = new Set([
  "package.json",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "bun.lockb",
  "bun.lock",
  "Cargo.lock",
  "poetry.lock",
  "Gemfile.lock",
  "go.sum",
  "composer.lock",
]);

/** §18.5: эффективные таймауты записи выкладки — проект из настройки,
 * иначе дефолты §18.5. */
async function releaseTiming(
  deps: ReleaseDeps,
  row: ReleaseRow,
): Promise<ResolvedTiming> {
  const cfg = deps.loadReleaseConfig().config;
  if (!cfg) return DEFAULT_TIMING;
  let pid = row.settings_project_id;
  if (!pid) {
    try {
      pid = await settingsProjectId(deps, row.repo_path, row.project_id, cfg);
    } catch {
      return DEFAULT_TIMING;
    }
  }
  return resolveProject(cfg, pid).timing;
}

/** §6 r11: пути, изменённые выкладкой remote_base_sha..published_sha в
 * основном каталоге — материал для `when` (glob ANY). Диапазон не
 * вычислился → null → все команды идут (§6 r11). */
async function publishedChangedPaths(
  deps: ReleaseDeps,
  row: ReleaseRow,
  mainDir: string,
): Promise<string[] | null> {
  const base = row.remote_base_sha;
  const head = row.published_sha ?? row.head_sha;
  if (!base || !head || base === EMPTY_TREE_SHA) return null;
  const res = await deps.cmd
    .run("git", ["-C", mainDir, "diff", "--name-only", `${base}..${head}`], {
      timeoutMs: 60_000,
    })
    .catch(() => null);
  if (!res || res.exitCode !== 0) return null;
  return res.stdout.split("\n").filter(Boolean);
}

/** §18.5 (ревью заход 6): бросок из runPostPublish при ЖИВОЙ команде
 * выкладки — замок и итог держатся (pending, ошибка в журнал плагина),
 * повтор следующим тактом; журнал не прочитан — консервативно то же.
 * Без running — как раньше: итог «postPublish: <ошибка>», замок снят. */
async function runPostPublishGuarded(
  deps: ReleaseDeps,
  row: ReleaseRow,
  event: "release.published" | "pr.merged",
  opts?: { force?: boolean },
): Promise<PostPublishResult> {
  try {
    return await runPostPublish(deps, row, event, opts);
  } catch (e) {
    if (isPluginDisposedError(e)) throw e;
    let running = true;
    try {
      running = deps.store
        .commandRunsByGroup(`pp:${row.id}`)
        .some((r) => r.status === "running");
    } catch (dbErr) {
      if (isPluginDisposedError(dbErr)) throw dbErr;
      // журнал не прочитан — считаем команду живой, замок и итог держим
    }
    if (running) {
      deps.log?.warn?.(
        `orchestrator: postPublish ${row.task_key}: ${message(e)}`,
      );
      return { done: false, summary: null, selfReload: null };
    }
    await releasePostPublishLock(instOf(deps), row.id);
    return {
      done: true,
      summary: `postPublish: ${message(e)}`,
      selfReload: null,
    };
  }
}

/**
 * §22.3 шаг (2.5) (r34.51, PLUG-525, ADR-0077): предикат отслеживаемого
 * артефакта сборки (каталог `dist/` на любой глубине или файл `build-info.json`).
 */
export function isBuildArtifactPath(filePath: string): boolean {
  const parts = filePath.split("/");
  return parts.includes("dist") || parts.at(-1) === "build-info.json";
}

/**
 * §6 r11 (PLUG-245): послевыкладочные шаги — обновление настроенной
 * копии (опционально), произвольные команды через общий запускатель
 * (журнал command_runs, событие ORCH_EVENT), перезагрузка плагинов по
 * реестру установленных (любая раскладка: rootDir записи внутри копии +
 * изменённые файлы под ним). Всё resumable: base в plugin_meta,
 * состояние команд в журнале — повтор такта работу не дублирует.
 */
export async function runPostPublish(
  deps: ReleaseDeps,
  row: ReleaseRow,
  event: "release.published" | "pr.merged",
  /** §2 п.0.2 (r11.9): merged-upstream выкладка запускает шаги сразу,
   * независимо от значения `postPublish.on` (код уже в цели — событие
   * «выложено» фактически произошло). */
  opts?: { force?: boolean },
): Promise<PostPublishResult> {
  const t = deps.t ?? T_RU;
  const now = deps.now?.() ?? Date.now();
  const groupKey = `pp:${row.id}`;
  const inst = instOf(deps);
  const done = async (summary: string | null = null): Promise<PostPublishResult> => {
    // PLUG-245 заход 4 (ревью Б1): любой done снимает замок копии.
    // Ранние выходы (нет настроек, проект не определён, `on` не совпал)
    // иначе оставляют замок от прошлого такта навсегда — с замком по
    // экземпляру следующие выкладки его уже не ломают. Идемпотентно.
    await releasePostPublishLock(inst, row.id);
    return { done: true, summary, selfReload: null };
  };
  const pending: PostPublishResult = {
    done: false,
    summary: null,
    selfReload: null,
  };

  // ── метка состояния postPublish (переживает такты и рестарты) ──
  const markerKey = POSTPUBLISH_META(row.id);
  let meta: PostPublishMeta = {};
  try {
    meta = JSON.parse(
      deps.store?.metaGet(markerKey) ?? "{}",
    ) as PostPublishMeta;
  } catch {
    meta = {};
  }
  if (meta.startedAt === undefined) {
    meta.startedAt = now;
    deps.store?.metaSet(markerKey, JSON.stringify(meta));
  }
  const saveMeta = () =>
    deps.store?.metaSet(markerKey, JSON.stringify(meta));

  const runKb = async (bits: string[]) => {
    if (!row.kb_note) return;
    if (meta.kbResult) {
      bits.push(meta.kbResult);
      return;
    }
    const kbCfg = deps.kbConfig?.();
    if (!kbCfg || !kbCfg.enabled) {
      const line = t("pp.kbWriteFailed", { error: "kb-disabled" });
      meta.kbResult = line;
      saveMeta();
      bits.push(line);
      return;
    }
    try {
      const kbRes = await recordReleaseNote(kbCfg.path, deps.cmd, {
        taskKey: row.task_key,
        sha7: (row.published_sha ?? row.head_sha ?? "").slice(0, 7),
        targetBranch: row.target_branch,
        note: row.kb_note,
        now: deps.now,
        t: deps.t,
      });
      const line = kbRes.synced
        ? t("pp.kbSuccess", { file: kbRes.file })
        : t("pp.kbSyncFailed", { error: kbRes.syncError ?? "sync failed" });
      meta.kbResult = line;
      saveMeta();
      bits.push(line);
    } catch (e) {
      deps.log?.warn?.(`orchestrator: postPublish KB failed: ${message(e)}`);
      const line = t("pp.kbWriteFailed", { error: message(e) });
      meta.kbResult = line;
      saveMeta();
      bits.push(line);
    }
  };

  // §18.5 (ревью заход 4): ранние выходы смотрят журнал группы — пока
  // команда выкладки запущена, итог не отдаётся и замок держится даже
  // при сломанной/убранной настройке; ждущие queued переводятся в
  // skipped, чтобы pump их не запустил после ушедшего итога.
  const earlyDone = async (
    summary: string | null = null,
  ): Promise<PostPublishResult> => {
    const rows = deps.store.commandRunsByGroup(groupKey);
    if (rows.some((r) => r.status === "running")) return pending;
    const at = deps.now?.() ?? Date.now();
    for (const r of rows) {
      if (r.status === "queued") {
        deps.store.skipQueuedCommandRun(r.id, PP_REASON.skippedSetting, at);
      }
    }
    const bits: string[] = summary ? [summary] : [];
    await runKb(bits);
    return done(bits.length ? (summary ? bits.join("; ") : `postPublish: ${bits.join("; ")}`) : null);
  };
  const cfg = deps.loadReleaseConfig().config;
  if (!cfg) return await earlyDone();
  const fail = async (msg: string): Promise<PostPublishResult> =>
    await earlyDone(`postPublish: ${msg}`);
  // §6 (r8) п.6: записанный проект настройки; у pre-r8 записей после
  // публикации postPublish пропускается с причиной — публикация валидна.
  let projectId: string;
  try {
    projectId =
      row.settings_project_id ??
      (await settingsProjectId(
        deps,
        row.repo_path,
        row.project_id,
        cfg,
      ));
  } catch (e) {
    deps.log?.warn?.(
      `orchestrator: postPublish settings project: ${message(e)}`,
    );
    return await fail(t("pp.noProject"));
  }
  const project = resolveProject(cfg, projectId);
  const pp = project.postPublish;
  const want = event === "pr.merged" ? "merged" : "published";
  if (!pp || (pp.on !== want && !opts?.force)) return await earlyDone();
  // §2 п.2: у переходной записи рабочий корень подтверждаем по доступной
  // копии `repo_path`; не вышло — отказ `rel.repoRootUnconfirmed`, прежний
  // `repo_root` не попадает ни в `ORCH_REPO_DIR`, ни в `cwd`, копия не
  // трогается.
  let mainDir: string;
  if (isLegacyReleaseRow(row)) {
    const verified = await legacyReleaseWorkRoot(deps, row);
    if (!verified) {
      return await fail(t("rel.repoRootUnconfirmed", { path: row.repo_path }));
    }
    mainDir = verified;
  } else {
    mainDir =
      row.repo_root ??
      (await realpath(row.repo_path).catch(() => row.repo_path));
  }
  const pushedBranch =
    row.target_action === "push"
      ? row.target_branch
      : (row.publish_branch ?? row.branch);
  const cmdEnv = {
    ORCH_EVENT: event,
    ORCH_TASK: row.task_key,
    ORCH_SHA:
      (event === "pr.merged" ? row.pr_merge_sha : row.published_sha) ??
      row.published_sha ??
      row.head_sha ??
      "",
    ORCH_BRANCH: pushedBranch,
    ORCH_TARGET: row.target_branch,
    ORCH_REPO_DIR: mainDir,
  };
  const specOf = (c: ResolvedPostPublishCommand, cwd: string) => ({
    source: "postPublish",
    runKey: `${groupKey}:${c.name}`,
    groupKey,
    name: c.name,
    // §24.1 п.7.2: сборки postPublish — пониженный приоритет CPU,
    // чтобы компиляция не вытесняла серверный процесс BB.
    argv: c.argv[0] === "nice" ? c.argv : ["nice", "-n", "10", ...c.argv],
    cwd,
    env: cmdEnv,
    timeoutSec: c.timeoutSec ?? project.timing.commandTimeoutSec,
  });
  // §18.2: cwd без значения — checkout, если он настроен, иначе
  // каталог репозитория; относительный путь — от каталога репозитория
  // (не от cwd процесса bb).
  const cmdCwd = (c: ResolvedPostPublishCommand): string => {
    if (c.cwd === "checkout") return pp.checkout ?? mainDir;
    if (c.cwd === undefined) return pp.checkout ?? mainDir;
    return isAbsolute(c.cwd) ? c.cwd : join(mainDir, c.cwd);
  };

  // §18.5 (заход 3 Б2): срок — только на ожидание. Пока у выкладки
  // есть running команда — итог не отдаётся и замок держится (её
  // ограничивает свой timeoutSec); счётчик ожидания обнуляется.
  const groupRuns = deps.store.commandRunsByGroup(groupKey);
  const waitMs =
    (project.timing.postPublishWaitMinutes ??
      POSTPUBLISH_MAX_MS / 60_000) * 60_000;
  if (groupRuns.some((r) => r.status === "running")) {
    if (meta.waitSince !== undefined) {
      delete meta.waitSince;
      saveMeta();
    }
  } else {
    meta.waitSince ??= now;
    if (now - meta.waitSince >= waitMs) {
      const waiting =
        pp.checkout && !inst.postPublishLocks.has(row.id)
          ? PP_REASON.waitLock
          : groupRuns.some((r) => r.status === "queued")
            ? PP_REASON.waitQueue
            : PP_REASON.waitFinish;
      // Уже сделанное не теряем: итог копии и завершённые команды идут
      // в строку рядом с «не дождались <чего>» (заход 4, ревью).
      const bits: string[] = [];
      if (pp.checkout) {
        bits.push(
          meta.copy ? t("pp.copyUpdated") : t("pp.copyNotUpdated"),
        );
      }
      for (const c of pp.commands) {
        const r = deps.store.commandRunByKey(`${groupKey}:${c.name}`);
        if (r && r.status !== "queued" && r.status !== "running") {
          bits.push(commandRunBit(t, c.name, r));
        }
      }
      for (const c of pp.commands) {
        deps.store.markCommandRunSkipped(
          specOf(c, cmdCwd(c)),
          PP_REASON.notWaited(waiting),
          now,
        );
      }
      await releasePostPublishLock(inst, row.id);
      return fail(
        [...bits, ppReasonText(t, PP_REASON.notWaited(waiting))].join("; "),
      );
    }
    saveMeta();
  }

  // ── копия: тот же репозиторий → ветка → замок → fetch → base → ff ──
  let copyOk = false;
  let copyErr: string | null = null;
  let newHead = "";
  let copyChanged: string[] = [];
  const co = pp.checkout;
  const gitOut = async (args: string[]) =>
    (
      await deps.cmd.run("git", ["-C", co!, ...args], {
        timeoutMs: 120_000,
      })
    ).stdout.trim();
  const coGit: MergeGit = (args, opts) =>
    deps.cmd
      .run("git", ["-C", co!, ...args], {
        timeoutMs: opts?.timeoutMs ?? 120_000,
      })
      .then((r) => ({
        exitCode: r.exitCode,
        stdout: r.stdout,
        stderr: r.stderr,
      }));
  // §18.5: замок копии держится весь postPublish — и по командам в
  // полёте (их cwd по умолчанию — копия), и по перезагрузке. Мапа
  // in-memory: после рестарта замок перевооружается, протухший замок
  // умершего экземпляра ломается по владельцу (PLUG-245 Б2).
  let ppLockPath = "";
  const ppLockOwner = inst.instanceId;
  const ensureCopyLock = async (): Promise<boolean> => {
    if (!co || inst.postPublishLocks.has(row.id)) return true;
    // §18.5: флаг «остановлен» — идущий такт новых замков не берёт.
    if (deps.commandRunner?.isStopped?.()) return false;
    // §24.1 п.2–3: живая копия опознаётся по маркеру/реестру (любой
    // путь, не только ~/.bb/plugin-live); её замок — вне защищённой
    // .git, общий с live-checkout setup; пока идёт миграция — ждём.
    const isLive = isLiveCheckoutPath(co, deps.hooksDir());
    if (isLive && isLiveCheckoutMigrating(deps.store, row.repo_path)) {
      return false;
    }
    const gitDir = await gitOut(["rev-parse", "--absolute-git-dir"]).catch(
      () => "",
    );
    const lockPath = isLive
      ? liveCopyLockPath(co)
      : join(gitDir || join(co, ".git"), MERGE_LOCK_NAME);
    ppLockPath = lockPath;
    try {
      const release = await acquireCopyLock(coGit, co, lockPath, {
        owner: ppLockOwner,
        label: "обновление живой копии",
        instanceState: inst,
        store: deps.store,
        gitDir: gitDir || join(co, ".git"),
        now: deps.now,
        t,
      });
      // §18.5 (заход 4): stop мог прийти, пока ждали acquire — такой
      // замок не числится в карте и не снимется stopAll, отпускаем сразу.
      if (deps.commandRunner?.isStopped?.()) {
        release();
        return false;
      }
      // Конец postPublish (все команды с cwd: checkout отработали) —
      // живая копия целиком снова «только чтение».
      const combinedRelease = async () => {
        try {
          if (isLive && lockOwnedBy(lockPath, ppLockOwner)) {
            await chmodRecursive(co, false);
          }
        } catch {}
        release();
      };
      inst.postPublishLocks.set(row.id, combinedRelease);
      return true;
    } catch (e) {
      if (isPluginDisposedError(e)) throw e;
      // §6 r11 / §48.3 п.8: копия занята или ворота закрыты — такт уходит, команды ждут.
      deps.log?.warn?.(
        `orchestrator: postPublish lock ${row.task_key}: ${message(e)}`,
      );
      return false;
    }
  };
  if (co) {
    if (meta.copy) {
      // ff уже сделан прошлым тактом — поздний сбой fetch его не
      // отменяет и повторного прогона нет (ревью: fetch/ff/diff каждые
      // 5 с, пока команды в полёте).
      copyOk = true;
      newHead = meta.copy.head;
      copyChanged = meta.copy.changed;
    } else {
      // §6 r11: сначала «тот же репозиторий» — замок чужой копии не
      // берём (ревью: замок до проверки origin).
      const coOriginRaw = await gitOut(["remote", "get-url", "origin"]).catch(
        () => "",
      );
      const repoOriginRaw = await git(
        deps,
        row.repo_path,
        ["remote", "get-url", "origin"],
        { allowFail: true },
      );
      const coNorm = normalizeGitRemoteUrl(coOriginRaw);
      const repoNorm = normalizeGitRemoteUrl(repoOriginRaw);
      const sameRepo =
        coNorm != null && repoNorm != null
          ? coNorm === repoNorm
          : (coOriginRaw !== "" && coOriginRaw === repoOriginRaw) ||
            (coNorm == null &&
              repoNorm == null &&
              (await realpath(coOriginRaw).catch(() => coOriginRaw)) ===
                (await realpath(repoOriginRaw).catch(() => repoOriginRaw)));
      if (!sameRepo) {
        copyErr = t("pp.otherRepo");
      } else {
        const curBranch = await gitOut([
          "symbolic-ref",
          "--short",
          "-q",
          "HEAD",
        ]).catch(() => "");
        // §22.3: проверки копии до `ff` — по порядку (1) не на целевой
        // ветке или detached, (2) целевая разошлась с origin, (3) грязная
        // (правки в отслеживаемых + неотслеживаемые, пересекающиеся со
        // входящим диффом). Отказ — понятной строкой без сырого вывода
        // git (он уходит только в журнал), перезагрузки не выполняются.
        if (curBranch !== pp.branch) {
          copyErr = t("pp.copyWrongState", {
            where: curBranch === "" ? t("pp.detached") : curBranch,
            target: pp.branch,
          });
        } else {
          // §18.5: команды с cwd:checkout держат замок на копию весь
          // postPublish. Владелец — экземпляр плагина (не pid), состояние
          // branch/head не записывается: протухший замок умершего
          // экземпляра ломается без restoreCopy (PLUG-245 Б2).
          if (!(await ensureCopyLock())) return pending;
          let base = meta.base;
          if (!base) {
            base = await gitOut(["rev-parse", "HEAD"]).catch(() => "");
            if (base) {
              meta.base = base;
              saveMeta();
            }
          }
          const isLive = isLiveCheckoutPath(co, deps.hooksDir());
          let liveTokenVal: string | null = null;
          if (isLive) {
            // §24.1 п.7.4: под тем же замком — разовая миграция u+w
            // node_modules при старом маркере, строго до сборки;
            // schemaVersion >= 2 или отсутствие маркера — no-op.
            await migrateLiveCopyNodeModules(co);
            // §24.1 п.3: одноразовый токен этой копии + временная запись
            // (кроме node_modules — они остаются записываемыми после
            // миграции, п.7.3).
            liveTokenVal = issueLiveToken(co, 300_000);
            await chmodRecursive(co, true);
          }
          const liveEnv = liveTokenVal
            ? { ORCH_LIVE_TOKEN: liveTokenVal }
            : undefined;
          try {
            const fetchRes = await deps.cmd.run(
              "git",
              ["-C", co, "fetch", "origin"],
              { timeoutMs: LIVE_TIMEOUTS.fetchMs, ...(liveEnv ? { env: liveEnv } : {}) },
            );
            // §22.3: инфраструктурный сбой (fetch/ff) — понятная строка,
            // сырой вывод git — только в журнал плагина.
            const copyInfraFailed = (
              cmdline: string,
              res: { stdout: string; stderr: string },
            ) => {
              deps.log?.warn?.(
                `orchestrator: postPublish ${cmdline} ${row.task_key}: ` +
                  (res.stderr || res.stdout || "").trim().slice(0, 2000),
              );
              copyErr = t("pp.copyUpdateFailed");
            };
            if (fetchRes.exitCode !== 0) {
              copyInfraFailed("fetch", fetchRes);
            } else {
              const origin = `origin/${row.target_branch}`;
              // (2) целевая ветка разошлась с origin — локальные коммиты,
              // которых в удалённой цели нет.
              const ahead = Number(
                await gitOut(["rev-list", "--count", `${origin}..HEAD`]).catch(
                  () => "",
                ),
              );
              if (ahead > 0) {
                copyErr = t("pp.copyDiverged", {
                  n: ahead,
                  target: row.target_branch,
                });
              } else {
                // Входящий дифф вычисляется один раз сразу после проверки (2),
                // до шага (2.5), и служит и сбросу артефактов, и проверке
                // `untrackedOverlap` (§22.3 шаг (2.5) п.2, r34.51).
                const incomingRes = await deps.cmd
                  .run(
                    "git",
                    ["-C", co, "diff", "--name-only", `HEAD..${origin}`],
                    {
                      timeoutMs: 120_000,
                      ...(liveEnv ? { env: liveEnv } : {}),
                    },
                  )
                  .catch(() => ({ exitCode: 1, stdout: "", stderr: "" }));
                const incomingOk = incomingRes.exitCode === 0;
                const incoming = new Set(
                  incomingOk
                    ? incomingRes.stdout.trim().split("\n").filter(Boolean)
                    : [],
                );
                // (2.5) §22.3 шаг (2.5) (r34.51, PLUG-525, ADR-0077) и
                // §24.1 п.5/п.7.5: точечный сброс отслеживаемых артефактов
                // сборки (`**/dist/**`, `**/build-info.json`) до проверки (3).
                if (isLive) {
                  const modified = (
                    await gitOut(["diff", "--name-only", "HEAD"]).catch(
                      () => "",
                    )
                  )
                    .split("\n")
                    .filter(Boolean);
                  const artifacts = modified.filter(isBuildArtifactPath);
                  if (artifacts.length) {
                    deps.log?.info?.(
                      `orchestrator: postPublish ${row.task_key}: сброс артефактов сборки (${artifacts.length}): ${artifacts.join(", ")}`,
                    );
                    await deps.cmd.run(
                      "git",
                      [
                        "-C",
                        co,
                        "restore",
                        "--source=HEAD",
                        "--staged",
                        "--worktree",
                        "--",
                        ...artifacts,
                      ],
                      { timeoutMs: 60_000, ...(liveEnv ? { env: liveEnv } : {}) },
                    );
                  }
                } else if (incomingOk && incoming.size > 0) {
                  const modified = (
                    await gitOut(["diff", "--name-only", "HEAD"]).catch(
                      () => "",
                    )
                  )
                    .split("\n")
                    .filter(Boolean);
                  const overlappingArtifacts = modified.filter(
                    (p) => isBuildArtifactPath(p) && incoming.has(p),
                  );
                  if (overlappingArtifacts.length) {
                    deps.log?.info?.(
                      `orchestrator: postPublish ${row.task_key}: сброс артефактов сборки (${overlappingArtifacts.length}): ${overlappingArtifacts.join(", ")}`,
                    );
                    await deps.cmd.run(
                      "git",
                      [
                        "-C",
                        co,
                        "restore",
                        "--source=HEAD",
                        "--staged",
                        "--worktree",
                        "--",
                        ...overlappingArtifacts,
                      ],
                      { timeoutMs: 60_000 },
                    );
                  }
                }
                // (3) грязная: правки в отслеживаемых файлах или
                // неотслеживаемые файлы, пересекающиеся с входящим диффом
                // `HEAD..origin/<цель>` (прочие untracked не мешают).
                // Разбираем сырой stdout без `.trim()` по всему выводу,
                // чтобы не съесть ведущий пробел статуса первой строки ` M <path>`.
                const trackedStatusRes = await deps.cmd
                  .run("git", ["-C", co, "status", "--porcelain", "-uno"], {
                    timeoutMs: 120_000,
                    ...(liveEnv ? { env: liveEnv } : {}),
                  })
                  .catch(() => ({ exitCode: 1, stdout: "", stderr: "" }));
                const trackedLines = trackedStatusRes.stdout
                  .replace(/[\r\n]+$/, "")
                  .split(/\r?\n/)
                  .filter(Boolean);
                const trackedDirty = isLive
                  ? trackedLines.length
                  : trackedLines.filter((line) => {
                      if (!incomingOk) return true;
                      if (!line.startsWith(" M ")) return true;
                      const rawPath = line.slice(3);
                      if (rawPath.startsWith('"') || rawPath.endsWith('"')) {
                        return true;
                      }
                      if (!isBuildArtifactPath(rawPath)) return true;
                      if (incoming.has(rawPath)) return true;
                      return false;
                    }).length;
                const untrackedOverlap = (
                  await gitOut(["status", "--porcelain"]).catch(() => "")
                )
                  .split("\n")
                  .filter((l) => l.startsWith("?? "))
                  .map((l) => l.slice(3).trim().replace(/^"|"$/g, ""))
                  .filter(
                    (f) =>
                      incoming.has(f) ||
                      // `?? foo/` is an untracked DIRECTORY; an untracked
                      // FILE `foo` also overlaps `foo/bar.ts` — a checked-
                      // out `foo/bar.ts` cannot coexist with it.
                      [...incoming].some((p) =>
                        p.startsWith(f.endsWith("/") ? f : `${f}/`),
                      ),
                  ).length;
                const dirtyN = trackedDirty + untrackedOverlap;
                if (dirtyN > 0) {
                  copyErr = t("pp.copyDirty", { n: dirtyN });
                } else {
                  if (ppLockPath) assertLockOwned(ppLockPath, ppLockOwner, t);
                  const ffRes = await deps.cmd.run(
                    "git",
                    ["-C", co, "merge", "--ff-only", origin],
                    { timeoutMs: 120_000, ...(liveEnv ? { env: liveEnv } : {}) },
                  );
                  if (ffRes.exitCode !== 0) {
                    copyInfraFailed("ff", ffRes);
                  } else {
                    copyOk = true;
                    newHead = await gitOut(["rev-parse", "HEAD"]).catch(
                      () => "",
                    );
                    copyChanged = base
                      ? (
                          await gitOut([
                            "diff",
                            "--name-only",
                            `${base}..${newHead}`,
                          ]).catch(() => "")
                        )
                          .split("\n")
                          .filter(Boolean)
                      : [];
                    meta.copy = { head: newHead, changed: copyChanged };
                    saveMeta();
                  }
                }
              }
            }
          } finally {
            if (isLive) {
              // §24.1 п.3: окно записи — ff + сборка под замком цели.
              // Ссылки и объекты — «только чтение» сразу после ff; дерево
              // записываемо для сборки (dist/, node_modules/) и снова
              // «только чтение» в конце postPublish — и при ошибке сборки.
              // Без маркера `.bb-live-checkout` права не трогаются.
              if (liveTokenVal) revokeLiveToken(co, liveTokenVal);
              const coCommon = await gitOut([
                "rev-parse",
                "--path-format=absolute",
                "--git-common-dir",
              ]).catch(() => "");
              await chmodRecursive(coCommon || join(co, ".git"), false);
              if (!copyOk) {
                // §24.1 п.5: при непрошедшем ff (copyDiverged/copyDirty/
                // сбой fetch или ff) рабочее дерево немедленно в ro.
                await chmodRecursive(co, false);
              }
            }
          }
        }
      }
    }
  }

  // ── постановка команд: следующая — только после итога предыдущей ──
  // (PLUG-245 Б1: очередь всех сразу обгоняла stopOnFail между тактами
  // и после рестарта; журнал run_key остаётся идемпотентным).
  const pubPaths =
    meta.pub !== undefined
      ? meta.pub
      : await publishedChangedPaths(deps, row, mainDir);
  if (meta.pub === undefined) {
    meta.pub = pubPaths;
    saveMeta();
  }
  // §18.2: stopOnFail — исход «не ok» обязательной команды пропускает
  // все поздние; «не прошла <имя>» — по имени остановившей. Пропуск по
  // `when` («нет изменений») — не сбой и цепочку не останавливает.
  const SKIP_WHEN = PP_REASON.skipWhen;
  const stopsChain = (status: string, tail: string | null): boolean =>
    status !== "ok" && !(status === "skipped" && tail === SKIP_WHEN);
  let stopper: string | null = null;
  let earlierInFlight = false;
  for (const c of pp.commands) {
    const runKey = `${groupKey}:${c.name}`;
    const r = deps.store.commandRunByKey(runKey);
    if (r && r.status !== "queued" && r.status !== "running") {
      if (
        stopper === null &&
        c.stopOnFail &&
        stopsChain(r.status, r.output_tail)
      ) {
        stopper = c.name;
      }
      continue;
    }
    if (stopper !== null) {
      deps.store.markCommandRunSkipped(
        specOf(c, cmdCwd(c)),
        PP_REASON.stoppedBy(stopper),
        now,
      );
      continue;
    }
    if (earlierInFlight) continue; // ждёт итога предыдущей — не ставим
    if (r) {
      earlierInFlight = true;
      continue;
    }
    let reason: string | null = null;
    // §6 r11 (заход 3 Б3): «копия не обновлена» — по ФАКТИЧЕСКОМУ cwd:
    // явный "checkout" или cwd по умолчанию при заданном checkout
    // (иначе команда выполнилась бы в необновлённой/чужой копии).
    if (c.cwd === "checkout" && !co) {
      reason = PP_REASON.noCheckout;
    } else if (
      co &&
      !copyOk &&
      (c.cwd === "checkout" || c.cwd === undefined)
    ) {
      reason = PP_REASON.copyNotUpdated;
    }
    if (
      !reason &&
      c.when?.length &&
      pubPaths !== null &&
      !c.when.some((w) => pubPaths.some((p) => globMatch(w, p)))
    ) {
      reason = SKIP_WHEN;
    }
    if (reason) {
      deps.store.markCommandRunSkipped(specOf(c, cmdCwd(c)), reason, now);
      if (c.stopOnFail && reason !== SKIP_WHEN) stopper = c.name;
    } else {
      deps.store.enqueueCommandRun(specOf(c, cmdCwd(c)), now);
      earlierInFlight = true;
    }
  }
  const rowsByCmd = pp.commands.map(
    (c) => [c, deps.store.commandRunByKey(`${groupKey}:${c.name}`)] as const,
  );
  if (
    rowsByCmd.some(
      ([, r]) => !r || r.status === "queued" || r.status === "running",
    )
  ) {
    // Команды в полёте — замок копии держим и после рестарта (их cwd по
    // умолчанию — копия); занят merge — ждём следующего такта.
    if (!(await ensureCopyLock())) return pending;
    await deps.commandRunner?.pump();
    return pending;
  }
  // §24.1 п.5: окно записи дерева закрывается строго сразу после
  // завершения команд сборки — до перезагрузок и записи в KB (им
  // «только чтение» не мешает). Замок держится до конца postPublish.
  if (co && copyOk && isLiveCheckoutPath(co, deps.hooksDir())) {
    await chmodRecursive(co, false).catch(() => undefined);
  }
  const bits: string[] = [];
  if (co) {
    bits.push(
      copyOk ? t("pp.copyUpdated") : (copyErr ?? t("pp.copyNotUpdated")),
    );
  }
  for (const [c, r] of rowsByCmd) {
    if (!r) continue;
    bits.push(commandRunBit(t, c.name, r));
  }

  // ── перезагрузка плагинов (r11: любая раскладка, по реестру) ──
  let selfReload: { rootDir: string; expectedSha: string } | null = null;
  const appPlugins: string[] = [];
  if (co && copyOk && !stopper) {
    // Перезагрузка — под тем же замком копии, что и ff (§18.5).
    if (!(await ensureCopyLock())) return pending;
    if (!pp.reloadPlugins) {
      bits.push(t("pp.reloadDisabled"));
    } else {
      const installsDepsOk = rowsByCmd.some(
        ([c, r]) => c.installsDeps && r?.status === "ok",
      );
      const list = await runJson<unknown>(deps.bbCli, [
        "plugin",
        "list",
        "--json",
      ]).catch(() => null);
      const entries = (Array.isArray(list)
        ? list
        : ((list as { plugins?: unknown[] })?.plugins ?? [])) as {
        id?: string;
        name?: string;
        rootDir?: string;
        dir?: string;
        path?: string;
      }[];
      let providersByPlugin: Map<string, Set<string>> | null | undefined;
      const providerIdsOf = async (
        id: string,
      ): Promise<Set<string> | null> => {
        if (providersByPlugin === undefined) {
          providersByPlugin = null;
          const pl = await runJson<unknown>(deps.bbCli, [
            "provider",
            "list",
            "--json",
          ]).catch(() => null);
          if (pl != null) {
            providersByPlugin = new Map();
            const ps = (Array.isArray(pl)
              ? pl
              : ((pl as { providers?: unknown[] })?.providers ?? [])) as {
              id?: string;
              pluginId?: string;
            }[];
            for (const p of ps) {
              if (!p.id || !p.pluginId) continue;
              const bucket =
                providersByPlugin.get(p.pluginId) ?? new Set<string>();
              bucket.add(p.id);
              providersByPlugin.set(p.pluginId, bucket);
            }
          }
        }
        if (providersByPlugin == null) return null;
        return providersByPlugin.get(id) ?? new Set();
      };
      const coReal = await realpath(co).catch(() => co);
      const running = deps.store.listByStatuses(ACTIVE_STATUSES);
      const reloaded: string[] = [];
      const skipped: string[] = [];
      // §6 r11: кандидат — плагин, чей rootDir лежит внутри копии и у
      // которого есть изменённые файлы base..HEAD под ним. Корень копии
      // = rootDir → любой diff триггерит. Пути вне rootDir — молча.
      for (const e of entries) {
        const id = e.id;
        const root = e.rootDir ?? e.dir ?? e.path;
        if (!id || !root) continue;
        const rootReal = await realpath(root).catch(() => root);
        const rel = relative(coReal, rootReal);
        if (rel.startsWith("..") || isAbsolute(rel)) continue;
        const prefix = rel === "" ? "" : `${rel}/`;
        const touched = copyChanged.filter(
          (p) => prefix === "" || p.startsWith(prefix),
        );
        if (!touched.length) continue;
        // Манифест зависимостей строго в rootDir плагина или в корне
        // копии — вложенные package.json (фикстуры) не считаются.
        const depsTouched =
          touched.some((p) =>
            LOCKFILE_NAMES.has(p.slice(prefix.length)),
          ) ||
          copyChanged.some(
            (p) => !p.includes("/") && LOCKFILE_NAMES.has(p),
          );
        if (depsTouched && !installsDepsOk) {
          skipped.push(
            t("pp.depsChanged", { id }),
          );
          continue;
        }
        const pids = await providerIdsOf(id);
        if (pids == null) {
          skipped.push(
            t("pp.registryUnread", { id }),
          );
          continue;
        }
        if (pids.size > 0 && running.some((d) => pids.has(d.provider))) {
          skipped.push(t("pp.turnsRunning", { id }));
          continue;
        }
        if (id === "orchestrator") {
          // §48.3 п.1: прежний пропуск pp.cmdsRunning отменён — самоперезагрузка
          // всегда ставится в ожидание и сама дождётся свободного окна.
          selfReload = { rootDir: rootReal, expectedSha: newHead };
          // §22.4: the orchestrator itself may carry an interface — a
          // self-reload still needs the reload-page tail.
          if (await pluginHasApp(rootReal)) appPlugins.push(id);
          continue;
        }
        const r = await deps.bbCli.run(["plugin", "reload", id]);
        if (r.exitCode !== 0) {
          skipped.push(
            t("pp.reloadFailed", {
              id,
              err: (r.stderr || r.stdout || "").trim().slice(0, 120),
            }),
          );
        } else {
          reloaded.push(id);
          // §22.4: a plugin with an interface (plugin.json `app`, or
          // the file it points to) — the browser keeps the old build,
          // so the outcome line ends with the reload-page tail.
          if (await pluginHasApp(rootReal)) appPlugins.push(id);
        }
      }
      if (reloaded.length) {
        bits.push(t("pp.reloaded", { list: reloaded.join(", ") }));
      }
      if (skipped.length) {
        bits.push(t("pp.skipped", { list: skipped.join(", ") }));
      }
      if (!reloaded.length && !skipped.length && !selfReload) {
        bits.push(t("pp.noChanges"));
      }
    }
  }

  // (r11.7, orchestrator §26.6, ADR-0028) KB release notes auto-recording:
  await runKb(bits);

  // §22.4: the tail goes LAST — «обнови страницу BB…: <id>, <id>»
  // only when at least one reloaded plugin carries an interface.
  // It is placed strictly at the end after all other postPublish bits,
  // including KB release notes.
  if (appPlugins.length) {
    bits.push(t("pp.reloadPage", { list: appPlugins.join(", ") }));
  }

  if (co && isLiveCheckoutPath(co) && (!ppLockPath || lockOwnedBy(ppLockPath, ppLockOwner))) {
    try {
      await chmodRecursive(co, false);
    } catch {}
  }
  await releasePostPublishLock(inst, row.id);
  if (!bits.length) return { done: true, summary: null, selfReload };
  return {
    done: true,
    summary: `postPublish: ${bits.join("; ")}`,
    selfReload,
  };
}

/** §22.4: has the plugin an interface — its manifest (`plugin.json`
 * first, `package.json` `bb.app` for repo checkouts) declares a
 * nonempty `app` field, OR the file that field points to exists in
 * the plugin root. A declared-but-not-yet-built `app` still counts —
 * the browser keeps the old build either way. */
async function pluginHasApp(rootDir: string): Promise<boolean> {
  for (const name of ["plugin.json", "package.json"]) {
    let manifest: { app?: unknown; bb?: { app?: unknown } };
    try {
      const parsed: unknown = JSON.parse(
        readFileSync(join(rootDir, name), "utf8"),
      );
      if (!parsed || typeof parsed !== "object") continue;
      manifest = parsed as typeof manifest;
    } catch {
      continue;
    }
    const app = manifest.app ?? manifest.bb?.app;
    if (typeof app === "string" ? app.trim().length > 0 : Boolean(app))
      return true;
  }
  return false;
}

// ── Самоперезагрузка orchestrator (§48.3, r34.72, PLUG-595) ───────────

export const SELF_RELOAD_PENDING_PREFIX = "selfreload_pending:";
export const SELF_RELOAD_RUN_KEY = "selfreload_run";
const SELF_RELOAD_RUN_TIMEOUT_MS = 11 * 60_000;
const SELF_RELOAD_RETRY_DELAY_MS = 60_000;
const SELF_RELOAD_MAX_ATTEMPTS = 3;

export interface SelfReloadPending {
  rootDir: string;
  expectedSha: string;
  instanceId: string | null;
  createdAt: number;
  targetKind: "published" | "pr";
  line: string;
  announced: boolean;
  deferred: boolean;
  warnedAt: number | null;
}

export interface SelfReloadRun {
  runId: string | null;
  instanceId: string;
  startedAt: number | null;
  claimedAt: number | null;
  attempts: number;
  nextAt: number;
  failKind: "reload" | "create" | null;
  lastError: string | null;
}

export interface SelfReloadBlockers {
  blocked: boolean;
  labels: string[];
  formatted: string;
}

/**
 * §48.3 п.1: проверяет, мешает ли что-то самоперезагрузке orchestrator, и
 * возвращает человекочитаемые подписи без путей (повторы убраны, >5 → «и ещё N»).
 */
export function selfReloadBlockers(
  deps: Pick<ReleaseDeps, "store" | "instanceState" | "instanceId" | "t">,
): SelfReloadBlockers {
  const t = deps.t ?? T_RU;
  const inst = instOf(deps);
  const isEn = t.lang === "en";
  const labels: string[] = [];
  const seen = new Set<string>();
  const add = (label: string) => {
    const clean = label.trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    labels.push(clean);
  };

  // 1. Активные выкладки любого проекта
  for (const r of deps.store.releasesByStatuses(["auditing", "publishing"])) {
    add(r.task_key);
  }

  // 2. Завершение опубликованных выкладок в памяти экземпляра (§48.3 п.1а)
  const finishingIds = new Set<number>();
  for (const [id, entry] of inst.finishingReleases.entries()) {
    finishingIds.add(id);
    add(
      isEn
        ? `finishing release ${entry.taskKey}`
        : `завершение выкладки ${entry.taskKey}`,
    );
  }

  // 2а. Уборка копий после итога, идущая и в очереди (release r11.39 п.3)
  for (const entry of inst.cleaningReleases.values()) {
    add(
      isEn
        ? `copy cleanup ${entry.taskKey}`
        : `уборка копий ${entry.taskKey}`,
    );
  }

  // 3. Running command_runs с любым source (check, postPublish, hook)
  for (const cr of deps.store.runningCommandRuns()) {
    if (cr.source === "hook") {
      add(isEn ? `hook ${cr.name}` : `хук ${cr.name}`);
      continue;
    }
    const m = /^(\d+):/.exec(cr.run_key);
    if (m) {
      const rid = Number(m[1]);
      if (finishingIds.has(rid)) continue;
      const rel = deps.store.getRelease(rid);
      if (rel) {
        add(rel.task_key);
        continue;
      }
    }
    add(cr.name);
  }

  // 4. Занятые замки копий этого экземпляра (включая снятие протухших и восстановление)
  for (const entry of inst.heldCopyLocks.values()) {
    add(entry.label);
  }

  const formatted =
    labels.length <= 5
      ? labels.join(", ")
      : `${labels.slice(0, 5).join(", ")} ${
          isEn
            ? `and ${labels.length - 5} more`
            : `и ещё ${labels.length - 5}`
        }`;
  return { blocked: labels.length > 0, labels, formatted };
}

function readSelfReloadRun(store: DelegationStore): SelfReloadRun | null {
  const raw = store.metaGet(SELF_RELOAD_RUN_KEY);
  if (!raw) return null;
  try {
    const p = JSON.parse(raw) as Partial<SelfReloadRun>;
    if (!p || typeof p !== "object" || typeof p.instanceId !== "string") {
      return null;
    }
    return {
      runId: typeof p.runId === "string" ? p.runId : null,
      instanceId: p.instanceId,
      startedAt: typeof p.startedAt === "number" ? p.startedAt : null,
      claimedAt: typeof p.claimedAt === "number" ? p.claimedAt : null,
      attempts: typeof p.attempts === "number" ? p.attempts : 0,
      nextAt: typeof p.nextAt === "number" ? p.nextAt : 0,
      failKind:
        p.failKind === "reload" || p.failKind === "create" ? p.failKind : null,
      lastError: typeof p.lastError === "string" ? p.lastError : null,
    };
  } catch {
    return null;
  }
}

function writeSelfReloadRun(store: DelegationStore, run: SelfReloadRun): void {
  store.metaSet(SELF_RELOAD_RUN_KEY, JSON.stringify(run));
}

function parseSelfReloadMarker(
  store: DelegationStore,
  id: number,
  raw: string,
): SelfReloadPending {
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("marker is not an object");
  }
  const m = parsed as Partial<SelfReloadPending>;
  if (
    typeof m.rootDir !== "string" ||
    !m.rootDir ||
    typeof m.expectedSha !== "string" ||
    !m.expectedSha ||
    (m.instanceId !== null && typeof m.instanceId !== "string") ||
    typeof m.createdAt !== "number" ||
    !Number.isFinite(m.createdAt) ||
    (m.targetKind !== "published" && m.targetKind !== "pr")
  ) {
    throw new Error("marker fields invalid");
  }
  // §48.3 п.7: метка старого формата (без line) читается с line = notice_text, announced = false.
  const line =
    typeof m.line === "string"
      ? m.line
      : (store.getRelease(id)?.notice_text ?? "");
  return {
    rootDir: m.rootDir,
    expectedSha: m.expectedSha,
    instanceId: m.instanceId ?? null,
    createdAt: m.createdAt,
    targetKind: m.targetKind,
    line,
    announced: m.announced === true,
    deferred: m.deferred === true,
    warnedAt: typeof m.warnedAt === "number" ? m.warnedAt : null,
  };
}

function isReleaseDeliveryInFlight(row: ReleaseRow, nowMs: number): boolean {
  return (
    row.notified_at !== null &&
    row.notified_at < 0 &&
    row.notified_at < -(nowMs - 120_000)
  );
}

/** §48.3 п.2: поставить метку самоперезагрузки одной транзакцией со строкой. */
function scheduleSelfReload(
  deps: ReleaseDeps,
  row: ReleaseRow,
  line: string,
  reload: { rootDir: string; expectedSha: string },
  targetKind: "published" | "pr",
  opts?: { transitionPrMerged?: boolean; saveCleanupMark?: () => void },
): void {
  const inst = instOf(deps);
  const nowMs = (deps.now ?? Date.now)();
  const key = SELF_RELOAD_PENDING_PREFIX + row.id;
  const marker: SelfReloadPending = {
    rootDir: reload.rootDir,
    expectedSha: reload.expectedSha,
    instanceId: inst.instanceId,
    createdAt: nowMs,
    targetKind,
    line,
    announced: false,
    deferred: false,
    warnedAt: null,
  };
  deps.store.inTransaction(() => {
    deps.store.setReleaseNotice(row.id, "self-reload-pending", line);
    deps.store.metaSet(key, JSON.stringify(marker));
    deps.store.metaDelete(POSTPUBLISH_META(row.id));
    if (opts?.transitionPrMerged) {
      deps.store.transitionPrState(row.id, ["merging"], "merged");
    }
    opts?.saveCleanupMark?.();
    const existingRun = readSelfReloadRun(deps.store);
    if (existingRun && existingRun.instanceId === inst.instanceId) {
      writeSelfReloadRun(deps.store, {
        ...existingRun,
        attempts: 0,
        nextAt: 0,
        failKind: null,
        lastError: null,
      });
    }
  });
}

function finalizeSelfReloadMarker(
  deps: ReleaseDeps,
  id: number,
  marker: SelfReloadPending,
  outcome: "reloaded" | "failed" | "manual",
  suffix: string,
  nowMs: number,
  deleteRunToo: boolean,
): boolean {
  const t = deps.t ?? T_RU;
  const inst = instOf(deps);
  const key = SELF_RELOAD_PENDING_PREFIX + id;
  const row = deps.store.getRelease(id);
  if (!row) {
    deps.store.inTransaction(() => {
      deps.store.metaDelete(key);
      if (deleteRunToo) deps.store.metaDelete(SELF_RELOAD_RUN_KEY);
    });
    return true;
  }
  if (isReleaseDeliveryInFlight(row, nowMs)) {
    return false;
  }
  const announcementDelivered = marker.announced && row.notice_text === null;
  const baseText = announcementDelivered
    ? t("rel.selfReloadLate", { taskKey: row.task_key })
    : marker.line;
  const finalText = baseText + suffix;
  deps.store.inTransaction(() => {
    deps.store.setReleaseNotice(id, marker.targetKind, finalText);
    deps.store.metaDelete(key);
    deps.store.recordTaskEvent(
      "plugin.self_reload",
      {
        task: row.task_key,
        project: row.settings_project_id ?? row.project_id,
        releaseId: id,
        outcome,
        deferred: marker.deferred,
        waitedMs: Math.max(0, nowMs - marker.createdAt),
        instance: inst.instanceId,
      },
      nowMs,
    );
    if (deleteRunToo) deps.store.metaDelete(SELF_RELOAD_RUN_KEY);
  });
  return true;
}

function listOwnValidMarkers(
  deps: Pick<ReleaseDeps, "store" | "instanceState" | "instanceId">,
): Array<{ id: number; key: string; marker: SelfReloadPending }> {
  const inst = instOf(deps);
  const out: Array<{ id: number; key: string; marker: SelfReloadPending }> = [];
  for (const { key, value } of deps.store.metaListByPrefix(
    SELF_RELOAD_PENDING_PREFIX,
  )) {
    const id = Number(key.slice(SELF_RELOAD_PENDING_PREFIX.length));
    if (!Number.isInteger(id) || id <= 0) continue;
    try {
      const marker = parseSelfReloadMarker(deps.store, id, value);
      if (marker.instanceId === inst.instanceId) {
        out.push({ id, key, marker });
      }
    } catch {
      /* corrupt markers are handled by resolvePendingSelfReloads */
    }
  }
  return out;
}

function announceSelfReloadWait(
  deps: ReleaseDeps,
  entries: Array<{ id: number; key: string; marker: SelfReloadPending }>,
  suffix: string,
  markDeferred: boolean,
): void {
  for (const { id, key, marker } of entries) {
    const row = deps.store.getRelease(id);
    const updatedMarker: SelfReloadPending = {
      ...marker,
      deferred: markDeferred ? true : marker.deferred,
    };
    if (!row || marker.announced || deps.store.isRoleDetached(row.coordinator_thread_id)) {
      if (markDeferred && !marker.deferred) {
        deps.store.metaSet(key, JSON.stringify(updatedMarker));
      }
      continue;
    }
    updatedMarker.announced = true;
    deps.store.inTransaction(() => {
      deps.store.setReleaseNotice(id, marker.targetKind, marker.line + suffix);
      deps.store.metaSet(key, JSON.stringify(updatedMarker));
    });
  }
}

function recordSelfReloadFailure(
  deps: ReleaseDeps,
  failKind: "reload" | "create",
  lastError: string,
  nowMs: number,
): SelfReloadRun {
  const t = deps.t ?? T_RU;
  const inst = instOf(deps);
  inst.openReloadGate();
  deps.commandRunner?.releaseSelfReloadHold?.();
  const prev = readSelfReloadRun(deps.store);
  const attempts =
    (prev && prev.instanceId === inst.instanceId ? prev.attempts : 0) + 1;
  const next: SelfReloadRun = {
    runId: null,
    instanceId: inst.instanceId,
    startedAt: null,
    claimedAt: null,
    attempts,
    nextAt: nowMs + SELF_RELOAD_RETRY_DELAY_MS,
    failKind,
    lastError,
  };
  writeSelfReloadRun(deps.store, next);
  if (attempts < SELF_RELOAD_MAX_ATTEMPTS) {
    const own = listOwnValidMarkers(deps);
    announceSelfReloadWait(
      deps,
      own,
      t("rel.selfReloadRetry", { attempt: attempts }),
      false,
    );
  }
  return next;
}

async function resolveExhaustedSelfReloadMarkers(
  deps: ReleaseDeps,
  ownMarkers: Array<{ id: number; key: string; marker: SelfReloadPending }>,
  run: SelfReloadRun,
  nowMs: number,
): Promise<void> {
  const t = deps.t ?? T_RU;
  let remaining = ownMarkers.length;
  for (const { id, marker } of ownMarkers) {
    let outcome: "failed" | "manual";
    let suffix: string;
    if (run.failKind === "create") {
      outcome = "manual";
      suffix = t("rel.selfReloadManual", {
        error: run.lastError || "automation create failed",
      });
    } else {
      const last = await git(deps, marker.rootDir, ["rev-parse", "HEAD"]).catch(
        () => "?",
      );
      outcome = "failed";
      suffix = t("rel.selfReloadFail", {
        last: last || "?",
        expected: marker.expectedSha,
      });
    }
    const finalized = finalizeSelfReloadMarker(
      deps,
      id,
      marker,
      outcome,
      suffix,
      nowMs,
      remaining === 1,
    );
    if (finalized) remaining -= 1;
  }
}

/** §48.3 п.3: такт насоса — разбор меток самоперезагрузки строго по шагам 1–6. */
async function resolvePendingSelfReloads(deps: ReleaseDeps): Promise<void> {
  const t = deps.t ?? T_RU;
  const inst = instOf(deps);
  const nowMs = (deps.now ?? Date.now)();

  // Шаг 1 (начало): чужой selfreload_run удаляется сразу и безусловно.
  let run = readSelfReloadRun(deps.store);
  if (run && run.instanceId !== inst.instanceId) {
    deps.store.metaDelete(SELF_RELOAD_RUN_KEY);
    run = null;
  }

  const foreignMarkers: Array<{ id: number; key: string; marker: SelfReloadPending }> = [];
  const ownMarkers: Array<{ id: number; key: string; marker: SelfReloadPending }> = [];

  for (const { key, value } of deps.store.metaListByPrefix(
    SELF_RELOAD_PENDING_PREFIX,
  )) {
    const id = Number(key.slice(SELF_RELOAD_PENDING_PREFIX.length));
    try {
      if (!Number.isInteger(id) || id <= 0) {
        throw new Error(`invalid release id in ${key}`);
      }
      const marker = parseSelfReloadMarker(deps.store, id, value);
      if (marker.instanceId === inst.instanceId) {
        ownMarkers.push({ id, key, marker });
      } else {
        foreignMarkers.push({ id, key, marker });
      }
    } catch (error) {
      deps.log?.warn?.(
        `orchestrator: corrupt self-reload marker ${key}: ${message(error)}`,
      );
      deps.store.inTransaction(() => {
        if (Number.isInteger(id) && id > 0) {
          const row = deps.store.getRelease(id);
          if (row?.notice_kind === "self-reload-pending" && row.notice_text != null) {
            deps.store.setReleaseNotice(
              id,
              "published",
              row.notice_text +
                t("rel.selfReloadFail", {
                  last: "?",
                  expected: row.published_sha ?? "?",
                }),
            );
          }
        }
        deps.store.metaDelete(key);
      });
    }
  }

  // Шаг 1 (продолжение): метки чужого экземпляра — разбор по §48.3 п.7.
  for (const { id, key, marker } of foreignMarkers) {
    if (marker.createdAt > inst.bornAt) {
      // Новый код мог в эту загрузку не попасть — переписываем на текущий экземпляр.
      const adopted: SelfReloadPending = {
        ...marker,
        instanceId: inst.instanceId,
      };
      deps.store.metaSet(key, JSON.stringify(adopted));
      ownMarkers.push({ id, key, marker: adopted });
      continue;
    }
    const last = await git(deps, marker.rootDir, ["rev-parse", "HEAD"]).catch(
      () => "?",
    );
    const landed =
      last !== "" &&
      last !== "?" &&
      (last === marker.expectedSha ||
        (await isAncestor(deps, marker.rootDir, marker.expectedSha, last)));
    const outcome = landed ? "reloaded" : "failed";
    const suffix = landed
      ? t("rel.selfReloadOk")
      : t("rel.selfReloadFail", {
          last: last || "?",
          expected: marker.expectedSha,
        });
    finalizeSelfReloadMarker(deps, id, marker, outcome, suffix, nowMs, false);
  }

  // Шаг 2: своих меток нет — оставшийся заход удаляется.
  if (ownMarkers.length === 0) {
    if (run) deps.store.metaDelete(SELF_RELOAD_RUN_KEY);
    return;
  }

  // Шаг 3: попытки исчерпаны (runId = null, attempts >= 3) — довести метки до итога.
  run = readSelfReloadRun(deps.store);
  if (run && run.runId === null && run.attempts >= SELF_RELOAD_MAX_ATTEMPTS) {
    await resolveExhaustedSelfReloadMarkers(deps, ownMarkers, run, nowMs);
    return;
  }

  // Шаг 4: заход идёт — ждать до 11 минут; больше — неудачная попытка.
  if (run && run.runId !== null) {
    if (
      run.startedAt !== null &&
      nowMs - run.startedAt <= SELF_RELOAD_RUN_TIMEOUT_MS
    ) {
      return;
    }
    const updated = recordSelfReloadFailure(
      deps,
      "reload",
      "self-reload automation timed out (11m)",
      nowMs,
    );
    if (updated.attempts >= SELF_RELOAD_MAX_ATTEMPTS) {
      await resolveExhaustedSelfReloadMarkers(deps, ownMarkers, updated, nowMs);
    }
    return;
  }

  // Шаг 5: есть мешающая работа — deferred=true и объявить ожидание необъявленным.
  const blockers = selfReloadBlockers(deps);
  if (blockers.blocked) {
    announceSelfReloadWait(
      deps,
      ownMarkers,
      t("rel.selfReloadDeferred", { blockers: blockers.formatted }),
      true,
    );
    return;
  }

  // Шаг 6: мешать некому и nextAt наступил — создать заход и автоматизацию.
  const nextAt = run?.nextAt ?? 0;
  if (nowMs < nextAt) return;
  const runId = randomBytes(12).toString("hex");
  const newRun: SelfReloadRun = {
    runId,
    instanceId: inst.instanceId,
    startedAt: nowMs,
    claimedAt: null,
    attempts: run?.attempts ?? 0,
    nextAt: 0,
    failKind: run?.failKind ?? null,
    lastError: run?.lastError ?? null,
  };
  writeSelfReloadRun(deps.store, newRun);
  const createErr = await createSelfReloadAutomation(
    deps,
    ownMarkers,
    runId,
  ).catch((e) => message(e).slice(0, 200));
  if (createErr !== null) {
    const updated = recordSelfReloadFailure(deps, "create", createErr, nowMs);
    if (updated.attempts >= SELF_RELOAD_MAX_ATTEMPTS) {
      await resolveExhaustedSelfReloadMarkers(deps, ownMarkers, updated, nowMs);
    }
  }
}

/** §48.3 п.5: служебная подкоманда `bb orchestrator self-reload claim <runId>`. */
export function handleSelfReloadClaim(
  deps: Pick<
    ReleaseDeps,
    "store" | "instanceState" | "instanceId" | "commandRunner" | "now" | "t"
  >,
  runId: string,
): { status: "claimed" | "busy" | "stale"; coordinators: string[] } {
  const inst = instOf(deps);
  const nowMs = (deps.now ?? Date.now)();
  const run = readSelfReloadRun(deps.store);
  if (!run || !runId || run.runId !== runId || run.instanceId !== inst.instanceId) {
    return { status: "stale", coordinators: [] };
  }
  const blockers = selfReloadBlockers(deps);
  if (blockers.blocked) {
    if (run.claimedAt !== null) {
      inst.openReloadGate();
      deps.commandRunner?.releaseSelfReloadHold?.();
      writeSelfReloadRun(deps.store, { ...run, claimedAt: null });
    }
    return { status: "busy", coordinators: [] };
  }
  inst.closeReloadGate(nowMs, SELF_RELOAD_GATE_TTL_MS);
  deps.commandRunner?.holdForSelfReload();
  writeSelfReloadRun(deps.store, { ...run, claimedAt: nowMs });
  const coords = new Set<string>();
  for (const { id } of listOwnValidMarkers(deps)) {
    const row = deps.store.getRelease(id);
    if (
      row?.coordinator_thread_id &&
      !deps.store.isRoleDetached(row.coordinator_thread_id)
    ) {
      coords.add(row.coordinator_thread_id);
    }
  }
  return { status: "claimed", coordinators: [...coords] };
}

/** §48.3 п.5: служебная подкоманда `bb orchestrator self-reload defer <runId>`. */
export function handleSelfReloadDefer(
  deps: Pick<
    ReleaseDeps,
    "store" | "instanceState" | "instanceId" | "commandRunner" | "now"
  >,
  runId: string,
): { status: "deferred" | "stale" } {
  const inst = instOf(deps);
  const nowMs = (deps.now ?? Date.now)();
  const run = readSelfReloadRun(deps.store);
  if (!run || !runId || run.runId !== runId || run.instanceId !== inst.instanceId) {
    return { status: "stale" };
  }
  inst.openReloadGate();
  deps.commandRunner?.releaseSelfReloadHold?.();
  const own = listOwnValidMarkers(deps);
  deps.store.inTransaction(() => {
    writeSelfReloadRun(deps.store, {
      ...run,
      runId: null,
      startedAt: null,
      claimedAt: null,
      nextAt: nowMs + SELF_RELOAD_RETRY_DELAY_MS,
    });
    for (const { key, marker } of own) {
      if (!marker.deferred) {
        deps.store.metaSet(key, JSON.stringify({ ...marker, deferred: true }));
      }
    }
  });
  return { status: "deferred" };
}

/** §48.3 п.5: служебная подкоманда `bb orchestrator self-reload finish <runId> <rc>`. */
export function handleSelfReloadFinish(
  deps: ReleaseDeps,
  runId: string,
  rc: number,
): { status: "done" | "pending" | "failed" } {
  const inst = instOf(deps);
  const nowMs = (deps.now ?? Date.now)();
  const run = readSelfReloadRun(deps.store);
  if (!run || !runId || run.runId !== runId || run.instanceId !== inst.instanceId) {
    return { status: "done" };
  }
  if (rc !== 0) {
    recordSelfReloadFailure(
      deps,
      "reload",
      `bb plugin reload orchestrator exited with code ${rc}`,
      nowMs,
    );
    return { status: "failed" };
  }
  return { status: "pending" };
}

/** §48.3 п.9: потолок ожидания `max(45, max(checksMinutes) + 15)` мин. */
export function selfReloadCeilingMinutes(
  deps: Pick<ReleaseDeps, "loadReleaseConfig">,
): number {
  const cfg = deps.loadReleaseConfig().config;
  let maxChecks = cfg?.defaults?.timing?.checksMinutes ?? DEFAULT_TIMING.checksMinutes;
  if (cfg?.projects) {
    for (const p of Object.values(cfg.projects)) {
      const c = p.timing?.checksMinutes;
      if (typeof c === "number" && Number.isFinite(c) && c > maxChecks) {
        maxChecks = c;
      }
    }
  }
  return Math.max(45, maxChecks + 15);
}

/** §48.3 п.9: проход проверки потолка ожидания (раз в 60 с, вне такта насоса). */
export async function checkSelfReloadCeiling(deps: ReleaseDeps): Promise<void> {
  const t = deps.t ?? T_RU;
  const nowMs = (deps.now ?? Date.now)();
  const own = listOwnValidMarkers(deps);
  if (own.length === 0) return;
  const ceilingMin = selfReloadCeilingMinutes(deps);
  const ceilingMs = ceilingMin * 60_000;
  for (const { id, key, marker } of own) {
    if (marker.warnedAt !== null) continue;
    const waitedMs = nowMs - marker.createdAt;
    if (waitedMs < ceilingMs) continue;
    const row = deps.store.getRelease(id);
    if (!row) continue;
    const blockers = selfReloadBlockers(deps);
    const min = Math.max(ceilingMin, Math.floor(waitedMs / 60_000));
    const text = t("rel.selfReloadStillWaiting", {
      taskKey: row.task_key,
      min,
      blockers: blockers.formatted || "—",
    });
    deps.log?.warn?.(`orchestrator: ${text}`);
    let sent = false;
    try {
      if (deps.store.isRoleDetached(row.coordinator_thread_id)) {
        await runChecked(deps.bbCli, [
          "tasks",
          "comment",
          row.task_key,
          "--body",
          text,
        ]);
        sent = true;
      } else {
        await deps.threads.send({
          threadId: row.coordinator_thread_id,
          mode: "queue-if-active",
          input: [{ type: "text", text: `[orchestrator] ${text}`, mentions: [] }],
        });
        sent = true;
      }
    } catch (e) {
      if (isPluginDisposedError(e)) throw e;
      deps.log?.warn?.(
        `orchestrator: self-reload ceiling warning ${row.task_key}: ${message(e)}`,
      );
    }
    if (sent) {
      const latestRaw = deps.store.metaGet(key);
      if (latestRaw) {
        try {
          const latest = parseSelfReloadMarker(deps.store, id, latestRaw);
          deps.store.metaSet(
            key,
            JSON.stringify({ ...latest, warnedAt: nowMs }),
          );
        } catch {}
      }
    }
  }
}

/** §48.3 п.10: строка видимости ожидания самоперезагрузки для `bb orchestrator status`. */
export function selfReloadStatusLine(
  deps: Pick<ReleaseDeps, "store" | "instanceState" | "instanceId" | "now" | "t">,
): string | null {
  const t = deps.t ?? T_RU;
  const nowMs = (deps.now ?? Date.now)();
  let oldest: number | null = null;
  for (const { key, value } of deps.store.metaListByPrefix(
    SELF_RELOAD_PENDING_PREFIX,
  )) {
    const id = Number(key.slice(SELF_RELOAD_PENDING_PREFIX.length));
    if (!Number.isInteger(id) || id <= 0) continue;
    try {
      const m = parseSelfReloadMarker(deps.store, id, value);
      if (oldest === null || m.createdAt < oldest) oldest = m.createdAt;
    } catch {}
  }
  if (oldest === null) return null;
  const min = Math.max(0, Math.floor((nowMs - oldest) / 60_000));
  const blockers = selfReloadBlockers(deps).formatted || "—";
  return t("status.selfReloadWaiting", { min, blockers });
}

/**
 * §48.3 п.5: сценарий самоперезагрузки — срок 10 мин, содержит только runId
 * (без списка выкладок, текстов строк и адресатов). Берёт разрешение через
 * `self-reload claim`, перезагружает плагин и докладывает через `self-reload finish`.
 */
async function createSelfReloadAutomation(
  deps: ReleaseDeps,
  markers: Array<{ id: number; key: string; marker: SelfReloadPending }>,
  runId: string,
): Promise<string | null> {
  const t = deps.t ?? T_RU;
  const b64 = (v: string) => Buffer.from(v, "utf8").toString("base64");
  const dec = (v: string) => `$(printf %s '${b64(v)}' | base64 -d)`;
  const downMsg = `[orchestrator] ${t("rel.selfReloadDown")}`;
  const script = [
    "#!/bin/sh",
    `RUN_ID=${dec(runId)}`,
    `DOWN_MSG=${dec(downMsg)}`,
    "COORDS=''",
    "claim_ok=0",
    "claim_ts=0",
    "try_claim() {",
    "  claim_ts=$(date +%s)",
    '  out=$(bb orchestrator self-reload claim "$RUN_ID" 2>/dev/null || echo "error")',
    '  st=$(printf %s "$out" | head -n 1)',
    '  if [ "$st" = "stale" ]; then exit 0; fi',
    '  if [ "$st" = "claimed" ]; then',
    '    COORDS=$(printf %s "$out" | tail -n +2)',
    "    claim_ok=1",
    "    return 0",
    "  fi",
    "  claim_ok=0",
    "  return 1",
    "}",
    "attempt=0",
    "while [ $attempt -lt 24 ]; do",
    "  if try_claim; then",
    "    now_ts=$(date +%s)",
    "    if [ $((now_ts - claim_ts)) -le 60 ]; then",
    "      break",
    "    fi",
    "    claim_ok=0",
    "  fi",
    "  attempt=$((attempt + 1))",
    "  if [ $attempt -lt 24 ]; then sleep 5; fi",
    "done",
    "if [ $claim_ok -ne 1 ]; then",
    '  bb orchestrator self-reload defer "$RUN_ID" >/dev/null 2>&1 || true',
    "  exit 0",
    "fi",
    "now_ts=$(date +%s)",
    "if [ $((now_ts - claim_ts)) -gt 60 ]; then",
    "  if ! try_claim; then",
    '    bb orchestrator self-reload defer "$RUN_ID" >/dev/null 2>&1 || true',
    "    exit 0",
    "  fi",
    "fi",
    "bb plugin reload orchestrator >/dev/null 2>&1",
    "rc=$?",
    "responded=0",
    "i=0",
    "while [ $i -lt 16 ]; do",
    "  sleep 10",
    "  i=$((i + 1))",
    '  fin=$(bb orchestrator self-reload finish "$RUN_ID" "$rc" 2>/dev/null || echo "unreachable")',
    '  if [ "$fin" = "done" ] || [ "$fin" = "failed" ]; then',
    "    exit 0",
    "  fi",
    '  if [ "$fin" = "pending" ]; then',
    "    responded=1",
    "  fi",
    "done",
    "if [ $responded -eq 0 ] && [ -n \"$COORDS\" ]; then",
    '  printf "%s\\n" "$COORDS" | while IFS= read -r tid; do',
    '    [ -n "$tid" ] && bb thread tell "$tid" --mode queue "$DOWN_MSG" >/dev/null 2>&1 || true',
    "  done",
    "fi",
  ].join("\n");

  const firstRow = markers.length
    ? deps.store.getRelease(markers[0]!.id)
    : undefined;
  let projectId = firstRow?.project_id ?? "";
  if (
    firstRow?.coordinator_thread_id &&
    !deps.store.isRoleDetached(firstRow.coordinator_thread_id)
  ) {
    const coordProject = await deps.threads
      .get({ threadId: firstRow.coordinator_thread_id })
      .then((thr) => thr.projectId)
      .catch(() => undefined);
    if (coordProject) projectId = coordProject;
  }
  const res = await deps.bbCli.run([
    "automation",
    "create",
    "--in",
    "1m",
    "--name",
    `orchestrator self-reload ${runId.slice(0, 8)}`,
    "--script",
    script,
    "--interpreter",
    "sh",
    "--timeout",
    "10m",
    "--project",
    projectId,
  ]);
  if (res.exitCode !== 0) {
    const err = (res.stderr || res.stdout || `exit ${res.exitCode}`)
      .trim()
      .slice(0, 200);
    deps.log?.warn?.(`orchestrator release: automation create: ${err}`);
    return err || `exit ${res.exitCode}`;
  }
  return null;
}

// ── Step 7: пост-проверка ──────────────────────────────────────────────

/**
 * §2 step 7: re-scan what actually landed on the remote (or the PR
 * branch) — a leak that slipped is reported to the coordinator only
 * (§8.2). «Выложено в обход»: for `push`, commits in the target branch
 * that carry no release record; for `pr`, only our own branch/PR is
 * checked — other people's PRs are legitimate by spec.
 */
async function postCheck(
  deps: ReleaseDeps,
  row: ReleaseRow,
  pushedSha: string,
  /** The remote branch the push actually wrote (§16.6: `release/<sha7>`
   * when the project's `threadIds` is off). */
  pushedBranch: string,
  prUrl: string | null,
): Promise<string[]> {
  const t = deps.t ?? T_RU;
  row = deps.store.getRelease(row.id) ?? row;
  const repo = row.repo_path;
  const messages: string[] = [];
  try {
    await git(deps, repo, ["fetch", "origin"], { timeoutMs: 180_000 });
  } catch (e) {
    // §2 r10 п.1: the post-check failure is reported inside the same
    // outcome line, not as a message of its own.
    messages.push(t("rel.fetchFailed", { error: message(e) }));
    return messages;
  }

  if (row.target_action === "push") {
    const target = `origin/${row.target_branch}`;
    // What landed between the recorded remote base and now — every sha
    // that is neither ours nor another release's is «выложено в обход».
    const base = row.remote_base_sha ?? null;
    if (base && base !== ZERO_SHA) {
      // §17.3 (С5): what landed on the remote outside the pushed
      // history — `rev-list <target> --not <pushedSha>`; another
      // release's own commits don't count as «выложено в обход».
      const extra = await git(deps, repo, [
        "rev-list",
        target,
        "--not",
        pushedSha,
      ]).catch(() => "");
      const unknown = extra
        .split("\n")
        .filter(Boolean)
        .filter((sha) => sha !== pushedSha && !deps.store.shaWasReleased(sha));
      if (unknown.length) {
        messages.push(
          t("rel.landedOutside", {
            branch: row.target_branch,
            list: unknown.slice(0, 5).map((x) => x.slice(0, 8)).join(", "),
          }),
        );
      }
    }
    const remoteHead = await git(deps, repo, ["rev-parse", target]).catch(
      () => "",
    );
    const landed = await git(deps, repo, [
      "merge-base",
      "--is-ancestor",
      pushedSha,
      target,
    ]).then(() => true).catch(() => false);
    if (!landed) {
      messages.push(
        t("rel.notAncestor", {
          sha8: pushedSha.slice(0, 8),
          target,
          head: remoteHead.slice(0, 8),
        }),
      );
    }
  } else {
    const remote = `origin/${pushedBranch}`;
    const remoteSha = await git(deps, repo, ["rev-parse", remote]).catch(
      () => "",
    );
    if (remoteSha !== pushedSha) {
      messages.push(
        t("rel.remoteMismatch", {
          remote,
          sha8: remoteSha.slice(0, 8),
          sha82: pushedSha.slice(0, 8),
        }),
      );
    }
    if (!prUrl) {
      messages.push(
        t("rel.prNotFound", {
          branch: pushedBranch,
          target: row.target_branch,
        }),
      );
    }
  }

  // Re-scan what landed — the same categories against the remote range.
  const scanBase = row.remote_base_sha && row.remote_base_sha !== ZERO_SHA
    ? row.remote_base_sha
    : null;
  // §2 шаг 7 (r8): a skipped rescan is a line to the coordinator, not
  // silence — the first release onto a new branch has no remote base.
  if (!scanBase) {
    messages.push(
      t("rel.rescanNoBase"),
    );
  } else if (scanBase === pushedSha) {
    messages.push(t("rel.rescanEmpty"));
  } else {
    try {
      const commits = await commitRange(
        deps,
        repo,
        scanBase,
        pushedSha,
      );
      const cfg = deps.loadReleaseConfig().config;
      // §2 шаг 7: the same project rules as step 4 — the repo's project
      // settings (leaks, commitIdentity, threadIds, allowlists). Without
      // a release config the previous strict defaults apply — including
      // the signature check, which BLOCKS (`strict`) instead of the
      // §18.6 warn.
      const resolved = cfg
        ? resolveProject(
            cfg,
            // §6 (r8) п.6: the recorded settings project wins; pre-r8
            // rows resolve anew (an error here is reported below).
            row.settings_project_id ??
              (await settingsProjectId(
                deps,
                row.repo_path,
                row.project_id,
                cfg,
              )),
          )
        : null;
      // release §6 r11.21 (PLUG-466): step 7 applies exactly step 4's
      // fail-closed visibility — reused from step 4 of this process, or
      // resolved anew (restart, old record) by the same rules.
      const visKey = visibilityKey(row.id, repo, row.head_sha ?? null);
      let visibility = resolved ? releaseVisibilityCache.get(visKey) : undefined;
      if (resolved && !visibility) {
        visibility = await resolveEffectiveReleasePublic({
          project: resolved,
          cmd: deps.cmd,
          repoRoot: repo,
        });
      }
      releaseVisibilityCache.delete(visKey);
      const proj: Pick<
        ResolvedProject,
        | "leaks"
        | "commitIdentity"
        | "threadIds"
        | "allowedTrailers"
        | "allowedEmails"
      > = resolved && visibility
        ? applyEffectiveReleasePublic(resolved, visibility)
        : {
            leaks: {
              machine: "block",
              bbIds: "block",
              trailers: "block",
              allow: [],
            },
            threadIds: true,
            allowedTrailers: [],
            allowedEmails: [],
          };
      const rangeScan = await scanReleaseRange(deps.cmd, {
        repoPath: repo,
        baseSha: scanBase,
        headSha: pushedSha,
        commits,
        leaks: proj.leaks,
        identity: cfg
          ? await resolveCommitIdentity(deps, repo, proj.commitIdentity)
          : { state: "strict" },
        hostname: deps.hostname ?? osHostname(),
        threadIds: proj.threadIds,
        allowedTrailers: proj.allowedTrailers,
        allowedEmails: proj.allowedEmails,
        t,
      });
      const findings = rangeScan.findings;
      const blockers = findings.filter((f) => f.severity === "block");
      if (blockers.length) {
        messages.push(
          t("rel.rescanFound", {
            list: blockers
              .slice(0, 10)
              .map((f) => `- ${formatFinding(f, t)}`)
              .join("\n"),
          }),
        );
      }
    } catch (e) {
      messages.push(t("rel.rescanFailed", { error: message(e) }));
    }
  }

  return messages;
}

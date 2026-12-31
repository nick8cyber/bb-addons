/**
 * §62.2 (PLUG-554, ADR-0108): immutable commit properties (`is_merge`,
 * `contentless`, `verbatim_patch_id`, `stable_patch_id`) computed in
 * config-independent batches and cached in SQLite (`janitor_commit_props`).
 */
import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { CmdPipeStage, CmdRunner } from "./cmd.js";
import { mapOrdered } from "./git-pool.js";
import type { JanitorCommitPropsRow, JanitorStore } from "./store.js";

const DAY_MS = 24 * 60 * 60_000;
const RETENTION_MS = 30 * DAY_MS;
const DEFAULT_TIMEOUT_MS = 30_000;
const PATCH_BATCH_SIZE = 50;
const META_BATCH_SIZE = 500;
const FLUSH_BATCH_SIZE = 500;

const EMPTY_TREE_SHA1 = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const EMPTY_TREE_SHA256 =
  "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321";

const HEX_SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** §62.2 п.3: pinned git diff flags so patch-ids are independent of user/repo config. */
export const PATCH_FORMAT_ARGS: readonly string[] = [
  "-U3",
  "--full-index",
  "--no-ext-diff",
  "--no-textconv",
  "--no-renames",
  "--no-color",
  "--src-prefix=a/",
  "--dst-prefix=b/",
  "--diff-algorithm=myers",
  "--indent-heuristic",
  "--inter-hunk-context=0",
  "--submodule=short",
  "--ignore-submodules=none",
  "-O/dev/null",
  "--no-show-signature",
];

/** §62.2 п.3: global git flags before subcommand for config-independent patches. */
export const PATCH_GIT_PREFIX_ARGS: readonly string[] = [
  "--no-replace-objects",
  "-c",
  "log.showRoot=true",
  "-c",
  "diff.suppressBlankEmpty=false",
];

export const PATCH_FORMAT_VERSION = "v1";

export const buildPatchFormat = (gitVersion: string): string =>
  `${PATCH_FORMAT_VERSION}:${gitVersion}`;

const isValidPatchId = (v: string | null | undefined): v is string =>
  typeof v === "string" && (v === "" || HEX_SHA_RE.test(v));

const isValidBoolFlag = (v: number | null | undefined): v is 0 | 1 =>
  v === 0 || v === 1;

const canonicalDir = (dir: string): string => {
  try {
    return realpathSync(dir);
  } catch {
    return dir;
  }
};

export interface CommitPropsEntry {
  isMerge: boolean | null;
  contentless: boolean | null;
  /** `""` means no patch (empty commit or merge); `null` means not computed. */
  verbatimPatchId: string | null;
  /** `""` means no patch (empty commit or merge); `null` means not computed. */
  stablePatchId: string | null;
}

export interface CommitPropsLog {
  warn?(message: string): void;
}

export interface CommitPropsDeps {
  cmd: CmdRunner;
  store?: Pick<
    JanitorStore,
    "getCommitProps" | "upsertCommitProps" | "touchCommitProps" | "pruneCommitProps"
  >;
  /** Current format key (`v1:<gitVersion>`). */
  format: string;
  /** `--dry-run`: reads DB cache, never writes/touches/prunes. */
  dryRun: boolean;
  now?: () => number;
  log?: CommitPropsLog;
  timeoutMs?: number;
  /** Max concurrent patch chunks (defaults to 5). */
  concurrency?: number;
  onStats?: {
    hit(n: number): void;
    miss(n: number): void;
  };
  onWorkMs?: (ms: number) => void;
}

export interface CommitPropsCache {
  readonly format: string;
  isRepoShallow(repoRoot: string, commonDir: string, cmd?: CmdRunner): Promise<boolean>;
  ensurePatchIds(
    repoRoot: string,
    commonDir: string,
    shas: readonly string[],
    cmd?: CmdRunner,
  ): Promise<Map<string, CommitPropsEntry>>;
  ensureMeta(
    repoRoot: string,
    commonDir: string,
    shas: readonly string[],
    cmd?: CmdRunner,
  ): Promise<Map<string, CommitPropsEntry>>;
  getCached(commonDir: string, sha: string): CommitPropsEntry | undefined;
  flush(): void;
  prune(): void;
}

const parsePatchIdOutput = (stdout: string): Map<string, string> | null => {
  const map = new Map<string, string>();
  for (const raw of stdout.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 2) return null;
    const patchId = parts[0]!;
    const sha = parts[1]!;
    if (!HEX_SHA_RE.test(patchId) || !HEX_SHA_RE.test(sha)) return null;
    map.set(sha, patchId);
  }
  return map;
};

export function createCommitProps(deps: CommitPropsDeps): CommitPropsCache {
  const now = deps.now ?? Date.now;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const concurrency = Math.max(1, deps.concurrency ?? 5);
  const { format, dryRun, log } = deps;

  /** Cache of canonical `realpath(commonDir)` to avoid repeated syscalls. */
  const canonDirCache = new Map<string, string>();
  const resolveCanon = (dir: string): string => {
    const hit = canonDirCache.get(dir);
    if (hit) return hit;
    const c = canonicalDir(dir);
    canonDirCache.set(dir, c);
    return c;
  };
  /** Track active wall-clock span of git work so `onWorkMs` never exceeds wall time. */
  let activeWorkCount = 0;
  let activeWorkStart = 0;
  const enterWork = (): void => {
    if (activeWorkCount === 0) activeWorkStart = performance.now();
    activeWorkCount += 1;
  };
  const leaveWork = (): void => {
    activeWorkCount -= 1;
    if (activeWorkCount === 0) {
      deps.onWorkMs?.(performance.now() - activeWorkStart);
    }
  };

  /** Per canonical `commonDir` -> `sha` -> entry in memory for this run. */
  const mem = new Map<string, Map<string, CommitPropsEntry>>();
  /** In-flight dedup for patch computations per `${canonDir}\0${sha}`. */
  const inFlightPatch = new Map<string, Promise<void>>();
  /** In-flight dedup for meta computations per `${canonDir}\0${sha}`. */
  const inFlightMeta = new Map<string, Promise<void>>();
  /** Per canonical `commonDir` -> whether DB cache is disabled (shallow/grafts). */
  const shallowCache = new Map<string, Promise<boolean>>();
  /** Pending DB upserts keyed by `${canonDir}\0${sha}`. */
  const pendingUpserts = new Map<string, JanitorCommitPropsRow>();
  /** Pending DB last_seen_at touches keyed by `canonDir` -> Set of shas. */
  const pendingTouches = new Map<string, Set<string>>();

  const repoMem = (canonDir: string): Map<string, CommitPropsEntry> => {
    let m = mem.get(canonDir);
    if (!m) {
      m = new Map();
      mem.set(canonDir, m);
    }
    return m;
  };

  const getOrCreateEntry = (
    canonDir: string,
    sha: string,
  ): CommitPropsEntry => {
    const m = repoMem(canonDir);
    let e = m.get(sha);
    if (!e) {
      e = {
        isMerge: null,
        contentless: null,
        verbatimPatchId: null,
        stablePatchId: null,
      };
      m.set(sha, e);
    }
    return e;
  };

  const flush = (): void => {
    if (dryRun || !deps.store) {
      pendingUpserts.clear();
      pendingTouches.clear();
      return;
    }
    const at = now();
    if (pendingUpserts.size > 0) {
      const rows = [...pendingUpserts.values()];
      pendingUpserts.clear();
      try {
        deps.store.upsertCommitProps(rows);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        log?.warn?.(`orchestrator janitor: commit props cache write failed: ${msg}`);
      }
    }
    if (pendingTouches.size > 0) {
      const entries = [...pendingTouches.entries()];
      pendingTouches.clear();
      for (const [canonDir, shaSet] of entries) {
        if (shaSet.size === 0) continue;
        try {
          deps.store.touchCommitProps(canonDir, [...shaSet], at);
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          log?.warn?.(`orchestrator janitor: commit props touch failed: ${msg}`);
        }
      }
    }
  };

  const queueUpsert = (
    canonDir: string,
    sha: string,
    entry: CommitPropsEntry,
  ): void => {
    if (dryRun || !deps.store) return;
    pendingUpserts.set(`${canonDir}\0${sha}`, {
      common_dir: canonDir,
      sha,
      format,
      is_merge: entry.isMerge === null ? null : entry.isMerge ? 1 : 0,
      contentless: entry.contentless === null ? null : entry.contentless ? 1 : 0,
      verbatim_patch_id: entry.verbatimPatchId,
      stable_patch_id: entry.stablePatchId,
      last_seen_at: now(),
    });
    if (pendingUpserts.size >= FLUSH_BATCH_SIZE) {
      flush();
    }
  };

  const queueTouch = (canonDir: string, sha: string): void => {
    if (dryRun || !deps.store) return;
    let set = pendingTouches.get(canonDir);
    if (!set) {
      set = new Set();
      pendingTouches.set(canonDir, set);
    }
    set.add(sha);
  };

  const isRepoShallow = async (
    repoRoot: string,
    commonDir: string,
    cmdOverride?: CmdRunner,
  ): Promise<boolean> => {
    const canonDir = resolveCanon(commonDir);
    const hit = shallowCache.get(canonDir);
    if (hit) return hit;
    const p = (async (): Promise<boolean> => {
      if (existsSync(join(canonDir, "info", "grafts"))) return true;
      const runner = cmdOverride ?? deps.cmd;
      const res = await runner.run(
        "git",
        ["-C", repoRoot, "rev-parse", "--is-shallow-repository"],
        { timeoutMs },
      );
      if (res.exitCode !== 0) return true;
      return res.stdout.trim() !== "false";
    })();
    shallowCache.set(canonDir, p);
    return p;
  };

  const loadFromDb = (
    canonDir: string,
    shas: readonly string[],
    needPatches: boolean,
  ): void => {
    if (!deps.store || shas.length === 0) return;
    let rows: Map<string, JanitorCommitPropsRow>;
    try {
      rows = deps.store.getCommitProps(canonDir, shas);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      log?.warn?.(`orchestrator janitor: commit props cache read failed: ${msg}`);
      return;
    }
    const at = now();
    let hits = 0;
    for (const sha of shas) {
      const row = rows.get(sha);
      if (!row || row.format !== format) continue;
      const vValid =
        row.verbatim_patch_id === null || isValidPatchId(row.verbatim_patch_id);
      const sValid =
        row.stable_patch_id === null || isValidPatchId(row.stable_patch_id);
      const mValid = row.is_merge === null || isValidBoolFlag(row.is_merge);
      const cValid =
        row.contentless === null || isValidBoolFlag(row.contentless);
      // §62.2 п.6 / T14: any corrupt field invalidates the row.
      if (!vValid || !sValid || !mValid || !cValid) continue;

      const entry = getOrCreateEntry(canonDir, sha);
      if (row.is_merge !== null && entry.isMerge === null) {
        entry.isMerge = row.is_merge === 1;
      }
      if (row.contentless !== null && entry.contentless === null) {
        entry.contentless = row.contentless === 1;
      }
      if (
        row.verbatim_patch_id !== null &&
        row.stable_patch_id !== null &&
        (entry.verbatimPatchId === null || entry.stablePatchId === null)
      ) {
        entry.verbatimPatchId = row.verbatim_patch_id;
        entry.stablePatchId = row.stable_patch_id;
        if (needPatches) hits += 1;
      }
      if (!dryRun && at - row.last_seen_at >= DAY_MS) {
        queueTouch(canonDir, sha);
      }
    }
    if (hits > 0) deps.onStats?.hit(hits);
  };

  const computePatchChunk = async (
    repoRoot: string,
    canonDir: string,
    chunk: readonly string[],
    shallow: boolean,
    runner: CmdRunner,
  ): Promise<void> => {
    enterWork();
    try {
      const logArgs = [
        "-C",
        repoRoot,
        ...PATCH_GIT_PREFIX_ARGS,
        "log",
        "-p",
        "--no-merges",
        "--no-walk=unsorted",
        "--no-decorate",
        "--format=medium",
        ...PATCH_FORMAT_ARGS,
        "--stdin",
      ];
      const stdinPayload = `${chunk.join("\n")}\n`;

      let verbatimOut: string | null = null;
      let stableOut: string | null = null;

      if (typeof runner.pipe === "function") {
        const source: CmdPipeStage = { file: "git", args: logArgs };
        const sinks: CmdPipeStage[] = [
          { file: "git", args: ["-C", repoRoot, "patch-id", "--verbatim"] },
          { file: "git", args: ["-C", repoRoot, "patch-id", "--stable"] },
        ];
        const res = await runner.pipe(source, sinks, {
          timeoutMs,
          stdin: stdinPayload,
        });
        if (!res.ok || res.sinks.length !== 2) return;
        verbatimOut = res.sinks[0]!.stdout;
        stableOut = res.sinks[1]!.stdout;
      } else {
        // §62.2 п.4 fallback when tests inject a mock CmdRunner without `pipe`.
        const logRes = await runner.run("git", logArgs, {
          timeoutMs,
          stdin: stdinPayload,
        });
        if (logRes.exitCode !== 0 || logRes.timedOut || logRes.spawnError) {
          return;
        }
        const vRes = await runner.run(
          "git",
          ["-C", repoRoot, "patch-id", "--verbatim"],
          { timeoutMs, stdin: logRes.stdout },
        );
        if (vRes.exitCode !== 0 || vRes.timedOut || vRes.spawnError) return;
        const sRes = await runner.run(
          "git",
          ["-C", repoRoot, "patch-id", "--stable"],
          { timeoutMs, stdin: logRes.stdout },
        );
        if (sRes.exitCode !== 0 || sRes.timedOut || sRes.spawnError) return;
        verbatimOut = vRes.stdout;
        stableOut = sRes.stdout;
      }

      const verbatimMap = parsePatchIdOutput(verbatimOut);
      const stableMap = parsePatchIdOutput(stableOut);
      if (!verbatimMap || !stableMap) return;

      for (const sha of chunk) {
        const entry = getOrCreateEntry(canonDir, sha);
        entry.verbatimPatchId = verbatimMap.get(sha) ?? "";
        entry.stablePatchId = stableMap.get(sha) ?? "";
        if (!shallow) queueUpsert(canonDir, sha, entry);
      }
    } finally {
      leaveWork();
    }
  };

  const ensurePatchIds = async (
    repoRoot: string,
    commonDir: string,
    shas: readonly string[],
    cmdOverride?: CmdRunner,
  ): Promise<Map<string, CommitPropsEntry>> => {
    const canonDir = resolveCanon(commonDir);
    const unique = [...new Set(shas.filter((s) => HEX_SHA_RE.test(s)))];
    const m = repoMem(canonDir);
    const result = new Map<string, CommitPropsEntry>();
    if (unique.length === 0) return result;

    const shallow = await isRepoShallow(repoRoot, canonDir, cmdOverride);

    // 1. Check in-memory first; wait on any already in-flight shas.
    const waitList: Promise<void>[] = [];
    const needDb: string[] = [];
    for (const sha of unique) {
      const e = m.get(sha);
      if (e && e.verbatimPatchId !== null && e.stablePatchId !== null) {
        continue;
      }
      const inflight = inFlightPatch.get(`${canonDir}\0${sha}`);
      if (inflight) {
        waitList.push(inflight);
      } else {
        needDb.push(sha);
      }
    }

    if (!shallow && needDb.length > 0) {
      loadFromDb(canonDir, needDb, true);
    }

    // 2. Collect shas still missing patch-ids after DB read.
    const toCompute: string[] = [];
    for (const sha of needDb) {
      const e = m.get(sha);
      if (e && e.verbatimPatchId !== null && e.stablePatchId !== null) {
        continue;
      }
      const key = `${canonDir}\0${sha}`;
      const inflight = inFlightPatch.get(key);
      if (inflight) {
        waitList.push(inflight);
      } else {
        toCompute.push(sha);
      }
    }

    if (toCompute.length > 0) {
      deps.onStats?.miss(toCompute.length);
      const chunks: string[][] = [];
      for (let i = 0; i < toCompute.length; i += PATCH_BATCH_SIZE) {
        chunks.push(toCompute.slice(i, i + PATCH_BATCH_SIZE));
      }
      const runner = cmdOverride ?? deps.cmd;
      const batchPromise = mapOrdered(chunks, concurrency, async (chunk) => {
        await computePatchChunk(repoRoot, canonDir, chunk, shallow, runner);
      }).then(
        () => undefined,
        () => undefined,
      );
      for (const sha of toCompute) {
        inFlightPatch.set(`${canonDir}\0${sha}`, batchPromise);
      }
      try {
        await batchPromise;
      } finally {
        for (const sha of toCompute) {
          if (inFlightPatch.get(`${canonDir}\0${sha}`) === batchPromise) {
            inFlightPatch.delete(`${canonDir}\0${sha}`);
          }
        }
      }
    }

    if (waitList.length > 0) {
      await Promise.all(waitList);
    }

    for (const sha of unique) {
      const e = m.get(sha);
      if (e) result.set(sha, e);
    }
    return result;
  };

  const computeMetaChunk = async (
    repoRoot: string,
    canonDir: string,
    chunk: readonly string[],
    shallow: boolean,
    runner: CmdRunner,
  ): Promise<void> => {
    enterWork();
    try {
      const res1 = await runner.run(
        "git",
        [
          "-C",
          repoRoot,
          "--no-replace-objects",
          "log",
          "--no-walk=unsorted",
          "--stdin",
          "--format=%H%x00%T%x00%P",
        ],
        { timeoutMs, stdin: `${chunk.join("\n")}\n` },
      );
      if (res1.exitCode !== 0 || res1.timedOut || res1.spawnError) return;

      const parsed: Array<{ sha: string; tree: string; parents: string[] }> = [];
      const knownTrees = new Map<string, string>();
      const neededParents = new Set<string>();
      for (const raw of res1.stdout.split("\n")) {
        if (!raw) continue;
        const parts = raw.split("\0");
        if (parts.length < 3) continue;
        const sha = parts[0]!.trim();
        const tree = parts[1]!.trim();
        const parents = parts[2]!.trim()
          ? parts[2]!.trim().split(/\s+/).filter(Boolean)
          : [];
        if (!HEX_SHA_RE.test(sha) || !HEX_SHA_RE.test(tree)) continue;
        parsed.push({ sha, tree, parents });
        knownTrees.set(sha, tree);
      }
      for (const item of parsed) {
        for (const p of item.parents) {
          if (!knownTrees.has(p)) neededParents.add(p);
        }
      }

      if (neededParents.size > 0) {
        const parentList = [...neededParents];
        for (let i = 0; i < parentList.length; i += META_BATCH_SIZE) {
          const pChunk = parentList.slice(i, i + META_BATCH_SIZE);
          const res2 = await runner.run(
            "git",
            [
              "-C",
              repoRoot,
              "--no-replace-objects",
              "log",
              "--no-walk=unsorted",
              "--stdin",
              "--format=%H%x00%T",
            ],
            { timeoutMs, stdin: `${pChunk.join("\n")}\n` },
          );
          if (res2.exitCode !== 0 || res2.timedOut || res2.spawnError) continue;
          for (const raw of res2.stdout.split("\n")) {
            if (!raw) continue;
            const parts = raw.split("\0");
            if (parts.length < 2) continue;
            const pSha = parts[0]!.trim();
            const pTree = parts[1]!.trim();
            if (HEX_SHA_RE.test(pSha) && HEX_SHA_RE.test(pTree)) {
              knownTrees.set(pSha, pTree);
            }
          }
        }
      }

      for (const item of parsed) {
        const entry = getOrCreateEntry(canonDir, item.sha);
        entry.isMerge = item.parents.length >= 2;
        if (item.parents.length === 0) {
          entry.contentless =
            item.tree === EMPTY_TREE_SHA1 || item.tree === EMPTY_TREE_SHA256;
        } else {
          let matched = false;
          let allParentsKnown = true;
          for (const p of item.parents) {
            const pt = knownTrees.get(p);
            if (!pt) {
              allParentsKnown = false;
            } else if (pt === item.tree) {
              matched = true;
              break;
            }
          }
          // §62.2 п.5: unproven emptiness stays `null` (not cached as false).
          if (matched) {
            entry.contentless = true;
          } else if (allParentsKnown) {
            entry.contentless = false;
          }
        }
        if (!shallow) queueUpsert(canonDir, item.sha, entry);
      }
    } finally {
      leaveWork();
    }
  };

  const ensureMeta = async (
    repoRoot: string,
    commonDir: string,
    shas: readonly string[],
    cmdOverride?: CmdRunner,
  ): Promise<Map<string, CommitPropsEntry>> => {
    const canonDir = resolveCanon(commonDir);
    const unique = [...new Set(shas.filter((s) => HEX_SHA_RE.test(s)))];
    const m = repoMem(canonDir);
    const result = new Map<string, CommitPropsEntry>();
    if (unique.length === 0) return result;

    const shallow = await isRepoShallow(repoRoot, canonDir, cmdOverride);

    const waitList: Promise<void>[] = [];
    const needDb: string[] = [];
    for (const sha of unique) {
      const e = m.get(sha);
      if (e && e.isMerge !== null && e.contentless !== null) continue;
      const inflight = inFlightMeta.get(`${canonDir}\0${sha}`);
      if (inflight) {
        waitList.push(inflight);
      } else {
        needDb.push(sha);
      }
    }

    if (!shallow && needDb.length > 0) {
      loadFromDb(canonDir, needDb, false);
    }

    const toCompute: string[] = [];
    for (const sha of needDb) {
      const e = m.get(sha);
      if (e && e.isMerge !== null && e.contentless !== null) continue;
      const key = `${canonDir}\0${sha}`;
      const inflight = inFlightMeta.get(key);
      if (inflight) {
        waitList.push(inflight);
      } else {
        toCompute.push(sha);
      }
    }

    if (toCompute.length > 0) {
      const chunks: string[][] = [];
      for (let i = 0; i < toCompute.length; i += META_BATCH_SIZE) {
        chunks.push(toCompute.slice(i, i + META_BATCH_SIZE));
      }
      const runner = cmdOverride ?? deps.cmd;
      const batchPromise = mapOrdered(chunks, concurrency, async (chunk) => {
        await computeMetaChunk(repoRoot, canonDir, chunk, shallow, runner);
      }).then(
        () => undefined,
        () => undefined,
      );
      for (const sha of toCompute) {
        inFlightMeta.set(`${canonDir}\0${sha}`, batchPromise);
      }
      try {
        await batchPromise;
      } finally {
        for (const sha of toCompute) {
          if (inFlightMeta.get(`${canonDir}\0${sha}`) === batchPromise) {
            inFlightMeta.delete(`${canonDir}\0${sha}`);
          }
        }
      }
    }

    if (waitList.length > 0) {
      await Promise.all(waitList);
    }

    for (const sha of unique) {
      const e = m.get(sha);
      if (e) result.set(sha, e);
    }
    return result;
  };

  const getCached = (
    commonDir: string,
    sha: string,
  ): CommitPropsEntry | undefined => mem.get(resolveCanon(commonDir))?.get(sha);

  const prune = (): void => {
    if (dryRun || !deps.store) return;
    try {
      deps.store.pruneCommitProps(now() - RETENTION_MS);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      log?.warn?.(`orchestrator janitor: commit props prune failed: ${msg}`);
    }
  };

  return {
    format,
    isRepoShallow,
    ensurePatchIds,
    ensureMeta,
    getCached,
    flush,
    prune,
  };
}

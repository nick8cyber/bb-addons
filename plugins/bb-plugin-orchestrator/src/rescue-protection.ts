/**
 * §54 (r34.82, PLUG-629, ADR-0104): rescue protection expiry, proven-missing
 * git ref probing, and protection evaluation shared by `housekeepingProtection`
 * RPC and `bb orchestrator janitor rescues`.
 */
import { realpath as fsRealpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import type { BbCliResult } from "./bb-cli.js";
import type { CmdRunner } from "./cmd.js";
import type { JanitorRescueRow } from "./store.js";

/** §54.1 п.5: hold duration when no snapshot ref was created (7 days). */
export const RESCUE_NO_SNAPSHOT_HOLD_MS = 7 * 86_400_000;

/** §54.1 п.5: hold duration when a snapshot ref exists and has no live recipient (14 days). */
export const RESCUE_SNAPSHOT_HOLD_MS = 14 * 86_400_000;

/** §54.2 п.6: per-git-call timeout (5 seconds). */
export const RESCUE_PROBE_TIMEOUT_MS = 5_000;

/** §54.2 п.6: total ref-probing budget per request (10 seconds). */
export const RESCUE_PROBE_BUDGET_MS = 10_000;

/** §54.2 п.6: maximum concurrent git probes per request. */
export const RESCUE_PROBE_CONCURRENCY = 8;

const RESCUE_REF_PREFIX = "refs/orchestrator/";

export type RescueRefState = "none" | "present" | "missing" | "unknown";

export type RescueReleaseReason =
  | "no-snapshot-expired"
  | "snapshot-expired"
  | "ref-missing"
  | "notified"
  | "acked";

export interface RescueHoldRow {
  ref: string | null;
  notified: number;
  error: string | null;
  created_at: number;
  acked_at?: number | null;
}

export interface RescueHoldDecision {
  protects: boolean;
  releasedBy: RescueReleaseReason | null;
  ageMs: number | null;
}

export interface ProbeRescueRefOptions {
  timeoutMs?: number;
  deadlineMs?: number;
  now?: () => number;
  realpath?: (p: string) => Promise<string>;
}

export interface RescueProbeBatchOptions {
  timeoutMs?: number;
  budgetMs?: number;
  concurrency?: number;
  now?: () => number;
  realpath?: (p: string) => Promise<string>;
}

export interface RescueProtectionResult {
  undeliveredRescueThreadIds: string[];
  undeliveredRescueRecordedAtMs: Record<string, number>;
}

/**
 * §54.1 п.2: age in milliseconds, or `null` when `created_at` is not a finite
 * positive number or lies in the future relative to `now`.
 */
export function rescueAgeMs(createdAt: number, now: number): number | null {
  if (!Number.isFinite(createdAt) || createdAt <= 0) return null;
  if (!Number.isFinite(now) || createdAt > now) return null;
  return now - createdAt;
}

/**
 * §54.1 п.1: pure decision for a single `janitor_rescues` row.
 *
 * - `notified !== 0` never protects (`acked` when `acked_at != null`, else `notified`).
 * - Rule A: `ref === null` and `now - created_at > RESCUE_NO_SNAPSHOT_HOLD_MS` -> `no-snapshot-expired`.
 * - Rule B: `ref !== null`, `now - created_at > RESCUE_SNAPSHOT_HOLD_MS`, and
 *   `error === null || error === "coordinator-detached"` -> `snapshot-expired`.
 * - Rule C: `ref !== null` and `refState === "missing"` -> `ref-missing`.
 * - Everything else protects (`protects: true, releasedBy: null`).
 */
export function rescueHold(
  row: RescueHoldRow,
  now: number,
  refState: RescueRefState = row.ref === null ? "none" : "unknown",
): RescueHoldDecision {
  const ageMs = rescueAgeMs(row.created_at, now);

  if (row.notified !== 0) {
    return {
      protects: false,
      releasedBy:
        row.acked_at !== null && row.acked_at !== undefined
          ? "acked"
          : "notified",
      ageMs,
    };
  }

  if (row.ref === null) {
    if (ageMs !== null && ageMs > RESCUE_NO_SNAPSHOT_HOLD_MS) {
      return {
        protects: false,
        releasedBy: "no-snapshot-expired",
        ageMs,
      };
    }
    return { protects: true, releasedBy: null, ageMs };
  }

  if (
    ageMs !== null &&
    ageMs > RESCUE_SNAPSHOT_HOLD_MS &&
    (row.error === null || row.error === "coordinator-detached")
  ) {
    return {
      protects: false,
      releasedBy: "snapshot-expired",
      ageMs,
    };
  }

  if (refState === "missing") {
    return {
      protects: false,
      releasedBy: "ref-missing",
      ageMs,
    };
  }

  return { protects: true, releasedBy: null, ageMs };
}

/** Stable deduplication key for a `(repoRoot, ref)` probe pair. */
export function rescueProbeKey(
  repoRoot: string | null,
  ref: string,
): string {
  return JSON.stringify([repoRoot, ref]);
}

function isCleanCmdResult(res: BbCliResult): boolean {
  return !res.timedOut && !res.signal && !res.spawnError;
}

function remainingTimeout(
  timeoutMs: number,
  deadlineMs: number | undefined,
  now: () => number,
): number | null {
  if (deadlineMs === undefined) return timeoutMs;
  const remaining = deadlineMs - now();
  if (remaining <= 0) return null;
  return Math.min(timeoutMs, remaining);
}

/**
 * §54.2 п.2: prove whether a rescue git ref exists or is genuinely missing.
 * Any ambiguity (missing repo, foreign parent repo, corrupt ref, unreadable
 * refs dir, missing object, git < 2.43, timeout, signal, spawnError, budget
 * exhaustion) returns `"unknown"`, which keeps protection intact.
 */
export async function probeRescueRef(
  cmd: CmdRunner,
  repoRoot: string | null,
  ref: string | null,
  opts?: ProbeRescueRefOptions,
): Promise<Exclude<RescueRefState, "none">> {
  // Step 1: non-empty repo_root and ref under refs/orchestrator/
  if (
    typeof repoRoot !== "string" ||
    repoRoot.trim().length === 0 ||
    typeof ref !== "string" ||
    !ref.startsWith(RESCUE_REF_PREFIX)
  ) {
    return "unknown";
  }

  const timeoutMs = opts?.timeoutMs ?? RESCUE_PROBE_TIMEOUT_MS;
  const deadlineMs = opts?.deadlineMs;
  const now = opts?.now ?? Date.now;
  const resolveRealpath = opts?.realpath ?? fsRealpath;

  // Step 2: verify repoRoot is the actual repository root (guards against a
  // deleted `.git` falling through to an enclosing foreign repository).
  const t2 = remainingTimeout(timeoutMs, deadlineMs, now);
  if (t2 === null) return "unknown";

  let r2: BbCliResult;
  try {
    r2 = await cmd.run(
      "git",
      ["-C", repoRoot, "rev-parse", "--path-format=absolute", "--git-common-dir"],
      { timeoutMs: t2 },
    );
  } catch {
    return "unknown";
  }
  if (!isCleanCmdResult(r2) || r2.exitCode !== 0) return "unknown";

  const commonRaw = r2.stdout.trim();
  if (!commonRaw) return "unknown";
  const commonClean =
    commonRaw.length > 1 ? commonRaw.replace(/\/+$/, "") : commonRaw;
  const commonDir = isAbsolute(commonClean)
    ? commonClean
    : join(repoRoot, commonClean);
  const derivedRoot =
    basename(commonDir) === ".git" ? dirname(commonDir) : commonDir;

  try {
    const [realRepo, realDerived] = await Promise.all([
      resolveRealpath(repoRoot),
      resolveRealpath(derivedRoot),
    ]);
    if (realRepo !== realDerived) return "unknown";
  } catch {
    return "unknown";
  }

  // Step 3: git show-ref --verify --quiet <ref>
  const t3 = remainingTimeout(timeoutMs, deadlineMs, now);
  if (t3 === null) return "unknown";

  let r3: BbCliResult;
  try {
    r3 = await cmd.run(
      "git",
      ["-C", repoRoot, "show-ref", "--verify", "--quiet", ref],
      { timeoutMs: t3 },
    );
  } catch {
    return "unknown";
  }
  if (!isCleanCmdResult(r3)) return "unknown";
  if (r3.exitCode === 0) return "present";
  if (r3.exitCode !== 1) return "unknown";

  // Step 4: git show-ref --exists <ref> (git >= 2.43: 2 = missing, 0 = present,
  // 1 = read/corrupt error, 129 = unsupported on older git -> unknown).
  const t4 = remainingTimeout(timeoutMs, deadlineMs, now);
  if (t4 === null) return "unknown";

  let r4: BbCliResult;
  try {
    r4 = await cmd.run("git", ["-C", repoRoot, "show-ref", "--exists", ref], {
      timeoutMs: t4,
    });
  } catch {
    return "unknown";
  }
  if (!isCleanCmdResult(r4)) return "unknown";
  if (r4.exitCode === 0) return "present";
  if (r4.exitCode === 2) return "missing";
  return "unknown";
}

/**
 * §54.2 пп. 1, 6: probe unique `(repoRoot, ref)` pairs in priority order with
 * bounded concurrency, per-call timeout, and total request budget.
 */
export async function probeRescueRefs(
  cmd: CmdRunner,
  pairs: readonly { repoRoot: string | null; ref: string }[],
  opts?: RescueProbeBatchOptions,
): Promise<Map<string, Exclude<RescueRefState, "none">>> {
  const results = new Map<string, Exclude<RescueRefState, "none">>();
  const unique: { key: string; repoRoot: string | null; ref: string }[] = [];
  const seen = new Set<string>();

  for (const pair of pairs) {
    const key = rescueProbeKey(pair.repoRoot, pair.ref);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push({ key, repoRoot: pair.repoRoot, ref: pair.ref });
  }

  if (unique.length === 0) return results;

  const now = opts?.now ?? Date.now;
  const timeoutMs = opts?.timeoutMs ?? RESCUE_PROBE_TIMEOUT_MS;
  const budgetMs = opts?.budgetMs ?? RESCUE_PROBE_BUDGET_MS;
  const concurrency = Math.max(
    1,
    opts?.concurrency ?? RESCUE_PROBE_CONCURRENCY,
  );
  const deadlineMs = now() + budgetMs;

  let nextIndex = 0;
  const worker = async () => {
    while (true) {
      const idx = nextIndex++;
      if (idx >= unique.length) return;
      const item = unique[idx]!;
      if (now() >= deadlineMs) {
        results.set(item.key, "unknown");
        continue;
      }
      const state = await probeRescueRef(cmd, item.repoRoot, item.ref, {
        timeoutMs,
        deadlineMs,
        now,
        realpath: opts?.realpath,
      });
      results.set(item.key, state);
    }
  };

  const workerCount = Math.min(concurrency, unique.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

/**
 * §54.2 п.1: filter pending rows whose protection outcome actually depends on
 * git ref probing (rows with `notified === 0`, non-null `ref`, and not already
 * released by Rule B).
 */
export function selectGitProbeCandidates(
  rows: readonly JanitorRescueRow[],
  now: number,
): { repoRoot: string | null; ref: string }[] {
  const out: { repoRoot: string | null; ref: string }[] = [];
  for (const row of rows) {
    if (row.notified !== 0 || row.ref === null) continue;
    // Skip git when Rule B already releases the row.
    if (!rescueHold(row, now, "unknown").protects) continue;
    out.push({ repoRoot: row.repo_root, ref: row.ref });
  }
  return out;
}

/**
 * §54.3: evaluate active rescue protection with double-read consistency around
 * async git probing.
 *
 * - Reads pending (`notified = 0`) rows before probing git and again right
 *   before building the response.
 * - A row inserted during probing keeps protection (never inherits a prior
 *   `"missing"` result for the same ref).
 * - A row closed during probing is absent from the second read and does not
 *   hold its thread.
 */
export async function evaluateRescueProtection(
  readPending: () => JanitorRescueRow[],
  cmd: CmdRunner,
  opts?: RescueProbeBatchOptions,
): Promise<RescueProtectionResult> {
  const now = opts?.now ?? Date.now;
  const rowsBefore = readPending();
  const beforeIds = new Set(rowsBefore.map((r) => r.id));
  const t1 = now();

  const candidates = selectGitProbeCandidates(rowsBefore, t1);
  const refStates =
    candidates.length > 0
      ? await probeRescueRefs(cmd, candidates, { ...opts, now })
      : new Map<string, Exclude<RescueRefState, "none">>();

  const rowsAfter = readPending();
  const t2 = now();

  const recordedAtByThread = new Map<string, number>();
  for (const row of rowsAfter) {
    if (row.notified !== 0) continue;
    const refState: RescueRefState =
      row.ref === null
        ? "none"
        : beforeIds.has(row.id)
          ? (refStates.get(rescueProbeKey(row.repo_root, row.ref)) ?? "unknown")
          : "unknown";
    const decision = rescueHold(row, t2, refState);
    if (!decision.protects) continue;

    const validTs =
      Number.isFinite(row.created_at) && row.created_at > 0
        ? row.created_at
        : 0;
    const prev = recordedAtByThread.get(row.thread_id);
    if (prev === undefined || validTs > prev) {
      recordedAtByThread.set(row.thread_id, validTs);
    }
  }

  const undeliveredRescueThreadIds = Array.from(recordedAtByThread.keys());
  const undeliveredRescueRecordedAtMs: Record<string, number> = {};
  for (const [threadId, ts] of recordedAtByThread) {
    undeliveredRescueRecordedAtMs[threadId] = ts;
  }

  return {
    undeliveredRescueThreadIds,
    undeliveredRescueRecordedAtMs,
  };
}

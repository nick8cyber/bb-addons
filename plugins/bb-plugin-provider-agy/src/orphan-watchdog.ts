/**
 * The pure half of the orphaned-command watchdog (provider-agy-acp §14,
 * ADR-0102): thresholds, the wait/nudge/stop verdict, the answer table for
 * steers, the `brain/` walk and the texts. Everything that touches a session
 * or the bridge lives in acp-wrapper.ts. No relative imports: the harness
 * loads this file straight from source.
 */
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

export const DEFAULT_ORPHAN_IDLE_MS = 3_600_000;
export const DEFAULT_ORPHAN_GRACE_MS = 180_000;
/** How long step 2 waits for the bridge's answer to its thread/stop. */
export const ORPHAN_STOP_TIMEOUT_MS = 15_000;

const MIN_PERIOD_MS = 20;
const MAX_PERIOD_MS = 60_000;
const MAX_LISTED_IDS = 5;

/** Tools `agy` keeps open in silence until their timer or workflow fires. */
const QUIET_TOOLS: ReadonlySet<string> = new Set(["schedule", "run_workflow"]);

export interface OrphanThresholds {
  /** 0 turns the watchdog off. */
  idleMs: number;
  graceMs: number;
}

function wholeNumber(raw: string | undefined, min: number): number | null {
  const text = raw?.trim() ?? "";
  if (!/^\d+$/u.test(text)) {
    return null;
  }
  const value = Number(text);
  return Number.isSafeInteger(value) && value >= min ? value : null;
}

export function readOrphanThresholds(
  env: Record<string, string | undefined>,
): OrphanThresholds {
  return {
    idleMs:
      wholeNumber(env.AGY_ORPHAN_COMMAND_IDLE_MS, 0) ?? DEFAULT_ORPHAN_IDLE_MS,
    graceMs:
      wholeNumber(env.AGY_ORPHAN_COMMAND_GRACE_MS, 1) ??
      DEFAULT_ORPHAN_GRACE_MS,
  };
}

export function orphanCheckPeriodMs({
  idleMs,
  graceMs,
}: OrphanThresholds): number {
  return Math.min(
    MAX_PERIOD_MS,
    Math.max(MIN_PERIOD_MS, Math.floor(Math.min(idleMs, graceMs) / 3)),
  );
}

export type OrphanVerdict = "wait" | "nudge" | "stop";

/**
 * What the silence means for a turn that is otherwise free to be judged. A
 * verdict other than "wait" still has to pass the native-subagent check,
 * which reads the disk and so comes last (§14.3 п.7).
 */
export function orphanVerdict(
  turn: {
    openCommands: number;
    suspectCommands: number;
    openTools: Iterable<string>;
    lastActivityAtMs: number;
    nudge: { graceFromMs: number } | null;
  },
  { idleMs, graceMs }: OrphanThresholds,
  nowMs: number,
): OrphanVerdict {
  if (idleMs === 0 || turn.openCommands + turn.suspectCommands === 0) {
    return "wait";
  }
  for (const tool of turn.openTools) {
    if (QUIET_TOOLS.has(tool)) {
      return "wait";
    }
  }
  if (turn.nudge !== null) {
    return nowMs - turn.nudge.graceFromMs >= graceMs ? "stop" : "wait";
  }
  return nowMs - turn.lastActivityAtMs >= idleMs ? "nudge" : "wait";
}

/**
 * What to do with the bridge's answer to a user's steer (§14.2 п.7):
 * - `confirm` — pass it on; the daemon must never get a second one;
 * - `reject` — pass the error on and forget the steer;
 * - `suppress` — keep the steer: its replay after step 2 answers instead.
 */
export function steerResponseAction(
  answer: "result" | "error",
  orphanStop: boolean,
): "confirm" | "reject" | "suppress" {
  if (answer === "result") {
    return "confirm";
  }
  return orphanStop ? "suppress" : "reject";
}

function isMissing(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/**
 * Whether some conversation in `brain/` other than `skip` wrote its journal
 * at or after `sinceMs`. A missing directory or journal is silence; any other
 * failure is thrown — the caller must not act on what it could not read.
 */
export function hasFreshTranscript(
  brainDir: string,
  skip: ReadonlySet<string>,
  sinceMs: number,
): boolean {
  let names: string[];
  try {
    names = readdirSync(brainDir);
  } catch (error) {
    if (isMissing(error)) {
      return false;
    }
    throw error;
  }
  for (const name of names) {
    if (skip.has(name)) {
      continue;
    }
    try {
      const { mtimeMs } = statSync(
        join(brainDir, name, ".system_generated", "logs", "transcript.jsonl"),
      );
      if (mtimeMs > sinceMs) {
        return true;
      }
    } catch (error) {
      if (!isMissing(error)) {
        throw error;
      }
    }
  }
  return false;
}

export function listCommandIds(ids: Iterable<string>): string {
  const all = [...ids];
  const listed = all.slice(0, MAX_LISTED_IDS);
  if (all.length > listed.length) {
    listed.push(`+${all.length - listed.length} more`);
  }
  return listed.join(", ");
}

export function nudgePrompt(ids: string): string {
  return `[provider-agy:watchdog] Turn has been idle with unfinished background command(s) (${ids}) holding the turn open. Check manage_task and kill any hung non-daemon command, or continue if intentional.`;
}

export function nudgeWarning(
  idleFor: string,
  ids: string,
): { summary: string; details: string } {
  return {
    summary: `Turn idle for ${idleFor} with unfinished background command(s) — reminding the agent.`,
    details: `Command ids: ${ids}`,
  };
}

export function stopWarning(ids: string): { summary: string; details: string } {
  return {
    summary: "Turn did not respond — stopping it to release the thread.",
    details: `Command ids: ${ids}. The conversation continues with the next message.`,
  };
}

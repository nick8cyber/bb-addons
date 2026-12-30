/**
 * Runner for the `bb` CLI: `bb tasks dispatch`, `bb thread update`,
 * `bb thread options`, `bb tasks preset`, `bb tasks comment`. The binary is
 * `BB_CLI` when set, else `bb` on PATH (spec §4).
 *
 * The interface is a seam for tests — the plugin never shells out directly
 * elsewhere, so tests inject a fake runner.
 */
import { execFile } from "node:child_process";
import { OrchestratorError } from "./errors.js";

export interface BbCliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  /** Raw stdout bytes when the caller requested `encoding: "buffer"`. */
  stdoutBuffer?: Buffer;
  /**
   * The process was killed by the timeout. Dispatch treats this differently
   * from an explicit CLI failure: the thread may already exist (§4 step 3).
   */
  timedOut?: boolean;
  /** Signal that terminated the process (e.g. `"SIGKILL"`), populated by `createCmd` (§37.11 п.2). */
  signal?: NodeJS.Signals | null;
  /** Non-numeric process/stdio error code (`"ENOENT"`, `"EACCES"`, `"ERR_CHILD_PROCESS_STDIO_MAXBUFFER"`) or message, populated by `createCmd` (§37.11 п.2). */
  spawnError?: string;
}

export interface BbCli {
  run(args: string[], opts?: BbCliRunOptions): Promise<BbCliResult>;
}

export interface BbCliRunOptions {
  timeoutMs?: number;
  /** §52.4 п.5 (PLUG-591): variables the child must not inherit. */
  unsetEnv?: readonly string[];
}

const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_BUFFER = 8 * 1024 * 1024;

export function createBbCli(
  bin: string = process.env.BB_CLI ?? "bb",
  serverUrl?: () => string | undefined,
): BbCli {
  return {
    run: (args, opts) =>
      new Promise<BbCliResult>((resolve) => {
        // §4 r33.10 (PLUG-158/NET-36): plugin workers get a sanitized
        // `process.env` without `BB_SERVER_URL` — on an instance with a
        // non-default port the CLI would dial the default one. Every
        // call hands the CLI this server's loopback address explicitly;
        // the getter is resolved per call (it is bind-gated until the
        // server listens) with `process.env.BB_SERVER_URL` as fallback.
        const bbServerUrl = serverUrl?.() ?? process.env.BB_SERVER_URL;
        const env: NodeJS.ProcessEnv = {
          ...process.env,
          ...(bbServerUrl ? { BB_SERVER_URL: bbServerUrl } : {}),
        };
        for (const name of opts?.unsetEnv ?? []) delete env[name];
        execFile(
          bin,
          args,
          {
            timeout: opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
            maxBuffer: MAX_BUFFER,
            env,
          },
          (error, stdout, stderr) => {
            if (error && (error as NodeJS.ErrnoException).code === "ENOENT") {
              resolve({
                exitCode: 127,
                stdout: "",
                stderr: `bb CLI not found: ${bin}`,
              });
              return;
            }
            const timedOut = Boolean(error?.killed);
            resolve({
              exitCode:
                typeof error?.code === "number" ? error.code : error ? 1 : 0,
              stdout: String(stdout),
              stderr: timedOut
                ? `timed out after ${opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS}ms\n${String(stderr)}`
                : String(stderr),
              ...(timedOut ? { timedOut } : {}),
            });
          },
        );
      }),
  };
}

const label = (args: readonly string[]) => `bb ${args.join(" ")}`;

/** Run a CLI command whose failure is an error; returns stdout/stderr. */
export async function runChecked(
  cli: BbCli,
  args: string[],
  opts?: BbCliRunOptions,
): Promise<BbCliResult> {
  const res = await cli.run(args, opts);
  if (res.exitCode !== 0) {
    throw new OrchestratorError(
      "bb-cli-failed",
      `${label(args)} failed (exit ${res.exitCode}): ${
        res.stderr.trim() || res.stdout.trim() || "no output"
      }`,
    );
  }
  return res;
}

/** Run a `--json` CLI command and parse stdout. */
export async function runJson<T>(
  cli: BbCli,
  args: string[],
  opts?: BbCliRunOptions,
): Promise<T> {
  const res = await runChecked(cli, args, opts);
  const text = res.stdout.trim();
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new OrchestratorError(
      "bb-cli-output",
      `${label(args)} did not return JSON: ${text.slice(0, 200)}`,
    );
  }
}

/**
 * §2.3: preset name/id → `modelId` from `bb tasks preset list --json` —
 * the model-matching source for a one-off preset's quota groups. An
 * unreadable list degrades to an empty map (name-only matching).
 */
export async function presetModelMap(
  cli: BbCli,
): Promise<Map<string, string | null>> {
  const map = new Map<string, string | null>();
  try {
    const res = await runJson<{
      presets?: { id?: string; name?: string; modelId?: string | null }[];
    }>(cli, ["tasks", "preset", "list", "--json"], { timeoutMs: 15_000 });
    for (const p of res.presets ?? []) {
      for (const key of [p.name, p.id]) {
        if (typeof key === "string") map.set(key, p.modelId ?? null);
      }
    }
  } catch {
    // degrade: no model data → name-only quota matching
  }
  return map;
}

export interface HandoffHistoryEntry {
  sourceThreadId: string;
  targetThreadId: string;
  targetProvider?: string;
  at: number;
  verification?: string;
}

export async function handoffHistory(cli: BbCli): Promise<HandoffHistoryEntry[]> {
  const result = await runJson<{ handoffs?: unknown[] }>(
    cli, ["handoff", "list", "--json"], { timeoutMs: 10_000 },
  );
  if (!Array.isArray(result?.handoffs)) {
    throw new OrchestratorError("bb-cli-output", "bb handoff list did not return handoffs");
  }
  return result.handoffs.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const { sourceThreadId, targetThreadId, targetProvider, at, verification } = entry as Record<string, unknown>;
    const time = typeof at === "number" ? at : typeof at === "string" ? Date.parse(at) : NaN;
    if (typeof sourceThreadId !== "string" || !sourceThreadId ||
        typeof targetThreadId !== "string" || !targetThreadId || !Number.isFinite(time)) return [];
    return [{
      sourceThreadId, targetThreadId, at: time,
      ...(typeof targetProvider === "string" ? { targetProvider } : {}),
      ...(typeof verification === "string" ? { verification } : {}),
    }];
  }).sort((a, b) => b.at - a.at);
}

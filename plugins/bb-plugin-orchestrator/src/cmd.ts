/**
 * Generic process runner for the release pipeline: `git`, `gh`,
 * `gitleaks` and `sh -c` check commands in the task's worktree. Same seam
 * idea as `bb-cli.ts` — the plugin never shells out directly elsewhere,
 * so tests inject a fake runner (or point a real one at a temp repo).
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { basename } from "node:path";
import type { BbCliResult } from "./bb-cli.js";

export interface CmdRunOptions {
  cwd?: string;
  timeoutMs?: number;
  /** Maximum stdout/stderr buffer in bytes (defaults to `CMD_MAX_BUFFER`). */
  maxBuffer?: number;
  /** Extra environment (merged over `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** Fed to the child's stdin (closed afterwards). */
  stdin?: string;
  /** §34.3: Clean environment — only variables in `env` are passed to child. */
  cleanEnv?: boolean;
  /** Return raw stdout Buffer via `stdoutBuffer` alongside `stdout`. */
  encoding?: "utf8" | "buffer";
}

export interface CmdPipeStage {
  file: string;
  args: string[];
}

export interface CmdPipeResult {
  ok: boolean;
  source: BbCliResult;
  sinks: BbCliResult[];
  timedOut?: boolean;
}

export interface PreparedCmdStage {
  file: string;
  args: string[];
  env: Record<string, string>;
}

/**
 * §63.6 А п.2 (PLUG-644): self-contained execution spec prepared by `cmd.ts`
 * (normalized git flags, `GIT_*`-stripped env, timeout, buffer cap, encoding)
 * so both direct execution and the out-of-process git launcher run identical commands.
 */
export interface PreparedCmdRun {
  file: string;
  args: string[];
  cwd?: string;
  env: Record<string, string>;
  timeoutMs: number;
  maxBuffer: number;
  stdin?: string;
  encoding: "utf8" | "buffer";
}

export interface PreparedCmdPipe {
  source: PreparedCmdStage;
  sinks: PreparedCmdStage[];
  cwd?: string;
  timeoutMs: number;
  maxBuffer: number;
  stdin?: string;
}

export interface CmdRunner {
  run(
    file: string,
    args: string[],
    opts?: CmdRunOptions,
  ): Promise<BbCliResult>;
  /**
   * §62.2 п.4 (PLUG-554): stream raw bytes from `source` stdout into every
   * sink's stdin simultaneously without buffering or UTF-8 recoding in JS.
   */
  pipe?(
    source: CmdPipeStage,
    sinks: readonly CmdPipeStage[],
    opts?: CmdRunOptions,
  ): Promise<CmdPipeResult>;
}

export const CMD_DEFAULT_TIMEOUT_MS = 60_000;
export const CMD_MAX_BUFFER = 16 * 1024 * 1024;

const DEFAULT_CMD_RUNNER = Symbol("orchestrator.defaultCmdRunner");

export function isDefaultCmdRunner(cmd: CmdRunner): boolean {
  return Boolean((cmd as unknown as Record<symbol, unknown>)[DEFAULT_CMD_RUNNER]);
}

const stripUndefinedEnv = (
  raw: NodeJS.ProcessEnv,
): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v !== undefined) out[k] = v;
  }
  return out;
};

/**
 * `process.env` minus every `GIT_*` variable. A stray inherited
 * `GIT_DIR`/`GIT_WORK_TREE`/`GIT_INDEX_FILE`/`GIT_COMMON_DIR`/
 * `GIT_NAMESPACE`/`GIT_OBJECT_DIRECTORY` (a hook exporting them, a
 * script run under `git -c`, a `git rebase` exec) retargets every
 * `git -C <copy>` probe at the wrong repository — status, reflog and
 * mergedness checks would pass against foreign state and a copy with
 * unpublished work could be dropped (PLUG-204). Inheritance-only:
 * an explicit `opts.env` (the rescue snapshot's temporary
 * `GIT_INDEX_FILE`) is merged afterwards and still wins.
 */
const envWithoutGit = (): NodeJS.ProcessEnv => {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (k.startsWith("GIT_")) delete env[k];
  }
  return env;
};

const normalizeStageArgs = (file: string, args: string[]): string[] =>
  basename(file) === "git"
    ? [
        "-c",
        "core.quotePath=false",
        "-c",
        "diff.mnemonicPrefix=false",
        ...args,
      ]
    : [...args];

const buildStageEnv = (
  file: string,
  opts?: CmdRunOptions,
): Record<string, string> =>
  opts?.cleanEnv
    ? opts?.env
      ? stripUndefinedEnv(opts.env)
      : {}
    : basename(file) === "git"
      ? stripUndefinedEnv({ ...envWithoutGit(), ...opts?.env })
      : opts?.env
        ? stripUndefinedEnv({ ...process.env, ...opts.env })
        : stripUndefinedEnv(process.env);

/** §63.6 А п.2: prepare a single command spec without spawning. */
export function prepareCmdRun(
  file: string,
  args: string[],
  opts?: CmdRunOptions,
): PreparedCmdRun {
  return {
    file,
    args: normalizeStageArgs(file, args),
    ...(opts?.cwd !== undefined ? { cwd: opts.cwd } : {}),
    env: buildStageEnv(file, opts),
    timeoutMs: opts?.timeoutMs ?? CMD_DEFAULT_TIMEOUT_MS,
    maxBuffer: opts?.maxBuffer ?? CMD_MAX_BUFFER,
    ...(opts?.stdin !== undefined ? { stdin: opts.stdin } : {}),
    encoding: opts?.encoding ?? "utf8",
  };
}

/** §63.6 А п.2: prepare a fan-out pipe command spec without spawning. */
export function prepareCmdPipe(
  source: CmdPipeStage,
  sinks: readonly CmdPipeStage[],
  opts?: CmdRunOptions,
): PreparedCmdPipe {
  return {
    source: {
      file: source.file,
      args: normalizeStageArgs(source.file, source.args),
      env: buildStageEnv(source.file, opts),
    },
    sinks: sinks.map((s) => ({
      file: s.file,
      args: normalizeStageArgs(s.file, s.args),
      env: buildStageEnv(s.file, opts),
    })),
    ...(opts?.cwd !== undefined ? { cwd: opts.cwd } : {}),
    timeoutMs: opts?.timeoutMs ?? CMD_DEFAULT_TIMEOUT_MS,
    maxBuffer: opts?.maxBuffer ?? CMD_MAX_BUFFER,
    ...(opts?.stdin !== undefined ? { stdin: opts.stdin } : {}),
  };
}

const killChild = (child: ChildProcess | null): void => {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  try {
    child.kill("SIGKILL");
  } catch {
    // already exited
  }
};

export function createCmd(): CmdRunner {
  const runner: CmdRunner = {
    run: (file, args, opts) => {
      const spec = prepareCmdRun(file, args, opts);
      return new Promise<BbCliResult>((resolve) => {
        const child = execFile(
          spec.file,
          // §17.4 (мелко 11): every `git` call gets neutral path
          // rendering — a user's `core.quotePath`/`diff.mnemonicPrefix`
          // config must not mangle paths the plugin parses (`ls-files`,
          // `status`, `worktree list`, merge-tree conflicts).
          spec.args,
          {
            cwd: spec.cwd,
            env: spec.env,
            timeout: spec.timeoutMs,
            killSignal: "SIGKILL",
            maxBuffer: spec.maxBuffer,
            ...(spec.encoding === "buffer" ? { encoding: "buffer" as const } : {}),
          },
          (error, stdout, stderr) => {
            if (error && (error as NodeJS.ErrnoException).code === "ENOENT") {
              resolve({
                exitCode: 127,
                stdout: "",
                stderr: `command not found: ${spec.file}`,
                spawnError: "ENOENT",
                ...(spec.encoding === "buffer" ? { stdoutBuffer: Buffer.alloc(0) } : {}),
              });
              return;
            }
            const timedOut = Boolean(error?.killed);
            const errCode = (error as NodeJS.ErrnoException | null)?.code;
            const signal =
              typeof error?.signal === "string" && error.signal.length > 0
                ? (error.signal as NodeJS.Signals)
                : undefined;
            const spawnError =
              typeof errCode === "string" && errCode.length > 0
                ? errCode
                : error && typeof errCode !== "number" && !signal
                  ? error.message || String(error)
                  : undefined;
            const stdoutBuf = Buffer.isBuffer(stdout) ? stdout : undefined;
            const stdoutStr = stdoutBuf ? stdoutBuf.toString("utf8") : String(stdout);
            const stderrStr = Buffer.isBuffer(stderr) ? stderr.toString("utf8") : String(stderr);
            resolve({
              exitCode:
                typeof error?.code === "number" ? error.code : error ? 1 : 0,
              stdout: stdoutStr,
              stderr: timedOut
                ? `timed out after ${spec.timeoutMs}ms\n${stderrStr}`
                : stderrStr,
              ...(stdoutBuf ? { stdoutBuffer: stdoutBuf } : {}),
              ...(timedOut ? { timedOut } : {}),
              ...(signal ? { signal } : {}),
              ...(spawnError ? { spawnError } : {}),
            });
          },
        );
        if (spec.stdin === undefined) {
          child.stdin?.end();
        } else {
          // a dead child may close the pipe early — not a run error
          child.stdin?.on("error", () => {});
          child.stdin?.end(spec.stdin);
        }
      });
    },

    pipe: (sourceStage, sinkStages, opts) => {
      const spec = prepareCmdPipe(sourceStage, sinkStages, opts);
      return new Promise<CmdPipeResult>((resolve) => {
        const timeoutMs = spec.timeoutMs;
        const maxBuffer = spec.maxBuffer;
        let timedOut = false;
        let aborted = false;
        let sourceEnded = false;

        const spawnStage = (stage: PreparedCmdStage): ChildProcess =>
          spawn(stage.file, stage.args, {
            cwd: spec.cwd,
            env: stage.env,
            stdio: ["pipe", "pipe", "pipe"],
          });

        const src = spawnStage(spec.source);
        const sinks = spec.sinks.map((s) => spawnStage(s));
        const allProcs: ChildProcess[] = [src, ...sinks];

        let srcStderrBytes = 0;
        const srcStderrChunks: Buffer[] = [];
        let srcSpawnError: string | undefined;
        let srcOverflow = false;

        const sinkStates = sinks.map(() => ({
          stdoutChunks: [] as Buffer[],
          stdoutBytes: 0,
          stderrChunks: [] as Buffer[],
          stderrBytes: 0,
          spawnError: undefined as string | undefined,
          overflow: false,
          closed: false,
          exitCode: null as number | null,
          signal: undefined as NodeJS.Signals | undefined,
        }));

        let srcClosed = false;
        let srcExitCode: number | null = null;
        let srcSignal: NodeJS.Signals | undefined;

        const pendingDrains = new Set<number>();

        const abortAll = (): void => {
          if (aborted) return;
          aborted = true;
          pendingDrains.clear();
          // Signal children before closing stdin pipes so a sink blocked on
          // stdin cannot race on EOF and exit 0 during an abort.
          for (const proc of allProcs) {
            killChild(proc);
          }
          try {
            src.stdout?.pause();
            src.stdout?.destroy();
          } catch {
            // ignore
          }
          try {
            src.stdin?.destroy();
          } catch {
            // ignore
          }
          for (const sink of sinks) {
            try {
              sink.stdin?.destroy();
            } catch {
              // ignore
            }
          }
        };

        const timer = setTimeout(() => {
          timedOut = true;
          abortAll();
        }, timeoutMs);

        let settledCount = 0;
        const totalProcs = allProcs.length;

        const maybeFinish = (): void => {
          if (settledCount < totalProcs) return;
          clearTimeout(timer);

          const srcStderr = Buffer.concat(srcStderrChunks).toString("utf8");
          const sourceResult: BbCliResult =
            srcSpawnError === "ENOENT"
              ? {
                  exitCode: 127,
                  stdout: "",
                  stderr: `command not found: ${spec.source.file}`,
                  spawnError: "ENOENT",
                }
              : {
                  exitCode:
                    srcExitCode !== null
                      ? srcExitCode
                      : srcSpawnError || srcSignal || timedOut || srcOverflow
                        ? 1
                        : 0,
                  stdout: "",
                  stderr: timedOut
                    ? `timed out after ${timeoutMs}ms\n${srcStderr}`
                    : srcStderr,
                  ...(timedOut ? { timedOut: true } : {}),
                  ...(srcSignal ? { signal: srcSignal } : {}),
                  ...(srcSpawnError
                    ? { spawnError: srcSpawnError }
                    : srcOverflow
                      ? { spawnError: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" }
                      : {}),
                };

          const sinkResults: BbCliResult[] = sinkStates.map((st, idx) => {
            const stage = spec.sinks[idx]!;
            const stderrStr = Buffer.concat(st.stderrChunks).toString("utf8");
            if (st.spawnError === "ENOENT") {
              return {
                exitCode: 127,
                stdout: "",
                stderr: `command not found: ${stage.file}`,
                spawnError: "ENOENT",
              };
            }
            return {
              exitCode:
                st.exitCode !== null
                  ? st.exitCode
                  : st.spawnError || st.signal || timedOut || st.overflow
                    ? 1
                    : 0,
              stdout: Buffer.concat(st.stdoutChunks).toString("utf8"),
              stderr: timedOut
                ? `timed out after ${timeoutMs}ms\n${stderrStr}`
                : stderrStr,
              ...(timedOut ? { timedOut: true } : {}),
              ...(st.signal ? { signal: st.signal } : {}),
              ...(st.spawnError
                ? { spawnError: st.spawnError }
                : st.overflow
                  ? { spawnError: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" }
                  : {}),
            };
          });

          const ok =
            !timedOut &&
            !aborted &&
            !srcOverflow &&
            sourceResult.exitCode === 0 &&
            !sourceResult.signal &&
            !sourceResult.spawnError &&
            sinkResults.every(
              (r, idx) =>
                !sinkStates[idx]!.overflow &&
                r.exitCode === 0 &&
                !r.signal &&
                !r.spawnError,
            );

          resolve({
            ok,
            source: sourceResult,
            sinks: sinkResults,
            ...(timedOut ? { timedOut: true } : {}),
          });
        };

        const markSrcSettled = (): void => {
          if (srcClosed) return;
          srcClosed = true;
          settledCount += 1;
          maybeFinish();
        };

        const markSinkSettled = (idx: number): void => {
          const st = sinkStates[idx]!;
          if (st.closed) return;
          st.closed = true;
          pendingDrains.delete(idx);
          settledCount += 1;
          maybeFinish();
        };

        // Attach error handlers on every stdin against uncaught EPIPE.
        src.stdin?.on("error", () => {});
        for (let i = 0; i < sinks.length; i++) {
          const sink = sinks[i]!;
          sink.stdin?.on("error", () => {
            pendingDrains.delete(i);
            abortAll();
          });
          sink.stdin?.on("drain", () => {
            pendingDrains.delete(i);
            if (pendingDrains.size === 0 && !aborted && !sourceEnded) {
              src.stdout?.resume();
            }
          });
        }

        // Source stdout -> fan out raw Buffer chunks to all sinks with backpressure.
        src.stdout?.on("data", (chunk: Buffer) => {
          if (aborted) return;
          let needsPause = false;
          for (let i = 0; i < sinks.length; i++) {
            const stdin = sinks[i]!.stdin;
            if (!stdin || stdin.destroyed || !stdin.writable) {
              abortAll();
              return;
            }
            const ok = stdin.write(chunk);
            if (!ok) {
              pendingDrains.add(i);
              needsPause = true;
            }
          }
          if (needsPause && !aborted) {
            src.stdout?.pause();
          }
        });

        src.stdout?.on("end", () => {
          sourceEnded = true;
          for (const sink of sinks) {
            try {
              if (sink.stdin && !sink.stdin.destroyed) {
                sink.stdin.end();
              }
            } catch {
              // ignore
            }
          }
        });

        src.stdout?.on("error", () => {
          abortAll();
        });

        src.stderr?.on("data", (chunk: Buffer) => {
          if (srcStderrBytes + chunk.length <= maxBuffer) {
            srcStderrChunks.push(chunk);
            srcStderrBytes += chunk.length;
          } else {
            srcOverflow = true;
            abortAll();
          }
        });

        src.on("error", (err: NodeJS.ErrnoException) => {
          srcSpawnError = err.code || err.message || String(err);
          abortAll();
          markSrcSettled();
        });

        src.on("close", (code, signal) => {
          srcExitCode = code;
          if (signal) srcSignal = signal;
          if (code !== 0 || signal) {
            abortAll();
          }
          markSrcSettled();
        });

        for (let i = 0; i < sinks.length; i++) {
          const sink = sinks[i]!;
          const st = sinkStates[i]!;

          sink.stdout?.on("data", (chunk: Buffer) => {
            if (st.stdoutBytes + chunk.length <= maxBuffer) {
              st.stdoutChunks.push(chunk);
              st.stdoutBytes += chunk.length;
            } else {
              st.overflow = true;
              abortAll();
            }
          });

          sink.stderr?.on("data", (chunk: Buffer) => {
            if (st.stderrBytes + chunk.length <= maxBuffer) {
              st.stderrChunks.push(chunk);
              st.stderrBytes += chunk.length;
            } else {
              st.overflow = true;
              abortAll();
            }
          });

          sink.on("error", (err: NodeJS.ErrnoException) => {
            st.spawnError = err.code || err.message || String(err);
            abortAll();
            markSinkSettled(i);
          });

          sink.on("close", (code, signal) => {
            st.exitCode = code;
            if (signal) st.signal = signal;
            if (code !== 0 || signal) {
              abortAll();
            }
            markSinkSettled(i);
          });
        }

        // Feed source stdin after all listeners are attached.
        if (spec.stdin === undefined) {
          src.stdin?.end();
        } else {
          src.stdin?.end(spec.stdin);
        }
      });
    },
  };
  Object.defineProperty(runner, DEFAULT_CMD_RUNNER, {
    value: true,
    enumerable: false,
  });
  return runner;
}

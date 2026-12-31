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

const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_BUFFER = 16 * 1024 * 1024;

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
    : args;

const buildStageEnv = (
  file: string,
  opts?: CmdRunOptions,
): NodeJS.ProcessEnv | undefined =>
  opts?.cleanEnv
    ? opts?.env
      ? { ...opts.env }
      : {}
    : basename(file) === "git"
      ? { ...envWithoutGit(), ...opts?.env }
      : opts?.env
        ? { ...process.env, ...opts.env }
        : undefined;

const killChild = (child: ChildProcess | null): void => {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  try {
    child.kill("SIGKILL");
  } catch {
    // already exited
  }
};

export function createCmd(): CmdRunner {
  return {
    run: (file, args, opts) =>
      new Promise<BbCliResult>((resolve) => {
        const child = execFile(
          file,
          // §17.4 (мелко 11): every `git` call gets neutral path
          // rendering — a user's `core.quotePath`/`diff.mnemonicPrefix`
          // config must not mangle paths the plugin parses (`ls-files`,
          // `status`, `worktree list`, merge-tree conflicts).
          normalizeStageArgs(file, args),
          {
            cwd: opts?.cwd,
            env: buildStageEnv(file, opts),
            timeout: opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
            killSignal: "SIGKILL",
            maxBuffer: MAX_BUFFER,
            ...(opts?.encoding === "buffer" ? { encoding: "buffer" as const } : {}),
          },
          (error, stdout, stderr) => {
            if (error && (error as NodeJS.ErrnoException).code === "ENOENT") {
              resolve({
                exitCode: 127,
                stdout: "",
                stderr: `command not found: ${file}`,
                spawnError: "ENOENT",
                ...(opts?.encoding === "buffer" ? { stdoutBuffer: Buffer.alloc(0) } : {}),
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
                ? `timed out after ${opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS}ms\n${stderrStr}`
                : stderrStr,
              ...(stdoutBuf ? { stdoutBuffer: stdoutBuf } : {}),
              ...(timedOut ? { timedOut } : {}),
              ...(signal ? { signal } : {}),
              ...(spawnError ? { spawnError } : {}),
            });
          },
        );
        if (opts?.stdin === undefined) {
          child.stdin?.end();
        } else {
          // a dead child may close the pipe early — not a run error
          child.stdin?.on("error", () => {});
          child.stdin?.end(opts.stdin);
        }
      }),

    pipe: (sourceStage, sinkStages, opts) =>
      new Promise<CmdPipeResult>((resolve) => {
        const timeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
        let timedOut = false;
        let aborted = false;
        let sourceEnded = false;

        const spawnStage = (stage: CmdPipeStage): ChildProcess =>
          spawn(stage.file, normalizeStageArgs(stage.file, stage.args), {
            cwd: opts?.cwd,
            env: buildStageEnv(stage.file, opts),
            stdio: ["pipe", "pipe", "pipe"],
          });

        const src = spawnStage(sourceStage);
        const sinks = sinkStages.map((s) => spawnStage(s));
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
          for (const proc of allProcs) {
            killChild(proc);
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
                  stderr: `command not found: ${sourceStage.file}`,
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
            const stage = sinkStages[idx]!;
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
          if (srcStderrBytes + chunk.length <= MAX_BUFFER) {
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
            if (st.stdoutBytes + chunk.length <= MAX_BUFFER) {
              st.stdoutChunks.push(chunk);
              st.stdoutBytes += chunk.length;
            } else {
              st.overflow = true;
              abortAll();
            }
          });

          sink.stderr?.on("data", (chunk: Buffer) => {
            if (st.stderrBytes + chunk.length <= MAX_BUFFER) {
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
        if (opts?.stdin === undefined) {
          src.stdin?.end();
        } else {
          src.stdin?.end(opts.stdin);
        }
      }),
  };
}

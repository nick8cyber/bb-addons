/**
 * §63.6 А (PLUG-644): out-of-process git command launcher for janitor passes.
 *
 * Spawning hundreds of `git` processes directly from the large BB server
 * stalls its event loop (~100 ms per `fork`). Instead, each janitor pass
 * keeps `JANITOR_LAUNCHERS` (2) tiny Node helper processes alive for the pass
 * and routes read-only `runCmd` calls (`run` and `pipe`) through them while
 * preparing all arguments, `GIT_*`-stripped env, timeouts and buffer caps in
 * `src/cmd.ts`.
 *
 * Failure contract (§63.6 А п.5):
 * - First unexpected helper death: its in-flight commands settle with a
 *   non-zero error result ("unproven") and the helper is restarted once.
 * - Second unexpected death in the same pass: all helpers are torn down and
 *   every in-flight and future call rejects with `GitLauncherFailedError`
 *   (`git-launcher-failed`), cancelling the pass without falling back to
 *   direct spawns.
 */
import { fork, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { BbCliResult } from "./bb-cli.js";
import {
  prepareCmdPipe,
  prepareCmdRun,
  type CmdPipeResult,
  type CmdPipeStage,
  type CmdRunOptions,
  type CmdRunner,
  type PreparedCmdPipe,
  type PreparedCmdRun,
} from "./cmd.js";

/** §63.6 А п.1 (PLUG-644): number of helper Node processes per janitor pass. */
export const JANITOR_LAUNCHERS = 2;

/**
 * Resolves identically both from `src/git-launcher.ts` and from the bundled
 * `dist/server.js` (same `../<dir>` pattern as `src/hooks.ts` and `src/role-packs.ts`).
 */
export const LAUNCHER_CHILD_PATH = fileURLToPath(
  new URL("../launcher/child.mjs", import.meta.url),
);

export class GitLauncherFailedError extends Error {
  readonly code = "git-launcher-failed" as const;
  constructor(message = "git-launcher-failed") {
    super(message);
    this.name = "GitLauncherFailedError";
  }
}

export function isGitLauncherFailedError(
  err: unknown,
): err is GitLauncherFailedError {
  return (
    err instanceof GitLauncherFailedError ||
    (err instanceof Error &&
      (err as { code?: unknown }).code === "git-launcher-failed")
  );
}

export interface GitLauncherOptions {
  count?: number;
  scriptPath?: string;
  maxRestarts?: number;
  log?: { warn?(msg: string): void; info?(msg: string): void };
  onRestart?: (restarts: number) => void;
  onFatal?: (err: GitLauncherFailedError) => void;
}

export interface GitLauncher extends CmdRunner {
  pipe(
    source: CmdPipeStage,
    sinks: readonly CmdPipeStage[],
    opts?: CmdRunOptions,
  ): Promise<CmdPipeResult>;
  close(): Promise<void>;
  pids(): number[];
  restarts(): number;
  failed(): boolean;
  fatalError(): GitLauncherFailedError | null;
}

type PendingCall =
  | {
      kind: "run";
      encoding: "utf8" | "buffer";
      resolve: (res: BbCliResult) => void;
      reject: (err: Error) => void;
    }
  | {
      kind: "pipe";
      sinkCount: number;
      resolve: (res: CmdPipeResult) => void;
      reject: (err: Error) => void;
    };

interface WorkerSlot {
  index: number;
  child: ChildProcess;
  exited: boolean;
  handledDeath: boolean;
  exitPromise: Promise<void>;
  inFlight: Map<number, PendingCall>;
}

const normalizeBufferField = (res: BbCliResult): BbCliResult => {
  const raw: unknown = res.stdoutBuffer;
  if (raw instanceof Uint8Array && !Buffer.isBuffer(raw)) {
    return {
      ...res,
      stdoutBuffer: Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength),
    };
  }
  return res;
};

const unprovenRunResult = (
  encoding: "utf8" | "buffer",
  detail: string,
): BbCliResult => ({
  exitCode: 1,
  stdout: "",
  stderr: detail,
  spawnError: "ELAUNCHER",
  ...(encoding === "buffer" ? { stdoutBuffer: Buffer.alloc(0) } : {}),
});

const unprovenPipeResult = (
  sinkCount: number,
  detail: string,
): CmdPipeResult => ({
  ok: false,
  source: unprovenRunResult("utf8", detail),
  sinks: Array.from({ length: sinkCount }, () =>
    unprovenRunResult("utf8", detail),
  ),
});

const killWorkerProcess = (child: ChildProcess): void => {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const pid = child.pid;
  if (pid && process.platform !== "win32") {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // fall through to direct kill
    }
  }
  try {
    child.kill("SIGKILL");
  } catch {
    // already exited
  }
};

export function createGitLauncher(opts: GitLauncherOptions = {}): GitLauncher {
  const count = Math.max(1, Math.floor(opts.count ?? JANITOR_LAUNCHERS));
  const scriptPath = opts.scriptPath ?? LAUNCHER_CHILD_PATH;
  const maxRestarts = Math.max(0, Math.floor(opts.maxRestarts ?? 1));
  const log = opts.log;

  let nextId = 1;
  let rrCursor = 0;
  let restartCount = 0;
  let closing = false;
  let fatalErr: GitLauncherFailedError | null = null;
  let closePromise: Promise<void> | null = null;

  const slots: WorkerSlot[] = [];

  const failAllFatal = (reason: string): void => {
    if (!fatalErr) {
      fatalErr = new GitLauncherFailedError(
        `git-launcher-failed: ${reason}`,
      );
      log?.warn?.(
        `orchestrator janitor: git launcher failed (${reason}); aborting pass`,
      );
      opts.onFatal?.(fatalErr);
    }
    for (const slot of slots) {
      for (const pending of slot.inFlight.values()) {
        pending.reject(fatalErr);
      }
      slot.inFlight.clear();
      killWorkerProcess(slot.child);
    }
  };

  const spawnSlot = (index: number): WorkerSlot => {
    const child = fork(scriptPath, [], {
      execArgv: [],
      stdio: ["pipe", "ignore", "pipe", "ipc"],
      serialization: "advanced",
      detached: process.platform !== "win32",
    });
    // Drain stderr so an unexpected diagnostic line never stalls the child pipe.
    child.stderr?.on("data", () => {});
    child.stdin?.on("error", () => {});

    let resolveExit!: () => void;
    const exitPromise = new Promise<void>((r) => {
      resolveExit = r;
    });

    const slot: WorkerSlot = {
      index,
      child,
      exited: false,
      handledDeath: false,
      exitPromise,
      inFlight: new Map(),
    };

    const handleDeath = (reason: string): void => {
      if (slot.handledDeath) return;
      slot.handledDeath = true;
      slot.exited = true;

      if (closing) {
        for (const pending of slot.inFlight.values()) {
          if (pending.kind === "run") {
            pending.resolve(
              unprovenRunResult(pending.encoding, "git launcher closed"),
            );
          } else {
            pending.resolve(
              unprovenPipeResult(pending.sinkCount, "git launcher closed"),
            );
          }
        }
        slot.inFlight.clear();
        return;
      }

      if (fatalErr) {
        for (const pending of slot.inFlight.values()) {
          pending.reject(fatalErr);
        }
        slot.inFlight.clear();
        return;
      }

      if (restartCount < maxRestarts) {
        restartCount += 1;
        log?.warn?.(
          `orchestrator janitor: git launcher exited (${reason}), restarting (${restartCount}/${maxRestarts})`,
        );
        opts.onRestart?.(restartCount);
        const detail = `git launcher exited unexpectedly (${reason})`;
        for (const pending of slot.inFlight.values()) {
          if (pending.kind === "run") {
            pending.resolve(unprovenRunResult(pending.encoding, detail));
          } else {
            pending.resolve(unprovenPipeResult(pending.sinkCount, detail));
          }
        }
        slot.inFlight.clear();
        // Respawn replacement helper in the same slot.
        slots[index] = spawnSlot(index);
        return;
      }

      failAllFatal(reason);
    };

    child.on("message", (msg: unknown) => {
      if (!msg || typeof msg !== "object") return;
      const record = msg as { type?: unknown; id?: unknown; result?: unknown };
      if (record.type !== "result" || typeof record.id !== "number") return;
      const pending = slot.inFlight.get(record.id);
      if (!pending) return;
      slot.inFlight.delete(record.id);
      if (pending.kind === "run") {
        pending.resolve(normalizeBufferField(record.result as BbCliResult));
      } else {
        pending.resolve(record.result as CmdPipeResult);
      }
    });

    child.on("error", (err: NodeJS.ErrnoException) => {
      const reason = err.code || err.message || "spawn error";
      handleDeath(reason);
      resolveExit();
    });

    child.on("exit", (code, signal) => {
      const reason = signal
        ? `signal ${signal}`
        : `exit ${code ?? "unknown"}`;
      handleDeath(reason);
      resolveExit();
    });

    return slot;
  };

  for (let i = 0; i < count; i++) {
    slots.push(spawnSlot(i));
  }

  const pickSlot = (): WorkerSlot | null => {
    let best: WorkerSlot | null = null;
    for (let i = 0; i < slots.length; i++) {
      const idx = (rrCursor + i) % slots.length;
      const candidate = slots[idx]!;
      if (candidate.exited || !candidate.child.connected) continue;
      if (!best || candidate.inFlight.size < best.inFlight.size) {
        best = candidate;
      }
    }
    if (best) {
      rrCursor = (best.index + 1) % slots.length;
    }
    return best;
  };

  const dispatchRun = (spec: PreparedCmdRun): Promise<BbCliResult> => {
    if (fatalErr) return Promise.reject(fatalErr);
    if (closing) {
      return Promise.resolve(
        unprovenRunResult(spec.encoding, "git launcher closed"),
      );
    }
    const slot = pickSlot();
    if (!slot) {
      return Promise.resolve(
        unprovenRunResult(spec.encoding, "git launcher unavailable"),
      );
    }
    const id = nextId++;
    return new Promise<BbCliResult>((resolve, reject) => {
      slot.inFlight.set(id, {
        kind: "run",
        encoding: spec.encoding,
        resolve,
        reject,
      });
      try {
        slot.child.send({ type: "run", id, spec }, (err) => {
          if (err) {
            const p = slot.inFlight.get(id);
            if (!p) return;
            slot.inFlight.delete(id);
            if (fatalErr) {
              p.reject(fatalErr);
            } else if (p.kind === "run") {
              p.resolve(
                unprovenRunResult(
                  p.encoding,
                  `git launcher IPC error: ${err.message}`,
                ),
              );
            }
          }
        });
      } catch (e) {
        slot.inFlight.delete(id);
        if (fatalErr) {
          reject(fatalErr);
        } else {
          resolve(
            unprovenRunResult(
              spec.encoding,
              `git launcher send failed: ${e instanceof Error ? e.message : String(e)}`,
            ),
          );
        }
      }
    });
  };

  const dispatchPipe = (spec: PreparedCmdPipe): Promise<CmdPipeResult> => {
    if (fatalErr) return Promise.reject(fatalErr);
    if (closing) {
      return Promise.resolve(
        unprovenPipeResult(spec.sinks.length, "git launcher closed"),
      );
    }
    const slot = pickSlot();
    if (!slot) {
      return Promise.resolve(
        unprovenPipeResult(spec.sinks.length, "git launcher unavailable"),
      );
    }
    const id = nextId++;
    return new Promise<CmdPipeResult>((resolve, reject) => {
      slot.inFlight.set(id, {
        kind: "pipe",
        sinkCount: spec.sinks.length,
        resolve,
        reject,
      });
      try {
        slot.child.send({ type: "pipe", id, spec }, (err) => {
          if (err) {
            const p = slot.inFlight.get(id);
            if (!p) return;
            slot.inFlight.delete(id);
            if (fatalErr) {
              p.reject(fatalErr);
            } else if (p.kind === "pipe") {
              p.resolve(
                unprovenPipeResult(
                  p.sinkCount,
                  `git launcher IPC error: ${err.message}`,
                ),
              );
            }
          }
        });
      } catch (e) {
        slot.inFlight.delete(id);
        if (fatalErr) {
          reject(fatalErr);
        } else {
          resolve(
            unprovenPipeResult(
              spec.sinks.length,
              `git launcher send failed: ${e instanceof Error ? e.message : String(e)}`,
            ),
          );
        }
      }
    });
  };

  const close = (): Promise<void> => {
    if (closePromise) return closePromise;
    closing = true;
    const targets = [...slots];
    closePromise = Promise.all(
      targets.map(async (slot) => {
        for (const pending of slot.inFlight.values()) {
          if (fatalErr) {
            pending.reject(fatalErr);
          } else if (pending.kind === "run") {
            pending.resolve(
              unprovenRunResult(pending.encoding, "git launcher closed"),
            );
          } else {
            pending.resolve(
              unprovenPipeResult(pending.sinkCount, "git launcher closed"),
            );
          }
        }
        slot.inFlight.clear();
        if (slot.exited) return;
        try {
          if (slot.child.connected) {
            slot.child.send({ type: "shutdown" });
          }
        } catch {
          // ignore
        }
        try {
          slot.child.stdin?.end();
        } catch {
          // ignore
        }
        const timer = setTimeout(() => {
          killWorkerProcess(slot.child);
        }, 300);
        try {
          await slot.exitPromise;
        } finally {
          clearTimeout(timer);
        }
      }),
    ).then(() => {});
    return closePromise;
  };

  return {
    run: (file, args, runOpts) =>
      dispatchRun(prepareCmdRun(file, args, runOpts)),
    pipe: (source, sinks, pipeOpts) =>
      dispatchPipe(prepareCmdPipe(source, sinks, pipeOpts)),
    close,
    pids: () =>
      slots
        .filter((s) => !s.exited && typeof s.child.pid === "number")
        .map((s) => s.child.pid!),
    restarts: () => restartCount,
    failed: () => fatalErr !== null,
    fatalError: () => fatalErr,
  };
}

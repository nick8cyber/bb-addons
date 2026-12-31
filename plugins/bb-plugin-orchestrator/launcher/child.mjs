/**
 * §63.6 А (PLUG-644): lightweight out-of-process command launcher helper.
 * Self-contained ESM module using only Node built-in modules (no DB, no network).
 * Receives prepared command specs from `src/cmd.ts` over IPC, executes them in
 * this small Node process so `fork()` never stalls the large BB server process,
 * and cleans up all child commands immediately if the parent disappears.
 */
import { execFile, spawn } from "node:child_process";

const activeChildren = new Set();
let shuttingDown = false;

function killChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  try {
    child.kill("SIGKILL");
  } catch {
    // already exited
  }
}

function shutdown(forceGroupKill) {
  if (shuttingDown) return;
  shuttingDown = true;
  const hadActive = activeChildren.size > 0;
  for (const child of activeChildren) {
    killChild(child);
  }
  activeChildren.clear();
  if ((forceGroupKill || hadActive) && process.platform !== "win32") {
    try {
      // Helper runs as its own process group leader (`detached: true`), so
      // signalling `-process.pid` tears down every descendant too.
      process.kill(-process.pid, "SIGKILL");
    } catch {
      // fall through to process.exit
    }
  }
  process.exit(0);
}

process.on("disconnect", () => shutdown(true));
process.on("SIGTERM", () => shutdown(true));
process.on("SIGINT", () => shutdown(true));
if (process.stdin) {
  process.stdin.resume();
  process.stdin.on("end", () => shutdown(true));
  process.stdin.on("close", () => shutdown(true));
  process.stdin.on("error", () => shutdown(true));
}

function sendResult(id, result) {
  if (shuttingDown || !process.connected || typeof process.send !== "function") {
    return;
  }
  try {
    process.send({ type: "result", id, result });
  } catch {
    // parent channel closed
  }
}

function runPrepared(spec) {
  return new Promise((resolve) => {
    const child = execFile(
      spec.file,
      spec.args,
      {
        cwd: spec.cwd,
        env: spec.env,
        timeout: spec.timeoutMs,
        killSignal: "SIGKILL",
        maxBuffer: spec.maxBuffer,
        ...(spec.encoding === "buffer" ? { encoding: "buffer" } : {}),
      },
      (error, stdout, stderr) => {
        activeChildren.delete(child);
        if (error && error.code === "ENOENT") {
          resolve({
            exitCode: 127,
            stdout: "",
            stderr: `command not found: ${spec.file}`,
            spawnError: "ENOENT",
            ...(spec.encoding === "buffer"
              ? { stdoutBuffer: Buffer.alloc(0) }
              : {}),
          });
          return;
        }
        const timedOut = Boolean(error?.killed);
        const errCode = error?.code;
        const signal =
          typeof error?.signal === "string" && error.signal.length > 0
            ? error.signal
            : undefined;
        const spawnError =
          typeof errCode === "string" && errCode.length > 0
            ? errCode
            : error && typeof errCode !== "number" && !signal
              ? error.message || String(error)
              : undefined;
        const stdoutBuf = Buffer.isBuffer(stdout) ? stdout : undefined;
        const stdoutStr = stdoutBuf
          ? stdoutBuf.toString("utf8")
          : String(stdout);
        const stderrStr = Buffer.isBuffer(stderr)
          ? stderr.toString("utf8")
          : String(stderr);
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
    activeChildren.add(child);
    if (spec.stdin === undefined) {
      child.stdin?.end();
    } else {
      child.stdin?.on("error", () => {});
      child.stdin?.end(spec.stdin);
    }
  });
}

function pipePrepared(spec) {
  return new Promise((resolve) => {
    const timeoutMs = spec.timeoutMs;
    const maxBuffer = spec.maxBuffer;
    let timedOut = false;
    let aborted = false;
    let sourceEnded = false;

    const spawnStage = (stage) => {
      const proc = spawn(stage.file, stage.args, {
        cwd: spec.cwd,
        env: stage.env,
        stdio: ["pipe", "pipe", "pipe"],
      });
      activeChildren.add(proc);
      return proc;
    };

    const src = spawnStage(spec.source);
    const sinks = spec.sinks.map((s) => spawnStage(s));
    const allProcs = [src, ...sinks];

    let srcStderrBytes = 0;
    const srcStderrChunks = [];
    let srcSpawnError;
    let srcOverflow = false;

    const sinkStates = sinks.map(() => ({
      stdoutChunks: [],
      stdoutBytes: 0,
      stderrChunks: [],
      stderrBytes: 0,
      spawnError: undefined,
      overflow: false,
      closed: false,
      exitCode: null,
      signal: undefined,
    }));

    let srcClosed = false;
    let srcExitCode = null;
    let srcSignal;

    const pendingDrains = new Set();

    const abortAll = () => {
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

    const maybeFinish = () => {
      if (settledCount < totalProcs) return;
      clearTimeout(timer);
      for (const proc of allProcs) {
        activeChildren.delete(proc);
      }

      const srcStderr = Buffer.concat(srcStderrChunks).toString("utf8");
      const sourceResult =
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

      const sinkResults = sinkStates.map((st, idx) => {
        const stage = spec.sinks[idx];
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
            !sinkStates[idx].overflow &&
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

    const markSrcSettled = () => {
      if (srcClosed) return;
      srcClosed = true;
      activeChildren.delete(src);
      settledCount += 1;
      maybeFinish();
    };

    const markSinkSettled = (idx) => {
      const st = sinkStates[idx];
      if (st.closed) return;
      st.closed = true;
      activeChildren.delete(sinks[idx]);
      pendingDrains.delete(idx);
      settledCount += 1;
      maybeFinish();
    };

    src.stdin?.on("error", () => {});
    for (let i = 0; i < sinks.length; i++) {
      const sink = sinks[i];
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

    src.stdout?.on("data", (chunk) => {
      if (aborted) return;
      let needsPause = false;
      for (let i = 0; i < sinks.length; i++) {
        const stdin = sinks[i].stdin;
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

    src.stderr?.on("data", (chunk) => {
      if (srcStderrBytes + chunk.length <= maxBuffer) {
        srcStderrChunks.push(chunk);
        srcStderrBytes += chunk.length;
      } else {
        srcOverflow = true;
        abortAll();
      }
    });

    src.on("error", (err) => {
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
      const sink = sinks[i];
      const st = sinkStates[i];

      sink.stdout?.on("data", (chunk) => {
        if (st.stdoutBytes + chunk.length <= maxBuffer) {
          st.stdoutChunks.push(chunk);
          st.stdoutBytes += chunk.length;
        } else {
          st.overflow = true;
          abortAll();
        }
      });

      sink.stderr?.on("data", (chunk) => {
        if (st.stderrBytes + chunk.length <= maxBuffer) {
          st.stderrChunks.push(chunk);
          st.stderrBytes += chunk.length;
        } else {
          st.overflow = true;
          abortAll();
        }
      });

      sink.on("error", (err) => {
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

    if (spec.stdin === undefined) {
      src.stdin?.end();
    } else {
      src.stdin?.end(spec.stdin);
    }
  });
}

process.on("message", (msg) => {
  if (!msg || typeof msg !== "object" || shuttingDown) return;
  if (msg.type === "shutdown") {
    shutdown(activeChildren.size > 0);
    return;
  }
  if (msg.type === "run") {
    void runPrepared(msg.spec).then((result) => sendResult(msg.id, result));
    return;
  }
  if (msg.type === "pipe") {
    void pipePrepared(msg.spec).then((result) => sendResult(msg.id, result));
  }
});

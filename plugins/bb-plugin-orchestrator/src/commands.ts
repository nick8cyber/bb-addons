/**
 * orchestrator §18.2 (r32, PLUG-245): общий запускатель команд и журнал
 * `command_runs`. Одна запись журнала = один запуск (spawn detached —
 * каждая команда в своей группе процессов). queued переживает рестарт и
 * запускается заново; running после рестарта сверяется по pid +
 * proc_start — живая группа убивается (SIGTERM → killGraceMs → SIGKILL)
 * и запись уходит в interrupted; повтора команды нет.
 *
 * Произвольные команды запускаются только через этот запускатель:
 * argv списком без shell (sh -c — только если владелец сам так записал),
 * вывод в журнале и логах маскируется (maskCommandOutput).
 */
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { readdir, readFile, readlink, realpath } from "node:fs/promises";
import { isPluginDisposedError } from "./errors.js";
import { maskSecrets } from "./scan.js";
import { T_RU, type T } from "./i18n/index.js";
import type {
  CommandRunRow,
  CommandRunSpec,
  CommandRunStatus,
  DelegationStore,
  ReleaseRow,
} from "./store.js";

/** §18.2: вывод в журнале — хвост до 300 символов в одну строку. */
export const OUTPUT_TAIL_LIMIT = 300;
const RAW_OUTPUT_CAP = 256 * 1024;
export const DEFAULT_KILL_GRACE_MS = 10_000;

const CONTROL_CHARS = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

/**
 * Маскировка вывода/логов команды (§18.2): секреты сканера +
 * пароль в URL, токены glpat/Bearer/key=value; затем — одна строка
 * без управляющих символов, хвост ≤ 300.
 */
export function maskCommandOutput(text: string): string {
  let out = maskSecrets(text);
  out = out.replace(
    /((?:https?|ssh|git):\/\/[^/\s:@]+):[^/\s@]+@/g,
    "$1:***@",
  );
  out = out.replace(/\bglpat-[A-Za-z0-9_-]{8,}/g, "glpat-***");
  out = out.replace(
    /\b(authorization:\s*bearer\s+|bearer\s+)[^\s"']+/gi,
    "$1***",
  );
  out = out.replace(
    /\b(token|password|passwd|secret|api[_-]?key)=([^\s"']+)/gi,
    "$1=***",
  );
  out = out.replace(CONTROL_CHARS, "");
  out = out.replace(/[\r\n]+/g, " ").trim();
  if (out.length > OUTPUT_TAIL_LIMIT) out = out.slice(-OUTPUT_TAIL_LIMIT);
  return out;
}

/** §2 r11.18 (PLUG-443): очистка команды проверки для stage_detail (до 120 символов). */
export function cleanCommandDetail(cmd: string): string {
  let out = maskCommandOutput(cmd);
  if (out.length > 120) out = out.slice(0, 120);
  return out;
}

export function formatStageName(t: T, row: ReleaseRow): string {
  const stage = row.stage;
  if (!stage) return t("rel.stage.unknown");
  if (stage === "precheck") return t("rel.stage.precheck");
  if (stage === "sync")
    return t("rel.stage.sync", { target: row.target_branch ?? "target" });
  if (stage === "docs-gate") return t("rel.stage.docsGate");
  if (stage === "checks") {
    const detail = row.stage_detail
      ? row.stage_detail.replace(/^(\d+\/\d+)\s+/, "$1: ")
      : "";
    return t("rel.stage.checks", { detail });
  }
  if (stage === "docs-trailer") return t("rel.stage.docsTrailer");
  if (stage === "scan") return t("rel.stage.scan");
  if (stage === "audit-dispatch") return t("rel.stage.auditDispatch");
  return t("rel.stage.unknown");
}

export function cleanOutputLine(line: string): string {
  let out = maskCommandOutput(line);
  if (out.length > 200) out = out.slice(0, 200);
  return out;
}

export function formatOutputPart(t: T, row: ReleaseRow): string {
  if (row.last_output_line && row.last_output_line.trim()) {
    return t("rel.outputLinePart", {
      line: cleanOutputLine(row.last_output_line),
    });
  }
  return t("rel.noOutput");
}

export interface SpawnResult {
  code: number | null;
  signal: string | null;
  output: string;
  /** §18.3: командам провайдера PR нужны потоки раздельно (JSON, URL —
   * чистый stdout). Необязательны: журнальные фейки отдают только
   * сведённый `output`. */
  stdout?: string;
  stderr?: string;
}

export interface SpawnedCommand {
  pid: number;
  pgid: number;
  done: Promise<SpawnResult>;
  killGroup(signal: "SIGTERM" | "SIGKILL"): void;
}

export type CommandSpawner = (spec: {
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  /** §2 r11.22 (PLUG-483): имена переменных, удаляемых из окружения команды
   * после сборки (применяется последним — побеждает process.env и spec.env). */
  unsetEnv?: readonly string[];
  stdin?: string;
  onOutput?: (chunk: Buffer, stream: "stdout" | "stderr") => void;
  onExit?: () => void;
  /** Проверки выкладки завершаются по выходу лидера, не по закрытию
   * каналов, которые могут держать потомки. */
  resolveOnExit?: boolean;
  closeOutputDelayMs?: number;
  outputCap?: number;
}) => SpawnedCommand;

/**
 * §18.2: argv списком без shell; detached — лидер в своей группе
 * (pgid === pid), убийство идёт по -pgid, чтобы дети-внучата группы
 * не остались сиротами.
 */
export const defaultSpawner: CommandSpawner = (spec) => {
  const argv = spec.argv;
  const env: NodeJS.ProcessEnv = { ...process.env, ...spec.env };
  if (spec.unsetEnv) {
    for (const key of spec.unsetEnv) {
      delete env[key];
    }
  }
  const child = spawn(argv[0], argv.slice(1), {
    cwd: spec.cwd,
    env,
    detached: true,
    stdio: [spec.stdin !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
  });
  let output = "";
  let stdout = "";
  let stderr = "";
  const capLimit = spec.outputCap ?? RAW_OUTPUT_CAP;
  const cap = (s: string) =>
    s.length > capLimit ? s.slice(-capLimit) : s;
  child.stdout?.on("data", (chunk: Buffer) => {
    spec.onOutput?.(chunk, "stdout");
    const t = chunk.toString("utf8");
    output = cap(output + t);
    stdout = cap(stdout + t);
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    spec.onOutput?.(chunk, "stderr");
    const t = chunk.toString("utf8");
    output = cap(output + t);
    stderr = cap(stderr + t);
  });
  const done = new Promise<SpawnResult>((resolve) => {
    let settled = false;
    const finish = (
      code: number | null,
      signal: string | null,
      error?: Error,
    ) => {
      if (settled) return;
      settled = true;
      const err = error ? `\n${error.message}` : "";
      resolve({
        code,
        signal,
        output: output + err,
        stdout,
        stderr: stderr + err,
      });
    };
    child.once("error", (e) => finish(null, null, e));
    if (spec.resolveOnExit) {
      let closeTimer: NodeJS.Timeout | undefined;
      child.once("exit", (code, signal) => {
        try {
          spec.onExit?.();
        } catch {}
        // Потомок может держать унаследованные stdout/stderr после выхода
        // лидера. Результат ждёт close с верхней границей: финальные чанки
        // не теряются, а ушедший из группы держатель каналов не вешает шаг.
        closeTimer = setTimeout(() => {
          try {
            child.stdout?.destroy();
          } catch {}
          try {
            child.stderr?.destroy();
          } catch {}
          finish(code, signal);
        }, spec.closeOutputDelayMs ?? 5_000);
        closeTimer.unref?.();
      });
      child.once("close", (code, signal) => {
        if (closeTimer) clearTimeout(closeTimer);
        finish(code, signal);
      });
    } else {
      child.once("close", (code, signal) => finish(code, signal));
    }
  });
  if (spec.stdin !== undefined) {
    // §18.5 (ревью Б3): хук, не читающий stdin, завершается раньше
    // записи — EPIPE на stdin игнорируется, иначе необработанный
    // 'error' роняет весь процесс плагина.
    child.stdin?.on("error", () => {});
    child.stdin?.write(spec.stdin);
    child.stdin?.end();
  }
  const pgid = child.pid ?? -1;
  return {
    pid: child.pid ?? -1,
    pgid,
    done,
    killGroup: (signal) => {
      if (pgid <= 0) return; // spawn не поднялся — группы нет
      try {
        process.kill(-pgid, signal);
      } catch {
        /* группа уже мертва */
      }
    },
  };
};

/** starttime (поле 22) из /proc/<pid>/stat — идентификатор воплощения pid. */
export function procStartTime(pid: number, pgid?: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const after = stat.slice(stat.lastIndexOf(")") + 1).trim().split(" ");
    if (pgid !== undefined && Number(after[2]) !== pgid) return null;
    return after[19] ?? null;
  } catch {
    return null;
  }
}

export function groupAlive(pgid: number): boolean {
  if (pgid <= 0) return false; // недействительная группа — не живая
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function killGroupOf(pgid: number, signal: "SIGTERM" | "SIGKILL") {
  if (pgid <= 0) return;
  try {
    process.kill(-pgid, signal);
  } catch {
    /* мертва */
  }
}

function procEntryGone(error: unknown): boolean {
  const { code } = error as NodeJS.ErrnoException;
  return code === "ENOENT" || code === "ESRCH";
}

export async function liveGroupMembers(pgid: number): Promise<{
  pids: string[];
  complete: boolean;
}> {
  const pids: string[] = [];
  if (pgid <= 0) return { pids, complete: true };
  let complete = true;
  try {
    const entries = (await readdir("/proc")).filter((entry) =>
      /^\d+$/.test(entry),
    );
    // Bound file reads on hosts with thousands of processes.
    for (let offset = 0; offset < entries.length; offset += 64) {
      await Promise.all(entries.slice(offset, offset + 64).map(async (pid) => {
        try {
          const stat = await readFile(`/proc/${pid}/stat`, "utf8");
          const [state, , pgrp] = stat
            .slice(stat.lastIndexOf(")") + 1)
            .trim()
            .split(" ");
          if (Number(pgrp) === pgid && state !== "Z" && state !== "X") {
            pids.push(pid);
          }
        } catch (error) {
          if (!procEntryGone(error)) complete = false;
        }
      }));
    }
  } catch {
    complete = false;
  }
  return { pids, complete };
}

async function groupHasLiveMembers(pgid: number): Promise<boolean> {
  if (!groupAlive(pgid)) return false;
  if (process.platform !== "linux") return true;
  // kill(-pgid, 0) also succeeds for a group of unreaped zombies.
  const { pids, complete } = await liveGroupMembers(pgid);
  return pids.length > 0 || !complete;
}

/**
 * §2 r11.18 (PLUG-443): принадлежность группы процессов рабочему каталогу выкладки.
 * Если лидер вышел (pid мёртв), но процессы с pgid живы, проверяем /proc/<p>/cwd
 * и /proc/<p>/fd/* на совпадение с targetCwd.
 */
export async function groupBelongsToCwd(
  pgid: number,
  targetCwd: string,
): Promise<boolean | null> {
  if (pgid <= 0 || !targetCwd || process.platform !== "linux") return null;
  let normTarget = targetCwd;
  try {
    normTarget = await realpath(targetCwd);
  } catch {}
  const targetPrefix = normTarget.endsWith("/") ? normTarget : normTarget + "/";

  const members = await liveGroupMembers(pgid);
  let complete = members.complete;
  const matches = async (path: string): Promise<boolean> => {
    try {
      const target = await readlink(path);
      const normalized = await realpath(target).catch(() => target);
      return normalized === normTarget || normalized.startsWith(targetPrefix);
    } catch (error) {
      if (!procEntryGone(error)) complete = false;
      return false;
    }
  };
  for (const pid of members.pids) {
    if (await matches(`/proc/${pid}/cwd`)) return true;
    try {
      for (const fd of await readdir(`/proc/${pid}/fd`)) {
        if (await matches(`/proc/${pid}/fd/${fd}`)) return true;
      }
    } catch (error) {
      if (!procEntryGone(error)) complete = false;
    }
  }
  // An unreadable member cannot establish that the group is unrelated.
  return complete ? false : null;
}

/** Одна check-группа завершается одним общим подтверждением независимо
 * от того, кто пришёл первым — конвейер выкладки, сторож или stopAll.
 * Ключом служит запись command_runs в конкретном store: повторный вызов
 * получает тот же promise и не шлёт вторую серию сигналов. */
const groupCleanupInFlight = new WeakMap<object, Map<number, Promise<boolean>>>();

export function confirmGroupStoppedOnce(
  store: object,
  runId: number,
  start: () => Promise<boolean>,
): Promise<boolean> {
  let byStore = groupCleanupInFlight.get(store);
  if (!byStore) {
    byStore = new Map();
    groupCleanupInFlight.set(store, byStore);
  }
  const existing = byStore.get(runId);
  if (existing) return existing;
  let promise: Promise<boolean>;
  try {
    promise = start();
  } catch (e) {
    promise = Promise.reject(e);
  }
  byStore.set(runId, promise);
  void promise
    .finally(() => {
      if (byStore.get(runId) === promise) byStore.delete(runId);
    })
    .catch(() => {});
  return promise;
}

/** §2 r11.18: повторное доказательство принадлежности перед SIGKILL. */
export async function confirmGroupStopped(
  pgid: number,
  pid: number | null,
  procStartVal: string | null,
  targetCwd: string,
  deps: {
    alive?: (pgid: number) => boolean;
    killGroup: (pgid: number, signal: "SIGTERM" | "SIGKILL") => void;
    procStart: (pid: number, pgid?: number) => string | null;
    groupBelongsToCwd: (
      pgid: number,
      targetCwd: string,
    ) => boolean | null | Promise<boolean | null>;
    sleep: (ms: number) => Promise<void>;
    killGraceMs: number;
    sameProcess?: boolean;
    source?: CommandRunRow["source"];
  },
): Promise<boolean> {
  const alive = deps.alive ?? groupHasLiveMembers;
  const source = deps.source ?? "check";
  const groupState = async (): Promise<"stopped" | "ours" | "unknown"> => {
    if (pgid <= 0 || !(await alive(pgid))) return "stopped";
    if (pid !== null && pid > 0) {
      const currentStart = deps.procStart(pid, pgid);
      if (currentStart !== null && procStartVal !== null) {
        if (currentStart === procStartVal) return "ours";
        // A new leader already in its own group proves PGID reuse.
        return pid === pgid ? "stopped" : "unknown";
      }
      if (currentStart !== null && !deps.sameProcess) return "unknown";
    }
    if (deps.sameProcess) return "ours";
    if (!targetCwd) return "unknown";
    const matchesCwd = await deps.groupBelongsToCwd(pgid, targetCwd);
    if (matchesCwd === true) return "ours";
    // Checks must stay tied to the reserved copy. Hooks and postPublish
    // can change directories, so a mismatch leaves those rows pending.
    if (matchesCwd === false && source === "check") return "stopped";
    return "unknown";
  };

  const beforeTerm = await groupState();
  if (beforeTerm !== "ours") return beforeTerm === "stopped";
  deps.killGroup(pgid, "SIGTERM");
  await deps.sleep(deps.killGraceMs);
  const beforeKill = await groupState();
  if (beforeKill !== "ours") return beforeKill === "stopped";
  deps.killGroup(pgid, "SIGKILL");
  await deps.sleep(50);
  return (await groupState()) === "stopped";
}

export interface CommandRunnerDeps {
  store: DelegationStore;
  /** §18.1: итоги записей журнала — из каталога строк. */
  t?: T;
  spawn?: CommandSpawner;
  procStart?: (pid: number, pgid?: number) => string | null;
  alive?: (pgid: number) => boolean;
  killGroup?: (pgid: number, signal: "SIGTERM" | "SIGKILL") => void;
  groupBelongsToCwd?: (
    pgid: number,
    targetCwd: string,
  ) => boolean | null | Promise<boolean | null>;
  /** Лимит одновременно running (настройка maxConcurrentCommands). */
  maxConcurrent: () => number;
  /** §18.5: итог терминального статуса записи — для notifyOnFail
   * хуков. Вызывается после УСПЕШНОЙ записи терминала: ok/failed/
   * timeout при завершении процесса (включая синхронные сбои запуска —
   * битая спецификация, ошибка spawn), interrupted при recover/stopAll.
   * skipped сюда не приходят; итог, проигравший условный переход (уже
   * записан другим путём), колбэка не даёт. */
  onFinish?: (
    row: CommandRunRow,
    status: CommandRunStatus,
    exitCode: number | null,
    outputTail: string,
  ) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  killGraceMs?: number;
  warn?: (msg: string) => void;
}

export interface CommandRunner {
  /** Запустить queued в пределах лимита; одна running на group_key. */
  pump(): Promise<void>;
  /** Рестарт: running + живая группа → убить → interrupted. Без повтора. */
  recover(): Promise<void>;
  /** Остановка плагина: живым группам SIGTERM, записи → interrupted. */
  stopAll(): Promise<void>;
  /** Проверки выкладки запускает конвейер вне очереди команд: раннер
   * запоминает только те группы, которые появились в этом экземпляре. */
  markCheckLaunched?(id: number): void;
  markCheckFinished?(id: number): void;
  /** Самоперезагрузка поставлена — новые queued не стартуют в этом
   * процессе, пока не истечёт ttlMs (умолчание 5 мин — PLUG-245 Б3:
   * не сработавшая перезагрузка не держит очередь вечно). */
  holdForSelfReload(ttlMs?: number): void;
  /** §48.3 п.5–6: снять удержание очереди при busy/defer/неудачной попытке. */
  releaseSelfReloadHold?(): void;
  /** §18.5: флаг «остановлен» — после stopAll идущий такт не
   * запускает новых команд (pump пуст) и не берёт замков копии. */
  isStopped(): boolean;
}

const sleepDefault = (ms: number) =>
  new Promise<void>((r) => setTimeout(r, ms));

/** §18.5: окно самоперезагрузки — если автоматизация не перезапустила
 * плагин за это время, очередь снимается с удержания сама. */
export const SELF_RELOAD_HOLD_MS = 5 * 60 * 1000;

export function createCommandRunner(deps: CommandRunnerDeps): CommandRunner {
  const t = deps.t ?? T_RU;
  const now = deps.now ?? (() => Date.now());
  const sleep = deps.sleep ?? sleepDefault;
  const spawner = deps.spawn ?? defaultSpawner;
  const procStart = deps.procStart ?? procStartTime;
  const alive = deps.alive ?? groupAlive;
  const killGroup = deps.killGroup ?? killGroupOf;
  const belongsToCwd = deps.groupBelongsToCwd ?? groupBelongsToCwd;
  const killGrace = deps.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
  const warn = deps.warn ?? (() => {});
  const live = new Map<
    number,
    { cmd: SpawnedCommand; row: CommandRunRow }
  >();
  const launchedCheckIds = new Set<number>();
  /** §18.5: уведомление об итоге записи — ошибки колбэка не роняют
   * запускатель (ревью Б4/Н6). */
  const finished = (
    row: CommandRunRow,
    status: CommandRunStatus,
    exitCode: number | null,
    outputTail: string,
  ): void => {
    try {
      deps.onFinish?.(row, status, exitCode, outputTail);
    } catch (e) {
      if (isPluginDisposedError(e)) return;
      warn(
        `orchestrator command onFinish ${row.run_key}: ` +
          `${(e as Error).message}`,
      );
    }
  };
  let heldUntil: number | null = null;
  let stopped = false;

  const startRow = async (row: CommandRunRow): Promise<boolean> => {
    if (!deps.store.claimCommandRun(row.id, now())) return false;
    let spec: CommandRunSpec;
    try {
      spec = {
        source: row.source,
        runKey: row.run_key,
        groupKey: row.group_key ?? undefined,
        name: row.name,
        argv: JSON.parse(row.argv ?? "[]") as string[],
        cwd: row.cwd ?? "/",
        env: (row.env ? JSON.parse(row.env) : {}) as Record<string, string>,
        stdin: row.stdin ?? undefined,
        timeoutSec: row.timeout_sec ?? undefined,
      };
    } catch (e) {
      // §18.5 (ревью Н6): синхронный сбой до spawn — тоже итог для
      // notifyOnFail/серии сбоев.
      const tail = t("cmd.badSpec", { error: (e as Error).message });
      if (deps.store.finishCommandRun(row.id, "failed", 127, tail, now())) {
        finished(row, "failed", 127, tail);
      }
      return true;
    }
    let spawned: SpawnedCommand;
    try {
      spawned = spawner({
        argv: spec.argv,
        cwd: spec.cwd,
        env: spec.env ?? {},
        stdin: spec.stdin,
      });
    } catch (e) {
      const tail = maskCommandOutput((e as Error).message);
      if (deps.store.finishCommandRun(row.id, "failed", 127, tail, now())) {
        finished(row, "failed", 127, tail);
      }
      return true;
    }
    deps.store.attachCommandProcess(
      row.id,
      spawned.pid > 0 ? spawned.pid : null,
      spawned.pgid > 0 ? spawned.pgid : null,
      spawned.pid > 0 ? procStart(spawned.pid) : null,
    );
    live.set(row.id, { cmd: spawned, row });
    if (row.source === "check") launchedCheckIds.add(row.id);
    let timedOut = false;
    let termTimer: NodeJS.Timeout | undefined;
    let timeoutTimer: NodeJS.Timeout | undefined;
    if (spec.timeoutSec) {
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        spawned.killGroup("SIGTERM");
        termTimer = setTimeout(
          () => spawned.killGroup("SIGKILL"),
          killGrace,
        );
        termTimer.unref?.();
      }, spec.timeoutSec * 1000);
      timeoutTimer.unref?.();
    }
    void spawned.done
      .then((res) => {
        clearTimeout(timeoutTimer);
        clearTimeout(termTimer);
        live.delete(row.id);
        launchedCheckIds.delete(row.id);
        const status = timedOut
          ? "timeout"
          : res.code === 0
            ? "ok"
            : "failed";
        const tail = maskCommandOutput(res.output);
        // условный переход проиграл — итог уже записал stopAll/recover
        // (interrupted): notifyOnFail по чужой записи не шлём.
        if (!deps.store.finishCommandRun(row.id, status, res.code, tail, now())) {
          return;
        }
        finished(row, status, res.code, tail);
      })
      .catch((e) => {
        if (isPluginDisposedError(e)) return;
        warn(
          `orchestrator command finish ${row.run_key}: ${(e as Error).message}`,
        );
      });
    return true;
  };

  const checkReleaseId = (row: CommandRunRow): number | null => {
    if (row.source !== "check") return null;
    const match = row.run_key.match(/^(\d+):check:/);
    return match ? Number(match[1]) : null;
  };

  const failCheckReleaseOnRestart = (id: number) => {
    const rel = deps.store.getRelease(id);
    if (!rel || rel.status !== "auditing" || rel.audit_delegation_id !== null) {
      return;
    }
    deps.store.transitionReleaseWatchdog(id, rel.stage_version ?? null, (r) => {
      const details = {
        stage: formatStageName(t, r),
        duration: t("rel.restartInterrupted"),
        output: formatOutputPart(t, r),
      };
      return {
        error: t("rel.stoppedBeforeAudit", details),
        notice: {
          kind: "failed",
          text: t("rel.stoppedBeforeAuditNotice", {
            taskKey: r.task_key,
            ...details,
          }),
        },
      };
    });
  };

  const stopStoredRun = async (
    row: CommandRunRow,
    releaseId: number | null,
    reason: string,
    sameProcess: boolean,
  ): Promise<void> => {
    const pgid = row.pgid ?? -1;
    const groupStopped = await confirmGroupStoppedOnce(deps.store, row.id, () =>
      confirmGroupStopped(pgid, row.pid, row.proc_start, row.cwd ?? "", {
        alive: deps.alive,
        killGroup,
        procStart,
        groupBelongsToCwd: belongsToCwd,
        sleep,
        killGraceMs: killGrace,
        sameProcess,
        source: row.source,
      }),
    );
    if (!groupStopped) return;
    try {
      if (deps.store.interruptCommandRun(row.id, now())) {
        launchedCheckIds.delete(row.id);
        finished(row, "interrupted", null, reason);
      }
      if (releaseId !== null) deps.store.clearReleaseWorktreePath(releaseId);
    } catch (e) {
      if (isPluginDisposedError(e)) return;
      throw e;
    }
  };

  const recoveringOrdinary = new Map<number, Promise<void>>();
  const recoverOrdinary = (row: CommandRunRow): Promise<void> => {
    const existing = recoveringOrdinary.get(row.id);
    if (existing) return existing;
    const run = stopStoredRun(row, null, t("cmd.interruptedRestart"), false)
      .finally(() => recoveringOrdinary.delete(row.id));
    recoveringOrdinary.set(row.id, run);
    return run;
  };

  return {
    async pump() {
      if (stopped) return; // §18.5: остановлен — новых запусков нет
      if (heldUntil !== null && now() < heldUntil) return;
      heldUntil = null;
      const running = deps.store
        .runningCommandRuns()
        .filter((r) => r.source !== "check");
      for (const row of running) {
        if (!live.has(row.id)) {
          void recoverOrdinary(row).catch((e) => {
            if (isPluginDisposedError(e)) return;
            warn(`orchestrator command recovery ${row.run_key}: ${(e as Error).message}`);
          });
        }
      }
      let slots = Math.max(0, deps.maxConcurrent()) - running.length;
      if (slots <= 0) return;
      const busyGroups = new Set(
        running.map((r) => r.group_key).filter((g): g is string => !!g),
      );
      for (const row of deps.store.queuedCommandRuns()) {
        if (slots <= 0) break;
        if (row.group_key && busyGroups.has(row.group_key)) continue;
        if (await startRow(row)) {
          slots -= 1;
          if (row.group_key) busyGroups.add(row.group_key);
        }
      }
    },

    async recover() {
      const rows = deps.store.runningCommandRuns();
      for (const row of rows) {
        const releaseId = checkReleaseId(row);
        if (releaseId !== null) failCheckReleaseOnRestart(releaseId);
      }
      await Promise.all(rows.map((row) =>
        row.source === "check"
          ? stopStoredRun(row, checkReleaseId(row), t("cmd.interruptedRestart"), false)
          : recoverOrdinary(row),
      ));
    },

    async stopAll() {
      // Запрет запуска и причины остановки записываются до первого сигнала.
      stopped = true;
      let rows: CommandRunRow[] = [];
      try {
        rows = deps.store.runningCommandRuns();
        for (const row of rows) {
          const releaseId = checkReleaseId(row);
          if (releaseId !== null) failCheckReleaseOnRestart(releaseId);
        }
      } catch (e) {
        if (!isPluginDisposedError(e)) throw e;
      }

      const liveAtStop = new Map(live);
      for (const [id, ent] of liveAtStop) {
        ent.cmd.killGroup("SIGTERM");
        try {
          if (deps.store.interruptCommandRun(id, now())) {
            finished(ent.row, "interrupted", null, t("cmd.interruptedStop"));
          }
        } catch (e) {
          if (!isPluginDisposedError(e)) throw e;
        }
      }
      const stopLive = async () => {
        if (!liveAtStop.size) return;
        await sleep(killGrace);
        for (const { cmd } of liveAtStop.values()) {
          if (alive(cmd.pgid)) cmd.killGroup("SIGKILL");
        }
      };
      await Promise.all([
        stopLive(),
        ...rows.filter((row) => !liveAtStop.has(row.id)).map((row) =>
          stopStoredRun(
            row,
            checkReleaseId(row),
            t("cmd.interruptedStop"),
            launchedCheckIds.has(row.id),
          ).catch((e) => {
            if (!isPluginDisposedError(e)) throw e;
          }),
        ),
      ]);
      live.clear();
      warn("command runner stopped");
    },

    markCheckLaunched(id: number) {
      launchedCheckIds.add(id);
    },

    markCheckFinished(id: number) {
      launchedCheckIds.delete(id);
    },

    holdForSelfReload(ttlMs = SELF_RELOAD_HOLD_MS) {
      heldUntil = now() + ttlMs;
    },

    releaseSelfReloadHold() {
      heldUntil = null;
    },

    isStopped() {
      return stopped;
    },
  };
}

/** §18.2/§18.5: glob-диалект when — *, ?, **; любой патч (ANY). */
export function globMatch(pattern: string, path: string): boolean {
  const parts = pattern.split(/(\*\*|\*|\?)/);
  let re = "^";
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (part === "**") {
      // `**/x` матчит и корневой `x` — `**/` это «ноль и более каталогов»
      if (parts[i + 1]?.startsWith("/")) {
        re += "(?:.*/)?";
        parts[i + 1] = parts[i + 1].slice(1);
      } else {
        re += ".*";
      }
    } else if (part === "*") {
      re += "[^/]*";
    } else if (part === "?") {
      re += "[^/]";
    } else {
      re += part.replace(/[.*+^${}()|[\]\\]/g, "\\$&");
    }
  }
  re += "$";
  return new RegExp(re).test(path);
}

/**
 * §35.7 / ADR-0051: единая асинхронная проверка рабочего корня копии.
 *
 * Один и тот же алгоритм r8 используется тремя точками: серверным
 * `checkout-notice` (`resolveCopyRepoRoot`), `repoMainDir` и
 * `settingsProjectId` выкладки. Раньше каждая точка определяла корень
 * по-своему, и при `separate-git-dir` первая запись `git worktree list`
 * (каталог метаданных) уводила `repo_root`/проект настройки от истинного
 * рабочего корня. Здесь проверка вынесена в общую функцию.
 */
import { lstat, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import type { CmdRunner } from "./cmd.js";

/** Исход проверки: подтверждённый корень либо явный отказ. */
export interface GitWorktreeRoot {
  /** Канонический (realpath) рабочий корень; только при `failed === false`. */
  repoRoot?: string;
  /**
   * §2 п.0 / #667: канонический `--git-common-dir` подтверждённого
   * репозитория (заполняется в ветке `rev-parse`). По нему доказывается
   * идентичность Git-репозитория даже при `separate-git-dir`, когда
   * `repoRoot` (рабочее дерево) отличается от каталога метаданных. На
   * быстром пути (обычный корень репозитория) может отсутствовать.
   */
  commonDir?: string;
  /** Путь не является git-репозиторием (нет `.git`, обычный каталог, ENOENT). */
  notRepo: boolean;
  /** Ошибка чтения метаданных/неподтверждённый корень — fail-closed. */
  failed: boolean;
  /**
   * §2 п.0 / §6 п.5: `git worktree list` отработал (код 0), но единого
   * рабочего корня основной копии нет по определению: `bare`-репозиторий
   * либо связанный linked worktree с вынесенными метаданными
   * (`separate-git-dir`/внешний `.git`), где каталог метаданных и есть
   * первая запись. `failed` при этом остаётся `true` (fail-closed для
   * `checkout-notice` и блокировки цели).
   */
  noMainWorktree?: boolean;
  /**
   * §2 п.0 / PLUG-457: альтернативные ключи `releases.repo_root`, которые
   * старая версия плагина могла записать для ЭТОГО же репозитория при
   * вынесенных метаданных (`separate-git-dir`/внешний `.git`/подмодуль):
   * каталог метаданных и первая запись `worktree list`. По ним новая версия
   * сопоставляет активную выкладку, начатую до обновления.
   */
  legacyRepoRoots?: string[];
  /** Причина отказа для диагностики (§6 п.5). */
  failureReason?: "worktree-list-failed" | "realpath-failed" | "git-error";
  /** Код выхода `git worktree list`, когда он был получен. */
  gitExitCode?: number;
}

/** Канонизация пути; сервер передаёт per-notice кэш `cachedRealpath`. */
export type ResolveRealpath = (
  path: string,
) => Promise<{ ok: true; value: string } | { ok: false }>;

export interface ResolveGitWorktreeRootOptions {
  realpath?: ResolveRealpath;
}

const defaultRealpath: ResolveRealpath = (path) =>
  realpath(path).then(
    (value) => ({ ok: true as const, value }),
    () => ({ ok: false as const }),
  );

// §35.7: снимаем ровно один разделитель, добавленный Git, с учётом
// платформы. На Linux завершающий `\r` может быть частью имени каталога
// (`d\r`), поэтому `/\r?\n$/` здесь недопустим.
const stripGitEol = (s: string): string =>
  s.replace(process.platform === "win32" ? /\r?\n$/ : /\n$/, "");

// §35.7: при `separate-git-dir`, внешнем симлинке `.git` и подмодулях Git
// выдаёт первой записью `worktree list` каталог метаданных (`common_dir`),
// а не рабочее дерево. Такой каталог узнаётся по отсутствию `.git` при
// наличии файла `HEAD` и каталога `objects`.
const isGitMetaDir = async (dir: string): Promise<boolean> => {
  try {
    await lstat(join(dir, ".git"));
    return false;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") return false;
  }
  try {
    const head = await stat(join(dir, "HEAD"));
    if (!head.isFile()) return false;
    const objects = await stat(join(dir, "objects"));
    return objects.isDirectory();
  } catch {
    return false;
  }
};

export async function resolveGitWorktreeRoot(
  cmd: CmdRunner,
  copy: string,
  opts: ResolveGitWorktreeRootOptions = {},
): Promise<GitWorktreeRoot> {
  const canonical = opts.realpath ?? defaultRealpath;

  let copyStat: Awaited<ReturnType<typeof stat>>;
  try {
    copyStat = await stat(copy);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { notRepo: true, failed: false };
    }
    return { notRepo: false, failed: true, failureReason: "git-error" };
  }
  if (!copyStat.isDirectory()) return { notRepo: true, failed: false };

  const wt = await cmd.run(
    "git",
    ["-C", copy, "worktree", "list", "--porcelain", "-z"],
    { timeoutMs: 30_000 },
  );
  if (wt.exitCode !== 0) {
    const text = `${wt.stderr}\n${wt.stdout}`.toLowerCase();
    // §35.7 п.3: обычное отсутствие репозитория — только стандартная
    // диагностика Git без указания пути битого gitdir И отсутствие записи
    // `.git` в самой копии. `not a git repository: <path>` (недоступный
    // gitdir связанного ворктри) — ошибка чтения метаданных, fail-closed.
    const plainNotRepo =
      text.includes("not a git repository (or any") ||
      /\bnot a git repo(?:sitory)?\s*$/.test(text.trimEnd());
    if (plainNotRepo) {
      let hasGitEntry = false;
      try {
        // `lstat` не следует по симлинку, поэтому битая ссылка `.git`
        // остаётся видимой записью и даёт `git-error` (fail-closed), а не
        // обычное «не репозиторий».
        await lstat(join(copy, ".git"));
        hasGitEntry = true;
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" && code !== "ENOTDIR") {
          return {
            notRepo: false,
            failed: true,
            failureReason: "git-error",
            gitExitCode: wt.exitCode,
          };
        }
      }
      if (hasGitEntry) {
        return {
          notRepo: false,
          failed: true,
          failureReason: "git-error",
          gitExitCode: wt.exitCode,
        };
      }
      return { notRepo: true, failed: false, gitExitCode: wt.exitCode };
    }
    return {
      notRepo: false,
      failed: true,
      failureReason: "worktree-list-failed",
      gitExitCode: wt.exitCode,
    };
  }

  // §35.7: разбирается именно ПЕРВАЯ porcelain-запись (до первого пустого
  // поля), как mainWorktreeDir в release §6 r8 — маркер `bare` в ней означает
  // bare-репозиторий, где первая запись `worktree <path>` есть сам bare-путь,
  // а не рабочая копия. Такой исход fail-closed: корня нет.
  // `-z`: поля разделены NUL, записи — двойным NUL; имя каталога с `\n` или
  // завершающим `\r` сохраняется как есть. Старые моковые тесты без `-z`
  // разбираются построчным fallback'ом.
  const nulSeparated = wt.stdout.includes("\0");
  const firstRecord = nulSeparated
    ? (wt.stdout.split("\0\0")[0] ?? "").split("\0")
    : (wt.stdout.split(/\r?\n\r?\n/)[0] ?? "").split(/\r?\n/);
  if (!firstRecord.some((row) => row.startsWith("worktree "))) {
    return { notRepo: false, failed: true, failureReason: "git-error" };
  }
  if (
    firstRecord.some((row) =>
      nulSeparated ? row === "bare" : row.trim() === "bare",
    )
  ) {
    // §2 п.0: bare-репозиторий — рабочего корня нет, но это не сбой git.
    return {
      notRepo: false,
      failed: true,
      noMainWorktree: true,
      failureReason: "git-error",
    };
  }
  const first = firstRecord.find((row) => row.startsWith("worktree "))!;
  const firstDir = first.slice("worktree ".length);

  // §35.7: при `separate-git-dir`, внешнем `.git` и подмодуле первая запись
  // `worktree` — каталог метаданных. Корень рабочего дерева в этих случаях
  // подтверждает только `rev-parse --show-toplevel`; ошибка любого из трёх
  // запросов — fail-closed.
  // Аудит выкладки #670: отсутствие `.git` (ENOENT/ENOTDIR) — не репозиторий,
  // а ошибка доступа/ввода-вывода (EACCES/EIO/ELOOP) — сбой проверки. Раньше
  // обе ситуации схлопывались в `null`, и быстрый путь мог подтвердить корень
  // без `commonDir`.
  let copyDotGit: Awaited<ReturnType<typeof lstat>> | null = null;
  try {
    copyDotGit = await lstat(join(copy, ".git"));
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      return {
        notRepo: false,
        failed: true,
        failureReason: "git-error",
      };
    }
  }
  const firstIsMeta = await isGitMetaDir(firstDir);
  // Аудит #670: быстрый путь без `rev-parse` допустим ТОЛЬКО когда `copy`
  // сам является корнем обычного репозитория с настоящим каталогом `.git`
  // (подтверждаем через `lstat`). Подкаталог (`<wt>/nested/dir`,
  // `<main>/sub`) и `separate-git-dir` требуют `rev-parse`.
  let copyIsPlainRepoRoot = false;
  if (copyDotGit?.isDirectory() && !firstIsMeta) {
    const [copyOutcome, firstCanonical] = await Promise.all([
      canonical(copy),
      canonical(firstDir),
    ]);
    copyIsPlainRepoRoot =
      copyOutcome.ok &&
      firstCanonical.ok &&
      copyOutcome.value === firstCanonical.value;
  }
  if (!copyIsPlainRepoRoot) {
    const revParse = (arg: string) =>
      cmd.run("git", ["-C", copy, "rev-parse", "--path-format=absolute", arg], {
        timeoutMs: 30_000,
      });
    // Три отдельных запуска: путь с `\n` не должен склеиваться с соседним
    // ответом, а снимается ровно один платформенный EOL без `trim()`.
    const [gitDirRes, commonDirRes, topRes] = await Promise.all([
      revParse("--git-dir"),
      revParse("--git-common-dir"),
      revParse("--show-toplevel"),
    ]);
    if (
      gitDirRes.exitCode !== 0 ||
      commonDirRes.exitCode !== 0 ||
      topRes.exitCode !== 0
    ) {
      return { notRepo: false, failed: true, failureReason: "git-error" };
    }
    const gitDir = stripGitEol(gitDirRes.stdout);
    const commonDir = stripGitEol(commonDirRes.stdout);
    const topLevel = stripGitEol(topRes.stdout);
    const [gitDirOutcome, commonDirOutcome] = await Promise.all([
      canonical(gitDir),
      canonical(commonDir),
    ]);
    if (!gitDirOutcome.ok || !commonDirOutcome.ok) {
      return {
        notRepo: false,
        failed: true,
        failureReason: "realpath-failed",
      };
    }
    if (gitDirOutcome.value === commonDirOutcome.value) {
      // Основная копия с вынесенными метаданными (separate-git-dir,
      // внешний `.git`, подмодуль): рабочее дерево — `--show-toplevel`.
      if (!topLevel) {
        return { notRepo: false, failed: true, failureReason: "git-error" };
      }
      const topOutcome = await canonical(topLevel);
      if (!topOutcome.ok) {
        return {
          notRepo: false,
          failed: true,
          failureReason: "realpath-failed",
        };
      }
      // PLUG-457: новая версия пишет `repo_root = show-toplevel`, а старая
      // версия при `separate-git-dir` могла записать каталог метаданных
      // (первую запись `worktree list`). Собираем эти legacy-ключи, чтобы
      // захват цели видел начатую до обновления активную выкладку. Аудит #664:
      // для обычной основной копии, вызванной из подкаталога (`<main>/sub`),
      // первая запись совпадает с рабочим корнем — внутренний `<main>/.git`
      // в legacy-ключи не попадает.
      const legacy = new Set<string>();
      const firstCanonical = await canonical(firstDir);
      const addLegacy = (value: string | null | undefined) => {
        if (value && value !== topOutcome.value) legacy.add(value);
      };
      if (!firstCanonical.ok || firstCanonical.value !== topOutcome.value) {
        addLegacy(commonDirOutcome.value);
        addLegacy(firstDir);
        if (firstCanonical.ok) addLegacy(firstCanonical.value);
      }
      return {
        repoRoot: topOutcome.value,
        commonDir: commonDirOutcome.value,
        notRepo: false,
        failed: false,
        ...(legacy.size ? { legacyRepoRoots: [...legacy] } : {}),
      };
    }
    // Связанный linked worktree: первая запись `worktree list` должна быть
    // подтверждённым рабочим деревом с `.git`. Если она указывает на каталог
    // метаданных (истинный корень основной копии Git не сообщает) или в ней
    // нет `.git`, корень не подтверждён — fail-closed.
    const firstOutcome = await canonical(firstDir);
    if (!firstOutcome.ok) {
      return {
        notRepo: false,
        failed: true,
        failureReason: "realpath-failed",
      };
    }
    // §35.7 / аудит #663: если первая запись `worktree list` совпадает с
    // каноническим `--git-common-dir`, она указывает на каталог метаданных,
    // а не на рабочее дерево основной копии — даже если внутри этого каталога
    // метаданных есть собственная запись `.git` (например, вложенный git-репо).
    if (firstOutcome.value === commonDirOutcome.value || firstIsMeta) {
      return {
        notRepo: false,
        failed: true,
        noMainWorktree: true,
        failureReason: "git-error",
      };
    }
    const firstDotGit = await lstat(join(firstDir, ".git")).catch(() => null);
    if (!firstDotGit) {
      // PLUG-457: ошибка `lstat` основного `.git` обычной копии (EACCES,
      // EIO, ENOENT и т.п.) — сбой проверки рабочего корня, а НЕ
      // подтверждённое отсутствие основной копии. `noMainWorktree`
      // допустим только для `bare` и подтверждённого каталога метаданных.
      return {
        notRepo: false,
        failed: true,
        failureReason: "git-error",
      };
    }
    return {
      repoRoot: firstOutcome.value,
      commonDir: commonDirOutcome.value,
      notRepo: false,
      failed: false,
    };
  }

  const rootOutcome = await canonical(firstDir);
  if (!rootOutcome.ok) {
    return { notRepo: false, failed: true, failureReason: "realpath-failed" };
  }
  // PLUG-457/#668 / аудит #670: на быстрый путь попадают только при
  // подтверждённом каталоге `.git` (см. `copyDotGit?.isDirectory()` выше),
  // поэтому канонизация `firstDir/.git` обязательна. Успешный ответ всегда
  // несёт и `repoRoot`, и `commonDir`; сбой канонизации — fail-closed.
  const dotGitOutcome = await canonical(join(firstDir, ".git"));
  if (!dotGitOutcome.ok) {
    return {
      notRepo: false,
      failed: true,
      failureReason: "realpath-failed",
    };
  }
  return {
    repoRoot: rootOutcome.value,
    commonDir: dotGitOutcome.value,
    notRepo: false,
    failed: false,
  };
}

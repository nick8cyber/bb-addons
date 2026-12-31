/**
 * Чистый выбор целевого композера для вставки диктовки (спека voice-stt-live §3.1).
 * Без импортов React, SDK и `node:*`: безопасно для браузерного бандла `dist/app.js`
 * и проверяется юнит-тестами напрямую.
 */

export interface ScopedComposerLike {
  readonly key: string;
  readonly scope?: {
    readonly kind?: string;
    readonly threadId?: string;
    readonly queuedMessageId?: string;
    readonly projectId?: string | null;
  };
}

export interface ResolveComposerTargetOptions {
  /** Активный тред маршрута (`useBbContext().threadId`). */
  readonly activeThreadId?: string | null;
  /**
   * Фокус ввода сейчас явно находится внутри нижнего поля нового сообщения
   * (`[data-follow-up-composer-anchor]`), а не в редакторе отложенного сообщения.
   */
  readonly followUpFocused?: boolean;
}

export interface ActiveElementDocLike {
  readonly activeElement?: {
    readonly closest?: (selector: string) => unknown;
  } | null;
}

/**
 * Проверяет, стоит ли курсор явно внутри нижнего поля нового сообщения,
 * а не внутри inline-редактора отложенного сообщения.
 */
export function isFollowUpComposerFocused(doc?: ActiveElementDocLike | null): boolean {
  const targetDoc = doc !== undefined ? doc : typeof document !== "undefined" ? document : null;
  const el = targetDoc?.activeElement ?? null;
  if (!el || typeof el.closest !== "function") return false;
  return (
    el.closest("[data-follow-up-composer-anchor]") !== null &&
    el.closest("[data-queued-message-inline-editor]") === null
  );
}

function pickFrom<T extends ScopedComposerLike>(
  candidates: readonly T[],
  followUpFocused: boolean,
): T | null {
  if (!followUpFocused) {
    for (let i = candidates.length - 1; i >= 0; i -= 1) {
      const item = candidates[i];
      if (item.scope?.kind === "queued-message") return item;
    }
  }
  for (const item of candidates) {
    if (item.scope?.kind === "thread") return item;
  }
  return null;
}

/**
 * Выбирает композер для вставки диктовки (§3.1):
 * 1) сначала среди композеров активного треда (если `activeThreadId` задан);
 * 2) открытый `queued-message` (последний по порядку, т.к. `useComposers()` отдаёт
 *    старые первыми) важнее `thread`, кроме случая `followUpFocused === true`;
 * 3) запасной выбор — по всему списку, затем `list[0]` (`new-thread` и будущие виды).
 */
export function resolveComposerTarget<T extends ScopedComposerLike>(
  list: readonly T[],
  opts?: ResolveComposerTargetOptions,
): T | null {
  if (list.length === 0) return null;
  const followUpFocused = opts?.followUpFocused === true;
  const activeThreadId = opts?.activeThreadId;
  if (typeof activeThreadId === "string" && activeThreadId !== "") {
    const inActiveThread = list.filter((c) => c.scope?.threadId === activeThreadId);
    if (inActiveThread.length > 0) {
      const picked = pickFrom(inActiveThread, followUpFocused);
      if (picked !== null) return picked;
    }
  }
  return pickFrom(list, followUpFocused) ?? list[0] ?? null;
}

/**
 * Синглтон записи живого ввода — состояние уровня приложения, не компонента
 * (спека voice-stt-live §3.3): компоненты кнопки перемонтируются при смене
 * раскладки и навигации, запись прерываться не должна.
 *
 * Модель нажатия гибридная (§3.3): hold > 400 мс — «держи и говори»,
 * отпускание → end; тап < 400 мс — toggle, повторное нажатие или Enter → end.
 * Клиент держит СВОЮ копию всего PCM (§4.3а): на отпускании при мёртвом
 * сокете — новая сессия с реплеем; реконнект не удался за 5 с → WAV →
 * файловая цепочка через RPC liveFallback.
 */
import { GEMINI_BURST_BYTES } from "../pace.js";
import { pcmToWav } from "../wav.js";
import {
  MicCapture,
  RECORDER_STOP_TIMEOUT_MS,
  isDesktop,
  resetWebAudioBroken,
  type CaptureEvent,
  type MicCaptureLike,
} from "./capture.js";
import { RPC_FALLBACK_TIMEOUT_MS, rpc, type LiveFallbackResult, type LiveTokenResult } from "./rpc.js";

const WS_PATH = "/api/v1/plugins/voice-stt/http/live-voice";
const HOLD_MS = 400;
const MAX_RECORD_MS = 5 * 60_000;
const READY_TIMEOUT_MS = 8_000;
const RECONNECT_TIMEOUT_MS = 2_000;
/** Задержка перед попыткой живого реконнекта посреди записи (§4.3г). */
export const MID_RECORD_RECONNECT_MS = 400;
/** Максимум попыток живого реконнекта за одну запись (§4.3г). */
export const MAX_MID_RECORD_RECONNECTS = 2;
const DONE_DISMISS_MS = 1_600;
/** По умолчанию микрофон остаётся тёплым 30 с после записи. */
export const DEFAULT_WARM_MS = 30_000;
/** Вачдог финала (§4.4/§5): больше RPC_FALLBACK_TIMEOUT_MS, чтобы не срабатывать раньше таймаута RPC. */
const FINAL_TIMEOUT_MS = RPC_FALLBACK_TIMEOUT_MS + 5_000;

/** Сохранённый снимок записи для ручного повтора при сбое доставки (§4.3б). */
export type RetryPayload =
  | { kind: "pcm"; wav: Uint8Array }
  | { kind: "file"; parts: Blob[]; mimeType: string; filename: string };

export type RecorderPhase =
  | "idle"
  | "recording"
  | "reconnecting"
  | "finishing"
  | "done"
  | "error";

export interface RecorderView {
  phase: RecorderPhase;
  startedAt: number | null;
  /** Живой интерим-текст для оверлея (единственное место показа, §3.2). */
  interim: string;
  notice: string | null;
  /** Финал, который НЕ удалось вставить — остаётся в оверлее с «копировать». */
  finalText: string | null;
  engine: string | null;
  degraded: boolean;
  inserted: boolean;
  error: string | null;
  /** Снимок аудио сохранён после ошибки — тап по плашке повторит отправку (§3.2, §4.3б). */
  canRetry: boolean;
  level: number;
  /** Пришёл первый звук с микрофона — можно говорить (до этого «включаю микрофон»). */
  micLive: boolean;
  /** Первые 400 мс после pointerdown — ещё не решено, hold или тап. */
  holdArmed: boolean;
  /** Счётчик проигнорированных нажатий во время busy — визуальный фидбэк. */
  ignorePulse: number;
}

/**
 * Перенос FAB сбрасывает сохранённую запись ровно в состоянии `error` с `canRetry` (§4.3а).
 * Вынесено в чистую функцию для юнит-тестирования (P14).
 */
export function dragDiscardsRetry(view: Pick<RecorderView, "phase" | "canRetry">): boolean {
  return view.phase === "error" && view.canRetry;
}

const IDLE_VIEW: RecorderView = {
  phase: "idle",
  startedAt: null,
  interim: "",
  notice: null,
  finalText: null,
  engine: null,
  degraded: false,
  inserted: false,
  error: null,
  canRetry: false,
  level: 0,
  micLive: false,
  holdArmed: false,
  ignorePulse: 0,
};

/** Минимум хендла композера для синглтона (структурно = PluginComposerApi). */
export interface ComposerTarget {
  readonly key: string;
  readonly text?: string;
  readonly draft?: { readonly text?: string };
  readonly scope?: {
    readonly kind?: string;
    readonly threadId?: string;
    readonly queuedMessageId?: string;
    readonly projectId?: string | null;
  };
  insert(parts: string, options?: { at?: "cursor" | "end" }): void;
  focus?(): void;
}

/** Браузерный сокет — структурный минимум DOM WebSocket. */
export interface RecorderSock {
  readonly readyState: number;
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code: number; reason: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  binaryType?: string;
}

const SOCK_OPEN = 1;

type ServerFrame =
  | { type: "ready" }
  | { type: "interim"; text: string }
  | { type: "final"; text: string; engine: string; degraded?: boolean }
  | { type: "error"; code: string; message: string };

export interface RecorderDeps {
  rpc?: (method: string, input?: object) => Promise<unknown>;
  wsFactory?: (url: string) => RecorderSock;
  wsUrl?: () => string;
  capture?: MicCaptureLike;
  now?: () => number;
  holdMs?: number;
  maxRecordMs?: number;
  readyTimeoutMs?: number;
  reconnectTimeoutMs?: number;
  finalTimeoutMs?: number;
  doneDismissMs?: number;
  listenKeys?: boolean;
  listenPagehide?: boolean;
}

interface Attempt {
  sock: RecorderSock | null;
  helloSent: boolean;
  dead: boolean;
}

type Listener = () => void;

function concatPcm(chunks: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

function u8ToBase64(bytes: Uint8Array): string {
  let binary = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

export function createVoiceRecorder(deps: RecorderDeps = {}) {
  const now = deps.now ?? (() => Date.now());
  const callRpc = deps.rpc ?? ((method: string, input: object = {}) => rpc(method, input));
  const wsUrl =
    deps.wsUrl ??
    (() => {
      const proto = location.protocol === "https:" ? "wss:" : "ws:";
      return `${proto}//${location.host}${WS_PATH}`;
    });
  const wsFactory =
    deps.wsFactory ??
    ((url: string) => {
      const sock = new WebSocket(url) as unknown as RecorderSock;
      sock.binaryType = "arraybuffer";
      return sock;
    });
  const capture = deps.capture ?? new MicCapture();
  const holdMs = deps.holdMs ?? HOLD_MS;
  const maxRecordMs = deps.maxRecordMs ?? MAX_RECORD_MS;
  const readyTimeoutMs = deps.readyTimeoutMs ?? READY_TIMEOUT_MS;
  const reconnectTimeoutMs = deps.reconnectTimeoutMs ?? RECONNECT_TIMEOUT_MS;
  const finalTimeoutMs = deps.finalTimeoutMs ?? FINAL_TIMEOUT_MS;
  const doneDismissMs = deps.doneDismissMs ?? DONE_DISMISS_MS;
  const listenKeys = deps.listenKeys ?? typeof window !== "undefined";
  const listenPagehide = deps.listenPagehide ?? typeof window !== "undefined";

  let view: RecorderView = { ...IDLE_VIEW };
  /** Плашка результата/ошибки — новое нажатие её закрывает и стартует запись. */
  const isSettled = (): boolean => view.phase === "done" || view.phase === "error";
  const isActivePhase = (): boolean =>
    view.phase === "recording" || view.phase === "reconnecting" || view.phase === "finishing";

  /** Screen Wake Lock: держим экран включённым во время записи и финализации (§3.3). */
  interface WakeLockSentinelLike {
    released?: boolean;
    release(): Promise<void>;
    addEventListener?(type: "release", listener: () => void): void;
  }
  let wakeLock: WakeLockSentinelLike | null = null;
  let wakeLockPending = false;
  let wakeLockWanted = false;

  const releaseWakeLock = (): void => {
    wakeLockWanted = false;
    const sentinel = wakeLock;
    wakeLock = null;
    if (sentinel !== null) {
      try {
        void sentinel.release().catch(() => {});
      } catch {
        // тихо гасим
      }
    }
  };

  const acquireWakeLock = (): void => {
    wakeLockWanted = true;
    if (wakeLock !== null && wakeLock.released === true) {
      wakeLock = null;
    }
    if (wakeLock !== null || wakeLockPending) return;
    if (typeof navigator === "undefined") return;
    const wl = (
      navigator as unknown as {
        wakeLock?: { request?: (type: "screen") => Promise<WakeLockSentinelLike> };
      }
    ).wakeLock;
    if (!wl || typeof wl.request !== "function") return;
    wakeLockPending = true;
    let req: Promise<WakeLockSentinelLike>;
    try {
      req = Promise.resolve(wl.request("screen"));
    } catch {
      wakeLockPending = false;
      return;
    }
    void req
      .then((sentinel) => {
        wakeLockPending = false;
        if (!sentinel) return;
        if (!wakeLockWanted || !isActivePhase()) {
          try {
            void sentinel.release().catch(() => {});
          } catch {
            // тихо гасим
          }
          return;
        }
        wakeLock = sentinel;
        try {
          sentinel.addEventListener?.("release", () => {
            if (wakeLock === sentinel) wakeLock = null;
          });
        } catch {
          // ignore
        }
      })
      .catch(() => {
        wakeLockPending = false;
      });
  };

  if (listenPagehide && typeof document !== "undefined") {
    // Ушли со вкладки/из приложения — в idle гасим тёплый микрофон и Wake Lock;
    // при возвращении сбрасываем webAudioBroken в idle и перезахватываем Wake Lock в активной записи (§3.3, §8.0).
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") {
        if (view.phase === "idle") {
          capture.stop();
          releaseWakeLock();
        }
        return;
      }
      if (document.visibilityState === "visible") {
        if (view.phase === "idle") {
          resetWebAudioBroken();
        } else if (isActivePhase()) {
          acquireWakeLock();
        }
      }
    });
  }
  const listeners = new Set<Listener>();
  const patch = (next: Partial<RecorderView>): void => {
    view = { ...view, ...next };
    for (const fn of listeners) fn();
  };

  let target: ComposerTarget | null = null;
  /** Ключ редактора отложенного сообщения, который уже был открыт на старте записи (§3.3). */
  let initialQueuedKey: string | null = null;
  let targetResolver:
    | ((opts?: { readonly ignoreFollowUpFocus?: boolean }) => ComposerTarget | null)
    | null = null;
  let liveEnabled = true;
  let attempt: Attempt | null = null;
  let pcm: Uint8Array[] = [];
  let timers: Array<ReturnType<typeof setTimeout>> = [];
  let lastLevelAt = 0;
  let keydownAttached = false;
  let pointerReleaseAttached = false;
  let pagehideAttached = false;
  let readySeen = false;
  /** Счётчик попыток живого реконнекта за текущую запись (§4.3г). */
  let midRecordReconnects = 0;
  /** Имеет смысл пробовать реплей при мёртвом сокете (hello уходил, старт не деградировал), §4.3а. */
  let canReplay = false;

  const pcmByteLength = (): number => {
    let total = 0;
    for (const chunk of pcm) total += chunk.byteLength;
    return total;
  };
  /** Снимок записи в памяти вкладки на время finishing/error (§4.3б). */
  let retryPayload: RetryPayload | null = null;
  /** Опция stop({ warm }): false гасит микрофон без прогрева после flush/finish (§3.3). */
  let stopWarm = true;
  /** Монотонное поколение завершения: отсекает поздние ответы отменённых/предыдущих liveFallback. */
  let finishGen = 0;
  /** Поколение текущего in-flight fileFallback (single-flight). */
  let fileFallbackActiveGen: number | null = null;
  let lastReleaseStamp = -1;

  const hasRetryAudio = (payload: RetryPayload | null): boolean => {
    if (payload === null) return false;
    if (payload.kind === "pcm") return payload.wav.byteLength > 0;
    return payload.parts.some((part) => part.size > 0);
  };
  /**
   * Физически удерживаемый пресс и его pointerId (§3.3): window pointerup
   * кончает запись только пока исходный пресс ещё нажат. Без этого ЛЮБОЕ
   * отпускание в toggle-режиме (клик/скролл/выделение, в т.ч. по оверлею)
   * обрывало бы диктовку — пост-ревью, блокер.
   */
  let pressHeld = false;
  let activePointerId: number | null = null;

  const arm = (fn: () => void, ms: number): void => {
    timers.push(setTimeout(fn, ms));
  };
  const armFinishWatchdog = (): void => {
    const gen = finishGen;
    arm(() => {
      if (gen === finishGen && view.phase === "finishing") void fileFallback();
    }, finalTimeoutMs);
  };
  /**
   * Таймер авто-скрытия done-оверлея живёт ОТДЕЛЬНО от timers (пост-ревью,
   * блокер): deliver армит его после teardown — обычный clearTimers его не
   * снимает, а срабатывание посреди следующей записи ставило view в idle
   * с мёртвыми Esc/Enter. Чистится на dismiss/pressStart/teardown.
   */
  let dismissTimer: ReturnType<typeof setTimeout> | null = null;
  const clearDismiss = (): void => {
    if (dismissTimer !== null) {
      clearTimeout(dismissTimer);
      dismissTimer = null;
    }
  };
  const armDismiss = (): void => {
    clearDismiss();
    dismissTimer = setTimeout(() => {
      dismissTimer = null;
      if (view.phase === "done") patch({ ...IDLE_VIEW, ignorePulse: view.ignorePulse });
    }, doneDismissMs);
  };
  const clearTimers = (): void => {
    for (const t of timers) clearTimeout(t);
    timers = [];
  };

  const onKeyDown = (ev: KeyboardEvent): void => {
    if (view.phase === "idle") return;
    if (ev.key === "Escape") {
      ev.preventDefault();
      ev.stopPropagation();
      if (view.phase === "error" || view.phase === "done") {
        recorder.dismiss();
      } else {
        recorder.cancel("esc");
      }
      return;
    }
    if (ev.key === "Enter") {
      if (view.phase !== "recording" && view.phase !== "reconnecting") return;
      // Enter в оверлее → end + вставка; submit черновика — НИКОГДА (§3.3).
      ev.preventDefault();
      ev.stopPropagation();
      recorder.stop();
    }
  };

  const onWindowRelease = (ev: Event): void => {
    // Отпускание вне кнопки (уехал палец/курсор) — тот же жест конца.
    recorder.pressEnd(ev as PointerEvent);
  };

  const attachKeyHook = (): void => {
    if (typeof window === "undefined") return;
    if (listenKeys && !keydownAttached) {
      window.addEventListener("keydown", onKeyDown, true);
      keydownAttached = true;
    }
  };
  const detachNonKeyHooks = (): void => {
    if (typeof window === "undefined") return;
    if (pointerReleaseAttached) {
      window.removeEventListener("pointerup", onWindowRelease);
      window.removeEventListener("pointercancel", onWindowRelease);
      pointerReleaseAttached = false;
    }
    if (pagehideAttached) {
      window.removeEventListener("pagehide", onPageHide);
      pagehideAttached = false;
    }
  };
  const attachWindowHooks = (): void => {
    if (typeof window === "undefined") return;
    attachKeyHook();
    if (listenKeys && !pointerReleaseAttached) {
      window.addEventListener("pointerup", onWindowRelease);
      window.addEventListener("pointercancel", onWindowRelease);
      pointerReleaseAttached = true;
    }
    if (listenPagehide && !pagehideAttached) {
      window.addEventListener("pagehide", onPageHide);
      pagehideAttached = true;
    }
  };
  const detachWindowHooks = (): void => {
    if (typeof window === "undefined") return;
    if (keydownAttached) {
      window.removeEventListener("keydown", onKeyDown, true);
      keydownAttached = false;
    }
    detachNonKeyHooks();
  };
  const onPageHide = (): void => {
    if (view.phase === "finishing") {
      // Распознавание уже летит — не отменяем, гасим только микрофон (§3.3).
      capture.stop();
      return;
    }
    if (view.phase === "recording" || view.phase === "reconnecting") {
      if (pcm.length > 0 || recMode || capture.isRecorderMode?.()) {
        // Непустая запись — авто-завершение без синхронного capture.stop() до flush/finish (§3.3).
        recorder.stop({ warm: false });
        return;
      }
      recorder.cancel("pagehide");
      capture.stop();
      return;
    }
    capture.stop();
  };

  /**
   * Диагностика захвата → лог сервера. До hello копим в очередь и
   * отправляем сразу после него (§8.1).
   */
  let diagQueue: string[] = [];
  const sendDiag = (msg: string): void => {
    const a = attempt;
    if (a && !a.dead && a.helloSent && a.sock?.readyState === SOCK_OPEN) {
      sendJson(a, { type: "diag", msg });
    } else if (diagQueue.length < 20) {
      diagQueue.push(msg);
    }
  };
  /**
   * Диагностика и тогда, когда живого сокета нет (запасной режим, итог
   * вставки после teardown): через RPC clientLog, без ожидания ответа.
   */
  const reportDiag = (msg: string): void => {
    const a = attempt;
    if (a && !a.dead && a.helloSent && a.sock?.readyState === SOCK_OPEN) {
      sendJson(a, { type: "diag", msg });
      return;
    }
    void callRpc("clientLog", { msg: msg.slice(0, 500) }).catch(() => {});
  };
  const flushDiag = (a: Attempt): void => {
    const q = diagQueue;
    diagQueue = [];
    for (const msg of q) sendJson(a, { type: "diag", msg });
  };
  const MIC_RESTARTED_NOTICE = "микрофон перезапущен — жду звук…";
  const MIC_STREAM_NOTICE = "запасной захват звука — говорите";
  const MIC_NOTICES = new Set(["микрофон пропал — перезапускаю…", MIC_RESTARTED_NOTICE, MIC_STREAM_NOTICE]);
  const onCaptureEvent = (ev: CaptureEvent): void => {
    const live = view.phase === "recording" || view.phase === "reconnecting";
    if (!live && !standbyOn) return;
    if (!live) {
      // Предзахват: только в лог (уйдёт после hello), без плашки.
      if (ev.kind === "started") sendDiag(`mic started (pre-roll): ${ev.info}`);
      else sendDiag(`mic ${ev.kind} (pre-roll): ${"info" in ev ? ev.info : ev.reason}`);
      if (ev.kind === "fallback") recMode = true; // pressStart не откроет сокет
      return;
    }
    if (ev.kind === "fallback") {
      enterRecorderMode(ev.info);
      return;
    }
    if (ev.kind === "stream") {
      // Web Audio молчит, но звук идёт потоком через MediaRecorder — живая
      // сессия продолжается, текст по ходу речи сохраняется.
      sendDiag(`mic recorder stream: ${ev.info}`);
      if (!view.micLive) patch({ notice: MIC_STREAM_NOTICE });
      return;
    }
    if (ev.kind === "started") sendDiag(`mic started: ${ev.info}`);
    else if (ev.kind === "state") sendDiag(`mic ${ev.info}`);
    else if (ev.kind === "stall") {
      sendDiag(`mic stall: ${ev.reason}`);
      patch({ notice: "микрофон пропал — перезапускаю…" });
    } else if (ev.kind === "restarted") {
      sendDiag(`mic restarted: ${ev.info}`);
      // Не сбрасываем в тишину: пока звука нет, плашка говорит, что происходит.
      patch({ notice: view.micLive ? null : MIC_RESTARTED_NOTICE });
    } else if (ev.kind === "failed") {
      sendDiag(`mic failed: ${ev.reason}`);
      patch({ notice: "микрофон не отвечает — проверьте устройство ввода в системе" });
    }
  };

  /**
   * Предзахват (касание FAB на телефоне): микрофон поднимается на касании,
   * звук копится в preroll; если касание стало тапом/удержанием — preroll
   * уходит в начало записи, если переносом — всё гасится. Включение
   * микрофона на iOS ~0.5–1 с — так оно идёт параллельно с жестом.
   */
  /**
   * Запасной режим (Web Audio молчит): запись идёт MediaRecorder-ом, живая
   * сессия Gemini не нужна — закрываем сокет; по концу записи файл уходит
   * в файловую цепочку (liveFallback), текст — без интеримов.
   */
  let recMode = false;
  /** Идёт досылка хвоста потокового запасного захвата перед end. */
  let flushing = false;
  /** Хвост уже дослан — второй раз не досылаем (иначе петля stop→flush→stop). */
  let flushed = false;
  const enterRecorderMode = (info: string): void => {
    recMode = true;
    sendDiag(`mic fallback: ${info}`);
    const a = attempt;
    if (a && !a.dead) {
      if (a.helloSent) sendJson(a, { type: "cancel", reason: "web audio silent → MediaRecorder fallback" });
      a.dead = true;
      try {
        a.sock?.close();
      } catch {
        // уже закрыт
      }
    }
    patch({
      phase: view.phase === "reconnecting" ? "recording" : view.phase,
      micLive: true,
      notice: "живого текста не будет — распознаю после записи",
    });
  };

  /** Тёплый микрофон после записи (мс); на телефоне по умолчанию 0 (§8.0). */
  let warmMs = isDesktop() ? DEFAULT_WARM_MS : 0;
  let standby: Promise<void> | null = null;
  /**
   * Предзахват включён — ставится ДО capture.start: тёплый микрофон отдаёт
   * кольцо «до нажатия» синхронно внутри start, раньше чем start вернёт
   * промис; без флага эти чанки терялись.
   */
  let standbyOn = false;
  let standbyError: unknown = null;
  let preroll: Uint8Array[] = [];
  let prerollBytes = 0;
  const PREROLL_MAX_BYTES = 64_000; // ~2 с PCM16 16 кГц
  /** Диагностика задержки «нажатие → первый звук». */
  let pressAt = 0;
  let firstAudioAt = 0;

  const sendJson = (a: Attempt, frame: object): void => {
    try {
      if (a.sock?.readyState === SOCK_OPEN) a.sock.send(JSON.stringify(frame));
    } catch {
      // сокет умер при отправке — путь фоллбэка покроет
    }
  };

  const onMicChunk = (bytes: Uint8Array, level: number): void => {
    // Поздний чанк после cancel/stop — не запись: generation-гард в
    // capture не пускает поток, это вторая линия (блокер «сирота»).
    if (firstAudioAt === 0) firstAudioAt = now();
    if ((view.phase === "idle" || isSettled()) && standbyOn) {
      preroll.push(bytes);
      prerollBytes += bytes.byteLength;
      while (prerollBytes > PREROLL_MAX_BYTES && preroll.length > 1) {
        prerollBytes -= preroll[0].byteLength;
        preroll.shift();
      }
      return;
    }
    if (attempt === null) return;
    if (view.phase !== "recording" && view.phase !== "reconnecting") return;
    if (!view.micLive) sendDiag(`mic first audio ${firstAudioAt - pressAt}ms after press`);
    pcm.push(bytes);
    const a = attempt;
    if (a?.helloSent && a.sock?.readyState === SOCK_OPEN) {
      try {
        a.sock.send(bytes);
      } catch {
        // кадр остался в pcm — долетит реплеем
      }
    }
    const t = now();
    if (!view.micLive) {
      lastLevelAt = t;
      // Долгое включение Bluetooth/AirPods: сдвигаем старт секундомера на первый звук (§3.2).
      const startedAt =
        view.startedAt !== null && t - view.startedAt > 500 ? t : view.startedAt;
      // Звук пошёл — сообщения сторожа больше не актуальны.
      patch({
        level,
        micLive: true,
        startedAt,
        ...(view.notice !== null && MIC_NOTICES.has(view.notice) ? { notice: null } : {}),
      });
    } else if (t - lastLevelAt > 90) {
      lastLevelAt = t;
      patch({ level });
    }
  };

  const teardown = (opts?: { stopMic?: boolean; keepKeys?: boolean }): void => {
    releaseWakeLock();
    finishGen += 1;
    fileFallbackActiveGen = null;
    const a = attempt;
    attempt = null;
    clearTimers();
    clearDismiss();
    if (opts?.keepKeys) {
      detachNonKeyHooks();
      attachKeyHook();
    } else {
      detachWindowHooks();
    }
    if (a) {
      a.dead = true;
      try {
        a.sock?.close();
      } catch {
        // уже закрыт
      }
    }
    if (opts?.stopMic || !stopWarm) {
      capture.stop();
    } else {
      capture.park(warmMs); // тёплый микрофон — следующая запись стартует мгновенно
    }
    standby = null;
    standbyOn = false;
    recMode = false;
    flushing = false;
    flushed = false;
    canReplay = false;
    stopWarm = true;
    preroll = [];
    prerollBytes = 0;
  };

  const fail = (message: string): void => {
    // Отменённая сессия не воскрешает оверлей поздней ошибкой.
    if (view.phase === "idle") return;
    // Причина — в лог сервера (диагностика «то работает, то нет»).
    const a = attempt;
    if (a && !a.dead && a.helloSent) sendJson(a, { type: "cancel", reason: `client error: ${message}` });
    retryPayload = null;
    teardown();
    patch({ phase: "error", error: message, notice: null, holdArmed: false, canRetry: false });
  };

  /**
   * Ошибка во время finishing (§4.3б п.5): при непустом снимке аудио сохраняется,
   * микрофон гасится, хук Esc остаётся подключён, `canRetry: true`.
   */
  const failOnFinishing = (message: string): void => {
    if (view.phase !== "finishing") return;
    if (hasRetryAudio(retryPayload)) {
      teardown({ stopMic: true, keepKeys: true });
      patch({ phase: "error", error: message, notice: null, holdArmed: false, canRetry: true });
      return;
    }
    retryPayload = null;
    teardown({ stopMic: true });
    patch({ phase: "error", error: message, notice: null, holdArmed: false, canRetry: false });
  };

  /**
   * Финал в черновик: insert по сохранённому хендлу ({at:"end"} работает и
   * для композера вне экрана). Композер ушёл/редактор закрыт → текст
   * остаётся в оверлее с «копировать» — тихих потерь нет (§3.3).
   */
  const deliver = (text: string, engine: string, degraded: boolean): void => {
    // Финал приходит только из finishing; cancel во время ожидания (в т.ч.
    // в полёте WAV-фоллбэка) — результат больше не вставляем.
    if (view.phase !== "finishing") {
      reportDiag(`deliver skipped: phase ${view.phase} (${text.length} chars via ${engine})`);
      return;
    }
    const via = `${engine}${degraded ? " (fallback)" : ""}${recMode ? " [recorder]" : ""}`;
    // Любой успешный deliver всегда обнуляет снимок до перехода в done (§4.3б п.7).
    retryPayload = null;
    teardown();
    if (engine === "silence" || text.trim() === "") {
      reportDiag(`deliver: empty via ${via}`);
      patch({
        phase: "done",
        interim: "",
        notice: "тишина — ничего не распознано",
        engine,
        degraded,
        inserted: false,
        finalText: null,
        canRetry: false,
        holdArmed: false,
      });
      armDismiss();
      return;
    }
    let inserted = false;
    if (target !== null) {
      try {
        const live = targetResolver?.() ?? null;
        const targetThreadId = target.scope?.threadId;
        const dest =
          target.scope?.kind === "thread" &&
          typeof targetThreadId === "string" &&
          targetThreadId !== "" &&
          live !== null &&
          live.scope?.kind === "queued-message" &&
          live.scope.threadId === targetThreadId &&
          live.key !== initialQueuedKey
            ? live
            : target;
        const textSource = live !== null && live.key === dest.key ? live : dest;
        const existing = textSource.text ?? textSource.draft?.text ?? "";
        const toInsert =
          existing !== "" && !/\s$/u.test(existing) && !/^\s/u.test(text) ? ` ${text}` : text;
        dest.insert(toInsert, { at: "end" });
        inserted = true;
        if (isDesktop()) {
          try {
            dest.focus?.();
          } catch {
            // фокус — best effort
          }
        }
      } catch {
        inserted = false;
      }
    }
    reportDiag(
      `deliver: ${text.length} chars via ${via} → ${inserted ? "inserted" : target === null ? "NO composer target" : "insert threw"}`,
    );
    patch({
      phase: "done",
      interim: "",
      engine,
      degraded,
      inserted,
      finalText: inserted ? null : text,
      notice: inserted ? "вставлено в черновик" : "композер недоступен — текст ниже",
      canRetry: false,
      holdArmed: false,
    });
    if (inserted) {
      armDismiss();
    }
  };

  /** Файловая цепочка (§4.3а): WAV → RPC liveFallback → codex→groq(+gemini). */
  const fileFallback = async (): Promise<void> => {
    if (view.phase !== "finishing") return; // двойной запуск не нужен
    if (recMode) return; // запасной режим отдаёт свой файл, PCM нет
    if (fileFallbackActiveGen === finishGen) return; // single-flight на текущее поколение
    clearTimers();
    const a = attempt;
    if (a && !a.dead) {
      a.dead = true;
      try {
        a.sock?.close();
      } catch {
        // уже закрыт
      }
    }
    const gen = ++finishGen;
    fileFallbackActiveGen = gen;
    const pcmBytes = concatPcm(pcm);
    const wav = retryPayload?.kind === "pcm" ? retryPayload.wav : pcmToWav(pcmBytes);
    if (retryPayload === null && pcmBytes.byteLength > 0) {
      retryPayload = { kind: "pcm", wav };
    }
    patch({ notice: "фоллбэк на файловую цепочку…" });
    try {
      const res = (await callRpc("liveFallback", {
        audioBase64: u8ToBase64(wav),
        filename: "live-dictation.wav",
      })) as LiveFallbackResult;
      if (gen !== finishGen || view.phase !== "finishing") return;
      if (res.ok) {
        deliver(res.text, res.engine, true);
      } else {
        failOnFinishing(`фоллбэк не сработал: ${res.message}`);
      }
    } catch (e) {
      if (gen !== finishGen || view.phase !== "finishing") return;
      failOnFinishing(`фоллбэк не сработал: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      if (fileFallbackActiveGen === gen) fileFallbackActiveGen = null;
    }
  };

  /**
   * Мёртвый сокет на отпускании (§4.3а): новая сессия, реплей всего PCM
   * (эквивалент файлового blast), end сразу за ним. Не удалось за 2 с →
   * файловая цепочка.
   */
  const replayAndFinish = (): void => {
    // Старая попытка гасится: её кадры и close больше ни на что не влияют.
    const old = attempt;
    if (old !== null) {
      old.dead = true;
      try {
        old.sock?.close();
      } catch {
        // уже закрыт
      }
    }
    const a: Attempt = { sock: null, helloSent: false, dead: false };
    attempt = a;
    const snapshot = pcm;
    let busyRetries = 0;
    arm(() => {
      if (attempt === a && !a.dead && !a.helloSent) {
        a.dead = true;
        try {
          a.sock?.close();
        } catch {
          // уже закрыт
        }
        void fileFallback();
      }
    }, reconnectTimeoutMs);
    const openReplay = (): void => {
      let sock: RecorderSock;
      try {
        sock = wsFactory(wsUrl());
      } catch {
        a.dead = true;
        void fileFallback();
        return;
      }
      a.sock = sock;
      // Параллельно с открытием WS запрашиваем токен (§4.1); гасим unhandled без подмены.
      const tokenP = callRpc("liveToken", {}) as Promise<LiveTokenResult>;
      tokenP.catch(() => {});
      sock.onopen = () => {
        void (async () => {
          try {
            const res = await tokenP;
            if (a.dead) return;
            sock.send(JSON.stringify({ type: "hello", token: res.token }));
            a.helloSent = true;
            for (const chunk of snapshot) sock.send(chunk);
            sock.send(JSON.stringify({ type: "end" }));
            armFinishWatchdog();
          } catch {
            if (!a.dead) {
              a.dead = true;
              try {
                a.sock?.close();
              } catch {
                // уже закрыт
              }
              void fileFallback();
            }
          }
        })();
      };
      sock.onmessage = (ev) => onServerMessage(a, ev.data);
      sock.onclose = (ev) => {
        if (a.dead) return;
        // Сервер ещё не успел снести старое соединение — пара ретраев (§4.3а-гонка).
        if (ev.code === 4009 && busyRetries < 2) {
          busyRetries += 1;
          arm(() => {
            if (!a.dead && attempt === a) openReplay();
          }, 250);
          return;
        }
        a.dead = true;
        void fileFallback();
      };
      sock.onerror = () => {
        if (a.dead) return;
        a.dead = true;
        try {
          a.sock?.close();
        } catch {
          // уже закрыт
        }
        void fileFallback();
      };
    };
    openReplay();
  };

  const onServerMessage = (a: Attempt, data: unknown): void => {
    if (a.dead || typeof data !== "string") return;
    let frame: ServerFrame;
    try {
      frame = JSON.parse(data) as ServerFrame;
    } catch {
      return;
    }
    if (frame.type === "ready") {
      readySeen = true;
      patch({
        ...(view.phase === "reconnecting" ? { phase: "recording" } : {}),
        notice: null,
      });
      return;
    }
    if (frame.type === "interim") {
      patch({ interim: frame.text });
      return;
    }
    if (frame.type === "final") {
      deliver(frame.text, frame.engine, frame.degraded === true);
      return;
    }
    if (frame.type === "error") {
      if (view.phase === "finishing") {
        // Сервер не смог финиш — §4.3а: у клиента весь PCM → WAV-фоллбэк.
        a.dead = true;
        try {
          a.sock?.close();
        } catch {
          // уже закрыт
        }
        void fileFallback();
        return;
      }
      if (view.phase === "recording" || view.phase === "reconnecting") {
        if (frame.code === "busy") {
          // Сервер шлёт error/busy перед закрытием 4009 — решение принимает onclose (§4.3г п. 8).
          return;
        }
        // Серверная сессия умерла посреди записи — у нас есть весь PCM,
        // на отпускании уйдём реплеем/файлом (§4.3а).
        a.dead = true;
        try {
          a.sock?.close();
        } catch {
          // уже закрыт
        }
        patch({ phase: "reconnecting", notice: frame.message });
        return;
      }
      fail(frame.message);
    }
  };

  /** Обрыв живого сокета во время записи: до 2 попыток реконнекта при буфере ≤ 30 с (§4.3г). */
  const handleMidRecordDrop = (a: Attempt, codeOrError: string): void => {
    if (recMode || flushing) return;
    if (pcmByteLength() <= GEMINI_BURST_BYTES && midRecordReconnects < MAX_MID_RECORD_RECONNECTS) {
      midRecordReconnects += 1;
      reportDiag(
        `socket closed (${codeOrError}) → reconnect ${midRecordReconnects}/${MAX_MID_RECORD_RECONNECTS}`,
      );
      patch({ phase: "reconnecting", notice: "переподключение…" });
      arm(() => {
        if (
          attempt === a &&
          (view.phase === "recording" || view.phase === "reconnecting") &&
          !recMode &&
          !flushing
        ) {
          openSocket();
        }
      }, MID_RECORD_RECONNECT_MS);
      return;
    }
    const why = midRecordReconnects >= MAX_MID_RECORD_RECONNECTS ? "attempts" : "size";
    canReplay = false;
    reportDiag(`socket closed (${codeOrError}) → local buffer: ${why}`);
    patch({
      phase: "reconnecting",
      notice: "связь прервалась — пишу локально, распознаю в конце",
    });
  };

  const openSocket = (): void => {
    readySeen = false;
    const a: Attempt = { sock: null, helloSent: false, dead: false };
    attempt = a;
    arm(() => {
      // §4.3а / §4.3г п. 4: отсутствие ready сверх readyTimeoutMs не обрывает запись —
      // закрываем только сокет и пишем локально в pcm[].
      if (
        attempt === a &&
        !a.dead &&
        (view.phase === "recording" || view.phase === "reconnecting") &&
        !readySeen
      ) {
        if (a.helloSent) sendJson(a, { type: "cancel", reason: "ready timeout → local buffer" });
        a.dead = true;
        canReplay = false;
        try {
          a.sock?.close();
        } catch {
          // уже закрыт
        }
        reportDiag("ready timeout → local buffer");
        patch({ phase: "reconnecting", notice: "сервер занят — пишу локально, распознаю в конце" });
      }
    }, readyTimeoutMs);
    let sock: RecorderSock;
    try {
      sock = wsFactory(wsUrl());
    } catch (e) {
      a.dead = true;
      canReplay = false;
      reportDiag(`ws open failed → local buffer: ${e instanceof Error ? e.message : String(e)}`);
      patch({ phase: "reconnecting", notice: "сервер занят — пишу локально, распознаю в конце" });
      return;
    }
    a.sock = sock;
    // Параллельно с открытием WS запрашиваем liveToken (§4.1); исходный промис
    // сохраняется, чтобы отличить «живой ввод выключен» от транзиентной ошибки.
    const tokenP = callRpc("liveToken", {}) as Promise<LiveTokenResult>;
    tokenP.catch(() => {});
    sock.onopen = () => {
      void (async () => {
        try {
          const res = await tokenP;
          if (a.dead || attempt !== a) return;
          // hello → сразу поток PCM, ready не ждём (§4.2): сервер буферит.
          sock.send(JSON.stringify({ type: "hello", token: res.token }));
          a.helloSent = true;
          canReplay = true;
          for (const chunk of pcm) sock.send(chunk);
          flushDiag(a);
        } catch (e) {
          if (a.dead || attempt !== a) return;
          const msg = e instanceof Error ? e.message : String(e);
          if (/живой ввод выключен/i.test(msg)) {
            fail(`сервер живого ввода недоступен: ${msg}`);
            return;
          }
          a.dead = true;
          canReplay = false;
          try {
            a.sock?.close();
          } catch {
            // уже закрыт
          }
          reportDiag(`liveToken failed → local buffer: ${msg}`);
          if (view.phase === "recording" || view.phase === "reconnecting") {
            patch({ phase: "reconnecting", notice: "сервер занят — пишу локально, распознаю в конце" });
          }
        }
      })();
    };
    sock.onmessage = (ev) => onServerMessage(a, ev.data);
    sock.onclose = (ev) => {
      if (a.dead || attempt !== a) return;
      a.dead = true;
      if (view.phase === "recording" || view.phase === "reconnecting") {
        handleMidRecordDrop(a, String(ev.code));
        return;
      }
      if (view.phase === "finishing") {
        if (canReplay && pcmByteLength() <= GEMINI_BURST_BYTES) void replayAndFinish();
        else void fileFallback();
      }
    };
    sock.onerror = () => {
      if (a.dead || attempt !== a) return;
      a.dead = true;
      if (view.phase === "recording" || view.phase === "reconnecting") {
        handleMidRecordDrop(a, "error");
      } else if (view.phase === "finishing") {
        if (canReplay && pcmByteLength() <= GEMINI_BURST_BYTES) void replayAndFinish();
        else void fileFallback();
      } else {
        fail("не удалось подключиться к серверу живого ввода");
      }
    };
  };

  const recorder = {
    subscribe(fn: Listener): () => void {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    getSnapshot(): RecorderView {
      return view;
    },

    /** Питание настройки liveInput — выключает все входы разом (§7). */
    setLiveEnabled(enabled: boolean): void {
      liveEnabled = enabled;
      if (!enabled) {
        if (view.phase !== "idle") recorder.cancel("live input disabled");
        capture.stop();
      }
    },
    /** Сколько держать микрофон тёплым после записи (настройка micWarmSeconds). */
    setWarmMs(ms: number): void {
      const fallback = isDesktop() ? DEFAULT_WARM_MS : 0;
      warmMs = Number.isFinite(ms) ? Math.max(0, Math.min(ms, 600_000)) : fallback;
      if (warmMs === 0 && view.phase === "idle" && !standbyOn) capture.stop();
    },
    /** Выключить тёплый микрофон (смена устройства в настройках). */
    releaseMic(): void {
      if (view.phase === "idle" || isSettled()) {
        standby = null;
        standbyOn = false;
        preroll = [];
        prerollBytes = 0;
        capture.stop();
      }
    },
    isLiveEnabled(): boolean {
      return liveEnabled;
    },
    isActive(): boolean {
      return isActivePhase();
    },

    /** Резолвер «primary/focused» композера — ставит ComposersBridge. */
    setTargetResolver(
      resolver:
        | ((opts?: { readonly ignoreFollowUpFocus?: boolean }) => ComposerTarget | null)
        | null,
    ): void {
      targetResolver = resolver;
    },

    /**
     * pointerdown на кнопке: старт немедленно (прогрев §3.3), iOS-unlock в
     * жесте. `pointerId` — только у реального указателя; команда/футер
     * стартуют без него (pressHeld=false → чужие отпускания игнорятся).
     */
    /**
     * Касание FAB в покое: только будим AudioContext в жесте (требование
     * iOS) — без микрофона и сокета, чтобы перенос кнопки не тормозил.
     */
    /** Касание FAB: только AudioContext в жесте (iOS), микрофон не трогаем. */
    wake(): void {
      if (view.phase === "idle" || isSettled()) capture.unlock();
    },
    /** Касание держится без сдвига — поднимаем микрофон заранее (pre-roll). */
    prime(touchAt?: number): void {
      if (view.phase !== "idle" && !isSettled()) return;
      capture.unlock(); // идемпотентно
      if (standby !== null) return;
      pressAt = touchAt ?? now(); // задержку считаем от самого касания
      firstAudioAt = 0;
      diagQueue = [];
      preroll = [];
      prerollBytes = 0;
      standbyError = null;
      recMode = false;
      standbyOn = true;
      standby = capture.start(onMicChunk, onCaptureEvent).catch((e: unknown) => {
        standbyError = e;
      });
    },
    /** Касание оказалось переносом — предзахват и контекст гасим. */
    unprime(): void {
      if (view.phase !== "idle" && !isSettled()) return;
      if (standby === null && !standbyOn) return;
      capture.park(warmMs); // перенос — тёплый микрофон не гасим
      standby = null;
      standbyOn = false;
      preroll = [];
      prerollBytes = 0;
    },

    pressStart(
      composer?: ComposerTarget | null,
      pointerId?: number,
      opts?: { hold?: boolean },
    ): void {
      if (!liveEnabled) return;
      if (view.phase === "recording" || view.phase === "reconnecting") {
        // Повторное нажатие в toggle-режиме → end (§3.3).
        recorder.stop();
        return;
      }
      if (isSettled()) {
        // Плашка результата/ошибки ещё висит — явный отказ: сбрасываем снимок и начинаем новую запись.
        retryPayload = null;
        clearDismiss();
        detachWindowHooks();
        patch({ ...IDLE_VIEW, ignorePulse: view.ignorePulse });
      }
      if (view.phase !== "idle") {
        patch({ ignorePulse: view.ignorePulse + 1 });
        return;
      }
      finishGen += 1;
      fileFallbackActiveGen = null;
      retryPayload = null;
      canReplay = false;
      midRecordReconnects = 0;
      stopWarm = true;
      pressHeld = pointerId !== undefined;
      activePointerId = pointerId ?? null;
      clearDismiss(); // протухший авто-скрыватель не должен жить в новой сессии
      target = composer ?? null;
      const initialQueued = targetResolver?.({ ignoreFollowUpFocus: true }) ?? null;
      initialQueuedKey =
        initialQueued !== null && initialQueued.scope?.kind === "queued-message"
          ? initialQueued.key
          : null;
      // Предзахват уже идёт — его звук становится началом записи.
      const sb = standby;
      standby = null;
      standbyOn = false;
      pcm = sb !== null ? preroll : [];
      preroll = [];
      prerollBytes = 0;
      if (sb === null) {
        diagQueue = [];
        pressAt = now();
        firstAudioAt = 0;
        recMode = false;
      }
      readySeen = false;
      patch({
        ...IDLE_VIEW,
        phase: "recording",
        startedAt: now(),
        holdArmed: true,
        notice: "подключение…",
        ignorePulse: view.ignorePulse,
        micLive: pcm.length > 0,
      });
      acquireWakeLock();
      if (pcm.length > 0) sendDiag(`mic first audio ${firstAudioAt - pressAt}ms after press (pre-roll ${pcm.length} chunks)`);
      capture.unlock(); // синхронно в нажатии — требование iOS (§3.3)
      attachWindowHooks();
      if (opts?.hold === true) {
        // Удержание уже распознано (FAB): отпускание = конец записи.
        patch({ holdArmed: false, notice: view.notice });
      } else {
        arm(() => patch({ holdArmed: false }), holdMs);
      }
      arm(() => {
        if (view.phase === "recording" || view.phase === "reconnecting") {
          patch({ notice: "лимит 5 минут — завершаю" });
          recorder.stop();
        }
      }, maxRecordMs);
      if (recMode) {
        // Запасной режим уже включился на предзахвате — живая сессия не нужна.
        patch({ micLive: true, notice: "живого текста не будет — распознаю после записи" });
      } else {
        openSocket();
      }
      if (sb !== null) {
        void sb.then(() => {
          if (standbyError !== null && (view.phase === "recording" || view.phase === "reconnecting")) {
            const e = standbyError;
            fail(`микрофон недоступен: ${e instanceof Error ? e.message : String(e)}`);
          }
        });
        return;
      }
      void (async () => {
        try {
          await capture.start(onMicChunk, onCaptureEvent);
        } catch (e) {
          if (view.phase === "recording" || view.phase === "reconnecting") {
            fail(`микрофон недоступен: ${e instanceof Error ? e.message : String(e)}`);
          }
        }
      })();
    },

    /**
     * Отпускание ИСХОДНОГО пресса: <400 мс — toggle (запись продолжается),
     * иначе → end. Игнорится, когда пресс не удерживается (toggle-режим:
     * конец — только повторное нажатие кнопки или Enter, §3.3) или когда
     * pointerId чужой. Одно отпускание приходит и в React-кнопку, и в
     * window — дедупликация по timeStamp + сброс pressHeld.
     */
    pressEnd(ev?: { timeStamp?: number; pointerId?: number }): void {
      if (!pressHeld) return;
      if (
        activePointerId !== null &&
        ev?.pointerId !== undefined &&
        ev.pointerId !== activePointerId
      ) {
        return;
      }
      pressHeld = false;
      activePointerId = null;
      if (ev?.timeStamp !== undefined) {
        if (ev.timeStamp === lastReleaseStamp) return;
        lastReleaseStamp = ev.timeStamp;
      }
      if (view.phase !== "recording" && view.phase !== "reconnecting") return;
      if (view.holdArmed) {
        patch({ holdArmed: false, notice: null });
        return;
      }
      recorder.stop();
    },

    /** Команда/футер: запись → end; idle → старт с резолвом цели. */
    toggle(composer?: ComposerTarget | null): void {
      if (!liveEnabled) return;
      if (view.phase === "recording" || view.phase === "reconnecting") {
        recorder.stop();
        return;
      }
      if (view.phase !== "idle" && !isSettled()) return;
      recorder.pressStart(composer ?? targetResolver?.() ?? null);
      // Команда — не hold: сразу снимаем «дедлайн удержания».
      patch({ holdArmed: false });
    },

    /** Отпускание/Enter: конец записи → final → вставка (§3.3). */
    stop(opts?: { warm?: boolean }): void {
      if (opts?.warm === false) stopWarm = false;
      if (view.phase !== "recording" && view.phase !== "reconnecting") return;
      if (!recMode && !flushing && !flushed && capture.isStreaming?.() && capture.flushStream) {
        // Потоковый запасной захват: дослать хвост звука в сессию, потом end (§8.0).
        const flushGen = finishGen;
        flushing = true;
        patch({ notice: "завершаю запись…" });
        void capture
          .flushStream()
          .catch(() => {})
          .finally(() => {
            if (flushGen !== finishGen) return;
            flushing = false;
            flushed = true;
            recorder.stop();
          });
        return;
      }
      if (flushing) return;
      if (!recMode && capture.hasUndecodedTail?.() === true) {
        // Недокодированный хвост или провал финального decode → полный файл (§8.0).
        const a = attempt;
        if (a && !a.dead) {
          if (a.helloSent) sendJson(a, { type: "cancel", reason: "stream tail undecoded → full recorder file" });
          a.dead = true;
          try {
            a.sock?.close();
          } catch {
            // уже закрыт
          }
        }
        recMode = true;
      }
      if (recMode && capture.finishRecording) {
        clearTimers();
        const gen = ++finishGen;
        fileFallbackActiveGen = null;
        // §4.3б п.4.1: в одном синхронном такте takeRecording() → retryPayload, finishing, finishRecording().
        const take = capture.takeRecording?.() ?? null;
        retryPayload =
          take !== null
            ? {
                kind: "file",
                parts: take.parts,
                mimeType: take.mimeType,
                filename: take.filename,
              }
            : null;
        patch({ phase: "finishing", notice: "распознаю запись…", holdArmed: false, canRetry: false });
        const finish = capture.finishRecording;
        const finishStartedAt = Date.now();
        void (async () => {
          try {
            const rec = await finish.call(capture);
            // §4.3б п.4.4: микрофон гасится/паркуется только ПОСЛЕ finishRecording().
            if (gen === finishGen) {
              if (stopWarm) capture.park(warmMs);
              else capture.stop();
            }
            if (gen !== finishGen || view.phase !== "finishing") {
              reportDiag(`recorder file dropped: phase ${view.phase}`);
              return; // отменили, пока собирали файл
            }
            reportDiag(
              `recorder file ${rec === null ? "EMPTY" : `${Math.round(rec.bytes.byteLength / 1024)} KB ${rec.mimeType}`}`,
            );
            if (rec === null) {
              // §4.3б п.4.6: пустой массив — WAV из pcm[], иначе честная ошибка, НЕ «тишина».
              const pcmBytes = concatPcm(pcm);
              if (pcmBytes.byteLength > 0) {
                const wav = pcmToWav(pcmBytes);
                retryPayload = { kind: "pcm", wav };
                const res = (await callRpc("liveFallback", {
                  audioBase64: u8ToBase64(wav),
                  filename: "live-dictation.wav",
                })) as LiveFallbackResult;
                if (gen !== finishGen || view.phase !== "finishing") return;
                if (res.ok) deliver(res.text, res.engine, true);
                else {
                  reportDiag(`recorder pcm fallback failed: ${res.message}`);
                  failOnFinishing(`распознавание не удалось: ${res.message}`);
                }
                return;
              }
              const stopReason =
                Date.now() - finishStartedAt >= RECORDER_STOP_TIMEOUT_MS ? "stop timeout" : "onstop";
              reportDiag(`recorder produced no data: ${stopReason}`);
              retryPayload = null;
              teardown({ stopMic: true });
              patch({
                phase: "error",
                error: "браузер не отдал запись — повторите диктовку",
                notice: null,
                holdArmed: false,
                canRetry: false,
              });
              return;
            }
            if (retryPayload === null) {
              retryPayload = {
                kind: "file",
                parts: [new Blob([new Uint8Array(rec.bytes)], { type: rec.mimeType })],
                mimeType: rec.mimeType,
                filename: rec.filename,
              };
            }
            const res = (await callRpc("liveFallback", {
              audioBase64: u8ToBase64(rec.bytes),
              filename: rec.filename,
              mimeType: rec.mimeType,
            })) as LiveFallbackResult;
            if (gen !== finishGen || view.phase !== "finishing") return;
            if (res.ok) deliver(res.text, res.engine, true);
            else {
              reportDiag(`recorder file failed: ${res.message}`);
              failOnFinishing(`распознавание не удалось: ${res.message}`);
            }
          } catch (e) {
            if (gen !== finishGen || view.phase !== "finishing") return;
            const m = e instanceof Error ? e.message : String(e);
            if (hasRetryAudio(retryPayload)) {
              reportDiag(`recorder file failed after non-empty chunks: ${m}`);
            } else {
              reportDiag(`recorder file request failed: ${m}`);
            }
            failOnFinishing(`распознавание не удалось: ${m}`);
          }
        })();
        return;
      }
      const pcmBytes = concatPcm(pcm);
      retryPayload = pcmBytes.byteLength > 0 ? { kind: "pcm", wav: pcmToWav(pcmBytes) } : null;
      patch({ phase: "finishing", notice: "обработка…", holdArmed: false, canRetry: false });
      if (stopWarm) capture.park(warmMs); // отпустили — в запись больше не пишем, микрофон тёплый
      else capture.stop();
      const a = attempt;
      if (a && !a.dead && a.helloSent && a.sock?.readyState === SOCK_OPEN) {
        sendJson(a, { type: "end" });
        // Вачдог финала: тишина от сервера сверх бюджета → WAV-фоллбэк.
        armFinishWatchdog();
      } else if (canReplay && pcmBytes.byteLength <= GEMINI_BURST_BYTES) {
        // Сокет оборвался после hello (и буфер ≤ 30 с) — реплей всей записи в новую сессию (§4.3а).
        void replayAndFinish();
      } else {
        // hello не уходил, таймаут ready, сбой liveToken или буфер > 30 с — сразу WAV-фоллбэк (§4.3а).
        if (a && !a.dead) {
          a.dead = true;
          try {
            a.sock?.close();
          } catch {
            // уже закрыт
          }
        }
        void fileFallback();
      }
    },

    /** Повторная отправка сохранённой записи после ошибки (одиночный, §4.3б п.6). */
    retry(): void {
      if (view.phase !== "error" || !hasRetryAudio(retryPayload)) return;
      const payload = retryPayload!;
      const gen = ++finishGen;
      fileFallbackActiveGen = null;
      clearTimers();
      clearDismiss();
      stopWarm = false;
      patch({
        phase: "finishing",
        error: null,
        notice: "повторяю отправку…",
        holdArmed: false,
        canRetry: false,
      });
      acquireWakeLock();
      attachWindowHooks();
      void (async () => {
        try {
          let audioBase64: string;
          let filename: string;
          let mimeType: string | undefined;
          if (payload.kind === "pcm") {
            audioBase64 = u8ToBase64(payload.wav);
            filename = "live-dictation.wav";
          } else {
            const blob = new Blob(payload.parts, { type: payload.mimeType });
            const bytes = new Uint8Array(await blob.arrayBuffer());
            if (gen !== finishGen || view.phase !== "finishing") return;
            if (bytes.byteLength === 0) {
              retryPayload = null;
              teardown({ stopMic: true });
              patch({
                phase: "error",
                error: "браузер не отдал запись — повторите диктовку",
                notice: null,
                holdArmed: false,
                canRetry: false,
              });
              return;
            }
            audioBase64 = u8ToBase64(bytes);
            filename = payload.filename;
            mimeType = payload.mimeType;
          }
          const input: Record<string, unknown> = { audioBase64, filename };
          if (mimeType !== undefined) input.mimeType = mimeType;
          const res = (await callRpc("liveFallback", input)) as LiveFallbackResult;
          if (gen !== finishGen || view.phase !== "finishing") return;
          if (res.ok) {
            deliver(res.text, res.engine, true);
          } else {
            failOnFinishing(`фоллбэк не сработал: ${res.message}`);
          }
        } catch (e) {
          if (gen !== finishGen || view.phase !== "finishing") return;
          failOnFinishing(`фоллбэк не сработал: ${e instanceof Error ? e.message : String(e)}`);
        }
      })();
    },

    /** Esc/явная отмена: без вставки и без отправки на движки (§3.3). */
    cancel(reason = "user"): void {
      releaseWakeLock();
      finishGen += 1;
      fileFallbackActiveGen = null;
      const a = attempt;
      if (a && !a.dead && a.helloSent) sendJson(a, { type: "cancel", reason });
      retryPayload = null;
      teardown();
      patch({ ...IDLE_VIEW, ignorePulse: view.ignorePulse });
    },

    /** Закрыть оверлей результата/ошибки (в error+canRetry — явный отказ, §4.3а). */
    dismiss(): void {
      if (view.phase === "recording" || view.phase === "reconnecting" || view.phase === "finishing") {
        recorder.cancel("dismiss");
        return;
      }
      releaseWakeLock();
      finishGen += 1;
      fileFallbackActiveGen = null;
      if (standby !== null || standbyOn) {
        capture.park(warmMs);
        standby = null;
        standbyOn = false;
        preroll = [];
        prerollBytes = 0;
      }
      retryPayload = null;
      clearDismiss();
      detachWindowHooks();
      patch({ ...IDLE_VIEW, ignorePulse: view.ignorePulse });
    },
  };

  return recorder;
}

export type VoiceRecorder = ReturnType<typeof createVoiceRecorder>;

/** Синглтон приложения (§3.3). */
export const voiceRecorder = createVoiceRecorder();

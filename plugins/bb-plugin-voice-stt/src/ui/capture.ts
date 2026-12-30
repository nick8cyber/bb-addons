/**
 * Захват микрофона для живого ввода — адаптация проверенного живыми звонками
 * движка live-call (src/ui/engine.ts): AudioWorklet с прореживанием до
 * 16 кГц, запасной ScriptProcessor на старых WebKit, синхронная разблокировка
 * AudioContext в обработчике указателя (требование iOS).
 *
 * Только захват: плеера нет (диктовка, не звонок). Чанки отдаются как
 * PCM16 s16le mono 16 кГц — ровно то, что ждёт сервер (§4.2).
 */

const WORKLET_SOURCE = `
class VoiceSttCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / 16000;
    this.buffer = new Float32Array(800); // 50 мс при 16 кГц — первый звук раньше
    this.filled = 0;
    this.pos = 0;
  }
  process(inputs) {
    const input = inputs[0];
    if (!input || input.length === 0) return true;
    const ch = input[0];
    for (let i = 0; i < ch.length; i++) {
      this.pos += 1;
      if (this.pos >= this.ratio) {
        this.pos -= this.ratio;
        if (this.filled < this.buffer.length) this.buffer[this.filled++] = ch[i];
      }
      if (this.filled === this.buffer.length) {
        this.port.postMessage(this.buffer.slice(0, this.filled));
        this.filled = 0;
      }
    }
    return true;
  }
}
registerProcessor("voice-stt-capture", VoiceSttCapture);
`;

/** События захвата — для плашки и диагностики в логе сервера. */
export type CaptureEvent =
  | { kind: "started"; info: string }
  | { kind: "state"; info: string }
  | { kind: "stall"; reason: string }
  | { kind: "restarted"; info: string }
  | { kind: "failed"; reason: string }
  /** Web Audio молчит — запись идёт через MediaRecorder, текст после конца записи. */
  | { kind: "fallback"; info: string }
  /** Web Audio молчит — MediaRecorder + раскодирование на лету: живой поток сохраняется. */
  | { kind: "stream"; info: string };

/**
 * Web Audio на этой странице признан мёртвым (до перезагрузки страницы).
 * iOS WebKit после прерывания аудиосессии (звонок, Siri, чужой звук,
 * блокировка) оставляет AudioContext «running», но граф не рендерит ни
 * кадра — лечится только перезапуском приложения (лог 07.11: mic stall
 * ×3 → 0 КБ). Нативный микрофон bb при этом живёт (предположительно
 * MediaRecorder; не проверено) —
 * следующие записи сразу идут так же, без 3–4 с попыток.
 */
let webAudioBroken = false;

/** Сброс признака «Web Audio мёртв» (вызывается на visibilitychange → visible в idle, §8.0). */
export function resetWebAudioBroken(): void {
  webAudioBroken = false;
}

/** Потоковый запасной режим: кусок MediaRecorder, хвост и размер отдачи (16 кГц). */
const STREAM_SLICE_MS = 400;
/** Мобильный таймаут ожидания первого кадра Web Audio до промоута теневого MediaRecorder (§8.0). */
export const MOBILE_WORKLET_STALL_MS = 600;
const STREAM_HOLDBACK_SAMPLES = 1024; // ~64 мс
const STREAM_EMIT_SAMPLES = 800; // 50 мс, как кадр worklet
const STREAM_MAX_DECODE_FAILS = 3;
/** Сколько ждать хвост записи после requestData() при остановке. */
const FLUSH_WAIT_MS = 700;
/** Таймаут одного вызова OfflineAudioContext.decodeAudioData (§8.0). */
export const DECODE_TIMEOUT_MS = 1_500;
/** Верхняя граница ожидания декода в flushStream() (§8.0). */
export const FLUSH_TOTAL_TIMEOUT_MS = 1_500;
/** Порог суммарного размера кусков MediaRecorder для переключения в файловый fallback (§8.0). */
export const STREAM_MAX_BLOB_BYTES = 4 * 1024 * 1024;
/** Пороги адаптивного троттлинга нефинального decodeOnce(false) по размеру owned (§8.0). */
export const STREAM_DECODE_THROTTLE_MID_BYTES = 512 * 1024;
export const STREAM_DECODE_THROTTLE_HIGH_BYTES = 1536 * 1024;
export const STREAM_DECODE_MID_INTERVAL_MS = 1_000;
export const STREAM_DECODE_HIGH_INTERVAL_MS = 2_000;

/** Минимальный интервал между стартами нефинальных декодов по текущему размеру `owned` (§8.0). */
export function streamDecodeMinIntervalMs(totalBytes: number): number {
  if (totalBytes < STREAM_DECODE_THROTTLE_MID_BYTES) return 0;
  if (totalBytes <= STREAM_DECODE_THROTTLE_HIGH_BYTES) return STREAM_DECODE_MID_INTERVAL_MS;
  return STREAM_DECODE_HIGH_INTERVAL_MS;
}
/** Порог молчания ondataavailable в режиме MediaRecorder до requestData() (§8.0). */
export const RECORDER_STALL_MS = 3_000;
/** Верхняя граница ожидания mr.onstop в finishRecording() (§4.3б). */
export const RECORDER_STOP_TIMEOUT_MS = 1_500;

/** Готовая запись запасного режима. */
export interface RecordedAudio {
  bytes: Uint8Array;
  mimeType: string;
  filename: string;
}

/** Ссылка на owned-массив кусков текущей сессии MediaRecorder (§4.3б). */
export interface RecorderTake {
  parts: Blob[];
  mimeType: string;
  filename: string;
}

function pickRecorderMime(): string {
  const MR = (window as unknown as { MediaRecorder?: typeof MediaRecorder }).MediaRecorder;
  if (!MR) return "";
  for (const m of ["audio/mp4", "audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus"]) {
    try {
      if (MR.isTypeSupported(m)) return m;
    } catch {
      // старый WebKit без isTypeSupported
    }
  }
  return "";
}

function recorderSupported(): boolean {
  return typeof (window as unknown as { MediaRecorder?: unknown }).MediaRecorder === "function";
}

/** Один blob-URL модуля на страницу — не пересоздаём на каждую запись. */
let workletUrl: string | null = null;
function getWorkletUrl(): string {
  if (workletUrl === null) {
    workletUrl = URL.createObjectURL(new Blob([WORKLET_SOURCE], { type: "application/javascript" }));
  }
  return workletUrl;
}

/** Сколько звука до нажатия держит тёплый микрофон (≈0.5 с PCM16 16 кГц). */
const RING_MAX_BYTES = 16_000;

export interface MicCaptureLike {
  /** Синхронно создать и разбудить AudioContext — вызывать из pointer-обработчика. */
  unlock(): void;
  /**
   * Конец записи без выключения микрофона: цепочка живёт ms миллисекунд
   * («тёплый» микрофон), звук идёт только в кольцевой буфер ~0.5 с в
   * памяти и никуда не отправляется. Следующий start подхватывает
   * работающий микрофон мгновенно. ms ≤ 0 — то же, что stop().
   */
  park(ms: number): void;
  /** Запись идёт запасным режимом (MediaRecorder) — живого PCM нет. */
  isRecorderMode?(): boolean;
  /** Синхронно передать рекордеру ссылку на owned-массив кусков текущей записи (§4.3б). */
  takeRecording?(): RecorderTake | null;
  /** Остановить запасную запись и отдать файл (null — пусто/нет режима). */
  finishRecording?(): Promise<RecordedAudio | null>;
  /** Запасной захват отдаёт PCM потоком (раскодирование на лету). */
  isStreaming?(): boolean;
  /** Остался недокодированный хвост или финальный decode не удался (§8.0). */
  hasUndecodedTail?(): boolean;
  /** Дослать хвост потокового запасного захвата перед end. */
  flushStream?(): Promise<void>;
  /** Поднять getUserMedia + цепочку захвата; чанки идут в onChunk. */
  start(
    onChunk: (pcm: Uint8Array, level: number) => void,
    onEvent?: (ev: CaptureEvent) => void,
  ): Promise<void>;
  stop(): void;
}

/** Нет ни одного кадра дольше — захват встал (контекст/устройство). */
const STALL_NO_FRAMES_MS = 1500;
/** Touch: повторная проверка после перезапуска со свежим контекстом. */
const STALL_NO_FRAMES_AFTER_RESTART_MS = 1000;
/** Только абсолютные нули дольше — микрофон «подключён», но звука нет. */
const STALL_ZEROS_MS = 2500;
const MAX_RESTARTS = 3;
const WATCH_MS = 500;

/**
 * Выбор микрофона (жалоба владельца 07.11). macOS через Continuity
 * подставляет микрофон соседнего iPhone как вход по умолчанию — браузерный
 * getUserMedia брал его, и на маке «запись идёт, звука нет» (нативные
 * приложения вроде OmniFlow берут встроенный микрофон). На десктопе
 * Apple-устройства-соседи (iPhone/iPad) исключаются, если есть другой
 * вход; предпочтение — устройство, с которого уже шёл звук, затем
 * «default» (если это не iPhone), затем встроенный микрофон.
 */
const CONTINUITY_RE = /iphone|ipad|continuity/i;
const BUILTIN_RE = /built-in|builtin|macbook|встроенн/i;
/** Виртуальные входы (лупбэк, конференц-драйверы) — без живого звука. */
const VIRTUAL_RE = /blackhole|soundflower|loopback|zoomaudio|zoom audio|teams audio|virtual|aggregate|background music|krisp/i;
const LAST_GOOD_KEY = "voice-stt:mic-device";

/** Мак/ПК, а не сам телефон: на iPhone его микрофон — свой, не чужой. Без navigator — true (§8.0). */
export function isDesktop(): boolean {
  if (typeof navigator === "undefined") return true;
  const touch = (navigator.maxTouchPoints ?? 0) > 1;
  return !touch && !/iPhone|iPad|iPod|Android/i.test(navigator.userAgent ?? "");
}

function loadLastGood(): string | null {
  try {
    return localStorage.getItem(LAST_GOOD_KEY);
  } catch {
    return null;
  }
}

function saveLastGood(id: string): void {
  try {
    localStorage.setItem(LAST_GOOD_KEY, id);
  } catch {
    // приватный режим — просто не запомним
  }
}

/** Ручной выбор микрофона в настройках — свой на каждом устройстве. */
export const MIC_CHOICE_KEY = "voice-stt:mic-choice";

export interface MicChoice {
  deviceId: string;
  label: string;
}

export function loadMicChoice(): MicChoice | null {
  try {
    const raw = localStorage.getItem(MIC_CHOICE_KEY);
    if (raw === null) return null;
    const v = JSON.parse(raw) as Partial<MicChoice>;
    return typeof v.deviceId === "string" && typeof v.label === "string" ? { deviceId: v.deviceId, label: v.label } : null;
  } catch {
    return null;
  }
}

/** null — «Авто». */
export function saveMicChoice(choice: MicChoice | null): void {
  try {
    if (choice === null) localStorage.removeItem(MIC_CHOICE_KEY);
    else localStorage.setItem(MIC_CHOICE_KEY, JSON.stringify(choice));
  } catch {
    // нет хранилища — выбор не запомнится
  }
}

/** Входы для списка в настройках (метки есть только после разрешения). */
export async function listInputs(): Promise<MediaDeviceInfo[]> {
  if (!navigator.mediaDevices?.enumerateDevices) return [];
  const all = await navigator.mediaDevices.enumerateDevices();
  return all.filter((d) => d.kind === "audioinput" && d.deviceId !== "" && d.deviceId !== "communications");
}

interface InputChoice {
  deviceId: string | null;
  why: string;
}

export async function pickInput(exclude: ReadonlySet<string>): Promise<InputChoice> {
  // Ручной выбор в настройках — на любом устройстве, пока это устройство есть.
  const manual = loadMicChoice();
  if (manual !== null && !exclude.has(manual.deviceId) && navigator.mediaDevices !== undefined) {
    try {
      const inputs = await listInputs();
      const hit =
        inputs.find((d) => d.deviceId === manual.deviceId) ??
        inputs.find((d) => d.label !== "" && d.label === manual.label);
      if (hit) return { deviceId: hit.deviceId, why: "manual" };
    } catch {
      // перечислить не вышло — авто
    }
  }
  if (!isDesktop() || !navigator.mediaDevices?.enumerateDevices) {
    return { deviceId: null, why: "system default" };
  }
  let inputs: MediaDeviceInfo[];
  try {
    inputs = (await navigator.mediaDevices.enumerateDevices()).filter(
      (d) => d.kind === "audioinput" && d.deviceId !== "communications",
    );
  } catch {
    return { deviceId: null, why: "enumerate failed → default" };
  }
  // Без разрешения меток нет — выбрать нельзя, берём default (разберётся сторож).
  if (inputs.length === 0 || inputs.every((d) => d.label === "")) {
    return { deviceId: null, why: "no labels yet → default" };
  }
  const usable = inputs.filter(
    (d) =>
      d.deviceId !== "" &&
      !CONTINUITY_RE.test(d.label) &&
      !VIRTUAL_RE.test(d.label) &&
      !exclude.has(d.deviceId),
  );
  if (usable.length === 0) return { deviceId: null, why: "only continuity/excluded inputs → default" };
  const last = loadLastGood();
  const byLast = last !== null ? usable.find((d) => d.deviceId === last) : undefined;
  if (byLast) return { deviceId: byLast.deviceId, why: "last good" };
  const def = usable.find((d) => d.deviceId === "default");
  if (def) return { deviceId: def.deviceId, why: "default (not iPhone)" };
  const builtin = usable.find((d) => BUILTIN_RE.test(d.label));
  if (builtin) return { deviceId: builtin.deviceId, why: "built-in" };
  return { deviceId: usable[0].deviceId, why: "first non-iPhone" };
}

type AC = typeof AudioContext;
function audioContextCtor(): AC | undefined {
  return (
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: AC }).webkitAudioContext
  );
}

export class MicCapture implements MicCaptureLike {
  private stream: MediaStream | null = null;
  private ctx: AudioContext | null = null;
  private captureNode: AudioNode | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  /**
   * Поколение захвата (пост-ревью, блокер «сирота-микрофон»): cancel/stop
   * во время pending getUserMedia — окно промпта секунды — не должен
   * дать ожившему await поднять поток без индикатора записи. Каждый
   * await проверяет поколение; устаревшее → треки глушатся сразу.
   */
  private generation = 0;
  private onChunk: ((pcm: Uint8Array, level: number) => void) | null = null;
  private onEvent: (ev: CaptureEvent) => void = () => {};
  private watch: ReturnType<typeof setInterval> | null = null;
  private lastFrameAt = 0;
  private lastSoundAt = 0;
  private restarts = 0;
  private restarting = false;
  /** Устройства, давшие тишину в этой записи — при перезапуске пропускаем. */
  private badDevices = new Set<string>();
  private currentDeviceId: string | null = null;
  private soundSeen = false;
  private parked = false;
  private parkTimer: ReturnType<typeof setTimeout> | null = null;
  private ring: Uint8Array[] = [];
  private ringBytes = 0;
  private info = "";
  private mode: "webaudio" | "recorder" = "webaudio";
  private mr: MediaRecorder | null = null;
  private mrChunks: Blob[] = [];
  private mrMime = "";
  private shadowMr: MediaRecorder | null = null;
  private shadowChunks: Blob[] = [];
  private shadowMime = "";
  private mobileStallTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * Потоковый запасной режим: MediaRecorder режет запись кусками, весь
   * накопленный файл раскодируется decodeAudioData (OfflineAudioContext
   * 16 кГц — без звукового вывода, которого и нет у «мёртвого» Web Audio)
   * и новые сэмплы уходят тем же onChunk, что у worklet.
   */
  private streaming = false;
  private decodeCtx: OfflineAudioContext | null = null;
  private decodeBusy: Promise<void> | null = null;
  private decodeDirty = false;
  private sentSamples = 0;
  private decodeFails = 0;
  private decodedChunkCount = 0;
  private lastDecodedSamples = 0;
  private finalDecodeFailed = false;
  private lastDataAt = 0;
  private lastDecodeStartedAt: number | null = null;
  private decodeThrottleTimer: ReturnType<typeof setTimeout> | null = null;
  private streamFlushing = false;

  /** iOS: AudioContext живёт, только если создан и запущен прямо в нажатии. */
  unlock(): void {
    // Идемпотентно: FAB будит контекст на касании, pressStart — повторно.
    if (this.ctx !== null && this.ctx.state !== "closed") {
      void this.ctx.resume().catch(() => {});
      return;
    }
    try {
      const Ctor = audioContextCtor();
      if (!Ctor) return;
      const ctx = new Ctor();
      this.ctx = ctx;
      void ctx.resume().catch(() => {});
      // Тихий сэмпл в том же нажатии — iOS после этого считает звук разрешённым.
      const buf = ctx.createBuffer(1, 1, 22050);
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(ctx.destination);
      src.start(0);
    } catch {
      this.ctx = null;
    }
  }

  async start(
    onChunk: (pcm: Uint8Array, level: number) => void,
    onEvent?: (ev: CaptureEvent) => void,
  ): Promise<void> {
    this.clearParkTimer();
    if (this.parked) {
      this.parked = false;
      if (this.mode === "recorder" && this.streamAlive()) {
        // Тёплый поток в запасном режиме: новый MediaRecorder без getUserMedia.
        this.onChunk = onChunk;
        this.onEvent = onEvent ?? (() => {});
        this.startRecorder("warm stream");
        return;
      }
      if (this.alive()) {
        // Тёплый микрофон: подхватываем без getUserMedia, плюс ~0.5 с звука до нажатия.
        this.onChunk = onChunk;
        this.onEvent = onEvent ?? (() => {});
        this.restarts = 0;
        this.badDevices = new Set();
        const pre = this.ring;
        this.ring = [];
        this.ringBytes = 0;
        void this.ctx?.resume().catch(() => {});
        const t = performance.now();
        this.lastFrameAt = t;
        this.lastSoundAt = t;
        for (const chunk of pre) onChunk(chunk, 0);
        this.onEvent({ kind: "started", info: `warm, ${pre.length} chunks before press; ${this.info}` });
        this.armWatch(this.generation);
        return;
      }
      this.stop(); // остыл/умер (фон, чужой захват) — холодный старт
    }
    this.onChunk = onChunk;
    this.onEvent = onEvent ?? (() => {});
    this.restarts = 0;
    this.badDevices = new Set();
    const gen = this.generation;
    const info = await this.open(gen);
    if (info === null) return;
    this.info = info;
    this.onEvent({ kind: "started", info });
    this.armWatch(gen);
  }

  /**
   * Поднять поток и цепочку. null — поколение устарело (stop во время await).
   * Контекст пересоздаётся ПОСЛЕ getUserMedia, если прежний не бежит или
   * его частота не совпадает с микрофоном: на macOS включение микрофона
   * (AirPods, смена устройства) перестраивает аудиоустройство, и контекст,
   * созданный до этого, встаёт или отдаёт тишину.
   */
  private async open(gen: number): Promise<string | null> {
    const stale = (): boolean => gen !== this.generation;
    const base = { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 };
    // Модуль обработки грузим параллельно с включением микрофона (контекст из жеста уже есть).
    const preCtx = this.ctx !== null && this.ctx.state !== "closed" ? this.ctx : null;
    const preModule =
      preCtx?.audioWorklet !== undefined
        ? preCtx.audioWorklet.addModule(getWorkletUrl()).then(
            () => true,
            () => false,
          )
        : null;
    let choice = await pickInput(this.badDevices);
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: choice.deviceId !== null ? { ...base, deviceId: { exact: choice.deviceId } } : base,
      });
    } catch (e) {
      if (choice.deviceId === null) throw e;
      // Устройство пропало между выбором и открытием — системный default.
      choice = { deviceId: null, why: `exact failed (${e instanceof Error ? e.name : "error"}) → default` };
      stream = await navigator.mediaDevices.getUserMedia({ audio: base });
    }
    if (stale()) {
      stream.getTracks().forEach((t) => t.stop());
      return null;
    }
    // Первый запуск без разрешения: меток не было, открылся default. Если это
    // iPhone (Continuity), а есть другой вход — переоткрываем на нём.
    const first = stream.getAudioTracks()[0];
    if (choice.deviceId === null && first && CONTINUITY_RE.test(first.label) && isDesktop()) {
      const better = await pickInput(this.badDevices);
      if (better.deviceId !== null) {
        stream.getTracks().forEach((t) => t.stop());
        stream = await navigator.mediaDevices.getUserMedia({
          audio: { ...base, deviceId: { exact: better.deviceId } },
        });
        choice = { deviceId: better.deviceId, why: `default was "${first.label.slice(0, 40)}" → ${better.why}` };
        if (stale()) {
          stream.getTracks().forEach((t) => t.stop());
          return null;
        }
      }
    }
    this.stream = stream;
    const track = stream.getAudioTracks()[0];
    this.currentDeviceId = track?.getSettings().deviceId ?? choice.deviceId;
    this.soundSeen = false;
    const label = track?.label ? track.label.slice(0, 60) : "?";
    if (webAudioBroken && recorderSupported()) {
      // Web Audio уже признан мёртвым на этой странице — сразу запасной режим.
      this.startRecorder(`web audio broken earlier; device="${label}" (${choice.why})`);
      return `recorder mode; device="${label}" (${choice.why})`;
    }
    this.mode = "webaudio";
    const trackRate = track?.getSettings().sampleRate;
    const deviceInfo = `device="${label}" (${choice.why})`;

    // На телефоне с 0 мс поднимаем теневой MediaRecorder на том же потоке (§8.0),
    // чтобы не потерять начало речи, если Web Audio молчит 600 мс.
    if (!isDesktop() && recorderSupported()) {
      this.stopShadowRecorder();
      const shadowOwned: Blob[] = [];
      const pickedMime = pickRecorderMime();
      let smr: MediaRecorder | null = null;
      try {
        smr =
          pickedMime !== ""
            ? new MediaRecorder(stream, { mimeType: pickedMime })
            : new MediaRecorder(stream);
        smr.ondataavailable = (e: BlobEvent) => {
          if (e.data && e.data.size > 0) shadowOwned.push(e.data);
        };
        smr.start(STREAM_SLICE_MS);
        this.shadowMr = smr;
        this.shadowChunks = shadowOwned;
        this.shadowMime = smr.mimeType || pickedMime || "audio/mp4";
      } catch {
        this.shadowMr = null;
        this.shadowChunks = [];
        this.shadowMime = "";
        smr = null;
      }
      const expectedShadow = smr;
      this.mobileStallTimer = setTimeout(() => {
        this.mobileStallTimer = null;
        if (gen !== this.generation || this.mode === "recorder" || this.stream !== stream) return;
        const reason = `no audio frames ${MOBILE_WORKLET_STALL_MS}ms (ctx ${this.ctx?.state ?? "none"})`;
        if (
          expectedShadow !== null &&
          this.shadowMr === expectedShadow &&
          this.streamAlive() &&
          expectedShadow.state !== "inactive"
        ) {
          this.promoteShadowRecorder(gen, reason, `shadow; ${deviceInfo}`);
          return;
        }
        void this.fallbackToRecorderOnly(gen, reason);
      }, MOBILE_WORKLET_STALL_MS);
    }

    const takenOver = (): boolean => this.stream !== stream || this.mode === "recorder";
    const abandonOpen = (localCtx: AudioContext | null): null => {
      if (localCtx !== null) {
        try {
          localCtx.onstatechange = null;
          void localCtx.close();
        } catch {
          // контекст уже закрыт
        }
        if (this.ctx === localCtx) this.ctx = null;
      }
      if (!takenOver() && stale()) {
        this.stopShadowRecorder();
        stream.getTracks().forEach((t) => t.stop());
      }
      return null;
    };

    let ctx = this.ctx;
    const Ctor = audioContextCtor();
    if (!Ctor) {
      this.stopShadowRecorder();
      stream.getTracks().forEach((t) => t.stop());
      throw new Error("AudioContext недоступен");
    }
    if (ctx !== null && ctx.state !== "closed") {
      await ctx.resume().catch(() => {});
      if (stale() || takenOver()) return abandonOpen(ctx);
      // Пересоздаём только не запустившийся контекст. Разница частот дорожки
      // и контекста — не повод: MediaStreamSource ресемплит сам, а новый
      // контекст вне жеста на iOS может остаться suspended (ревью 0.1.14).
      if (ctx.state !== "running" && isDesktop()) {
        void ctx.close().catch(() => {});
        ctx = null;
      }
    } else {
      ctx = null;
    }
    if (ctx === null) {
      ctx = new Ctor();
      await ctx.resume().catch(() => {});
      if (stale() || takenOver()) return abandonOpen(ctx);
    }
    this.ctx = ctx;
    const capCtx = ctx;
    capCtx.onstatechange = () => {
      if (capCtx !== this.ctx) return;
      const st = capCtx.state as string;
      this.onEvent({ kind: "state", info: `audio context ${st}` });
      if (st === "suspended" || st === "interrupted") void capCtx.resume().catch(() => {});
    };
    if (track) {
      track.onended = () => {
        if (this.stream === stream) void this.stall(gen, "mic track ended");
      };
      track.onmute = () => {
        if (this.stream === stream) this.onEvent({ kind: "state", info: "mic track muted by system" });
      };
      track.onunmute = () => {
        if (this.stream === stream) this.onEvent({ kind: "state", info: "mic track unmuted" });
      };
    }

    const emit = (f32: Float32Array): void => {
      // Поздний кадр уже отключённого узла после переключения на MediaRecorder (§8.0 п. 7).
      if (this.mode === "recorder" || this.stream !== stream) return;
      // Первый кадр Web Audio немедленно останавливает и отбрасывает теневой MediaRecorder (§8.0 п. 3).
      if (this.shadowMr !== null || this.mobileStallTimer !== null) {
        this.stopShadowRecorder();
      }
      const i16 = new Int16Array(f32.length);
      let peak = 0;
      for (let i = 0; i < f32.length; i++) {
        const x = Math.max(-1, Math.min(1, f32[i]));
        const v = Math.abs(x);
        if (v > peak) peak = v;
        i16[i] = x < 0 ? x * 0x8000 : x * 0x7fff;
      }
      const t = performance.now();
      this.lastFrameAt = t;
      if (this.parked) {
        // Тёплый микрофон между записями: только кольцо в памяти, никуда не уходит.
        const chunk = new Uint8Array(i16.buffer);
        this.ring.push(chunk);
        this.ringBytes += chunk.byteLength;
        while (this.ringBytes > RING_MAX_BYTES && this.ring.length > 1) {
          this.ringBytes -= this.ring[0].byteLength;
          this.ring.shift();
        }
        return;
      }
      if (peak > 0) {
        this.lastSoundAt = t;
        // Звук пошёл — запоминаем устройство как рабочее (на десктопе).
        if (!this.soundSeen && peak > 0.01) {
          this.soundSeen = true;
          if (this.currentDeviceId && isDesktop()) saveLastGood(this.currentDeviceId);
        }
      }
      this.onChunk?.(new Uint8Array(i16.buffer), Math.min(1, peak * 2.2));
    };

    let node: AudioNode;
    let path = "worklet";
    try {
      if (!ctx.audioWorklet) throw new Error("AudioWorklet недоступен");
      if (preModule !== null && preCtx === ctx) {
        if (!(await preModule)) throw new Error("worklet load failed");
      } else {
        await ctx.audioWorklet.addModule(getWorkletUrl());
      }
      if (stale() || takenOver()) return abandonOpen(ctx);
      const worklet = new AudioWorkletNode(ctx, "voice-stt-capture");
      worklet.port.onmessage = (e: MessageEvent<Float32Array>) => emit(e.data);
      node = worklet;
    } catch {
      if (stale() || takenOver()) return abandonOpen(ctx);
      // Запасной путь (старый WebKit): ScriptProcessor + то же прореживание.
      path = "script-processor";
      const proc = ctx.createScriptProcessor(4096, 1, 1);
      const ratio = ctx.sampleRate / 16000;
      let pos = 0;
      proc.onaudioprocess = (ev: AudioProcessingEvent) => {
        const ch = ev.inputBuffer.getChannelData(0);
        const out = new Float32Array(ch.length);
        let n = 0;
        for (let i = 0; i < ch.length; i++) {
          pos += 1;
          if (pos >= ratio) {
            pos -= ratio;
            out[n++] = ch[i];
          }
        }
        if (n > 0) emit(out.subarray(0, n));
      };
      node = proc;
    }
    this.captureNode = node;
    this.source = ctx.createMediaStreamSource(stream);
    this.source.connect(node);
    node.connect(ctx.destination); // узлу захвата нужен выход, но он молчит
    const t = performance.now();
    this.lastFrameAt = t;
    this.lastSoundAt = t;
    return `${deviceInfo} track=${trackRate ?? "?"}Hz ctx=${ctx.sampleRate}Hz state=${ctx.state} path=${path}`;
  }

  /** Новый поток + MediaRecorder без Web Audio (запасной режим). */
  private async openRecorderOnly(gen: number): Promise<string | null> {
    const choice = await pickInput(this.badDevices);
    const base = { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 };
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: choice.deviceId !== null ? { ...base, deviceId: { exact: choice.deviceId } } : base,
    });
    if (gen !== this.generation) {
      stream.getTracks().forEach((t) => t.stop());
      return null;
    }
    this.stream = stream;
    const track = stream.getAudioTracks()[0];
    this.currentDeviceId = track?.getSettings().deviceId ?? choice.deviceId;
    const label = track?.label ? track.label.slice(0, 60) : "?";
    this.startRecorder(`web audio silent; device="${label}" (${choice.why})`);
    return "recorder";
  }

  private recorderMeta(): { mimeType: string; filename: string } {
    const raw = this.mrMime || "audio/mp4";
    const ext = raw.includes("webm") ? "webm" : raw.includes("ogg") ? "ogg" : "m4a";
    return { mimeType: raw.split(";")[0], filename: `live-dictation.${ext}` };
  }

  private clearMobileStallTimer(): void {
    if (this.mobileStallTimer !== null) {
      clearTimeout(this.mobileStallTimer);
      this.mobileStallTimer = null;
    }
  }

  /** Остановить и отбросить теневой MediaRecorder, не трогая this.stream (§8.0 п. 3). */
  private stopShadowRecorder(): void {
    this.clearMobileStallTimer();
    const mr = this.shadowMr;
    this.shadowMr = null;
    this.shadowChunks = [];
    this.shadowMime = "";
    if (mr !== null) {
      try {
        mr.ondataavailable = null;
      } catch {
        // ignore
      }
      if (mr.state !== "inactive") {
        try {
          mr.stop();
        } catch {
          // уже остановлен
        }
      }
    }
  }

  /** Общая привязка потокового/файлового конвейера MediaRecorder к `mr` и `owned` (§8.0 п. 4). */
  private attachRecorderPipeline(mr: MediaRecorder, owned: Blob[], rawMime: string): void {
    this.mode = "recorder";
    this.mr = mr;
    this.mrChunks = owned;
    this.mrMime = mr.mimeType || rawMime || "audio/mp4";
    this.sentSamples = 0;
    this.decodeFails = 0;
    this.decodedChunkCount = 0;
    this.lastDecodedSamples = 0;
    this.finalDecodeFailed = false;
    this.decodeDirty = false;
    this.decodeBusy = null;
    this.clearDecodeThrottle();
    this.lastDecodeStartedAt = null;
    this.streamFlushing = false;
    this.streaming = typeof OfflineAudioContext === "function";
    if (this.streaming) {
      try {
        this.decodeCtx = new OfflineAudioContext(1, 1, 16000);
      } catch {
        this.streaming = false;
        this.decodeCtx = null;
      }
    } else {
      this.decodeCtx = null;
    }
    mr.ondataavailable = (e: BlobEvent) => {
      if (e.data && e.data.size > 0) {
        owned.push(e.data);
        if (this.mr !== mr) return;
        this.lastDataAt = performance.now();
        if (this.streaming) {
          const totalBytes = owned.reduce((sum, b) => sum + b.size, 0);
          if (totalBytes > STREAM_MAX_BLOB_BYTES) {
            this.streaming = false;
            this.clearDecodeThrottle();
            this.onEvent({
              kind: "fallback",
              info: `${this.info}; stream size ${Math.round(totalBytes / 1024)} KB > ${Math.round(STREAM_MAX_BLOB_BYTES / 1024)} KB`,
            });
            return;
          }
          this.scheduleDecode(false);
        }
      }
    };
  }

  /**
   * Промоут теневого MediaRecorder на месте (§8.0 п. 4): без track.stop(),
   * без повторного getUserMedia и без перезапуска Web Audio; куски с 0 мс сохраняются.
   */
  private promoteShadowRecorder(gen: number, reason: string, info: string): void {
    const mr = this.shadowMr;
    if (mr === null) return;
    const owned = this.shadowChunks;
    const rawMime = this.shadowMime;
    this.clearMobileStallTimer();
    this.shadowMr = null;
    this.shadowChunks = [];
    this.shadowMime = "";
    // Закрываем только узлы Web Audio, поток оставляем живым.
    try {
      this.captureNode?.disconnect();
      this.source?.disconnect();
    } catch {
      // уже отсоединены
    }
    try {
      if (this.ctx) this.ctx.onstatechange = null;
      void this.ctx?.close();
    } catch {
      // контекст уже закрыт
    }
    this.captureNode = null;
    this.source = null;
    this.ctx = null;

    webAudioBroken = true;
    this.attachRecorderPipeline(mr, owned, rawMime);
    this.info = `recorder ${this.mrMime}; ${info}`;
    const t = performance.now();
    this.lastFrameAt = t;
    this.lastDataAt = t;
    this.armWatch(gen);
    this.onEvent({ kind: "stall", reason: `${reason} → shadow MediaRecorder` });
    if (this.streaming) this.onEvent({ kind: "stream", info: this.info });
    else this.onEvent({ kind: "fallback", info: this.info });
    if (this.streaming && owned.length > 0) {
      void this.scheduleDecode(false);
    }
  }

  private async fallbackToRecorderOnly(gen: number, reason: string): Promise<void> {
    if (gen !== this.generation || this.restarting || this.mode === "recorder") return;
    this.clearWatch();
    this.stopShadowRecorder();
    this.restarting = true;
    try {
      if (!isDesktop()) webAudioBroken = true;
      this.closePipeline(true);
      this.onEvent({ kind: "stall", reason: `${reason} → MediaRecorder` });
      const info = await this.openRecorderOnly(gen);
      if (info === null) return;
    } catch (e) {
      this.onEvent({
        kind: "failed",
        reason: `recorder fallback failed: ${e instanceof Error ? e.message : String(e)}`,
      });
    } finally {
      this.restarting = false;
    }
  }

  private startRecorder(info: string): void {
    this.stopShadowRecorder();
    const stream = this.stream;
    if (stream === null) throw new Error("нет потока для MediaRecorder");
    const pickedMime = pickRecorderMime();
    const owned: Blob[] = [];
    const mr = pickedMime !== "" ? new MediaRecorder(stream, { mimeType: pickedMime }) : new MediaRecorder(stream);
    this.attachRecorderPipeline(mr, owned, pickedMime);
    mr.start(this.streaming ? STREAM_SLICE_MS : 1000);
    this.info = `recorder ${this.mrMime}; ${info}`;
    const t = performance.now();
    this.lastFrameAt = t;
    this.lastDataAt = t;
    this.armWatch(this.generation);
    if (this.streaming) this.onEvent({ kind: "stream", info: this.info });
    else this.onEvent({ kind: "fallback", info: this.info });
  }

  isStreaming(): boolean {
    return this.mode === "recorder" && this.streaming && this.mr !== null;
  }

  hasUndecodedTail(): boolean {
    return this.mode === "recorder" && (this.mrChunks.length > this.decodedChunkCount || this.finalDecodeFailed);
  }

  takeRecording(): RecorderTake | null {
    if (this.mode !== "recorder" || this.mr === null) return null;
    const { mimeType, filename } = this.recorderMeta();
    return { parts: this.mrChunks, mimeType, filename };
  }

  private clearDecodeThrottle(): void {
    if (this.decodeThrottleTimer !== null) {
      clearTimeout(this.decodeThrottleTimer);
      this.decodeThrottleTimer = null;
    }
  }

  private scheduleDecode(final: boolean): Promise<void> {
    if (!final && this.streamFlushing) {
      return this.decodeBusy ?? Promise.resolve();
    }
    if (this.decodeBusy !== null) {
      this.decodeDirty = true;
      return this.decodeBusy;
    }
    if (!final) {
      const totalBytes = this.mrChunks.reduce((sum, b) => sum + b.size, 0);
      const minInterval = streamDecodeMinIntervalMs(totalBytes);
      if (minInterval > 0 && this.lastDecodeStartedAt !== null) {
        const wait = this.lastDecodeStartedAt + minInterval - performance.now();
        if (wait > 0) {
          if (this.decodeThrottleTimer === null && !this.streamFlushing) {
            const mr = this.mr;
            const gen = this.generation;
            this.decodeThrottleTimer = setTimeout(() => {
              this.decodeThrottleTimer = null;
              if (
                this.mr !== mr ||
                gen !== this.generation ||
                !this.streaming ||
                this.streamFlushing
              ) {
                return;
              }
              void this.scheduleDecode(false);
            }, wait);
          }
          return Promise.resolve();
        }
      }
      this.clearDecodeThrottle();
      this.lastDecodeStartedAt = performance.now();
    }
    const run = this.decodeOnce(final).finally(() => {
      this.decodeBusy = null;
      if (this.decodeDirty && this.streaming && !this.streamFlushing) {
        this.decodeDirty = false;
        void this.scheduleDecode(false);
      }
    });
    this.decodeBusy = run;
    return run;
  }

  private decodeWithTimeout(ctx: OfflineAudioContext, buf: ArrayBuffer): Promise<AudioBuffer> {
    return new Promise<AudioBuffer>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error(`decodeAudioData timeout (${DECODE_TIMEOUT_MS}ms)`));
      }, DECODE_TIMEOUT_MS);
      Promise.resolve()
        .then(() => ctx.decodeAudioData(buf))
        .then(
          (audio) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(audio);
          },
          (err) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            reject(err);
          },
        );
    });
  }

  private recordDecodeFailure(reason: string): void {
    this.decodeFails += 1;
    if (this.decodeFails >= STREAM_MAX_DECODE_FAILS && this.streaming) {
      // Раскодировать кусками не выходит (в т.ч. после уже отправленных
      // кусков) — файл целиком после записи: в нём вся запись, без потерь.
      this.streaming = false;
      this.clearDecodeThrottle();
      this.onEvent({
        kind: "fallback",
        info: `${this.info}; stream decode failed: ${reason}`,
      });
    }
  }

  /** Раскодировать весь накопленный файл и отдать новые сэмплы (кроме хвоста). */
  private async decodeOnce(final: boolean): Promise<void> {
    const ctx = this.decodeCtx;
    const owned = this.mrChunks;
    if (ctx === null) {
      if (final && this.streaming) this.finalDecodeFailed = true;
      return;
    }
    const n = owned.length;
    if (n === 0) {
      if (final && this.streaming) this.finalDecodeFailed = true;
      return;
    }
    const gen = this.generation;
    if (!final) {
      const totalBytes = owned.reduce((sum, b) => sum + b.size, 0);
      if (totalBytes > STREAM_MAX_BLOB_BYTES) {
        if (gen === this.generation && this.streaming) {
          this.streaming = false;
          this.clearDecodeThrottle();
          this.onEvent({
            kind: "fallback",
            info: `${this.info}; stream size ${Math.round(totalBytes / 1024)} KB > ${Math.round(STREAM_MAX_BLOB_BYTES / 1024)} KB`,
          });
        }
        return;
      }
    }
    try {
      const buf = await new Blob(owned, { type: this.mrMime }).arrayBuffer();
      const audio = await this.decodeWithTimeout(ctx, buf);
      if (gen !== this.generation || !this.streaming) return;
      const ch = audio.getChannelData(0);
      if (ch.length > this.lastDecodedSamples) {
        this.decodedChunkCount = n;
        this.lastDecodedSamples = ch.length;
        this.decodeFails = 0;
        // Хвост держим до следующего куска: последний кадр AAC/Opus меняется,
        // когда приходит следующий (перекрытие MDCT) — иначе щелчки на стыках.
        const upto = final ? ch.length : Math.max(this.sentSamples, ch.length - STREAM_HOLDBACK_SAMPLES);
        if (upto > this.sentSamples) {
          const fresh = ch.subarray(this.sentSamples, upto);
          this.sentSamples = upto;
          for (let i = 0; i < fresh.length; i += STREAM_EMIT_SAMPLES) {
            this.emitPcm(fresh.subarray(i, Math.min(fresh.length, i + STREAM_EMIT_SAMPLES)));
          }
        }
      } else if (final) {
        if (ch.length > this.sentSamples) {
          const fresh = ch.subarray(this.sentSamples, ch.length);
          this.sentSamples = ch.length;
          for (let i = 0; i < fresh.length; i += STREAM_EMIT_SAMPLES) {
            this.emitPcm(fresh.subarray(i, Math.min(fresh.length, i + STREAM_EMIT_SAMPLES)));
          }
        }
        this.finalDecodeFailed = true;
      } else if (n > this.decodedChunkCount) {
        this.recordDecodeFailure("no sample growth");
      }
    } catch (e) {
      if (gen !== this.generation || !this.streaming) return;
      if (final) {
        this.finalDecodeFailed = true;
      } else if (n > this.decodedChunkCount) {
        this.recordDecodeFailure(e instanceof Error ? e.message : String(e));
      }
    }
  }

  /** PCM16 из float, тот же контракт onChunk, что у worklet. */
  private emitPcm(f32: Float32Array): void {
    const i16 = new Int16Array(f32.length);
    let peak = 0;
    for (let i = 0; i < f32.length; i++) {
      const x = Math.max(-1, Math.min(1, f32[i]));
      const v = Math.abs(x);
      if (v > peak) peak = v;
      i16[i] = x < 0 ? x * 0x8000 : x * 0x7fff;
    }
    this.lastFrameAt = performance.now();
    this.onChunk?.(new Uint8Array(i16.buffer), Math.min(1, peak * 2.2));
  }

  async flushStream(): Promise<void> {
    const mr = this.mr;
    if (mr === null || !this.streaming) return;
    this.clearDecodeThrottle();
    this.streamFlushing = true;
    const owned = this.mrChunks;
    const gen = this.generation;
    try {
      // Забрать незакрытый кусок и раскодировать всё до конца, хвост включительно.
      await new Promise<void>((resolve) => {
        const prev = mr.ondataavailable;
        let finished = false;
        const done = (): void => {
          if (finished) return;
          finished = true;
          clearTimeout(timer);
          mr.ondataavailable = prev;
          resolve();
        };
        const timer = setTimeout(done, FLUSH_WAIT_MS);
        mr.ondataavailable = (e: BlobEvent) => {
          // Chromium отвечает на requestData() сначала пустым событием, а
          // сам хвост (0,2–0,3 с) приходит следующим. Пустое — ждём дальше.
          if (!e.data || e.data.size === 0) return;
          owned.push(e.data);
          this.lastDataAt = performance.now();
          done();
        };
        try {
          mr.requestData();
        } catch {
          done();
        }
      });
      if (gen !== this.generation || !this.streaming) return;
      let timedOut = false;
      let flushTimer: ReturnType<typeof setTimeout> | null = null;
      const runFinal = async (): Promise<void> => {
        // Сбрасываем decodeDirty ДО ожидания decodeBusy, чтобы .finally() не запустил
        // параллельный decodeOnce(false), который обновит lastDecodedSamples и даст ложный finalDecodeFailed.
        this.decodeDirty = false;
        if (this.decodeBusy !== null) {
          await this.decodeBusy.catch(() => {});
        }
        if (timedOut || gen !== this.generation || !this.streaming) return;
        await this.decodeOnce(true);
      };
      await Promise.race([
        runFinal(),
        new Promise<void>((resolve) => {
          flushTimer = setTimeout(() => {
            timedOut = true;
            if (gen === this.generation && this.streaming) {
              this.finalDecodeFailed = true;
            }
            resolve();
          }, FLUSH_TOTAL_TIMEOUT_MS);
        }),
      ]);
      if (flushTimer !== null) clearTimeout(flushTimer);
    } finally {
      if (this.mr === mr) this.streamFlushing = false;
    }
  }

  isRecorderMode(): boolean {
    return this.mode === "recorder" && this.mr !== null;
  }

  async finishRecording(): Promise<RecordedAudio | null> {
    const mr = this.mr;
    if (mr === null) return null;
    const owned = this.mrChunks;
    const mimeRaw = this.mrMime || "audio/mp4";
    const { mimeType, filename } = this.recorderMeta();
    // Синхронно до первого await забираем mr и отпускаем ссылку this.mrChunks (§4.3б).
    this.mr = null;
    this.mrChunks = [];
    this.streaming = false;
    this.clearDecodeThrottle();
    this.streamFlushing = false;
    if (mr.state !== "inactive") {
      await new Promise<void>((resolve) => {
        let settled = false;
        const done = (): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(done, RECORDER_STOP_TIMEOUT_MS);
        mr.onstop = () => done();
        try {
          mr.stop();
        } catch {
          done();
        }
      });
    }
    if (owned.length === 0) return null;
    const blob = new Blob(owned, { type: mimeRaw });
    const bytes = new Uint8Array(await blob.arrayBuffer());
    if (bytes.byteLength === 0) return null;
    return { bytes, mimeType, filename };
  }

  private streamAlive(): boolean {
    const track = this.stream?.getAudioTracks()[0];
    return this.stream !== null && this.stream.active && track !== undefined && track.readyState === "live";
  }

  /** Сторож: нет кадров / одни нули → перезапуск цепочки (до MAX_RESTARTS); в recorder — RECORDER_STALL_MS. */
  private armWatch(gen: number): void {
    this.clearWatch();
    this.watch = setInterval(() => {
      if (gen !== this.generation || this.restarting) return;
      const t = performance.now();
      if (this.mode === "recorder") {
        const track = this.stream?.getAudioTracks()[0];
        if (track && track.readyState === "ended") {
          this.onEvent({ kind: "state", info: "recorder mic track ended" });
          this.onEvent({ kind: "failed", reason: "recorder mic track ended" });
          this.clearWatch();
          return;
        }
        if (this.mr !== null && this.mr.state === "recording" && t - this.lastDataAt > RECORDER_STALL_MS) {
          this.lastDataAt = t;
          try {
            this.mr.requestData();
          } catch {
            // ignore
          }
        }
        return;
      }
      // После перезапуска на телефоне ждём меньше — быстрее в запасной режим.
      const limit = this.restarts > 0 && !isDesktop() ? STALL_NO_FRAMES_AFTER_RESTART_MS : STALL_NO_FRAMES_MS;
      if (t - this.lastFrameAt > limit) {
        void this.stall(gen, `no audio frames ${Math.round(t - this.lastFrameAt)}ms (ctx ${this.ctx?.state ?? "none"})`);
      } else if (!this.soundSeen && t - this.lastSoundAt > STALL_ZEROS_MS) {
        // Одни нули с самого старта — устройство не даёт звука. После
        // первого звука нули — пауза в речи с шумоподавлением, не сбой.
        void this.stall(gen, `digital silence ${Math.round(t - this.lastSoundAt)}ms`);
      }
    }, WATCH_MS);
  }

  private clearWatch(): void {
    if (this.watch !== null) {
      clearInterval(this.watch);
      this.watch = null;
    }
  }

  private async stall(gen: number, reason: string): Promise<void> {
    if (gen !== this.generation || this.restarting || this.mode === "recorder") return;
    // Touch (iOS, 0.1.31): при поддержке MediaRecorder любой сбой сторожа сразу
    // уходит в запасной режим без перезапуска Web Audio; без MediaRecorder — один перезапуск.
    // Десктоп: до MAX_RESTARTS смен устройства, потом запасной режим.
    const limit = isDesktop() ? MAX_RESTARTS : recorderSupported() ? 0 : 1;
    if (this.restarts >= limit) {
      this.clearWatch();
      if (recorderSupported()) {
        await this.fallbackToRecorderOnly(gen, reason);
        return;
      }
      this.onEvent({ kind: "failed", reason });
      return;
    }
    this.restarts += 1;
    this.restarting = true;
    // Устройство не дало звука — следующий запуск берёт другое.
    if (this.currentDeviceId) this.badDevices.add(this.currentDeviceId);
    if (this.currentDeviceId && this.currentDeviceId === loadLastGood()) {
      try {
        localStorage.removeItem(LAST_GOOD_KEY);
      } catch {
        // нет хранилища
      }
    }
    this.onEvent({ kind: "stall", reason });
    try {
      // Полный перезапуск: новый поток и новый AudioContext. На iOS контекст
      // из жеста после прерывания аудиосессии остаётся «running», но молчит —
      // переиспользовать его бесполезно (лог 07.11); пока идёт захват
      // микрофона, WebKit разрешает запуск нового контекста.
      this.closePipeline(true);
      const info = await this.open(gen);
      if (info !== null) this.onEvent({ kind: "restarted", info: `#${this.restarts} ${info}` });
    } catch (e) {
      this.onEvent({ kind: "failed", reason: `restart failed: ${e instanceof Error ? e.message : String(e)}` });
    } finally {
      this.restarting = false;
    }
  }

  private discardRecorder(): void {
    const mr = this.mr;
    this.mr = null;
    // Отпускаем ссылку на owned-массив, не очищая его и не снимая ondataavailable (§4.3б).
    this.mrChunks = [];
    this.streaming = false;
    this.clearDecodeThrottle();
    this.streamFlushing = false;
    this.decodeCtx = null;
    this.decodeDirty = false;
    if (mr !== null && mr.state !== "inactive") {
      try {
        mr.stop();
      } catch {
        // уже остановлен
      }
    }
  }

  /** Разобрать цепочку и поток; closeCtx — закрыть и контекст. */
  private closePipeline(closeCtx: boolean): void {
    this.stopShadowRecorder();
    this.discardRecorder();
    try {
      this.captureNode?.disconnect();
      this.source?.disconnect();
    } catch {
      // узлы уже отсоединены
    }
    try {
      this.stream?.getTracks().forEach((t) => {
        t.onended = null;
        t.onmute = null;
        t.onunmute = null;
        t.stop();
      });
    } catch {
      // поток уже остановлен
    }
    if (closeCtx) {
      try {
        if (this.ctx) this.ctx.onstatechange = null;
        void this.ctx?.close();
      } catch {
        // контекст уже закрыт
      }
      this.ctx = null;
    }
    this.captureNode = null;
    this.source = null;
    this.stream = null;
  }

  park(ms: number): void {
    this.clearWatch();
    this.clearParkTimer();
    this.stopShadowRecorder();
    if (this.mode === "recorder") {
      // Запасной режим: незавершённую запись выбрасываем, поток держим тёплым.
      this.discardRecorder();
      if (ms <= 0 || !this.streamAlive()) {
        this.stop();
        return;
      }
      this.parked = true;
      this.onChunk = null;
      this.parkTimer = setTimeout(() => {
        this.parkTimer = null;
        if (this.parked) this.stop();
      }, ms);
      return;
    }
    if (ms <= 0 || !this.alive()) {
      this.stop();
      return;
    }
    this.parked = true;
    this.onChunk = null;
    this.ring = [];
    this.ringBytes = 0;
    this.parkTimer = setTimeout(() => {
      this.parkTimer = null;
      if (this.parked) this.stop();
    }, ms);
  }

  /** Цепочка жива: поток активен, дорожка live, контекст не закрыт. */
  private alive(): boolean {
    const track = this.stream?.getAudioTracks()[0];
    return (
      this.stream !== null &&
      this.stream.active &&
      track !== undefined &&
      track.readyState === "live" &&
      this.ctx !== null &&
      this.ctx.state !== "closed" &&
      this.captureNode !== null
    );
  }

  private clearParkTimer(): void {
    if (this.parkTimer !== null) {
      clearTimeout(this.parkTimer);
      this.parkTimer = null;
    }
  }

  stop(): void {
    this.generation += 1;
    this.clearParkTimer();
    this.parked = false;
    this.ring = [];
    this.ringBytes = 0;
    this.clearWatch();
    this.stopShadowRecorder();
    this.clearDecodeThrottle();
    this.streamFlushing = false;
    this.restarting = false;
    this.closePipeline(true);
    this.onChunk = null;
    this.mode = "webaudio";
  }
}

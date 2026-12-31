/**
 * Серверная сторона WS `/live-voice` (спека voice-stt-live §4): токены,
 * hello-гейт, буфер PCM, end/cancel, проброс интеримов/финала клиенту и
 * фоллбэк PCM→WAV→host-RPC (skipStages ["gemini-live"] → codex→groq).
 *
 * Чистая логика без привязки к SDK-типам: фабрика отдаёт объект с
 * onOpen/onMessage/onClose, структурно совместимый с
 * `bb.http.experimental_websocket` — тесты гоняют его без сети.
 */
import { AiServiceFailure, type EngineId, type TranscribeOutput, type TranscriptionMode } from "./contract.js";
import type { LiveTokenStore } from "./live-token.js";
import { pcmToWav } from "./wav.js";

/** Конвенция кодов как у live-call (§4.1): 44xx — отказ, 40xx — busy/timeout. */
export const UNAUTHORIZED_CLOSE_CODE = 4401;
export const BUSY_CLOSE_CODE = 4009;
export const HELLO_TIMEOUT_MS = 3_000;
/** Таймаут молчания открытой live-сессии до `end` (§4.3е). */
export const LIVE_IDLE_TIMEOUT_MS = 45_000;
/** Порог тишины старого соединения, при котором новый `hello` вытесняет его (§4.3е). */
export const STALE_CONN_IDLE_MS = 12_000;
/** Серверный cap накопленного PCM (§4.2): превышение → принудительный end. */
export const LIVE_PCM_CAP_BYTES = 10 * 1024 * 1024;
/**
 * Порог «RMS ≈ тишина» для пустого финала (§4.4 а): калибруется как
 * mic-гейт live-call engine (peak 0.01 f32 ≈ 328 int16; берём RMS 400 —
 * честная речь держится заметно выше, шумовая полка — ниже).
 */
export const SILENCE_RMS_INT16 = 400;

const CLOSE_NORMAL = 1_000;
const CLOSE_INTERNAL = 4_000;

export interface LiveSock {
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
  /** DOM-конвенция: 2 CLOSING / 3 CLOSED → соединение мертво (гонка §4.3а). */
  readonly readyState?: number;
}

export interface LiveVoiceSocketHandlers {
  onOpen?(sock: LiveSock): void | Promise<void>;
  onMessage?(sock: LiveSock, data: string | Uint8Array): void | Promise<void>;
  onClose?(sock: LiveSock, event: { code: number; reason: string }): void | Promise<void>;
  onError?(sock: LiveSock, error: Error): void;
}

export type LiveVoiceWsHandler = (context: unknown) => LiveVoiceSocketHandlers;

/** Минимальная поверхность потоковой сессии для оркестрации (§4.3). */
export interface LiveVoiceSessionLike {
  open(): void;
  push(chunk: Buffer): void;
  end(): Promise<string>;
  cancel(): void;
}

export interface LiveVoiceConfig {
  geminiKeys: string[];
  geminiLiveModel: string;
  language: string | null;
  transcriptionMode: TranscriptionMode;
  vocabulary: string[];
}

export interface LiveVoiceSessionCallbacks {
  onInterim(text: string): void;
  onSetupComplete(): void;
  onFailure(failure: AiServiceFailure): void;
}

export interface LiveVoiceDeps {
  keyEvent?: (key: string, code: string) => void;
  tokens: Pick<LiveTokenStore, "consume">;
  readConfig(): Promise<LiveVoiceConfig>;
  createSession(options: {
    apiKey: string;
    model: string;
    language: string | null;
    transcriptionMode: TranscriptionMode;
    vocabulary: string[];
  } & LiveVoiceSessionCallbacks): LiveVoiceSessionLike;
  /** PCM→WAV уже сделан — здесь только host-RPC codex→groq (§4.5). */
  fallback(wav: Uint8Array): Promise<TranscribeOutput>;
  log?: (message: string) => void;
  helloTimeoutMs?: number;
  pcmCapBytes?: number;
  liveIdleTimeoutMs?: number;
  staleConnIdleMs?: number;
}

type ServerFrame =
  | { type: "ready" }
  | { type: "interim"; text: string }
  | { type: "final"; text: string; engine: EngineId | "silence"; degraded?: boolean }
  | { type: "error"; code: string; message: string };

interface ConnState {
  sock: LiveSock;
  authed: boolean;
  helloTimer: ReturnType<typeof setTimeout> | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
  session: LiveVoiceSessionLike | null;
  /** Вся запись (фоллбэк WAV §4.5 и RMS-тишина §4.4). */
  pcm: Buffer[];
  pcmBytes: number;
  config: LiveVoiceConfig | null;
  keyIndex: number;
  ready: boolean;
  /** Сессия прислала хоть один кадр транскрипт-активности (§4.4 расширение). */
  hadSessionActivity: boolean;
  /** Время hello — для диагностики длительности в логе. */
  startedAt: number;
  /** Время последнего входящего кадра клиента (§4.3е). */
  lastFrameAt: number;
  finishing: boolean;
  torn: boolean;
  /** Снос состояния соединения — доступен и соседнему hello (takeover). */
  teardown(): void;
}

/** RMS int16-выборок накопленного PCM. */
export function pcmRms(pcm: Buffer): number {
  const samples = pcm.byteLength >> 1;
  if (samples === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples; i++) {
    const v = pcm.readInt16LE(i * 2);
    sum += v * v;
  }
  return Math.sqrt(sum / samples);
}

export function createLiveVoiceHandler(deps: LiveVoiceDeps): LiveVoiceWsHandler {
  const log = deps.log ?? (() => {});
  const helloTimeoutMs = deps.helloTimeoutMs ?? HELLO_TIMEOUT_MS;
  const pcmCapBytes = deps.pcmCapBytes ?? LIVE_PCM_CAP_BYTES;
  const liveIdleTimeoutMs = deps.liveIdleTimeoutMs ?? LIVE_IDLE_TIMEOUT_MS;
  const staleConnIdleMs = deps.staleConnIdleMs ?? STALE_CONN_IDLE_MS;
  /** Одна живая сессия на сервер (§4.1, §4.6): второй hello → 4009 busy. */
  let active: ConnState | null = null;

  return () => {
    const state: ConnState = {
      sock: null as unknown as LiveSock,
      authed: false,
      helloTimer: null,
      idleTimer: null,
      session: null,
      pcm: [],
      pcmBytes: 0,
      config: null,
      keyIndex: 0,
      ready: false,
      hadSessionActivity: false,
      startedAt: 0,
      lastFrameAt: 0,
      finishing: false,
      torn: false,
      teardown: () => {},
    };

    const send = (frame: ServerFrame): void => {
      try {
        state.sock.send(JSON.stringify(frame));
      } catch {
        // сокет уже закрыт
      }
    };

    const sendError = (code: string, message: string): void => {
      send({ type: "error", code, message });
    };

    /** Диагностика: каждое закрытие живой сессии видно в логе сервера. */
    const describe = (): string =>
      `after ${((Date.now() - state.startedAt) / 1000).toFixed(1)}s, audio ${Math.round(state.pcmBytes / 1024)} KB, ready=${state.ready}`;

    const clearIdleTimer = (): void => {
      if (state.idleTimer !== null) {
        clearTimeout(state.idleTimer);
        state.idleTimer = null;
      }
    };

    const armIdleTimer = (): void => {
      clearIdleTimer();
      if (state.torn || state.finishing || !state.authed) return;
      state.idleTimer = setTimeout(() => {
        state.idleTimer = null;
        if (state.torn || state.finishing || !state.authed) return;
        log(`live-voice: idle timeout ${describe()}`);
        const sock = state.sock;
        teardown();
        try {
          sock.close(BUSY_CLOSE_CODE, "idle timeout");
        } catch {
          // уже закрыт
        }
      }, liveIdleTimeoutMs);
    };

    const teardown = (): void => {
      if (state.torn) return;
      state.torn = true;
      if (state.helloTimer !== null) {
        clearTimeout(state.helloTimer);
        state.helloTimer = null;
      }
      clearIdleTimer();
      state.session?.cancel();
      state.session = null;
      state.pcm = [];
      if (active === state) active = null;
    };
    state.teardown = teardown;

    /** Открыть сессию на ключе keyIndex; до ready сбой → следующий ключ. */
    const openSession = (): void => {
      const config = state.config;
      if (config === null) return;
      const apiKey = config.geminiKeys[state.keyIndex];
      if (apiKey === undefined) return;
      const currentIndex = state.keyIndex;
      let failed = false;
      const session = deps.createSession({
        apiKey,
        model: config.geminiLiveModel,
        language: config.language,
        transcriptionMode: config.transcriptionMode,
        vocabulary: config.vocabulary,
        onInterim: (text) => {
          if (failed || state.keyIndex !== currentIndex || state.torn) return;
          // Активность Gemini (интерим/финал/VAD) — вердикт «тишина» по RMS
          // запрещён §4.4 расширение: тихие микрофоны ниже порога, но речь шла.
          state.hadSessionActivity = true;
          send({ type: "interim", text });
        },
        onSetupComplete: () => {
          if (failed || state.torn || state.keyIndex !== currentIndex) return;
          deps.keyEvent?.(apiKey, "ok");
          state.ready = true;
          send({ type: "ready" });
        },
        onFailure: (failure) => {
          if (state.torn || failed || state.keyIndex !== currentIndex) return;
          failed = true;
          deps.keyEvent?.(apiKey, failure.code + " " + failure.detailCode);
          if (state.finishing) return;
          const keys = state.config?.geminiKeys ?? [];
          if (state.keyIndex + 1 < keys.length) {
            // Повторяем запись на следующем ключе. Буфер PCM
            // переливаем в новую сессию, клиент ничего не замечает.
            state.keyIndex += 1;
            state.ready = false;
            log(`live-voice: key ${state.keyIndex} failed (${failure.detailCode}), trying key ${state.keyIndex + 1}`);
            openSession();
            for (const chunk of state.pcm) state.session?.push(chunk);
            return;
          }
          log(`live-voice: session failed ${failure.detailCode}`);
          // Keep the buffered PCM for the host fallback once all keys are exhausted.
          state.session = null;
          if (!state.ready) send({ type: "ready" });
          state.ready = true;
        },
      });
      state.session = session;
      session.open();
    };

    /**
     * Финиш по §4.4/§4.5: тишина → silence без фоллбэка; пустой финал при
     * живом звуке или сбой сессии → PCM→WAV→host-RPC codex→groq.
     */
    const finish = async (): Promise<void> => {
      if (state.finishing || state.torn) return;
      state.finishing = true;
      clearIdleTimer();
      const pcm = Buffer.concat(state.pcm);
      const silent =
        !state.hadSessionActivity &&
        (pcm.byteLength === 0 || pcmRms(pcm) < SILENCE_RMS_INT16);
      const endSession = async (): Promise<string | null> => {
        const session = state.session;
        if (session === null) return null;
        try {
          return (await session.end()).trim();
        } catch {
          return null;
        }
      };
      if (silent) {
        state.session?.cancel();
        send({ type: "final", text: "", engine: "silence" });
      } else {
        const text = await endSession();
        // Сокет умер за время ожидания — фоллбэк на труп не звать.
        if (state.torn) return;
        if (text !== null && text !== "") {
          send({ type: "final", text, engine: "gemini-live" });
        } else {
          // Звук был, а Gemini молчит/упал — мягкий провал → фоллбэк §4.5.
          log(`live-voice: ${text === "" ? "empty transcript" : "session failure"} — WAV fallback`);
          try {
            const res = await deps.fallback(pcmToWav(pcm));
            if (state.torn) return;
            if (res.ok) {
              send({ type: "final", text: res.text, engine: res.engine, degraded: true });
            } else {
              sendError(res.code, res.message);
            }
          } catch (e) {
            if (!state.torn) {
              sendError("request_failed", e instanceof Error ? e.message : String(e));
            }
          }
        }
      }
      try {
        state.sock.close(CLOSE_NORMAL, "done");
      } catch {
        // уже закрыт
      }
      teardown();
    };

    const onHello = async (token: unknown): Promise<void> => {
      if (state.authed) {
        // Второй hello на живом соединении — busy (§4.1).
        sendError("busy", "session already started");
        state.sock.close(BUSY_CLOSE_CODE, "second hello");
        return;
      }
      if (state.helloTimer !== null) {
        clearTimeout(state.helloTimer);
        state.helloTimer = null;
      }
      if (typeof token !== "string" || !deps.tokens.consume(token)) {
        sendError("unauthorized", "invalid or expired token");
        state.sock.close(UNAUTHORIZED_CLOSE_CODE, "unauthorized");
        return;
      }
      if (active !== null) {
        const rs = active.sock.readyState;
        const dead = rs !== undefined && rs >= 2;
        const stale = !active.finishing && Date.now() - active.lastFrameAt >= staleConnIdleMs;
        if (!dead && !stale) {
          sendError("busy", "another live dictation is in progress");
          state.sock.close(BUSY_CLOSE_CODE, "busy");
          return;
        }
        if (dead) {
          // Старый сокет уже dead (CLOSING/CLOSED), а клиентский реплей пришёл
          // раньше onClose — разрешаем takeover, иначе 4009-гонка (§4.3а).
          log("live-voice: taking over a dead connection");
          active.teardown();
        } else {
          // Старый сокет молчит ≥ STALE_CONN_IDLE_MS и не в finishing — вытесняем (§4.3е).
          log("live-voice: taking over a stale connection");
          const oldSock = active.sock;
          active.teardown();
          try {
            oldSock.close(BUSY_CLOSE_CODE, "taken over");
          } catch {
            // уже закрыт
          }
        }
      }
      state.authed = true;
      state.startedAt = Date.now();
      state.lastFrameAt = state.startedAt;
      active = state;
      armIdleTimer();
      try {
        state.config = await deps.readConfig();
      } catch (e) {
        sendError("request_failed", e instanceof Error ? e.message : String(e));
        state.sock.close(CLOSE_INTERNAL, "config failed");
        return;
      }
      // Сокет мог умереть за время await — сессию на трупе не поднимать.
      if (state.torn) return;
      if (state.config.geminiKeys.length === 0) {
        state.ready = true;
        send({ type: "ready" });
        return;
      }
      openSession();
      // Окно до openSession: PCM, прилетевший за время readConfig, не теряем —
      // доливаем в сессию в порядке прихода (она добуферит до setupComplete).
      for (const chunk of state.pcm) state.session?.push(chunk);
    };

    return {
      onOpen: (sock) => {
        state.sock = sock;
        state.helloTimer = setTimeout(() => {
          state.helloTimer = null;
          if (!state.authed) {
            log("live-voice: hello timeout");
            sock.close(BUSY_CLOSE_CODE, "hello timeout");
          }
        }, helloTimeoutMs);
      },

      onMessage: (sock, data) => {
        if (state.torn) return;
        if (state.authed && !state.finishing) {
          state.lastFrameAt = Date.now();
          armIdleTimer();
        }
        if (typeof data === "string") {
          let msg: unknown;
          try {
            msg = JSON.parse(data);
          } catch {
            return;
          }
          const type =
            msg !== null && typeof msg === "object"
              ? (msg as Record<string, unknown>)["type"]
              : undefined;
          if (type === "hello") {
            return onHello((msg as Record<string, unknown>)["token"]);
          }
          if (!state.authed) return;
          if (type === "end") {
            log(`live-voice: end ${describe()}`);
            return finish();
          }
          if (type === "diag") {
            const raw = (msg as Record<string, unknown>)["msg"];
            if (typeof raw === "string" && raw !== "") log(`live-voice: client ${raw.slice(0, 300)}`);
            return;
          }
          if (type === "cancel") {
            const raw = (msg as Record<string, unknown>)["reason"];
            const reason = typeof raw === "string" && raw !== "" ? raw.slice(0, 200) : "user";
            log(`live-voice: cancelled by client (${reason}) ${describe()}`);
            teardown();
            try {
              sock.close(CLOSE_NORMAL, "cancelled");
            } catch {
              // уже закрыт
            }
            return;
          }
          return;
        }
        // Бинарные кадры до hello — дроп, не накапливать до авторизации.
        if (!state.authed || state.finishing) return;
        const chunk = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
        state.pcm.push(chunk);
        state.pcmBytes += chunk.byteLength;
        state.session?.push(chunk);
        if (state.pcmBytes > pcmCapBytes) return finish();
      },

      onClose: () => {
        // Обрыв сокета: серверная сессия умирает, резюма нет (§4.3а) —
        // клиент сам решит: реплей в новую сессию или файловая цепочка.
        if (state.authed && !state.torn && !state.finishing) {
          log(`live-voice: client socket closed before end ${describe()}`);
        }
        teardown();
      },

      onError: (sock, error) => {
        log(`live-voice: socket error: ${error.message}`);
        teardown();
      },
    };
  };
}

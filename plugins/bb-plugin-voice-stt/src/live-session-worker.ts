/**
 * Изоляция живой Gemini-сессии в выделенном потоке `node:worker_threads`
 * (спека voice-stt-live §4.3в, ADR-0063 дополнение от 2026-12-13, PLUG-536).
 *
 * Один тёплый мультиплексированный воркер на экземпляр плагина запускается
 * как `new Worker(WORKER_SOURCE, { eval: true })` с `worker.unref()` — без
 * внешних файловых путей и без npm-зависимостей (совместимо с одиночным
 * бандлом `dist/server.js` из `bb plugin build .`).
 */
import { Worker } from "node:worker_threads";
import {
  AiServiceFailure,
  maskKeyParam,
  maskSecretValue,
  type FailureCode,
} from "./contract.js";
import {
  AUDIO_STREAM_END_MESSAGE,
  PRE_SETUP_FAILURE_MESSAGE,
  classifyGeminiError,
  setupMessage,
  socketUrl,
} from "./gemini-live.js";
import {
  LIVE_FINISH_CAP_MS,
  LIVE_FINISH_MIN_WAIT_MS,
  LIVE_FINISH_POLL_MS,
  LIVE_FINISH_SETTLE_MS,
  type LiveGeminiSessionOptions,
} from "./live-session.js";
import type { LiveVoiceSessionLike } from "./live-ws.js";
import {
  GEMINI_BURST_BYTES,
  GEMINI_PACE_BATCH_BYTES,
  GEMINI_PACE_INTERVAL_MS,
} from "./pace.js";

/** Версия протокола сообщений и скрипта воркера (§4.3в, тест сборки §9). */
export const WORKER_PROTOCOL_VERSION = 2;

const DEFAULT_SETUP_TIMEOUT_MS = 5_000;

export type WorkerInbound =
  | {
      type: "open";
      sessionId: string;
      url: string;
      apiKey: string;
      setupFrame: string;
      setupTimeoutMs: number;
    }
  | {
      type: "push";
      sessionId: string;
      pcm: ArrayBuffer;
    }
  | {
      type: "end";
      sessionId: string;
    }
  | {
      type: "cancel";
      sessionId: string;
    };

export type WorkerOutbound =
  | { type: "setupComplete"; sessionId: string }
  | { type: "interim"; sessionId: string; text: string }
  | { type: "endResolve"; sessionId: string; text: string }
  | {
      type: "failure";
      sessionId: string;
      code: FailureCode | null;
      detailCode: string;
      message: string;
    }
  | { type: "log"; sessionId: string | null; message: string };

/**
 * Самодостаточный CommonJS-скрипт воркера (§4.3в): только `node:worker_threads`,
 * глобальные `WebSocket`, `Buffer`, `TextDecoder`. Константы финиша, кадр
 * `audioStreamEnd` и текст отказа до `setupComplete` подставляются из
 * TypeScript-модулей через `JSON.stringify` при загрузке.
 */
export const WORKER_SOURCE = `"use strict";
const { parentPort } = require("node:worker_threads");
if (!parentPort) {
  throw new Error("live-session worker must run inside worker_threads");
}

const LIVE_FINISH_MIN_WAIT_MS = ${JSON.stringify(LIVE_FINISH_MIN_WAIT_MS)};
const LIVE_FINISH_SETTLE_MS = ${JSON.stringify(LIVE_FINISH_SETTLE_MS)};
const LIVE_FINISH_CAP_MS = ${JSON.stringify(LIVE_FINISH_CAP_MS)};
const LIVE_FINISH_POLL_MS = ${JSON.stringify(LIVE_FINISH_POLL_MS)};
const AUDIO_STREAM_END_MESSAGE = ${JSON.stringify(AUDIO_STREAM_END_MESSAGE)};
const PRE_SETUP_FAILURE_MESSAGE = ${JSON.stringify(PRE_SETUP_FAILURE_MESSAGE)};
const GEMINI_BURST_BYTES = ${JSON.stringify(GEMINI_BURST_BYTES)};
const GEMINI_PACE_BATCH_BYTES = ${JSON.stringify(GEMINI_PACE_BATCH_BYTES)};
const GEMINI_PACE_INTERVAL_MS = ${JSON.stringify(GEMINI_PACE_INTERVAL_MS)};

const textDecoder = new TextDecoder("utf-8");

function maskKeyParam(text) {
  return String(text).replace(/([?&]key=)[^&\\s]+/g, "$1…");
}

function maskSecretValue(text, secret) {
  const s = String(text);
  if (!secret) return maskKeyParam(s);
  return maskKeyParam(s.split(secret).join("…"));
}

function asRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : null;
}

function parseServerFrame(text) {
  const frame = {
    transcript: null,
    interimTranscript: null,
    activityStartsSegment: false,
    activityEndsSegment: false,
    isComplete: false,
    errorMessage: null,
    isSetupComplete: false,
  };
  let root = null;
  try {
    root = asRecord(JSON.parse(text));
  } catch {
    root = null;
  }
  if (root === null) return frame;

  const error = asRecord(root.error);
  if (error !== null) {
    frame.errorMessage =
      typeof error.message === "string" ? error.message : "Gemini live transcription failed.";
    frame.isComplete = true;
    return frame;
  }
  if (root.setupComplete !== undefined) {
    frame.isSetupComplete = true;
  }
  const voiceActivity = asRecord(root.voiceActivity);
  const activityType = voiceActivity && voiceActivity.type;
  if (typeof activityType === "string") {
    frame.activityStartsSegment = activityType === "ACTIVITY_START";
    frame.activityEndsSegment = activityType === "ACTIVITY_END";
  }
  const server = asRecord(root.serverContent);
  if (server === null) return frame;
  const inputTranscription = asRecord(server.inputTranscription);
  const finalText = inputTranscription && inputTranscription.text;
  if (typeof finalText === "string") {
    frame.transcript = finalText;
  }
  const interim = asRecord(server.interimInputTranscription);
  const interimText = interim && interim.text;
  if (typeof interimText === "string") {
    frame.interimTranscript = interimText;
  }
  frame.isComplete = server.turnComplete === true || server.generationComplete === true;
  return frame;
}

class LiveTranscriptAccumulator {
  constructor() {
    this.committedSegments = [];
    this.currentSegment = "";
  }
  feedInterim(text) {
    this.currentSegment = text;
  }
  feedFinal(text) {
    this.currentSegment = text;
  }
  endSegment() {
    const trimmed = this.currentSegment.trim();
    if (trimmed !== "") {
      this.committedSegments.push(trimmed);
    }
    this.currentSegment = "";
  }
  startSegment() {
    this.endSegment();
  }
  current() {
    const parts = this.committedSegments.slice();
    const trimmed = this.currentSegment.trim();
    if (trimmed !== "") {
      parts.push(trimmed);
    }
    return parts.join(" ");
  }
  finalText() {
    return this.current();
  }
}

function audioMessage(pcmBuf) {
  return JSON.stringify({
    realtimeInput: {
      audio: {
        mimeType: "audio/pcm;rate=16000",
        data: pcmBuf.toString("base64"),
      },
    },
  });
}

const sessions = new Map();

class WorkerSession {
  constructor(msg) {
    this.sessionId = msg.sessionId;
    this.url = msg.url;
    this.apiKey = msg.apiKey;
    this.setupFrame = msg.setupFrame;
    this.setupTimeoutMs = msg.setupTimeoutMs;
    this.accumulator = new LiveTranscriptAccumulator();
    this.ws = null;
    this.pending = [];
    this.setupCompleted = false;
    this.endRequested = false;
    this.streamEnded = false;
    this.settled = false;
    this.lastActivityAt = 0;
    this.streamEndedAt = 0;
    this.setupTimer = null;
    this.finishTimer = null;
    this.paceTimer = null;
  }

  emitLog(message) {
    parentPort.postMessage({
      type: "log",
      sessionId: this.sessionId,
      message: maskSecretValue(message, this.apiKey),
    });
  }

  open() {
    this.emitLog("live-session: connecting " + maskKeyParam(this.url));
    try {
      this.ws = new WebSocket(this.url);
      this.ws.binaryType = "arraybuffer";
    } catch (e) {
      this.failWith(
        "request_failed",
        "gemini_live_error",
        e instanceof Error ? e.message : String(e)
      );
      return;
    }
    this.setupTimer = setTimeout(() => {
      this.setupTimer = null;
      this.failWith(
        "timeout",
        "gemini_live_setup_timeout",
        "Gemini live setup timed out after " + this.setupTimeoutMs + "ms"
      );
    }, this.setupTimeoutMs);

    this.ws.addEventListener("open", () => {
      if (this.settled) return;
      this.sendFrame(this.setupFrame);
    });
    this.ws.addEventListener("message", (ev) => this.onMessage(ev.data));
    this.ws.addEventListener("error", () => this.socketFailure("websocket error"));
    this.ws.addEventListener("close", (ev) => {
      const code = ev && ev.code !== undefined ? ev.code : "?";
      const reason = ev && ev.reason ? ": " + ev.reason : "";
      this.socketFailure("socket closed (" + code + ")" + reason);
    });
  }

  push(pcm) {
    if (this.settled || this.endRequested) return;
    const buf = Buffer.from(pcm);
    if (!this.setupCompleted || this.pending.length > 0 || this.paceTimer !== null) {
      this.pending.push(buf);
      return;
    }
    this.sendAudio(buf);
  }

  end() {
    if (this.settled || this.endRequested) return;
    this.endRequested = true;
    if (this.setupCompleted && this.pending.length === 0) this.finishStream();
  }

  cancel() {
    if (this.settled) return;
    this.settled = true;
    this.pending = [];
    sessions.delete(this.sessionId);
    this.clearTimers();
    this.closeSocket();
  }

  clearTimers() {
    if (this.setupTimer !== null) clearTimeout(this.setupTimer);
    if (this.finishTimer !== null) clearTimeout(this.finishTimer);
    if (this.paceTimer !== null) clearTimeout(this.paceTimer);
    this.setupTimer = null;
    this.finishTimer = null;
    this.paceTimer = null;
  }

  closeSocket() {
    try {
      if (this.ws) this.ws.close();
    } catch {
      // закрытие мёртвого сокета — не ошибка
    }
    this.ws = null;
  }

  failWith(code, detailCode, rawMessage) {
    if (this.settled) return;
    this.settled = true;
    this.pending = [];
    sessions.delete(this.sessionId);
    this.clearTimers();
    this.closeSocket();
    const message = maskSecretValue(rawMessage, this.apiKey);
    this.emitLog("live-session: failed " + detailCode + ": " + message);
    parentPort.postMessage({
      type: "failure",
      sessionId: this.sessionId,
      code,
      detailCode,
      message,
    });
  }

  done() {
    if (this.settled) return;
    this.settled = true;
    this.pending = [];
    sessions.delete(this.sessionId);
    this.clearTimers();
    this.closeSocket();
    const text = this.accumulator.finalText();
    this.emitLog("live-session: finished with " + text.length + " transcript characters");
    parentPort.postMessage({
      type: "endResolve",
      sessionId: this.sessionId,
      text,
    });
  }

  sendFrame(message) {
    try {
      if (this.ws) this.ws.send(message);
      return true;
    } catch (e) {
      this.failWith(
        "request_failed",
        "gemini_live_error",
        e instanceof Error ? e.message : String(e)
      );
      return false;
    }
  }

  sendAudio(buf) {
    return this.sendFrame(audioMessage(buf));
  }

  flushPending() {
    let sent = 0;
    let index = 0;
    while (index < this.pending.length) {
      const chunk = this.pending[index];
      if (sent + chunk.byteLength > GEMINI_BURST_BYTES) break;
      if (!this.sendAudio(chunk)) return;
      sent += chunk.byteLength;
      index += 1;
    }
    this.pending.splice(0, index);
    if (this.pending.length === 0) {
      if (this.endRequested && !this.streamEnded) this.finishStream();
      return;
    }
    this.schedulePaceFlush();
  }

  schedulePaceFlush() {
    if (this.settled || this.paceTimer !== null || this.pending.length === 0) return;
    this.paceTimer = setTimeout(() => {
      this.paceTimer = null;
      if (this.settled) return;
      let batchBytes = 0;
      let index = 0;
      while (index < this.pending.length) {
        const chunk = this.pending[index];
        if (index > 0 && batchBytes + chunk.byteLength > GEMINI_PACE_BATCH_BYTES) break;
        if (!this.sendAudio(chunk)) return;
        batchBytes += chunk.byteLength;
        index += 1;
      }
      this.pending.splice(0, index);
      if (this.pending.length === 0) {
        if (this.endRequested && !this.streamEnded) this.finishStream();
        return;
      }
      this.schedulePaceFlush();
    }, GEMINI_PACE_INTERVAL_MS);
  }

  finishStream() {
    if (this.streamEnded || this.settled) return;
    this.streamEnded = true;
    this.streamEndedAt = Date.now();
    if (!this.sendFrame(AUDIO_STREAM_END_MESSAGE)) return;
    this.scheduleFinishCheck();
  }

  scheduleFinishCheck() {
    this.finishTimer = setTimeout(() => {
      this.finishTimer = null;
      if (this.settled || !this.streamEnded) return;
      const now = Date.now();
      const sinceEnd = now - this.streamEndedAt;
      const sinceLast = now - this.lastActivityAt;
      if (sinceEnd >= LIVE_FINISH_CAP_MS) {
        this.failWith(
          "timeout",
          "gemini_live_finish_timeout",
          "Gemini live transcript still arriving " + LIVE_FINISH_CAP_MS + "ms after stream end"
        );
        return;
      }
      if (sinceEnd >= LIVE_FINISH_MIN_WAIT_MS && sinceLast >= LIVE_FINISH_SETTLE_MS) {
        this.done();
        return;
      }
      this.scheduleFinishCheck();
    }, LIVE_FINISH_POLL_MS);
  }

  socketFailure(detail) {
    if (this.settled) return;
    if (this.setupCompleted) {
      this.failWith(
        "service_unavailable",
        "gemini_live_socket",
        "Gemini live socket closed before the final transcript: " +
          maskSecretValue(detail, this.apiKey)
      );
    } else {
      this.failWith("service_unavailable", "gemini_live_socket", PRE_SETUP_FAILURE_MESSAGE);
    }
  }

  handleFrame(text) {
    const frame = parseServerFrame(text);
    if (frame.isSetupComplete) {
      this.setupCompleted = true;
      if (this.setupTimer !== null) {
        clearTimeout(this.setupTimer);
        this.setupTimer = null;
      }
      this.lastActivityAt = Date.now();
      parentPort.postMessage({ type: "setupComplete", sessionId: this.sessionId });
      this.flushPending();
      return;
    }
    if (frame.errorMessage !== null) {
      const message = maskSecretValue(frame.errorMessage, this.apiKey);
      this.failWith(null, "gemini_live_error", message);
      return;
    }
    if (
      frame.activityStartsSegment ||
      frame.activityEndsSegment ||
      frame.interimTranscript !== null ||
      frame.transcript !== null
    ) {
      this.lastActivityAt = Date.now();
      if (frame.activityStartsSegment) this.accumulator.startSegment();
      if (frame.activityEndsSegment) this.accumulator.endSegment();
      if (frame.interimTranscript !== null) this.accumulator.feedInterim(frame.interimTranscript);
      if (frame.transcript !== null) this.accumulator.feedFinal(frame.transcript);
      parentPort.postMessage({
        type: "interim",
        sessionId: this.sessionId,
        text: this.accumulator.current(),
      });
    }
    if (frame.isComplete) {
      this.accumulator.endSegment();
      if (this.streamEnded) {
        parentPort.postMessage({
          type: "interim",
          sessionId: this.sessionId,
          text: this.accumulator.current(),
        });
        this.done();
      }
    }
  }

  onMessage(data) {
    if (this.settled) return;
    if (typeof data === "string") {
      this.handleFrame(data);
      return;
    }
    if (data instanceof ArrayBuffer) {
      this.handleFrame(textDecoder.decode(new Uint8Array(data)));
      return;
    }
    if (ArrayBuffer.isView(data)) {
      this.handleFrame(
        textDecoder.decode(new Uint8Array(data.buffer, data.byteOffset, data.byteLength))
      );
      return;
    }
    if (typeof Blob !== "undefined" && data instanceof Blob) {
      data
        .text()
        .then((t) => {
          if (!this.settled) this.handleFrame(t);
        })
        .catch(() => {});
    }
  }
}

parentPort.on("message", (msg) => {
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "open") {
    const s = new WorkerSession(msg);
    sessions.set(msg.sessionId, s);
    s.open();
    return;
  }
  const s = sessions.get(msg.sessionId);
  if (!s) return;
  if (msg.type === "push") {
    s.push(msg.pcm);
  } else if (msg.type === "end") {
    s.end();
  } else if (msg.type === "cancel") {
    s.cancel();
  }
});
`;

export interface LiveSessionWorkerHostOptions {
  log?: (message: string) => void;
  /** Переопределение скрипта воркера (по умолчанию `WORKER_SOURCE`; только для тестов). */
  source?: string;
}

interface SessionBinding {
  apiKey: string;
  onSetupComplete(): void;
  onInterim(text: string): void;
  onEndResolve(text: string): void;
  onFailure(failure: AiServiceFailure): void;
  onLog(message: string): void;
}

/**
 * Владелец одного тёплого мультиплексированного воркера `node:worker_threads`
 * на экземпляр плагина (§4.3в).
 */
export class LiveSessionWorkerHost {
  private readonly log: (message: string) => void;
  private readonly source: string;
  private worker: Worker | null = null;
  private disposed = false;
  private nextSessionId = 0;
  private readonly sessions = new Map<string, SessionBinding>();

  constructor(options: LiveSessionWorkerHostOptions = {}) {
    this.log = options.log ?? (() => {});
    this.source = options.source ?? WORKER_SOURCE;
  }

  /** Лениво поднять воркер, если его ещё нет. Идемпотентно, не бросает. */
  warm(): void {
    this.ensureWorker();
  }

  /** Финальная остановка при выгрузке плагина (§4.3в п. 4). */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const w = this.worker;
    this.worker = null;
    const active = [...this.sessions.values()];
    this.sessions.clear();
    if (w !== null) {
      w.removeAllListeners();
      // Подавить возможный поздний error во время terminate().
      w.on("error", () => {});
      void w.terminate().catch(() => {});
    }
    this.log("live-worker: disposed");
    for (const s of active) {
      const msg = maskSecretValue("Gemini live worker exited: plugin disposed", s.apiKey);
      s.onFailure(new AiServiceFailure("service_unavailable", "gemini_live_worker_exit", msg));
    }
  }

  /** @internal Открыть сессию в воркере и вернуть её sessionId или null при немедленном сбое. */
  openSession(
    params: {
      url: string;
      apiKey: string;
      setupFrame: string;
      setupTimeoutMs: number;
    },
    binding: SessionBinding,
  ): string | null {
    if (this.disposed) {
      const msg = maskSecretValue("Gemini live worker exited: plugin disposed", params.apiKey);
      binding.onFailure(new AiServiceFailure("service_unavailable", "gemini_live_worker_exit", msg));
      return null;
    }
    const ensured = this.ensureWorker();
    if (ensured.worker === null) {
      const reason = ensured.error ?? "worker failed to start";
      const msg = maskSecretValue(`Gemini live worker exited: ${reason}`, params.apiKey);
      binding.onFailure(new AiServiceFailure("service_unavailable", "gemini_live_worker_exit", msg));
      return null;
    }
    const w = ensured.worker;
    const sessionId = `s${++this.nextSessionId}`;
    this.sessions.set(sessionId, binding);
    const openMsg: WorkerInbound = {
      type: "open",
      sessionId,
      url: params.url,
      apiKey: params.apiKey,
      setupFrame: params.setupFrame,
      setupTimeoutMs: params.setupTimeoutMs,
    };
    try {
      w.postMessage(openMsg);
    } catch (e) {
      this.handleWorkerCrash(w, e instanceof Error ? e.message : String(e), true);
      return null;
    }
    return sessionId;
  }

  /** @internal Передать скопированный ArrayBuffer чанка PCM с transfer. */
  postPush(sessionId: string, pcm: ArrayBuffer): void {
    const w = this.worker;
    if (w === null || !this.sessions.has(sessionId)) return;
    const msg: WorkerInbound = { type: "push", sessionId, pcm };
    try {
      w.postMessage(msg, [pcm]);
    } catch (e) {
      this.handleWorkerCrash(w, e instanceof Error ? e.message : String(e), true);
    }
  }

  /** @internal Сообщить воркеру о завершении аудиопотока. */
  postEnd(sessionId: string): void {
    const w = this.worker;
    if (w === null || !this.sessions.has(sessionId)) return;
    const msg: WorkerInbound = { type: "end", sessionId };
    try {
      w.postMessage(msg);
    } catch (e) {
      this.handleWorkerCrash(w, e instanceof Error ? e.message : String(e), true);
    }
  }

  /** @internal Немедленно забыть сессию на хосте и послать cancel воркеру. */
  cancelSession(sessionId: string): void {
    this.sessions.delete(sessionId);
    const w = this.worker;
    if (w === null) return;
    const msg: WorkerInbound = { type: "cancel", sessionId };
    try {
      w.postMessage(msg);
    } catch {
      // воркер уже мёртв
    }
  }

  private ensureWorker(): { worker: Worker | null; error?: string } {
    if (this.disposed) return { worker: null, error: "plugin disposed" };
    if (this.worker !== null) return { worker: this.worker };
    let w: Worker;
    try {
      w = new Worker(this.source, { eval: true });
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      this.log(`live-worker: start failed (${maskKeyParam(reason)})`);
      return { worker: null, error: reason };
    }
    w.unref();
    this.worker = w;
    this.log("live-worker: started");
    w.on("message", (msg: WorkerOutbound) => {
      if (this.worker !== w) return;
      this.handleWorkerMessage(msg);
    });
    w.on("error", (err: Error) => {
      this.handleWorkerCrash(w, err instanceof Error ? err.message : String(err), true);
    });
    w.on("messageerror", (err: Error) => {
      const detail = err instanceof Error ? err.message : String(err);
      this.handleWorkerCrash(w, `messageerror: ${detail}`, true);
    });
    w.on("exit", (code: number) => {
      this.handleWorkerCrash(w, `exit code ${code}`, false);
    });
    return { worker: w };
  }

  private handleWorkerMessage(msg: WorkerOutbound): void {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "log") {
      if (msg.sessionId === null) {
        this.log(maskKeyParam(msg.message));
        return;
      }
      const s = this.sessions.get(msg.sessionId);
      if (s !== undefined) {
        s.onLog(maskSecretValue(msg.message, s.apiKey));
      }
      return;
    }
    const s = this.sessions.get(msg.sessionId);
    if (s === undefined) return;
    if (msg.type === "setupComplete") {
      s.onSetupComplete();
      return;
    }
    if (msg.type === "interim") {
      s.onInterim(msg.text);
      return;
    }
    if (msg.type === "endResolve") {
      this.sessions.delete(msg.sessionId);
      s.onEndResolve(msg.text);
      return;
    }
    if (msg.type === "failure") {
      this.sessions.delete(msg.sessionId);
      const safeMessage = maskSecretValue(msg.message, s.apiKey);
      const code: FailureCode = msg.code ?? classifyGeminiError(safeMessage);
      s.onFailure(new AiServiceFailure(code, msg.detailCode, safeMessage));
    }
  }

  private handleWorkerCrash(w: Worker, reason: string, shouldTerminate: boolean): void {
    // Строгая привязка к экземпляру (§4.3в п. 2): события старого воркера игнорируются.
    if (this.worker !== w) return;
    // Порядок строгий: отвязка и снимок реестра → terminate (на error/messageerror) → onFailure.
    this.worker = null;
    const active = [...this.sessions.values()];
    this.sessions.clear();
    if (shouldTerminate) {
      void w.terminate().catch(() => {});
    }
    let safeReason = maskKeyParam(reason);
    for (const s of active) {
      safeReason = maskSecretValue(safeReason, s.apiKey);
    }
    this.log(`live-worker: exited (${safeReason}), failing ${active.length} session(s)`);
    for (const s of active) {
      const msg = maskSecretValue(`Gemini live worker exited: ${safeReason}`, s.apiKey);
      s.onFailure(new AiServiceFailure("service_unavailable", "gemini_live_worker_exit", msg));
    }
  }
}

export interface WorkerLiveGeminiSessionOptions
  extends Omit<LiveGeminiSessionOptions, "wsFactory"> {
  host: LiveSessionWorkerHost;
  /** Переопределение WS-адреса (по умолчанию `socketUrl(apiKey)`; только для тестов). */
  wsUrl?: string;
}

/**
 * Потоковая Gemini-сессия поверх `LiveSessionWorkerHost` с внешней семантикой
 * `LiveGeminiSession` (`LiveVoiceSessionLike`, §4.3в).
 */
export class WorkerLiveGeminiSession implements LiveVoiceSessionLike {
  private readonly options: WorkerLiveGeminiSessionOptions;
  private sessionId: string | null = null;
  private opened = false;
  private endRequested = false;
  private settled = false;
  private preOpenPending: Buffer[] = [];
  private endPromise: Promise<string> | null = null;
  private endResolve: ((text: string) => void) | null = null;
  private endReject: ((failure: AiServiceFailure) => void) | null = null;
  private terminalFailure: AiServiceFailure | null = null;

  constructor(options: WorkerLiveGeminiSessionOptions) {
    this.options = options;
  }

  private get log(): (message: string) => void {
    return this.options.log ?? (() => {});
  }

  /** Открыть сессию в воркере. Идемпотентно. */
  open(): void {
    if (this.opened || this.settled) return;
    this.opened = true;
    const url = this.options.wsUrl ?? socketUrl(this.options.apiKey);
    const setupFrame = setupMessage({
      model: this.options.model,
      vocabularyTerms: this.options.vocabulary,
      languageCodes: this.options.language === null ? null : [this.options.language],
      mode: this.options.transcriptionMode,
    });
    const setupTimeoutMs = this.options.setupTimeoutMs ?? DEFAULT_SETUP_TIMEOUT_MS;
    const sid = this.options.host.openSession(
      {
        url,
        apiKey: this.options.apiKey,
        setupFrame,
        setupTimeoutMs,
      },
      {
        apiKey: this.options.apiKey,
        onSetupComplete: () => {
          if (!this.settled) this.options.onSetupComplete?.();
        },
        onInterim: (text) => {
          if (!this.settled) this.options.onInterim?.(text);
        },
        onEndResolve: (text) => {
          this.resolveLocally(text);
        },
        onFailure: (failure) => {
          this.failLocally(failure);
        },
        onLog: (message) => {
          this.log(maskSecretValue(message, this.options.apiKey));
        },
      },
    );
    if (sid === null || this.settled) {
      this.preOpenPending = [];
      return;
    }
    this.sessionId = sid;
    if (this.preOpenPending.length > 0) {
      const queued = this.preOpenPending;
      this.preOpenPending = [];
      for (const chunk of queued) {
        this.sendChunk(chunk);
        if (this.settled) return;
      }
    }
  }

  /** Очередной чанк PCM16 16 кГц; после `end` или завершения игнорируется. */
  push(chunk: Buffer): void {
    if (this.settled || this.endRequested) return;
    if (!this.opened) {
      this.preOpenPending.push(Buffer.from(chunk));
      return;
    }
    this.sendChunk(chunk);
  }

  /** Завершить аудиопоток и дождаться финала (§4.4). Идемпотентно, легально до `open()`. */
  end(): Promise<string> {
    if (this.endPromise !== null) return this.endPromise;
    this.endPromise = new Promise<string>((resolve, reject) => {
      this.endResolve = resolve;
      this.endReject = reject;
    });
    this.endRequested = true;
    if (this.settled) {
      this.endReject?.(
        this.terminalFailure ??
          new AiServiceFailure(
            "service_unavailable",
            "gemini_live_socket",
            "Gemini live session ended before stream end",
          ),
      );
      return this.endPromise;
    }
    this.open();
    if (!this.settled && this.sessionId !== null) {
      this.options.host.postEnd(this.sessionId);
    }
    return this.endPromise;
  }

  /** Отмена: синхронно отклоняет ожидающий `end()` и шлёт `cancel` воркеру. */
  cancel(): void {
    if (this.settled) return;
    this.settled = true;
    this.preOpenPending = [];
    const sid = this.sessionId;
    this.sessionId = null;
    if (sid !== null) {
      this.options.host.cancelSession(sid);
    }
    this.endReject?.(
      new AiServiceFailure(
        "request_failed",
        "live_session_cancelled",
        "Live dictation session was cancelled",
      ),
    );
  }

  private sendChunk(chunk: Buffer): void {
    if (this.settled || this.sessionId === null) return;
    // Копия ровно байт чанка (без чужих байт из Buffer pool), передаётся transfer'ом.
    const copy = new Uint8Array(chunk.byteLength);
    copy.set(chunk);
    this.options.host.postPush(this.sessionId, copy.buffer);
  }

  private resolveLocally(text: string): void {
    if (this.settled) return;
    this.settled = true;
    this.sessionId = null;
    this.preOpenPending = [];
    this.endResolve?.(text);
  }

  private failLocally(failure: AiServiceFailure): void {
    if (this.settled) return;
    this.settled = true;
    this.sessionId = null;
    this.preOpenPending = [];
    const safeMessage = maskSecretValue(failure.message, this.options.apiKey);
    const safeFailure =
      safeMessage === failure.message
        ? failure
        : new AiServiceFailure(failure.code, failure.detailCode, safeMessage);
    this.terminalFailure = safeFailure;
    this.options.onFailure?.(safeFailure);
    this.endReject?.(safeFailure);
  }
}

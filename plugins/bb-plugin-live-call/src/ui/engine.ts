/**
 * Движок звонка в браузере: WebSocket в BB, микрофон 16 кГц, плеер 24 кГц и
 * состояние для интерфейса. Без DOM-разметки: вид рисует React (CallOverlay).
 *
 * Аудио перенесено из прежнего call-ui.ts без изменения поведения — оно
 * проверено живыми звонками: прореживание 16 кГц, один AudioContext на захват
 * и воспроизведение (опорный сигнал AEC), курсор плеера без наложений,
 * playback_drained по доигрыванию хода, обход iPhone-микрофона по умолчанию.
 * Браузер не ходит к Google: только WS в BB (ADR-0005).
 */
import { FRAME_PLAYBACK, packFrame, type ServerFrame } from "../contract.js";
import { rpc, type CallTokenResult } from "./rpc.js";

const CALL_WS_PATH = "/api/v1/plugins/live-call/http/call";
const MIC_PREF_KEY = "lc-mic-id";
const FEED_LIMIT = 200;
const isIphoneMic = (label: string) => /iphone|continuity/i.test(label);

export type CallMode = "normal" | "extended";
export type OrbState =
  | "connecting"
  | "listening"
  | "thinking"
  | "speaking"
  | "working"
  | "reconnecting"
  | "muted"
  | "ended";
export type ActionStatus = "running" | "done" | "failed" | "cancelled";
export type ConfirmClass = "C" | "P" | "L";

export type FeedItem =
  | { kind: "line"; id: string; role: "owner" | "agent"; text: string; final: boolean }
  | { kind: "action"; id: string; tool: string; cls: "R" | ConfirmClass; status: ActionStatus; summary: string; threadId?: string }
  | { kind: "event"; id: string; eventKind: "thread.idle" | "thread.failed" | "interaction.pending"; threadId: string; summary: string }
  | { kind: "notice"; id: string; tone: "info" | "warn" | "error"; text: string; action?: "to-normal" }
  | { kind: "divider"; id: string; text: string };

export interface Confirmation {
  id: string;
  cls: ConfirmClass;
  tool: string;
  summary: string;
  word: string;
  expiresAt: number;
  phase: "asking" | "listening";
}

export interface CallView {
  phase: "idle" | "connecting" | "live" | "ended" | "failed";
  orb: OrbState;
  stateDetail: string | null;
  mode: CallMode;
  switching: boolean;
  muted: boolean;
  startedAt: number | null;
  endedAt: number | null;
  callId: string | null;
  threadId: string | null;
  targetThreadId: string | null;
  targetProjectId: string | null;
  /** §12.13: предмет звонка по сообщению — только в стартовых hello (с threadId); в {resume} не передаётся. */
  targetMessageSeq: number | null;
  targetSelectedText: string | null;
  keys: { active: number; of: number } | null;
  feed: FeedItem[];
  confirmation: Confirmation | null;
  mics: Array<{ id: string; label: string }>;
  micId: string | null;
  micWarning: string | null;
  error: { code: string; message: string } | null;
  endReason: string | null;
  /** Растёт на каждую просьбу развернуть док (кнопка 📞 во время звонка, подтверждение). */
  expandSignal: number;
  /** Уведомление поверх UI (например, когда звонок для проекта не настроен) */
  overlayNotice: string | null;
  /** Выбор проекта для звонка */
  projectPicker: { projects: Array<{ projectId: string; title: string }> } | null;
}

const IDLE: CallView = {
  phase: "idle",
  orb: "connecting",
  stateDetail: null,
  mode: "normal",
  switching: false,
  muted: false,
  startedAt: null,
  endedAt: null,
  callId: null,
  threadId: null,
  targetThreadId: null,
  targetProjectId: null,
  targetMessageSeq: null,
  targetSelectedText: null,
  keys: null,
  feed: [],
  confirmation: null,
  mics: [],
  micId: null,
  micWarning: null,
  error: null,
  endReason: null,
  expandSignal: 0,
  overlayNotice: null,
  projectPicker: null,
};

const WORKLET_SOURCE = `
class LiveCallCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    // Прореживание input rate -> 16 кГц с антиалиасинг-усреднением по окну ratio (FIR boxcar).
    this.ratio = sampleRate / 16000;
    this.buffer = new Float32Array(2048);
    this.filled = 0;
    this.pos = 0;
    this.acc = 0;
    this.accCount = 0;
  }
  process(inputs) {
    const input = inputs[0];
    if (!input || input.length === 0) return true;
    const ch = input[0];
    for (let i = 0; i < ch.length; i++) {
      this.acc += ch[i];
      this.accCount += 1;
      this.pos += 1;
      if (this.pos >= this.ratio) {
        this.pos -= this.ratio;
        const sample = this.accCount > 0 ? this.acc / this.accCount : ch[i];
        this.acc = 0;
        this.accCount = 0;
        if (this.filled < this.buffer.length) this.buffer[this.filled++] = sample;
      }
      if (this.filled === this.buffer.length) {
        this.port.postMessage(this.buffer.slice(0, this.filled));
        this.filled = 0;
      }
    }
    return true;
  }
}

class LiveCallPlayback extends AudioWorkletProcessor {
  constructor() {
    super();
    // Единый кольцевой буфер 24 кГц (180 с): обходит баг Chromium 152 (Electron BB 0.50),
    // где нарезка на отдельные AudioBufferSourceNode зацикливает 128-сэмпловый блок в 8-битный писк.
    this.cap = 24000 * 180;
    this.buf = new Float32Array(this.cap);
    this.r = 0;
    this.w = 0;
    this.count = 0;
    this.frac = 0;
    this.step = 24000 / sampleRate;
    this.prebuffer = 1920; // 80 мс при 24 кГц — запас под джиттер двух WS-плеч
    this.playing = false;
    this.lastOut = 0;
    this.fadeSamples = Math.max(1, Math.round(sampleRate * 0.003)); // 3 мс микро-фейд без щелчков
    this.fadeInLeft = 0;
    this.fadeOutLeft = 0;
    this.fadeOutStart = 0;
    this.turns = [];
    this.reportTick = 0;
    this.reportEvery = Math.max(128, Math.round(sampleRate * 0.04));

    this.port.onmessage = (ev) => {
      const m = ev.data;
      if (!m || typeof m !== "object") return;
      if (m.type === "flush") {
        if (Math.abs(this.lastOut) > 0.0005) {
          this.fadeOutStart = this.lastOut;
          this.fadeOutLeft = this.fadeSamples;
        }
        this.r = 0;
        this.w = 0;
        this.count = 0;
        this.frac = 0;
        this.playing = false;
        this.turns = [];
        return;
      }
      if (m.type === "eof") {
        const seq = m.turnSeq;
        let hit = null;
        for (let i = this.turns.length - 1; i >= 0; i--) {
          if (this.turns[i].seq === seq) {
            hit = this.turns[i];
            break;
          }
        }
        if (!hit) {
          this.port.postMessage({ type: "drained", turnSeq: seq, playedSamples: 0 });
          return;
        }
        hit.eof = true;
        this.drainFinishedTurns();
        return;
      }
      if (m.type === "chunk" && m.samples instanceof Float32Array) {
        const src = m.samples;
        const len = src.length;
        if (len === 0 || len > this.cap) return;
        if (this.count + len > this.cap) {
          const drop = this.count + len - this.cap;
          this.r = (this.r + drop) % this.cap;
          this.count -= drop;
          this.advanceTurnSamples(drop);
        }
        const w = this.w;
        const first = Math.min(len, this.cap - w);
        this.buf.set(src.subarray(0, first), w);
        if (first < len) this.buf.set(src.subarray(first), 0);
        this.w = (w + len) % this.cap;
        this.count += len;

        const last = this.turns.length > 0 ? this.turns[this.turns.length - 1] : null;
        if (last && last.seq === m.turnSeq && !last.eof) {
          last.remaining += len;
        } else {
          for (let i = 0; i < this.turns.length; i++) {
            if (this.turns[i].seq !== m.turnSeq) this.turns[i].eof = true;
          }
          this.turns.push({ seq: m.turnSeq, remaining: len, played: 0, eof: false });
          this.drainFinishedTurns();
        }
      }
    };
  }

  drainFinishedTurns() {
    while (this.turns.length > 0 && this.turns[0].remaining <= 0 && this.turns[0].eof) {
      const done = this.turns.shift();
      this.port.postMessage({ type: "drained", turnSeq: done.seq, playedSamples: done.played });
    }
  }

  advanceTurnSamples(n) {
    let left = n;
    while (left > 0 && this.turns.length > 0) {
      const t = this.turns[0];
      const take = Math.min(left, Math.max(0, t.remaining));
      t.remaining -= take;
      t.played += take;
      left -= take;
      if (t.remaining <= 0) {
        if (t.eof) {
          this.turns.shift();
          this.port.postMessage({ type: "drained", turnSeq: t.seq, playedSamples: t.played });
        } else if (this.turns.length > 1) {
          this.turns.shift();
        } else {
          break;
        }
      }
    }
  }

  process(_inputs, outputs) {
    const out = outputs[0] && outputs[0][0];
    if (!out) return true;

    if (!this.playing && this.count > 0) {
      const hasCompleteTurn = this.turns.some((t) => t.eof);
      if (this.count >= this.prebuffer || hasCompleteTurn) {
        this.playing = true;
        this.fadeInLeft = this.fadeSamples;
      }
    }

    for (let i = 0; i < out.length; i++) {
      if (this.fadeOutLeft > 0) {
        const g = this.fadeOutLeft / this.fadeSamples;
        this.fadeOutLeft -= 1;
        out[i] = this.fadeOutStart * g;
        this.lastOut = out[i];
        continue;
      }
      if (!this.playing || this.count === 0) {
        if (this.playing && this.count === 0) {
          this.playing = false;
          this.frac = 0;
          this.drainFinishedTurns();
          if (Math.abs(this.lastOut) > 0.0005) {
            this.fadeOutStart = this.lastOut;
            this.fadeOutLeft = this.fadeSamples;
            const g = this.fadeOutLeft / this.fadeSamples;
            this.fadeOutLeft -= 1;
            out[i] = this.fadeOutStart * g;
            this.lastOut = out[i];
            continue;
          }
        }
        out[i] = 0;
        this.lastOut = 0;
        continue;
      }

      const s0 = this.buf[this.r];
      const s1 = this.count > 1 ? this.buf[(this.r + 1) % this.cap] : s0;
      let val = s0 + (s1 - s0) * this.frac;
      if (this.fadeInLeft > 0) {
        const g = 1 - this.fadeInLeft / this.fadeSamples;
        this.fadeInLeft -= 1;
        val *= g;
      }
      out[i] = val;
      this.lastOut = val;

      this.frac += this.step;
      let consumed = 0;
      while (this.frac >= 1 && this.count > 0) {
        this.frac -= 1;
        this.r = (this.r + 1) % this.cap;
        this.count -= 1;
        consumed += 1;
      }
      if (consumed > 0) this.advanceTurnSamples(consumed);
    }

    this.reportTick += out.length;
    if (this.reportTick >= this.reportEvery) {
      this.reportTick = 0;
      if (this.turns.length > 0) {
        this.port.postMessage({
          type: "pos",
          turnSeq: this.turns[0].seq,
          playedSamples: this.turns[0].played,
        });
      }
    }
    return true;
  }
}

registerProcessor("live-call-capture", LiveCallCapture);
registerProcessor("live-call-playback", LiveCallPlayback);
`;

export interface PlaybackWorkletPortLike {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  onmessage: ((ev: MessageEvent) => void) | null;
}

export interface PlaybackWorkletNodeLike {
  readonly port: PlaybackWorkletPortLike;
  disconnect(): void;
}

/**
 * Плеер: в основном режиме работает через один непрерывный AudioWorkletNode с кольцевым
 * буфером (без AudioBufferSourceNode и без 8-битных зацикливаний Chromium 152).
 * Запасной путь без worklet сохранён для старых WebView и модульных тестов.
 */
export class TurnPlayer {
  private pending: Array<{ turnSeq: number; buffer: AudioBuffer }> = [];
  private sources: Array<{ turnSeq: number; source: AudioBufferSourceNode; startedAt: number }> = [];
  private activeWorkletTurns: number[] = [];
  private workletPlayedMs = new Map<number, number>();
  private workletLastUpdateAt = new Map<number, number>();
  private eofTurns = new Set<number>();
  private lastTurnSeq: number | null = null;
  private drainedSent = new Set<number>();
  private nextStart = 0;
  /**
   * Ход → время старта ПЕРВОГО его буфера, полная длительность и сколько реально
   * прозвучало (заполняется при interrupted) — для кадра speech_start (§7.2.1).
   */
  private turnPos = new Map<number, { startedAt: number; totalMs: number; playedMs?: number }>();

  constructor(
    private ctx: AudioContext,
    private drained: (turnSeq: number) => void,
    private stopped?: (turnSeq: number, playedMs: number) => void,
    private worklet?: PlaybackWorkletNodeLike | null,
  ) {
    if (this.worklet) {
      this.worklet.port.onmessage = (ev: MessageEvent) => {
        const m = ev.data as { type?: string; turnSeq?: number; playedSamples?: number } | null;
        if (!m || typeof m !== "object" || typeof m.turnSeq !== "number") return;
        if (m.type === "pos" && typeof m.playedSamples === "number") {
          this.workletPlayedMs.set(m.turnSeq, (m.playedSamples / 24000) * 1000);
          this.workletLastUpdateAt.set(m.turnSeq, this.ctx.currentTime);
        } else if (m.type === "drained") {
          if (typeof m.playedSamples === "number") {
            this.workletPlayedMs.set(m.turnSeq, (m.playedSamples / 24000) * 1000);
          }
          this.activeWorkletTurns = this.activeWorkletTurns.filter((s) => s !== m.turnSeq);
          if (!this.drainedSent.has(m.turnSeq)) {
            this.drainedSent.add(m.turnSeq);
            this.drained(m.turnSeq);
          }
        }
      };
    }
  }

  enqueue(turnSeq: number, pcm: Uint8Array) {
    if (pcm.length === 0) {
      this.eofTurns.add(turnSeq);
      if (this.worklet) {
        this.worklet.port.postMessage({ type: "eof", turnSeq });
      } else {
        this.maybeDrain(turnSeq);
      }
      return;
    }
    if (this.lastTurnSeq !== null && this.lastTurnSeq !== turnSeq) {
      this.eofTurns.add(this.lastTurnSeq);
    }
    this.lastTurnSeq = turnSeq;
    const sampleCount = pcm.length >> 1;
    if (sampleCount === 0) return;
    const view = new DataView(pcm.buffer, pcm.byteOffset, sampleCount * 2);

    if (this.worklet) {
      const f32 = new Float32Array(sampleCount);
      for (let i = 0; i < sampleCount; i++) {
        f32[i] = view.getInt16(i * 2, true) / 32768;
      }
      const now = this.ctx.currentTime;
      const lead = now >= this.nextStart ? 0.08 : 0;
      const start = Math.max(now + lead, this.nextStart);
      const dur = sampleCount / 24000;
      this.nextStart = start + dur;
      const pos = this.turnPos.get(turnSeq) ?? { startedAt: start, totalMs: 0 };
      pos.totalMs += dur * 1000;
      this.turnPos.set(turnSeq, pos);
      if (!this.activeWorkletTurns.includes(turnSeq)) {
        this.activeWorkletTurns.push(turnSeq);
      }
      this.worklet.port.postMessage({ type: "chunk", turnSeq, samples: f32 }, [f32.buffer]);
      return;
    }

    const buffer = this.ctx.createBuffer(1, sampleCount, 24000);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < sampleCount; i++) data[i] = view.getInt16(i * 2, true) / 32768;
    this.pending.push({ turnSeq, buffer });
    this.schedule();
  }

  private schedule() {
    while (this.pending.length > 0) {
      const item = this.pending.shift()!;
      const source = this.ctx.createBufferSource();
      source.buffer = item.buffer;
      source.connect(this.ctx.destination);
      const start = Math.max(this.ctx.currentTime + 0.015, this.nextStart);
      this.nextStart = start + item.buffer.duration;
      const pos = this.turnPos.get(item.turnSeq) ?? { startedAt: start, totalMs: 0 };
      pos.totalMs += item.buffer.duration * 1000;
      this.turnPos.set(item.turnSeq, pos);
      source.onended = () => {
        this.sources = this.sources.filter((p) => p.source !== source);
        if (this.lastTurnSeq !== null) this.maybeDrain(item.turnSeq);
      };
      this.sources.push({ turnSeq: item.turnSeq, source, startedAt: start });
      source.start(start);
    }
  }

  private maybeDrain(turnSeq: number) {
    if (!this.eofTurns.has(turnSeq)) return;
    if (this.pending.some((p) => p.turnSeq === turnSeq) || this.sources.some((s) => s.turnSeq === turnSeq)) return;
    if (this.drainedSent.has(turnSeq)) return;
    this.drainedSent.add(turnSeq);
    this.drained(turnSeq);
  }

  private currentPlayedMs(seq: number, now: number): number {
    const pos = this.turnPos.get(seq);
    if (!pos) return 0;
    if (pos.playedMs !== undefined) return pos.playedMs;
    const fromWorklet = this.workletPlayedMs.get(seq);
    if (fromWorklet !== undefined) {
      const updatedAt = this.workletLastUpdateAt.get(seq) ?? now;
      const extra = Math.max(0, Math.min(50, (now - updatedAt) * 1000));
      return Math.min(fromWorklet + extra, pos.totalMs);
    }
    return Math.min(Math.max(0, now - pos.startedAt) * 1000, pos.totalMs);
  }

  isPlaying(): boolean {
    if (this.worklet) {
      return this.activeWorkletTurns.length > 0 && this.ctx.currentTime < this.nextStart + 0.05;
    }
    return this.sources.length > 0 || this.pending.length > 0;
  }

  dispose() {
    if (this.worklet) {
      try {
        this.worklet.port.onmessage = null;
        this.worklet.disconnect();
      } catch {
        // уже отключён
      }
      this.worklet = null;
    }
  }

  interrupted() {
    const now = this.ctx.currentTime;
    if (this.worklet) {
      this.worklet.port.postMessage({ type: "flush" });
    }
    for (const p of this.sources) {
      try {
        p.source.stop();
      } catch {
        // источник уже закончился
      }
    }
    // Прерванный ход не «доигран»: фиксируем реально прозвучавшие мс каждого
    // оборванного хода и шлём playback_stopped (§7.2.1). Повторный interrupted
    // уже остановленного хода (стрей кадр, смена режима, реконнект) playedMs
    // не раздувает и кадр не шлёт.
    const finished = new Set<number>([
      ...this.activeWorkletTurns,
      ...this.sources.map((s) => s.turnSeq),
      ...this.pending.map((p) => p.turnSeq),
    ]);
    for (const seq of finished) {
      const pos = this.turnPos.get(seq);
      if (!pos || pos.playedMs !== undefined) continue;
      pos.playedMs = this.currentPlayedMs(seq, now);
      this.stopped?.(seq, Math.round(pos.playedMs));
      // Оборванный ход уже отчитался playback_stopped: отложенный onended
      // остановленного буфера не должен слать ложный playback_drained.
      this.drainedSent.add(seq);
    }
    this.activeWorkletTurns = [];
    this.sources = [];
    this.pending = [];
    this.nextStart = this.ctx.currentTime;
  }

  /**
   * Позиция проигрывания для speech_start (§7.2.1): ход, чей звук играет или
   * доигран последним, и сколько его миллисекунд реально прозвучало. Отсчёт — от
   * первого буфера хода (ход — много буферов), а не от текущего.
   */
  playbackPosition(): { turnSeq: number; playedMs: number } | null {
    const now = this.ctx.currentTime;
    if (this.worklet && this.activeWorkletTurns.length > 0) {
      const seq = this.activeWorkletTurns[0];
      return { turnSeq: seq, playedMs: this.currentPlayedMs(seq, now) };
    }
    const cur = this.sources[0];
    if (cur) {
      return { turnSeq: cur.turnSeq, playedMs: this.currentPlayedMs(cur.turnSeq, now) };
    }
    if (this.lastTurnSeq !== null) {
      const pos = this.turnPos.get(this.lastTurnSeq);
      return { turnSeq: this.lastTurnSeq, playedMs: pos ? (pos.playedMs ?? pos.totalMs) : 0 };
    }
    return null;
  }
}

type Listener = () => void;

/** Уровень микрофона отдельно: обновляется ~10 раз в секунду и не перерисовывает весь док. */
class LevelStore {
  private value = 0;
  private listeners = new Set<Listener>();
  private lastEmit = 0;
  subscribe = (fn: Listener) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  get = () => this.value;
  set(v: number) {
    const now = performance.now();
    if (now - this.lastEmit < 90 && Math.abs(v - this.value) < 0.15) return;
    this.lastEmit = now;
    this.value = v;
    for (const fn of this.listeners) fn();
  }
}

export class CallEngine {
  private view: CallView = IDLE;
  private listeners = new Set<Listener>();
  readonly level = new LevelStore();

  private sock: WebSocket | null = null;
  private stream: MediaStream | null = null;
  private ctx: AudioContext | null = null;
  private worklet: AudioWorkletNode | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private player: TurnPlayer | null = null;
  private wakeLock: { release(): Promise<void> } | null = null;
  private seq = 0;
  private ownerHeard = false;

  subscribe = (fn: Listener) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  getSnapshot = () => this.view;

  private patch(next: Partial<CallView>) {
    this.view = { ...this.view, ...next };
    for (const fn of this.listeners) fn();
  }

  private push(item: FeedItem) {
    // Одинаковое предупреждение среди последних строк — не повторяем (было: четыре
    // «микрофон почти молчит» подряд).
    if (item.kind === "notice" && this.view.feed.slice(-6).some((f) => f.kind === "notice" && f.text === item.text)) return;
    const feed = [...this.view.feed, item];
    this.patch({ feed: feed.length > FEED_LIMIT ? feed.slice(feed.length - FEED_LIMIT) : feed });
  }

  private nextId(prefix: string) {
    this.seq += 1;
    return `${prefix}-${this.seq}`;
  }

  private send(frame: object) {
    if (this.sock?.readyState === WebSocket.OPEN) this.sock.send(JSON.stringify(frame));
  }

  /**
   * §7.2.1: неотправленные playback_stopped — обрыв WS рвёт сокет раньше кадров.
   * Живут до hello { resume } и досылаются первыми; новый звонок их не получает.
   */
  private stoppedOutbox: Array<{ turnSeq: number; playedMs: number }> = [];

  private sendPlaybackStopped(turnSeq: number, playedMs: number) {
    this.stoppedOutbox.push({ turnSeq, playedMs });
    this.flushStoppedOutbox();
  }

  private flushStoppedOutbox() {
    if (this.stoppedOutbox.length === 0 || this.sock?.readyState !== WebSocket.OPEN) return;
    const frames = this.stoppedOutbox;
    this.stoppedOutbox = [];
    for (const f of frames) this.send({ type: "playback_stopped", turnSeq: f.turnSeq, playedMs: f.playedMs });
  }

  isActive() {
    return this.view.phase === "connecting" || this.view.phase === "live";
  }

  requestExpand() {
    this.patch({ expandSignal: this.view.expandSignal + 1 });
  }

  start(opts?: CallMode | { mode?: CallMode; threadId?: string; projectId?: string; messageSeq?: number; selectedText?: string }) {
    if (this.isActive()) {
      this.requestExpand();
      return;
    }
    const mode = typeof opts === "string" ? opts : opts?.mode;
    const threadId = typeof opts === "object" ? opts?.threadId : undefined;
    const projectId = typeof opts === "object" ? opts?.projectId : undefined;
    const messageSeq = typeof opts === "object" ? opts?.messageSeq : undefined;
    // §12.13: клиент режет выделение до 4000 и не шлёт пустым — иначе hello упадёт на проверке.
    const selected = typeof opts === "object" && opts.selectedText ? opts.selectedText.slice(0, 4000) : undefined;
    const selectedText = selected && selected.length > 0 ? selected : undefined;
    this.releaseAudio();
    this.ownerHeard = false;
    this.endRequested = false;
    this.unauthorizedRetried = false;
    this.view = {
      ...IDLE,
      phase: "connecting",
      orb: "connecting",
      targetThreadId: threadId ?? null,
      targetProjectId: projectId ?? null,
      targetMessageSeq: messageSeq ?? null,
      targetSelectedText: selectedText ?? null,
      expandSignal: this.view.expandSignal + 1,
    };
    this.patch({});
    // iOS WebKit (Safari и приложение BB): звук живёт, только если AudioContext
    // создан и запущен прямо в нажатии. Раньше он создавался после ответа сервера —
    // на айфоне оставался «спящим», микрофон и динамик молчали.
    this.unlockAudio();
    this.openSocket({
      ...(mode ? { mode } : {}),
      ...(threadId ? { threadId } : {}),
      ...(projectId ? { projectId } : {}),
      ...(messageSeq !== undefined ? { messageSeq } : {}),
      ...(selectedText ? { selectedText } : {}),
    });
  }

  private endRequested = false;
  /** Сервер ответил «звонка нет» на возврат (его перезапустили) — начать новый, не роняя владельца. */
  private restartPending = false;
  private reconnectTries = 0;
  private liveSince = 0;
  private unauthorizedRetried = false;

  /** Сокет звонка: первый вход ({mode, projectId, threadId}) или возврат после обрыва ({resume: callId}). */
  private openSocket(hello: { mode?: CallMode; resume?: string; threadId?: string; projectId?: string; messageSeq?: number; selectedText?: string }) {
    if (!hello.resume) this.stoppedOutbox = [];
    const wsProto = location.protocol === "https:" ? "wss:" : "ws:";
    const sock = new WebSocket(`${wsProto}//${location.host}${CALL_WS_PATH}`);
    sock.binaryType = "arraybuffer";
    this.sock = sock;
    let opened = false;
    const openTimer = setTimeout(() => {
      if (opened || this.sock !== sock) return;
      this.diag("ws_open_timeout", `12 с без открытия; host=${location.host}; resume=${hello.resume ?? "-"}`);
      if (!hello.resume) this.patch({ error: { code: "connect", message: "Сервер звонка не ответил за 12 с" } });
      sock.close();
    }, 12_000);
    sock.onopen = async () => {
      opened = true;
      clearTimeout(openTimer);
      let token: string | undefined;
      try {
        const tokenRes = await rpc<CallTokenResult>("callToken");
        if (tokenRes && typeof tokenRes.token === "string") {
          token = tokenRes.token;
        }
      } catch {
        // Сервер без поддержки callToken (или старая версия / ошибка)
      }
      if (this.sock !== sock) return;
      sock.send(JSON.stringify({ type: "hello", protocol: 1, ...(token ? { token } : {}), ...hello }));
      this.flushStoppedOutbox();
    };
    sock.onmessage = (ev: MessageEvent) => void this.onMessage(ev);
    sock.onerror = () => {
      if (this.view.phase === "connecting") {
        this.patch({ error: { code: "connect", message: "Не удалось подключиться к серверу звонка" } });
      }
    };
    sock.onclose = (ev: CloseEvent) => {
      clearTimeout(openTimer);
      if (this.sock !== sock) return;
      this.sock = null;

      // §16.2: 4401 unauthorized — один раз перезапросить токен и повторить; не переподключаться в цикле
      if (ev.code === 4401) {
        this.diag("ws_closed_4401_unauthorized", `retried=${this.unauthorizedRetried}`);
        if (!this.unauthorizedRetried) {
          this.unauthorizedRetried = true;
          this.openSocket(hello);
          return;
        }
        this.releaseAudio();
        this.patch({
          phase: "failed",
          orb: "ended",
          error: { code: "unauthorized", message: "Не авторизован (ошибка токена звонка)" },
        });
        return;
      }

      if (this.view.phase === "connecting") {
        this.diag("ws_closed_before_ready", `code=${ev.code} reason=${ev.reason || "-"} opened=${opened}`);
        this.releaseAudio();
        this.patch({
          phase: "failed",
          orb: "ended",
          error: this.view.error ?? { code: "connect", message: "Соединение со звонком закрылось до начала" },
        });
        return;
      }
      if (this.view.phase !== "live") return;
      // Обрыв посреди звонка (мобильная сеть, Connect, свернули приложение): сервер
      // держит звонок 20 с — возвращаемся в тот же звонок, звук и лента не трогаются.
      // §7.2.1: сначала фиксируем остановку плеера — playback_stopped копятся в
      // очереди и досылаются после hello { resume }.
      this.player?.interrupted();
      const lived = Math.round((Date.now() - this.liveSince) / 1000);
      this.diag("ws_closed_live", `code=${ev.code} reason=${ev.reason || "-"} после ${lived} с; попытка ${this.reconnectTries + 1}`);
      if (this.restartPending && !this.endRequested) {
        this.restartPending = false;
        this.patch({ orb: "reconnecting", stateDetail: "сервер перезапустился — новый звонок" });
        this.openSocket({
          mode: this.view.mode,
          ...(this.view.targetProjectId ? { projectId: this.view.targetProjectId } : {}),
          ...(this.view.targetThreadId ? { threadId: this.view.targetThreadId } : {}),
          ...(this.view.targetMessageSeq !== null ? { messageSeq: this.view.targetMessageSeq } : {}),
          ...(this.view.targetSelectedText ? { selectedText: this.view.targetSelectedText } : {}),
        });
        return;
      }
      if (!this.endRequested && this.view.callId && this.reconnectTries < 5 && ev.code !== 4009) {
        this.reconnectTries += 1;
        this.patch({ orb: "reconnecting", stateDetail: "связь прервалась" });
        const callId = this.view.callId;
        setTimeout(() => {
          // §12.13: поля предмета — только в стартовых hello (с threadId). В hello возврата
          // ({resume}) их нет: предмет уже в сессии, а messageSeq без threadId — bad_hello.
          if (this.view.phase === "live" && !this.sock)
            this.openSocket({ resume: callId });
        }, Math.min(500 * 2 ** (this.reconnectTries - 1), 4000));
        return;
      }
      this.releaseAudio();
      this.patch({ phase: "ended", orb: "ended", endedAt: Date.now(), endReason: this.view.endReason ?? "connection", confirmation: null });
    };
  }

  end() {
    this.endRequested = true;
    if (this.sock?.readyState === WebSocket.OPEN) {
      // Нажатие видно сразу: голос замолкает, не дожидаясь кадра ended от сервера.
      // Если ended не пришёл за 3 с — завершаем у себя (приёмка 04.11: жали несколько раз).
      this.player?.interrupted();
      this.send({ type: "end" });
      const sock = this.sock;
      setTimeout(() => {
        if (this.sock !== sock || this.view.phase === "ended" || this.view.phase === "idle") return;
        sock.close();
        this.releaseAudio();
        this.patch({ phase: "ended", orb: "ended", endedAt: Date.now(), endReason: "owner", confirmation: null });
      }, 3000);
    } else if (this.view.phase === "connecting") {
      this.sock?.close();
      this.dismiss();
    }
  }

  dismiss() {
    this.sock?.close();
    this.sock = null;
    this.dismissNotice();
    this.closeProjectPicker();
    this.releaseAudio();
    this.view = { ...IDLE, expandSignal: this.view.expandSignal };
    this.patch({});
  }

  private noticeTimer: ReturnType<typeof setTimeout> | null = null;

  showNotice(message: string) {
    if (this.noticeTimer) clearTimeout(this.noticeTimer);
    this.patch({ overlayNotice: message, expandSignal: this.view.expandSignal + 1 });
    this.noticeTimer = setTimeout(() => {
      this.patch({ overlayNotice: null });
      this.noticeTimer = null;
    }, 6000);
  }

  dismissNotice() {
    if (this.noticeTimer) {
      clearTimeout(this.noticeTimer);
      this.noticeTimer = null;
    }
    this.patch({ overlayNotice: null });
  }

  openProjectPicker(projects: Array<{ projectId: string; title: string }>) {
    this.patch({ projectPicker: { projects }, expandSignal: this.view.expandSignal + 1 });
  }

  closeProjectPicker() {
    this.patch({ projectPicker: null });
  }

  selectProject(projectId: string) {
    this.closeProjectPicker();
    this.start({ projectId });
  }

  toggleMute() {
    const muted = !this.view.muted;
    this.patch({ muted, orb: muted ? "muted" : "listening" });
    this.send({ type: "mute", muted });
  }

  switchMode(mode: CallMode, source: "button" | "command" | "notice" = "button") {
    if (this.view.targetThreadId || mode === this.view.mode || this.view.switching || this.view.confirmation) return;
    const sinceReady = Date.now() - this.liveSince;
    // Источник каждого переключения — в журнал звонка: причина самопроизвольного
    // Extended (03.11) пока гипотеза, следующий звонок её подтвердит или опровергнет.
    this.diag("switch_mode_ui", `to=${mode} source=${source} msSinceReady=${sinceReady}`);
    // Старый голос замолкает сразу, а не доигрывает буфер поверх нового.
    this.player?.interrupted();
    this.patch({ switching: true });
    this.send({ type: "switch_mode", mode });
  }

  toggleMode() {
    if (this.view.targetThreadId) return;
    this.switchMode(this.view.mode === "normal" ? "extended" : "normal", "command");
  }

  confirm(id: string) {
    this.send({ type: "confirm", confirmationId: id, decision: "approve" });
  }

  cancel(id: string) {
    this.send({ type: "confirm", confirmationId: id, decision: "cancel" });
  }

  async selectMic(deviceId: string) {
    if (!this.ctx || !this.worklet || !deviceId) return;
    try {
      localStorage.setItem(MIC_PREF_KEY, deviceId);
      const next = await navigator.mediaDevices.getUserMedia({ audio: { ...this.micBase(), deviceId: { exact: deviceId } } });
      this.stream?.getTracks().forEach((t) => t.stop());
      this.stream = next;
      this.source?.disconnect();
      this.source = this.ctx.createMediaStreamSource(next);
      this.source.connect(this.worklet);
      this.patch({ micId: deviceId, micWarning: null });
    } catch (e) {
      this.patch({ micWarning: `Не удалось переключить микрофон: ${e instanceof Error ? e.message : String(e)}` });
    }
  }

  private micBase(): MediaTrackConstraints {
    return { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 };
  }

  private releaseAudio() {
    try {
      this.player?.dispose();
    } catch {
      // плеер уже освобождён
    }
    try {
      this.stream?.getTracks().forEach((t) => t.stop());
    } catch {
      // поток уже остановлен
    }
    try {
      void this.ctx?.close();
    } catch {
      // контекст уже закрыт
    }
    void this.wakeLock?.release().catch(() => {});
    this.stream = null;
    this.ctx = null;
    this.worklet = null;
    this.source = null;
    this.player = null;
    this.wakeLock = null;
    this.stoppedOutbox = [];
    this.level.set(0);
  }

  private async onMessage(ev: MessageEvent) {
    if (ev.data instanceof ArrayBuffer) {
      const view = new Uint8Array(ev.data);
      if (view[0] !== FRAME_PLAYBACK || view.length < 5) return;
      const turnSeq = new DataView(ev.data).getUint32(1, true);
      this.player?.enqueue(turnSeq, view.slice(5));
      return;
    }
    let frame: ServerFrame;
    try {
      frame = JSON.parse(String(ev.data)) as ServerFrame;
    } catch {
      return;
    }
    switch (frame.type) {
      case "ready": {
        const resumed = this.view.phase === "live" && this.view.callId === frame.callId;
        if (this.view.phase === "live" && !resumed) {
          // Новый звонок вместо потерянного: микрофон и плеер те же, контекст разговора новый.
          this.reconnectTries = 0;
          this.liveSince = Date.now();
          this.patch({ orb: "listening", stateDetail: null, mode: frame.mode, keys: frame.keys, callId: frame.callId, threadId: null });
          this.push({ kind: "divider", id: this.nextId("d"), text: "сервер перезапустился — новый звонок, прошлый разговор агент не помнит" });
          if (this.view.muted) this.send({ type: "mute", muted: true });
          break;
        }
        this.liveSince = Date.now();
        if (resumed) {
          // Возврат после обрыва: микрофон и плеер уже работают, лента та же.
          this.reconnectTries = 0;
          this.patch({ orb: this.view.muted ? "muted" : "listening", stateDetail: null, mode: frame.mode, keys: frame.keys });
          this.push({ kind: "notice", id: this.nextId("n"), tone: "info", text: "Связь восстановлена" });
          if (this.view.muted) this.send({ type: "mute", muted: true });
          break;
        }
        this.unauthorizedRetried = false;
        this.patch({
          phase: "live",
          orb: "listening",
          mode: frame.mode,
          callId: frame.callId,
          keys: frame.keys,
          targetThreadId: frame.targetThreadId ?? this.view.targetThreadId ?? null,
          targetProjectId: frame.targetProjectId ?? this.view.targetProjectId ?? null,
          startedAt: Date.now(),
        });
        await this.startAudio();
        break;
      }
      case "thread":
        this.patch({ threadId: frame.threadId });
        break;
      case "state":
        if (frame.state === "ended") this.patch({ orb: "ended" });
        else this.patch({ orb: this.view.muted ? "muted" : frame.state, stateDetail: frame.detail ?? null });
        break;
      case "transcript":
        this.onTranscript(frame.role, frame.text, frame.final);
        break;
      case "interrupted":
        this.player?.interrupted();
        break;
      case "action": {
        const feed = this.view.feed;
        const idx = feed.findIndex((f) => f.kind === "action" && f.id === frame.actionId);
        const item: FeedItem = {
          kind: "action",
          id: frame.actionId,
          tool: frame.tool,
          cls: frame.class,
          status: frame.status,
          summary: frame.summary,
          threadId: frame.threadId ?? (idx >= 0 ? (feed[idx] as { threadId?: string }).threadId : undefined),
        };
        if (idx >= 0) this.patch({ feed: [...feed.slice(0, idx), item, ...feed.slice(idx + 1)] });
        else this.push(item);
        break;
      }
      case "confirmation":
        this.patch({
          confirmation: {
            id: frame.confirmationId,
            cls: frame.class,
            tool: frame.tool,
            summary: frame.summary,
            word: frame.word,
            expiresAt: Date.parse(frame.expiresAt),
            phase: frame.phase,
          },
          expandSignal: this.view.expandSignal + 1,
        });
        break;
      case "confirmation_result": {
        if (this.view.confirmation?.id !== frame.confirmationId) break;
        if (frame.verdict === "hint") {
          this.patch({ confirmation: { ...this.view.confirmation, phase: "asking" } });
          break;
        }
        this.patch({ confirmation: null });
        if (frame.verdict === "expired") this.push({ kind: "notice", id: this.nextId("n"), tone: "info", text: "Не дождался ответа — отменил" });
        else if (frame.verdict === "cancelled" || frame.verdict === "not_confirmed") {
          this.push({ kind: "notice", id: this.nextId("n"), tone: "info", text: "Действие отменено" });
        }
        break;
      }
      case "event":
        this.push({ kind: "event", id: this.nextId("e"), eventKind: frame.kind, threadId: frame.threadId, summary: frame.summary });
        break;
      case "mode": {
        const wasSwitching = this.view.switching;
        this.patch({ mode: frame.mode, switching: frame.switching });
        if (wasSwitching && !frame.switching) {
          this.push({ kind: "divider", id: this.nextId("d"), text: `${frame.mode === "extended" ? "Extended" : "Быстрый"} с ${this.elapsedLabel()}` });
        }
        break;
      }
      case "key":
        this.patch({ keys: { active: frame.active, of: frame.of } });
        this.push({
          kind: "notice",
          id: this.nextId("n"),
          tone: "warn",
          text: frame.reason === "quota" ? "Основной ключ упёрся в лимит — перешёл на запасной" : "Основной ключ недоступен — перешёл на запасной",
        });
        break;
      case "warning":
        this.push({
          kind: "notice",
          id: this.nextId("n"),
          tone: "warn",
          text: frame.message,
          ...(frame.code === "extended_unavailable" && this.view.mode === "extended" ? { action: "to-normal" as const } : {}),
        });
        break;
      case "error":
        if (frame.code === "call_gone" && this.view.phase === "live") {
          this.restartPending = true;
          break;
        }
        if (this.view.phase === "connecting") this.patch({ error: { code: frame.code, message: frame.message } });
        else
          this.push({
            kind: "notice",
            id: this.nextId("n"),
            tone: "error",
            text: frame.message,
            ...(frame.code === "extended_unavailable" && this.view.mode === "extended" ? { action: "to-normal" as const } : {}),
          });
        if (frame.code === "pending_confirmation") this.patch({ switching: false });
        break;
      case "ended":
        this.patch({
          phase: "ended",
          orb: "ended",
          endedAt: Date.now(),
          endReason: frame.reason,
          threadId: frame.threadId ?? this.view.threadId,
          confirmation: null,
        });
        this.releaseAudio();
        break;
      default:
        break;
    }
  }

  private elapsedLabel() {
    const s = this.view.startedAt ? Math.max(0, Math.floor((Date.now() - this.view.startedAt) / 1000)) : 0;
    return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
  }

  /** Одна реплика — одна строка: куски дописываются, финал перезаписывает ту же строку. */
  private onTranscript(role: "owner" | "agent", text: string, final: boolean) {
    if (role === "owner" && final) this.ownerHeard = true;
    const feed = this.view.feed;
    // Открытая (не финальная) реплика той же стороны — даже если после неё уже
    // встала карточка действия или реплика другой стороны (баг приёмки 02.11:
    // реплики рвались на куски и повторялись строкой ниже).
    let open = -1;
    for (let i = feed.length - 1; i >= Math.max(0, feed.length - 12); i--) {
      const f = feed[i];
      if (f.kind !== "line" || f.role !== role) continue;
      if (!f.final) open = i;
      break;
    }
    if (open >= 0) {
      const cur = feed[open] as Extract<FeedItem, { kind: "line" }>;
      const merged: FeedItem = { ...cur, text: final ? text || cur.text : cur.text + text, final };
      this.patch({ feed: [...feed.slice(0, open), merged, ...feed.slice(open + 1)] });
      return;
    }
    if (!text.trim()) return;
    if (final) {
      // Повтор того же финала (сервер шлёт финал и по таймеру, и по turnComplete) — не дублируем.
      const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
      const prev = [...feed].reverse().find((f) => f.kind === "line" && f.role === role) as Extract<FeedItem, { kind: "line" }> | undefined;
      if (prev && norm(prev.text) === norm(text)) return;
    }
    this.push({ kind: "line", id: this.nextId("l"), role, text, final });
  }

  /** Создать и разбудить AudioContext синхронно в нажатии (обязательно для iOS). */
  private unlockAudio() {
    try {
      const AC = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AC) return;
      const ctx = new AC();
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

  /**
   * Диагностика браузера в журнал сервера. Пока WS не открыт — через RPC
   * (обычный запрос BB, работает и там, где WebSocket плагина не прошёл).
   */
  private diag(event: string, detail: string) {
    const env = [
      `ua=${navigator.userAgent.slice(0, 120)}`,
      `secure=${String(window.isSecureContext)}`,
      `mediaDevices=${String(Boolean(navigator.mediaDevices?.getUserMedia))}`,
      `worklet=${String(typeof AudioWorkletNode !== "undefined")}`,
      `ctx=${this.ctx?.state ?? "none"}`,
    ].join(" ");
    const payload = { event, detail: `${detail} | ${env}`.slice(0, 500) };
    if (this.sock?.readyState === WebSocket.OPEN) {
      this.send({ type: "client_log", ...payload });
      return;
    }
    void fetch("/api/v1/plugins/live-call/rpc/clientLog", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    }).catch(() => {});
  }

  /** Детектор речи для speech_start (§7.2.1): накопление мс над порогом и тишины. */
  private speechAboveMs = 0;
  private speechBelowMs = 0;
  private speechArmed = true;

  private detectSpeechStart(samples: number, peak: number) {
    const chunkMs = samples / 16; // 16 кГц → сэмплов на мс
    // Пока агент говорит в динамик, порог выше, чтобы остаток эха ноутбука (~0.045) не давал ложный старт.
    const threshold = this.player?.isPlaying() ? 0.06 : 0.03;
    if (peak > threshold) {
      this.speechAboveMs += chunkMs;
      this.speechBelowMs = 0;
      if (this.speechArmed && this.speechAboveMs >= 120) {
        this.speechArmed = false;
        const pos = this.player?.playbackPosition() ?? null;
        this.send({ type: "speech_start", turnSeq: pos?.turnSeq ?? 0, playedMs: Math.round(pos?.playedMs ?? 0) });
      }
    } else {
      this.speechAboveMs = 0;
      this.speechBelowMs += chunkMs;
      if (this.speechBelowMs >= 400) this.speechArmed = true;
    }
  }

  /** Обработка куска микрофона (общая для AudioWorklet и запасного ScriptProcessor). */
  private onMicChunk(f32: Float32Array, state: { silent: number }) {
    const sock = this.sock;
    if (!sock || sock.readyState !== WebSocket.OPEN) return;
    const i16 = new Int16Array(f32.length);
    let peak = 0;
    for (let i = 0; i < f32.length; i++) {
      const x = Math.max(-1, Math.min(1, f32[i]));
      const v = Math.abs(x);
      if (v > peak) peak = v;
      i16[i] = x < 0 ? x * 0x8000 : x * 0x7fff;
    }
    this.level.set(this.view.muted ? 0 : Math.min(1, peak * 2.2));
    if (!this.view.muted) this.detectSpeechStart(f32.length, peak);
    if (peak > 0.01) {
      state.silent = 0;
      if (this.ownerHeard && this.view.micWarning?.startsWith("Микрофон молчит")) this.patch({ micWarning: null });
    } else {
      state.silent += 1;
      if (state.silent === 25 && !this.ownerHeard) {
        this.patch({ micWarning: "Микрофон молчит — проверь, не выключен ли он в системе или браузере" });
        this.diag("mic_silent", "peak=0 около 3 c");
      }
    }
    sock.send(packFrame(0x01, 0, new Uint8Array(i16.buffer)));
  }

  private async startAudio() {
    const sock = this.sock;
    if (!sock) return;
    try {
      const savedMic = localStorage.getItem(MIC_PREF_KEY) ?? "";
      const base = this.micBase();
      let stream = await navigator.mediaDevices.getUserMedia({ audio: savedMic ? { ...base, deviceId: { exact: savedMic } } : base }).catch(
        // Сохранённого устройства больше нет — берём системное.
        () => navigator.mediaDevices.getUserMedia({ audio: base }),
      );
      if (!savedMic && isIphoneMic(stream.getAudioTracks()[0]?.label ?? "")) {
        // macOS с Continuity делает iPhone микрофоном по умолчанию.
        const devices = await navigator.mediaDevices.enumerateDevices();
        const better = devices.find((d) => d.kind === "audioinput" && !isIphoneMic(d.label));
        if (better) {
          stream.getTracks().forEach((t) => t.stop());
          stream = await navigator.mediaDevices.getUserMedia({ audio: { ...base, deviceId: { exact: better.deviceId } } });
          this.patch({ micWarning: `Микрофон по умолчанию — iPhone, взял «${better.label.slice(0, 40)}»` });
        }
      }
      if (this.view.phase !== "live") {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      const track = stream.getAudioTracks()[0];
      const micId = track?.getSettings().deviceId ?? "";
      localStorage.setItem(MIC_PREF_KEY, micId);
      this.stream = stream;
      let ctx = this.ctx;
      if (!ctx || ctx.state === "closed") {
        ctx = new AudioContext();
        this.ctx = ctx;
      }
      await ctx.resume().catch(() => {});
      const micState = { silent: 0 };
      let capture: AudioNode;
      let playbackWorklet: AudioWorkletNode | null = null;
      try {
        if (!ctx.audioWorklet) throw new Error("AudioWorklet недоступен");
        const moduleUrl = URL.createObjectURL(new Blob([WORKLET_SOURCE], { type: "application/javascript" }));
        try {
          await ctx.audioWorklet.addModule(moduleUrl);
        } finally {
          URL.revokeObjectURL(moduleUrl);
        }
        const worklet = new AudioWorkletNode(ctx, "live-call-capture");
        worklet.port.onmessage = (e: MessageEvent<Float32Array>) => this.onMicChunk(e.data, micState);
        capture = worklet;
        playbackWorklet = new AudioWorkletNode(ctx, "live-call-playback", {
          numberOfInputs: 0,
          numberOfOutputs: 1,
          outputChannelCount: [1],
        });
        playbackWorklet.connect(ctx.destination);
      } catch (e) {
        // Запасной путь (старый WebKit, WebView без AudioWorklet): ScriptProcessor + усредняющее прореживание до 16 кГц.
        this.diag("worklet_fallback", e instanceof Error ? e.message : String(e));
        const proc = ctx.createScriptProcessor(4096, 1, 1);
        const ratio = ctx.sampleRate / 16000;
        let pos = 0;
        let acc = 0;
        let accCount = 0;
        proc.onaudioprocess = (ev: AudioProcessingEvent) => {
          const ch = ev.inputBuffer.getChannelData(0);
          const out: number[] = [];
          for (let i = 0; i < ch.length; i++) {
            acc += ch[i];
            accCount += 1;
            pos += 1;
            if (pos >= ratio) {
              pos -= ratio;
              out.push(accCount > 0 ? acc / accCount : ch[i]);
              acc = 0;
              accCount = 0;
            }
          }
          this.onMicChunk(Float32Array.from(out), micState);
        };
        capture = proc;
      }
      this.worklet = capture as AudioWorkletNode;
      this.source = ctx.createMediaStreamSource(stream);
      this.source.connect(capture);
      capture.connect(ctx.destination); // узлу захвата нужен выход, но он молчит
      // Плеер на ТОМ ЖЕ контексте, что и захват: голос агента — опорный сигнал AEC.
      this.player = new TurnPlayer(
        ctx,
        (turnSeq) => this.send({ type: "playback_drained", turnSeq }),
        (turnSeq, playedMs) => this.sendPlaybackStopped(turnSeq, playedMs),
        playbackWorklet,
      );
      const devices = await navigator.mediaDevices.enumerateDevices();
      const mics = devices.filter((d) => d.kind === "audioinput").map((d, i) => ({ id: d.deviceId, label: d.label || `Микрофон ${i + 1}` }));
      this.patch({ mics, micId });
      this.diag("audio_ready", `rate=${ctx.sampleRate} track=${(track?.label ?? "").slice(0, 40)}`);
      const nav = navigator as Navigator & { wakeLock?: { request(type: "screen"): Promise<{ release(): Promise<void> }> } };
      this.wakeLock = (await nav.wakeLock?.request("screen").catch(() => null)) ?? null;
    } catch (e) {
      const message = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
      const denied = e instanceof Error && (e.name === "NotAllowedError" || e.name === "SecurityError");
      this.patch({
        micWarning: denied
          ? "Браузер не дал доступ к микрофону: нажми на замок в адресной строке → Микрофон → Разрешить"
          : `Микрофон недоступен: ${message}`,
      });
      this.diag("mic_error", message.slice(0, 200));
    }
  }
}

export const callEngine = new CallEngine();

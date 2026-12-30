/**
 * Теневой MediaRecorder с 0 мс на телефоне, промоут на 600 мс без потери начала
 * речи, сброс webAudioBroken и регрессия десктопа (PLUG-642, C1–C10, спека §8.0).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MOBILE_WORKLET_STALL_MS,
  MicCapture,
  isDesktop,
  resetWebAudioBroken,
  type CaptureEvent,
} from "../src/ui/capture.js";

const IPHONE_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15";
const MAC_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15";

interface FakeTrack {
  readyState: "live" | "ended";
  label: string;
  stopCalls: number;
  onended: (() => void) | null;
  onmute: (() => void) | null;
  onunmute: (() => void) | null;
  stop(): void;
  getSettings(): { deviceId: string; sampleRate: number };
}

interface FakeStream extends MediaStream {
  _track: FakeTrack;
  _setActive(v: boolean): void;
}

function createFakeStream(label = "iPhone Microphone", deviceId = "mic-1"): FakeStream {
  let active = true;
  const track: FakeTrack = {
    readyState: "live",
    label,
    stopCalls: 0,
    onended: null,
    onmute: null,
    onunmute: null,
    stop() {
      this.stopCalls += 1;
      this.readyState = "ended";
      active = false;
    },
    getSettings: () => ({ deviceId, sampleRate: 48_000 }),
  };
  return {
    get active() {
      return active;
    },
    _track: track,
    _setActive(v: boolean) {
      active = v;
    },
    getTracks: () => [track],
    getAudioTracks: () => [track],
  } as unknown as FakeStream;
}

class FakeShadowMediaRecorder {
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  state: "inactive" | "recording" = "inactive";
  mimeType = "audio/mp4";
  startTimeslice: number | undefined;
  stopCalls = 0;

  constructor(
    public readonly stream: MediaStream,
    opts?: { mimeType?: string },
  ) {
    if (opts?.mimeType) this.mimeType = opts.mimeType;
  }

  static isTypeSupported(mime: string): boolean {
    return mime === "audio/mp4";
  }

  start(timeslice?: number): void {
    this.startTimeslice = timeslice;
    this.state = "recording";
  }

  requestData(): void {
    // noop
  }

  stop(): void {
    this.stopCalls += 1;
    this.state = "inactive";
    this.onstop?.();
  }

  emitBlob(bytes: Uint8Array): void {
    this.ondataavailable?.({ data: new Blob([new Uint8Array(bytes)], { type: this.mimeType }) });
  }
}

interface HarnessOptions {
  phone?: boolean;
  offlineAudio?: boolean;
  throwOnFirstMediaRecorder?: boolean;
  hangResume?: boolean;
}

function setupCaptureEnv(opts: HarnessOptions = {}) {
  const phone = opts.phone ?? true;
  const offlineAudio = opts.offlineAudio ?? true;
  const streams: FakeStream[] = [];
  const recorders: FakeShadowMediaRecorder[] = [];
  const audioContexts: Array<{
    state: string;
    sampleRate: number;
    closed: boolean;
    sourceCalls: number;
    scriptProcCalls: number;
    onstatechange: (() => void) | null;
    resume(): Promise<void>;
    close(): Promise<void>;
  }> = [];
  const workletNodes: Array<{
    port: { onmessage: ((e: { data: Float32Array }) => void) | null };
    disconnected: boolean;
    connect(): void;
    disconnect(): void;
  }> = [];
  const offlineDecodes: ArrayBuffer[] = [];
  let offlineCreated = 0;
  let resumeResolver: (() => void) | null = null;
  let mrAttempt = 0;

  const getUserMedia = vi.fn(async () => {
    const s = createFakeStream(
      phone ? "iPhone Microphone" : "MacBook Pro Microphone",
      phone ? `phone-mic-${streams.length + 1}` : `mac-mic-${streams.length + 1}`,
    );
    streams.push(s);
    return s;
  });

  class FakeAudioWorkletNode {
    port: { onmessage: ((e: { data: Float32Array }) => void) | null } = { onmessage: null };
    disconnected = false;
    constructor(_ctx: unknown, _name: string) {
      workletNodes.push(this);
    }
    connect(): void {}
    disconnect(): void {
      this.disconnected = true;
    }
  }

  class FakeAudioContext {
    state = "running";
    sampleRate = 48_000;
    closed = false;
    sourceCalls = 0;
    scriptProcCalls = 0;
    onstatechange: (() => void) | null = null;
    destination = {};
    audioWorklet = {
      addModule: async () => {},
    };
    constructor() {
      audioContexts.push(this);
    }
    resume(): Promise<void> {
      if (opts.hangResume) {
        return new Promise<void>((resolve) => {
          resumeResolver = resolve;
        });
      }
      return Promise.resolve();
    }
    close(): Promise<void> {
      this.closed = true;
      this.state = "closed";
      return Promise.resolve();
    }
    createBuffer() {
      return {};
    }
    createBufferSource() {
      return { buffer: null, connect() {}, start() {} };
    }
    createMediaStreamSource() {
      this.sourceCalls += 1;
      return { connect() {}, disconnect() {} };
    }
    createScriptProcessor() {
      this.scriptProcCalls += 1;
      return { onaudioprocess: null, connect() {}, disconnect() {} };
    }
  }

  class TrackingMediaRecorder extends FakeShadowMediaRecorder {
    constructor(stream: MediaStream, mrOpts?: { mimeType?: string }) {
      mrAttempt += 1;
      if (opts.throwOnFirstMediaRecorder && mrAttempt === 1) {
        throw new Error("MediaRecorder unsupported on first try");
      }
      super(stream, mrOpts);
      recorders.push(this);
    }
  }

  class FakeOfflineAudioContext {
    constructor() {
      offlineCreated += 1;
    }
    async decodeAudioData(buf: ArrayBuffer): Promise<AudioBuffer> {
      offlineDecodes.push(buf);
      const samples = Math.max(1600, buf.byteLength * 100);
      return { getChannelData: () => new Float32Array(samples) } as unknown as AudioBuffer;
    }
  }

  vi.stubGlobal("navigator", {
    userAgent: phone ? IPHONE_UA : MAC_UA,
    maxTouchPoints: phone ? 5 : 0,
    mediaDevices: {
      getUserMedia,
      enumerateDevices: async () => [],
    },
  });
  vi.stubGlobal("URL", {
    createObjectURL: () => "blob:worklet-test",
  });
  vi.stubGlobal("window", {
    AudioContext: FakeAudioContext,
    MediaRecorder: TrackingMediaRecorder,
  });
  vi.stubGlobal("AudioContext", FakeAudioContext);
  vi.stubGlobal("AudioWorkletNode", FakeAudioWorkletNode);
  vi.stubGlobal("MediaRecorder", TrackingMediaRecorder);
  vi.stubGlobal("OfflineAudioContext", offlineAudio ? FakeOfflineAudioContext : undefined);

  return {
    getUserMedia,
    streams,
    recorders,
    audioContexts,
    workletNodes,
    offlineDecodes,
    getOfflineCreated: () => offlineCreated,
    resolveResume: () => resumeResolver?.(),
  };
}

afterEach(() => {
  resetWebAudioBroken();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("MicCapture mobile shadow MediaRecorder (PLUG-642, C1–C10)", () => {
  it("C1: phone with silent Web Audio promotes shadow MediaRecorder at 600ms preserving first chunk without restarting stream", async () => {
    vi.useFakeTimers();
    const env = setupCaptureEnv({ phone: true, offlineAudio: true });
    expect(isDesktop()).toBe(false);

    const cap = new MicCapture();
    const chunks: Uint8Array[] = [];
    const events: CaptureEvent[] = [];
    await cap.start(
      (pcm) => chunks.push(pcm),
      (ev) => events.push(ev),
    );

    expect(env.getUserMedia).toHaveBeenCalledTimes(1);
    expect(env.recorders).toHaveLength(1);
    const shadow = env.recorders[0]!;

    // Теневой кусок приходит на 400 мс — пока не декодируется.
    await vi.advanceTimersByTimeAsync(400);
    const firstChunkBytes = new Uint8Array([10, 20, 30, 40, 50]);
    shadow.emitBlob(firstChunkBytes);
    expect(env.getOfflineCreated()).toBe(0);

    // На 599 мс переключения ещё нет.
    await vi.advanceTimersByTimeAsync(199);
    expect(cap.isRecorderMode()).toBe(false);

    // На 600 мс происходит промоут на месте.
    await vi.advanceTimersByTimeAsync(1);
    expect(cap.isRecorderMode()).toBe(true);
    expect(env.getUserMedia).toHaveBeenCalledTimes(1);
    expect(env.streams[0]!._track.stopCalls).toBe(0);

    const take = cap.takeRecording();
    expect(take).not.toBeNull();
    expect(take!.parts).toHaveLength(1);
    expect(Array.from(new Uint8Array(await take!.parts[0]!.arrayBuffer()))).toEqual(
      Array.from(firstChunkBytes),
    );

    const kinds = events.map((e) => e.kind);
    const stallIdx = kinds.indexOf("stall");
    const streamIdx = kinds.indexOf("stream");
    expect(stallIdx).toBeGreaterThanOrEqual(0);
    expect(streamIdx).toBe(stallIdx + 1);
    expect((events[stallIdx] as { kind: "stall"; reason: string }).reason).toContain(
      "→ shadow MediaRecorder",
    );

    // Декод накопленного куска запущен сразу при промоуте.
    await vi.advanceTimersByTimeAsync(0);
    expect(env.offlineDecodes.length).toBeGreaterThanOrEqual(1);
    expect(chunks.length).toBeGreaterThan(0);

    cap.stop();
  });

  it("C2: without OfflineAudioContext promotes shadow to fallback mode keeping chunks", async () => {
    vi.useFakeTimers();
    const env = setupCaptureEnv({ phone: true, offlineAudio: false });

    const cap = new MicCapture();
    const events: CaptureEvent[] = [];
    await cap.start(
      () => {},
      (ev) => events.push(ev),
    );

    const first = new Uint8Array([7, 8, 9]);
    env.recorders[0]!.emitBlob(first);
    await vi.advanceTimersByTimeAsync(MOBILE_WORKLET_STALL_MS);

    expect(cap.isRecorderMode()).toBe(true);
    expect(cap.isStreaming()).toBe(false);
    expect(events.some((e) => e.kind === "stream")).toBe(false);
    expect(events.some((e) => e.kind === "fallback")).toBe(true);
    const take = cap.takeRecording();
    expect(take?.parts).toHaveLength(1);
    expect(Array.from(new Uint8Array(await take!.parts[0]!.arrayBuffer()))).toEqual([7, 8, 9]);

    cap.stop();
  });

  it("C3: Web Audio frame before 600ms stops shadow recorder, keeps stream alive and never creates OfflineAudioContext", async () => {
    vi.useFakeTimers();
    const env = setupCaptureEnv({ phone: true, offlineAudio: true });

    const cap = new MicCapture();
    const chunks: Uint8Array[] = [];
    await cap.start((pcm) => chunks.push(pcm));

    const shadow = env.recorders[0]!;
    await vi.advanceTimersByTimeAsync(200);
    // Приходит первый кадр от AudioWorklet (даже тихий/нулевой).
    env.workletNodes[0]!.port.onmessage?.({ data: new Float32Array(800) });

    expect(shadow.stopCalls).toBe(1);
    expect(env.streams[0]!._track.stopCalls).toBe(0);
    expect(chunks).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(MOBILE_WORKLET_STALL_MS);
    expect(cap.isRecorderMode()).toBe(false);
    expect(env.getOfflineCreated()).toBe(0);

    cap.stop();
  });

  it("C4: hung ctx.resume() promotes shadow at 600ms; late resume resolution closes ctx without creating Web Audio nodes or stopping track", async () => {
    vi.useFakeTimers();
    const env = setupCaptureEnv({ phone: true, offlineAudio: true, hangResume: true });

    const cap = new MicCapture();
    const c = cap as unknown as Record<string, unknown>;
    const startP = cap.start(() => {});

    // Даём getUserMedia завершиться и дойти до await ctx.resume().
    await vi.advanceTimersByTimeAsync(10);
    expect(env.recorders).toHaveLength(1);
    env.recorders[0]!.emitBlob(new Uint8Array([1, 2, 3, 4]));

    // На 600 мс срабатывает промоут, пока resume() ещё висит.
    await vi.advanceTimersByTimeAsync(MOBILE_WORKLET_STALL_MS);
    expect(cap.isRecorderMode()).toBe(true);
    expect(env.streams[0]!._track.stopCalls).toBe(0);

    // Позже resume() всё-таки завершается.
    env.resolveResume();
    await startP;

    expect(env.streams[0]!._track.stopCalls).toBe(0);
    expect(env.streams[0]!.active).toBe(true);
    expect(env.workletNodes).toHaveLength(0);
    expect(env.audioContexts[0]!.sourceCalls).toBe(0);
    expect(env.audioContexts[0]!.scriptProcCalls).toBe(0);
    expect(c.ctx).toBeNull();
    expect(cap.isRecorderMode()).toBe(true);

    // Запись продолжается: новый кусок попадает в owned.
    env.recorders[0]!.emitBlob(new Uint8Array([5, 6]));
    expect(cap.takeRecording()?.parts).toHaveLength(2);

    cap.stop();
  });

  it("C5: late frame from disconnected Web Audio node after promotion does not call onChunk", async () => {
    vi.useFakeTimers();
    const env = setupCaptureEnv({ phone: true, offlineAudio: false });

    const cap = new MicCapture();
    const chunks: Uint8Array[] = [];
    await cap.start((pcm) => chunks.push(pcm));
    const worklet = env.workletNodes[0]!;

    await vi.advanceTimersByTimeAsync(MOBILE_WORKLET_STALL_MS);
    expect(cap.isRecorderMode()).toBe(true);
    expect(chunks).toHaveLength(0);

    // Поздний кадр от отключённого узла Web Audio должен быть отброшен.
    worklet.port.onmessage?.({ data: new Float32Array(800).fill(0.5) });
    expect(chunks).toHaveLength(0);

    cap.stop();
  });

  it("C6: (a) MediaRecorder constructor throw on shadow and (b) dead stream before 600ms fall back directly to openRecorderOnly with 1 new getUserMedia and no 2nd AudioContext", async () => {
    vi.useFakeTimers();

    // (a) Конструктор MediaRecorder бросил на теневой записи.
    const envA = setupCaptureEnv({ phone: true, throwOnFirstMediaRecorder: true });
    const capA = new MicCapture();
    await capA.start(() => {});
    expect(envA.getUserMedia).toHaveBeenCalledTimes(1);
    expect(envA.audioContexts).toHaveLength(1);
    expect(envA.recorders).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(MOBILE_WORKLET_STALL_MS);
    expect(capA.isRecorderMode()).toBe(true);
    expect(envA.getUserMedia).toHaveBeenCalledTimes(2);
    expect(envA.audioContexts).toHaveLength(1);
    capA.stop();
    resetWebAudioBroken();

    // (b) Поток умер к 600 мс.
    const envB = setupCaptureEnv({ phone: true });
    const capB = new MicCapture();
    await capB.start(() => {});
    expect(envB.getUserMedia).toHaveBeenCalledTimes(1);
    expect(envB.audioContexts).toHaveLength(1);

    envB.streams[0]!._track.readyState = "ended";
    envB.streams[0]!._setActive(false);

    await vi.advanceTimersByTimeAsync(MOBILE_WORKLET_STALL_MS);
    expect(capB.isRecorderMode()).toBe(true);
    expect(envB.getUserMedia).toHaveBeenCalledTimes(2);
    expect(envB.audioContexts).toHaveLength(1);
    capB.stop();
  });

  it("C7: phone where frames arrived and later stalled goes directly to MediaRecorder with no restarted event", async () => {
    vi.useFakeTimers();
    const env = setupCaptureEnv({ phone: true });

    const cap = new MicCapture();
    const events: CaptureEvent[] = [];
    await cap.start(
      () => {},
      (ev) => events.push(ev),
    );

    // Кадры со звуком пошли — теневой рекордер остановлен.
    env.workletNodes[0]!.port.onmessage?.({ data: new Float32Array(800).fill(0.2) });
    expect(cap.isRecorderMode()).toBe(false);

    // Кадры пропали > 1500 мс → сторож сразу переводит в MediaRecorder без перезапуска Web Audio.
    await vi.advanceTimersByTimeAsync(2_100);
    expect(cap.isRecorderMode()).toBe(true);
    expect(events.some((e) => e.kind === "restarted")).toBe(false);
    expect(env.audioContexts).toHaveLength(1);

    cap.stop();
  });

  it("C8: stop(), park(0), and park(1000) before 600ms stop shadow recorder and clear timer", async () => {
    vi.useFakeTimers();
    const env = setupCaptureEnv({ phone: true });

    for (const action of ["stop", "park0", "park1000"] as const) {
      const cap = new MicCapture();
      const events: CaptureEvent[] = [];
      await cap.start(
        () => {},
        (ev) => events.push(ev),
      );
      const shadow = env.recorders.at(-1)!;
      await vi.advanceTimersByTimeAsync(200);
      if (action === "stop") cap.stop();
      else if (action === "park0") cap.park(0);
      else cap.park(1000);

      expect(shadow.stopCalls).toBe(1);
      await vi.advanceTimersByTimeAsync(1_500);
      expect(cap.isRecorderMode()).toBe(false);
      expect(events.some((e) => e.kind === "stall")).toBe(false);
      cap.stop();
    }
  });

  it("C9: after shadow promotion, next recording starts directly in MediaRecorder; resetWebAudioBroken restores Web Audio", async () => {
    vi.useFakeTimers();
    const env = setupCaptureEnv({ phone: true });

    // 1. Первая запись проваливается в shadow MediaRecorder (webAudioBroken = true).
    const cap1 = new MicCapture();
    await cap1.start(() => {});
    await vi.advanceTimersByTimeAsync(MOBILE_WORKLET_STALL_MS);
    expect(cap1.isRecorderMode()).toBe(true);
    cap1.stop();

    // 2. Вторая запись сразу стартует в MediaRecorder без Web Audio.
    const ctxCountBefore = env.audioContexts.length;
    const cap2 = new MicCapture();
    await cap2.start(() => {});
    expect(cap2.isRecorderMode()).toBe(true);
    expect(env.audioContexts.length).toBe(ctxCountBefore);
    cap2.stop();

    // 3. После resetWebAudioBroken() третья запись снова идёт через Web Audio.
    resetWebAudioBroken();
    const cap3 = new MicCapture();
    await cap3.start(() => {});
    expect(cap3.isRecorderMode()).toBe(false);
    expect(env.audioContexts.length).toBe(ctxCountBefore + 1);
    cap3.stop();
  });

  it("C10: desktop does not create shadow recorder and keeps watchdog restarts", async () => {
    vi.useFakeTimers();
    const env = setupCaptureEnv({ phone: false });
    expect(isDesktop()).toBe(true);

    const cap = new MicCapture();
    const events: CaptureEvent[] = [];
    await cap.start(
      () => {},
      (ev) => events.push(ev),
    );

    expect(env.recorders).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(MOBILE_WORKLET_STALL_MS);
    expect(cap.isRecorderMode()).toBe(false);

    // Сторож на десктопе перезапускает Web Audio (> 1500 мс без кадров).
    await vi.advanceTimersByTimeAsync(1_500);
    expect(events.some((e) => e.kind === "restarted")).toBe(true);
    expect(cap.isRecorderMode()).toBe(false);

    cap.stop();
  });
});

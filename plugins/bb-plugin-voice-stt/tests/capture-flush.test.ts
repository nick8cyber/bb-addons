/**
 * Потоковый запасной захват: досылка хвоста при остановке (08.11).
 * Chromium отвечает на requestData() сначала пустым dataavailable, а сам
 * хвост (0,2–0,3 с) приходит следующим событием. Раньше flushStream
 * завершался на пустом событии, и конец фразы не доходил до сервера.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  DECODE_TIMEOUT_MS,
  FLUSH_TOTAL_TIMEOUT_MS,
  MicCapture,
  RECORDER_STOP_TIMEOUT_MS,
  STREAM_MAX_BLOB_BYTES,
  type CaptureEvent,
} from "../src/ui/capture.js";
import { createVoiceRecorder, type RecorderSock } from "../src/ui/recorder.js";

type Handler = ((e: { data: Blob }) => void) | null;

class FakeRecorder {
  ondataavailable: Handler = null;
  state = "recording";
  constructor(private readonly onRequest: (mr: FakeRecorder) => void) {}
  requestData(): void {
    this.onRequest(this);
  }
}

/** Байт куска = 100 сэмплов: «раскодированная» длина = сумма байт × 100. */
function fakeDecodeCtx() {
  return {
    decodeAudioData: async (buf: ArrayBuffer) => {
      const n = new Uint8Array(buf).length * 100;
      return { getChannelData: () => new Float32Array(n) };
    },
  };
}

function setup(onRequest: (mr: FakeRecorder) => void) {
  const cap = new MicCapture();
  const mr = new FakeRecorder(onRequest);
  const sent: number[] = [];
  const c = cap as unknown as Record<string, unknown>;
  c.mode = "recorder";
  c.mr = mr;
  c.mrMime = "audio/mp4";
  c.streaming = true;
  c.decodeCtx = fakeDecodeCtx();
  c.mrChunks = [new Blob([new Uint8Array(30)])];
  c.sentSamples = 0;
  c.onChunk = (pcm: Uint8Array) => sent.push(pcm.byteLength / 2);
  return { cap, mr, sent };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("flushStream: хвост записи при остановке", () => {
  it("пустое событие после requestData не обрывает досылку — хвост уходит", async () => {
    const { cap, sent } = setup((mr) => {
      mr.ondataavailable?.({ data: new Blob([]) });
      setTimeout(() => mr.ondataavailable?.({ data: new Blob([new Uint8Array(5)]) }), 20);
    });
    await cap.flushStream();
    expect(sent.reduce((a, b) => a + b, 0)).toBe(35 * 100);
  });

  it("хвост не пришёл — по таймауту отправляется то, что есть, обработчик восстановлен", async () => {
    vi.useFakeTimers();
    const prev = () => {};
    const { cap, mr, sent } = setup((r) => r.ondataavailable?.({ data: new Blob([]) }));
    mr.ondataavailable = prev;
    const p = cap.flushStream();
    await vi.advanceTimersByTimeAsync(800);
    await p;
    expect(mr.ondataavailable).toBe(prev);
    expect(sent.reduce((a, b) => a + b, 0)).toBe(30 * 100);
  });
});

class StoppableFakeRecorder {
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  state = "recording";
  stopCalls = 0;
  requestCalls = 0;
  constructor(
    private readonly onRequest: (mr: StoppableFakeRecorder) => void = () => {},
    private readonly onStopHook: (mr: StoppableFakeRecorder) => void = () => {},
  ) {}
  requestData(): void {
    this.requestCalls += 1;
    this.onRequest(this);
  }
  stop(): void {
    this.stopCalls += 1;
    this.state = "inactive";
    this.onStopHook(this);
  }
}

class MinimalSock implements RecorderSock {
  readyState = 1;
  sent: Array<string | Uint8Array> = [];
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  send(data: string | Uint8Array): void {
    this.sent.push(data);
  }
  close(): void {
    this.readyState = 3;
  }
  json(): Array<Record<string, unknown>> {
    return this.sent.filter((d): d is string => typeof d === "string").map((s) => JSON.parse(s));
  }
}

describe("capture WebKit hardening (§4.3б, §8.0, P3, P4, P11)", () => {
  it("hung decodeAudioData times out and falls back to full recorder file without blocking stop", async () => {
    vi.useFakeTimers();

    // Часть 1: автомат decodeOnce + DECODE_TIMEOUT_MS + нулевой прирост + FLUSH_TOTAL_TIMEOUT_MS + stop() → liveFallback.
    const cap = new MicCapture();
    const c = cap as unknown as Record<string, unknown>;
    const owned: Blob[] = [new Blob([new Uint8Array(30).fill(1)])];
    const mr = new StoppableFakeRecorder(
      (r) => {
        r.ondataavailable?.({ data: new Blob([new Uint8Array(10).fill(3)]) });
      },
      (r) => {
        r.onstop?.();
      },
    );
    let decodeMode: "grow" | "hang" | "zero" = "grow";
    const decodeCtx = {
      decodeAudioData: async (buf: ArrayBuffer) => {
        if (decodeMode === "hang") {
          return await new Promise<AudioBuffer>(() => {});
        }
        if (decodeMode === "zero") {
          return { getChannelData: () => new Float32Array(3000) } as unknown as AudioBuffer;
        }
        const n = new Uint8Array(buf).length * 100;
        return { getChannelData: () => new Float32Array(n) } as unknown as AudioBuffer;
      },
    };
    const events: CaptureEvent[] = [];
    c.mode = "recorder";
    c.mr = mr;
    c.mrMime = "audio/mp4";
    c.streaming = true;
    c.decodeCtx = decodeCtx;
    c.mrChunks = owned;
    c.onEvent = (ev: CaptureEvent) => events.push(ev);

    // 1. Успешный decode с приростом на 1 куске → decodedChunkCount = 1, lastDecodedSamples = 3000.
    await (c.decodeOnce as (final: boolean) => Promise<void>).call(cap, false);
    expect(c.decodedChunkCount).toBe(1);
    expect(c.lastDecodedSamples).toBe(3000);
    expect(c.decodeFails).toBe(0);
    expect(cap.hasUndecodedTail()).toBe(false);

    // 2. Повторный нефинальный decode без нового куска (n === decodedChunkCount) не инкрементирует decodeFails.
    decodeMode = "zero";
    await (c.decodeOnce as (final: boolean) => Promise<void>).call(cap, false);
    expect(c.decodeFails).toBe(0);
    expect(c.decodedChunkCount).toBe(1);

    // 3. Пришёл новый кусок → зависший decodeAudioData отсекается по DECODE_TIMEOUT_MS.
    owned.push(new Blob([new Uint8Array(20).fill(2)]));
    decodeMode = "hang";
    const hungP = (c.decodeOnce as (final: boolean) => Promise<void>).call(cap, false);
    await vi.advanceTimersByTimeAsync(DECODE_TIMEOUT_MS);
    await hungP;
    expect(c.decodeFails).toBe(1);
    expect(c.decodedChunkCount).toBe(1);
    expect(c.lastDecodedSamples).toBe(3000);
    expect(cap.hasUndecodedTail()).toBe(true);

    // 4. Нулевой прирост на новом куске → decodeFails++, decodedChunkCount не меняется.
    decodeMode = "zero";
    await (c.decodeOnce as (final: boolean) => Promise<void>).call(cap, false);
    expect(c.decodeFails).toBe(2);
    expect(c.decodedChunkCount).toBe(1);
    expect(c.lastDecodedSamples).toBe(3000);

    // 5. flushStream при висящем decode не виснет дольше FLUSH_TOTAL_TIMEOUT_MS и ставит finalDecodeFailed.
    decodeMode = "hang";
    const flushP = cap.flushStream();
    await vi.advanceTimersByTimeAsync(FLUSH_TOTAL_TIMEOUT_MS);
    await flushP;
    expect(c.finalDecodeFailed).toBe(true);
    expect(cap.hasUndecodedTail()).toBe(true);

    // 6. Интеграция с recorder.stop(): hasUndecodedTail() → cancel WS + полный файл через liveFallback.
    const rpcCalls: Array<{ method: string; input: Record<string, unknown> }> = [];
    const socks: MinimalSock[] = [];
    const cap2 = new MicCapture();
    const c2 = cap2 as unknown as Record<string, unknown>;
    const owned2: Blob[] = [
      new Blob([new Uint8Array(30).fill(7)]),
      new Blob([new Uint8Array(25).fill(8)]),
    ];
    const mr2 = new StoppableFakeRecorder(
      () => {},
      (r) => {
        r.onstop?.();
      },
    );
    let failFinal = false;
    c2.mode = "recorder";
    c2.mr = mr2;
    c2.mrMime = "audio/mp4";
    c2.streaming = true;
    c2.mrChunks = owned2;
    c2.decodeCtx = {
      decodeAudioData: async (buf: ArrayBuffer) => {
        if (failFinal) throw new Error("webkit decoder error");
        const n = new Uint8Array(buf).length * 100;
        return { getChannelData: () => new Float32Array(n) } as unknown as AudioBuffer;
      },
    };
    // Часть 2 (отдельный случай P3): оба куска успешно раскодированы (owned.length === decodedChunkCount),
    // затем БЕЗ нового куска финальный decode в flushStream падает → finalDecodeFailed = true, hasUndecodedTail() = true.
    await (c2.decodeOnce as (final: boolean) => Promise<void>).call(cap2, false);
    expect(c2.decodedChunkCount).toBe(2);
    expect(owned2.length).toBe(2);
    expect(cap2.hasUndecodedTail()).toBe(false);
    failFinal = true;

    const inserted: string[] = [];
    const recorder = createVoiceRecorder({
      capture: {
        unlock: () => {},
        park: () => {},
        stop: () => {},
        start: async () => {},
        isRecorderMode: () => cap2.isRecorderMode(),
        isStreaming: () => cap2.isStreaming(),
        hasUndecodedTail: () => cap2.hasUndecodedTail(),
        flushStream: () => cap2.flushStream(),
        takeRecording: () => cap2.takeRecording(),
        finishRecording: () => cap2.finishRecording(),
      },
      wsFactory: () => {
        const s = new MinimalSock();
        socks.push(s);
        return s;
      },
      wsUrl: () => "wss://example.test/live-voice",
      rpc: async (method, input = {}) => {
        rpcCalls.push({ method, input: input as Record<string, unknown> });
        if (method === "liveToken") return { token: "tok-p3" };
        if (method === "liveFallback") return { ok: true, text: "полный файл", engine: "codex" };
        return {};
      },
      listenKeys: false,
      listenPagehide: false,
    });

    recorder.pressStart({ key: "c", insert: (t) => inserted.push(t) });
    socks[0].onopen?.({});
    await vi.advanceTimersByTimeAsync(10);

    recorder.stop();
    expect(recorder.getSnapshot().notice).toBe("завершаю запись…");
    expect(recorder.getSnapshot().phase).toBe("recording");
    // FLUSH_WAIT_MS (700мс) без нового куска → decodeOnce(true) бросает → finalDecodeFailed = true.
    await vi.advanceTimersByTimeAsync(800);
    expect(c2.finalDecodeFailed).toBe(true);
    expect(owned2.length).toBe(c2.decodedChunkCount);
    expect(socks[0].json().some((f) => f.type === "cancel" && String(f.reason).includes("stream tail undecoded"))).toBe(true);
    const fb = rpcCalls.find((call) => call.method === "liveFallback");
    expect(fb).toBeDefined();
    expect(Buffer.from(String(fb?.input.audioBase64), "base64").byteLength).toBe(55);
    expect(inserted).toEqual(["полный файл"]);
  });

  it("oversized recorder stream switches to full-file fallback", async () => {
    const cap = new MicCapture();
    const c = cap as unknown as Record<string, unknown>;
    const events: CaptureEvent[] = [];
    const mr = new StoppableFakeRecorder(
      () => {},
      (r) => {
        r.onstop?.();
      },
    );
    const owned: Blob[] = [
      new Blob([new Uint8Array(200 * 1024).fill(1)]),
      new Blob([new Uint8Array(STREAM_MAX_BLOB_BYTES - 100 * 1024).fill(2)]),
    ];
    c.mode = "recorder";
    c.mr = mr;
    c.mrMime = "audio/mp4";
    c.streaming = true;
    c.mrChunks = owned;
    c.decodeCtx = fakeDecodeCtx();
    c.onEvent = (ev: CaptureEvent) => events.push(ev);

    await (c.decodeOnce as (final: boolean) => Promise<void>).call(cap, false);

    expect(cap.isStreaming()).toBe(false);
    expect(events.some((ev) => ev.kind === "fallback")).toBe(true);
    // Все куски сохранены в owned и выходят целиком из finishRecording().
    const rec = await cap.finishRecording();
    expect(rec).not.toBeNull();
    expect(rec?.bytes.byteLength).toBe(owned[0].size + owned[1].size);
  });

  it("short recording keeps final chunk after stop and bounds onstop wait by RECORDER_STOP_TIMEOUT_MS", async () => {
    vi.useFakeTimers();

    // Случай 1: короткая запись (< 1 с) — до mr.stop() кусков 0, единственный кусок приходит после mr.stop() до onstop.
    const cap1 = new MicCapture();
    const c1 = cap1 as unknown as Record<string, unknown>;
    const owned1: Blob[] = [];
    const finalBytes = new Uint8Array([11, 22, 33, 44, 55]);
    const mr1 = new StoppableFakeRecorder(
      () => {},
      (r) => {
        setTimeout(() => {
          r.ondataavailable?.({ data: new Blob([finalBytes]) });
          r.onstop?.();
        }, 50);
      },
    );
    mr1.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) owned1.push(e.data);
    };
    c1.mode = "recorder";
    c1.mr = mr1;
    c1.mrMime = "audio/mp4";
    c1.mrChunks = owned1;

    const take1 = cap1.takeRecording();
    expect(take1).not.toBeNull();
    expect(take1?.parts).toBe(owned1);
    expect(take1?.parts).toHaveLength(0);

    const recP1 = cap1.finishRecording();
    await vi.advanceTimersByTimeAsync(50);
    const rec1 = await recP1;
    expect(rec1).not.toBeNull();
    expect(Array.from(rec1!.bytes)).toEqual(Array.from(finalBytes));

    // Случай 2: mr.onstop завис → ожидание ограничено RECORDER_STOP_TIMEOUT_MS,
    // файл собирается из уже полученных кусков, а поздний кусок попадает в owned для retry().
    const cap2 = new MicCapture();
    const c2 = cap2 as unknown as Record<string, unknown>;
    const firstChunk = new Uint8Array([1, 2, 3]);
    const lateChunk = new Uint8Array([4, 5, 6, 7]);
    const owned2: Blob[] = [new Blob([firstChunk])];
    const mr2 = new StoppableFakeRecorder(
      () => {},
      () => {
        // onstop не приходит
      },
    );
    mr2.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) owned2.push(e.data);
    };
    c2.mode = "recorder";
    c2.mr = mr2;
    c2.mrMime = "audio/mp4";
    c2.mrChunks = owned2;

    const take2 = cap2.takeRecording();
    expect(take2?.parts).toBe(owned2);

    const recP2 = cap2.finishRecording();
    await vi.advanceTimersByTimeAsync(RECORDER_STOP_TIMEOUT_MS);
    const rec2 = await recP2;
    expect(rec2).not.toBeNull();
    expect(Array.from(rec2!.bytes)).toEqual([1, 2, 3]);

    // Поздний dataavailable после таймаута ложится в owned2 и виден через take2.parts (уйдёт при retry()).
    mr2.ondataavailable?.({ data: new Blob([lateChunk]) });
    expect(take2!.parts).toHaveLength(2);
    const retryBytes = new Uint8Array(await new Blob(take2!.parts, { type: take2!.mimeType }).arrayBuffer());
    expect(Array.from(retryBytes)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });

  it("flushStream clears decodeDirty before awaiting decodeBusy to avoid false finalDecodeFailed", async () => {
    const cap = new MicCapture();
    const c = cap as unknown as Record<string, unknown>;
    const owned: Blob[] = [new Blob([new Uint8Array(30).fill(1)])];
    const sent: number[] = [];
    let decodeCalls = 0;
    let releaseFirstDecode!: () => void;

    const mr = new StoppableFakeRecorder((r) => {
      // requestData отдаёт хвост синхронно
      r.ondataavailable?.({ data: new Blob([new Uint8Array(10).fill(3)]) });
    });

    c.mode = "recorder";
    c.mr = mr;
    c.mrMime = "audio/mp4";
    c.streaming = true;
    c.mrChunks = owned;
    c.sentSamples = 0;
    c.onChunk = (pcm: Uint8Array) => sent.push(pcm.byteLength / 2);
    c.decodeCtx = {
      decodeAudioData: async (buf: ArrayBuffer) => {
        decodeCalls += 1;
        const n = new Uint8Array(buf).length * 100;
        if (decodeCalls === 1) {
          await new Promise<void>((res) => {
            releaseFirstDecode = res;
          });
        }
        return { getChannelData: () => new Float32Array(n) } as unknown as AudioBuffer;
      },
    };

    // 1. Запускаем нефинальный decode по первому куску (держится в decodeBusy).
    const p1 = (c.scheduleDecode as (final: boolean) => Promise<void>).call(cap, false);
    // 2. Во время decodeBusy приходит второй кусок → scheduleDecode выставляет decodeDirty = true.
    owned.push(new Blob([new Uint8Array(20).fill(2)]));
    void (c.scheduleDecode as (final: boolean) => Promise<void>).call(cap, false);
    expect(c.decodeDirty).toBe(true);

    // 3. Пользователь нажимает Стоп → flushStream() должен сбросить decodeDirty ДО ожидания decodeBusy.
    const flushP = cap.flushStream();
    // Даём arrayBuffer() внутри decodeOnce(false) дойти до decodeAudioData и ждём microtask.
    await new Promise((r) => setTimeout(r, 10));
    expect(c.decodeDirty).toBe(false);

    // 4. Первый decode завершается — параллельный decodeOnce(false) не стартует, идёт только decodeOnce(true).
    releaseFirstDecode();
    await p1;
    await flushP;

    expect(decodeCalls).toBe(2);
    expect(c.finalDecodeFailed).toBe(false);
    expect(cap.hasUndecodedTail()).toBe(false);
    expect(sent.reduce((a, b) => a + b, 0)).toBe(60 * 100);
  });
});

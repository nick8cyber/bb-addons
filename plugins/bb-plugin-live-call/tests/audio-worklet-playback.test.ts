import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { CallSession } from "../src/call-session.js";
import { CallStore } from "../src/call-store.js";
import { LiveClient } from "../src/live-client.js";
import { TurnPlayer, type PlaybackWorkletNodeLike } from "../src/ui/engine.js";

describe("AudioWorklet ring-buffer playback & PCM integrity fixes", () => {
  it("TurnPlayer с worklet не создаёт AudioBufferSourceNode и шлёт drained только после eof", () => {
    let createSourceCalls = 0;
    const ctx = {
      currentTime: 5,
      destination: {},
      createBufferSource: () => {
        createSourceCalls += 1;
        throw new Error("AudioBufferSourceNode must not be used when worklet is active");
      },
    };
    const posted: Array<Record<string, unknown>> = [];
    const worklet: PlaybackWorkletNodeLike = {
      port: {
        onmessage: null,
        postMessage(msg: unknown) {
          posted.push(msg as Record<string, unknown>);
        },
      },
      disconnect() {},
    };
    const drained: number[] = [];
    const stopped: Array<{ seq: number; ms: number }> = [];
    const player = new TurnPlayer(
      ctx as never,
      (seq) => drained.push(seq),
      (seq, ms) => stopped.push({ seq, ms }),
      worklet,
    );

    const chunk1 = new Uint8Array(24000 * 2); // 1 с
    const chunk2 = new Uint8Array(24000 * 2); // 1 с
    player.enqueue(1, chunk1);
    player.enqueue(1, chunk2);
    expect(createSourceCalls).toBe(0);
    expect(posted.filter((m) => m.type === "chunk").length).toBe(2);
    expect(drained).toEqual([]);

    // Промежуточный прогресс от worklet (12000 сэмплов = 500 мс)
    worklet.port.onmessage?.({ data: { type: "pos", turnSeq: 1, playedSamples: 12000 } } as MessageEvent);
    const pos = player.playbackPosition();
    expect(pos?.turnSeq).toBe(1);
    expect(pos?.playedMs).toBeCloseTo(500, 0);

    // Нулевой кадр конца хода (eof) уходит в worklet
    player.enqueue(1, new Uint8Array(0));
    expect(posted.some((m) => m.type === "eof" && m.turnSeq === 1)).toBe(true);
    expect(drained).toEqual([]);

    // Worklet доиграл последний сэмпл хода
    worklet.port.onmessage?.({ data: { type: "drained", turnSeq: 1, playedSamples: 48000 } } as MessageEvent);
    expect(drained).toEqual([1]);
  });

  it("TurnPlayer без worklet ждёт нулевой кадр конца хода и не шлёт ложный drained в паузе между чанками", () => {
    const sources: Array<{ onended: (() => void) | null; stop(): void }> = [];
    const ctx = {
      currentTime: 0,
      destination: {},
      createBuffer: (_c: number, len: number, rate: number) => ({
        duration: len / rate,
        getChannelData: () => new Float32Array(len),
      }),
      createBufferSource: () => {
        const s = {
          buffer: null as unknown,
          onended: null as null | (() => void),
          connect() {},
          start() {},
          stop() {
            s.onended = null;
          },
        };
        sources.push(s);
        return s;
      },
    };
    const drained: number[] = [];
    const player = new TurnPlayer(ctx as never, (seq) => drained.push(seq));

    // Чанк 1 доиграл ДО прихода чанка 2 (сетевой провал)
    player.enqueue(1, new Uint8Array(4800));
    sources[0].onended?.();
    expect(drained).toEqual([]); // раньше здесь уходил ложный playback_drained(1)

    // Пришёл чанк 2 и маркер конца хода
    player.enqueue(1, new Uint8Array(4800));
    player.enqueue(1, new Uint8Array(0));
    expect(drained).toEqual([]); // чанк 2 ещё играет
    sources[1].onended?.();
    expect(drained).toEqual([1]); // теперь ход действительно доигран
  });

  it("LiveClient склеивает нечётный байт PCM между кадрами без переворота байтов Int16 и фильтрует не-PCM", () => {
    let fakeWs: { fire(type: string, ev: unknown): void } | null = null;
    const client = new LiveClient({
      key: "k",
      model: "gemini-3.8-live",
      voice: "Algenib",
      languageCode: "ru-RU",
      systemInstruction: "test",
      wsFactory: () => {
        const listeners: Record<string, Array<(ev: unknown) => void>> = {};
        const sock = {
          readyState: 1,
          binaryType: "blob",
          addEventListener(type: string, fn: (ev: unknown) => void) {
            (listeners[type] ??= []).push(fn);
          },
          send() {},
          close() {},
          fire(type: string, ev: unknown) {
            for (const fn of listeners[type] ?? []) fn(ev);
          },
        };
        fakeWs = sock;
        return sock as unknown as WebSocket;
      },
    });

    const received: Uint8Array[] = [];
    client.on("audio", (_seq: number, pcm: Uint8Array) => {
      if (pcm.length > 0) received.push(new Uint8Array(pcm));
    });
    client.connect();

    // Два сэмпла Int16LE: [0x0102, 0x0304] -> байты [2, 1, 4, 3], разрезанные на 3 байта + 1 байт
    const part1 = Buffer.from([2, 1, 4]).toString("base64");
    const part2 = Buffer.from([3]).toString("base64");
    const nonAudio = Buffer.from([9, 9, 9, 9]).toString("base64");

    fakeWs!.fire("message", {
      data: JSON.stringify({
        serverContent: {
          modelTurn: {
            parts: [
              { inlineData: { mimeType: "image/png", data: nonAudio } },
              { inlineData: { mimeType: "audio/pcm;rate=24000", data: part1 } },
            ],
          },
        },
      }),
    });
    fakeWs!.fire("message", {
      data: JSON.stringify({
        serverContent: {
          modelTurn: {
            parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: part2 } }],
          },
        },
      }),
    });

    const combined = Buffer.concat(received.map((u) => Buffer.from(u)));
    expect([...combined]).toEqual([2, 1, 4, 3]);
    expect(combined.readInt16LE(0)).toBe(0x0102);
    expect(combined.readInt16LE(2)).toBe(0x0304);
  });

  it("CallSession пробрасывает 0-байтный маркер конца аудио-хода в sendBrowserAudio", async () => {
    vi.useFakeTimers();
    let sockRef: { fire(type: string, ev: unknown): void } | null = null;
    const chunks: Array<{ seq: number; len: number }> = [];
    const session = new CallSession({
      callId: "call_eof",
      keys: ["k1"],
      voice: "Algenib",
      languageCode: "ru-RU",
      thinkingLevel: "LOW",
      mode: "normal",
      routerInput: "text",
      maxCallMinutes: 60,
      store: new CallStore(new Database(":memory:")),
      sdk: {} as never,
      toBrowser: () => {},
      sendBrowserAudio: (seq, pcm) => chunks.push({ seq, len: pcm.length }),
      spawnCallThread: async () => null,
      advanceCallThread: async () => {},
      sayCallThread: async () => {},
      endCallThread: async () => {},
      wsFactory: () => {
        const listeners: Record<string, Array<(ev: unknown) => void>> = {};
        const sock = {
          readyState: 1,
          addEventListener(type: string, fn: (ev: unknown) => void) {
            (listeners[type] ??= []).push(fn);
          },
          send() {},
          close() {},
          fire(type: string, ev: unknown) {
            for (const fn of listeners[type] ?? []) fn(ev);
          },
        };
        sockRef = sock;
        return sock as unknown as WebSocket;
      },
    });

    await session.start();
    sockRef!.fire("message", {
      data: JSON.stringify({
        serverContent: { modelTurn: { parts: [{ inlineData: { data: Buffer.from([1, 0, 2, 0]).toString("base64") } }] } },
      }),
    });
    sockRef!.fire("message", {
      data: JSON.stringify({ serverContent: { turnComplete: true } }),
    });
    expect(chunks).toEqual([
      { seq: 1, len: 4 },
      { seq: 1, len: 0 },
    ]);
    await session.end("owner");
    vi.useRealTimers();
  });

  it("CallStore.rotate удаляет сиротские записи call_events старше 90 дней", () => {
    const db = new Database(":memory:");
    const store = new CallStore(db);
    const now = Date.now();
    const oldTs = now - 95 * 24 * 3600 * 1000;
    store.event("browser", "client_log", { event: "old" }, oldTs);
    store.event("browser", "client_log", { event: "fresh" }, now);
    store.rotate(now);
    const left = store.transcript("browser");
    expect(left.length).toBe(1);
    expect(left[0].payload).toContain("fresh");
  });
});

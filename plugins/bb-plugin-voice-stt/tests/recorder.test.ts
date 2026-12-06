import {
  MicCapture,
  type CaptureEvent,
  type MicCaptureLike,
  type RecordedAudio,
  type RecorderTake,
} from "../src/ui/capture.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createVoiceRecorder,
  dragDiscardsRetry,
  type ComposerTarget,
  type RecorderDeps,
  type RecorderSock,
} from "../src/ui/recorder.js";
import { RPC_FALLBACK_TIMEOUT_MS, RPC_SHORT_TIMEOUT_MS, rpc, setCustomRpcHandler } from "../src/ui/rpc.js";

class FakeSock implements RecorderSock {
  readyState = 0;
  sent: Array<string | Uint8Array> = [];
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  closed = false;

  open(): void {
    this.readyState = 1;
    this.onopen?.({});
  }
  send(data: string | Uint8Array): void {
    this.sent.push(data);
  }
  close(): void {
    this.closed = true;
    this.readyState = 3;
  }
  simulateMessage(frame: object): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
  simulateClose(code = 1006): void {
    this.readyState = 3;
    this.onclose?.({ code, reason: "" });
  }
  json(): Array<Record<string, unknown>> {
    return this.sent.filter((d): d is string => typeof d === "string").map((s) => JSON.parse(s));
  }
  binary(): Uint8Array[] {
    return this.sent.filter((d): d is Uint8Array => typeof d !== "string");
  }
}

class FakeCapture implements MicCaptureLike {
  unlocked = 0;
  started = 0;
  stopped = 0;
  /** Имитация pending getUserMedia — start ждёт, пока тест отопрёт гейт. */
  gate: Promise<void> | null = null;
  private cb: ((pcm: Uint8Array, level: number) => void) | null = null;
  unlock(): void {
    this.unlocked += 1;
  }
  /** Тёплый микрофон: сколько чанков «до нажатия» отдать синхронно внутри start. */
  syncEmit = 0;
  private ev: ((e: CaptureEvent) => void) | null = null;
  recorderMode = false;
  recording: RecordedAudio | null = null;
  async start(
    onChunk: (pcm: Uint8Array, level: number) => void,
    onEvent?: (e: CaptureEvent) => void,
  ): Promise<void> {
    this.started += 1;
    this.cb = onChunk;
    this.ev = onEvent ?? null;
    for (let i = 0; i < this.syncEmit; i++) onChunk(new Uint8Array(1600).fill(2), 0);
    if (this.gate !== null) await this.gate;
  }
  stop(): void {
    this.stopped += 1;
    this.cb = null;
  }
  parked = 0;
  park(): void {
    // Тёплый микрофон: в запись больше не пишем (как у MicCapture).
    this.parked += 1;
    this.cb = null;
  }
  streaming = false;
  flushes = 0;
  isStreaming(): boolean {
    return this.streaming;
  }
  async flushStream(): Promise<void> {
    this.flushes += 1;
    this.emit(1600); // хвост
  }
  /** Web Audio молчит, но звук идёт потоком (MediaRecorder + раскодирование). */
  fireStream(): void {
    this.streaming = true;
    this.ev?.({ kind: "stream", info: "recorder audio/mp4; stream test" });
  }
  /** Web Audio замолчал → запасной режим MediaRecorder. */
  fireFallback(): void {
    this.recorderMode = true;
    this.ev?.({ kind: "fallback", info: "recorder audio/mp4; test" });
  }
  isRecorderMode(): boolean {
    return this.recorderMode;
  }
  async finishRecording(): Promise<RecordedAudio | null> {
    return this.recording;
  }
  emit(bytes = 3200): void {
    this.cb?.(new Uint8Array(bytes).fill(1), 0.5);
  }
}

class FakeComposer implements ComposerTarget {
  readonly key = "composer-1";
  inserted: Array<{ text: string; at?: string }> = [];
  focused = 0;
  insert(text: string, options?: { at?: "cursor" | "end" }): void {
    this.inserted.push({ text, at: options?.at });
  }
  focus(): void {
    this.focused += 1;
  }
}

function makeRecorder(over: Partial<RecorderDeps> = {}) {
  const socks: FakeSock[] = [];
  const rpcCalls: Array<{ method: string; input: object }> = [];
  const capture = new FakeCapture();
  const responses: Record<string, unknown> = {
    liveToken: { token: "tok-1" },
    liveFallback: { ok: true, text: "фоллбэк", engine: "codex" },
  };
  const deps: RecorderDeps = {
    rpc: async (method, input = {}) => {
      rpcCalls.push({ method, input });
      return responses[method];
    },
    wsFactory: () => {
      const s = new FakeSock();
      socks.push(s);
      return s;
    },
    wsUrl: () => "wss://example.test/live-voice",
    capture,
    holdMs: 40,
    readyTimeoutMs: 300,
    reconnectTimeoutMs: 80,
    listenKeys: false,
    listenPagehide: false,
    ...over,
  };
  return { recorder: createVoiceRecorder(deps), socks, rpcCalls, capture, responses };
}

const flush = async (ms = 2): Promise<void> => {
  await new Promise((r) => setTimeout(r, ms));
};

const openWithHello = async (r: ReturnType<typeof makeRecorder>): Promise<FakeSock> => {
  const sock = r.socks[0];
  sock.open();
  await flush();
  return sock;
};

describe("voiceRecorder (§3.3, §9)", () => {
  it("pressStart opens ws, sends hello after liveToken, streams PCM", async () => {
    const r = makeRecorder();
    const composer = new FakeComposer();
    r.recorder.pressStart(composer);
    expect(r.recorder.getSnapshot().phase).toBe("recording");
    expect(r.capture.unlocked).toBe(1); // iOS: синхронно в жесте
    const sock = await openWithHello(r);
    expect(sock.json()[0]).toEqual({ type: "hello", token: "tok-1" });
    r.capture.emit();
    expect(sock.binary()).toHaveLength(1);
    r.recorder.cancel();
  });

  it("tap <400ms toggles: stays recording on release, second press ends", async () => {
    const r = makeRecorder();
    r.recorder.pressStart(new FakeComposer(), 1);
    const sock = await openWithHello(r);
    r.recorder.pressEnd({ pointerId: 1 }); // тап — запись продолжается
    expect(r.recorder.getSnapshot().phase).toBe("recording");
    r.recorder.pressStart(new FakeComposer(), 1); // повторное нажатие → end
    expect(r.recorder.getSnapshot().phase).toBe("finishing");
    expect(sock.json().at(-1)).toEqual({ type: "end" });
    r.recorder.cancel();
  });

  it("hold:true (FAB push-to-talk) — release of that pointer ends at once", async () => {
    const r = makeRecorder();
    r.recorder.pressStart(new FakeComposer(), 3, { hold: true });
    const sock = await openWithHello(r);
    expect(r.recorder.getSnapshot().holdArmed).toBe(false);
    r.recorder.pressEnd({ pointerId: 9 }); // чужой указатель — не конец
    expect(r.recorder.getSnapshot().phase).toBe("recording");
    r.recorder.pressEnd({ pointerId: 3 });
    expect(r.recorder.getSnapshot().phase).toBe("finishing");
    expect(sock.json().at(-1)).toEqual({ type: "end" });
    r.recorder.cancel();
  });

  it("BLOCKER: stray releases in toggle mode do NOT end the session", async () => {
    const r = makeRecorder();
    r.recorder.pressStart(new FakeComposer(), 1);
    await openWithHello(r);
    r.recorder.pressEnd({ pointerId: 1 }); // тап → toggle
    expect(r.recorder.getSnapshot().phase).toBe("recording");
    // Любые отпускания (клик, скролл, выделение, по оверлею) — не конец §3.3.
    r.recorder.pressEnd({ pointerId: 1 });
    r.recorder.pressEnd({ pointerId: 7 });
    r.recorder.pressEnd();
    expect(r.recorder.getSnapshot().phase).toBe("recording");
    r.recorder.cancel();
  });

  it("BLOCKER: command/footer start has no press — releases never end it", async () => {
    const r = makeRecorder();
    r.recorder.toggle(new FakeComposer());
    await openWithHello(r);
    expect(r.recorder.getSnapshot().phase).toBe("recording");
    r.recorder.pressEnd({ pointerId: 1 });
    r.recorder.pressEnd();
    expect(r.recorder.getSnapshot().phase).toBe("recording");
    r.recorder.cancel();
  });

  it("BLOCKER: hold release off-button via window still ends (same pointerId)", async () => {
    const r = makeRecorder();
    r.recorder.pressStart(new FakeComposer(), 3);
    const sock = await openWithHello(r);
    await flush(50); // > holdMs — hold-режим
    r.recorder.pressEnd({ pointerId: 3 }); // отпускание того же пальца вне кнопки
    expect(r.recorder.getSnapshot().phase).toBe("finishing");
    expect(sock.json().at(-1)).toEqual({ type: "end" });
    r.recorder.cancel();
  });

  it("hold >400ms: release ends the session", async () => {
    const r = makeRecorder();
    r.recorder.pressStart(new FakeComposer(), 1);
    const sock = await openWithHello(r);
    await flush(50); // прошло больше holdMs
    r.recorder.pressEnd({ pointerId: 1 });
    expect(sock.json().at(-1)).toEqual({ type: "end" });
    r.recorder.cancel();
  });

  it("final inserts text at end into the bound composer", async () => {
    const r = makeRecorder();
    const composer = new FakeComposer();
    r.recorder.pressStart(composer);
    const sock = await openWithHello(r);
    r.capture.emit();
    r.recorder.stop();
    sock.simulateMessage({ type: "final", text: "привет мир", engine: "gemini-live" });
    await flush();
    expect(composer.inserted).toEqual([{ text: "привет мир", at: "end" }]);
    expect(composer.focused).toBe(1);
    expect(r.recorder.getSnapshot().inserted).toBe(true);
  });

  it("final with a dead insert keeps text in the overlay (no silent loss)", async () => {
    const r = makeRecorder();
    const composer = new FakeComposer();
    composer.insert = () => {
      throw new Error("composer no longer available");
    };
    r.recorder.pressStart(composer);
    const sock = await openWithHello(r);
    r.recorder.stop();
    sock.simulateMessage({ type: "final", text: "текст", engine: "gemini-live" });
    await flush();
    expect(r.recorder.getSnapshot().finalText).toBe("текст");
    r.recorder.dismiss();
  });

  it("silence final inserts nothing", async () => {
    const r = makeRecorder();
    const composer = new FakeComposer();
    r.recorder.pressStart(composer);
    const sock = await openWithHello(r);
    r.recorder.stop();
    sock.simulateMessage({ type: "final", text: "", engine: "silence" });
    await flush();
    expect(composer.inserted).toHaveLength(0);
    expect(r.recorder.getSnapshot().phase).toBe("done");
  });

  it("repeat presses during finishing are ignored, no new session", async () => {
    const r = makeRecorder();
    r.recorder.pressStart(new FakeComposer());
    await openWithHello(r);
    r.recorder.stop();
    r.recorder.pressStart(new FakeComposer());
    r.recorder.pressStart(new FakeComposer());
    expect(r.socks).toHaveLength(1);
    expect(r.recorder.getSnapshot().ignorePulse).toBeGreaterThan(0);
    r.recorder.cancel();
  });

  it("dead socket on release → replay: new session gets hello + all PCM + end", async () => {
    const r = makeRecorder();
    r.recorder.pressStart(new FakeComposer());
    const first = await openWithHello(r);
    r.capture.emit();
    first.simulateClose();
    expect(r.recorder.getSnapshot().phase).toBe("reconnecting");
    r.recorder.stop(); // отпускание при мёртвом сокете → реплей
    const second = r.socks[1];
    second.open();
    await flush();
    const frames = second.json();
    expect(frames[0]).toEqual({ type: "hello", token: "tok-1" });
    expect(frames.at(-1)).toEqual({ type: "end" });
    expect(second.binary()).toHaveLength(1); // весь PCM реплеем
    second.simulateMessage({ type: "final", text: "реплей", engine: "gemini-live" });
    await flush();
    expect(r.recorder.getSnapshot().phase).toBe("done");
  });

  it("reconnect failure → WAV → liveFallback rpc", async () => {
    const r = makeRecorder();
    const composer = new FakeComposer();
    r.recorder.pressStart(composer);
    const first = await openWithHello(r);
    first.simulateClose();
    r.recorder.stop();
    // второй сокет не открывается — 80 мс → файловая цепочка
    await flush(120);
    expect(r.rpcCalls.some((c) => c.method === "liveFallback")).toBe(true);
    const fb = r.rpcCalls.find((c) => c.method === "liveFallback");
    expect(typeof (fb?.input as { audioBase64?: string }).audioBase64).toBe("string");
    expect(composer.inserted).toEqual([{ text: "фоллбэк", at: "end" }]);
  });

  it("micLive turns on with the first mic chunk (card: «включаю микрофон» → «говорите»)", async () => {
    const r = makeRecorder();
    r.recorder.pressStart(new FakeComposer(), 1);
    await openWithHello(r);
    expect(r.recorder.getSnapshot().micLive).toBe(false);
    r.capture.emit();
    expect(r.recorder.getSnapshot().micLive).toBe(true);
    r.recorder.cancel();
    expect(r.recorder.getSnapshot().micLive).toBe(false);
  });

  it("pre-roll: prime на касании поднимает микрофон, звук до старта уходит в запись", async () => {
    const r = makeRecorder();
    r.recorder.prime();
    expect(r.capture.started).toBe(1);
    expect(r.socks).toHaveLength(0); // сокет — только после решения «тап/удержание»
    r.capture.emit(3200);
    r.capture.emit(3200);
    expect(r.recorder.getSnapshot().phase).toBe("idle");
    r.recorder.pressStart(new FakeComposer(), 1, { hold: true });
    expect(r.capture.started).toBe(1); // повторно микрофон не поднимаем
    expect(r.recorder.getSnapshot().micLive).toBe(true);
    const sock = await openWithHello(r);
    expect(sock.binary()).toHaveLength(2); // pre-roll ушёл сразу после hello
    r.capture.emit();
    expect(sock.binary()).toHaveLength(3);
    r.recorder.cancel();
  });

  it("pre-roll: перенос (unprime) отцепляет микрофон (тёплый), звук никуда не уходит", async () => {
    const r = makeRecorder();
    r.recorder.prime();
    r.capture.emit();
    r.recorder.unprime();
    expect(r.capture.parked).toBe(1);
    r.recorder.pressStart(new FakeComposer(), 1);
    expect(r.capture.started).toBe(2); // новая запись — новый захват, без старого pre-roll
    const sock = await openWithHello(r);
    expect(sock.binary()).toHaveLength(0);
    r.recorder.cancel();
  });

  it("тёплый микрофон: конец записи паркует захват; warm=0 и releaseMic — выключают", async () => {
    const r = makeRecorder();
    r.recorder.pressStart(new FakeComposer(), 1);
    await openWithHello(r);
    r.recorder.stop();
    expect(r.capture.parked).toBeGreaterThanOrEqual(1);
    expect(r.capture.stopped).toBe(0);
    r.recorder.cancel();
    const before = r.capture.stopped;
    r.recorder.setWarmMs(0);
    expect(r.capture.stopped).toBe(before + 1);
    r.recorder.releaseMic();
    expect(r.capture.stopped).toBe(before + 2);
  });

  it("тёплый микрофон: кольцо «до нажатия», отданное синхронно в start, попадает в запись", async () => {
    const r = makeRecorder();
    r.capture.syncEmit = 3;
    r.recorder.prime();
    r.recorder.pressStart(new FakeComposer(), 1, { hold: true });
    expect(r.recorder.getSnapshot().micLive).toBe(true);
    const sock = await openWithHello(r);
    expect(sock.binary()).toHaveLength(3);
    r.recorder.cancel();
  });

  it("запасной режим: Web Audio молчит → сессия отменена, файл MediaRecorder → liveFallback → вставка", async () => {
    const r = makeRecorder();
    const composer = new FakeComposer();
    r.recorder.pressStart(composer, 1);
    const sock = await openWithHello(r);
    r.capture.fireFallback();
    expect(sock.json().at(-1)).toMatchObject({ type: "cancel" });
    expect(r.recorder.getSnapshot().micLive).toBe(true);
    expect(r.recorder.getSnapshot().notice).toContain("распознаю после записи");
    r.capture.recording = { bytes: new Uint8Array([1, 2, 3]), mimeType: "audio/mp4", filename: "live-dictation.m4a" };
    r.recorder.stop();
    await new Promise((res) => setTimeout(res, 0));
    await new Promise((res) => setTimeout(res, 0));
    const call = r.rpcCalls.find((c) => c.method === "liveFallback");
    expect(call?.input).toMatchObject({ mimeType: "audio/mp4", filename: "live-dictation.m4a" });
    expect(composer.inserted.at(-1)?.text).toBe("фоллбэк");
  });

  it("нажатие, пока висит плашка результата, закрывает её и сразу начинает новую запись", async () => {
    const r = makeRecorder();
    r.recorder.pressStart(new FakeComposer(), 1);
    const sock = await openWithHello(r);
    r.recorder.stop();
    sock.simulateMessage({ type: "final", text: "", engine: "silence" });
    expect(r.recorder.getSnapshot().phase).toBe("done");
    r.recorder.pressStart(new FakeComposer(), 2);
    expect(r.recorder.getSnapshot().phase).toBe("recording");
    r.recorder.cancel();
  });

  it("диагностика: итог вставки в запасном режиме уходит RPC clientLog (сокета нет)", async () => {
    const r = makeRecorder();
    const composer = new FakeComposer();
    r.recorder.pressStart(composer, 1);
    await openWithHello(r);
    r.capture.fireFallback();
    r.capture.recording = { bytes: new Uint8Array(2048), mimeType: "audio/mp4", filename: "live-dictation.m4a" };
    r.recorder.stop();
    for (let i = 0; i < 4; i++) await new Promise((res) => setTimeout(res, 0));
    const logs = r.rpcCalls.filter((c) => c.method === "clientLog").map((c) => (c.input as { msg: string }).msg);
    expect(logs.some((m) => m.startsWith("recorder file 2 KB audio/mp4"))).toBe(true);
    expect(logs.some((m) => /deliver: \d+ chars via .*\[recorder\] → inserted/.test(m))).toBe(true);
  });

  it("потоковый запасной захват: сессия живёт, хвост досылается до end, без петли", async () => {
    const r = makeRecorder();
    r.recorder.pressStart(new FakeComposer(), 1);
    const sock = await openWithHello(r);
    r.capture.fireStream();
    expect(sock.json().some((f) => f.type === "cancel")).toBe(false); // живая сессия не отменена
    r.capture.emit();
    r.recorder.stop();
    for (let i = 0; i < 4; i++) await new Promise((res) => setTimeout(res, 0));
    expect(r.capture.flushes).toBe(1);
    expect(sock.binary().length).toBeGreaterThanOrEqual(2); // кусок + хвост ушли в сессию
    expect(sock.json().at(-1)).toEqual({ type: "end" });
    expect(r.recorder.getSnapshot().phase).toBe("finishing");
    r.recorder.cancel();
  });

  it("cancel sends cancel and never inserts", async () => {
    const r = makeRecorder();
    const composer = new FakeComposer();
    r.recorder.pressStart(composer);
    const sock = await openWithHello(r);
    r.recorder.cancel();
    expect(sock.json().at(-1)).toEqual({ type: "cancel", reason: "user" });
    expect(r.recorder.getSnapshot().phase).toBe("idle");
    expect(composer.inserted).toHaveLength(0);
  });

  it("second start after cancel creates a fresh session, target rebinds", async () => {
    const r = makeRecorder();
    const c1 = new FakeComposer();
    const c2 = new FakeComposer();
    r.recorder.pressStart(c1);
    await openWithHello(r);
    r.recorder.cancel();
    r.recorder.pressStart(c2);
    const second = r.socks[1];
    second.open();
    await flush();
    second.simulateMessage({ type: "ready" });
    r.recorder.stop();
    second.simulateMessage({ type: "final", text: "два", engine: "gemini-live" });
    await flush();
    expect(c1.inserted).toHaveLength(0);
    expect(c2.inserted).toEqual([{ text: "два", at: "end" }]);
  });

  it("BLOCKER: cancel during pending getUserMedia — later chunks never flow", async () => {
    const capture = new FakeCapture();
    let openGate: (() => void) | undefined;
    capture.gate = new Promise<void>((res) => {
      openGate = res;
    });
    const r = makeRecorder({ capture });
    r.recorder.pressStart(new FakeComposer(), 1);
    const sock = await openWithHello(r);
    // getUserMedia ещё pending — отменяем; потом старт «оживает».
    r.recorder.cancel();
    openGate?.();
    await flush();
    capture.emit();
    expect(sock.binary()).toHaveLength(0);
    expect(r.recorder.getSnapshot().phase).toBe("idle");
  });

  it("BLOCKER: stale done-dismiss timer does not kill the next session", async () => {
    const r = makeRecorder({ doneDismissMs: 30 });
    const composer = new FakeComposer();
    r.recorder.pressStart(composer, 1);
    const first = await openWithHello(r);
    r.recorder.stop();
    first.simulateMessage({ type: "final", text: "раз", engine: "gemini-live" });
    await flush();
    expect(r.recorder.getSnapshot().phase).toBe("done");
    r.recorder.dismiss(); // таймер обязан умереть здесь, не в сессии ниже
    r.recorder.pressStart(composer, 1);
    const second = r.socks[1];
    second.open();
    await flush(50); // > doneDismissMs — протухший таймер сработал бы
    expect(r.recorder.getSnapshot().phase).toBe("recording");
    r.recorder.cancel();
  });

  it("BLOCKER: server error during finishing → client WAV fallback", async () => {
    const r = makeRecorder();
    const composer = new FakeComposer();
    r.recorder.pressStart(composer, 1);
    const sock = await openWithHello(r);
    r.capture.emit();
    r.recorder.stop();
    sock.simulateMessage({ type: "error", code: "service_unavailable", message: "gemini died" });
    await flush();
    expect(r.rpcCalls.some((c) => c.method === "liveFallback")).toBe(true);
    expect(composer.inserted).toEqual([{ text: "фоллбэк", at: "end" }]);
  });

  it("BLOCKER: replay retries on 4009, second attempt lands the session", async () => {
    const r = makeRecorder();
    r.recorder.pressStart(new FakeComposer(), 1);
    const first = await openWithHello(r);
    first.simulateClose();
    r.recorder.stop();
    const second = r.socks[1];
    second.open();
    await flush();
    second.simulateClose(4009); // сервер ещё не снёс старое соединение
    await flush(300); // ретрай ~250 мс
    const third = r.socks[2];
    third.open();
    await flush();
    expect(third.json()[0]).toEqual({ type: "hello", token: "tok-1" });
    expect(third.json().at(-1)).toEqual({ type: "end" });
    r.recorder.cancel();
  });

  it("REMARK: cancel during in-flight liveFallback does not insert", async () => {
    const r = makeRecorder();
    const composer = new FakeComposer();
    let resolveFallback: ((v: unknown) => void) | undefined;
    r.responses.liveFallback = new Promise((res) => {
      resolveFallback = res;
    });
    r.recorder.pressStart(composer, 1);
    const first = await openWithHello(r);
    first.simulateClose();
    r.recorder.stop();
    await flush(120); // reconnectTimeout прошёл — liveFallback в полёте
    r.recorder.cancel();
    resolveFallback?.({ ok: true, text: "поздний текст", engine: "codex" });
    await flush();
    expect(composer.inserted).toHaveLength(0);
    expect(r.recorder.getSnapshot().phase).toBe("idle");
  });

  it("token stays inside the hello frame only", async () => {
    const r = makeRecorder();
    r.recorder.pressStart(new FakeComposer());
    const sock = await openWithHello(r);
    r.capture.emit();
    r.recorder.stop();
    sock.simulateMessage({ type: "final", text: "x", engine: "gemini-live" });
    await flush();
    const hello = sock.sent.filter((d): d is string => typeof d === "string" && d.includes("tok-1"));
    expect(hello).toHaveLength(1);
    expect(hello[0]).toContain('"type":"hello"');
  });
});

function createFakeWindow() {
  const listeners = new Map<string, Set<(ev: unknown) => void>>();
  return {
    addEventListener(type: string, fn: (ev: unknown) => void) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: (ev: unknown) => void) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(type: string, ev: unknown = {}) {
      for (const fn of [...(listeners.get(type) ?? [])]) fn(ev);
    },
  };
}

describe("zero-loss dictation v0.1.29 (§3.2, §3.3, §4.1, §4.3а, §4.3б, P1–P2, P5–P6, P10, P12–P15)", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    setCustomRpcHandler(null);
  });

  it("ready timeout and liveToken failure degrade to local buffer without losing speech", async () => {
    // 1. Таймаут ready сверх readyTimeoutMs (hello ушёл, ready не пришёл):
    // запись не обрывается, pcm сохраняется, canReplay = false → на stop() сразу WAV в liveFallback без реплея.
    const r1 = makeRecorder({ readyTimeoutMs: 40 });
    const c1 = new FakeComposer();
    r1.recorder.pressStart(c1);
    const sock1 = await openWithHello(r1);
    r1.capture.emit(3200);
    await flush(60); // > readyTimeoutMs

    expect(r1.recorder.getSnapshot().phase).toBe("reconnecting");
    expect(r1.recorder.getSnapshot().notice).toContain("пишу локально");
    expect(sock1.closed).toBe(true);
    expect(sock1.json().some((f) => f.type === "cancel" && f.reason === "ready timeout → local buffer")).toBe(true);

    // Речь после деградации тоже попадает в локальный буфер.
    r1.capture.emit(3200);
    r1.recorder.stop();
    await flush(20);

    expect(r1.socks).toHaveLength(1); // реплей не открывал второй сокет (canReplay = false)
    const fb1 = r1.rpcCalls.find((c) => c.method === "liveFallback");
    expect(fb1).toBeDefined();
    // 2 чанка по 3200 байт + 44 байта WAV-заголовка = 6444 байт.
    const wav1 = Buffer.from(String((fb1?.input as { audioBase64?: string }).audioBase64), "base64");
    expect(wav1.byteLength).toBe(6400 + 44);
    expect(c1.inserted).toEqual([{ text: "фоллбэк", at: "end" }]);

    // 2. Транзиентный сбой liveToken: деградация в reconnecting, pcm цел, на stop() сразу WAV без реплея.
    const r2 = makeRecorder({
      rpc: async (method, input = {}) => {
        r2Rpc.push({ method, input });
        if (method === "liveToken") throw new Error("HTTP 502");
        if (method === "liveFallback") return { ok: true, text: "после сбоя токена", engine: "codex" };
        return {};
      },
    });
    const r2Rpc: Array<{ method: string; input: object }> = [];
    const c2 = new FakeComposer();
    r2.recorder.pressStart(c2);
    r2.capture.emit(3200);
    r2.socks[0].open();
    await flush(10);

    expect(r2.recorder.getSnapshot().phase).toBe("reconnecting");
    r2.capture.emit(1600);
    r2.recorder.stop();
    await flush(20);

    expect(r2.socks).toHaveLength(1);
    const fb2 = r2Rpc.find((c) => c.method === "liveFallback");
    expect(fb2).toBeDefined();
    const wav2 = Buffer.from(String((fb2?.input as { audioBase64?: string }).audioBase64), "base64");
    expect(wav2.byteLength).toBe(4800 + 44);
    expect(c2.inserted).toEqual([{ text: "после сбоя токена", at: "end" }]);
  });

  it("parallel liveToken and non-JSON gateway error keep recording alive", async () => {
    // 1. liveToken стартует синхронно параллельно с wsFactory (до sock.open()).
    const rParallel = makeRecorder();
    rParallel.recorder.pressStart(new FakeComposer());
    expect(rParallel.socks).toHaveLength(1);
    expect(rParallel.rpcCalls.some((c) => c.method === "liveToken")).toBe(true);
    rParallel.recorder.cancel();

    // 2. Не-JSON ответ шлюза 502 HTML через реальный rpc() → Error("HTTP 502"), не SyntaxError; запись жива.
    vi.stubGlobal(
      "fetch",
      async (url: unknown) => {
        if (String(url).endsWith("/liveToken")) {
          return new Response("<html><body>502 Bad Gateway</body></html>", {
            status: 502,
            headers: { "content-type": "text/html" },
          });
        }
        return new Response(
          JSON.stringify({ ok: true, result: { ok: true, text: "через фоллбэк", engine: "codex" } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    );
    await expect(rpc("liveToken", {})).rejects.toThrow("HTTP 502");

    const cHtml = new FakeComposer();
    const rHtml = makeRecorder({
      rpc: (method, input) => rpc(method, input),
    });
    rHtml.recorder.pressStart(cHtml);
    rHtml.capture.emit(3200);
    rHtml.socks[0].open();
    await flush(10);
    expect(rHtml.recorder.getSnapshot().phase).toBe("reconnecting");
    rHtml.recorder.stop();
    await flush(20);
    expect(cHtml.inserted).toEqual([{ text: "через фоллбэк", at: "end" }]);

    // 3. Таймаут RPC liveToken (RPC_SHORT_TIMEOUT_MS) через реальный rpc() не роняет запись.
    vi.useFakeTimers();
    let fallbackHit = false;
    vi.stubGlobal(
      "fetch",
      async (url: unknown, init?: { signal?: AbortSignal }) => {
        if (String(url).endsWith("/liveToken")) {
          return await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
          });
        }
        if (String(url).endsWith("/liveFallback")) {
          fallbackHit = true;
          return new Response(
            JSON.stringify({ ok: true, result: { ok: true, text: "после таймаута rpc", engine: "groq" } }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 });
      },
    );

    const cTimeout = new FakeComposer();
    const rTimeout = makeRecorder({
      rpc: (method, input) => rpc(method, input),
      readyTimeoutMs: 20_000, // выше RPC_SHORT_TIMEOUT_MS, чтобы сработал именно таймаут RPC
    });
    rTimeout.recorder.pressStart(cTimeout);
    rTimeout.capture.emit(3200);
    rTimeout.socks[0].open();
    await vi.advanceTimersByTimeAsync(RPC_SHORT_TIMEOUT_MS + 10);

    expect(rTimeout.recorder.getSnapshot().phase).toBe("reconnecting");
    rTimeout.recorder.stop();
    await vi.advanceTimersByTimeAsync(10);
    expect(fallbackHit).toBe(true);
    expect(cTimeout.inserted).toEqual([{ text: "после таймаута rpc", at: "end" }]);
  });

  it("pagehide preserves in-flight finishing, auto-stops non-empty recording and cancels empty start", async () => {
    const win = createFakeWindow();
    vi.stubGlobal("window", win);

    // 1. Пустая запись (звук не захвачен) → cancel("pagehide").
    const rEmpty = makeRecorder({ listenPagehide: true });
    rEmpty.recorder.pressStart(new FakeComposer());
    const emptySock = await openWithHello(rEmpty);
    win.dispatch("pagehide");
    expect(rEmpty.recorder.getSnapshot().phase).toBe("idle");
    expect(emptySock.json().at(-1)).toEqual({ type: "cancel", reason: "pagehide" });
    expect(rEmpty.capture.stopped).toBeGreaterThanOrEqual(1);

    // 2. Непустая запись в потоковом MediaRecorder → stop({ warm: false }) БЕЗ синхронного capture.stop() до flushStream.
    const order: string[] = [];
    let releaseFlush!: () => void;
    const streamCap = new FakeCapture();
    streamCap.streaming = true;
    streamCap.recorderMode = true;
    streamCap.flushStream = async () => {
      order.push("flushStart");
      await new Promise<void>((res) => {
        releaseFlush = res;
      });
      streamCap.emit(1600);
      order.push("flushEnd");
    };
    const origStop = streamCap.stop.bind(streamCap);
    streamCap.stop = () => {
      order.push("captureStop");
      origStop();
    };
    const cNonEmpty = new FakeComposer();
    const rNonEmpty = makeRecorder({ capture: streamCap, listenPagehide: true });
    rNonEmpty.recorder.pressStart(cNonEmpty);
    const sockNonEmpty = await openWithHello(rNonEmpty);
    streamCap.emit(3200);

    win.dispatch("pagehide");
    // Синхронный capture.stop() НЕ вызван до завершения flushStream!
    expect(order).toEqual(["flushStart"]);
    expect(streamCap.stopped).toBe(0);
    releaseFlush();
    await flush(10);
    expect(order).toEqual(["flushStart", "flushEnd", "captureStop"]);
    expect(rNonEmpty.recorder.getSnapshot().phase).toBe("finishing");
    sockNonEmpty.simulateMessage({ type: "final", text: "автостоп pagehide", engine: "gemini-live" });
    await flush();
    expect(cNonEmpty.inserted).toEqual([{ text: "автостоп pagehide", at: "end" }]);

    // 3. Летящий finishing не отменяется на pagehide (гасится только микрофон), deliver вставляет текст.
    const cFin = new FakeComposer();
    let resolveFb!: (v: unknown) => void;
    const rFin = makeRecorder({ listenPagehide: true });
    rFin.responses.liveFallback = new Promise((res) => {
      resolveFb = res;
    });
    rFin.recorder.pressStart(cFin);
    const sockFin = await openWithHello(rFin);
    rFin.capture.emit(3200);
    sockFin.simulateClose();
    rFin.recorder.stop();
    await flush(120); // liveFallback уже в полёте, phase === "finishing"
    expect(rFin.recorder.getSnapshot().phase).toBe("finishing");

    win.dispatch("pagehide");
    expect(rFin.capture.stopped).toBeGreaterThanOrEqual(1);
    expect(rFin.recorder.getSnapshot().phase).toBe("finishing");

    resolveFb({ ok: true, text: "текст после pagehide", engine: "codex" });
    await flush();
    expect(cFin.inserted).toEqual([{ text: "текст после pagehide", at: "end" }]);
    expect(rFin.recorder.getSnapshot().phase).toBe("done");
  });

  it("failed fallback retains audio for retry and delivers on second attempt", async () => {
    vi.useFakeTimers();
    const composer = new FakeComposer();
    let fbAttempt = 0;
    const r = makeRecorder({
      rpc: async (method) => {
        if (method === "liveToken") return { token: "tok-retry" };
        if (method === "liveFallback") {
          fbAttempt += 1;
          if (fbAttempt === 1) throw new Error("network down");
          return { ok: true, text: "доставлено со второго раза", engine: "codex" };
        }
        return {};
      },
      reconnectTimeoutMs: 50,
    });

    r.recorder.pressStart(composer);
    r.capture.emit(3200);
    // Сокет не открыт (canReplay === false) → stop() сразу в liveFallback.
    r.recorder.stop();
    await vi.advanceTimersByTimeAsync(10);

    expect(r.recorder.getSnapshot().phase).toBe("error");
    expect(r.recorder.getSnapshot().canRetry).toBe(true);
    expect(r.capture.stopped).toBeGreaterThanOrEqual(1);

    // Через > 8 с запись всё ещё сохранена (авто-сброса нет).
    await vi.advanceTimersByTimeAsync(10_000);
    expect(r.recorder.getSnapshot().phase).toBe("error");
    expect(r.recorder.getSnapshot().canRetry).toBe(true);

    r.recorder.retry();
    expect(r.recorder.getSnapshot().phase).toBe("finishing");
    await vi.advanceTimersByTimeAsync(10);

    expect(fbAttempt).toBe(2);
    expect(composer.inserted).toEqual([{ text: "доставлено со второго раза", at: "end" }]);
    expect(r.recorder.getSnapshot().phase).toBe("done");
    expect(r.recorder.getSnapshot().canRetry).toBe(false);
  });

  it("pagehide during recorder-mode finish keeps owned chunks and sends full file", async () => {
    const win = createFakeWindow();
    vi.stubGlobal("window", win);

    const cap = new MicCapture();
    const c = cap as unknown as Record<string, unknown>;
    const chunk1 = new Uint8Array([1, 2, 3, 4]);
    const chunk2 = new Uint8Array([5, 6, 7, 8, 9]);
    const owned: Blob[] = [new Blob([chunk1])];

    let fireFinalAndStop!: () => void;
    const mr = {
      state: "recording",
      ondataavailable: null as ((e: { data: Blob }) => void) | null,
      onstop: null as (() => void) | null,
      stop() {
        this.state = "inactive";
        fireFinalAndStop = () => {
          this.ondataavailable?.({ data: new Blob([chunk2]) });
          this.onstop?.();
        };
      },
    };
    mr.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) owned.push(e.data);
    };
    c.mode = "recorder";
    c.mr = mr;
    c.mrMime = "audio/mp4";
    c.mrChunks = owned;

    const composer = new FakeComposer();
    const rpcCalls: Array<{ method: string; input: Record<string, unknown> }> = [];
    let captureOnEvent: ((ev: CaptureEvent) => void) | undefined;
    const recorder = createVoiceRecorder({
      capture: {
        unlock: () => {},
        park: () => cap.park(0),
        stop: () => cap.stop(),
        start: async (_onChunk, onEvent) => {
          captureOnEvent = onEvent;
        },
        isRecorderMode: () => cap.isRecorderMode(),
        takeRecording: () => cap.takeRecording(),
        finishRecording: () => cap.finishRecording(),
      },
      wsFactory: () => new FakeSock(),
      wsUrl: () => "wss://example.test/live-voice",
      rpc: async (method, input = {}) => {
        rpcCalls.push({ method, input: input as Record<string, unknown> });
        if (method === "liveToken") return { token: "tok-p10" };
        if (method === "liveFallback") return { ok: true, text: "весь файл", engine: "codex" };
        return {};
      },
      listenKeys: false,
      listenPagehide: true,
    });

    recorder.pressStart(composer);
    captureOnEvent?.({ kind: "fallback", info: "recorder audio/mp4" });
    // recorder.stop() синхронно вызывает takeRecording() → finishing → finishRecording() → mr.stop().
    recorder.stop();
    expect(recorder.getSnapshot().phase).toBe("finishing");

    // Гонка: во время ожидания mr.onstop приходит pagehide → capture.stop() → discardRecorder().
    win.dispatch("pagehide");
    // owned не очищен, ondataavailable не снят!
    expect(owned).toHaveLength(1);
    expect(mr.ondataavailable).not.toBeNull();

    // Теперь приходит финальный dataavailable и onstop.
    fireFinalAndStop();
    await flush(20);

    const fb = rpcCalls.find((call) => call.method === "liveFallback");
    expect(fb).toBeDefined();
    const sentBytes = Array.from(Buffer.from(String(fb?.input.audioBase64), "base64"));
    expect(sentBytes).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(composer.inserted).toEqual([{ text: "весь файл", at: "end" }]);
  });

  it("empty recorder output uses PCM or reports browser data loss, never silence", async () => {
    // 1. Owned-массив пуст, но pcm[] непуст → уходит WAV из pcm[].
    const c1 = new FakeComposer();
    const r1 = makeRecorder();
    r1.recorder.pressStart(c1);
    await openWithHello(r1);
    r1.capture.emit(3200); // звук попал в pcm[]
    r1.capture.fireFallback();
    r1.capture.recording = null; // пустой файл MediaRecorder
    r1.recorder.stop();
    await flush(20);

    const fb1 = r1.rpcCalls.find((c) => c.method === "liveFallback");
    expect(fb1?.input).toMatchObject({ filename: "live-dictation.wav" });
    expect(c1.inserted).toEqual([{ text: "фоллбэк", at: "end" }]);

    // 2. Owned-массив пуст И pcm[] пуст → phase: "error", canRetry: false, «браузер не отдал запись»,
    // диагностика «recorder produced no data», НЕ «тишина» (engine: "silence").
    const c2 = new FakeComposer();
    const r2 = makeRecorder();
    r2.recorder.pressStart(c2);
    await openWithHello(r2);
    r2.capture.fireFallback();
    r2.capture.recording = null;
    r2.recorder.stop();
    await flush(20);

    expect(r2.recorder.getSnapshot().phase).toBe("error");
    expect(r2.recorder.getSnapshot().canRetry).toBe(false);
    expect(r2.recorder.getSnapshot().error).toContain("браузер не отдал запись");
    expect(r2.recorder.getSnapshot().engine).toBeNull();
    const logs2 = r2.rpcCalls
      .filter((c) => c.method === "clientLog")
      .map((c) => String((c.input as { msg?: string }).msg));
    expect(logs2.some((m) => m.includes("recorder produced no data"))).toBe(true);
    expect(r2.rpcCalls.some((c) => c.method === "liveFallback")).toBe(false);

    // 3. finishRecording() бросил при непустом owned-массиве → error + canRetry: true, retry() шлёт весь массив.
    const c3 = new FakeComposer();
    const owned3 = [new Blob([new Uint8Array([10, 20])]), new Blob([new Uint8Array([30, 40, 50])])];
    const cap3 = new FakeCapture();
    (cap3 as FakeCapture & { takeRecording: () => RecorderTake }).takeRecording = () => ({
      parts: owned3,
      mimeType: "audio/mp4",
      filename: "live-dictation.m4a",
    });
    cap3.finishRecording = async () => {
      throw new Error("MediaRecorder internal error");
    };
    const r3 = makeRecorder({ capture: cap3 });
    r3.recorder.pressStart(c3);
    await openWithHello(r3);
    cap3.fireFallback();
    r3.recorder.stop();
    await flush(20);

    expect(r3.recorder.getSnapshot().phase).toBe("error");
    expect(r3.recorder.getSnapshot().canRetry).toBe(true);

    r3.recorder.retry();
    await flush(20);
    const fb3 = r3.rpcCalls.find((c) => c.method === "liveFallback");
    expect(fb3).toBeDefined();
    const bytes3 = Array.from(Buffer.from(String((fb3?.input as { audioBase64?: string }).audioBase64), "base64"));
    expect(bytes3).toEqual([10, 20, 30, 40, 50]);
    expect(c3.inserted).toEqual([{ text: "фоллбэк", at: "end" }]);
  });

  it("retry is single-flight, keeps composer target and clears snapshot on delivery", async () => {
    const composer = new FakeComposer();
    let fbCalls = 0;
    let resolveSecond!: (v: unknown) => void;
    const r = makeRecorder({
      rpc: async (method) => {
        if (method === "liveToken") return { token: "tok-sf" };
        if (method === "liveFallback") {
          fbCalls += 1;
          if (fbCalls === 1) return { ok: false, code: "request_failed", message: "fail 1" };
          if (fbCalls === 2) {
            return await new Promise((res) => {
              resolveSecond = res;
            });
          }
          return { ok: true, text: "финал в исходный композер", engine: "codex" };
        }
        return {};
      },
    });

    r.recorder.pressStart(composer);
    r.capture.emit(3200);
    r.recorder.stop();
    await flush(10);
    expect(r.recorder.getSnapshot().phase).toBe("error");
    expect(r.recorder.getSnapshot().canRetry).toBe(true);
    expect(fbCalls).toBe(1);

    // Одиночный повтор: два вызова retry() подряд отправляют ровно один liveFallback.
    r.recorder.retry();
    r.recorder.retry();
    await flush(10);
    expect(fbCalls).toBe(2);
    expect(r.recorder.getSnapshot().phase).toBe("finishing");

    // Повторная ошибка снова оставляет error + canRetry.
    resolveSecond({ ok: false, code: "request_failed", message: "fail 2" });
    await flush(10);
    expect(r.recorder.getSnapshot().phase).toBe("error");
    expect(r.recorder.getSnapshot().canRetry).toBe(true);

    // Третья попытка успешна: цель вставки (composer) сохранилась, снимок очищен.
    r.recorder.retry();
    await flush(10);
    expect(fbCalls).toBe(3);
    expect(composer.inserted).toEqual([{ text: "финал в исходный композер", at: "end" }]);
    expect(r.recorder.getSnapshot().phase).toBe("done");
    expect(r.recorder.getSnapshot().canRetry).toBe(false);

    // Повторный retry() после deliver — no-op.
    r.recorder.retry();
    await flush(10);
    expect(fbCalls).toBe(3);

    // Доставка «тишина» тоже обнуляет снимок.
    let silenceCalls = 0;
    const rSilence = makeRecorder({
      rpc: async (method) => {
        if (method === "liveToken") return { token: "tok-sil" };
        if (method === "liveFallback") {
          silenceCalls += 1;
          if (silenceCalls === 1) throw new Error("net");
          return { ok: true, text: "", engine: "silence" };
        }
        return {};
      },
    });
    rSilence.recorder.pressStart(new FakeComposer());
    rSilence.capture.emit(3200);
    rSilence.recorder.stop();
    await flush(10);
    expect(rSilence.recorder.getSnapshot().canRetry).toBe(true);
    rSilence.recorder.retry();
    await flush(10);
    expect(rSilence.recorder.getSnapshot().phase).toBe("done");
    expect(rSilence.recorder.getSnapshot().canRetry).toBe(false);
    rSilence.recorder.retry();
    await flush(10);
    expect(silenceCalls).toBe(2);
  });

  it("explicit abandonment clears retry snapshot and auto-hide leaves none", async () => {
    vi.useFakeTimers();
    const win = createFakeWindow();
    vi.stubGlobal("window", win);

    const makeFailed = async () => {
      let fbCalls = 0;
      const r = makeRecorder({
        listenKeys: true,
        doneDismissMs: 50,
        rpc: async (method) => {
          if (method === "liveToken") return { token: "tok-ab" };
          if (method === "liveFallback") {
            fbCalls += 1;
            if (fbCalls === 1) throw new Error("fail once");
            return { ok: true, text: "ок", engine: "codex" };
          }
          return {};
        },
      });
      r.recorder.pressStart(new FakeComposer());
      r.capture.emit(3200);
      r.recorder.stop();
      await vi.advanceTimersByTimeAsync(10);
      expect(r.recorder.getSnapshot().phase).toBe("error");
      expect(r.recorder.getSnapshot().canRetry).toBe(true);
      return { r, getFbCalls: () => fbCalls };
    };

    // (1) Esc на плашке error с canRetry → dismiss(), снимок сброшен, retry() — no-op.
    const t1 = await makeFailed();
    win.dispatch("keydown", { key: "Escape", preventDefault() {}, stopPropagation() {} });
    expect(t1.r.recorder.getSnapshot().phase).toBe("idle");
    expect(t1.r.recorder.getSnapshot().canRetry).toBe(false);
    t1.r.recorder.retry();
    await vi.advanceTimersByTimeAsync(10);
    expect(t1.getFbCalls()).toBe(1);

    // (2) Чистая функция dragDiscardsRetry(view) = true ровно при phase === "error" && canRetry === true.
    expect(dragDiscardsRetry({ phase: "error", canRetry: true })).toBe(true);
    expect(dragDiscardsRetry({ phase: "error", canRetry: false })).toBe(false);
    expect(dragDiscardsRetry({ phase: "recording", canRetry: false })).toBe(false);
    expect(dragDiscardsRetry({ phase: "reconnecting", canRetry: false })).toBe(false);
    expect(dragDiscardsRetry({ phase: "finishing", canRetry: false })).toBe(false);
    expect(dragDiscardsRetry({ phase: "done", canRetry: false })).toBe(false);
    expect(dragDiscardsRetry({ phase: "idle", canRetry: false })).toBe(false);
    const t2 = await makeFailed();
    expect(dragDiscardsRetry(t2.r.recorder.getSnapshot())).toBe(true);
    t2.r.recorder.dismiss();
    expect(t2.r.recorder.getSnapshot().phase).toBe("idle");
    t2.r.recorder.retry();
    await vi.advanceTimersByTimeAsync(10);
    expect(t2.getFbCalls()).toBe(1);

    // (3) pressStart в error с canRetry сбрасывает снимок и стартует новую запись.
    const t3 = await makeFailed();
    t3.r.recorder.pressStart(new FakeComposer());
    expect(t3.r.recorder.getSnapshot().phase).toBe("recording");
    expect(t3.r.recorder.getSnapshot().canRetry).toBe(false);
    t3.r.recorder.cancel();

    // (4) В error с canRetry таймер авто-скрытия не взведён (через >8 с снимок цел),
    // а после успешного retry() авто-скрытие done снимка не оставляет.
    const t4 = await makeFailed();
    await vi.advanceTimersByTimeAsync(9_000);
    expect(t4.r.recorder.getSnapshot().phase).toBe("error");
    expect(t4.r.recorder.getSnapshot().canRetry).toBe(true);
    t4.r.recorder.retry();
    await vi.advanceTimersByTimeAsync(10);
    expect(t4.r.recorder.getSnapshot().phase).toBe("done");
    await vi.advanceTimersByTimeAsync(100); // > doneDismissMs (50)
    expect(t4.r.recorder.getSnapshot().phase).toBe("idle");
    expect(t4.r.recorder.getSnapshot().canRetry).toBe(false);
    t4.r.recorder.retry();
    await vi.advanceTimersByTimeAsync(10);
    expect(t4.getFbCalls()).toBe(2);
  });

  it("liveToken rejection keeps its reason: disabled fails, transient degrades", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      // 1. Ошибка «живой ввод выключен» (отклоняется ещё ДО sock.open()) → fail(), без unhandled rejection.
      const rDisabled = makeRecorder({
        rpc: async (method) => {
          if (method === "liveToken") throw new Error("живой ввод выключен в настройках плагина");
          return {};
        },
      });
      rDisabled.recorder.pressStart(new FakeComposer());
      await flush(15); // промис уже отклонён до onopen
      expect(unhandled).toHaveLength(0);
      rDisabled.socks[0].open();
      await flush(15);
      expect(rDisabled.recorder.getSnapshot().phase).toBe("error");
      expect(rDisabled.recorder.getSnapshot().canRetry).toBe(false);
      expect(rDisabled.recorder.getSnapshot().error).toContain("живой ввод выключен");

      // 2. Транзиентная ошибка (HTTP 502) → reconnecting без потери pcm, на stop() уходит WAV.
      const cTransient = new FakeComposer();
      const rTransient = makeRecorder({
        rpc: async (method) => {
          if (method === "liveToken") throw new Error("HTTP 502");
          if (method === "liveFallback") return { ok: true, text: "спасено после 502", engine: "codex" };
          return {};
        },
      });
      rTransient.recorder.pressStart(cTransient);
      rTransient.capture.emit(3200);
      await flush(15);
      expect(unhandled).toHaveLength(0);
      rTransient.socks[0].open();
      await flush(15);
      expect(rTransient.recorder.getSnapshot().phase).toBe("reconnecting");
      rTransient.recorder.stop();
      await flush(20);
      expect(cTransient.inserted).toEqual([{ text: "спасено после 502", at: "end" }]);
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("late liveFallback from cancelled recording does not insert or clobber next recording snapshot", async () => {
    // 1. PCM-путь (fileFallback): запись №1 висит в liveFallback → Esc → запись №2 → Стоп (finishing) →
    // поздний ответ №1 игнорируется, снимок №2 цел и доставляется через retry().
    let fbCall = 0;
    let resolveFb1!: (v: unknown) => void;
    let resolveFb2!: (v: unknown) => void;
    const composer = new FakeComposer();
    const r = makeRecorder({
      rpc: async (method) => {
        if (method === "liveToken") return { token: "tok-gen" };
        if (method === "liveFallback") {
          fbCall += 1;
          if (fbCall === 1) {
            return await new Promise((res) => {
              resolveFb1 = res;
            });
          }
          if (fbCall === 2) {
            return await new Promise((res) => {
              resolveFb2 = res;
            });
          }
          return { ok: true, text: "текст второй записи", engine: "codex" };
        }
        return {};
      },
    });

    // Запись №1 (hello не уходил → на stop() сразу fileFallback).
    r.recorder.pressStart(composer);
    r.capture.emit(3200);
    r.recorder.stop();
    await flush(10);
    expect(fbCall).toBe(1);
    expect(r.recorder.getSnapshot().phase).toBe("finishing");

    // Esc отменяет запись №1, пользователь сразу делает запись №2 и жмёт Стоп.
    r.recorder.cancel("esc");
    expect(r.recorder.getSnapshot().phase).toBe("idle");

    r.recorder.pressStart(composer);
    r.capture.emit(4800);
    r.recorder.stop();
    await flush(10);
    expect(fbCall).toBe(2);
    expect(r.recorder.getSnapshot().phase).toBe("finishing");

    // Приходит поздний успешный ответ записи №1 — обязан быть отброшен.
    resolveFb1({ ok: true, text: "отменённый текст 1", engine: "codex" });
    await flush(10);
    expect(composer.inserted).toHaveLength(0);
    expect(r.recorder.getSnapshot().phase).toBe("finishing");

    // Ответ записи №2 падает → снимок №2 НЕ стёрт, canRetry: true, retry() доставляет речь №2.
    resolveFb2({ ok: false, code: "request_failed", message: "временный сбой" });
    await flush(10);
    expect(r.recorder.getSnapshot().phase).toBe("error");
    expect(r.recorder.getSnapshot().canRetry).toBe(true);

    r.recorder.retry();
    await flush(10);
    expect(fbCall).toBe(3);
    expect(composer.inserted).toEqual([{ text: "текст второй записи", at: "end" }]);
    expect(r.recorder.getSnapshot().phase).toBe("done");

    // 2. Файловая ветка stop() (recMode): поздний ответ отменённой файловой записи не портит запись №2.
    let fileFbCall = 0;
    let resolveFileFb1!: (v: unknown) => void;
    let resolveFileFb2!: (v: unknown) => void;
    const composerFile = new FakeComposer();
    const rFile = makeRecorder({
      rpc: async (method) => {
        if (method === "liveToken") return { token: "tok-fgen" };
        if (method === "liveFallback") {
          fileFbCall += 1;
          if (fileFbCall === 1) {
            return await new Promise((res) => {
              resolveFileFb1 = res;
            });
          }
          return await new Promise((res) => {
            resolveFileFb2 = res;
          });
        }
        return {};
      },
    });

    rFile.recorder.pressStart(composerFile);
    rFile.capture.fireFallback();
    rFile.capture.recording = {
      bytes: new Uint8Array([1, 2, 3]),
      mimeType: "audio/mp4",
      filename: "live-dictation.m4a",
    };
    rFile.recorder.stop();
    await flush(10);
    expect(fileFbCall).toBe(1);

    rFile.recorder.cancel("esc");
    rFile.recorder.pressStart(composerFile);
    rFile.capture.fireFallback();
    rFile.capture.recording = {
      bytes: new Uint8Array([4, 5, 6, 7]),
      mimeType: "audio/mp4",
      filename: "live-dictation.m4a",
    };
    rFile.recorder.stop();
    await flush(10);
    expect(fileFbCall).toBe(2);

    resolveFileFb1({ ok: true, text: "старый файл", engine: "codex" });
    await flush(10);
    expect(composerFile.inserted).toHaveLength(0);
    expect(rFile.recorder.getSnapshot().phase).toBe("finishing");

    resolveFileFb2({ ok: true, text: "новый файл", engine: "codex" });
    await flush(10);
    expect(composerFile.inserted).toEqual([{ text: "новый файл", at: "end" }]);
    expect(rFile.recorder.getSnapshot().phase).toBe("done");
  });

  it("double onerror+onclose in openReplay and finish watchdog trigger only one fileFallback", async () => {
    vi.useFakeTimers();

    // 1. В openReplay() приходят onerror и сразу onclose → ровно один liveFallback (a.dead + single-flight).
    let fbCalls = 0;
    let resolveFb!: (v: unknown) => void;
    const composer = new FakeComposer();
    const r = makeRecorder({
      finalTimeoutMs: 50,
      rpc: async (method) => {
        if (method === "liveToken") return { token: "tok-rep" };
        if (method === "liveFallback") {
          fbCalls += 1;
          return await new Promise((res) => {
            resolveFb = res;
          });
        }
        return {};
      },
    });
    r.recorder.pressStart(composer);
    r.socks[0].open();
    await vi.advanceTimersByTimeAsync(10);
    r.capture.emit(3200);
    r.socks[0].simulateClose();
    expect(r.recorder.getSnapshot().phase).toBe("reconnecting");

    r.recorder.stop(); // запускает replayAndFinish() → socks[1]
    expect(r.socks).toHaveLength(2);
    const replaySock = r.socks[1];
    replaySock.onerror?.({});
    replaySock.simulateClose(1006);
    await vi.advanceTimersByTimeAsync(200); // > reconnectTimeoutMs (80) и > finalTimeoutMs (50)
    expect(fbCalls).toBe(1);

    resolveFb({ ok: true, text: "один фоллбэк", engine: "codex" });
    await vi.advanceTimersByTimeAsync(10);
    expect(composer.inserted).toEqual([{ text: "один фоллбэк", at: "end" }]);

    // 2. Сторож финала по умолчанию не срабатывает раньше RPC_FALLBACK_TIMEOUT_MS (70 с).
    let defaultFbCalls = 0;
    const rDefault = makeRecorder({
      rpc: async (method) => {
        if (method === "liveToken") return { token: "tok-wd" };
        if (method === "liveFallback") {
          defaultFbCalls += 1;
          return { ok: true, text: "по сторожу", engine: "codex" };
        }
        return {};
      },
    });
    rDefault.recorder.pressStart(new FakeComposer());
    rDefault.socks[0].open();
    await vi.advanceTimersByTimeAsync(10);
    rDefault.capture.emit(3200);
    rDefault.recorder.stop();
    await vi.advanceTimersByTimeAsync(RPC_FALLBACK_TIMEOUT_MS);
    expect(defaultFbCalls).toBe(0);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(defaultFbCalls).toBe(1);
  });

  it("late stale response does not break retry()", async () => {
    vi.useFakeTimers();

    let fbCall = 0;
    let resolveFirst!: (v: unknown) => void;
    let rejectFirst!: (e: unknown) => void;
    let resolveRetry!: (v: unknown) => void;
    const composer = new FakeComposer();
    const r = makeRecorder({
      rpc: async (method) => {
        if (method === "liveToken") return { token: "tok-rt" };
        if (method === "liveFallback") {
          fbCall += 1;
          if (fbCall === 1) {
            return await new Promise((res, rej) => {
              resolveFirst = res;
              rejectFirst = rej;
            });
          }
          if (fbCall === 2) {
            return { ok: false, code: "request_failed", message: "fail 2" };
          }
          return await new Promise((res) => {
            resolveRetry = res;
          });
        }
        return {};
      },
    });

    // Запись №1: liveFallback завис, пользователь отменил.
    r.recorder.pressStart(composer);
    r.capture.emit(3200);
    r.recorder.stop();
    await vi.advanceTimersByTimeAsync(10);
    expect(fbCall).toBe(1);
    r.recorder.cancel("esc");

    // Запись №2: liveFallback сразу падает → error + canRetry: true → retry() в полёте.
    r.recorder.pressStart(composer);
    r.capture.emit(3200);
    r.recorder.stop();
    await vi.advanceTimersByTimeAsync(10);
    expect(fbCall).toBe(2);
    expect(r.recorder.getSnapshot().phase).toBe("error");
    expect(r.recorder.getSnapshot().canRetry).toBe(true);

    r.recorder.retry();
    await vi.advanceTimersByTimeAsync(10);
    expect(fbCall).toBe(3);
    expect(r.recorder.getSnapshot().phase).toBe("finishing");

    // Поздний отказ от записи №1 прилетает во время retry() — не должен ронять retry().
    void resolveFirst;
    rejectFirst(new Error("late failure from recording 1"));
    await vi.advanceTimersByTimeAsync(10);
    expect(r.recorder.getSnapshot().phase).toBe("finishing");

    // Сам retry() успешно завершается и доставляет текст.
    resolveRetry({ ok: true, text: "текст после retry", engine: "codex" });
    await vi.advanceTimersByTimeAsync(10);
    expect(r.recorder.getSnapshot().phase).toBe("done");
    expect(composer.inserted).toEqual([{ text: "текст после retry", at: "end" }]);
  });

  it("prime in error+canRetry releases mic on drag/dismiss and allows next prime", async () => {
    const makeErrorCanRetry = async () => {
      const r = makeRecorder({
        rpc: async (method) => {
          if (method === "liveToken") return { token: "tok-pr" };
          if (method === "liveFallback") return { ok: false, code: "request_failed", message: "net" };
          return {};
        },
      });
      r.recorder.pressStart(new FakeComposer());
      r.capture.emit(3200);
      r.recorder.stop();
      await flush(10);
      expect(r.recorder.getSnapshot().phase).toBe("error");
      expect(r.recorder.getSnapshot().canRetry).toBe(true);
      return r;
    };

    // 1. Сценарий переноса FAB в error+canRetry: prime() → unprime() → dismiss() → микрофон припаркован,
    // standby сброшен, следующий prime() снова запускает захват.
    const r1 = await makeErrorCanRetry();
    const startsBefore = r1.capture.started;
    const parksBefore = r1.capture.parked;

    // unprime() без предварительного prime() — no-op.
    r1.recorder.unprime();
    expect(r1.capture.parked).toBe(parksBefore);

    r1.recorder.prime();
    expect(r1.capture.started).toBe(startsBefore + 1);
    r1.capture.emit(1600);

    // Перенос FAB (RecordingOverlay: unprime() затем dismiss()).
    r1.recorder.unprime();
    expect(r1.capture.parked).toBe(parksBefore + 1);
    expect(dragDiscardsRetry(r1.recorder.getSnapshot())).toBe(true);
    r1.recorder.dismiss();
    expect(r1.recorder.getSnapshot().phase).toBe("idle");
    expect(r1.recorder.getSnapshot().canRetry).toBe(false);
    // Повторного park() в dismiss() быть не должно (standby уже снят в unprime).
    expect(r1.capture.parked).toBe(parksBefore + 1);

    // Следующий prime() в idle работает (не заблокирован утёкшим standby).
    r1.recorder.prime();
    expect(r1.capture.started).toBe(startsBefore + 2);
    r1.recorder.unprime();
    expect(r1.capture.parked).toBe(parksBefore + 2);

    // 2. Прямой dismiss() (например Esc) во время активного prime() в error+canRetry тоже гасит предзахват.
    const r2 = await makeErrorCanRetry();
    const starts2 = r2.capture.started;
    const parks2 = r2.capture.parked;
    r2.recorder.prime();
    expect(r2.capture.started).toBe(starts2 + 1);
    r2.recorder.dismiss();
    expect(r2.capture.parked).toBe(parks2 + 1);
    expect(r2.recorder.getSnapshot().phase).toBe("idle");
    r2.recorder.prime();
    expect(r2.capture.started).toBe(starts2 + 2);
    r2.recorder.unprime();
  });
});

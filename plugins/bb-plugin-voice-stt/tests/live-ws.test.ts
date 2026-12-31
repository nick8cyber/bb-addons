import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AiServiceFailure, type TranscribeOutput } from "../src/contract.js";
import { LiveTokenStore } from "../src/live-token.js";
import {
  BUSY_CLOSE_CODE,
  LIVE_IDLE_TIMEOUT_MS,
  STALE_CONN_IDLE_MS,
  UNAUTHORIZED_CLOSE_CODE,
  createLiveVoiceHandler,
  pcmRms,
  type LiveSock,
  type LiveVoiceDeps,
  type LiveVoiceSessionCallbacks,
} from "../src/live-ws.js";

class FakeSock implements LiveSock {
  sent: string[] = [];
  closed = false;
  closeCode: number | undefined;
  readyState = 1; // OPEN
  send(data: string | Uint8Array): void {
    this.sent.push(typeof data === "string" ? data : Buffer.from(data).toString("utf8"));
  }
  close(code?: number): void {
    this.closed = true;
    this.closeCode = code;
  }
  frames(): Array<Record<string, unknown>> {
    return this.sent.map((s) => JSON.parse(s) as Record<string, unknown>);
  }
}

class FakeSession {
  pushed: Buffer[] = [];
  opened = false;
  cancelled = false;
  endResult: string | Error = "текст";
  callbacks: LiveVoiceSessionCallbacks;
  constructor(cb: LiveVoiceSessionCallbacks) {
    this.callbacks = cb;
  }
  open(): void {
    this.opened = true;
  }
  push(chunk: Buffer): void {
    this.pushed.push(chunk);
  }
  async end(): Promise<string> {
    if (this.endResult instanceof Error) throw this.endResult;
    return this.endResult;
  }
  cancel(): void {
    this.cancelled = true;
  }
}

const pcm = (fill: number, bytes = 3200): Buffer => Buffer.alloc(bytes, fill);
/** PCM с RMS выше порога тишины: ±1000 int16. */
const speechPcm = (): Buffer => {
  const b = Buffer.alloc(3200);
  for (let i = 0; i < 1600; i++) b.writeInt16LE(i % 2 === 0 ? 1000 : -1000, i * 2);
  return b;
};

function makeDeps(over: Partial<LiveVoiceDeps> = {}) {
  const tokens = new LiveTokenStore();
  const sessions: FakeSession[] = [];
  const fallbackCalls: Uint8Array[] = [];
  const deps: LiveVoiceDeps = {
    tokens,
    readConfig: async () => ({
      geminiKeys: ["k1", "k2"],
      geminiLiveModel: "m",
      language: null,
      transcriptionMode: "smart" as const,
      vocabulary: [],
    }),
    createSession: (opts) => {
      const s = new FakeSession(opts);
      sessions.push(s);
      return s;
    },
    fallback: async (wav) => {
      fallbackCalls.push(wav);
      return { ok: true, text: "фоллбэк", engine: "codex" } satisfies TranscribeOutput;
    },
    ...over,
  };
  return { tokens, sessions, fallbackCalls, deps };
}

type Route = ReturnType<typeof createLiveVoiceHandler>;

/** Одна фабрика на маршрут — busy-синглтон живёт в её замыкании (§4.1). */
function makeRoute(deps: LiveVoiceDeps) {
  const route = createLiveVoiceHandler(deps);
  return () => {
    const handler = route({});
    const sock = new FakeSock();
    void handler.onOpen?.(sock);
    return { handler, sock };
  };
}

function connect(deps: LiveVoiceDeps) {
  return makeRoute(deps)();
}

async function hello(_deps: LiveVoiceDeps, handler: ReturnType<typeof connect>["handler"], sock: FakeSock, token: string) {
  await handler.onMessage?.(sock, JSON.stringify({ type: "hello", token }));
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("live-ws (§4, §9)", () => {
  it("hello timeout closes 4009", async () => {
    const { deps } = makeDeps();
    const { sock } = connect(deps);
    await vi.advanceTimersByTimeAsync(3_100);
    expect(sock.closed).toBe(true);
    expect(sock.closeCode).toBe(BUSY_CLOSE_CODE);
  });

  it("bad token → error + 4401", async () => {
    const { deps } = makeDeps();
    const { handler, sock } = connect(deps);
    await hello(deps, handler, sock, "wrong");
    expect(sock.closeCode).toBe(UNAUTHORIZED_CLOSE_CODE);
    expect(sock.frames()[0]).toMatchObject({ type: "error", code: "unauthorized" });
  });

  it("valid hello opens a session; binary frames push audio", async () => {
    const { tokens, sessions, deps } = makeDeps();
    const { handler, sock } = connect(deps);
    const token = tokens.issue();
    await hello(deps, handler, sock, token);
    expect(sessions).toHaveLength(1);
    expect(sessions[0].opened).toBe(true);
    const data = pcm(1);
    await handler.onMessage?.(sock, new Uint8Array(data));
    expect(sessions[0].pushed).toHaveLength(1);
    await handler.onClose?.(sock, { code: 1000, reason: "" });
  });

  it("binary frames before hello are dropped", async () => {
    const { tokens, sessions, deps } = makeDeps();
    const { handler, sock } = connect(deps);
    await handler.onMessage?.(sock, new Uint8Array(pcm(1)));
    await hello(deps, handler, sock, tokens.issue());
    expect(sessions[0].pushed).toHaveLength(0);
    await handler.onClose?.(sock, { code: 1000, reason: "" });
  });

  it("second hello on a live connection → 4009", async () => {
    const { tokens, deps } = makeDeps();
    const { handler, sock } = connect(deps);
    await hello(deps, handler, sock, tokens.issue());
    await hello(deps, handler, sock, tokens.issue());
    expect(sock.closeCode).toBe(BUSY_CLOSE_CODE);
    await handler.onClose?.(sock, { code: 1000, reason: "" });
  });

  it("second connection while one is live → 4009 busy", async () => {
    const { tokens, deps } = makeDeps();
    const route = makeRoute(deps);
    const first = route();
    await hello(deps, first.handler, first.sock, tokens.issue());
    const second = route();
    await hello(deps, second.handler, second.sock, tokens.issue());
    expect(second.sock.closeCode).toBe(BUSY_CLOSE_CODE);
    expect(second.sock.frames().at(-1)).toMatchObject({ type: "error", code: "busy" });
    await first.handler.onClose?.(first.sock, { code: 1000, reason: "" });
    await second.handler.onClose?.(second.sock, { code: 1000, reason: "" });
  });

  it("ready and interims are forwarded", async () => {
    const { tokens, sessions, deps } = makeDeps();
    const { handler, sock } = connect(deps);
    await hello(deps, handler, sock, tokens.issue());
    sessions[0].callbacks.onSetupComplete();
    sessions[0].callbacks.onInterim("раз два");
    expect(sock.frames()).toContainEqual({ type: "ready" });
    expect(sock.frames()).toContainEqual({ type: "interim", text: "раз два" });
    await handler.onClose?.(sock, { code: 1000, reason: "" });
  });

  it("end → session.end → final gemini-live, socket closes", async () => {
    const { tokens, sessions, deps } = makeDeps();
    const { handler, sock } = connect(deps);
    await hello(deps, handler, sock, tokens.issue());
    await handler.onMessage?.(sock, new Uint8Array(speechPcm()));
    await handler.onMessage?.(sock, JSON.stringify({ type: "end" }));
    expect(sock.frames().at(-1)).toMatchObject({ type: "final", text: "текст", engine: "gemini-live" });
    expect(sock.closeCode).toBe(1000);
  });

  it("silent PCM short-circuits to silence without calling end/fallback", async () => {
    const { tokens, sessions, fallbackCalls, deps } = makeDeps();
    const { handler, sock } = connect(deps);
    await hello(deps, handler, sock, tokens.issue());
    await handler.onMessage?.(sock, new Uint8Array(pcm(0))); // тишина
    const endSpy = vi.spyOn(sessions[0], "end");
    await handler.onMessage?.(sock, JSON.stringify({ type: "end" }));
    expect(endSpy).not.toHaveBeenCalled();
    expect(fallbackCalls).toHaveLength(0);
    expect(sessions[0].cancelled).toBe(true);
    expect(sock.frames().at(-1)).toMatchObject({ type: "final", engine: "silence", text: "" });
  });

  it("interim activity + low-RMS PCM → not silence, normal finish (§4.4 расширение)", async () => {
    const { tokens, sessions, fallbackCalls, deps } = makeDeps();
    const { handler, sock } = connect(deps);
    await hello(deps, handler, sock, tokens.issue());
    sessions[0].callbacks.onSetupComplete();
    await handler.onMessage?.(sock, new Uint8Array(pcm(0))); // тихий микрофон: RMS < порога
    sessions[0].callbacks.onInterim("раз два"); // Gemini речь слышит (тихий сигнал)
    const endSpy = vi.spyOn(sessions[0], "end");
    await handler.onMessage?.(sock, JSON.stringify({ type: "end" }));
    expect(endSpy).toHaveBeenCalled(); // сессию спросили, а не отрезали как «тишину»
    expect(fallbackCalls).toHaveLength(0);
    expect(sock.frames().at(-1)).toMatchObject({ type: "final", text: "текст", engine: "gemini-live" });
  });

  it("session activity + low-RMS + empty transcript → fallback (случай §4.4б)", async () => {
    const { tokens, sessions, fallbackCalls, deps } = makeDeps();
    const { handler, sock } = connect(deps);
    await hello(deps, handler, sock, tokens.issue());
    sessions[0].callbacks.onSetupComplete();
    await handler.onMessage?.(sock, new Uint8Array(pcm(0)));
    sessions[0].callbacks.onInterim("раз два");
    sessions[0].endResult = "";
    await handler.onMessage?.(sock, JSON.stringify({ type: "end" }));
    expect(fallbackCalls).toHaveLength(1);
    expect(sock.frames().at(-1)).toMatchObject({ type: "final", text: "фоллбэк", engine: "codex", degraded: true });
  });

  it("empty transcript with real audio → fallback → final degraded", async () => {
    const { tokens, sessions, fallbackCalls, deps } = makeDeps();
    const { handler, sock } = connect(deps);
    await hello(deps, handler, sock, tokens.issue());
    await handler.onMessage?.(sock, new Uint8Array(speechPcm()));
    sessions[0].endResult = "";
    await handler.onMessage?.(sock, JSON.stringify({ type: "end" }));
    expect(fallbackCalls).toHaveLength(1);
    // WAV: 44-байт заголовок + PCM
    expect(fallbackCalls[0].byteLength).toBe(44 + 3200);
    expect(String.fromCharCode(...fallbackCalls[0].subarray(0, 4))).toBe("RIFF");
    expect(sock.frames().at(-1)).toMatchObject({
      type: "final",
      text: "фоллбэк",
      engine: "codex",
      degraded: true,
    });
  });

  it("session failure → fallback → final degraded with engine", async () => {
    const { tokens, sessions, deps } = makeDeps();
    const { handler, sock } = connect(deps);
    await hello(deps, handler, sock, tokens.issue());
    await handler.onMessage?.(sock, new Uint8Array(speechPcm()));
    sessions[0].endResult = new AiServiceFailure("timeout", "cap", "cap");
    await handler.onMessage?.(sock, JSON.stringify({ type: "end" }));
    expect(sock.frames().at(-1)).toMatchObject({ engine: "codex", degraded: true });
  });

  it("fallback failure → error frame", async () => {
    const { tokens, sessions, deps } = makeDeps({
      fallback: async () => ({ ok: false, code: "request_failed", message: "всё упало" }),
    });
    const { handler, sock } = connect(deps);
    await hello(deps, handler, sock, tokens.issue());
    await handler.onMessage?.(sock, new Uint8Array(speechPcm()));
    sessions[0].endResult = new Error("dead");
    await handler.onMessage?.(sock, JSON.stringify({ type: "end" }));
    expect(sock.frames().at(-1)).toMatchObject({ type: "error", message: "всё упало" });
  });

  it("pre-ready failure rotates to the next key and replays PCM", async () => {
    const { tokens, sessions, deps } = makeDeps();
    const { handler, sock } = connect(deps);
    await hello(deps, handler, sock, tokens.issue());
    await handler.onMessage?.(sock, new Uint8Array(speechPcm()));
    sessions[0].callbacks.onFailure(new AiServiceFailure("auth_required", "bad_key", "bad key"));
    expect(sessions).toHaveLength(2);
    expect(sessions[1].pushed).toHaveLength(1); // реплей накопленного
    expect(sock.frames().every((f) => f.type !== "error")).toBe(true);
    await handler.onClose?.(sock, { code: 1000, reason: "" });
  });

  it("post-ready failure rotates even without a telemetry callback", async () => {
    const { tokens, sessions, deps } = makeDeps();
    const { handler, sock } = connect(deps);
    await hello(deps, handler, sock, tokens.issue());
    sessions[0].callbacks.onSetupComplete();
    sessions[0].callbacks.onFailure(new AiServiceFailure("service_unavailable", "dead", "socket died"));
    expect(sessions).toHaveLength(2);
    expect(sock.closed).toBe(false);
    await handler.onClose?.(sock, { code: 1000, reason: "" });
  });

  it("cancel tears the session down without transcribing", async () => {
    const { tokens, sessions, deps } = makeDeps();
    const { handler, sock } = connect(deps);
    await hello(deps, handler, sock, tokens.issue());
    await handler.onMessage?.(sock, new Uint8Array(speechPcm()));
    await handler.onMessage?.(sock, JSON.stringify({ type: "cancel" }));
    expect(sessions[0].cancelled).toBe(true);
    expect(sock.frames().every((f) => f.type !== "final")).toBe(true);
  });

  it("diagnostics: client cancel reason and early socket close are logged", async () => {
    const logs: string[] = [];
    const { tokens, deps } = makeDeps({ log: (m) => logs.push(m) });
    const route = makeRoute(deps);
    const a = route();
    await hello(deps, a.handler, a.sock, tokens.issue());
    await a.handler.onMessage?.(a.sock, new Uint8Array(speechPcm()));
    await a.handler.onMessage?.(a.sock, JSON.stringify({ type: "cancel", reason: "client error: микрофон недоступен" }));
    expect(logs.some((l) => /cancelled by client \(client error: микрофон недоступен\) after \d+\.\ds, audio \d+ KB, ready=/.test(l))).toBe(true);
    const b = route();
    await hello(deps, b.handler, b.sock, tokens.issue());
    await b.handler.onClose?.(b.sock, { code: 1006, reason: "" });
    expect(logs.some((l) => l.startsWith("live-voice: client socket closed before end"))).toBe(true);
  });

  it("PCM cap forces finish", async () => {
    const { tokens, sessions, deps } = makeDeps({ pcmCapBytes: 4000 });
    const { handler, sock } = connect(deps);
    await hello(deps, handler, sock, tokens.issue());
    await handler.onMessage?.(sock, new Uint8Array(speechPcm()));
    await handler.onMessage?.(sock, new Uint8Array(speechPcm())); // 6400 > 4000
    expect(sock.frames().at(-1)).toMatchObject({ type: "final" });
  });

  it("socket close kills the session (no resume, §4.3а)", async () => {
    const { tokens, sessions, deps } = makeDeps();
    const route = makeRoute(deps);
    const { handler, sock } = route();
    await hello(deps, handler, sock, tokens.issue());
    await handler.onClose?.(sock, { code: 1006, reason: "" });
    expect(sessions[0].cancelled).toBe(true);
    // Слот освободился — новое подключение на том же route не busy.
    const second = route();
    await hello(deps, second.handler, second.sock, tokens.issue());
    expect(second.sock.closeCode).toBeUndefined();
    await second.handler.onClose?.(second.sock, { code: 1000, reason: "" });
  });

  it("no Gemini keys → host fallback", async () => {
    const { tokens, deps } = makeDeps({
      readConfig: async () => ({ geminiKeys: [], geminiLiveModel: "m", language: null, transcriptionMode: "smart" as const, vocabulary: [] }),
    });
    const { handler, sock } = connect(deps);
    await hello(deps, handler, sock, tokens.issue());
    expect(sock.frames().at(-1)).toMatchObject({ type: "ready" });
    await handler.onMessage?.(sock, speechPcm());
    await handler.onMessage?.(sock, JSON.stringify({ type: "end" }));
    expect(sock.frames().at(-1)).toMatchObject({ engine: "codex", degraded: true });
  });

  it("BLOCKER: dead active socket allows takeover, old session is cancelled", async () => {
    const { tokens, sessions, deps } = makeDeps();
    const route = makeRoute(deps);
    const first = route();
    await hello(deps, first.handler, first.sock, tokens.issue());
    first.sock.readyState = 3; // CLOSED — onClose сервером ещё не обработан (гонка)
    const second = route();
    await hello(deps, second.handler, second.sock, tokens.issue());
    expect(second.sock.closeCode).toBeUndefined();
    expect(sessions).toHaveLength(2);
    expect(sessions[0].cancelled).toBe(true);
    await second.handler.onClose?.(second.sock, { code: 1000, reason: "" });
  });

  it("REMARK: PCM before openSession is pushed into the session in order", async () => {
    const { tokens, sessions, deps } = makeDeps();
    const { handler, sock } = connect(deps);
    const token = tokens.issue();
    const helloPromise = hello(deps, handler, sock, token);
    // readConfig ещё летит — кадры приходят до создания сессии.
    await handler.onMessage?.(sock, new Uint8Array(speechPcm()));
    await helloPromise;
    expect(sessions[0].pushed).toHaveLength(1);
    await handler.onClose?.(sock, { code: 1000, reason: "" });
  });

  it("token never appears in outgoing frames", async () => {
    const { tokens, sessions, deps } = makeDeps();
    const { handler, sock } = connect(deps);
    const token = tokens.issue();
    await hello(deps, handler, sock, token);
    sessions[0].callbacks.onInterim("x");
    await handler.onMessage?.(sock, JSON.stringify({ type: "end" }));
    expect(sock.sent.every((f) => !f.includes(token))).toBe(true);
  });

  it("S1: stale open socket rejects takeover at 11_999ms and allows takeover at 12_000ms without late onClose harming new session", async () => {
    expect(STALE_CONN_IDLE_MS).toBe(12_000);
    const { tokens, sessions, deps } = makeDeps();
    const route = makeRoute(deps);

    const first = route();
    await hello(deps, first.handler, first.sock, tokens.issue());

    // 11 999 мс тишины — ещё живой, новому 4009 busy.
    await vi.advanceTimersByTimeAsync(11_999);
    const rejected = route();
    await hello(deps, rejected.handler, rejected.sock, tokens.issue());
    expect(rejected.sock.closeCode).toBe(BUSY_CLOSE_CODE);
    expect(rejected.sock.frames().at(-1)).toMatchObject({ type: "error", code: "busy" });
    expect(sessions).toHaveLength(1);
    expect(sessions[0].cancelled).toBe(false);

    // Ещё 1 мс (12 000 мс тишины) — вытеснение: старая сессия отменена, старый сокет закрыт.
    await vi.advanceTimersByTimeAsync(1);
    const second = route();
    await hello(deps, second.handler, second.sock, tokens.issue());
    expect(second.sock.closeCode).toBeUndefined();
    expect(sessions).toHaveLength(2);
    expect(sessions[0].cancelled).toBe(true);
    expect(first.sock.closed).toBe(true);
    expect(first.sock.closeCode).toBe(BUSY_CLOSE_CODE);

    // Позднее onClose старого сокета не трогает новую сессию.
    await first.handler.onClose?.(first.sock, { code: BUSY_CLOSE_CODE, reason: "taken over" });
    expect(sessions[1].cancelled).toBe(false);
    await second.handler.onMessage?.(second.sock, new Uint8Array(speechPcm()));
    expect(sessions[1].pushed).toHaveLength(1);

    await second.handler.onClose?.(second.sock, { code: 1000, reason: "" });
  });

  it("S2: recent diag frame blocks takeover and finishing connection blocks takeover even after 20s", async () => {
    const { tokens, sessions, deps } = makeDeps();
    const route = makeRoute(deps);

    // 1. Старый сокет прислал только diag 5 с назад (спустя 10 с от hello).
    const first = route();
    await hello(deps, first.handler, first.sock, tokens.issue());
    await vi.advanceTimersByTimeAsync(10_000);
    await first.handler.onMessage?.(first.sock, JSON.stringify({ type: "diag", msg: "ping" }));
    await vi.advanceTimersByTimeAsync(5_000);

    const probe1 = route();
    await hello(deps, probe1.handler, probe1.sock, tokens.issue());
    expect(probe1.sock.closeCode).toBe(BUSY_CLOSE_CODE);
    expect(sessions[0].cancelled).toBe(false);

    // 2. Старый сокет переходит в finishing и молчит 20 с — новому всё равно 4009.
    let resolveEnd!: (text: string) => void;
    sessions[0].end = () =>
      new Promise<string>((resolve) => {
        resolveEnd = resolve;
      });
    await first.handler.onMessage?.(first.sock, new Uint8Array(speechPcm()));
    const endPromise = first.handler.onMessage?.(first.sock, JSON.stringify({ type: "end" }));
    await vi.advanceTimersByTimeAsync(20_000);

    const probe2 = route();
    await hello(deps, probe2.handler, probe2.sock, tokens.issue());
    expect(probe2.sock.closeCode).toBe(BUSY_CLOSE_CODE);
    expect(sessions[0].cancelled).toBe(false);

    resolveEnd("готово");
    await endPromise;
  });

  it("S3: 45s idle watchdog closes with 4009 without error frame, frees slot, and resets on incoming frame", async () => {
    expect(LIVE_IDLE_TIMEOUT_MS).toBe(45_000);
    const { tokens, sessions, deps } = makeDeps();
    const route = makeRoute(deps);

    // 1. Без кадров: открыт на 44 999 мс, закрыт на 45 000 мс без error-кадра.
    const first = route();
    await hello(deps, first.handler, first.sock, tokens.issue());
    await vi.advanceTimersByTimeAsync(44_999);
    expect(first.sock.closed).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(first.sock.closed).toBe(true);
    expect(first.sock.closeCode).toBe(BUSY_CLOSE_CODE);
    expect(first.sock.frames().some((f) => f.type === "error")).toBe(false);
    expect(sessions[0].cancelled).toBe(true);

    // Следующий hello принимается свободно.
    const second = route();
    await hello(deps, second.handler, second.sock, tokens.issue());
    expect(second.sock.closeCode).toBeUndefined();

    // 2. Кадр на 40-й секунде сбрасывает отсчёт: на 84 999 мс ещё открыт, на 85 000 мс закрыт.
    await vi.advanceTimersByTimeAsync(40_000);
    await second.handler.onMessage?.(second.sock, JSON.stringify({ type: "diag", msg: "alive" }));
    await vi.advanceTimersByTimeAsync(44_999);
    expect(second.sock.closed).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(second.sock.closed).toBe(true);
    expect(second.sock.closeCode).toBe(BUSY_CLOSE_CODE);
  });

  it("S4: idle watchdog does not fire while waiting for final after end (> 45s)", async () => {
    const { tokens, sessions, deps } = makeDeps();
    const { handler, sock } = connect(deps);
    await hello(deps, handler, sock, tokens.issue());

    let resolveEnd!: (text: string) => void;
    sessions[0].end = () =>
      new Promise<string>((resolve) => {
        resolveEnd = resolve;
      });
    await handler.onMessage?.(sock, new Uint8Array(speechPcm()));
    const finishP = handler.onMessage?.(sock, JSON.stringify({ type: "end" }));

    await vi.advanceTimersByTimeAsync(60_000);
    expect(sock.closed).toBe(false);
    expect(sessions[0].cancelled).toBe(false);

    resolveEnd("долгий финал");
    await finishP;
    expect(sock.frames().at(-1)).toMatchObject({ type: "final", text: "долгий финал" });
  });
});

describe("pcmRms", () => {
  it("zero PCM → 0, constant ±1000 → 1000", () => {
    expect(pcmRms(pcm(0))).toBe(0);
    expect(pcmRms(speechPcm())).toBeCloseTo(1000, 0);
  });
});

it("replays live audio on quota after setup and keeps PCM for fallback", async () => {
  const { tokens, sessions, deps, fallbackCalls } = makeDeps({ keyEvent: vi.fn() });
  const { handler, sock } = connect(deps);
  await hello(deps, handler, sock, tokens.issue());
  sessions[0].callbacks.onSetupComplete();
  await handler.onMessage?.(sock, speechPcm());
  const fault = new AiServiceFailure("rate_limited", "quota", "limit");
  sessions[0].callbacks.onFailure(fault);
  expect(sessions[1].pushed).toEqual([speechPcm()]);
  sessions[1].callbacks.onFailure(fault);
  await handler.onMessage?.(sock, JSON.stringify({ type: "end" }));
  expect(fallbackCalls).toHaveLength(1);
  expect(sock.frames().at(-1)).toMatchObject({ engine: "codex" });
});

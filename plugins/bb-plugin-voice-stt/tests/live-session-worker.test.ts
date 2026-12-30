/**
 * Тесты `WorkerLiveGeminiSession` и `LiveSessionWorkerHost` на настоящем потоке
 * `node:worker_threads` и локальном WS-сервере `WsTestServer` (PLUG-536, V1–V4).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { AiServiceFailure } from "../src/contract.js";
import {
  AUDIO_STREAM_END_MESSAGE,
  PRE_SETUP_FAILURE_MESSAGE,
  audioMessage,
} from "../src/gemini-live.js";
import { LiveGeminiSession } from "../src/live-session.js";
import {
  LiveSessionWorkerHost,
  WORKER_PROTOCOL_VERSION,
  WORKER_SOURCE,
  WorkerLiveGeminiSession,
} from "../src/live-session-worker.js";
import { FakeWebSocket } from "./helpers.js";
import { WsTestServer, type WsTestConnection } from "./ws-test-server.js";

const API_KEY = "test-worker-secret-key-0001";
const API_KEY_2 = "test-worker-secret-key-0002";

const chunk = (fill: number, len = 3200): Buffer => Buffer.alloc(len, fill);

const activeHosts: LiveSessionWorkerHost[] = [];
const activeServers: WsTestServer[] = [];

function createHost(opts: ConstructorParameters<typeof LiveSessionWorkerHost>[0] = {}) {
  const host = new LiveSessionWorkerHost(opts);
  activeHosts.push(host);
  return host;
}

async function startServer(handler?: (conn: WsTestConnection) => void): Promise<WsTestServer> {
  const srv = await WsTestServer.start(handler);
  activeServers.push(srv);
  return srv;
}

afterEach(async () => {
  while (activeHosts.length > 0) {
    activeHosts.pop()!.dispose();
  }
  while (activeServers.length > 0) {
    await activeServers.pop()!.close();
  }
  FakeWebSocket.reset();
});

describe("WorkerLiveGeminiSession + LiveSessionWorkerHost (V1–V4, §4.3в)", { timeout: 20_000 }, () => {
  it("V1: full cycle open → push → interim → end over real worker_threads and parity with LiveGeminiSession", async () => {
    const serverFrames: Array<{ binary?: boolean; payload: unknown }> = [
      { payload: { voiceActivity: { type: "ACTIVITY_START" } } },
      { payload: { serverContent: { interimInputTranscription: { text: "прив" } } } },
      { binary: true, payload: { serverContent: { inputTranscription: { text: "привет" } } } },
      { payload: { voiceActivity: { type: "ACTIVITY_END" } } },
      { payload: { voiceActivity: { type: "ACTIVITY_START" } } },
      { payload: { serverContent: { interimInputTranscription: { text: "мир" } } } },
      { payload: { serverContent: { inputTranscription: { text: "мир!" } } } },
      { payload: { serverContent: { turnComplete: true } } },
    ];

    const c1 = chunk(11);
    const c2 = chunk(22);

    // 1. Запускаем эталонный LiveGeminiSession на FakeWebSocket.
    const refInterims: string[] = [];
    let refReady = false;
    const refSession = new LiveGeminiSession({
      apiKey: API_KEY,
      model: "gemini-3.5-transcribe-live",
      language: "ru",
      transcriptionMode: "verbatim",
      vocabulary: ["Antigravity", "Vitest"],
      wsFactory: FakeWebSocket.factory,
      onSetupComplete: () => {
        refReady = true;
      },
      onInterim: (t) => refInterims.push(t),
    });
    refSession.open();
    const refWs = FakeWebSocket.latest();
    refWs.simulateOpen();
    refWs.simulateMessage({ setupComplete: {} });
    refSession.push(c1);
    refSession.push(c2);
    const refEnd = refSession.end();
    for (const f of serverFrames) {
      if (f.binary) refWs.simulateBinaryMessage(f.payload);
      else refWs.simulateMessage(f.payload);
    }
    const refFinal = await refEnd;

    // 2. Запускаем WorkerLiveGeminiSession в настоящем worker_threads против WsTestServer.
    const srv = await startServer();
    const host = createHost();
    const workerInterims: string[] = [];
    let workerReady = false;
    let resolveReady!: () => void;
    const readyPromise = new Promise<void>((resolve) => {
      resolveReady = resolve;
    });
    const session = new WorkerLiveGeminiSession({
      host,
      wsUrl: `${srv.url}?key=${encodeURIComponent(API_KEY)}`,
      apiKey: API_KEY,
      model: "gemini-3.5-transcribe-live",
      language: "ru",
      transcriptionMode: "verbatim",
      vocabulary: ["Antigravity", "Vitest"],
      onSetupComplete: () => {
        workerReady = true;
        resolveReady();
      },
      onInterim: (t) => workerInterims.push(t),
    });
    session.open();
    const conn = await srv.nextConnection();
    await conn.waitForMessage(0); // setup
    conn.sendJson({ setupComplete: {} });
    await readyPromise;
    session.push(c1);
    session.push(c2);
    const endP = session.end();
    // Ждём setup + 2 аудио + audioStreamEnd.
    await conn.waitForMessage(3);
    for (const f of serverFrames) {
      if (f.binary) conn.sendBinaryJson(f.payload);
      else conn.sendJson(f.payload);
    }
    const workerFinal = await endP;

    expect(refReady).toBe(true);
    expect(workerReady).toBe(true);
    expect(conn.received).toEqual(refWs.sent);
    expect(conn.received[conn.received.length - 1]).toBe(AUDIO_STREAM_END_MESSAGE);
    expect(conn.received[conn.received.length - 2]).toBe(audioMessage(c2));
    expect(workerInterims).toEqual(refInterims);
    expect(workerFinal).toBe(refFinal);
    expect(workerFinal).toBe("привет мир!");
  });

  it("V1 (settle on silence): resolves empty string after settle window without turnComplete", async () => {
    const srv = await startServer();
    const host = createHost();
    const session = new WorkerLiveGeminiSession({
      host,
      wsUrl: `${srv.url}?key=${encodeURIComponent(API_KEY)}`,
      apiKey: API_KEY,
      model: "gemini-3.5-transcribe-live",
      language: null,
      transcriptionMode: "smart",
      vocabulary: [],
    });
    session.open();
    const conn = await srv.nextConnection();
    await conn.waitForMessage(0);
    conn.sendJson({ setupComplete: {} });
    const endP = session.end();
    await conn.waitForMessage(1); // audioStreamEnd
    expect(conn.received[1]).toBe(AUDIO_STREAM_END_MESSAGE);
    await expect(endP).resolves.toBe("");
  });

  it("V2: buffers push before setupComplete, ignores push after end, supports end before open and idempotent end", async () => {
    const srv = await startServer();
    const host = createHost();

    // Часть 1: push до setupComplete буферится и уходит по порядку; push после end игнорируется.
    const s1 = new WorkerLiveGeminiSession({
      host,
      wsUrl: `${srv.url}?key=${encodeURIComponent(API_KEY)}`,
      apiKey: API_KEY,
      model: "gemini-3.5-transcribe-live",
      language: null,
      transcriptionMode: "smart",
      vocabulary: [],
    });
    s1.open();
    const c1 = chunk(1, 320);
    const c2 = chunk(2, 320);
    const cIgnored = chunk(9, 320);
    s1.push(c1);
    s1.push(c2);

    const conn1 = await srv.nextConnection();
    await conn1.waitForMessage(0); // только setup до setupComplete
    expect(conn1.received).toHaveLength(1);

    const end1a = s1.end();
    const end1b = s1.end();
    expect(end1b).toBe(end1a); // повторный end() — тот же промис
    s1.push(cIgnored); // после end — игнор

    conn1.sendJson({ setupComplete: {} });
    await conn1.waitForMessage(3); // setup + c1 + c2 + audioStreamEnd
    expect(conn1.received).toHaveLength(4);
    expect(conn1.received[1]).toBe(audioMessage(c1));
    expect(conn1.received[2]).toBe(audioMessage(c2));
    expect(conn1.received[3]).toBe(AUDIO_STREAM_END_MESSAGE);

    conn1.sendJson({ serverContent: { inputTranscription: { text: "готово" }, turnComplete: true } });
    await expect(end1a).resolves.toBe("готово");

    // Часть 2: end() до open() легален.
    const s2 = new WorkerLiveGeminiSession({
      host,
      wsUrl: `${srv.url}?key=${encodeURIComponent(API_KEY)}`,
      apiKey: API_KEY,
      model: "gemini-3.5-transcribe-live",
      language: null,
      transcriptionMode: "smart",
      vocabulary: [],
    });
    const end2 = s2.end();
    const conn2 = await srv.nextConnection();
    await conn2.waitForMessage(0); // setup
    conn2.sendJson({ setupComplete: {} });
    await conn2.waitForMessage(1); // audioStreamEnd
    expect(conn2.received[1]).toBe(AUDIO_STREAM_END_MESSAGE);
    conn2.sendJson({ serverContent: { turnComplete: true } });
    await expect(end2).resolves.toBe("");
  });

  it("V2: cancel() rejects end() with live_session_cancelled, closes socket and drops late frames", async () => {
    const srv = await startServer();
    const host = createHost();
    const interims: string[] = [];
    const failures: AiServiceFailure[] = [];

    const session = new WorkerLiveGeminiSession({
      host,
      wsUrl: `${srv.url}?key=${encodeURIComponent(API_KEY)}`,
      apiKey: API_KEY,
      model: "gemini-3.5-transcribe-live",
      language: null,
      transcriptionMode: "smart",
      vocabulary: [],
      onInterim: (t) => interims.push(t),
      onFailure: (f) => failures.push(f),
    });
    session.open();
    const conn = await srv.nextConnection();
    await conn.waitForMessage(0);
    conn.sendJson({ setupComplete: {} });

    const endP = session.end();
    await conn.waitForMessage(1);
    session.cancel();

    await expect(endP).rejects.toMatchObject({
      code: "request_failed",
      detailCode: "live_session_cancelled",
    });
    // Поздние кадры после cancel отбрасываются; тестовый сервер видит закрытие сокета.
    conn.sendJson({ serverContent: { interimInputTranscription: { text: "поздний" } } });
    await conn.closed;
    expect(interims).toEqual([]);
    expect(failures).toEqual([]);
  });

  it("V3: classifies Gemini errors on main thread, handles setup timeout & pre-setup close, masks apiKey everywhere", async () => {
    const srv = await startServer();
    const logs: string[] = [];
    const host = createHost({ log: (m) => logs.push(m) });

    // 1. Кадр ошибки Gemini с квотой и ключом в тексте → rate_limited + маскировка ключа.
    const s1Failures: AiServiceFailure[] = [];
    const s1 = new WorkerLiveGeminiSession({
      host,
      wsUrl: `${srv.url}?key=${encodeURIComponent(API_KEY)}`,
      apiKey: API_KEY,
      model: "gemini-3.5-transcribe-live",
      language: null,
      transcriptionMode: "smart",
      vocabulary: [],
      log: (m) => logs.push(m),
      onFailure: (f) => s1Failures.push(f),
    });
    s1.open();
    const conn1 = await srv.nextConnection();
    await conn1.waitForMessage(0);
    conn1.sendJson({ setupComplete: {} });
    const end1 = s1.end();
    await conn1.waitForMessage(1);
    conn1.sendJson({
      error: { message: `RESOURCE_EXHAUSTED quota exceeded for key=${API_KEY} (${API_KEY})` },
    });
    await expect(end1).rejects.toMatchObject({
      code: "rate_limited",
      detailCode: "gemini_live_error",
    });
    expect(s1Failures).toHaveLength(1);
    expect(s1Failures[0]!.code).toBe("rate_limited");
    expect(s1Failures[0]!.message).not.toContain(API_KEY);

    // 2. Короткий setupTimeoutMs → timeout / gemini_live_setup_timeout.
    const s2Failures: AiServiceFailure[] = [];
    const s2 = new WorkerLiveGeminiSession({
      host,
      wsUrl: `${srv.url}?key=${encodeURIComponent(API_KEY)}`,
      apiKey: API_KEY,
      model: "gemini-3.5-transcribe-live",
      language: null,
      transcriptionMode: "smart",
      vocabulary: [],
      setupTimeoutMs: 120,
      log: (m) => logs.push(m),
      onFailure: (f) => s2Failures.push(f),
    });
    s2.open();
    const conn2 = await srv.nextConnection();
    await conn2.waitForMessage(0); // setup пришёл, но сервер не шлёт setupComplete
    const end2 = s2.end();
    await expect(end2).rejects.toMatchObject({
      code: "timeout",
      detailCode: "gemini_live_setup_timeout",
    });
    expect(s2Failures).toHaveLength(1);
    expect(s2Failures[0]!.code).toBe("timeout");
    expect(s2Failures[0]!.detailCode).toBe("gemini_live_setup_timeout");

    // 3. Закрытие сокета до setupComplete → service_unavailable / gemini_live_socket с PRE_SETUP_FAILURE_MESSAGE.
    const s3Failures: AiServiceFailure[] = [];
    const s3 = new WorkerLiveGeminiSession({
      host,
      wsUrl: `${srv.url}?key=${encodeURIComponent(API_KEY)}`,
      apiKey: API_KEY,
      model: "gemini-3.5-transcribe-live",
      language: null,
      transcriptionMode: "smart",
      vocabulary: [],
      log: (m) => logs.push(m),
      onFailure: (f) => s3Failures.push(f),
    });
    s3.open();
    const conn3 = await srv.nextConnection();
    await conn3.waitForMessage(0);
    const end3 = s3.end();
    conn3.close(1008, `bad key ${API_KEY}`);
    await expect(end3).rejects.toMatchObject({
      code: "service_unavailable",
      detailCode: "gemini_live_socket",
      message: PRE_SETUP_FAILURE_MESSAGE,
    });
    expect(s3Failures).toHaveLength(1);
    expect(s3Failures[0]!.message).toBe(PRE_SETUP_FAILURE_MESSAGE);

    // Ни один лог и ни одно сообщение ошибки не содержат ключ.
    for (const line of logs) {
      expect(line).not.toContain(API_KEY);
    }
  });

  it("V4: worker crash mid-session fails all active sessions cleanly without key leak and recovers on next session", async () => {
    const srv = await startServer();
    const hostLogs: string[] = [];

    // Обёртка над WORKER_SOURCE: роняет воркер на первом `push` с байтом 0xee (выбросом с ключами обеих сессий в тексте).
    const crashWrapper = `${WORKER_SOURCE}
parentPort.on("message", (m) => {
  if (m && m.type === "push") {
    const b = Buffer.from(m.pcm);
    if (b.length > 0 && b[0] === 0xee) {
      setTimeout(() => { throw new Error("simulated crash with " + ${JSON.stringify(API_KEY)} + " and " + ${JSON.stringify(API_KEY_2)}); }, 5);
    }
  }
});
`;
    const host = createHost({ log: (m) => hostLogs.push(m), source: crashWrapper });

    const f1: AiServiceFailure[] = [];
    const f2: AiServiceFailure[] = [];
    const s1 = new WorkerLiveGeminiSession({
      host,
      wsUrl: `${srv.url}?key=${encodeURIComponent(API_KEY)}`,
      apiKey: API_KEY,
      model: "gemini-3.5-transcribe-live",
      language: null,
      transcriptionMode: "smart",
      vocabulary: [],
      onFailure: (f) => f1.push(f),
    });
    const s2 = new WorkerLiveGeminiSession({
      host,
      wsUrl: `${srv.url}?key=${encodeURIComponent(API_KEY_2)}`,
      apiKey: API_KEY_2,
      model: "gemini-3.5-transcribe-live",
      language: null,
      transcriptionMode: "smart",
      vocabulary: [],
      onFailure: (f) => f2.push(f),
    });

    s1.open();
    s2.open();
    const conn1 = await srv.nextConnection();
    const conn2 = await srv.nextConnection();
    await conn1.waitForMessage(0);
    await conn2.waitForMessage(0);
    conn1.sendJson({ setupComplete: {} });
    conn2.sendJson({ setupComplete: {} });

    const end1 = s1.end();
    const end2 = s2.end();
    // Посылаем триггер падения через третью сессию (т.к. s1/s2 уже в end) либо до end.
    const sTrigger = new WorkerLiveGeminiSession({
      host,
      wsUrl: `${srv.url}?key=${encodeURIComponent(API_KEY)}`,
      apiKey: API_KEY,
      model: "gemini-3.5-transcribe-live",
      language: null,
      transcriptionMode: "smart",
      vocabulary: [],
    });
    sTrigger.open();
    sTrigger.push(Buffer.from([0xee, 0x01]));

    await expect(end1).rejects.toMatchObject({
      code: "service_unavailable",
      detailCode: "gemini_live_worker_exit",
    });
    await expect(end2).rejects.toMatchObject({
      code: "service_unavailable",
      detailCode: "gemini_live_worker_exit",
    });
    expect(f1).toHaveLength(1);
    expect(f2).toHaveLength(1);
    expect(f1[0]!.message).not.toContain(API_KEY);
    expect(f1[0]!.message).not.toContain(API_KEY_2);
    expect(f2[0]!.message).not.toContain(API_KEY);
    expect(f2[0]!.message).not.toContain(API_KEY_2);
    expect(hostLogs.every((l) => !l.includes(API_KEY) && !l.includes(API_KEY_2))).toBe(true);

    // Следующая сессия на том же хосте поднимает новый воркер и проходит полный цикл.
    const srv2 = await startServer();
    const sRecover = new WorkerLiveGeminiSession({
      host,
      wsUrl: `${srv2.url}?key=${encodeURIComponent(API_KEY)}`,
      apiKey: API_KEY,
      model: "gemini-3.5-transcribe-live",
      language: null,
      transcriptionMode: "smart",
      vocabulary: [],
    });
    sRecover.open();
    const connR = await srv2.nextConnection();
    await connR.waitForMessage(0);
    connR.sendJson({ setupComplete: {} });
    sRecover.push(chunk(7, 320));
    const endR = sRecover.end();
    await connR.waitForMessage(2);
    connR.sendJson({ serverContent: { inputTranscription: { text: "восстановлено" }, turnComplete: true } });
    await expect(endR).resolves.toBe("восстановлено");
    expect(hostLogs.filter((l) => l === "live-worker: started")).toHaveLength(2);
  });

  it("V4 (stale exit): error on old worker → immediate key rotation opens session on new worker → old exit does NOT kill new session", async () => {
    const srv1 = await startServer();
    const srv2 = await startServer();
    const hostLogs: string[] = [];

    // Первая сессия триггерит необработанное исключение (worker emit 'error', затем запоздалый 'exit').
    // Вторая сессия (на новом ключе) работает в новом воркере нормально.
    const errorWrapper = `${WORKER_SOURCE}
parentPort.on("message", (m) => {
  if (m && m.type === "open" && m.apiKey === ${JSON.stringify(API_KEY)}) {
    setTimeout(() => { throw new Error("uncaught worker crash"); }, 10);
  }
});
`;
    const host = createHost({ log: (m) => hostLogs.push(m), source: errorWrapper });

    let rotatedSession: WorkerLiveGeminiSession | null = null;
    const rotatedFailures: AiServiceFailure[] = [];
    const rotatedInterims: string[] = [];
    let rotatedReady!: () => void;
    const rotatedReadyP = new Promise<void>((res) => {
      rotatedReady = res;
    });

    const firstFailures: AiServiceFailure[] = [];
    const first = new WorkerLiveGeminiSession({
      host,
      wsUrl: `${srv1.url}?key=${encodeURIComponent(API_KEY)}`,
      apiKey: API_KEY,
      model: "gemini-3.5-transcribe-live",
      language: null,
      transcriptionMode: "smart",
      vocabulary: [],
      onFailure: (f) => {
        firstFailures.push(f);
        // Как в live-ws.ts при ротации ключа: синхронно открываем новую сессию в onFailure.
        rotatedSession = new WorkerLiveGeminiSession({
          host,
          wsUrl: `${srv2.url}?key=${encodeURIComponent(API_KEY_2)}`,
          apiKey: API_KEY_2,
          model: "gemini-3.5-transcribe-live",
          language: null,
          transcriptionMode: "smart",
          vocabulary: [],
          onSetupComplete: () => rotatedReady(),
          onInterim: (t) => rotatedInterims.push(t),
          onFailure: (rf) => rotatedFailures.push(rf),
        });
        rotatedSession.open();
      },
    });

    // Получаем ссылку на старый worker до его падения, чтобы явно дождаться его 'exit' и проверить terminate().
    first.open();
    const oldWorker = (
      host as unknown as {
        worker: { once: (ev: string, cb: () => void) => void; terminate: () => Promise<number> };
      }
    ).worker;
    const terminateSpy = vi.spyOn(oldWorker, "terminate");
    const oldWorkerExited = new Promise<void>((resolve) => {
      oldWorker.once("exit", () => resolve());
    });

    // Ждём подключения новой сессии после ротации и факта exit старого воркера.
    const rotatedConn = await srv2.nextConnection();
    await oldWorkerExited;
    expect(terminateSpy).toHaveBeenCalledTimes(1);

    await rotatedConn.waitForMessage(0); // setup новой сессии
    rotatedConn.sendJson({ setupComplete: {} });
    await rotatedReadyP;

    rotatedSession!.push(chunk(3, 320));
    const endRotated = rotatedSession!.end();
    await rotatedConn.waitForMessage(2); // setup + audio + audioStreamEnd
    rotatedConn.sendJson({ serverContent: { interimInputTranscription: { text: "живой" } } });
    rotatedConn.sendJson({ serverContent: { inputTranscription: { text: "живой текст" }, turnComplete: true } });

    await expect(endRotated).resolves.toBe("живой текст");
    expect(firstFailures).toHaveLength(1);
    expect(firstFailures[0]!.detailCode).toBe("gemini_live_worker_exit");
    expect(rotatedFailures).toEqual([]);
    expect(rotatedInterims.length).toBeGreaterThanOrEqual(1);
    // Лог `live-worker: exited` записан ровно один раз — на `error`, а не повторно на запоздалом `exit`.
    expect(hostLogs.filter((l) => l.startsWith("live-worker: exited"))).toHaveLength(1);
    expect(hostLogs.filter((l) => l === "live-worker: started")).toHaveLength(2);
  });

  it("V4: single worker per host across sequential sessions and repeated warm(); dispose() stops worker and fails subsequent open()", async () => {
    const srv = await startServer();
    const hostLogs: string[] = [];
    const host = createHost({ log: (m) => hostLogs.push(m) });

    host.warm();
    host.warm();
    expect(hostLogs.filter((l) => l === "live-worker: started")).toHaveLength(1);

    for (const word of ["первая", "вторая"]) {
      const s = new WorkerLiveGeminiSession({
        host,
        wsUrl: `${srv.url}?key=${encodeURIComponent(API_KEY)}`,
        apiKey: API_KEY,
        model: "gemini-3.5-transcribe-live",
        language: null,
        transcriptionMode: "smart",
        vocabulary: [],
      });
      s.open();
      const conn = await srv.nextConnection();
      await conn.waitForMessage(0);
      conn.sendJson({ setupComplete: {} });
      const endP = s.end();
      await conn.waitForMessage(1);
      conn.sendJson({ serverContent: { inputTranscription: { text: word }, turnComplete: true } });
      await expect(endP).resolves.toBe(word);
    }
    expect(hostLogs.filter((l) => l === "live-worker: started")).toHaveLength(1);

    // Активная сессия во время dispose() получает gemini_live_worker_exit.
    const activeFailures: AiServiceFailure[] = [];
    const activeSession = new WorkerLiveGeminiSession({
      host,
      wsUrl: `${srv.url}?key=${encodeURIComponent(API_KEY)}`,
      apiKey: API_KEY,
      model: "gemini-3.5-transcribe-live",
      language: null,
      transcriptionMode: "smart",
      vocabulary: [],
      onFailure: (f) => activeFailures.push(f),
    });
    activeSession.open();
    const activeEnd = activeSession.end();

    host.dispose();
    await expect(activeEnd).rejects.toMatchObject({
      code: "service_unavailable",
      detailCode: "gemini_live_worker_exit",
    });
    expect(activeFailures).toHaveLength(1);
    expect(hostLogs).toContain("live-worker: disposed");

    // warm() после dispose() — no-op, новый воркер не поднимается.
    host.warm();
    expect(hostLogs.filter((l) => l === "live-worker: started")).toHaveLength(1);

    // open() после dispose() сразу даёт gemini_live_worker_exit.
    const afterFailures: AiServiceFailure[] = [];
    const after = new WorkerLiveGeminiSession({
      host,
      wsUrl: `${srv.url}?key=${encodeURIComponent(API_KEY)}`,
      apiKey: API_KEY,
      model: "gemini-3.5-transcribe-live",
      language: null,
      transcriptionMode: "smart",
      vocabulary: [],
      onFailure: (f) => afterFailures.push(f),
    });
    after.open();
    expect(afterFailures).toHaveLength(1);
    expect(afterFailures[0]!.code).toBe("service_unavailable");
    expect(afterFailures[0]!.detailCode).toBe("gemini_live_worker_exit");
    await expect(after.end()).rejects.toMatchObject({
      code: "service_unavailable",
      detailCode: "gemini_live_worker_exit",
    });
  });

  it("P6 & P7: WORKER_PROTOCOL_VERSION is 2 and worker pacing matches LiveGeminiSession on 32s recording", async () => {
    expect(WORKER_PROTOCOL_VERSION).toBe(2);

    // 32 с = 320 чанков по 3 200 Б (300 burst + 4 порции по 5 чанков).
    const chunks: Buffer[] = [];
    for (let i = 0; i < 320; i += 1) {
      chunks.push(Buffer.alloc(3200, (i + 1) & 0xff));
    }

    // 1. Эталонный LiveGeminiSession на FakeWebSocket с фейковыми таймерами.
    let refSent: string[];
    vi.useFakeTimers();
    try {
      const refSession = new LiveGeminiSession({
        apiKey: API_KEY,
        model: "gemini-3.5-transcribe-live",
        language: "ru",
        transcriptionMode: "smart",
        vocabulary: [],
        wsFactory: FakeWebSocket.factory,
      });
      refSession.open();
      const refWs = FakeWebSocket.latest();
      refWs.simulateOpen();
      for (const c of chunks) refSession.push(c);
      const refEnd = refSession.end();
      refWs.simulateMessage({ setupComplete: {} });
      await vi.advanceTimersByTimeAsync(2_000);
      refWs.simulateMessage({ serverContent: { inputTranscription: { text: "32s ok" }, turnComplete: true } });
      await expect(refEnd).resolves.toBe("32s ok");
      refSent = [...refWs.sent];
    } finally {
      vi.useRealTimers();
    }

    // 2. WorkerLiveGeminiSession в настоящем worker_threads против WsTestServer.
    const srv = await startServer();
    const host = createHost();
    const session = new WorkerLiveGeminiSession({
      host,
      wsUrl: `${srv.url}?key=${encodeURIComponent(API_KEY)}`,
      apiKey: API_KEY,
      model: "gemini-3.5-transcribe-live",
      language: "ru",
      transcriptionMode: "smart",
      vocabulary: [],
    });
    session.open();
    // Кладём все 320 чанков и end в очередь воркера ДО setupComplete (как в refSession).
    for (const c of chunks) session.push(c);
    const endP = session.end();

    const conn = await srv.nextConnection();
    await conn.waitForMessage(0); // setup — к этому моменту push-кадры уже в очереди воркера
    await new Promise((r) => setTimeout(r, 50));

    const setupSentAt = Date.now();
    conn.sendJson({ setupComplete: {} });

    // Ждём 300-й аудиокадр (индекс 300 после setup), затем 301-й (индекс 301 = первая порция пейсинга).
    await conn.waitForMessage(300);
    await conn.waitForMessage(301);
    const secondBatchElapsedMs = Date.now() - setupSentAt;
    expect(secondBatchElapsedMs).toBeGreaterThanOrEqual(350);

    // Ждём все 320 аудиокадров + audioStreamEnd (индекс 321).
    await conn.waitForMessage(321);
    conn.sendJson({ serverContent: { inputTranscription: { text: "32s ok" }, turnComplete: true } });
    await expect(endP).resolves.toBe("32s ok");

    expect(conn.received).toEqual(refSent);
    expect(conn.received[321]).toBe(AUDIO_STREAM_END_MESSAGE);
  });
});

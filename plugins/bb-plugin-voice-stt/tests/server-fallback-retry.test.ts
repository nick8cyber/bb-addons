/**
 * Серверный ретрай транзиентного отключения хоста (PLUG-491 P8, P9; спека §4.3а).
 * Проверяет оба серверных пути к host-RPC `voice-stt.transcribe`:
 * 1) RPC `liveFallback` через `callTranscribe`;
 * 2) замыкание `liveFallback` WS-финиша (`fallback` в `createLiveVoiceHandler`).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import plugin, { HOST_RETRY_DELAY_MS } from "../server.js";
import type { LiveSock, LiveVoiceWsHandler } from "../src/live-ws.js";
import type { TranscribeOutput } from "../src/contract.js";
import { FakeWebSocket } from "./helpers.js";

class FakeLiveClientSock implements LiveSock {
  sent: string[] = [];
  closed = false;
  closeCode: number | undefined;
  readyState = 1;
  send(data: string | Uint8Array): void {
    this.sent.push(typeof data === "string" ? data : Buffer.from(data).toString("utf8"));
  }
  close(code?: number): void {
    this.closed = true;
    this.closeCode = code;
    this.readyState = 3;
  }
  frames(): Array<Record<string, unknown>> {
    return this.sent.map((s) => JSON.parse(s) as Record<string, unknown>);
  }
}

const speechPcm = (): Buffer => {
  const b = Buffer.alloc(3200);
  for (let i = 0; i < 1600; i++) b.writeInt16LE(i % 2 === 0 ? 1000 : -1000, i * 2);
  return b;
};

interface MockServerHarness {
  rpcHandlers: {
    liveToken: () => Promise<{ token: string }>;
    clientLog: (input: { msg: string }) => Promise<Record<string, never>>;
    liveFallback: (input: {
      audioBase64: string;
      filename: string;
      mimeType?: string;
    }) => Promise<TranscribeOutput>;
  };
  wsRoute: LiveVoiceWsHandler;
  hostCalls: Array<{ client: "host" | "liveHost"; method: string; input: unknown; opts: unknown }>;
  setPrimaryHostId: (id: string | null) => void;
  setHostBehavior: (
    client: "host" | "liveHost",
    fn: (method: string, input: unknown, opts: unknown) => Promise<TranscribeOutput>,
  ) => void;
}

async function setupServer(): Promise<MockServerHarness> {
  let primaryHostId: string | null = "host-1";
  const hostCalls: MockServerHarness["hostCalls"] = [];
  let hostFn: (method: string, input: unknown, opts: unknown) => Promise<TranscribeOutput> = async () => ({
    ok: true,
    text: "ok",
    engine: "codex",
  });
  let liveHostFn: (method: string, input: unknown, opts: unknown) => Promise<TranscribeOutput> = async () => ({
    ok: true,
    text: "ok",
    engine: "codex",
  });
  let clientIndex = 0;
  let capturedRpc: MockServerHarness["rpcHandlers"] | null = null;
  let capturedWs: LiveVoiceWsHandler | null = null;

  const bb = {
    settings: {
      define: () => ({
        get: async () => ({
          geminiKeys: "k-test-1",
          groqApiKey: "",
          language: "",
          geminiLiveModel: "gemini-3.5-transcribe-live",
          groqModel: "whisper-large-v3-turbo",
          transcriptionMode: "smart",
          liveInput: true,
          micWarmSeconds: 30,
          vocabularyTerms: "",
        }),
      }),
    },
    hosts: {
      experimental_client: () => {
        const clientName: "host" | "liveHost" = clientIndex++ === 0 ? "host" : "liveHost";
        return {
          call: async (method: string, input: unknown, opts: unknown) => {
            hostCalls.push({ client: clientName, method, input, opts });
            return clientName === "host"
              ? hostFn(method, input, opts)
              : liveHostFn(method, input, opts);
          },
        };
      },
    },
    sdk: {
      system: {
        config: async () => ({ primaryHostId }),
      },
    },
    experimental_aiServices: {
      register: () => {},
    },
    cli: {
      register: () => {},
    },
    http: {
      experimental_websocket: (_path: string, handler: LiveVoiceWsHandler) => {
        capturedWs = handler;
      },
    },
    rpc: {
      register: (_contract: unknown, handlers: MockServerHarness["rpcHandlers"]) => {
        capturedRpc = handlers;
      },
    },
    log: {
      info: () => {},
    },
  } as unknown as BbPluginApi;

  await plugin(bb);
  if (capturedRpc === null || capturedWs === null) {
    throw new Error("plugin did not register rpc/ws handlers");
  }
  return {
    rpcHandlers: capturedRpc,
    wsRoute: capturedWs,
    hostCalls,
    setPrimaryHostId: (id) => {
      primaryHostId = id;
    },
    setHostBehavior: (client, fn) => {
      if (client === "host") hostFn = fn;
      else liveHostFn = fn;
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  FakeWebSocket.reset();
});

describe("server host retry (§4.3а, P8–P9)", () => {
  it("RPC liveFallback via callTranscribe retries once on transient host disconnect", async () => {
    vi.useFakeTimers();
    const h = await setupServer();

    // 1. Первая попытка — «Host is not connected», повтор через HOST_RETRY_DELAY_MS успешен.
    let attempt = 0;
    h.setHostBehavior("host", async () => {
      attempt += 1;
      if (attempt === 1) throw new Error("Host is not connected");
      return { ok: true, text: "текст после ретрая", engine: "codex" };
    });

    const p = h.rpcHandlers.liveFallback({
      audioBase64: Buffer.from("wav-data").toString("base64"),
      filename: "live-dictation.wav",
    });
    await vi.advanceTimersByTimeAsync(HOST_RETRY_DELAY_MS - 100);
    expect(attempt).toBe(1);
    await vi.advanceTimersByTimeAsync(100);
    await expect(p).resolves.toEqual({ ok: true, text: "текст после ретрая", engine: "codex" });
    expect(attempt).toBe(2);

    // 2. primaryHostId() === null на первой попытке → повтор с новым hostId.
    h.hostCalls.length = 0;
    h.setPrimaryHostId(null);
    h.setHostBehavior("host", async (_m, _i, opts) => ({
      ok: true,
      text: `via ${(opts as { hostId: string }).hostId}`,
      engine: "groq",
    }));
    const pNull = h.rpcHandlers.liveFallback({
      audioBase64: Buffer.from("wav-data").toString("base64"),
      filename: "live-dictation.wav",
    });
    await vi.advanceTimersByTimeAsync(HOST_RETRY_DELAY_MS - 100);
    expect(h.hostCalls).toHaveLength(0);
    h.setPrimaryHostId("host-2");
    await vi.advanceTimersByTimeAsync(100);
    await expect(pNull).resolves.toEqual({ ok: true, text: "via host-2", engine: "groq" });
    expect(h.hostCalls).toHaveLength(1);

    // 3. Нетранзиентная ошибка не повторяется.
    let nonTransientAttempts = 0;
    h.setHostBehavior("host", async () => {
      nonTransientAttempts += 1;
      throw new Error("bad audio payload");
    });
    await expect(
      h.rpcHandlers.liveFallback({
        audioBase64: Buffer.from("wav-data").toString("base64"),
        filename: "live-dictation.wav",
      }),
    ).rejects.toThrow("bad audio payload");
    expect(nonTransientAttempts).toBe(1);

    // 4. Результат цепочки { ok: false } не повторяется.
    let softFailAttempts = 0;
    h.setHostBehavior("host", async () => {
      softFailAttempts += 1;
      return { ok: false, code: "request_failed", message: "all stages failed" };
    });
    await expect(
      h.rpcHandlers.liveFallback({
        audioBase64: Buffer.from("wav-data").toString("base64"),
        filename: "live-dictation.wav",
      }),
    ).resolves.toEqual({ ok: false, code: "request_failed", message: "all stages failed" });
    expect(softFailAttempts).toBe(1);
  });

  it("WS finish fallback retries once on transient host disconnect", async () => {
    vi.useFakeTimers();
    FakeWebSocket.reset();
    vi.stubGlobal("WebSocket", FakeWebSocket);

    const h = await setupServer();
    let liveAttempts = 0;
    h.setHostBehavior("liveHost", async () => {
      liveAttempts += 1;
      if (liveAttempts === 1) throw new Error("Host is not connected");
      return { ok: true, text: "спасено WS-фоллбэком", engine: "codex" };
    });

    const { token } = await h.rpcHandlers.liveToken();
    const conn = h.wsRoute({});
    const clientSock = new FakeLiveClientSock();
    await conn.onOpen?.(clientSock);
    await conn.onMessage?.(clientSock, JSON.stringify({ type: "hello", token }));

    // Поднимаем фейковую Gemini-сессию и имитируем пустой turnComplete на речи → WS fallback.
    const geminiWs = FakeWebSocket.latest();
    geminiWs.simulateOpen();
    geminiWs.simulateMessage({ setupComplete: {} });
    await conn.onMessage?.(clientSock, speechPcm());

    const finishPromise = Promise.resolve(conn.onMessage?.(clientSock, JSON.stringify({ type: "end" })));
    // После audioStreamEnd присылаем пустой turnComplete → мягкий провал Gemini → liveFallback.
    geminiWs.simulateMessage({ serverContent: { turnComplete: true } });

    await vi.advanceTimersByTimeAsync(HOST_RETRY_DELAY_MS - 100);
    expect(liveAttempts).toBe(1);
    await vi.advanceTimersByTimeAsync(100);
    await finishPromise;

    expect(liveAttempts).toBe(2);
    expect(clientSock.frames().at(-1)).toEqual({
      type: "final",
      text: "спасено WS-фоллбэком",
      engine: "codex",
      degraded: true,
    });
  });
});

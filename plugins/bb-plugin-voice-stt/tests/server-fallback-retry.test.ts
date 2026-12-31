/**
 * Серверный ретрай транзиентного отключения хоста (PLUG-491 P8, P9; спека §4.3а).
 * Проверяет оба серверных пути к host-RPC `voice-stt.transcribe`:
 * 1) RPC `liveFallback` через `callTranscribe`;
 * 2) замыкание `liveFallback` WS-финиша (`fallback` в `createLiveVoiceHandler`).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import plugin, {
  HOST_RETRY_DELAY_MS,
  __setLiveSessionFactoryForTests,
} from "../server.js";
import { LiveGeminiSession } from "../src/live-session.js";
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
    saveKey: (args: object) => Promise<{ id: string; created: boolean; rows: { id: string; }[]; }>;
    keyManager: (args: object) => Promise<{ id: string; }[]>;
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
  logs: string[];
  disposeHooks: Array<() => void | Promise<void>>;
  setPrimaryHostId: (id: string | null) => void;
  setHostBehavior: (
    client: "host" | "liveHost",
    fn: (method: string, input: unknown, opts: unknown) => Promise<TranscribeOutput>,
  ) => void;
}

async function setupServer(opts: { withOnDispose?: boolean; instance?: string; } = {}): Promise<MockServerHarness> {
  let primaryHostId: string | null = "host-1";
  const hostCalls: MockServerHarness["hostCalls"] = [];
  const logs: string[] = [];
  const disposeHooks: Array<() => void | Promise<void>> = [];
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

  const instance = opts.instance ?? crypto.randomUUID();
  if (!opts.instance) (await import("../../../shared/voice-keys.js")).poolFor(instance).add("gemini", "synthetic-key-for-retry");
  const bb = {
    settings: {
      define: () => ({
        get: async () => ({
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
    server: { experimental_dataDir: instance },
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
      info: (msg: string) => {
        logs.push(msg);
      },
    },
    ...(opts.withOnDispose
      ? {
          onDispose: (hook: () => void | Promise<void>) => {
            disposeHooks.push(hook);
          },
        }
      : {}),
  } as unknown as BbPluginApi;

  await plugin(bb);
  if (capturedRpc === null || capturedWs === null) {
    throw new Error("plugin did not register rpc/ws handlers");
  }
  return {
    rpcHandlers: capturedRpc,
    wsRoute: capturedWs,
    hostCalls,
    logs,
    disposeHooks,
    setPrimaryHostId: (id) => {
      primaryHostId = id;
    },
    setHostBehavior: (client, fn) => {
      if (client === "host") hostFn = fn;
      else liveHostFn = fn;
    },
  };
}

let testHome: string;
beforeEach(() => {
  testHome = mkdtempSync(join(tmpdir(), "voice-home-"));
  vi.stubEnv("HOME", testHome);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(testHome, { recursive: true, force: true });
  __setLiveSessionFactoryForTests(null);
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
    __setLiveSessionFactoryForTests(
      (options) => new LiveGeminiSession({ ...options, wsFactory: FakeWebSocket.factory }),
    );

    const h = await setupServer({ withOnDispose: true });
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
    for (const hook of h.disposeHooks) await hook();
  });

  it("V4: liveToken warms worker, bb.onDispose disposes worker, and mock bb without onDispose loads cleanly", async () => {
    // 1. Мок bb без onDispose загрузку плагина не ломает.
    const hNoDispose = await setupServer({ withOnDispose: false });
    expect(hNoDispose.disposeHooks).toHaveLength(0);

    // 2. С onDispose: liveToken прогревает воркер (live-worker: started), onDispose останавливает (live-worker: disposed).
    const h = await setupServer({ withOnDispose: true });
    expect(h.disposeHooks).toHaveLength(1);
    expect(h.logs).not.toContain("live-worker: started");

    const { token } = await h.rpcHandlers.liveToken();
    expect(typeof token).toBe("string");
    expect(h.logs.filter((l) => l === "live-worker: started")).toHaveLength(1);

    // Повторный liveToken второй воркер не создаёт.
    await h.rpcHandlers.liveToken();
    expect(h.logs.filter((l) => l === "live-worker: started")).toHaveLength(1);

    await h.disposeHooks[0]!();
    expect(h.logs).toContain("live-worker: disposed");
  });
});

it("manages shared keys via settings RPC, checks each key and returns metadata only", async () => {
  const h = await setupServer({ instance: crypto.randomUUID(), withOnDispose: true });
  const fake = vi.fn(async () => new Response("{}", { status: 200 }));
  vi.stubGlobal("fetch", fake);
  try {
    const secret = "synthetic-key-for-demo-only";
    const input = { provider: "gemini", secret, label: "Первый" };
    const result = await h.rpcHandlers.saveKey(input);
    expect(result.created).toBe(true);
    expect(JSON.stringify(result)).not.toContain(secret);
    await h.rpcHandlers.keyManager({ action: "enable", id: result.id, enabled: false });
    const duplicate = await h.rpcHandlers.saveKey({ ...input, label: "Другой" });
    expect(duplicate).toMatchObject({ created: false, id: result.id, rows: [{ label: "Первый", enabled: 0 }] });
    expect(fake).not.toHaveBeenCalled();
    await h.rpcHandlers.keyManager({ action: "enable", id: result.id, enabled: true });
    const rows = await h.rpcHandlers.keyManager({ action: "check", id: result.id });
    expect(fake).toHaveBeenCalledTimes(1);
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain(secret);
    expect(JSON.stringify(h.logs)).not.toContain(secret);
    expect(await h.rpcHandlers.keyManager({ action: "remove", id: rows[0].id })).toEqual([]);
  } finally { vi.unstubAllGlobals(); for (const release of h.disposeHooks) await release(); }
});

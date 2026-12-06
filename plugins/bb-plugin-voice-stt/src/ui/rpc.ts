/**
 * RPC-клиент фронтенда voice-stt — тот же транспорт, что у live-call
 * (src/ui/rpc.ts): POST в /api/v1/plugins/<id>/rpc/<method>, точка внедрения
 * для тестов через setCustomRpcHandler.
 */

export const RPC_ENDPOINT = "/api/v1/plugins/voice-stt/rpc";
/** Таймаут коротких RPC-вызовов (liveToken, clientLog), §4.1. */
export const RPC_SHORT_TIMEOUT_MS = 10_000;
/** Таймаут файлового фоллбэка liveFallback (включая серверный ретрай хоста), §4.1. */
export const RPC_FALLBACK_TIMEOUT_MS = 70_000;

export interface LiveTokenResult {
  token: string;
}

export type LiveFallbackResult =
  | { ok: true; text: string; engine: string }
  | { ok: false; code: string; message: string };

type RpcHandler = (method: string, input: object) => Promise<unknown>;
let customRpcHandler: RpcHandler | null = null;

export function setCustomRpcHandler(handler: RpcHandler | null): void {
  customRpcHandler = handler;
}

export async function rpc<Output>(method: string, input: object = {}): Promise<Output> {
  if (customRpcHandler) {
    return (await customRpcHandler(method, input)) as Output;
  }
  const timeoutMs = method === "liveFallback" ? RPC_FALLBACK_TIMEOUT_MS : RPC_SHORT_TIMEOUT_MS;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`RPC ${method} timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  try {
    const response = await fetch(`${RPC_ENDPOINT}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
      signal: controller.signal,
    });
    const raw = await response.text();
    type RpcEnvelope = {
      ok?: boolean;
      result?: Output;
      error?: { message?: string };
    };
    let body: RpcEnvelope | null = null;
    if (raw !== "") {
      try {
        body = JSON.parse(raw) as RpcEnvelope;
      } catch {
        body = null;
      }
    }
    if (!response.ok) {
      throw new Error(body?.error?.message ?? `HTTP ${response.status}`);
    }
    if (body === null || typeof body !== "object") {
      throw new Error(`HTTP ${response.status}`);
    }
    if (!body.ok) throw new Error(body.error?.message ?? "запрос не удался");
    return body.result as Output;
  } catch (err) {
    if (timedOut) {
      throw new Error(`RPC ${method} timed out after ${timeoutMs}ms`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

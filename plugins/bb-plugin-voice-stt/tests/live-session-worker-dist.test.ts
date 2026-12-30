/**
 * Проверка запуска воркера из собранного бандла `dist/server.js` (PLUG-536, V5, §9).
 *
 * Без `VOICE_STT_REQUIRE_DIST=1`: тест пропускается, если `dist/server.js`
 * отсутствует или устарел (нет одного из экспортов либо не совпадает
 * `WORKER_PROTOCOL_VERSION`).
 * С `VOICE_STT_REQUIRE_DIST=1`: отсутствие или устаревание сборки — строгий провал.
 */
import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { AUDIO_STREAM_END_MESSAGE } from "../src/gemini-live.js";
import { WORKER_PROTOCOL_VERSION as SRC_WORKER_PROTOCOL_VERSION } from "../src/live-session-worker.js";
import { WsTestServer } from "./ws-test-server.js";

const DIST_SERVER_URL = new URL("../dist/server.js", import.meta.url);
const DIST_SERVER_PATH = fileURLToPath(DIST_SERVER_URL);
const REQUIRE_DIST = process.env.VOICE_STT_REQUIRE_DIST === "1";

interface DistExports {
  LiveSessionWorkerHost?: typeof import("../src/live-session-worker.js").LiveSessionWorkerHost;
  WorkerLiveGeminiSession?: typeof import("../src/live-session-worker.js").WorkerLiveGeminiSession;
  WORKER_SOURCE?: string;
  WORKER_PROTOCOL_VERSION?: number;
}

const servers: WsTestServer[] = [];
const hosts: Array<{ dispose(): void }> = [];

afterEach(async () => {
  while (hosts.length > 0) hosts.pop()!.dispose();
  while (servers.length > 0) await servers.pop()!.close();
});

async function loadDistExports(): Promise<
  | { ok: true; mod: Required<DistExports> }
  | { ok: false; reason: "dist/server.js missing" | "dist/server.js stale" }
> {
  if (!existsSync(DIST_SERVER_PATH)) {
    return { ok: false, reason: "dist/server.js missing" };
  }
  const mod = (await import(pathToFileURL(DIST_SERVER_PATH).href)) as DistExports;
  if (
    typeof mod.LiveSessionWorkerHost !== "function" ||
    typeof mod.WorkerLiveGeminiSession !== "function" ||
    typeof mod.WORKER_SOURCE !== "string" ||
    mod.WORKER_PROTOCOL_VERSION !== SRC_WORKER_PROTOCOL_VERSION
  ) {
    return { ok: false, reason: "dist/server.js stale" };
  }
  return { ok: true, mod: mod as Required<DistExports> };
}

describe("dist/server.js worker bundle (V5, §4.3в, §9)", () => {
  it("runs a full live session inside worker_threads from built dist/server.js", async (ctx) => {
    const loaded = await loadDistExports();
    if (!loaded.ok) {
      if (REQUIRE_DIST) {
        throw new Error(`${loaded.reason} (VOICE_STT_REQUIRE_DIST=1)`);
      }
      ctx.skip(loaded.reason);
      return;
    }

    const { LiveSessionWorkerHost, WorkerLiveGeminiSession, WORKER_SOURCE } = loaded.mod;
    const srv = await WsTestServer.start();
    servers.push(srv);

    const host = new LiveSessionWorkerHost({ source: WORKER_SOURCE });
    hosts.push(host);

    const interims: string[] = [];
    const apiKey = "test-dist-bundle-key-0001";
    const session = new WorkerLiveGeminiSession({
      host,
      wsUrl: `${srv.url}?key=${encodeURIComponent(apiKey)}`,
      apiKey,
      model: "gemini-3.5-transcribe-live",
      language: "ru",
      transcriptionMode: "smart",
      vocabulary: ["bb"],
      onInterim: (t) => interims.push(t),
    });

    session.open();
    const conn = await srv.nextConnection();
    await conn.waitForMessage(0); // setup
    conn.sendJson({ setupComplete: {} });

    session.push(Buffer.alloc(320, 4));
    const endP = session.end();
    await conn.waitForMessage(2); // setup + audio + audioStreamEnd
    expect(conn.received[2]).toBe(AUDIO_STREAM_END_MESSAGE);

    conn.sendJson({ serverContent: { interimInputTranscription: { text: "бандл" } } });
    conn.sendJson({ serverContent: { inputTranscription: { text: "бандл работает" }, turnComplete: true } });

    await expect(endP).resolves.toBe("бандл работает");
    expect(interims).toContain("бандл");
  }, 20_000);
});

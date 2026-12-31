/**
 * bb-plugin-speak — server entry.
 *
 * Gemini keys stay in the shared server pool. Custom proxies use a separate credential.
 * One call synthesizes one chunk. The split is a pure function of the text, so
 * the client sends nothing but an index and this file re-derives the very same
 * boundaries — see `src/chunk.ts`.
 */
import { poolFor, migrateFile, classify } from "../../shared/voice-keys.js";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";

import {
  AUDIO_MIME,
  DEFAULT_MODEL,
  DEFAULT_PREFS,
  FALLBACK_MODEL,
  GEMINI_BASE_URL,
  GEMINI_VOICES,
  MAX_SPEAKABLE_CHARS,
  TTS_MODELS,
  contract,
  prefsSchema,
  type Prefs,
  type SynthesizeInput,
  type SynthesizeOutput,
} from "./src/contract.js";
import { chunkForSynthesis } from "./src/chunk.js";
import { cooldownUntil, isQuotaFailure, planModels } from "./src/model-chain.js";
import { synthesizeChunk } from "./src/gemini-tts.js";

const PREFS_KEY = "prefs";

/** Where a human is told to go when there is no key. */
const WHERE_TO_PUT_THE_KEY = "Gemini STT Live Voice → API keys";

/** Short enough to audition a voice in a second or two, long enough to judge it. */
const PROBE_TEXT = "Проверка голоса: так это будет звучать вслух.";

export const rpcContract = defineRpcContract(contract);

export default async function plugin(bb: BbPluginApi) {
  const pool = poolFor(bb.server?.experimental_dataDir);
  const settings = bb.settings.define({
    proxyKey: {
      type: "string",
      secret: true,
      label: "Custom proxy key",
      description: "Leave blank for Google. Manage Google credentials in Gemini STT Live Voice.",
    },
    baseUrl: {
      type: "string",
      label: "Proxy URL",
      description: "Leave blank to connect directly to Google.",
    },
  });

  /** The key, or undefined when it is absent or blank. Never logged. */
  const proxyKey = async (): Promise<string | undefined> => {
    const value = (await settings.get()).proxyKey;
    const trimmed = typeof value === "string" ? value.trim() : "";
    return trimmed.length > 0 ? trimmed : undefined;
  };

  /** The configured endpoint, or Google's own. Trailing slashes are a common
   *  paste artefact and would produce a double slash in the path. */
  const baseUrl = async (): Promise<string> => {
    const value = (await settings.get()).baseUrl;
    const trimmed = typeof value === "string" ? value.trim().replace(/\/+$/, "") : "";
    return trimmed.length > 0 ? trimmed : GEMINI_BASE_URL;
  };

  if (await baseUrl() === GEMINI_BASE_URL)
    migrateFile(pool, bb.server?.experimental_dataDir, "speak", "geminiApiKey", "gemini");

  else pool.migrate("speak/geminiApiKey", "gemini", () => "");

  // A custom proxy must never receive shared Google credentials.
  const candidates = async (endpoint: string, model?: string) => {
    const key = await proxyKey();
    const legacy = key ? [key] : [];
    return endpoint === GEMINI_BASE_URL ? pool.keys("gemini", model) : legacy;
  };
  const apiKey = async () => (await candidates(await baseUrl()))[0];
  const pooledSynthesis = async (input: Parameters<typeof synthesizeChunk>[0]) => {
    const endpoint = input.baseUrl ?? GEMINI_BASE_URL;
    const keys = await candidates(endpoint, input.model);
    let response: Awaited<ReturnType<typeof synthesizeChunk>> | undefined;
    for (const key of keys) {
      response = await synthesizeChunk({ ...input, apiKey: key });
      if (!response.ok && response.code === "aborted") return response;
      const outcome = response.ok ? "ok" : classify(response.code + " " + response.message);
      if (endpoint === GEMINI_BASE_URL)
        pool.record(key, outcome, response.ok ? 0 : response.retryAfterMs, undefined, input.model);
      if (response.ok || outcome === "error") break;
    }
    if (!response && (await candidates(endpoint)).length)
      return { ok: false as const, code: "rate_limited" as const, quotaScope: "burst" as const, message: "All keys are cooling down for this model" };
    return response ?? { ok: false as const, code: "request_failed" as const, message: "No keys available" };
  };

  /**
   * Which models are known to be out of quota, and until when. Kept in kv so
   * the knowledge survives a reload and so the other chunks of the same
   * message do not each re-discover it at the cost of a wasted round trip.
   */
  /**
   * One key per model rather than a map: five chunks can be in flight at once
   * and a read-modify-write on a shared map would be a lost update waiting to
   * happen the moment this holds anything but a timestamp.
   */
  const cooldownKey = (model: string): string => `quota-cooldown:${model}`;
  const cooldownFor = async (model: string): Promise<number> => {
    const until = await bb.storage.kv.get<unknown>(cooldownKey(model));
    return typeof until === "number" && Number.isFinite(until) ? until : 0;
  };
  const markExhausted = async (
    model: string,
    failure: { quotaScope?: "day" | "burst"; retryAfterMs?: number },
  ): Promise<void> => {
    const until = cooldownUntil(failure);
    await bb.storage.kv.set(cooldownKey(model), until);
    bb.log.warn(
      `${model} benched until ${new Date(until).toISOString()} ` +
        `(${failure.quotaScope === "day" ? "daily allowance spent" : "burst limit"})`,
    );
  };

  /** Non-secret preferences live in kv; anything unreadable becomes defaults. */
  const readPrefs = async (): Promise<Prefs> => {
    const stored = await bb.storage.kv.get<unknown>(PREFS_KEY);
    if (stored === undefined) return DEFAULT_PREFS;
    const parsed = prefsSchema.safeParse(stored);
    // Deliberately no rewriting of a saved model here. An earlier version
    // forced 2.5 back to 3.1 on every read, which made 2.5 impossible to
    // choose — and it is now the fallback, so it has to survive being stored.
    if (parsed.success) return parsed.data;
    const legacy = typeof stored === "object" && stored !== null ? (stored as Record<string, unknown>) : {};
    const migrated: Prefs = {
      voice: typeof legacy.voice === "string" ? legacy.voice : DEFAULT_PREFS.voice,
      model: typeof legacy.model === "string" && legacy.model.length > 0
        ? legacy.model
        : DEFAULT_PREFS.model,
      fallbackModel: typeof legacy.fallbackModel === "string"
        ? legacy.fallbackModel
        : DEFAULT_PREFS.fallbackModel,
      browserRate:
        typeof legacy.browserRate === "number"
          ? legacy.browserRate
          : typeof legacy.speakingRate === "number"
            ? legacy.speakingRate
            : DEFAULT_PREFS.browserRate,
      fallbackEnabled:
        typeof legacy.fallbackEnabled === "boolean"
          ? legacy.fallbackEnabled
          : DEFAULT_PREFS.fallbackEnabled,
    };
    const validated = prefsSchema.safeParse(migrated);
    const result = validated.success ? validated.data : DEFAULT_PREFS;
    bb.log.info(`migrated legacy speak preferences to current schema (voice ${result.voice}, model ${result.model})`);
    await bb.storage.kv.set(PREFS_KEY, result);
    return result;
  };

  const notConfigured = () => ({
    ok: false as const,
    code: "not_configured" as const,
    message: `No Gemini API key yet. Add one in ${WHERE_TO_PUT_THE_KEY}.`,
  });

  /**
   * Shared by the schema RPC compatibility path and the cancellable HTTP
   * route. `null` means the caller disconnected: cancellation is control flow,
   * not a synthesis failure to log, fail over, or turn into a cooldown.
   */
  const synthesize = async (
    { text, chunkIndex }: SynthesizeInput,
    signal?: AbortSignal,
  ): Promise<SynthesizeOutput | null> => {
    if (text.trim().length === 0) {
      return { ok: false as const, code: "empty" as const, message: "There is nothing to read." };
    }
    if (text.length > MAX_SPEAKABLE_CHARS) {
      return {
        ok: false as const,
        code: "too_long" as const,
        message: `This message is ${text.length} characters; the limit for one click is ${MAX_SPEAKABLE_CHARS}.`,
      };
    }
    const key = await apiKey();
    if (!key) return notConfigured();

    const pieces = chunkForSynthesis(text);
    if (pieces.length === 0) {
      return { ok: false as const, code: "empty" as const, message: "There is nothing to read." };
    }
    const piece = pieces[chunkIndex];
    if (piece === undefined) {
      return {
        ok: false as const,
        code: "request_failed" as const,
        message: `Chunk ${chunkIndex} does not exist; this text has ${pieces.length} chunk(s).`,
      };
    }

    const prefs = await readPrefs();
    const endpoint = await baseUrl();
    const now = Date.now();
    const benched = new Map<string, number>();
    for (const model of [prefs.model, prefs.fallbackModel]) {
      if (model) benched.set(model, await cooldownFor(model));
    }
    const chain = planModels(
      prefs.model,
      prefs.fallbackModel,
      (model) => (benched.get(model) ?? 0) > now,
    );

    let result = undefined as Awaited<ReturnType<typeof synthesizeChunk>> | undefined;
    let spokenBy = prefs.model;
    for (const model of chain) {
      result = await pooledSynthesis({
        baseUrl: endpoint,
        apiKey: key,
        text: piece,
        voice: prefs.voice,
        model,
        signal,
      });
      spokenBy = model;
      if (!result.ok && result.code === "aborted") return null;
      if (result.ok) break;
      // Only a spent quota is worth a second model. A rejected key or an
      // unreachable proxy fails identically on the next one, and retrying
      // would just double the wait before the browser voice takes over.
      if (!isQuotaFailure(result.code)) break;
      await markExhausted(model, result);
    }

    if (result === undefined) {
      return {
        ok: false as const,
        code: "request_failed" as const,
        message: "No TTS model is configured to try.",
      };
    }
    if (!result.ok && result.code === "aborted") return null;
    if (!result.ok) {
      bb.log.warn(`chunk ${chunkIndex}/${pieces.length} failed: ${result.code} — ${result.message}`);
      return { ok: false as const, code: result.code, message: result.message };
    }
    bb.log.info(
      `synthesized chunk ${chunkIndex + 1}/${pieces.length} as ${prefs.voice} on ${spokenBy}`,
    );
    return {
      ok: true as const,
      mimeType: AUDIO_MIME as typeof AUDIO_MIME,
      voice: prefs.voice,
      model: spokenBy,
      chunkIndex,
      chunkCount: pieces.length,
      audioBase64: result.wavBase64,
    };
  };

  /**
   * RPC handlers receive only validated input in SDK 0.4.21, so they cannot
   * observe a disconnected frontend. Hono's raw request signal can, and the
   * Node adapter aborts it when the client connection closes.
   */
  bb.http.route("POST", "/synthesize", async (context) => {
    let input: unknown;
    try {
      input = await context.req.json();
    } catch {
      return context.json(
        { ok: false, error: { message: "request body must be JSON" } },
        400,
      );
    }
    const parsed = contract.synthesize.input.safeParse(input);
    if (!parsed.success) {
      return context.json(
        { ok: false, error: { message: "invalid synthesis request" } },
        400,
      );
    }
    const result = await synthesize(parsed.data, context.req.raw.signal);
    if (result === null) return new Response(null, { status: 499 });
    return context.json({
      ok: true,
      result: contract.synthesize.output.parse(result),
    });
  });

  bb.rpc.register(rpcContract, {
    status: async () => ({
      configured: (await apiKey()) !== undefined,
      prefs: await readPrefs(),
      voices: [...GEMINI_VOICES],
      models: [...TTS_MODELS],
    }),

    savePrefs: async ({ prefs }) => {
      const validated = prefsSchema.parse(prefs);
      await bb.storage.kv.set(PREFS_KEY, validated);
      bb.log.info(`preferences saved (voice ${validated.voice}, model ${validated.model})`);
      return { prefs: validated };
    },

    synthesize: async (input) =>
      (await synthesize(input)) ?? {
        ok: false as const,
        code: "request_failed" as const,
        message: "The synthesis request was cancelled.",
      },

    probe: async ({ voice, model }) => {
      const key = await apiKey();
      if (!key) return notConfigured();
      // Deliberately the arguments and not the saved preferences: the point of
      // Test is to hear a voice before committing to it.
      const result = await pooledSynthesis({
        apiKey: key,
        text: PROBE_TEXT,
        voice,
        model,
        baseUrl: await baseUrl(),
      });
      // Probe has no caller signal, so this is unreachable; keep the public
      // contract exhaustive if that changes later.
      if (!result.ok && result.code === "aborted") {
        return {
          ok: false as const,
          code: "request_failed" as const,
          message: "The voice probe was cancelled.",
        };
      }
      if (!result.ok) {
        bb.log.warn(`probe of ${voice} on ${model} failed: ${result.code}`);
        return { ok: false as const, code: result.code, message: result.message };
      }
      bb.log.info(`probed ${voice} on ${model}`);
      return {
        ok: true as const,
        mimeType: AUDIO_MIME as typeof AUDIO_MIME,
        audioBase64: result.wavBase64,
      };
    },
  });

  /** A model on cooldown is the thing a human checking status wants to see. */
  const benchedNote = (until: number): string =>
    until > Date.now() ? `  (out of quota until ${new Date(until).toLocaleString()})` : "";

  bb.cli.register({
    name: "speak",
    summary: "Read chat messages aloud through Gemini TTS",
    commands: [
      { name: "status", summary: "Show whether a key is configured, and the current voice settings", usage: "bb speak status" },
    ],
    async run(argv) {
      const command = argv[0] ?? "status";
      if (command === "help" || command === "--help" || command === "-h") {
        return { exitCode: 0, stdout: "Usage: bb speak status\n" };
      }
      if (command !== "status") {
        return { exitCode: 1, stderr: `unknown command ${command}\n\nUsage: bb speak status\n` };
      }
      const configured = (await apiKey()) !== undefined;
      const prefs = await readPrefs();
      const lines = [
        // Only ever the boolean: printing any part of the key would put it in
        // a shell history and a terminal scrollback.
        `Gemini API key: ${configured ? "configured" : `not set — add it in ${WHERE_TO_PUT_THE_KEY}`}`,
        `voice:          ${prefs.voice}`,
        `model:          ${prefs.model}${benchedNote(await cooldownFor(prefs.model))}`,
        `when spent:     ${
          prefs.fallbackModel
            ? `${prefs.fallbackModel}${benchedNote(await cooldownFor(prefs.fallbackModel))}`
            : "nothing — the browser voice takes over"
        }`,
        `browser voice fallback: ${prefs.fallbackEnabled ? `on (rate ${prefs.browserRate})` : "off"}`,
      ];
      return { exitCode: 0, stdout: `${lines.join("\n")}\n` };
    },
  });

  bb.log.info("speak ready: bb speak status");
}

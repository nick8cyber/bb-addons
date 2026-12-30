import { describe, expect, it } from "vitest";
import { AiServiceFailure } from "../src/contract.js";
import {
  groqResponseFormat,
  stripWhisperSilenceHallucination,
  transcribeGroq,
  GROQ_TRANSCRIBE_URL,
} from "../src/groq.js";
import { fakeResponse, recordingFetch } from "./helpers.js";

const baseInput = () => ({
  apiKey: "gsk_dummy_test_key",
  model: "whisper-large-v3-turbo",
  audio: Buffer.from("fake-webm"),
  mimeType: "audio/webm",
  filename: "voice.webm",
  language: null as string | null,
  hint: null as string | null,
  timeoutMs: 15_000,
});

describe("transcribeGroq (§8)", () => {
  it("posts to the Groq endpoint with bearer auth and verbose_json", async () => {
    const { fetchImpl, calls } = recordingFetch(() => fakeResponse('{"text":"привет"}'));
    const text = await transcribeGroq({ ...baseInput(), fetchImpl });
    expect(text).toBe("привет");
    const call = calls[0]!;
    expect(call.url).toBe(GROQ_TRANSCRIBE_URL);
    expect(call.headers.get("Authorization")).toBe("Bearer gsk_dummy_test_key");
    expect(call.form.get("model")).toBe("whisper-large-v3-turbo");
    expect(call.form.get("response_format")).toBe("verbose_json");
    expect(call.form.get("prompt")).toBeNull();
    expect(call.form.get("language")).toBeNull();
  });

  it("response_format depends on the model", () => {
    expect(groqResponseFormat("whisper-1")).toBe("verbose_json");
    expect(groqResponseFormat("whisper-large-v3")).toBe("verbose_json");
    expect(groqResponseFormat("whisper-large-v3-turbo")).toBe("verbose_json");
    expect(groqResponseFormat("distil-whisper-large-v3-en")).toBe("json");
  });

  it("sends language (ISO base) and prompt when set", async () => {
    const { fetchImpl, calls } = recordingFetch(() => fakeResponse('{"text":"x"}'));
    await transcribeGroq({ ...baseInput(), language: "ru", hint: "имена", fetchImpl });
    expect(calls[0]!.form.get("language")).toBe("ru");
    expect(calls[0]!.form.get("prompt")).toBe("имена");
  });

  it("maps statuses like codex", async () => {
    const cases: Array<[number, string]> = [
      [401, "auth_required"],
      [429, "rate_limited"],
      [500, "service_unavailable"],
      [400, "request_failed"],
    ];
    for (const [status, code] of cases) {
      const { fetchImpl } = recordingFetch(() => fakeResponse("err", { status }));
      const error = await transcribeGroq({ ...baseInput(), fetchImpl }).catch((e: unknown) => e);
      expect((error as AiServiceFailure).code).toBe(code);
    }
  });

  it("empty or missing text is invalid_response", async () => {
    for (const body of ['{"text":"   "}', '{"other":1}', "not json"]) {
      const { fetchImpl } = recordingFetch(() => fakeResponse(body));
      const error = await transcribeGroq({ ...baseInput(), fetchImpl }).catch((e: unknown) => e);
      expect((error as AiServiceFailure).code).toBe("invalid_response");
    }
  });

  it("S8: stripWhisperSilenceHallucination matches both tables of voice-stt.md §8 and transcribeGroq returns empty string on stamp", async () => {
    const shouldStrip = [
      "Продолжение следует...",
      "Продолжение следует... Продолжение следует...",
      "продолжение следует!",
      "Спасибо за просмотр!",
      "Спасибо за просмотр. Продолжение следует...",
      "Thank you for watching!",
      "Thanks for watching.",
      "Субтитры сделал ExampleAuthor",
      "Субтитры сделала Анна",
      "Субтитры сделали Иван Петров",
      "Субтитры создавал ExampleAuthor",
      "Субтитры подготовил А. Б. В.",
      "Субтитры подготовила",
      "Редактор субтитров А.Семкин Корректор А.Егорова",
      "Редактор субтитров И. Петров, корректор П. Сидоров.",
      "  \nПродолжение следует…\nСпасибо за просмотр!\n ",
    ];
    for (const s of shouldStrip) {
      expect(stripWhisperSilenceHallucination(s), s).toBe("");
    }

    const shouldKeep = [
      "Субтитры сделал и отправил на проверку",
      "Спасибо за просмотр, жду ответа до пятницы",
      "Напиши: продолжение следует",
      "Привет! Thank you for watching",
      "Субтитры сделал Иван Петров Сидоров Четвёртый",
    ];
    for (const s of shouldKeep) {
      expect(stripWhisperSilenceHallucination(s), s).toBe(s);
    }

    const { fetchImpl } = recordingFetch(() =>
      fakeResponse('{"text":"Продолжение следует... Продолжение следует..."}'),
    );
    const result = await transcribeGroq({ ...baseInput(), fetchImpl });
    expect(result).toBe("");
  });
});

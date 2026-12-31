import { describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GEMINI_FILE_MAX_AUDIO_MS, runTranscribeChain, type ChainDeps } from "../src/chain.js";
import { AiServiceFailure, type TranscribeInput } from "../src/contract.js";

const tempDir = mkdtempSync(join(tmpdir(), "voice-stt-chain-"));

const fail = (code: "timeout" | "rate_limited" | "service_unavailable" | "auth_required" | "request_failed" | "invalid_response", message: string) =>
  Promise.reject(new AiServiceFailure(code, "test", message));

const baseInput = (over: Partial<TranscribeInput> = {}): TranscribeInput => ({
  audioBase64: Buffer.from("fake-audio").toString("base64"),
  mimeType: "audio/webm",
  filename: "voice.webm",
  hint: null,
  config: {
    geminiKeys: ["key-one", "key-two"],
    geminiLiveModel: "gemini-3.5-transcribe-live",
    groqApiKey: "gsk_test",
    groqModel: "whisper-large-v3-turbo",
    language: null,
    transcriptionMode: "smart" as const,
  },
  timeoutMs: 65_000,
  ...over,
});

const ctx = { signal: new AbortController().signal, tempDir };

const okDeps = (over: Partial<ChainDeps> = {}): ChainDeps => ({
  decodePcm: async () => Buffer.alloc(6400, 1),
  gemini: async () => "",
  codex: async () => "",
  groq: async () => "",
  ...over,
});

describe("runTranscribeChain (§5)", () => {
  it("returns the gemini text when the first key succeeds", async () => {
    const calls: string[] = [];
    const result = await runTranscribeChain(baseInput(), ctx, okDeps({
      gemini: async (o) => {
        calls.push(o.apiKey);
        return " текст ";
      },
      codex: async () => {
        throw new Error("must not run");
      },
    }));
    expect(result).toEqual({ ok: true, text: "текст", engine: "gemini-live" });
    expect(calls).toEqual(["key-one"]);
  });

  it("rotates to the next key on any failure before text", async () => {
    const calls: string[] = [];
    const result = await runTranscribeChain(baseInput(), ctx, okDeps({
      gemini: async (o) => {
        calls.push(o.apiKey);
        if (calls.length === 1) return fail("rate_limited", "quota");
        if (calls.length === 2) return "готово";
        return fail("request_failed", "unreachable");
      },
      codex: async () => {
        throw new Error("must not run");
      },
    }));
    expect(result).toEqual({ ok: true, text: "готово", engine: "gemini-live" });
    expect(calls).toEqual(["key-one", "key-two"]);
  });

  it("rotates keys on an auth refusal of the upgrade too", async () => {
    const calls: string[] = [];
    await runTranscribeChain(baseInput(), ctx, okDeps({
      gemini: async (o) => {
        calls.push(o.apiKey);
        return fail("auth_required", "Could not connect to Gemini live transcription. Check the transcription API key.");
      },
      codex: async () => "codex text",
    }));
    expect(calls).toEqual(["key-one", "key-two"]);
  });

  it("an empty gemini transcript is a soft stage failure → codex, no key rotation", async () => {
    const calls: string[] = [];
    const result = await runTranscribeChain(baseInput(), ctx, okDeps({
      gemini: async (o) => {
        calls.push(o.apiKey);
        return "";
      },
      codex: async () => "codex текст",
    }));
    expect(result).toEqual({ ok: true, text: "codex текст", engine: "codex" });
    expect(calls).toEqual(["key-one"]);
  });

  it("an ffmpeg failure skips the whole gemini stage", async () => {
    const geminiCalls: string[] = [];
    const result = await runTranscribeChain(baseInput(), ctx, okDeps({
      decodePcm: async () => fail("service_unavailable", "ffmpeg missing"),
      gemini: async (o) => {
        geminiCalls.push(o.apiKey);
        return "x";
      },
      codex: async () => "codex текст",
    }));
    expect(result).toEqual({ ok: true, text: "codex текст", engine: "codex" });
    expect(geminiCalls).toEqual([]);
  });

  it("skipStages [gemini-live] goes straight to codex without ffmpeg or gemini (§4.5)", async () => {
    const calls: string[] = [];
    const result = await runTranscribeChain(
      baseInput({ skipStages: ["gemini-live"] }),
      ctx,
      okDeps({
        decodePcm: async () => {
          calls.push("decode");
          return Buffer.alloc(6400, 1);
        },
        gemini: async () => {
          calls.push("gemini");
          return "no";
        },
        codex: async () => "codex text",
      }),
    );
    expect(result).toEqual({ ok: true, text: "codex text", engine: "codex" });
    expect(calls).toEqual([]);
  });

  it("skipStages [gemini-live, codex] lands on groq", async () => {
    const result = await runTranscribeChain(
      baseInput({ skipStages: ["gemini-live", "codex"] }),
      ctx,
      okDeps({
        codex: async () => {
          throw new Error("must not run");
        },
        groq: async () => "groq text",
      }),
    );
    expect(result).toEqual({ ok: true, text: "groq text", engine: "groq" });
  });

  it("falls through gemini → codex → groq and reports groq engine", async () => {
    const order: string[] = [];
    const result = await runTranscribeChain(baseInput(), ctx, okDeps({
      gemini: async () => {
        order.push("gemini");
        return fail("service_unavailable", "down");
      },
      codex: async () => {
        order.push("codex");
        return fail("auth_required", "no auth");
      },
      groq: async () => {
        order.push("groq");
        return "groq текст";
      },
    }));
    expect(result).toEqual({ ok: true, text: "groq текст", engine: "groq" });
    // Два ключа: gemini вызывается дважды, затем codex, затем groq.
    expect(order).toEqual(["gemini", "gemini", "codex", "groq"]);
  });

  it("skips the groq stage without an API key", async () => {
    const groqCalls: number[] = [];
    const input = baseInput();
    input.config.groqApiKey = null;
    const result = await runTranscribeChain(input, ctx, okDeps({
      codex: async () => fail("request_failed", "nope"),
      groq: async () => {
        groqCalls.push(1);
        return "x";
      },
    }));
    expect(result.ok).toBe(false);
    expect(groqCalls).toEqual([]);
    if (!result.ok) expect(result.message).toContain("groq: skipped (no API key)");
  });

  it("skips gemini entirely without keys", async () => {
    const input = baseInput();
    input.config.geminiKeys = [];
    const result = await runTranscribeChain(input, ctx, okDeps({ codex: async () => "ок" }));
    expect(result).toEqual({ ok: true, text: "ок", engine: "codex" });
  });

  it("collects per-stage reasons into the final message, code of the last stage", async () => {
    const result = await runTranscribeChain(baseInput(), ctx, okDeps({
      gemini: async () => fail("rate_limited", "quota out"),
      codex: async () => fail("auth_required", "run codex login"),
      groq: async () => fail("service_unavailable", "groq down"),
    }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("service_unavailable");
    expect(result.message).toContain("gemini-live:");
    expect(result.message).toContain("codex: run codex login");
    expect(result.message).toContain("groq: groq down");
  });

  it("guard: a stage with <5s of budget left is skipped as timeout", async () => {
    let now = 0;
    const calls: string[] = [];
    const input = baseInput();
    input.config.geminiKeys = ["k1"];
    // ffmpeg съедает почти весь бюджет: к моменту стадий remaining < 5000.
    const result = await runTranscribeChain(input, ctx, okDeps({
      now: () => now,
      decodePcm: async () => {
        now = 61_000; // deadline 65 000 → remaining 4 000 < 5 000
        return Buffer.alloc(100, 1);
      },
      gemini: async () => {
        calls.push("gemini");
        return "x";
      },
      codex: async () => {
        calls.push("codex");
        return "x";
      },
      groq: async () => {
        calls.push("groq");
        return "x";
      },
    }));
    expect(calls).toEqual([]);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("timeout");
      expect(result.message).toContain("skipped");
    }
  });

  it("stage budgets shrink to the remaining time", async () => {
    let now = 0;
    const budgets: number[] = [];
    const input = baseInput();
    input.config.geminiKeys = ["k1"];
    input.config.groqApiKey = null;
    await runTranscribeChain(input, ctx, okDeps({
      now: () => now,
      decodePcm: async () => {
        now = 55_000; // deadline 65 000 → remaining 10 000
        return Buffer.alloc(100, 1);
      },
      gemini: async (o) => {
        budgets.push(o.timeoutMs);
        return fail("service_unavailable", "down");
      },
      codex: async (o) => {
        budgets.push(o.timeoutMs);
        return "x";
      },
    }));
    expect(budgets).toEqual([10_000, 10_000]); // min(12 000/15 000, remaining)
  });

  it("groq receives the ISO base language, not the BCP-47 form", async () => {
    const input = baseInput();
    input.config.geminiKeys = [];
    input.config.language = "ru-RU";
    let seen: string | null = null;
    await runTranscribeChain(input, ctx, okDeps({
      codex: async () => fail("request_failed", "x"),
      groq: async (o) => {
        seen = o.language;
        return "x";
      },
    }));
    expect(seen).toBe("ru");
  });

  it("recreates missing tempDir before mkdtemp", async () => {
    const missingDir = join(mkdtempSync(join(tmpdir(), "voice-stt-missing-")), "nested-tmp");
    rmSync(missingDir, { recursive: true, force: true });
    expect(existsSync(missingDir)).toBe(false);

    const result = await runTranscribeChain(
      baseInput(),
      { signal: new AbortController().signal, tempDir: missingDir },
      okDeps({ gemini: async () => "после очистки tmp" }),
    );
    expect(result).toEqual({ ok: true, text: "после очистки tmp", engine: "gemini-live" });
    expect(existsSync(missingDir)).toBe(true);
    rmSync(missingDir, { recursive: true, force: true });
  });

  it("S5: scales Gemini sessionMs with pacing budget for 10/30/60/90s recordings", async () => {
    const cases: Array<[number, number]> = [
      [10_000, 21_000],
      [30_000, 27_000],
      [60_000, 45_000],
      [90_000, 58_000],
    ];
    for (const [audioMs, expectedTimeoutMs] of cases) {
      let seenTimeout = 0;
      const result = await runTranscribeChain(
        baseInput(),
        ctx,
        okDeps({
          decodePcm: async () => Buffer.alloc(audioMs * 32, 1),
          gemini: async (o) => {
            seenTimeout = o.timeoutMs;
            return "ok";
          },
        }),
      );
      expect(result).toEqual({ ok: true, text: "ok", engine: "gemini-live" });
      expect(seenTimeout).toBe(expectedTimeoutMs);
    }
  });

  it("S6: skips Gemini for recordings > 90s when a batch fallback is available, otherwise tries Gemini", async () => {
    expect(GEMINI_FILE_MAX_AUDIO_MS).toBe(90_000);

    // 1. 90 000 мс — Gemini вызывается.
    let geminiCalls = 0;
    await runTranscribeChain(
      baseInput(),
      ctx,
      okDeps({
        decodePcm: async () => Buffer.alloc(90_000 * 32, 1),
        gemini: async () => {
          geminiCalls += 1;
          return "ok 90s";
        },
      }),
    );
    expect(geminiCalls).toBe(1);

    // 2. 90 001 мс с Codex — Gemini не вызывается, причина дословно по спеке.
    geminiCalls = 0;
    const logs: string[] = [];
    const resCodexFail = await runTranscribeChain(
      baseInput({ config: { ...baseInput().config, groqApiKey: null } }),
      { ...ctx, log: (m) => logs.push(m) },
      okDeps({
        decodePcm: async () => Buffer.alloc(90_001 * 32, 1),
        gemini: async () => {
          geminiCalls += 1;
          return "must not run";
        },
        codex: async () => fail("auth_required", "no codex"),
      }),
    );
    expect(geminiCalls).toBe(0);
    expect(resCodexFail.ok).toBe(false);
    if (!resCodexFail.ok) {
      expect(resCodexFail.code).toBe("auth_required");
      expect(resCodexFail.message).toContain(
        "gemini-live: skipped (recording > 90s exceeds live stream pace budget)",
      );
    }
    expect(logs).toContain("gemini-live: skipped (recording > 90s exceeds live stream pace budget)");

    // 3. 90 001 мс с skipStages: ["codex"] и ключом Groq — Gemini не вызывается.
    geminiCalls = 0;
    const resGroq = await runTranscribeChain(
      baseInput({ skipStages: ["codex"] }),
      ctx,
      okDeps({
        decodePcm: async () => Buffer.alloc(90_001 * 32, 1),
        gemini: async () => {
          geminiCalls += 1;
          return "must not run";
        },
        groq: async () => "groq 91s",
      }),
    );
    expect(geminiCalls).toBe(0);
    expect(resGroq).toEqual({ ok: true, text: "groq 91s", engine: "groq" });

    // 4. 90 001 мс с skipStages: ["codex"] и БЕЗ ключа Groq — Gemini вызывается.
    geminiCalls = 0;
    const resNoFallback = await runTranscribeChain(
      baseInput({
        skipStages: ["codex"],
        config: { ...baseInput().config, groqApiKey: null },
      }),
      ctx,
      okDeps({
        decodePcm: async () => Buffer.alloc(90_001 * 32, 1),
        gemini: async () => {
          geminiCalls += 1;
          return "gemini only";
        },
      }),
    );
    expect(geminiCalls).toBe(1);
    expect(resNoFallback).toEqual({ ok: true, text: "gemini only", engine: "gemini-live" });
  });

  it("S7: Input stream rate exceeded breaks key loop immediately without trying 2nd key; other failures still rotate", async () => {
    const rateKeys: string[] = [];
    const res1 = await runTranscribeChain(
      baseInput(),
      ctx,
      okDeps({
        gemini: async (o) => {
          rateKeys.push(o.apiKey);
          return fail(
            "service_unavailable",
            "Gemini live socket closed before the final transcript: socket closed (1011): Input stream rate exceeded",
          );
        },
        codex: async () => "codex fallback",
      }),
    );
    expect(rateKeys).toEqual(["key-one"]);
    expect(res1).toEqual({ ok: true, text: "codex fallback", engine: "codex" });

    // Прочий сбой по-прежнему ротирует на второй ключ.
    const otherKeys: string[] = [];
    const res2 = await runTranscribeChain(
      baseInput(),
      ctx,
      okDeps({
        gemini: async (o) => {
          otherKeys.push(o.apiKey);
          if (otherKeys.length === 1) return fail("service_unavailable", "socket closed (1006)");
          return "second key ok";
        },
      }),
    );
    expect(otherKeys).toEqual(["key-one", "key-two"]);
    expect(res2).toEqual({ ok: true, text: "second key ok", engine: "gemini-live" });
  });
});

it("reports attempts by index and uses a third Groq key after Gemini and Codex fail", async () => {
  const input = baseInput();
  input.config.groqKeys = ["first", "second", "third"];
  input.config.groqApiKey = "first";
  const events: unknown[] = [];
  const result = await runTranscribeChain(input, { ...ctx, attempt: e => events.push(e) }, okDeps({
    gemini: () => fail("rate_limited", "quota"),
    codex: () => fail("timeout", "timeout"),
    groq: async o => o.apiKey === "third" ? "speech" : fail("auth_required", "denied")
  }));
  expect(result).toEqual({ ok: true, text: "speech", engine: "groq" });
  expect(events).toHaveLength(5);
  expect(events[0]).toEqual({ provider: "gemini", index: 0, code: "rate_limited" });
  expect(events[4]).toEqual({ provider: "groq", index: 2, code: "ok" });
});

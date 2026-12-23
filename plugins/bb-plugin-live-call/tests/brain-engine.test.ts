/**
 * Два движка мозгового центра (контракт §12.11.2, ADR-0089): настройки, Gemini по
 * ключу, переход при отказе агента, запрет переноса заданий. Только выдуманные данные.
 */
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BrainCenter } from "../src/brain-center.js";
import { brainAgentProblem, BrainRuntime, BrainTimeoutError, clipContext, DEFAULT_BRAIN_CONFIG, describeBrain, resolveBrainConfig, type BrainEngineConfig } from "../src/brain-engine.js";
import { CallStore } from "../src/call-store.js";
import { ProjectBrain, type ProjectBrainEnv } from "../src/project-brain.js";

const KEY_MAIN = "fake_key_main";
const KEY_SPARE = "fake_key_spare";
const GEMINI: BrainEngineConfig = { ...DEFAULT_BRAIN_CONFIG, engine: "gemini" };
const AGENT: BrainEngineConfig = { ...DEFAULT_BRAIN_CONFIG };

type Req = { url: string; key: string; body: { systemInstruction: { parts: Array<{ text: string }> }; contents: Array<{ role: string; parts: Array<{ text?: string }> }>; generationConfig: unknown } };
type Reply = string | { status: number; message: string } | "hang";

/** Фейковый Gemini: ответы по очереди, все запросы записаны. */
function fakeGemini(replies: Array<Reply | ((req: Req) => Reply)>) {
  const requests: Req[] = [];
  const queue = [...replies];
  const fetchImpl = vi.fn(async (url: unknown, init: RequestInit) => {
    const req: Req = { url: String(url), key: (init.headers as Record<string, string>)["x-goog-api-key"], body: JSON.parse(String(init.body)) };
    requests.push(req);
    const next = queue.shift() ?? "готов";
    const reply = typeof next === "function" ? next(req) : next;
    if (reply === "hang") {
      return await new Promise<Response>((_, reject) => init.signal!.addEventListener("abort", () => reject(new Error("aborted"))));
    }
    if (typeof reply !== "string") return new Response(JSON.stringify({ error: { message: reply.message } }), { status: reply.status });
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "мысли", thought: true }, { text: reply, thoughtSignature: "sig" }] } }] }), { status: 200 });
  });
  return { fetchImpl: fetchImpl as unknown as typeof fetch, requests };
}

/** Агент BB со статусом треда; wait не завершается, пока статус не idle. */
function fakeAgent(state: { status: string; messages: string[]; onSend?: (text: string) => void }) {
  const threads = {
    spawn: vi.fn(async () => ({ id: "thr_brain_test" })),
    send: vi.fn(async (a: { input: Array<{ text: string }> }) => {
      state.onSend?.(a.input[0].text);
      return {};
    }),
    get: vi.fn(async () => ({ status: state.status, environment: { path: "/mock/worktree" } })),
    wait: vi.fn(() => (state.status === "idle" ? Promise.resolve({ matched: true }) : new Promise(() => {}))),
    output: vi.fn(async () => ({ output: state.messages.at(-1) ?? "" })),
    stop: vi.fn(async () => ({})),
    archive: vi.fn(async () => ({})),
    events: { list: vi.fn(async () => ({ events: state.messages.map((text, i) => ({ seq: i + 1, type: "item/completed", data: { item: { type: "agentMessage", text } }, createdAt: 1 })) })) },
  };
  return { threads };
}

const START = { agent: { projectId: "proj_test", environment: { type: "project-default" } }, title: "🧠", prompt: "ИНСТРУКЦИЯ", contextText: "КОНТЕКСТ ЗВОНКА" };

describe("brainAgentProblem", () => {
  const sdk = (over: { available?: boolean; models?: string[]; modelLoadError?: string | null; fail?: boolean }) =>
    ({
      providers: {
        list: async () => {
          if (over.fail) throw new Error("нет связи");
          return [{ id: "agy", available: over.available ?? true }];
        },
        models: async () => ({ models: (over.models ?? ["gemini-helium"]).map((model) => ({ model })), modelLoadError: over.modelLoadError ?? null }),
      },
    }) as never;

  it("агент на месте → null", async () => {
    expect(await brainAgentProblem(sdk({}), AGENT)).toBeNull();
  });
  it("нет провайдера, он недоступен или нет модели → причина", async () => {
    expect(await brainAgentProblem(sdk({}), { ...AGENT, providerId: "acp-devin" })).toContain("acp-devin нет на этой машине");
    expect(await brainAgentProblem(sdk({ available: false }), AGENT)).toContain("нет на этой машине");
    expect(await brainAgentProblem(sdk({ models: ["other"] }), AGENT)).toContain("нет модели gemini-helium");
  });
  it("каталог не прочитался → не выдумывает проблему", async () => {
    expect(await brainAgentProblem(sdk({ models: [], modelLoadError: "x" }), AGENT)).toBeNull();
    expect(await brainAgentProblem(sdk({ fail: true }), AGENT)).toBeNull();
  });
});

describe("resolveBrainConfig", () => {
  it("пустые настройки — агент Helium с reasoning high и Flash Lite запасным", () => {
    expect(resolveBrainConfig({})).toEqual({
      engine: "agent", providerId: "agy", model: "gemini-helium", reasoningLevel: "high",
      geminiModel: "gemini-3.5-flash-lite", geminiThinking: "high",
    });
    expect(resolveBrainConfig({ brainEngine: "  ", brainModel: 5 })).toEqual(DEFAULT_BRAIN_CONFIG);
  });

  it("значения из настроек применяются, недопустимые заменяются значениями по умолчанию", () => {
    const c = resolveBrainConfig({ brainEngine: "Gemini", brainProvider: "codex", brainModel: "m1", brainReasoning: "low", brainGeminiModel: "models/gemini-x", brainGeminiThinking: "LOW" });
    expect(c).toEqual({ engine: "gemini", providerId: "codex", model: "m1", reasoningLevel: "low", geminiModel: "gemini-x", geminiThinking: "low" });
    // Уровень, который threads.spawn не примет, не должен дойти до запуска агента.
    expect(resolveBrainConfig({ brainReasoning: "helium" }).reasoningLevel).toBe("high");
    const bad = resolveBrainConfig({ brainEngine: "devin", brainGeminiModel: "../x?key=1", brainGeminiThinking: "max" });
    expect(bad).toEqual(DEFAULT_BRAIN_CONFIG);
    expect(describeBrain(bad)).toBe("agy/gemini-helium (high)");
    expect(describeBrain(c)).toContain("gemini-x");
  });
});

describe("BrainRuntime: Gemini по ключу", () => {
  it("не создаёт тред, ведёт историю, скрывает мысли, начинает с запасного ключа", async () => {
    const g = fakeGemini(["сводка", "ответ"]);
    const sdk = fakeAgent({ status: "idle", messages: [] });
    const rt = new BrainRuntime({ sdk: sdk as never, config: GEMINI, keys: [KEY_MAIN, KEY_SPARE], fetchImpl: g.fetchImpl });
    await rt.start(START);
    await rt.waitIdle(1000);
    expect(await rt.latestText()).toBe("сводка");
    await rt.send("вопрос");
    await rt.waitIdle(1000);
    expect(await rt.latestText()).toBe("ответ");
    expect(await rt.agentMessages()).toEqual(["сводка", "ответ"]);
    expect(rt.canRunTasks).toBe(false);
    expect(sdk.threads.spawn).not.toHaveBeenCalled();
    const last = g.requests[1];
    expect(last.key).toBe(KEY_SPARE);
    expect(last.url).toContain("/models/gemini-3.5-flash-lite:generateContent");
    expect(last.url).not.toContain("key=");
    expect(last.body.systemInstruction.parts[0].text).toContain("КОНТЕКСТ ЗВОНКА");
    expect(last.body.contents.map((c) => c.role)).toEqual(["user", "model", "user"]);
    expect(JSON.stringify(last.body.contents[1])).toContain("thoughtSignature");
    expect(last.body.generationConfig).toEqual({ thinkingConfig: { thinkingLevel: "high" } });
  });

  it("квота запасного ключа → основной; неизвестная модель → сразу ошибка", async () => {
    const g = fakeGemini([{ status: 429, message: "quota" }, "готов"]);
    const rt = new BrainRuntime({ sdk: {} as never, config: GEMINI, keys: [KEY_MAIN, KEY_SPARE], fetchImpl: g.fetchImpl });
    await rt.start(START);
    await rt.waitIdle(1000);
    expect(g.requests.map((r) => r.key)).toEqual([KEY_SPARE, KEY_MAIN]);

    const bad = fakeGemini([{ status: 404, message: "no such model" }]);
    const rt2 = new BrainRuntime({ sdk: {} as never, config: GEMINI, keys: [KEY_MAIN, KEY_SPARE], fetchImpl: bad.fetchImpl });
    await rt2.start(START);
    await expect(rt2.waitIdle(1000)).rejects.toThrow("404");
    expect(bad.requests).toHaveLength(1);
  });

  it("неудача прошлого хода не мешает следующему вопросу, ключ в ошибку не попадает", async () => {
    const g = fakeGemini([{ status: 404, message: `bad ${KEY_MAIN}` }, "ответ"]);
    const rt = new BrainRuntime({ sdk: {} as never, config: GEMINI, keys: [KEY_MAIN], fetchImpl: g.fetchImpl });
    await rt.start(START);
    const err = await rt.waitIdle(1000).catch((e: Error) => e);
    expect(String(err)).not.toContain(KEY_MAIN);
    await rt.ready(1000);
    await rt.send("вопрос");
    await rt.waitIdle(1000);
    expect(await rt.latestText()).toBe("ответ");
  });

  it("предел ожидания — BrainTimeoutError без старого ответа; close обрывает запрос", async () => {
    const g = fakeGemini(["сводка", "hang"]);
    const rt = new BrainRuntime({ sdk: {} as never, config: GEMINI, keys: [KEY_MAIN], fetchImpl: g.fetchImpl });
    await rt.start(START);
    await rt.waitIdle(1000);
    await rt.send("вопрос");
    await expect(rt.waitIdle(20)).rejects.toBeInstanceOf(BrainTimeoutError);
    expect(await rt.latestText()).toBe("");
    await rt.close();
    await rt.waitIdle(1000);
    expect(g.requests).toHaveLength(2);
  });

  it("секреты не уходят в Gemini, без ключа движок не запускается", async () => {
    const g = fakeGemini(["готов"]);
    const rt = new BrainRuntime({ sdk: {} as never, config: GEMINI, keys: [KEY_MAIN], secretValues: ["s3cr3t-value"], fetchImpl: g.fetchImpl });
    await rt.start({ ...START, contextText: "пароль s3cr3t-value" });
    await rt.waitIdle(1000);
    expect(JSON.stringify(g.requests[0].body)).not.toContain("s3cr3t-value");
    const none = new BrainRuntime({ sdk: {} as never, config: GEMINI, keys: [] });
    await expect(none.start(START)).rejects.toThrow("нет ключа");
  });

  it("длинный контекст режется из середины", () => {
    const text = `НАЧАЛО${"х".repeat(400_000)}КОНЕЦ`;
    const out = clipContext(text);
    expect(out.length).toBeLessThan(201_000);
    expect(out.startsWith("НАЧАЛО")).toBe(true);
    expect(out.endsWith("КОНЕЦ")).toBe(true);
    expect(clipContext("коротко")).toBe("коротко");
  });
});

describe("BrainRuntime: переход с агента на Gemini", () => {
  it("агент не создался → Gemini; без ключей — прежняя ошибка", async () => {
    const sdk = fakeAgent({ status: "idle", messages: [] });
    sdk.threads.spawn.mockRejectedValue(new Error("model unavailable"));
    const onFailover = vi.fn();
    const rt = new BrainRuntime({ sdk: sdk as never, config: AGENT, keys: [KEY_MAIN], fetchImpl: fakeGemini(["готов"]).fetchImpl, onFailover });
    await rt.start(START);
    expect(rt.engine).toBe("gemini");
    expect(onFailover).toHaveBeenCalledWith(expect.objectContaining({ reason: "model unavailable" }));
    const noKeys = new BrainRuntime({ sdk: sdk as never, config: AGENT });
    await expect(noKeys.start(START)).rejects.toThrow("model unavailable");
  });

  it("агент упал на вопросе → тот же вопрос отвечает Gemini, счётчик реплик растёт, тред убран", async () => {
    const state = { status: "idle", messages: ["готов"], onSend: () => void (state.status = "error") };
    const sdk = fakeAgent(state);
    const g = fakeGemini(["ответ по ключу"]);
    const rt = new BrainRuntime({ sdk: sdk as never, config: AGENT, keys: [KEY_MAIN], fetchImpl: g.fetchImpl });
    await rt.start(START);
    await rt.ready(5000);
    await rt.send("сколько клиентов?");
    await rt.waitIdle(5000);
    expect(await rt.latestText()).toBe("ответ по ключу");
    expect(await rt.agentMessages()).toEqual(["готов", "ответ по ключу"]);
    expect(g.requests[0].body.contents).toEqual([
      { role: "user", parts: [{ text: "Выполни инструкцию." }] },
      { role: "model", parts: [{ text: "готов" }] },
      { role: "user", parts: [{ text: "сколько клиентов?" }] },
    ]);
    expect(sdk.threads.archive).toHaveBeenCalledWith({ threadId: "thr_brain_test" });
  });

  it("агент завис посреди вопроса → Gemini получает вопрос и прежние чтения; сводка и задание ждут терпеливо", async () => {
    vi.useFakeTimers();
    try {
      const state = { status: "idle", messages: [] as string[], onSend: () => void (state.status = "active") };
      const sdk = fakeAgent(state);
      const ev = (seq: number, role: "owner" | "agent", text: string) =>
        role === "owner"
          ? { seq, type: "client/turn/requested", data: { input: [{ text }] }, createdAt: 1 }
          : { seq, type: "item/completed", data: { item: { type: "agentMessage", text } }, createdAt: 1 };
      sdk.threads.events.list.mockResolvedValue({
        events: [ev(1, "owner", "ИНСТРУКЦИЯ"), ev(2, "agent", "готов"), ev(3, "owner", "сколько клиентов?"), ev(4, "agent", "read"), ev(5, "owner", "read_result: 42")],
      } as never);
      const g = fakeGemini(["42 клиента"]);
      const rt = new BrainRuntime({ sdk: sdk as never, config: AGENT, keys: [KEY_MAIN], fetchImpl: g.fetchImpl });
      await rt.start(START);
      await rt.send("read_result: 42");
      const patient = rt.waitIdle(70_000, { patient: true }).catch((e: Error) => e);
      await vi.advanceTimersByTimeAsync(71_000);
      expect(await patient).toBeInstanceOf(BrainTimeoutError);
      expect(rt.engine).toBe("agent");
      const done = rt.waitIdle(50_000);
      await vi.advanceTimersByTimeAsync(2000);
      await done;
      expect(rt.engine).toBe("gemini");
      expect(await rt.latestText()).toBe("42 клиента");
      expect(g.requests[0].body.contents.map((c) => [c.role, c.parts[0].text])).toEqual([
        ["user", "Выполни инструкцию."], ["model", "готов"], ["user", "сколько клиентов?"], ["model", "read"], ["user", "read_result: 42"],
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("задание с изменениями в Gemini не переносится никогда", async () => {
    const state = { status: "idle", messages: [], onSend: () => void (state.status = "error") };
    const g = fakeGemini([]);
    const rt = new BrainRuntime({ sdk: fakeAgent(state) as never, config: AGENT, keys: [KEY_MAIN], fetchImpl: g.fetchImpl });
    await rt.start(START);
    await rt.send("создай файл", { task: true });
    await expect(rt.waitIdle(5000)).rejects.toThrow("завершил ход с ошибкой");
    expect(g.requests).toHaveLength(0);
    const direct = new BrainRuntime({ sdk: {} as never, config: GEMINI, keys: [KEY_MAIN], fetchImpl: g.fetchImpl });
    await direct.start(START);
    await expect(direct.send("создай файл", { task: true })).rejects.toThrow("недоступны");
  });
});

describe("Мозг звонка на Gemini по ключу", () => {
  let dir: string;
  beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), "brain-engine-"))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const kinds = (store: CallStore, id: string) => store.transcript(id).map((e: { kind: string }) => e.kind);

  it("проект без окружения: вопрос проходит по протоколу с чтением коннектора", async () => {
    const id = (r: Req) => /requestId: ([\w-]+)/.exec(JSON.stringify(r.body.contents))![1];
    const g = fakeGemini([
      "готов",
      (r) => JSON.stringify({ requestId: id(r), kind: "read", tool: "crm__count", arguments: {} }),
      (r) => JSON.stringify({ requestId: id(r), kind: "answer", answer: "Сорок два", evidence: ["crm__count"], limitations: [] }),
    ]);
    const store = new CallStore(new Database(":memory:"));
    const executeRead = vi.fn(async () => ({ ok: true, result: "42", ms: 1 }));
    const brain = new ProjectBrain({
      sdk: {} as never, store, callId: "call_g1", projectId: "proj_p1", projectTitle: "CRM", nowUtc: "2026-12-23T00:00:00Z",
      readTools: [{ name: "crm__count", description: "число" }], executeRead, recentContext: () => "",
      env: async () => ({ kind: "unavailable", reason: "нет источника" }) as ProjectBrainEnv,
      storageDir: dir, brain: { config: GEMINI, keys: [KEY_MAIN], fetchImpl: g.fetchImpl },
    });
    await brain.start();
    const res = await brain.ask("сколько клиентов?");
    expect(res).toMatchObject({ ok: true, data: { answer: "Сорок два" } });
    expect(executeRead).toHaveBeenCalledTimes(1);
    expect(kinds(store, "call_g1")).toEqual(expect.arrayContaining(["brain_started", "brain_read", "brain_answer"]));
    await brain.archive();
  });

  it("тред: сводка и вопрос работают, brain_task честно недоступен", async () => {
    const g = fakeGemini(["Сводка треда", "Остановились на тестах"]);
    const store = new CallStore(new Database(":memory:"));
    const brain = new BrainCenter({
      sdk: {} as never, store, callId: "call_g2", targetThreadId: "thr_test_t", targetThreadTitle: "Тред", targetProjectId: "proj_p1", isGitRepo: true,
      allMessages: [{ number: 1, role: "owner", text: "Почини сборку", createdAt: 1, seq: 1 }],
      storageDir: dir, brain: { config: GEMINI, keys: [KEY_MAIN], fetchImpl: g.fetchImpl },
    });
    const summary = new Promise<string>((r) => (brain.onSummaryReady = r));
    await brain.start();
    expect(await summary).toBe("Сводка треда");
    expect(g.requests[0].body.systemInstruction.parts[0].text).toContain("Почини сборку");
    expect(await brain.ask("на чём остановились?")).toMatchObject({ ok: true, data: { answer: "Остановились на тестах" } });
    expect(await brain.task("создай файл", async () => false)).toMatchObject({ ok: false, error: { code: "changes_unavailable" } });
    await brain.archive();
  });

  it("отказ обоих движков — unavailable, а не прежняя сводка", async () => {
    const g = fakeGemini(["Сводка треда", { status: 404, message: "нет модели" }]);
    const store = new CallStore(new Database(":memory:"));
    const brain = new BrainCenter({
      sdk: {} as never, store, callId: "call_g3", targetThreadId: "thr_test_t", targetThreadTitle: "Тред", targetProjectId: "proj_p1", isGitRepo: true,
      allMessages: [], storageDir: dir, brain: { config: GEMINI, keys: [KEY_MAIN], fetchImpl: g.fetchImpl },
    });
    await brain.start();
    expect(await brain.ask("вопрос")).toMatchObject({ ok: false, error: { code: "unavailable" } });
    await brain.archive();
  });
});

describe("Gemini перегружен (5xx)", () => {
  afterEach(() => void vi.useRealTimers());

  const ask = async (replies: Reply[]) => {
    vi.useFakeTimers();
    const g = fakeGemini(replies);
    const rt = new BrainRuntime({ sdk: fakeAgent({ status: "idle", messages: [] }) as never, config: GEMINI, keys: [KEY_MAIN], fetchImpl: g.fetchImpl });
    await rt.start(START);
    const done = rt.waitIdle(60_000).then(
      () => "ok",
      (e: Error) => e.message,
    );
    await vi.advanceTimersByTimeAsync(15_000);
    return { result: await done, requests: g.requests.length };
  };

  it("три отказа 503 подряд → отвечает четвёртая попытка", async () => {
    const down = { status: 503, message: "high demand" };
    expect(await ask([down, down, down, "готов"])).toEqual({ result: "ok", requests: 4 });
  });
  it("квота 429 → не дольше двух кругов", async () => {
    const quota = { status: 429, message: "quota" };
    const r = await ask([quota, quota, quota, "готов"]);
    expect(r.requests).toBe(2);
    expect(r.result).toContain("429");
  });
});

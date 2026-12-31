/**
 * Движок скрытого мозгового центра звонка (контракт §12.11.2, ADR-0089).
 *
 * Два движка с одним интерфейсом для звонка по треду, по сообщению и по проекту:
 * - `agent`  — скрытый тред BB (провайдер, модель и reasoning из настроек);
 * - `gemini` — прямые запросы к Gemini API на ключах плагина: без треда, без файлов
 *   и команд, только вопросы.
 *
 * Если агент не запустился, его ход закончился ошибкой или на вопрос нет ответа
 * AGENT_STALL_MS, вопрос подхватывает `gemini` с историей этого звонка. Задания с изменениями (brain_task) не переносятся никогда: у Gemini нет
 * рабочей копии, и он ответил бы, будто сделал то, чего не делал.
 */
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { fetchThreadMessages } from "./thread-messages.js";
import { buildSecretFilterSet, maskSecrets } from "./secret-filter.js";

export type BrainEngineKind = "agent" | "gemini";

export interface BrainEngineConfig {
  engine: BrainEngineKind;
  providerId: string;
  model: string;
  reasoningLevel: string;
  geminiModel: string;
  geminiThinking: string;
}

export const DEFAULT_BRAIN_CONFIG: Readonly<BrainEngineConfig> = {
  engine: "agent",
  providerId: "agy",
  model: "gemini-helium",
  reasoningLevel: "high",
  geminiModel: "gemini-3.5-flash-lite",
  geminiThinking: "high",
};

/** Что принимает `threads.spawn`. Каталог провайдера может назвать уровень иначе — агент с ним не запустится. */
const REASONING_LEVELS = new Set(["none", "low", "medium", "high", "xhigh", "ultracode", "max", "ultra"]);
const THINKING_LEVELS = new Set(["minimal", "low", "medium", "high"]);

/** Настройки плагина → конфигурация; пустое или недопустимое значение — значение по умолчанию. */
export function resolveBrainConfig(raw: Record<string, unknown>): BrainEngineConfig {
  const str = (key: string, fallback: string): string => {
    const v = raw[key];
    const s = typeof v === "string" ? v.trim() : "";
    return s || fallback;
  };
  const d = DEFAULT_BRAIN_CONFIG;
  const thinking = str("brainGeminiThinking", d.geminiThinking).toLowerCase();
  const reasoning = str("brainReasoning", d.reasoningLevel).toLowerCase();
  const geminiModel = str("brainGeminiModel", d.geminiModel).replace(/^models\//, "");
  return {
    engine: str("brainEngine", d.engine).toLowerCase() === "gemini" ? "gemini" : "agent",
    providerId: str("brainProvider", d.providerId),
    model: str("brainModel", d.model),
    reasoningLevel: REASONING_LEVELS.has(reasoning) ? reasoning : d.reasoningLevel,
    // Имя модели попадает в путь запроса.
    geminiModel: /^[a-zA-Z0-9._-]+$/.test(geminiModel) ? geminiModel : d.geminiModel,
    geminiThinking: THINKING_LEVELS.has(thinking) ? thinking : d.geminiThinking,
  };
}

/** Короткое имя для журнала и `bb call status`. */
export function describeBrain(config: BrainEngineConfig, engine: BrainEngineKind = config.engine): string {
  return engine === "gemini"
    ? `${config.geminiModel} (${config.geminiThinking}, по ключу)`
    : `${config.providerId}/${config.model} (${config.reasoningLevel})`;
}

/** Почему выбранный агент не сможет ответить на этой машине; null — он есть или каталог не прочитался. */
export async function brainAgentProblem(sdk: BbPluginApi["sdk"], config: BrainEngineConfig): Promise<string | null> {
  try {
    const provider = (await sdk.providers.list({})).find((p) => p.id === config.providerId);
    if (!provider?.available) return `провайдера ${config.providerId} нет на этой машине`;
    const catalog = await sdk.providers.models({ providerId: config.providerId });
    if (catalog.modelLoadError !== null) return null;
    return catalog.models.some((m) => m.model === config.model) ? null : `у провайдера ${config.providerId} нет модели ${config.model}`;
  } catch {
    return null;
  }
}

export interface BrainStartArgs {
  /** null — отдельного окружения нет: агент не запускается, возможен только `gemini`. */
  agent: { projectId: string | undefined; environment: unknown } | null;
  title: string;
  prompt: string;
  /** Содержимое файла контекста: у `gemini` файлов нет, текст передаётся в инструкции. */
  contextText: string;
}

export interface BrainRuntimeOptions {
  keyEvent?: (key: string, event: string) => void;
  eligible?: (key: string) => boolean;
  sdk: BbPluginApi["sdk"];
  config?: BrainEngineConfig;
  /** Ключи Gemini плагина; пусто — движка `gemini` нет. */
  keys?: string[];
  secretValues?: string[];
  log?: { info(s: string): void; warn(s: string): void; error(s: string): void };
  /** Агент сменился на `gemini` (журнал звонка). */
  onFailover?: (info: { from: string; to: string; reason: string }) => void;
  fetchImpl?: typeof fetch;
}

type GeminiContent = { role: "user" | "model"; parts: Array<Record<string, unknown>> };

const GEMINI_URL = "https://generativelanguage.googleapis.com/v1beta/models/";
/** Один HTTP-запрос; бюджет вопроса целиком держит вызывающая сторона. */
const GEMINI_REQUEST_TIMEOUT_MS = 60_000;
/** Начало и конец длинного контекста: лимит бесплатного ключа — токены в минуту. */
const CONTEXT_HEAD_CHARS = 30_000;
const CONTEXT_TAIL_CHARS = 170_000;
const GEMINI_ROUND_PAUSE_MS = [1000, 3000, 6000];
const KICKOFF = "Выполни инструкцию.";
const ERROR_POLL_MS = 1000;
/** Ход агента дольше этого при вопросе — зависание: остаток бюджета отдаётся `gemini`. */
export const AGENT_STALL_MS = 60_000;

/** Бюджет ожидания вышел — в отличие от отказа движка. */
export class BrainTimeoutError extends Error {}

export function clipContext(text: string): string {
  if (text.length <= CONTEXT_HEAD_CHARS + CONTEXT_TAIL_CHARS) return text;
  const skipped = text.length - CONTEXT_HEAD_CHARS - CONTEXT_TAIL_CHARS;
  return `${text.slice(0, CONTEXT_HEAD_CHARS)}\n\n[… пропущено ${skipped} знаков из середины …]\n\n${text.slice(-CONTEXT_TAIL_CHARS)}`;
}

export class BrainRuntime {
  readonly config: BrainEngineConfig;
  /** Фактический движок; null — мозг не запущен. */
  engine: BrainEngineKind | null = null;
  private closed = false;
  private readonly keys: string[];
  private readonly secrets: string[];
  private threadId: string | null = null;
  private startArgs: BrainStartArgs | null = null;
  /** Последний вопрос агенту — запасной вариант, если историю треда прочитать не удалось. */
  private lastQuestion: string | null = null;
  private turnStartedAt = 0;
  /** Последним агенту ушло задание с изменениями — переносить его нельзя. */
  private taskSent = false;
  /** Ответы агента до перехода на `gemini`: счётчик реплик не должен уменьшаться. */
  private agentHistory: string[] = [];
  private system = "";
  private history: GeminiContent[] = [];
  private replies: string[] = [];
  /** Ответ на последнее сообщение; пусто — текущий ход ещё идёт. */
  private lastReply = "";
  private turn: Promise<void> = Promise.resolve();
  private geminiError: string | null = null;
  private readonly abort = new AbortController();

  constructor(private readonly opts: BrainRuntimeOptions) {
    this.config = opts.config ?? { ...DEFAULT_BRAIN_CONFIG };
    // Запасной ключ — первым: основной занят голосовой сессией.
    this.keys = (opts.keys ?? []).map((k) => k.trim()).filter(Boolean).reverse();
    this.secrets = buildSecretFilterSet([...(opts.secretValues ?? []), ...this.keys]);
  }

  /** Можно запуститься без проекта и рабочей копии. */
  get canRunDetached(): boolean {
    return this.keys.length > 0;
  }

  /** Задания с изменениями возможны только у агента. */
  get canRunTasks(): boolean {
    return this.engine === "agent";
  }

  private mask(text: string): string {
    return maskSecrets(text, this.secrets);
  }

  async start(args: BrainStartArgs): Promise<string> {
    this.startArgs = args;
    if (this.config.engine === "gemini" || !args.agent) {
      if (this.keys.length === 0) throw new Error("для мозгового центра по ключу нет ключа Gemini");
      return this.startGemini(null);
    }
    try {
      const spawned = (await this.opts.sdk.threads.spawn({
        projectId: args.agent.projectId,
        providerId: this.config.providerId,
        model: this.config.model,
        reasoningLevel: this.config.reasoningLevel,
        // Тред скрытый: на запрос разрешения некому ответить.
        permissionMode: "full",
        visibility: "hidden",
        title: args.title,
        environment: args.agent.environment,
        prompt: args.prompt,
      } as never)) as unknown as { id: string };
      this.threadId = String(spawned.id);
      this.turnStartedAt = Date.now();
      this.engine = "agent";
      return this.threadId;
    } catch (e) {
      if (this.keys.length === 0 || this.closed) throw e;
      this.reportFailover(String((e as Error)?.message ?? e));
      return this.startGemini(null);
    }
  }

  private reportFailover(reason: string): void {
    const info = {
      from: describeBrain(this.config, "agent"),
      to: describeBrain(this.config, "gemini"),
      reason: this.mask(reason).slice(0, 300),
    };
    this.opts.log?.warn?.(`brain failover ${info.from} → ${info.to}: ${info.reason}`);
    this.opts.onFailover?.(info);
  }

  private startGemini(question: string | null): string {
    const args = this.startArgs!;
    this.engine = "gemini";
    this.system = this.mask(
      `${args.prompt}\n\nСРЕДА: ты работаешь без файлов, кода и команд. Содержимое файла, названного выше, приведено здесь целиком или с пропуском середины; других файлов у тебя нет, не ссылайся на них и не обещай изменений.\n\n<файл>\n${clipContext(args.contextText)}\n</файл>`,
    );
    this.enqueue(question ?? KICKOFF);
    return "gemini";
  }

  /** Отправить вопрос (`task: false`) или задание с изменениями. */
  async send(text: string, opts: { task?: boolean } = {}): Promise<void> {
    if (this.engine === "gemini") {
      if (opts.task) throw new Error("задания с изменениями недоступны мозговому центру по ключу");
      this.enqueue(text);
      return;
    }
    if (!this.threadId) throw new Error("мозговой центр не запущен");
    this.taskSent = opts.task === true;
    this.lastQuestion = this.taskSent ? null : text;
    this.turnStartedAt = Date.now();
    await this.opts.sdk.threads.send({
      threadId: this.threadId,
      mode: "start",
      input: [{ type: "text", text, mentions: [] }],
    } as never);
  }

  /**
   * Дождаться конца хода. Ошибка агента переводит вопрос на `gemini` в том же бюджете;
   * если перевести нельзя — исключение с причиной, а не прежний ответ.
   * `patient` — не считать долгий ход зависанием (сводка треда, задание с изменениями).
   */
  async waitIdle(timeoutMs: number, opts: { patient?: boolean } = {}): Promise<void> {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    if (this.engine === "agent") {
      const impatient = !opts.patient && !this.taskSent && this.keys.length > 0;
      const failure = await this.waitAgent(deadline, impatient ? this.turnStartedAt + AGENT_STALL_MS : Infinity);
      if (failure === null || this.closed) return;
      if (this.taskSent || this.keys.length === 0) throw new Error(failure);
      await this.failover(failure);
      if (this.closed) return;
    }
    await this.waitGemini(deadline);
  }

  /**
   * Дождаться готовности к новому вопросу. Неудача прошлого хода новому не мешает
   * (отказ агента при этом уже перевёл мозг на `gemini`), предел ожидания — мешает.
   */
  async ready(timeoutMs: number, opts: { patient?: boolean } = {}): Promise<void> {
    try {
      await this.waitIdle(timeoutMs, opts);
    } catch (e) {
      if (e instanceof BrainTimeoutError) throw e;
    }
  }

  /** null — ход завершён; строка — причина отказа: статус error или зависание. */
  private async waitAgent(deadline: number, stallAt: number): Promise<string | null> {
    const threadId = this.threadId;
    if (!threadId) throw new Error("мозговой центр не запущен");
    const left = () => Math.max(0, deadline - Date.now());
    const area = this.opts.sdk.threads as unknown as {
      wait?(a: { threadId: string; status: string; timeoutMs?: number }): Promise<unknown>;
    };
    let waitDone = false;
    if (typeof area.wait === "function") {
      area.wait({ threadId, status: "idle", timeoutMs: left() }).then(
        () => (waitDone = true),
        () => {}, // дальше решает опрос статуса
      );
      // Быстрый путь: уже idle.
      for (let i = 0; i < 5 && !waitDone; i++) await Promise.resolve();
    }
    // wait ждёт именно idle: упавший тред виден только по статусу.
    let nextPoll = Date.now() + ERROR_POLL_MS;
    while (!waitDone) {
      if (this.closed) return null;
      if (Date.now() >= stallAt) return `агент ${describeBrain(this.config, "agent")} не ответил за ${AGENT_STALL_MS / 1000} с`;
      if (left() <= 0) throw new BrainTimeoutError("мозговой центр не ответил вовремя");
      await new Promise((r) => setTimeout(r, Math.min(100, Math.max(1, left()))));
      if (waitDone || Date.now() < nextPoll) continue;
      nextPoll = Date.now() + ERROR_POLL_MS;
      const status = await this.agentStatus(threadId, left());
      if (status === "idle") return null;
      if (status === "error") return `агент ${describeBrain(this.config, "agent")} завершил ход с ошибкой`;
    }
    return null;
  }

  private async agentStatus(threadId: string, limitMs: number): Promise<string | undefined> {
    const res = (await Promise.race([
      this.opts.sdk.threads.get({ threadId }).catch(() => null),
      new Promise<null>((r) => setTimeout(() => r(null), Math.min(5000, Math.max(1, limitMs)))),
    ])) as { thread?: { status?: string }; status?: string } | null;
    return res?.thread?.status ?? res?.status;
  }

  private async failover(reason: string): Promise<void> {
    const threadId = this.threadId!;
    // Первое сообщение владельца в треде — сама инструкция, она уходит в systemInstruction.
    const messages = (await fetchThreadMessages(this.opts.sdk, threadId).catch(() => []))
      .filter((m, i) => !(i === 0 && m.role === "owner" && m.text.trim() === this.startArgs!.prompt.trim()));
    if (this.closed) return;
    this.reportFailover(reason);
    this.threadId = null;
    void this.dispose(threadId);
    this.agentHistory = messages.filter((m) => m.role === "agent").map((m) => m.text);
    // Вопрос проекта — несколько ходов протокола: без прежних чтений Gemini не поймёт последний.
    const lastAgent = messages.map((m) => m.role).lastIndexOf("agent");
    const pending = messages.slice(lastAgent + 1).map((m) => m.text).join("\n\n");
    this.history = [];
    for (const m of messages.slice(0, lastAgent + 1)) this.remember(m.role === "agent" ? "model" : "user", m.text);
    this.startGemini(pending || this.lastQuestion);
  }

  /** Роли в истории Gemini чередуются и начинаются с user. */
  private remember(role: GeminiContent["role"], text: string): void {
    if (this.history.length === 0 && role === "model") this.history.push({ role: "user", parts: [{ text: KICKOFF }] });
    const last = this.history.at(-1);
    const part = { text: this.mask(text) };
    if (last?.role === role) last.parts.push(part);
    else this.history.push({ role, parts: [part] });
  }

  private async waitGemini(deadline: number): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new BrainTimeoutError("мозговой центр не ответил вовремя")), Math.max(1, deadline - Date.now()));
    });
    try {
      await Promise.race([this.turn, timedOut]);
    } finally {
      clearTimeout(timer);
    }
    if (this.geminiError && !this.closed) throw new Error(this.geminiError);
  }

  private enqueue(text: string): void {
    this.lastReply = "";
    this.turn = this.turn.then(async () => {
      if (this.closed) return;
      this.geminiError = null;
      const user: GeminiContent = { role: "user", parts: [{ text: this.mask(text) }] };
      try {
        const reply = await this.generate([...this.history, user]);
        this.history.push(user, reply.content);
        this.replies.push(reply.text);
        this.lastReply = reply.text;
      } catch (e) {
        // Вопрос без ответа в историю не попадает: следующий начнётся с чистого места.
        this.geminiError = this.mask(String((e as Error)?.message ?? e)).slice(0, 300);
        if (!this.closed) this.opts.log?.warn?.(`brain gemini: ${this.geminiError}`);
      }
    });
  }

  private async generate(contents: GeminiContent[]): Promise<{ content: GeminiContent; text: string }> {
    const body = JSON.stringify({
      systemInstruction: { parts: [{ text: this.system }] },
      contents,
      generationConfig: { thinkingConfig: { thinkingLevel: this.config.geminiThinking } },
    });
    let lastError = "Gemini не ответил";
    // Два круга по ключам: квота и сбой сети часто проходят на соседнем ключе или через секунду.
    // Перегрузка модели (5xx) длится дольше — для неё ещё два круга с растущей паузой.
    let overloaded = false;
    for (let attempt = 0; attempt < this.keys.length * (overloaded ? 4 : 2); attempt++) {
      if (this.closed) throw new Error("звонок завершён");
      const key = this.keys[attempt % this.keys.length];
      if (this.opts.eligible && !this.opts.eligible(key)) continue;
      const round = attempt / this.keys.length;
      if (round >= 1 && Number.isInteger(round)) await new Promise((r) => setTimeout(r, GEMINI_ROUND_PAUSE_MS[round - 1]));
      let res: Response;
      try {
        res = await (this.opts.fetchImpl ?? fetch)(`${GEMINI_URL}${this.config.geminiModel}:generateContent`, {
          method: "POST",
          redirect: "error",
          headers: { "content-type": "application/json", "x-goog-api-key": key },
          body,
          signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(GEMINI_REQUEST_TIMEOUT_MS)]),
        });
      } catch (e) {
        if (!this.closed) this.opts.keyEvent?.(key, "network");
        lastError = `Gemini: ${(e as Error)?.name === "TimeoutError" ? "нет ответа за 60 с" : "сеть недоступна"}`;
        continue;
      }
      const data = (await res.json().catch(() => null)) as {
        candidates?: Array<{ content?: GeminiContent; finishReason?: string }>;
        error?: { message?: string };
      } | null;
      if (!res.ok) {
        lastError = `Gemini ${res.status}: ${data?.error?.message ?? "ошибка"}`.split(key).join("[redacted]");
        this.opts.keyEvent?.(key, res.status === 400 && /api key/i.test(lastError) ? "auth" : String(res.status));
        overloaded = res.status >= 500;
        // 400 и 404 — неверный запрос или модель: другой ключ не поможет. Неверный ключ тоже приходит как 400.
        if ((res.status === 400 && !/api key/i.test(lastError)) || res.status === 404) break;
        continue;
      }
      const candidate = data?.candidates?.[0];
      const text = (candidate?.content?.parts ?? [])
        .filter((p) => p.thought !== true && typeof p.text === "string")
        .map((p) => p.text as string)
        .join("")
        .trim();
      this.opts.keyEvent?.(key, text ? "ok" : "error");
      if (text) return { content: { role: "model", parts: candidate!.content!.parts }, text };
      lastError = `Gemini: пустой ответ (${candidate?.finishReason ?? "без причины"})`;
    }
    throw new Error(lastError);
  }

  /** Все завершённые реплики мозга по порядку. */
  async agentMessages(): Promise<string[]> {
    if (this.engine === "gemini") return [...this.agentHistory, ...this.replies];
    if (!this.threadId) return [];
    const messages = await fetchThreadMessages(this.opts.sdk, this.threadId);
    return messages.filter((m) => m.role === "agent").map((m) => m.text);
  }

  /** Текст последнего ответа; у `gemini` — только на последнее сообщение. */
  async latestText(): Promise<string> {
    if (this.engine === "gemini") return this.lastReply;
    if (!this.threadId) return "";
    const threadId = this.threadId;
    const out = (await this.opts.sdk.threads.output({ threadId }).catch(() => null)) as unknown as { output?: string | null } | null;
    const text = String(out?.output ?? "").trim();
    if (text) return text;
    const messages = await this.agentMessages().catch(() => []);
    return [...messages].reverse().find((t) => t.trim())?.trim() ?? "";
  }

  async worktreePath(): Promise<string | null> {
    if (!this.threadId) return null;
    const res = (await this.opts.sdk.threads.get({ threadId: this.threadId }).catch(() => null)) as unknown as {
      environment?: { path?: string };
    } | null;
    return res?.environment?.path ?? null;
  }

  private async dispose(threadId: string): Promise<void> {
    await this.opts.sdk.threads.stop({ threadId }).catch(() => {});
    await this.opts.sdk.threads.archive({ threadId }).catch(() => {});
  }

  /** Конец звонка: остановить и убрать тред, оборвать запрос к Gemini. Идемпотентно. */
  async close(): Promise<void> {
    this.closed = true;
    this.abort.abort();
    const id = this.threadId;
    this.threadId = null;
    if (id) await this.dispose(id);
  }
}

/**
 * bb-plugin-live-call — серверная точка входа.
 *
 * Ключи живут только здесь (secret-настройка, файл 0600), WebSocket к Google
 * открывает сервер: Google видит только IP хоста BB, не владельца (ADR-0005).
 * Браузер ходит только в BB через Connect.
 */
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

import {
  BUSY_CLOSE_CODE,
  UNAUTHORIZED_CLOSE_CODE,
  FRAME_MIC,
  FRAME_PLAYBACK,
  HELLO_TIMEOUT_MS,
  parseFrame,
  packFrame,
  clientFrame,
  type ServerFrame,
} from "./src/contract.js";
import { brainAgentProblem, DEFAULT_BRAIN_CONFIG, describeBrain, resolveBrainConfig } from "./src/brain-engine.js";
import { CallSession } from "./src/call-session.js";
import { CallStore } from "./src/call-store.js";
import { EventBridge } from "./src/event-bridge.js";
import { LiveClient } from "./src/live-client.js";
import { argsHash } from "./src/confirmation-gate.js";
import { decideHello } from "./src/reattach.js";
import { messageHelloError, resolveTargetMessage } from "./src/message-call.js";
import type { ThreadMessage } from "./src/thread-messages.js";
import { toolByName } from "./src/tools.js";
import { createCallThreadManager, closeStaleCallThreads } from "./src/thread-lifecycle.js";
import { ProjectRegistryManager, readProjectRepoConfig, type ProjectConfig } from "./src/project-registry.js";
import { McpClient, inspectConnectorTool, liveConnectorClients } from "./src/mcp-client.js";
export { liveConnectorClients };
import { isValidSecretValue, maskSecrets } from "./src/secret-filter.js";

const brainStateSchema = z.object({
  engine: z.enum(["agent", "gemini"]),
  providerId: z.string(),
  model: z.string(),
  reasoningLevel: z.string(),
  gemini: z.string(),
  /** Почему агент не сможет ответить; null — он на месте. */
  problem: z.string().nullable(),
});

const rpcContract = defineRpcContract({
  status: {
    input: z.object({}).strict(),
    output: z.object({
      configured: z.boolean(),
      keys: z.number().int().min(0).max(2),
      activeCall: z
        .object({ callId: z.string(), threadId: z.string().nullable(), mode: z.string(), startedAt: z.number() })
        .nullable(),
    }),
  },
  /** Диагностика браузера, когда WebSocket звонка не открылся (iOS, Connect). */
  clientLog: {
    input: z.object({ event: z.string().min(1).max(60), detail: z.string().max(500).optional() }).strict(),
    output: z.object({ ok: z.boolean() }),
  },
  probe: {
    input: z.object({}).strict(),
    output: z.object({
      extendedNativeTools: z.boolean(),
      checkedAt: z.string(),
      detail: z.string().optional(),
    }),
  },
  projectCallsList: {
    input: z.object({}).strict(),
    output: z.object({
      projects: z.array(
        z.object({
          projectId: z.string(),
          title: z.string(),
          state: z.enum(["approved", "pending", "invalid", "rejected"]),
          hash: z.string().optional(),
          diff: z.array(z.string()).optional(),
          error: z.string().optional(),
        }),
      ),
    }),
  },
  projectCallsApprove: {
    input: z.object({ projectId: z.string(), hash: z.string() }).strict(),
    output: z.object({
      ok: z.boolean(),
      error: z.string().optional(),
    }),
  },
  projectCallsReject: {
    input: z.object({ projectId: z.string() }).strict(),
    output: z.object({
      ok: z.boolean(),
    }),
  },
  /** Второй мозг: что выбрано и есть ли выбранный агент на этой машине. */
  brainGet: {
    input: z.object({}).strict(),
    output: brainStateSchema,
  },
  brainSet: {
    input: z
      .object({
        engine: z.enum(["agent", "gemini"]).optional(),
        agent: z.object({ providerId: z.string().min(1), model: z.string().min(1), reasoningLevel: z.string().min(1) }).optional(),
      })
      .strict(),
    output: brainStateSchema,
  },
  callToken: {
    input: z.object({}).strict(),
    output: z.object({ token: z.string() }),
  },
});

type Sock = { send(data: string | Uint8Array): void; close(code?: number, reason?: string): void };

export default async function plugin(bb: BbPluginApi) {
  const callToken = randomUUID();
  const bridgeToken = randomUUID();
  const settings = bb.settings.define({
    geminiKeys: {
      type: "string",
      secret: true,
      label: "Ключи Gemini (AI Studio)",
      description: "1–2 ключа, по одному на строку. Первый — основной, второй — запасной. Live WebSocket шлюз CLIProxy не проксирует, поэтому ключи нужны прямые.",
    },
    defaultMode: {
      type: "string",
      label: "Режим (не используется — Extended отключён)",
      description: "Extended отключён (ADR-0006, пересмотр 2): любой звонок — одна сессия gemini-4-live.",
    },
    extendedThinkingLevel: { type: "string", label: "Уровень мышления Extended (не используется)", description: "Extended отключён (ADR-0006, пересмотр 2)." },
    voice: { type: "string", label: "Голос", description: "По умолчанию Algenib — выбор владельца 02.11." },
    languageCode: { type: "string", label: "Язык", description: "ru-RU по умолчанию." },
    maxCallMinutes: { type: "number", label: "Максимум минут", description: "За 2 мин до конца агент предупреждает." },
    routerInput: {
      type: "string",
      label: "Вход маршрутизатора",
      description: "text — реплика из транскрипта VOICE (вариант А), audio — то же аудио в обе сессии (вариант Б). Замер — Ф0(д).",
    },
    ownGitAccounts: { type: "string", label: "Мои аккаунты GitHub", description: "Через запятую. Репозиторий с origin другого аккаунта — мозговой центр только читает, без изменений. Пусто — без ограничения." },
    brainEngine: {
      type: "select",
      options: ["agent", "gemini"],
      experimental_optionLabels: { agent: "Агент BB", gemini: "Gemini по ключу плагина" },
      default: DEFAULT_BRAIN_CONFIG.engine,
      label: "Второй мозг: движок",
      description: "Агент BB видит код и выполняет задания. Gemini по ключу быстрее, но только отвечает на вопросы. Если агент не отвечает, вопросы сами переходят на Gemini.",
    },
    brainProvider: { type: "string", label: "Второй мозг: провайдер агента", description: `Удобнее выбрать ниже, в строке «Второй мозг». По умолчанию ${DEFAULT_BRAIN_CONFIG.providerId}.` },
    brainModel: { type: "string", label: "Второй мозг: модель агента", description: `По умолчанию ${DEFAULT_BRAIN_CONFIG.model}.` },
    brainReasoning: { type: "string", label: "Второй мозг: reasoning агента", description: `По умолчанию ${DEFAULT_BRAIN_CONFIG.reasoningLevel}.` },
    brainGeminiModel: { type: "string", label: "Второй мозг: модель Gemini по ключу", description: `По умолчанию ${DEFAULT_BRAIN_CONFIG.geminiModel}.` },
    brainGeminiThinking: {
      type: "select",
      options: ["minimal", "low", "medium", "high"],
      default: DEFAULT_BRAIN_CONFIG.geminiThinking,
      label: "Второй мозг: мышление Gemini по ключу",
    },
    callsProjectId: { type: "string", label: "Проект «Звонки»", description: "Оставь пустым: плагин создаст проект сам при первом звонке." },
    callsWorkspacePath: { type: "string", label: "Папка проекта «Звонки»", description: "Пустая папка на основном хосте, код в ней не живёт." },
    projectCalls: {
      type: "string",
      label: "Реестр звонков по проектам",
      description: "JSON-реестр звонков по проектам (§15.2)",
    },
    projectSecrets: {
      type: "string",
      secret: true,
      label: "Секреты коннекторов проектов",
      description: "Секреты для коннекторов проектов (§15.2): KEY=VALUE построчно или JSON",
    },
  });

  const str = (v: unknown, fallback: string): string => {
    const s = typeof v === "string" ? v.trim() : "";
    return s.length > 0 ? s : fallback;
  };
  const num = (v: unknown, fallback: number): number =>
    typeof v === "number" && Number.isFinite(v) && v > 0 ? v : fallback;

  const store = new CallStore(bb.storage.database());
  const brainDir = join(bb.server.experimental_dataDir, "plugins", "live-call", "brain-files");
  store.rotate(Date.now(), brainDir);
  const rotateTimer = setInterval(() => store.rotate(Date.now(), brainDir), 24 * 3600 * 1000);
  bb.onDispose(() => clearInterval(rotateTimer));
  const projectRegistry = new ProjectRegistryManager(store);
  const bridges = new Set<Sock>();
  const authedBridges = new WeakSet<Sock>();
  const bridgeOwner = new Map<string, Sock>();
  const turnClosedWaiters = new Map<string, () => void>();

  /** link.sock меняется при переподключении браузера; detached — браузер отвалился, ждём возврата. */
  /** Старт звонка идёт, а active ещё не заполнен (окно между hello и active). */
  let starting = false;
  /** Диагностика коннекторов идёт (bb call connectors) — эксклюзивный доступ (§14.8, review PLUG-117). */
  let diagnosticsRunning = false;

  function hasUnstoppedConnectors(): boolean {
    for (const client of liveConnectorClients) {
      if (client.isStopped()) {
        liveConnectorClients.delete(client);
      } else {
        if (client.isCloseAttempted() && client.isCloseFailed() && !client.hasActiveClose()) {
          client.close({ immediateKill: true, timeoutMs: 1000 }).catch(() => {});
        }
      }
    }
    return liveConnectorClients.size > 0;
  }
  let active: {
    session: CallSession;
    startedAt: number;
    link: { sock: Sock };
    detached: boolean;
    grace: NodeJS.Timeout | null;
  } | null = null;
  const REATTACH_GRACE_MS = 20_000;
  const eventBridge = new EventBridge();
  /** Кеш id проекта «Звонки»: фильтр автопрочтения (треды звонков не должны маячить непрочитанными). */
  let callsProjectCache: string | null = null;

  /** bridge-data/server.json: мост без BB_* переменных читает URL и токен отсюда (контракт §7, права 0600). */
  const writeServerJson = () => {
    try {
      const dir = join(bb.server.experimental_dataDir, "plugins", "live-call", "bridge-data");
      mkdirSync(dir, { recursive: true });
      const serverJsonPath = join(dir, "server.json");
      writeFileSync(serverJsonPath, JSON.stringify({ url: bb.server.loopbackBaseUrl, protocol: 1, token: bridgeToken }), {
        mode: 0o600,
      });
      chmodSync(serverJsonPath, 0o600);
    } catch (e) {
      bb.log.warn(`server.json failed: ${String(e)}`);
    }
  };
  writeServerJson();
  setTimeout(writeServerJson, 500).unref?.();

  const settings_get = async () => settings.get();
  const keysList = async (): Promise<string[]> => {
    const raw = (await settings_get()).geminiKeys;
    if (typeof raw !== "string") return [];
    return raw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).slice(0, 2);
  };

  const getProjectSecrets = async (): Promise<Record<string, string>> => {
    const raw = str((await settings_get()).projectSecrets, "");
    if (!raw) return {};
    try {
      const obj = JSON.parse(raw) as Record<string, unknown>;
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries(obj)) out[k] = String(v ?? "");
        return out;
      }
    } catch {
      // Построчный формат KEY=VALUE
    }
    const out: Record<string, string> = {};
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const idx = trimmed.indexOf("=");
      if (idx !== -1) {
        out[trimmed.slice(0, idx).trim()] = trimmed.slice(idx + 1).trim();
      }
    }
    return out;
  };

  /** Проект «Звонки»: создаётся при первом звонке (контракт §6 п. 1). */
  const ensureCallsProject = async (): Promise<string> => {
    const cfg = await settings_get();
    const saved = str(cfg.callsProjectId, "");
    if (saved) {
      // Проект могли удалить: тогда не запустился бы ни тред звонка, ни мозг-агент.
      const gone = await bb.sdk.projects.get({ projectId: saved }).then(
        () => false,
        (e: unknown) => (e as { status?: number })?.status === 404 || /\b404\b/.test(String(e)),
      );
      if (!gone) return saved;
      bb.log.warn(`проекта «Звонки» ${saved} больше нет — создаю новый`);
    }
    const path = str(cfg.callsWorkspacePath, join(homedir(), "bb-calls"));
    mkdirSync(path, { recursive: true });
    let hostId = "";
    try {
      const sys = (await (bb.sdk as unknown as { system: { config(): Promise<{ primaryHostId?: string }> } }).system.config()) as { primaryHostId?: string };
      hostId = sys.primaryHostId ?? "";
    } catch {
      hostId = "";
    }
    if (!hostId) {
      const hosts = (await (bb.sdk as unknown as { hosts: { list(): Promise<{ hosts?: Array<{ id?: string }> }> } }).hosts.list()) as { hosts?: Array<{ id?: string }> };
      hostId = hosts.hosts?.[0]?.id ?? "";
    }
    if (!hostId) throw new Error("не найден основной хост для проекта «Звонки»");
    const created = (await (bb.sdk as unknown as {
      projects: { create(a: { name: string; source: { type: "local_path"; hostId: string; path: string } }): Promise<{ id: string }> };
    }).projects.create({ name: "Звонки", source: { type: "local_path", hostId, path } })) as { id: string };
    await settings.experimental_set({ callsProjectId: created.id });
    callsProjectCache = created.id;
    bb.log.info(`создан проект «Звонки» ${created.id}`);
    return created.id;
  };

  /** Спавн треда звонка: первая реплика владельца — prompt (контракт §6 п. 2). */
  const spawnCallThread = async (firstUtterance: string): Promise<string | null> => {
    try {
      const projectId = await ensureCallsProject();
      const now = new Date();
      const title = `Звонок ${now.toLocaleDateString("ru-RU")} ${now.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" })}`;
      const thread = (await bb.sdk.threads.spawn({
        projectId,
        providerId: "live-call",
        model: "live",
        title,
        prompt: firstUtterance,
        environment: { type: "project-default" },
      } as never)) as unknown as { id: string };
      return thread?.id ?? null;
    } catch (e) {
      bb.log.warn(`spawn call thread failed: ${String(e)}`);
      return null;
    }
  };

  const threadManager = createCallThreadManager({
    sdk: bb.sdk,
    store,
    bridgeOwner,
    turnClosedWaiters,
    log: bb.log,
  });

  const advanceCallThread = threadManager.advanceCallThread;
  const sayCallThread = threadManager.sayCallThread;
  const endCallThread = threadManager.endCallThread;

  /** Обёртки для активной сессии; ссылка заполняется сразу после конструктора. */
  const sessionThreadHelpers = (sessionRef: { current: CallSession | null }) => ({
    spawnCallThread: async (firstUtterance: string) => spawnCallThread(firstUtterance),
    advanceCallThread: async (utterance: string) => {
      const t = sessionRef.current?.threadId;
      if (t && t !== sessionRef.current?.targetThreadId) {
        await advanceCallThread(t, utterance);
      }
    },
    sayCallThread: async (text: string) => {
      const t = sessionRef.current?.threadId;
      if (t && t !== sessionRef.current?.targetThreadId) {
        await sayCallThread(t, text);
      }
    },
    endCallThread: async (summary: string) => {
      const t = sessionRef.current?.threadId;
      if (t && t !== sessionRef.current?.targetThreadId) {
        await endCallThread(t, summary, sessionRef.current?.callId);
      }
    },
  });

  const startCall = async (
    sock: Sock,
    mode: "normal" | "extended",
    targetThreadId?: string,
    targetProjectId?: string,
    onSession?: (s: CallSession) => void,
    /** §12.13: предмет звонка по сообщению (проверен в hello до старта). */
    messageTarget?: { message: ThreadMessage; selectedText?: string },
  ): Promise<CallSession> => {
    const keys = await keysList();
    if (keys.length === 0) {
      const frame: ServerFrame = { type: "error", code: "no_keys", message: "нет ключей Gemini в настройках плагина", retryable: false };
      sock.send(JSON.stringify(frame));
      sock.close(BUSY_CLOSE_CODE, "no keys");
      throw new Error("no keys");
    }
    const cfg = await settings_get();
    const rawRegistry = typeof cfg.projectCalls === "string" ? cfg.projectCalls : "";
    const list = projectRegistry.listProjects(rawRegistry);
    const pendingChanges = list
      .filter((p) => p.state === "pending" && p.hash && p.diff && p.diff.length > 0)
      .map((p) => ({
        projectId: p.projectId,
        title: p.title,
        hash: p.hash!,
        diff: p.diff!,
      }));
    const projectSecrets = await getProjectSecrets();
    const callId = `call_${Date.now().toString(36)}`;
    const sessionRef: { current: CallSession | null } = { current: null };
    const link = { sock };
    // Пока браузер отвалился, кадры некуда слать — молча отбрасываем, звонок живёт.
    const toBrowserRef = (f: ServerFrame) => {
      try {
        link.sock.send(JSON.stringify(f));
      } catch {
        // сокет закрыт
      }
    };
    const session = new CallSession({
      callId,
      keys,
      voice: str(cfg.voice, "Algenib"),
      languageCode: str(cfg.languageCode, "ru-RU"),
      thinkingLevel: ((str(cfg.extendedThinkingLevel, "LOW").toUpperCase() || "LOW") as "LOW" | "MEDIUM" | "HIGH"),
      mode,
      routerInput: str(cfg.routerInput, "text") === "audio" ? "audio" : "text",
      maxCallMinutes: Math.min(120, Math.max(5, num(cfg.maxCallMinutes, 60))),
      callsProjectId: await ensureCallsProject().catch(() => undefined),
      brain: { config: resolveBrainConfig(cfg), keys },
      ownGitAccounts: str(cfg.ownGitAccounts, "").split(/[\s,]+/).filter(Boolean),
      store,
      sdk: bb.sdk,
      targetThreadId,
      targetProjectId,
      targetMessage: messageTarget?.message,
      targetSelectedText: messageTarget?.selectedText,
      projectRegistry,
      projectSecrets,
      rawProjectRegistry: rawRegistry,
      pendingRegistryChanges: pendingChanges,
      watchThread: (threadId: string) => eventBridge.watch(threadId),
      storageDir: join(bb.server.experimental_dataDir, "plugins", "live-call", "brain-files"),
      log: bb.log,
      toBrowser: toBrowserRef,
      sendBrowserAudio: (turnSeq, pcm) => {
        try {
          link.sock.send(packFrame(FRAME_PLAYBACK, turnSeq, pcm));
        } catch {
          // браузер отвалился
        }
      },
      wsFactory: (url) => {
        bb.log.info(`gemini ws connect ${url.replace(/key=[^&]+/, "key=…")}`);
        const w = new WebSocket(url);
        w.addEventListener("open", () => bb.log.info("gemini ws open"));
        w.addEventListener("close", (ev) => bb.log.warn(`gemini ws close ${(ev as CloseEvent).code} ${(ev as CloseEvent).reason}`));
        w.addEventListener("error", () => bb.log.warn("gemini ws error"));
        (w as unknown as { _liveClientRef?: unknown });
        return w;
      },
      ...sessionThreadHelpers(sessionRef),
    });
    sessionRef.current = session;
    let limitInterval: NodeJS.Timeout | null = null;
    let drainInterval: NodeJS.Timeout | null = null;
    const release = () => {
      if (limitInterval) {
        clearInterval(limitInterval);
        limitInterval = null;
      }
      if (drainInterval) {
        clearInterval(drainInterval);
        drainInterval = null;
      }
      if (active?.session !== session) return;
      if (active.grace) clearTimeout(active.grace);
      active = null;
      eventBridge.reset();
    };
    session.on("ended", release);
    active = { session, startedAt: Date.now(), link, detached: false, grace: null };
    // Сессия видна соединению до конца старта: «Завершить» и закрытие браузера во время
    // долгого старта (коннекторы до 10 с, тред) доходят до неё — иначе звонок-сирота держал
    // хост до maxCallMinutes (ревью PLUG-113, D).
    onSession?.(session);
    await session.start();
    // Лимит минут: проверка раз в 30 с (спека §4).
    limitInterval = setInterval(() => {
      if (!active || active.session !== session) {
        if (limitInterval) clearInterval(limitInterval);
        return;
      }
      session.checkTimeLimit();
    }, 30_000);
    limitInterval.unref?.();
    // События наблюдаемых тредов: вброс в паузе (спека §4 EventBridge).
    drainInterval = setInterval(() => {
      if (!active || active.session !== session) {
        if (drainInterval) clearInterval(drainInterval);
        return;
      }
      if (!eventBridge.canInject) return;
      const events = eventBridge.drain();
      for (const e of events) {
        toBrowserRef({ type: "event", kind: e.kind as "thread.idle" | "thread.failed" | "interaction.pending", threadId: e.threadId, summary: e.summary, queued: e.queued });
        // Звонок по треду: события чужих тредов голосу не нужны (живой звонок 03.11).
        if (session.targetThreadId && e.threadId !== session.targetThreadId) continue;
        session.injectWhenQuiet(`[СОБЫТИЕ] ${e.kind} ${e.threadId}: ${e.summary}`);
      }
    }, 1500);
    drainInterval.unref?.();
    return session;
  };

  // Перезагрузка или выключение плагина: закрываем звонки в SQLite и останавливаем их треды в BB (контракт §13.2).
  try {
    void (async () => {
      const projId = await ensureCallsProject().catch(() => null);
      const stopped = await closeStaleCallThreads(store, bb.sdk, projId, bb.log);
      if (stopped.length > 0) {
        bb.log.warn(`closeStale: остановлено ${stopped.length} зависших тредов в BB: ${stopped.join(", ")}`);
      }
    })();
  } catch (e) {
    bb.log.warn(`closeStaleCallThreads: ${String(e)}`);
  }
  bb.onDispose(async () => {
    eventBridge.reset();
    await Promise.all(Array.from(liveConnectorClients).map((c) => c.close().catch(() => {})));
    if (!active) return;
    // Браузеру «ended» не шлём: он переподключится, получит call_gone и сам начнёт
    // новый звонок — владелец остаётся на линии (приёмка 03.11: reload оборвал звонок).
    active.link.sock = { send() {}, close() {} } as unknown as Sock;
    await active.session.end("error").catch(() => {});
  });

  /** Один активный звонок на хост; второе подключение — busy + 4009 (контракт §2). */
  bb.http.experimental_websocket(
    "/call",
    () => {
      const state: { session: CallSession | null; helloTimer: NodeJS.Timeout | null } = { session: null, helloTimer: null };
      return {
        onOpen: (sock: Sock) => {
          state.helloTimer = setTimeout(() => {
            if (!state.session) sock.close(BUSY_CLOSE_CODE, "hello timeout");
          }, HELLO_TIMEOUT_MS);
        },
        onMessage: async (sock: Sock, data: string | Uint8Array) => {
          if (typeof data === "string") {
            let msg: unknown;
            try {
              msg = JSON.parse(data);
            } catch {
              return;
            }
            const parsed = clientFrame.safeParse(msg);
            if (!parsed.success) return;
            const frame = parsed.data;
            if (frame.type === "hello") {
              if (state.helloTimer) clearTimeout(state.helloTimer);
              if (!frame.token || frame.token !== callToken) {
                sock.send(JSON.stringify({
                  type: "error",
                  code: "unauthorized",
                  message: "неверный или отсутствующий токен",
                  retryable: false,
                } satisfies ServerFrame));
                sock.close(UNAUTHORIZED_CLOSE_CODE, "unauthorized");
                return;
              }
              // Звонок уже стартует или идёт диагностика коннекторов (§14.8, review PLUG-117):
              // второй hello в это окно не должен открыть второй звонок (ревью PLUG-113).
              if (!active && (starting || diagnosticsRunning || hasUnstoppedConnectors())) {
                sock.send(JSON.stringify({ type: "error", code: "busy", message: "уже идёт звонок", retryable: false } satisfies ServerFrame));
                sock.close(BUSY_CLOSE_CODE, "busy");
                return;
              }
              const decision = decideHello(
                active ? { callId: active.session.callId, detached: active.detached } : null,
                frame.resume,
              );
              if (decision === "reattach" && active) {
                // Возврат после обрыва: тот же звонок, новые сокет и кадры. Так же — после
                // перезагрузки страницы (WebView на iOS): новый hello без resume подхватывает
                // ждущий звонок, а не получает busy.
                if (active.grace) clearTimeout(active.grace);
                active.grace = null;
                active.detached = false;
                active.link.sock = sock;
                state.session = active.session;
                bb.log.info(`браузер вернулся в звонок ${active.session.callId}${frame.resume ? "" : " (новая страница)"}`);
                store.event(active.session.callId, "client_log", { event: "reattached", detail: frame.resume ? "resume" : "new page" });
                active.session.resendReady();
                return;
              }
              if (decision === "gone") {
                sock.send(JSON.stringify({ type: "error", code: "call_gone", message: "звонок уже завершён", retryable: false } satisfies ServerFrame));
                sock.close(BUSY_CLOSE_CODE, "call gone");
                return;
              }
              if (decision === "busy") {
                sock.send(JSON.stringify({ type: "error", code: "busy", message: "уже идёт звонок", retryable: false } satisfies ServerFrame));
                sock.close(BUSY_CLOSE_CODE, "busy");
                return;
              }
              // §12.13: threadId+projectId; messageSeq/selectedText без threadId; selectedText без messageSeq.
              const helloError = messageHelloError(frame);
              if (helloError) {
                sock.send(JSON.stringify({
                  type: "error",
                  code: "bad_hello",
                  message: helloError,
                  retryable: false,
                } satisfies ServerFrame));
                sock.close(4000, "bad hello");
                return;
              }
              if (frame.projectId) {
                const cfg = await settings_get();
                const raw = typeof cfg.projectCalls === "string" ? cfg.projectCalls : "";
                const projects = projectRegistry.listProjects(raw);
                const item = projects.find((p) => p.projectId === frame.projectId);
                if (!item) {
                  sock.send(JSON.stringify({
                    type: "error",
                    code: "project_not_configured",
                    message: `для проекта ${frame.projectId} звонок не настроен`,
                    retryable: false,
                  } satisfies ServerFrame));
                  sock.close(4000, "project not configured");
                  return;
                }
                if (item.state === "invalid") {
                  sock.send(JSON.stringify({
                    type: "error",
                    code: "invalid_registry",
                    message: item.error ?? "ошибка в настройках реестра проекта",
                    retryable: false,
                  } satisfies ServerFrame));
                  sock.close(4000, "invalid registry");
                  return;
                }
              }
              if (frame.threadId) {
                let targetThread: Record<string, unknown> | null = null;
                try {
                  const t = (await bb.sdk.threads.get({ threadId: frame.threadId })) as unknown as Record<string, unknown>;
                  if (t?.id) targetThread = t;
                } catch {
                  targetThread = null;
                }
                if (!targetThread) {
                  sock.send(JSON.stringify({
                    type: "error",
                    code: "thread_not_found",
                    message: `тред ${frame.threadId} не найден`,
                    retryable: false,
                  } satisfies ServerFrame));
                  sock.close(4000, "thread not found");
                  return;
                }
              }
              // §12.13: предмет звонка по сообщению ищется до startCall (как проверка треда):
              // нет сообщения с таким seq — явная ошибка, звонок не начинается.
              let targetMessage: ThreadMessage | undefined;
              if (frame.threadId && frame.messageSeq !== undefined) {
                targetMessage = await resolveTargetMessage(bb.sdk, frame.threadId, frame.messageSeq);
                if (!targetMessage) {
                  sock.send(JSON.stringify({
                    type: "error",
                    code: "message_not_found",
                    message: "сообщение не найдено в треде",
                    retryable: false,
                  } satisfies ServerFrame));
                  sock.close(4000, "message not found");
                  return;
                }
              }
              // Звонок по треду (§12.10) — строго normal (одна сессия gemini-4-live с инструментами).
              // Для общего звонка: Extended по умолчанию; «Быстрый» (normal) — если выбран явно.
              // Extended отключён (владелец 03.11, ADR-0006 пересмотр 2): модель Google ломается
              // («системная ошибка», нет инструментов). Любой звонок — одна сессия gemini-4-live.
              const callMode = "normal" as const;
              if (active || starting || diagnosticsRunning || hasUnstoppedConnectors()) {
                sock.send(JSON.stringify({ type: "error", code: "busy", message: "уже идёт звонок", retryable: false } satisfies ServerFrame));
                sock.close(BUSY_CLOSE_CODE, "busy");
                return;
              }
              starting = true;
              try {
                state.session = await startCall(
                  sock,
                  callMode,
                  frame.threadId,
                  frame.projectId,
                  (s) => {
                    state.session = s;
                    starting = false;
                  },
                  targetMessage ? { message: targetMessage, selectedText: frame.selectedText } : undefined,
                );
              } catch {
                // Ошибка уже ушла фреймом и соединение закрыто.
              } finally {
                starting = false;
              }
              return;
            }
            const s = state.session;
            if (!s) return;
            if (frame.type === "mute") s.setMuted(frame.muted);
            else if (frame.type === "playback_drained") s.onPlaybackDrained(frame.turnSeq);
            else if (frame.type === "playback_stopped") s.onPlaybackStopped(frame.turnSeq, frame.playedMs);
            else if (frame.type === "speech_start") s.onSpeechStart(frame.turnSeq, frame.playedMs);
            else if (frame.type === "switch_mode") {
              /* Extended отключён — переключение режима не выполняется (ADR-0006, пересмотр 2). */
            }
            else if (frame.type === "client_log") {
              bb.log.warn(`браузер: ${frame.event}${frame.detail ? ` — ${frame.detail}` : ""}`);
              store.event(state.session?.callId ?? "browser", "client_log", { event: frame.event, detail: frame.detail });
            }
            else if (frame.type === "text") s.sendUserMessage(frame.text);
            else if (frame.type === "confirm") s.decideConfirmation(frame.confirmationId, frame.decision);
            else if (frame.type === "end") void s.end("owner");
            return;
          }
          // Бинарный кадр: тип 0x01 — микрофон (контракт §2.1).
          try {
            const { type, pcm } = parseFrame(data instanceof Uint8Array ? data : new Uint8Array(data as ArrayBuffer));
            if (type !== FRAME_MIC) return;
            state.session?.onBrowserAudio(pcm);
          } catch {
            // Мусорный кадр игнорируем: протокол требует строгого заголовка.
          }
        },
        onClose: (sock: Sock) => {
          if (state.helloTimer) clearTimeout(state.helloTimer);
          const s = state.session;
          if (!s || !active || active.session !== s || active.link.sock !== sock) return;
          // Обрыв браузера (мобильная сеть, Connect, свернули приложение): звонок не рвём,
          // ждём возврата 20 с — фронтенд переподключается сам с hello { resume }.
          active.detached = true;
          bb.log.warn(`браузер отвалился от звонка ${s.callId}, жду возврата ${REATTACH_GRACE_MS / 1000} с`);
          store.event(s.callId, "client_log", { event: "detached" });
          const a = active;
          a.grace = setTimeout(() => {
            if (active === a && a.detached) void s.end("error");
          }, REATTACH_GRACE_MS);
        },
      };
    },
    { auth: "local" },
  );

  /** Канал сервер ↔ мост (контракт §7). hello/own/turn от моста, say/end к мосту. */
  bb.http.experimental_websocket(
    "/bridge",
    () => ({
      onOpen: (sock: Sock) => {
        bridges.add(sock);
      },
      onMessage: (sock: Sock, data: string | Uint8Array) => {
        if (typeof data !== "string") return;
        let m: { type?: string; threadId?: string; pid?: number; text?: string; token?: string };
        try {
          m = JSON.parse(data);
        } catch {
          return;
        }
        if (m.type === "hello") {
          if (m.token !== bridgeToken) {
            sock.close(UNAUTHORIZED_CLOSE_CODE, "unauthorized");
            return;
          }
          authedBridges.add(sock);
          bb.log.info(`bridge hello pid=${m.pid}`);
          return;
        }
        if (!authedBridges.has(sock)) {
          sock.close(UNAUTHORIZED_CLOSE_CODE, "unauthorized");
          return;
        }
        if (m.type === "own" && m.threadId) {
          bridgeOwner.set(m.threadId, sock);
          bb.log.info(`bridge owns ${m.threadId}`);
        } else if (m.type === "turn" && m.threadId) {
          bb.log.info(`bridge turn on ${m.threadId}`);
        } else if (m.type === "turn_closed" && m.threadId) {
          turnClosedWaiters.get(m.threadId)?.();
          void threadManager.processAdvanceQueue(m.threadId);
        }
      },
      onClose: (sock: Sock) => {
        bridges.delete(sock);
        for (const [threadId, s] of bridgeOwner) if (s === sock) bridgeOwner.delete(threadId);
      },
    }),
    { auth: "local" },
  );

  /** Провайдер «Live Call», скрытый из выбора агентов (ADR-0007, спайк-проверено). */
  bb.providers.register({
    id: "live-call",
    displayName: "Live Call",
    capabilities: {
      supportsServiceTier: false,
      supportsNativeUserQuestion: false,
      fork: "none",
      supportsManualCompaction: false,
      supportsThreadArchive: false,
      supportsThreadRename: false,
      permissionModes: ["full"],
      reasoningLevels: ["medium"],
    },
    composerActions: [],
    experimental_visibility: "installed",
    maintenance: { health: true },
  });

  /**
   * Треды звонков всегда прочитаны (решение владельца 02.11: не должны маячить).
   * Прочитанное отмечается при создании треда и после каждого завершённого хода.
   */
  const markCallThreadRead = async (threadId: string): Promise<void> => {
    try {
      await bb.sdk.threads.markRead({ threadId });
    } catch (e) {
      bb.log.warn(`markRead ${threadId} failed: ${String(e)}`);
    }
  };

  const isCallThread = async (threadId: string, projectId?: string): Promise<boolean> => {
    if (active?.session.threadId === threadId) return true;
    let pid = projectId;
    if (!pid) {
      try {
        const t = (await bb.sdk.threads.get({ threadId })) as unknown as { projectId?: string; providerId?: string };
        pid = t.projectId;
        if (t.providerId && t.providerId !== "live-call") return false;
      } catch {
        return false;
      }
    }
    if (!callsProjectCache) {
      const saved = str((await settings_get()).callsProjectId, "");
      callsProjectCache = saved || null;
    }
    return pid !== undefined && pid === callsProjectCache;
  };

  void (async () => {
    // Зачистка при загрузке: всё непрочитанное в проекте «Звонки» — прочитано.
    try {
      const saved = str((await settings_get()).callsProjectId, "");
      if (!saved) return;
      callsProjectCache = saved;
      const threads = (await bb.sdk.threads.list({ projectId: saved, limit: 100 }) as unknown as Array<{ id: string; lastReadAt: number | null; latestAttentionAt?: number }>) ?? [];
      for (const t of threads) {
        if (t.latestAttentionAt && (!t.lastReadAt || t.latestAttentionAt > t.lastReadAt)) {
          await markCallThreadRead(t.id);
        }
      }
    } catch (e) {
      bb.log.warn(`unread sweep failed: ${String(e)}`);
    }
  })();

  /** События BB: доклады о тредах и pending-вопросах (спека §4 EventBridge). */
  bb.events.on("thread.idle", ({ thread, lastAssistantText }) => {
    if (active?.session && thread.id !== active.session.threadId) {
      eventBridge.onThreadIdle(thread.id, (lastAssistantText ?? "тред закончил").slice(0, 300));
    }
    void isCallThread(thread.id, thread.projectId).then(async (yes) => { if (yes) await markCallThreadRead(thread.id); });
  });
  bb.events.on("thread.failed", ({ thread, error }) => {
    if (active?.session && thread.id !== active.session.threadId) {
      eventBridge.onThreadFailed(thread.id, (error ?? "тред упал").slice(0, 300));
    }
    void isCallThread(thread.id, thread.projectId).then(async (yes) => { if (yes) await markCallThreadRead(thread.id); });
  });
  bb.events.on("thread.created", ({ thread }) => {
    void isCallThread(thread.id, thread.projectId).then(async (yes) => { if (yes) await markCallThreadRead(thread.id); });
  });
  bb.events.on("interaction.pending" as never, ((payload: { thread: { id: string; title?: string }; interaction: { payload?: Record<string, unknown>; kind?: string } }) => {
    if (!active?.session) return;
    const kind = payload.interaction?.payload?.kind === "approval" ? "permission" : "question";
    eventBridge.onInteractionPending(
      payload.thread.id,
      payload.thread.title ?? "",
      kind,
      String(payload.interaction?.payload?.prompt ?? payload.interaction?.payload?.reason ?? ""),
    );
  }) as never);

  const brainState = async () => {
    const config = resolveBrainConfig(await settings_get());
    return {
      engine: config.engine,
      providerId: config.providerId,
      model: config.model,
      reasoningLevel: config.reasoningLevel,
      gemini: describeBrain(config, "gemini"),
      problem: config.engine === "agent" ? await brainAgentProblem(bb.sdk, config) : null,
    };
  };

  /** RPC: статус и проба Extended (контракт §9). */
  bb.rpc.register(rpcContract, {
    status: async () => {
      const keys = await keysList();
      return {
        configured: keys.length > 0,
        keys: keys.length,
        activeCall: active
          ? {
              callId: active.session.callId,
              threadId: active.session.threadId,
              mode: active.session.mode,
              startedAt: active.startedAt,
            }
          : null,
      };
    },
    clientLog: async ({ event, detail }) => {
      bb.log.warn(`браузер (rpc): ${event}${detail ? ` — ${detail}` : ""}`);
      return { ok: true };
    },
    callToken: async () => ({ token: callToken }),
    brainGet: brainState,
    brainSet: async ({ engine, agent }) => {
      await settings.experimental_set({
        ...(engine ? { brainEngine: engine } : {}),
        ...(agent ? { brainProvider: agent.providerId, brainModel: agent.model, brainReasoning: agent.reasoningLevel } : {}),
      });
      return brainState();
    },
    probe: async () => {
      const keys = await keysList();
      if (keys.length === 0) return { extendedNativeTools: false, checkedAt: new Date().toISOString(), detail: "нет ключей" };
      const result = await probeExtended(keys[0], bb);
      return { ...result, checkedAt: new Date().toISOString() };
    },
    projectCallsList: async () => {
      const cfg = await settings_get();
      const raw = typeof cfg.projectCalls === "string" ? cfg.projectCalls : "";
      const projects = projectRegistry.listProjects(raw);
      return { projects };
    },
    projectCallsApprove: async ({ projectId, hash }) => {
      const cfg = await settings_get();
      const raw = typeof cfg.projectCalls === "string" ? cfg.projectCalls : "";
      const res = projectRegistry.approve(projectId, hash, raw);
      if (res.ok) {
        bb.log.info(`реестр проекта ${projectId} подтверждён (hash=${hash.slice(0, 8)})`);
        store.event("registry", "registry_approved", { projectId, hash });
      }
      return res;
    },
    projectCallsReject: async ({ projectId }) => {
      bb.log.info(`реестр проекта ${projectId} отклонён`);
      store.event("registry", "registry_rejected", { projectId });
      const cfg = await settings_get();
      const raw = typeof cfg.projectCalls === "string" ? cfg.projectCalls : "";
      return projectRegistry.reject(projectId, raw);
    },
  });

  /** CLI: bb call status | calls | transcript | probe (контракт §9). */
  bb.cli.register({
    name: "call",
    summary: "Голосовые звонки live-call",
    commands: [
      { name: "status", summary: "Настроен ли плагин и идёт ли звонок", usage: "bb call status" },
      { name: "calls", summary: "Последние звонки", usage: "bb call calls [--limit N]" },
      { name: "transcript", summary: "Транскрипт звонка", usage: "bb call transcript <callId>" },
      { name: "probe", summary: "Доставляет ли Extended Thinking toolCall", usage: "bb call probe" },
      { name: "token", summary: "Токен для подключения к звонку", usage: "bb call token" },
      { name: "tool", summary: "Выполнить инструмент чтения без звонка (отладка данных)", usage: "bb call tool <имя> [json-аргументы]" },
      { name: "connectors", summary: "Диагностика коннекторов проекта (§14.8)", usage: "bb call connectors [--project <projId>]" },
    ],
    async run(argv) {
      const cmd = argv[0] ?? "status";
      if (cmd === "status") {
        const keys = await keysList();
        const brain = resolveBrainConfig(await settings_get());
        const problem = brain.engine === "agent" ? await brainAgentProblem(bb.sdk, brain) : null;
        return {
          exitCode: 0,
          stdout: `ключи: ${keys.length}; мозг: ${describeBrain(brain)}${problem ? ` — не ответит: ${problem}` : ""}; звонок: ${active ? `активен (${active.session.mode})` : "нет"}; проект: ${str((await settings_get()).callsProjectId, "не создан")}\n`,
        };
      }
      if (cmd === "token") {
        return { exitCode: 0, stdout: `${callToken}\n` };
      }
      if (cmd === "calls") {
        const rows = store.calls(20);
        return {
          exitCode: 0,
          stdout: rows.map((r) => `${r.id} ${new Date(r.startedAt).toISOString()} ${r.endReason ?? "идёт"}\n`).join("") || "нет звонков\n",
        };
      }
      if (cmd === "transcript") {
        const id = argv[1];
        if (!id) return { exitCode: 2, stdout: "usage: bb call transcript <callId>\n" };
        const rows = store.transcript(id);
        return {
          exitCode: 0,
          stdout: rows.map((r) => `${new Date(r.ts).toISOString()} [${r.kind}] ${r.payload.slice(0, 200)}\n`).join("") || "нет событий\n",
        };
      }
      if (cmd === "probe") {
        const keys = await keysList();
        if (keys.length === 0) return { exitCode: 1, stdout: "нет ключей\n" };
        const r = await probeExtended(keys[0], bb);
        return { exitCode: r.extendedNativeTools ? 0 : 1, stdout: `extendedNativeTools: ${r.extendedNativeTools}\n${r.detail ?? ""}\n` };
      }
      if (cmd === "tool") {
        // Только класс R: отладка того, что инструменты отдают модели. Записи — только в звонке через подтверждение.
        const def = toolByName(argv[1] ?? "");
        if (!def) return { exitCode: 2, stdout: "usage: bb call tool <имя> [json]\n" };
        if (def.cls !== "R") return { exitCode: 2, stdout: `${def.name} — класс ${def.cls}, вне звонка не выполняется\n` };
        let args: Record<string, unknown> = {};
        try {
          args = argv[2] ? (JSON.parse(argv.slice(2).join(" ")) as Record<string, unknown>) : {};
        } catch {
          return { exitCode: 2, stdout: "аргументы — JSON\n" };
        }
        const ctx = {
          sdk: bb.sdk,
          reportAction: () => {},
          callsProjectId: () => null,
          // только чтение: recall вне звонка показывает ту же память звонков, add здесь недостижим (класс C отклонён выше)
          voiceMemory: { add: () => ({ id: 0, duplicate: true }), list: () => store.listMemory() },
        } as unknown as Parameters<typeof def.execute>[1];
        const result = await def.execute(args, ctx);
        return { exitCode: result.ok ? 0 : 1, stdout: JSON.stringify(result, null, 1).slice(0, 8000) + "\n" };
      }
      if (cmd === "connectors") {
        const projectSecrets = await getProjectSecrets();
        const allSecretValues = Object.values(projectSecrets).filter(isValidSecretValue);
        const maskOutput = (text: string) => maskSecrets(text, allSecretValues);

        let targetProjectId: string | undefined = undefined;
        for (let i = 1; i < argv.length; i++) {
          const arg = argv[i];
          if (arg === "--project") {
            if (i + 1 < argv.length) {
              targetProjectId = argv[i + 1];
              i++;
            } else {
              return { exitCode: 2, stdout: maskOutput("usage: bb call connectors [--project <projId>]\n") };
            }
          } else if (arg.startsWith("--project=")) {
            targetProjectId = arg.slice("--project=".length);
          } else {
            return {
              exitCode: 2,
              stdout: maskOutput(`неизвестный аргумент: ${arg}\nusage: bb call connectors [--project <projId>]\n`),
            };
          }
        }
        if (targetProjectId !== undefined && !targetProjectId.trim()) {
          return { exitCode: 2, stdout: maskOutput("usage: bb call connectors [--project <projId>]\n") };
        }

        // Взаимное исключение со звонком (§14.8, review PLUG-117)
        if (starting || active || diagnosticsRunning || hasUnstoppedConnectors()) {
          return { exitCode: 1, stdout: maskOutput("идёт звонок, повторите позже\n") };
        }

        diagnosticsRunning = true;
        const activeClients: McpClient[] = [];
        let res: { exitCode: number; stdout: string } | undefined;
        try {
          res = await diagnoseConnectors(targetProjectId?.trim(), activeClients, projectSecrets, allSecretValues);
        } finally {
          const closeResults = await Promise.allSettled(
            activeClients.map((c) => c.close()),
          );
          let unstoppedInfo = "";
          for (let idx = 0; idx < activeClients.length; idx++) {
            const r = closeResults[idx];
            const c = activeClients[idx];
            if (r.status === "rejected") {
              const pid = c.getPid?.();
              unstoppedInfo += `${c.config.id}: не остановлен${pid ? ` (pid ${pid})` : ""}\n`;
            }
          }
          diagnosticsRunning = false;
          if (unstoppedInfo) {
            return {
              exitCode: 1,
              stdout: maskOutput((res ? res.stdout : "") + unstoppedInfo),
            };
          }
        }
        if (!res) {
          return { exitCode: 1, stdout: maskOutput("ошибка выполнения диагностики\n") };
        }
        return { exitCode: res.exitCode, stdout: maskOutput(res.stdout) };
      }
      return { exitCode: 2, stdout: "usage: bb call status|calls|transcript <callId>|probe|connectors [--project <id>]\n" };
    },
  });

  const diagnoseConnectors = async (
    targetProjectId: string | undefined,
    activeClients: McpClient[],
    projectSecrets: Record<string, string>,
    allSecretValues: string[],
  ): Promise<{ exitCode: number; stdout: string }> => {
    const cfg = await settings_get();
    const rawProjectCalls = typeof cfg.projectCalls === "string" ? cfg.projectCalls : "";

    const projectList = projectRegistry.listProjectsReadOnly(rawProjectCalls);

    if (targetProjectId) {
      const matched = projectList.find((p) => p.projectId === targetProjectId);
      if (!matched) {
        return {
          exitCode: 2,
          stdout: maskSecrets(`проект «${targetProjectId}» не найден в реестре\n`, allSecretValues),
        };
      }
    }

    const projectsToDiagnose = targetProjectId
      ? projectList.filter((p) => p.projectId === targetProjectId)
      : projectList;

    if (projectsToDiagnose.length === 0) {
      return { exitCode: 0, stdout: "нет проектов в реестре projectCalls\n" };
    }

    const lines: string[] = [];
    let hasError = false;

    for (const item of projectsToDiagnose) {
      lines.push(`проект: ${item.projectId} (${item.title})`);
      lines.push(`состояние реестра: ${item.state}`);

      const approvedSnap = store.getApprovedProject(item.projectId);
      let approvedConfig: ProjectConfig | null = null;
      if (approvedSnap?.configJson) {
        try {
          approvedConfig = JSON.parse(approvedSnap.configJson) as ProjectConfig;
        } catch {
          approvedConfig = null;
        }
      }

      if (!approvedConfig) {
        hasError = true;
        lines.push("  нет подтверждённого снимка (коннекторы не запускались)");
        if (item.error) {
          lines.push(`  ошибка: ${item.error}`);
        }
        const currentConnectors = item.connectors ?? [];
        for (const conn of currentConnectors) {
          const transportStr =
            conn.transport === "stdio"
              ? `stdio: [${(conn.command ?? []).join(" ")}]`
              : `http: ${conn.url ?? "-"}`;
          lines.push(`коннектор: ${conn.id}`);
          lines.push(`  состояние реестра: ${item.state}`);
          lines.push(`  транспорт: ${transportStr}`);
          lines.push(`  статус: нет подтверждённого снимка (не запускался)`);
          lines.push(`  ручки: (не запускался)`);
        }
        continue;
      }

      if (item.state !== "approved") {
        lines.push(`  снимок: используется прежний подтверждённый снимок (текущая запись отличается: ${item.state})`);
      }

      // Чтение окружения только для целевого проекта (§14.8, review PLUG-117)
      let projectRoot = "";
      try {
        const p = (await bb.sdk.projects.get({ projectId: item.projectId })) as Record<string, unknown>;
        const sources = (p?.sources ?? []) as Array<{ path?: string; isDefault?: boolean }>;
        projectRoot = sources.find((s) => s.isDefault)?.path ?? sources[0]?.path ?? "";
      } catch {
        // fallback
      }
      const repoEnv = readProjectRepoConfig(projectRoot);

      const connectors = approvedConfig.connectors;
      if (connectors.length === 0) {
        lines.push("  нет коннекторов в подтверждённом снимке");
        continue;
      }

      const clientEntries = connectors.map((connCfg) => {
        const client = new McpClient(connCfg, projectSecrets, {
          info: (s) => bb.log.info(maskSecrets(s, allSecretValues)),
          warn: (s) => bb.log.warn(maskSecrets(s, allSecretValues)),
          error: (s) => bb.log.error(maskSecrets(s, allSecretValues)),
        });
        activeClients.push(client);
        return { connCfg, client };
      });

      const results = await Promise.allSettled(
        clientEntries.map(async ({ client }) => {
          try {
            return await client.start(10_000);
          } finally {
            if (!diagnosticsRunning) {
              client.close().catch(() => {});
            }
          }
        }),
      );

      const projectSeenNames = new Set<string>();

      for (let i = 0; i < connectors.length; i++) {
        const connCfg = connectors[i];
        const res = results[i];
        const transportStr =
          connCfg.transport === "stdio"
            ? `stdio: [${(connCfg.command ?? []).join(" ")}]`
            : `http: ${connCfg.url ?? "-"}`;

        lines.push(`коннектор: ${connCfg.id}`);
        lines.push(`  состояние реестра: ${item.state}`);
        lines.push(`  транспорт: ${transportStr}`);

        if (res.status === "rejected") {
          hasError = true;
          const rawErr = String(res.reason?.message ?? res.reason);
          lines.push(`  статус: ошибка (${rawErr})`);
          lines.push(`  ручки: (коннектор не поднялся)`);
        } else {
          const tools = res.value;
          lines.push(`  статус: ok`);
          if (tools.length === 0) {
            lines.push(`  ручки: (нет ручек)`);
          } else {
            lines.push(`  ручки:`);
            for (const t of tools) {
              const inspected = inspectConnectorTool(t, connCfg, repoEnv, projectSeenNames);
              if (inspected.status === "active") {
                lines.push(`    - ${t.name}: ${inspected.cls}`);
              } else {
                let reasonStr: string = inspected.skipReason ?? "unknown";
                if (inspected.skipReason === "name_collision") {
                  reasonStr = "конфликт имени (name_collision)";
                } else if (inspected.skipReason === "invalid_class") {
                  reasonStr = "неверный класс (invalid_class)";
                }
                lines.push(`    - ${t.name}: ${reasonStr}`);
              }
            }
          }
        }
      }
    }

    const stdout = lines.map((l) => maskSecrets(l, allSecretValues)).join("\n") + "\n";
    return { exitCode: hasError ? 1 : 0, stdout };
  };
}

/**
 * Проба `bb call probe`: одна сессия Extended с объявленным NON_BLOCKING
 * инструментом; toolCall за 30 с — значит Google починил, режим можно менять
 * в настройках (спека §6 CLI). Режимы сама не меняет.
 */
async function probeExtended(key: string, bb: BbPluginApi): Promise<{ extendedNativeTools: boolean; detail?: string }> {
  const client = new LiveClient({
    key,
    model: "gemini-3.8-live-extended-thinking",
    voice: "Algenib",
    languageCode: "ru-RU",
    systemInstruction: "Ты проверочный агент. При любом сообщении вызови инструмент probe_tool.",
    thinkingLevel: "LOW",
    tools: [{ functionDeclarations: [{ name: "probe_tool", description: "пробный инструмент", behavior: "NON_BLOCKING", parameters: { type: "object", properties: {} } }] }],
  });
  let got = false;
  client.on("toolCall", () => {
    got = true;
  });
  return await new Promise((resolve) => {
    const finish = (detail: string) => {
      client.close();
      resolve({ extendedNativeTools: got, detail });
    };
    client.on("close", (code) => finish(`соединение закрыто (${code})`));
    client.on("setupComplete", () => client.sendClientContent("Вызови probe_tool.", true));
    const timer = setTimeout(() => finish(got ? "toolCall получен" : "toolCall не пришёл за 30 с"), 30_000);
    timer.unref?.();
    client.connect();
    void bb;
  });
}

/** Хеш аргументов доступен и серверу — для журналов вердиктов (контракт §5). */
export { argsHash };

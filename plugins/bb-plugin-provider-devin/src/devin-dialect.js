// src/devin-dialect.js (вставляется в вендорную копию моста src/vendor/acp-bridge.js)
//
// Собственные импорты диалекта (docs/specs/provider-devin.md §5.2)
// Не зависят от внутренних идентификаторов бандла esbuild.

function devinSubagentDetail(input) {
  const parts = [];
  if (input.profile !== void 0) {
    parts.push(input.profile.replace(/^subagent_/u, ""));
  }
  if (input.is_background === true) {
    parts.push("в фоне");
  }
  return parts.length === 0 ? void 0 : parts.join(" · ");
}

function devinClassifyToolCall(event) {
  const raw = event.rawInput;
  if (!raw || typeof raw !== "object") {
    return void 0;
  }
  const task = typeof raw.task === "string" ? raw.task : void 0;
  if (task === void 0) {
    return void 0;
  }
  const profile = typeof raw.profile === "string" ? raw.profile : void 0;
  const isBackground = raw.is_background === true;
  const title = typeof raw.title === "string" ? raw.title : (typeof event.title === "string" ? event.title : void 0);

  if (profile === void 0 && !/subagent/iu.test(event.title ?? "")) {
    return void 0;
  }
  const label = title ?? "Devin subagent";
  const detail = devinSubagentDetail({ profile, is_background: isBackground });
  return {
    item: {
      type: "delegation",
      childRef: event.toolCallId,
      label,
      background: isBackground
    },
    presentation: delegationPresentation({ label, ...detail === void 0 ? {} : { detail } })
  };
}

// -------------------------------------------------------------
// SWE-2.1: подпись в каталоге и проверка «применено == запрошено» (§11.2–§11.3)
// -------------------------------------------------------------

// Технический ID семейства SWE-2.1, как его публикует Devin ACP. Суффикс
// "medium" — часть ID, а не reasoning запуска (§11.1).
var DEVIN_SWE_2_1_MODEL_ID = "swe-2-1-medium";
var DEVIN_SWE_2_1_DISPLAY_NAME = "SWE-2.1";

function devinPresentModel(model) {
  if (!model || model.id !== DEVIN_SWE_2_1_MODEL_ID) {
    return model;
  }
  return { ...model, displayName: DEVIN_SWE_2_1_DISPLAY_NAME };
}

var DEVIN_ACP_MAINTENANCE = {
  loginCommand: "devin auth login",
  readAccount: readDevinAccount,
  readUsage: readDevinUsage
};

var DEVIN_ACP_DIALECT = {
  id: "devin",
  classifyToolCall: devinClassifyToolCall,
  presentModel: devinPresentModel,
  maintenance: DEVIN_ACP_MAINTENANCE
};

class DevinAcpConfigError extends Error {
  constructor(message) {
    super(`Devin ACP: ${message}. The request was not sent to the model.`);
    this.name = "DevinAcpConfigError";
  }
}

var devinAcpPassThroughSchema = {
  safeParse(value) {
    return { success: true, data: value };
  }
};

function devinAcpConfigTimeoutMs() {
  return typeof ACP_SESSION_CONFIG_TIMEOUT_MS === "number" ? ACP_SESSION_CONFIG_TIMEOUT_MS : 60000;
}

function findDevinAcpModelOption(configOptions) {
  const options = Array.isArray(configOptions) ? configOptions : [];
  return options.find((option) => option?.category === "model") ?? options.find((option) => option?.id === "model");
}

function findDevinAcpThoughtLevelOption(configOptions) {
  const options = Array.isArray(configOptions) ? configOptions : [];
  return options.find((option) => option?.category === "thought_level");
}

// Модель из состояния, которое вернул сам ACP. Локальное зеркало сюда не попадает:
// devin-путь пишет в nativeConfig только ответы ACP.
function devinAcpCurrentModel(state) {
  const option = findDevinAcpModelOption(state?.configOptions);
  if (option && typeof option.currentValue === "string") {
    return option.currentValue;
  }
  const currentModelId = state?.models?.currentModelId;
  return typeof currentModelId === "string" ? currentModelId : void 0;
}

function devinAcpStateFromResponse(response) {
  if (!response || typeof response !== "object") {
    return void 0;
  }
  const configOptions = Array.isArray(response.configOptions) && response.configOptions.length > 0 ? response.configOptions : void 0;
  const models = response.models && typeof response.models === "object" && typeof response.models.currentModelId === "string" ? response.models : void 0;
  if (configOptions === void 0 && models === void 0) {
    return void 0;
  }
  return { configOptions, models };
}

function devinRecordAcpState(session, state, options) {
  let configOptions = state.configOptions ?? session.nativeConfig?.configOptions;
  if (options?.resetReasoning && Array.isArray(configOptions)) {
    configOptions = configOptions.map((option) => {
      if (option?.category === "thought_level" || option?.id === "thought_level") {
        const { currentValue: _ignored, ...rest } = option;
        return rest;
      }
      if (option?.category === "model" || option?.id === "model") {
        const currentModelId = state.models?.currentModelId;
        if (typeof currentModelId === "string") {
          return { ...option, currentValue: currentModelId };
        }
      }
      return option;
    });
  }
  session.nativeConfig = {
    configOptions,
    models: state.models ?? session.nativeConfig?.models
  };
}

function devinErrorText(error) {
  return error instanceof Error ? error.message : String(error);
}

async function devinApplyAcpModel(session, sessionId, modelId) {
  const state = session.nativeConfig ?? {};
  const current = devinAcpCurrentModel(state);
  if (current === modelId) {
    return;
  }
  const modelOption = findDevinAcpModelOption(state.configOptions);
  const availableModels = Array.isArray(state.models?.availableModels) ? state.models.availableModels : [];
  const sessionModelsIncludeSelection = availableModels.some((model) => model?.modelId === modelId);
  if (modelOption && !(modelOption.options ?? []).some((option) => option?.value === modelId) && !sessionModelsIncludeSelection) {
    throw new DevinAcpConfigError(`model "${modelId}" is not available in this ACP session (current "${current ?? "unknown"}")`);
  }
  if (!modelOption && !sessionModelsIncludeSelection) {
    throw new DevinAcpConfigError(`model "${modelId}" cannot be selected: the ACP session reported no model option (current "${current ?? "unknown"}")`);
  }
  let response;
  let useSetModel = !modelOption;
  if (modelOption) {
    try {
      response = await session.connection.request({
        method: "session/set_config_option",
        params: { sessionId, configId: modelOption.id, value: modelId },
        resultSchema: devinAcpPassThroughSchema,
        timeoutMs: devinAcpConfigTimeoutMs()
      });
    } catch (error) {
      if (!sessionModelsIncludeSelection) {
        throw new DevinAcpConfigError(`setting model "${modelId}" was rejected: ${devinErrorText(error)}`);
      }
      useSetModel = true;
    }
  }
  if (useSetModel) {
    try {
      response = await session.connection.request({
        method: "session/set_model",
        params: { sessionId, modelId },
        resultSchema: devinAcpPassThroughSchema,
        timeoutMs: devinAcpConfigTimeoutMs()
      });
    } catch (error) {
      throw new DevinAcpConfigError(`setting model "${modelId}" was rejected: ${devinErrorText(error)}`);
    }
  }
  const confirmed = devinAcpStateFromResponse(response);
  if (confirmed === void 0) {
    throw new DevinAcpConfigError(`model "${modelId}" was not confirmed: the ACP response carried no session state`);
  }
  devinRecordAcpState(session, confirmed, {
    resetReasoning: useSetModel && confirmed.configOptions === void 0
  });
}

async function devinApplyAcpReasoning(session, sessionId, reasoningLevel) {
  const thoughtOption = findDevinAcpThoughtLevelOption(session.nativeConfig?.configOptions);
  if (!thoughtOption) {
    throw new DevinAcpConfigError(`reasoning "${reasoningLevel}" was not confirmed: the ACP session reported no reasoning (thought_level) option`);
  }
  const values = (thoughtOption.options ?? []).map((option) => option?.value).filter((value) => typeof value === "string");
  if (!values.includes(reasoningLevel)) {
    throw new DevinAcpConfigError(`reasoning "${reasoningLevel}" is not offered by the ACP session (offered: ${values.join(", ") || "none"})`);
  }
  if (thoughtOption.currentValue === reasoningLevel) {
    return;
  }
  let response;
  try {
    response = await session.connection.request({
      method: "session/set_config_option",
      params: { sessionId, configId: thoughtOption.id, value: reasoningLevel },
      resultSchema: devinAcpPassThroughSchema,
      timeoutMs: devinAcpConfigTimeoutMs()
    });
  } catch (error) {
    throw new DevinAcpConfigError(`setting reasoning "${reasoningLevel}" was rejected: ${devinErrorText(error)}`);
  }
  const confirmed = devinAcpStateFromResponse(response);
  if (confirmed?.configOptions === void 0) {
    throw new DevinAcpConfigError(`reasoning "${reasoningLevel}" was not confirmed: the ACP response carried no session options`);
  }
  devinRecordAcpState(session, confirmed);
}

// У этих моделей нет опции thought_level: каталог сообщает пустой список уровней и
// default "medium". Только для пары «модель из набора + medium» устанавливать и
// подтверждать нечего (ADR-0088); отсутствие опции у других моделей — ошибка.
const DEVIN_MODELS_WITHOUT_REASONING = new Set(["swe-2-flash-medium"]);

function devinReasoningNotApplicable(session, modelId, reasoningLevel) {
  return reasoningLevel === "medium" && DEVIN_MODELS_WITHOUT_REASONING.has(modelId) && !findDevinAcpThoughtLevelOption(session.nativeConfig?.configOptions);
}

// Заменяет selectAcpNativeModel SDK для диалекта devin. Устанавливает запрошенные
// модель и reasoning и сверяет их с состоянием, которое вернул сам ACP, до
// session/prompt. Не подставляет близкий уровень, не пишет локальное зеркало и
// не проверяет, что запрошено именно max (это делают вызывающие стороны, §11.1).
async function devinSelectAndVerifyNativeModel(args) {
  const selection = args.modelSelection;
  if (!selection || !("modelId" in selection)) {
    return;
  }
  const { session, sessionId } = args;
  const modelId = selection.modelId;
  let reasoningLevel = selection.reasoningLevel;
  await devinApplyAcpModel(session, sessionId, modelId);
  if (devinReasoningNotApplicable(session, modelId, reasoningLevel)) {
    reasoningLevel = void 0;
  }
  if (reasoningLevel !== void 0) {
    await devinApplyAcpReasoning(session, sessionId, reasoningLevel);
  }
  const appliedModel = devinAcpCurrentModel(session.nativeConfig);
  if (appliedModel !== modelId) {
    throw new DevinAcpConfigError(`requested model "${modelId}" but the ACP session reports "${appliedModel ?? "unknown"}"`);
  }
  if (reasoningLevel !== void 0) {
    const appliedReasoning = findDevinAcpThoughtLevelOption(session.nativeConfig?.configOptions)?.currentValue;
    if (appliedReasoning !== reasoningLevel) {
      throw new DevinAcpConfigError(`requested reasoning "${reasoningLevel}" but the ACP session reports "${appliedReasoning ?? "unknown"}"`);
    }
  }
}

function getDevinStateDir() {
  return process.env.BB_DEVIN_STATE_DIR || devinPath.join(devinOs.homedir(), ".local", "state", "bb-devin");
}

function persistDevinBbInstructions(bbThreadId, instructions) {
  if (typeof instructions !== "string" || instructions.length === 0 || !/^thr_[a-z0-9]+$/u.test(bbThreadId)) {
    return;
  }
  const stateDir = getDevinStateDir();
  const dir = devinPath.join(stateDir, "instructions");
  try {
    devinFsSync.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      devinFsSync.chmodSync(stateDir, 0o700);
    } catch {}
    try {
      devinFsSync.chmodSync(dir, 0o700);
    } catch {}
    const file = devinPath.join(dir, `${bbThreadId}.md`);
    const rand = Math.random().toString(36).slice(2, 10);
    const tmp = devinPath.join(dir, `${bbThreadId}.${process.pid}.${rand}.tmp`);
    devinFsSync.writeFileSync(tmp, instructions, { mode: 0o600 });
    try {
      devinFsSync.chmodSync(tmp, 0o600);
    } catch {}
    devinFsSync.renameSync(tmp, file);
  } catch (err) {}
}

function isBbSystemNotice(input) {
  const first = Array.isArray(input) ? input.find((item) => item && item.type === "text") : void 0;
  const text = typeof first?.text === "string" ? first.text : "";
  return text.startsWith("[bb system]") || text.startsWith("[orchestrator]");
}

var DEVIN_ACP_MODE_BY_PERMISSION_MODE = {
  "accept-edits": "accept-edits",
  auto: "smart",
  full: "bypass",
  "workspace-write": "accept-edits"
};

function findDevinAcpModeConfigOption(configOptions) {
  const options = configOptions ?? [];
  return options.find((option) => option.category === "mode") ?? options.find((option) => option.id === "mode");
}

async function applyDevinAcpSessionMode(args) {
  const target = DEVIN_ACP_MODE_BY_PERMISSION_MODE[args.permissionMode];
  if (target === void 0) {
    return;
  }
  const modeOption = findDevinAcpModeConfigOption(args.configOptions);
  if (modeOption === void 0 || !(modeOption.options ?? []).some((option) => option.value === target)) {
    process.stderr.write(
      `acp bridge: ACP agent "${args.agentLabel}" does not offer session mode "${target}" for permissionMode "${args.permissionMode}"; leaving the agent's default mode\n`
    );
    return;
  }
  try {
    const res = await args.connection.request({
      method: "session/set_config_option",
      params: {
        sessionId: args.sessionId,
        configId: modeOption.id,
        value: target
      },
      resultSchema: {
        safeParse(value) {
          return { success: true, data: value };
        }
      },
      timeoutMs: typeof ACP_SESSION_CONFIG_TIMEOUT_MS === "number" ? ACP_SESSION_CONFIG_TIMEOUT_MS : 60000
    });
    if (res && typeof res === "object" && Array.isArray(res.configOptions)) {
      if (args.session?.nativeConfig) {
        args.session.nativeConfig.configOptions = res.configOptions;
      }
      if (args.session?.model) {
        args.session.model.applyConfigOptions(res.configOptions);
      }
      return res.configOptions;
    }
  } catch (error) {
    process.stderr.write(
      `acp bridge: failed to set ACP session mode "${target}" on "${args.agentLabel}": ${error instanceof Error ? error.message : String(error)}\n`
    );
  }
}

// -------------------------------------------------------------
// Wedged sessions storage and LRU streak accounting (§7.4 п.2, §8)
// -------------------------------------------------------------

var stallStreakByProviderSession = new Map();

function noteDevinStallStreak(sessionId) {
  if (!sessionId) return 0;
  const current = (stallStreakByProviderSession.get(sessionId) ?? 0) + 1;
  stallStreakByProviderSession.delete(sessionId);
  stallStreakByProviderSession.set(sessionId, current);
  if (stallStreakByProviderSession.size > 200) {
    const firstKey = stallStreakByProviderSession.keys().next().value;
    stallStreakByProviderSession.delete(firstKey);
  }
  return current;
}

function getWedgedSessionsFilePath() {
  return devinPath.join(getDevinStateDir(), "wedged-sessions.json");
}

function readWedgedDevinSessions() {
  const filePath = getWedgedSessionsFilePath();
  try {
    const text = devinFsSync.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

var cachedWedgedStateDir = null;
var cachedWedgedSet = null;

function syncWedgedSessionsCache() {
  const stateDir = getDevinStateDir();
  const list = readWedgedDevinSessions();
  cachedWedgedStateDir = stateDir;
  cachedWedgedSet = new Set(list);
  return list;
}

function getWedgedSet() {
  const stateDir = getDevinStateDir();
  if (cachedWedgedSet === null || cachedWedgedStateDir !== stateDir) {
    syncWedgedSessionsCache();
  }
  return cachedWedgedSet;
}

function isDevinSessionWedged(sessionId) {
  if (!sessionId) return false;
  syncWedgedSessionsCache();
  return cachedWedgedSet.has(sessionId);
}

function addWedgedDevinSession(sessionId) {
  if (!sessionId) return;
  const stateDir = getDevinStateDir();
  try {
    devinFsSync.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    try { devinFsSync.chmodSync(stateDir, 0o700); } catch {}
  } catch {}
  const list = syncWedgedSessionsCache();
  const filtered = list.filter((id) => id !== sessionId);
  filtered.push(sessionId);
  const capped = filtered.slice(-200);
  const filePath = getWedgedSessionsFilePath();
  const rand = Math.random().toString(36).slice(2, 10);
  const tmp = `${filePath}.${process.pid}.${rand}.tmp`;
  try {
    devinFsSync.writeFileSync(tmp, JSON.stringify(capped, null, 2) + "\n", { mode: 0o600 });
    try { devinFsSync.chmodSync(tmp, 0o600); } catch {}
    devinFsSync.renameSync(tmp, filePath);
    cachedWedgedSet = new Set(capped);
    cachedWedgedStateDir = stateDir;
  } catch (err) {
    try { devinFsSync.rmSync(tmp, { force: true }); } catch {}
  }
}

function removeWedgedDevinSession(sessionId) {
  if (!sessionId) return;
  const set = getWedgedSet();
  if (!set.has(sessionId)) return;
  const list = readWedgedDevinSessions();
  const filtered = list.filter((id) => id !== sessionId);
  const filePath = getWedgedSessionsFilePath();
  const rand = Math.random().toString(36).slice(2, 10);
  const tmp = `${filePath}.${process.pid}.${rand}.tmp`;
  try {
    devinFsSync.writeFileSync(tmp, JSON.stringify(filtered, null, 2) + "\n", { mode: 0o600 });
    try { devinFsSync.chmodSync(tmp, 0o600); } catch {}
    devinFsSync.renameSync(tmp, filePath);
    cachedWedgedSet = new Set(filtered);
    cachedWedgedStateDir = getDevinStateDir();
  } catch (err) {
    try { devinFsSync.rmSync(tmp, { force: true }); } catch {}
  }
}

function clearDevinStallStreak(sessionId) {
  if (!sessionId) return;
  stallStreakByProviderSession.delete(sessionId);
  removeWedgedDevinSession(sessionId);
}

// -------------------------------------------------------------
// Phase Watchdog (§7.1, §7.2, §7.2.1, §7.3)
// -------------------------------------------------------------

function getDevinLlmIdleMs() {
  const v = process.env.BB_DEVIN_LLM_IDLE_MS || process.env.BB_DEVIN_TURN_IDLE_MS;
  if (v) {
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return 300000;
}

function getDevinOpenWorkMaxMs() {
  const v = process.env.BB_DEVIN_OPEN_WORK_MAX_MS;
  if (v) {
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return 3600000;
}

function getDevinCancelGraceMs() {
  const v = process.env.BB_DEVIN_CANCEL_GRACE_MS;
  if (v) {
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return 10000;
}

function getDevinCompactionMaxMs() {
  const v = process.env.BB_DEVIN_COMPACTION_MAX_MS;
  if (v) {
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return 600000;
}

var MAX_TURN_RECYCLES = 2;

function getDevinMaxTotalTurnRecycles() {
  const v = process.env.BB_DEVIN_MAX_TOTAL_TURN_RECYCLES;
  if (v) {
    const n = Number(v);
    if (Number.isInteger(n) && n >= MAX_TURN_RECYCLES) return n;
  }
  return 6;
}

var DEVIN_COMPACTION_STATUSES = new Set([
  "started",
  "in_progress",
  "completed",
  "failed",
  "cancelled"
]);

function inspectDevinCompactionSignal(method, params) {
  if (typeof method !== "string" || params === null || typeof params !== "object" || Array.isArray(params)) {
    return null;
  }
  if (/^_[^/]+\/compaction$/u.test(method)) {
    if (typeof params.status !== "string" || !DEVIN_COMPACTION_STATUSES.has(params.status)) {
      return null;
    }
    return {
      sessionId: typeof params.sessionId === "string" ? params.sessionId : null,
      status: params.status
    };
  }
  if (method === "session/update") {
    if (typeof params.sessionId !== "string" || params.sessionId.length === 0) {
      return null;
    }
    const update = params.update;
    if (update === null || typeof update !== "object" || Array.isArray(update)) {
      return null;
    }
    if (
      update.sessionUpdate === "compaction_update" &&
      typeof update.status === "string" &&
      DEVIN_COMPACTION_STATUSES.has(update.status)
    ) {
      return { sessionId: params.sessionId, status: update.status };
    }
    if (update.sessionUpdate === "compaction_summary_chunk") {
      return { sessionId: params.sessionId, status: "in_progress" };
    }
    const meta = update._meta;
    if (meta !== null && typeof meta === "object" && !Array.isArray(meta)) {
      for (const [key, value] of Object.entries(meta)) {
        if (
          /^[^/]+\/compaction$/u.test(key) &&
          value !== null &&
          typeof value === "object" &&
          !Array.isArray(value) &&
          typeof value.status === "string" &&
          DEVIN_COMPACTION_STATUSES.has(value.status)
        ) {
          return { sessionId: params.sessionId, status: value.status };
        }
      }
    }
  }
  return null;
}

function disarmDevinTurnWatchdog(session) {
  if (session.devinIdleTimer !== void 0) {
    clearTimeout(session.devinIdleTimer);
    session.devinIdleTimer = void 0;
  }
  if (session.devinOpenWorkTimer !== void 0) {
    clearTimeout(session.devinOpenWorkTimer);
    session.devinOpenWorkTimer = void 0;
  }
  if (session.devinCompactionTimer !== void 0) {
    clearTimeout(session.devinCompactionTimer);
    session.devinCompactionTimer = void 0;
  }
  if (session.devinGraceTimer !== void 0) {
    clearTimeout(session.devinGraceTimer);
    session.devinGraceTimer = void 0;
  }
  session.devinCompacting = false;
}

function armDevinCancelGraceTimer(session) {
  if (
    session.activePromptKind === "turn" &&
    session.promptRequestPending === true &&
    !session.stopping &&
    !session.connection.exited
  ) {
    if (session.devinGraceTimer !== void 0) {
      clearTimeout(session.devinGraceTimer);
      session.devinGraceTimer = void 0;
    }
    const graceMs = getDevinCancelGraceMs();
    const ceiling = (session.devinCancelSentAtMs ?? Date.now()) + 3 * graceMs;
    const delay = Math.max(0, Math.min(graceMs, ceiling - Date.now()));
    session.devinGraceTimer = setTimeout(() => {
      session.devinGraceTimer = void 0;
      void session.connection.kill();
    }, delay);
  }
}

function onDevinTurnWatchdogTrigger(session, kind) {
  if (
    session.dialect.id !== "devin" ||
    session.activePromptKind !== "turn" ||
    !session.promptRequestPending ||
    session.stopping ||
    session.devinCancelSent ||
    session.connection.exited
  ) {
    return;
  }
  if (kind === "llm_idle" && (session.devinCompacting || agentTurnHasOpenWork(session))) {
    syncDevinTurnWatchdog(session);
    return;
  }
  if (kind === "open_work" && (session.devinCompacting || !session.model.hasUnfinishedToolCalls())) {
    syncDevinTurnWatchdog(session);
    return;
  }
  if (kind === "compaction" && (!session.devinCompacting || session.pendingPermissions.size > 0 || session.pendingElicitations.size > 0)) {
    syncDevinTurnWatchdog(session);
    return;
  }

  session.devinCancelSent = true;
  session.devinCancelSentAtMs = Date.now();
  session.devinCompacting = false;
  if (session.devinIdleTimer !== void 0) {
    clearTimeout(session.devinIdleTimer);
    session.devinIdleTimer = void 0;
  }
  if (session.devinOpenWorkTimer !== void 0) {
    clearTimeout(session.devinOpenWorkTimer);
    session.devinOpenWorkTimer = void 0;
  }
  if (session.devinCompactionTimer !== void 0) {
    clearTimeout(session.devinCompactionTimer);
    session.devinCompactionTimer = void 0;
  }

  session.connection.notify("session/cancel", { sessionId: session.providerThreadId });
  armDevinCancelGraceTimer(session);
}

function syncDevinTurnWatchdog(session) {
  if (
    session.dialect.id !== "devin" ||
    session.activePromptKind !== "turn" ||
    !session.promptRequestPending ||
    session.stopping ||
    session.devinCancelSent ||
    session.connection.exited
  ) {
    return;
  }

  if (session.pendingPermissions.size > 0 || session.pendingElicitations.size > 0) {
    if (session.devinIdleTimer !== void 0) {
      clearTimeout(session.devinIdleTimer);
      session.devinIdleTimer = void 0;
    }
    if (session.devinOpenWorkTimer !== void 0) {
      clearTimeout(session.devinOpenWorkTimer);
      session.devinOpenWorkTimer = void 0;
    }
    if (session.devinCompactionTimer !== void 0) {
      clearTimeout(session.devinCompactionTimer);
      session.devinCompactionTimer = void 0;
    }
  } else if (session.devinCompacting) {
    if (session.devinIdleTimer !== void 0) {
      clearTimeout(session.devinIdleTimer);
      session.devinIdleTimer = void 0;
    }
    if (session.devinOpenWorkTimer !== void 0) {
      clearTimeout(session.devinOpenWorkTimer);
      session.devinOpenWorkTimer = void 0;
    }
    if (session.devinCompactionTimer !== void 0) {
      clearTimeout(session.devinCompactionTimer);
    }
    const compactionMaxMs = getDevinCompactionMaxMs();
    session.devinCompactionTimer = setTimeout(() => {
      onDevinTurnWatchdogTrigger(session, "compaction");
    }, compactionMaxMs);
  } else if (session.model.hasUnfinishedToolCalls()) {
    if (session.devinIdleTimer !== void 0) {
      clearTimeout(session.devinIdleTimer);
      session.devinIdleTimer = void 0;
    }
    if (session.devinCompactionTimer !== void 0) {
      clearTimeout(session.devinCompactionTimer);
      session.devinCompactionTimer = void 0;
    }
    if (session.devinOpenWorkTimer !== void 0) {
      clearTimeout(session.devinOpenWorkTimer);
    }
    const openWorkMs = getDevinOpenWorkMaxMs();
    session.devinOpenWorkTimer = setTimeout(() => {
      onDevinTurnWatchdogTrigger(session, "open_work");
    }, openWorkMs);
  } else {
    if (session.devinOpenWorkTimer !== void 0) {
      clearTimeout(session.devinOpenWorkTimer);
      session.devinOpenWorkTimer = void 0;
    }
    if (session.devinCompactionTimer !== void 0) {
      clearTimeout(session.devinCompactionTimer);
      session.devinCompactionTimer = void 0;
    }
    if (session.devinIdleTimer !== void 0) {
      clearTimeout(session.devinIdleTimer);
    }
    const idleMs = getDevinLlmIdleMs();
    session.devinIdleTimer = setTimeout(() => {
      onDevinTurnWatchdogTrigger(session, "llm_idle");
    }, idleMs);
  }
}

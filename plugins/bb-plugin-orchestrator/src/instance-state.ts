/**
 * §48.1 (r34.72, PLUG-595, ADR-0096): реестр живых экземпляров плагина в
 * процессе BB и состояние одного экземпляра.
 *
 * Реестр — единственный процессный разделяемый объект (`globalThis[Symbol.for(...)]`):
 * уход экземпляра из реестра мгновенно делает протухшими все его замки.
 * Всё остальное (`heldCopyLocks`, `finishingReleases`, `cleaningReleases`,
 * `publishWaits`, ворота самоперезагрузки,
 * `postPublishLocks`, `activeReleaseCopies`, `restoringReleaseCopies`,
 * `activeRemoteCheckAborts`) принадлежит экземпляру и передаётся через `deps` —
 * модульных карт в `src/release.ts` и `src/merge.ts` нет.
 */
import { randomBytes } from "node:crypto";

export const LIVE_INSTANCES_SYMBOL = Symbol.for(
  "bb-plugin-orchestrator.live-instances",
);

export function liveInstancesRegistry(): Set<string> {
  const g = globalThis as Record<symbol, unknown>;
  let set = g[LIVE_INSTANCES_SYMBOL];
  if (!(set instanceof Set)) {
    set = new Set<string>();
    g[LIVE_INSTANCES_SYMBOL] = set;
  }
  return set as Set<string>;
}

export function registerLiveInstance(instanceId: string): void {
  liveInstancesRegistry().add(instanceId);
}

export function unregisterLiveInstance(instanceId: string): void {
  liveInstancesRegistry().delete(instanceId);
}

export function isLiveInstance(instanceId: string): boolean {
  return liveInstancesRegistry().has(instanceId);
}

export interface HeldCopyLockEntry {
  owner: string;
  label: string;
}

export interface FinishingReleaseEntry {
  taskKey: string;
  working: boolean;
}

/** release r11.39 «Уборка копий после итога» п.3 (PLUG-602). */
export interface CleaningReleaseEntry {
  taskKey: string;
  coordinatorThreadId: string;
  /** false — в очереди. */
  running: boolean;
  /** Разобрано копий и сколько их нашёл заход; `null` — ещё не посчитано. */
  done: number | null;
  total: number | null;
}

/** §48.3 п.8: срок ворот самоперезагрузки в памяти экземпляра (3 мин). */
export const SELF_RELOAD_GATE_TTL_MS = 3 * 60 * 1000;

export interface OrchestratorInstanceState {
  readonly instanceId: string;
  readonly bornAt: number;
  /** §48.2 п.6: занятые этим экземпляром замки копий (включая идущее снятие/восстановление). */
  readonly heldCopyLocks: Map<string, HeldCopyLockEntry>;
  /** §48.3 п.1а: опубликованные выкладки, завершение которых ведёт этот экземпляр. */
  readonly finishingReleases: Map<number, FinishingReleaseEntry>;
  /** release r11.39 п.3: уборки копий после итога, идущие и в очереди.
   * Запись держит самоперезагрузку; ждущая повтора метка записи не имеет. */
  readonly cleaningReleases: Map<number, CleaningReleaseEntry>;
  /** release r11.39 п.2: исполнитель уборки один на экземпляр. */
  cleanupPumpRunning: boolean;
  /** release r11.39 п.4: вторые строки, которые отправляются сейчас. */
  readonly cleanupNoticesInFlight: Set<number>;
  /** release r11.40 «Повтор публикации после обрыва» п.1 (PLUG-609): выкладки,
   * о чьём ожидании живого `git` этот экземпляр уже записал в журнал. */
  readonly publishWaits: Set<number>;
  /** §48.3 п.8: ворота самоперезагрузки — unix ms, до которого новая работа получает plugin-reloading. */
  selfReloadGateUntil: number | null;
  /** §48.1 п.5: бывшие модульные карты из src/release.ts. */
  readonly postPublishLocks: Map<number, () => Promise<void>>;
  readonly activeReleaseCopies: Set<string>;
  readonly restoringReleaseCopies: Map<string, Promise<string | null>>;
  readonly activeRemoteCheckAborts: Map<number, AbortController>;
  /** §48.5 п.4: разбор прерванных заявок live-checkout (один на заявку одновременно). */
  readonly reconcilingMigrations: Set<string>;
  /** Проверить, закрыты ли ворота самоперезагрузки в момент `nowMs`. */
  isReloadGateClosed(nowMs?: number): boolean;
  /** Закрыть или продлить ворота на `ttlMs` от `nowMs`. */
  closeReloadGate(nowMs?: number, ttlMs?: number): void;
  /** Открыть ворота досрочно. */
  openReloadGate(): void;
}

export function createInstanceState(
  instanceId = `orch-${process.pid}-${randomBytes(6).toString("hex")}`,
  bornAt = Date.now(),
): OrchestratorInstanceState {
  const state: OrchestratorInstanceState = {
    instanceId,
    bornAt,
    heldCopyLocks: new Map(),
    finishingReleases: new Map(),
    cleaningReleases: new Map(),
    cleanupPumpRunning: false,
    cleanupNoticesInFlight: new Set(),
    publishWaits: new Set(),
    selfReloadGateUntil: null,
    postPublishLocks: new Map(),
    activeReleaseCopies: new Set(),
    restoringReleaseCopies: new Map(),
    activeRemoteCheckAborts: new Map(),
    reconcilingMigrations: new Set(),
    isReloadGateClosed(nowMs = Date.now()): boolean {
      if (state.selfReloadGateUntil === null) return false;
      if (nowMs >= state.selfReloadGateUntil) {
        state.selfReloadGateUntil = null;
        return false;
      }
      return true;
    },
    closeReloadGate(nowMs = Date.now(), ttlMs = SELF_RELOAD_GATE_TTL_MS): void {
      state.selfReloadGateUntil = nowMs + ttlMs;
    },
    openReloadGate(): void {
      state.selfReloadGateUntil = null;
    },
  };
  return state;
}

/**
 * Запасное состояние для прямых модульных тестов, которые вызывают
 * `runRelease`/`pumpReleases`/`runMerge` без `createPlugin` и не передают
 * `instanceState` явно. Привязано к `store` через `WeakMap` — между тестами
 * состояния не протекают. `server.ts` всегда передаёт явный `instanceState`.
 */
const fallbackStateByStore = new WeakMap<object, OrchestratorInstanceState>();

export function resolveInstanceState(
  explicit: OrchestratorInstanceState | undefined,
  store?: object | null,
  instanceId?: string,
  bornAt?: number,
): OrchestratorInstanceState {
  if (explicit) return explicit;
  if (store) {
    let existing = fallbackStateByStore.get(store);
    if (!existing) {
      existing = createInstanceState(instanceId, bornAt);
      fallbackStateByStore.set(store, existing);
    }
    return existing;
  }
  return createInstanceState(instanceId, bornAt);
}

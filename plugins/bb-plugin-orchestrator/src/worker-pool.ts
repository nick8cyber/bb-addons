/**
 * External worker pool health service (`WorkerPoolHealth`) and config helpers
 * (PLUG-485, §1.1–§1.2, §2.1–§2.4, §4.3, ADR-0062).
 *
 * Strictly uses the typed `bb.host` transport (`bb.hosts.experimental_client`)
 * with explicit `callOptions.timeoutMs` and monotonic clocks (`process.hrtime.bigint()`).
 * No separate `ssh` driver is permitted.
 */
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import {
  BUNDLE_CHUNK_BYTES,
  COOLDOWN_RECOVERY_PINGS,
  COOLDOWN_STEPS_MS,
  FINAL_BUNDLE_CHUNK_TIMEOUT_MS,
  MAX_HOST_RPC_TIMEOUT_MS,
  REMOTE_SANDBOX_PROBE_CACHE_TTL_MS,
  SHA40_RE,
  WORKER_POOL_PROTOCOL_VERSION,
  isProjectAllowedRemoteWorkers,
  isWorkerPoolSettingPendingApproval,
  parseAllowRemoteWorkers,
  parseWorkerPoolConfig,
  type WorkerHeartbeatResponse,
  type WorkerNodeState,
  type WorkerPoolConfig,
  type WorkerPoolHostContract,
  type WorkerPoolNodeConfig,
} from "./worker-pool-contract.js";
import type {
  ExperimentalHostCallOptions,
  ExperimentalHostClient,
} from "@get-bb/plugin-sdk";

export {
  isProjectAllowedRemoteWorkers,
  isWorkerPoolSettingPendingApproval,
  parseAllowRemoteWorkers,
  parseWorkerPoolConfig,
};

export type WorkerPoolHostClient = Pick<
  ExperimentalHostClient<WorkerPoolHostContract>,
  "call"
>;

export interface WorkerNodeSnapshot {
  id: string;
  hostId: string;
  state: WorkerNodeState;
  rttMs: number | null;
  heartbeatAgeMs: number | null;
  freeRamMb: number | null;
  guestFreeDiskMb: number | null;
  hostBackingFreeDiskMb: number | null;
  effectiveFreeDiskMb: number | null;
  sandboxBootId: string | null;
  runtimeAlive: boolean | null;
  bwrapAvailable: boolean | null;
  nodeVersion: string | null;
  arch: string | null;
  checkSlots: { active: number; max: number };
  delegateSlots: { active: number; max: number };
  cooldownStep: number;
  cooldownRemainingMs: number;
  consecutiveHealthyPings: number;
  lastError: string | null;
}

export interface WorkerPoolStatusSnapshot {
  enabled: boolean;
  sdkTransportAvailable: boolean;
  protocolVersion: number;
  pendingSettingsApproval: Array<"workerPool" | "allowRemoteWorkers">;
  allowedProjects: string[];
  queueDepth: number;
  errors: string[];
  nodes: WorkerNodeSnapshot[];
}

export interface WorkerPingOutcome {
  id: string;
  hostId: string;
  ok: boolean;
  state: WorkerNodeState;
  rttMs: number | null;
  error: string | null;
  sandboxBootId: string | null;
  freeRamMb: number | null;
  effectiveFreeDiskMb: number | null;
}

export interface AcquiredCheckSlot {
  node: WorkerPoolNodeConfig;
  bootId: string;
  release: () => void;
}

export interface AcquiredDelegateNode {
  node: WorkerPoolNodeConfig;
  bootId: string;
}

export interface WorkerPoolNodeLookup {
  node: WorkerPoolNodeConfig;
  state: WorkerNodeState;
  sandboxBootId: string | null;
}

export type CachedSandboxProbeResult =
  | { available: true }
  | {
      available: false;
      code: "sandbox-unavailable";
      reason: string;
      stderr: string;
    };

export interface ActiveRemoteDelegationRef {
  id: number;
  remote_node_id: string | null;
}

export interface WorkerPoolHealthDeps {
  /** Typed `bb.host` client from `bb.hosts.experimental_client({ contract })`, or null when SDK/runtime lacks it. */
  hostClient: WorkerPoolHostClient | null;
  /** Read accepted `workerPool` JSON from `plugin_meta`. */
  readAcceptedPoolRaw: () => string | undefined;
  /** Read accepted `allowRemoteWorkers` JSON from `plugin_meta`. */
  readAcceptedAllowRaw: () => string | undefined;
  /** Read current live setting values for `pendingSettingsApproval` reporting. */
  readCurrentSettingsRaw?: () => {
    workerPool?: string;
    allowRemoteWorkers?: string;
  };
  /** Optional SQLite source of active remote delegations (`dispatching|running`) for startup & `reloadConfig()` recovery (§6.1 п.1). */
  listActiveRemoteDelegations?: () => ReadonlyArray<ActiveRemoteDelegationRef>;
  /** Optional event sink (e.g. `store.recordTaskEvent`). */
  recordEvent?: (kind: string, payload: Record<string, unknown>) => void;
  /** Monotonic clock in milliseconds (default: `process.hrtime.bigint() / 1_000_000n`). */
  monotonicNowMs?: () => number;
  /** Optional timer scheduler override for tests. */
  setTimeoutFn?: typeof setTimeout;
  clearTimeoutFn?: typeof clearTimeout;
  /** Optional poll interval override for tests (never used in production). */
  pollIntervalOverrideMs?: number;
  /** Optional lifecycle hooks for deterministic test synchronization (unused in production). */
  onPollTick?: () => void;
  onQueueWaiterAdded?: (depth: number) => void;
  log?: {
    info?(msg: string): void;
    warn?(msg: string): void;
  };
}

interface InternalNodeRuntime {
  config: WorkerPoolNodeConfig;
  activeCheckSlots: number;
  activeDelegationIds: Set<number>;
  manualDelegateReservations: number;
  lastRttMs: number | null;
  lastHealthyPingMonoMs: number | null;
  freeRamMb: number | null;
  guestFreeDiskMb: number | null;
  hostBackingFreeDiskMb: number | null;
  effectiveFreeDiskMb: number | null;
  activeBootId: string | null;
  recoveryBootId: string | null;
  runtimeAlive: boolean | null;
  bwrapAvailable: boolean | null;
  nodeVersion: string | null;
  arch: string | null;
  inCooldown: boolean;
  stabilizedAfterRecovery: boolean;
  cooldownStep: number;
  cooldownUntilMonoMs: number;
  consecutiveHealthyPings: number;
  lastError: string | null;
}

interface SandboxProbeCacheEntry {
  result: CachedSandboxProbeResult;
  bootId: string;
  cachedAtMonoMs: number;
}

interface QueueWaiter {
  excludeNodeIds: ReadonlySet<string>;
  resolve: (slot: AcquiredCheckSlot | null) => void;
  timer: ReturnType<typeof setTimeout> | null;
  cleanupAbort?: () => void;
}

function defaultMonotonicNowMs(): number {
  return Number(process.hrtime.bigint() / 1_000_000n);
}

/**
 * Helper for explicit `callOptions.timeoutMs` calculation (§1.1 п.4).
 */
export function computeRunCheckRpcTimeoutMs(checksTimeoutMs: number): number {
  return Math.min(Math.max(1_000, checksTimeoutMs) + 30_000, MAX_HOST_RPC_TIMEOUT_MS);
}

export class WorkerPoolHealth {
  private readonly hostClient: WorkerPoolHostClient | null;
  private readonly readAcceptedPoolRaw: () => string | undefined;
  private readonly readAcceptedAllowRaw: () => string | undefined;
  private readonly readCurrentSettingsRaw?: () => {
    workerPool?: string;
    allowRemoteWorkers?: string;
  };
  private readonly listActiveRemoteDelegations?: () => ReadonlyArray<ActiveRemoteDelegationRef>;
  private readonly recordEvent?: (kind: string, payload: Record<string, unknown>) => void;
  private readonly monotonicNowMs: () => number;
  private readonly setTimeoutFn: typeof setTimeout;
  private readonly clearTimeoutFn: typeof clearTimeout;
  private readonly pollIntervalOverrideMs?: number;
  private readonly onPollTick?: () => void;
  private readonly onQueueWaiterAdded?: (depth: number) => void;
  private readonly log?: { info?(msg: string): void; warn?(msg: string): void };

  private config: WorkerPoolConfig;
  private configErrors: string[] = [];
  private readonly nodes = new Map<string, InternalNodeRuntime>();
  private readonly delegationNodeMap = new Map<number, string>();
  private readonly sandboxProbeCache = new Map<string, SandboxProbeCacheEntry>();
  private readonly queue: QueueWaiter[] = [];
  private readonly bootChangeListeners = new Map<string, Set<(newBootId: string | null) => void>>();
  private readonly nodeHealthyListeners = new Set<(info: { nodeId: string; hostId: string }) => void>();
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private pollInFlight = false;

  constructor(deps: WorkerPoolHealthDeps) {
    this.hostClient = deps.hostClient;
    this.readAcceptedPoolRaw = deps.readAcceptedPoolRaw;
    this.readAcceptedAllowRaw = deps.readAcceptedAllowRaw;
    this.readCurrentSettingsRaw = deps.readCurrentSettingsRaw;
    this.listActiveRemoteDelegations = deps.listActiveRemoteDelegations;
    this.recordEvent = deps.recordEvent;
    this.monotonicNowMs = deps.monotonicNowMs ?? defaultMonotonicNowMs;
    this.setTimeoutFn = deps.setTimeoutFn ?? setTimeout;
    this.clearTimeoutFn = deps.clearTimeoutFn ?? clearTimeout;
    this.pollIntervalOverrideMs = deps.pollIntervalOverrideMs;
    this.onPollTick = deps.onPollTick;
    this.onQueueWaiterAdded = deps.onQueueWaiterAdded;
    this.log = deps.log;

    const parsed = parseWorkerPoolConfig(this.readAcceptedPoolRaw());
    this.config = parsed.config;
    this.configErrors = parsed.errors;
    this.syncNodesFromConfig();
    if (this.listActiveRemoteDelegations) {
      this.syncActiveDelegations(this.listActiveRemoteDelegations());
    }
  }

  get sdkTransportAvailable(): boolean {
    return this.hostClient !== null;
  }

  getConfig(): WorkerPoolConfig {
    return this.config;
  }

  getHostClient(): WorkerPoolHostClient | null {
    return this.hostClient;
  }

  getMonotonicNowMs(): number {
    return this.monotonicNowMs();
  }

  isProjectAllowed(projectId: string | null | undefined): boolean {
    return isProjectAllowedRemoteWorkers(this.readAcceptedAllowRaw(), projectId);
  }

  /** Reload pool configuration strictly from the accepted `plugin_meta` copy. */
  reloadConfig(): void {
    const parsed = parseWorkerPoolConfig(this.readAcceptedPoolRaw());
    this.config = parsed.config;
    this.configErrors = parsed.errors;
    this.syncNodesFromConfig();
    if (this.listActiveRemoteDelegations) {
      this.syncActiveDelegations(this.listActiveRemoteDelegations());
    }
    this.drainQueue();
    if (this.pollTimer) {
      this.stopPolling();
      this.startPolling();
    }
  }

  private activeDelegateCount(node: InternalNodeRuntime): number {
    return node.activeDelegationIds.size + node.manualDelegateReservations;
  }

  private syncNodesFromConfig(): void {
    const nextIds = new Set(this.config.nodes.map((n) => n.id));
    for (const [id, removed] of [...this.nodes.entries()]) {
      if (!nextIds.has(id)) {
        this.invalidateSandboxProbeCache(removed.config.hostId);
        for (const delId of removed.activeDelegationIds) {
          this.delegationNodeMap.delete(delId);
        }
        this.notifyBootChanged(id, null);
        this.nodes.delete(id);
      }
    }
    for (const nodeCfg of this.config.nodes) {
      const existing = this.nodes.get(nodeCfg.id);
      if (existing) {
        const prevHostId = existing.config.hostId;
        const hostChanged = prevHostId !== nodeCfg.hostId;
        const disabledNow = !this.config.enabled || !nodeCfg.enabled;
        existing.config = nodeCfg;
        if (hostChanged || disabledNow) {
          this.invalidateSandboxProbeCache(prevHostId);
          this.invalidateSandboxProbeCache(nodeCfg.hostId);
          if (disabledNow) {
            this.notifyBootChanged(nodeCfg.id, null);
          }
          if (hostChanged) {
            existing.activeBootId = null;
            existing.recoveryBootId = null;
            existing.lastHealthyPingMonoMs = null;
            existing.inCooldown = false;
            existing.cooldownStep = 0;
            existing.cooldownUntilMonoMs = 0;
            existing.consecutiveHealthyPings = 0;
            existing.stabilizedAfterRecovery = true;
            existing.lastError = null;
          }
        }
      } else {
        this.nodes.set(nodeCfg.id, {
          config: nodeCfg,
          activeCheckSlots: 0,
          activeDelegationIds: new Set<number>(),
          manualDelegateReservations: 0,
          lastRttMs: null,
          lastHealthyPingMonoMs: null,
          freeRamMb: null,
          guestFreeDiskMb: null,
          hostBackingFreeDiskMb: null,
          effectiveFreeDiskMb: null,
          activeBootId: null,
          recoveryBootId: null,
          runtimeAlive: null,
          bwrapAvailable: null,
          nodeVersion: null,
          arch: null,
          inCooldown: false,
          stabilizedAfterRecovery: true,
          cooldownStep: 0,
          cooldownUntilMonoMs: 0,
          consecutiveHealthyPings: 0,
          lastError: null,
        });
      }
    }
  }

  startPolling(): void {
    if (this.pollTimer) return;
    if (!this.config.enabled || !this.hostClient || this.config.nodes.length === 0) {
      return;
    }
    const interval =
      this.pollIntervalOverrideMs && this.pollIntervalOverrideMs > 0
        ? this.pollIntervalOverrideMs
        : this.config.thresholds.pollIntervalMs;
    const triggerPoll = () => {
      if (this.pollInFlight) return;
      this.pollInFlight = true;
      void this.pingAll(undefined, { skipActiveCooldown: true })
        .catch((e) => {
          this.log?.warn?.(`orchestrator: worker-pool poll error: ${(e as Error).message}`);
        })
        .finally(() => {
          this.pollInFlight = false;
          this.onPollTick?.();
        });
    };
    this.pollTimer = setInterval(triggerPoll, interval);
    this.pollTimer.unref?.();
    // Run an immediate initial poll cycle on start (§2.3 / architect review)
    triggerPoll();
  }

  stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    while (this.queue.length > 0) {
      const w = this.queue.shift()!;
      if (w.timer) this.clearTimeoutFn(w.timer);
      w.cleanupAbort?.();
      w.resolve(null);
    }
  }

  /** Subscribe to unexpected `sandbox_boot_id` changes / disable events for an active lease. */
  onNodeBootChanged(
    nodeId: string,
    listener: (newBootId: string | null) => void,
  ): () => void {
    let set = this.bootChangeListeners.get(nodeId);
    if (!set) {
      set = new Set();
      this.bootChangeListeners.set(nodeId, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) {
        this.bootChangeListeners.delete(nodeId);
      }
    };
  }

  private notifyBootChanged(nodeId: string, newBootId: string | null): void {
    const set = this.bootChangeListeners.get(nodeId);
    if (!set) return;
    for (const fn of [...set]) {
      try {
        fn(newBootId);
      } catch {}
    }
  }

  /**
   * Subscribe to node transitions from `cooldown` or initial state into
   * available state (`healthy` or `busy`) for immediate `remote_cleanup_queue`
   * drainage (§8.2 п.3, PLUG-487).
   */
  onNodeHealthy(
    listener: (info: { nodeId: string; hostId: string }) => void,
  ): () => void {
    this.nodeHealthyListeners.add(listener);
    return () => {
      this.nodeHealthyListeners.delete(listener);
    };
  }

  private notifyNodeHealthy(nodeId: string, hostId: string): void {
    for (const fn of [...this.nodeHealthyListeners]) {
      try {
        fn({ nodeId, hostId });
      } catch {}
    }
  }

  private checkHeartbeatFreshness(node: InternalNodeRuntime, nowMono: number): void {
    if (!this.config.enabled || !node.config.enabled || node.config.draining) return;
    if (node.inCooldown) return;
    if (node.lastHealthyPingMonoMs === null) return;
    const age = nowMono - node.lastHealthyPingMonoMs;
    if (age >= this.config.thresholds.heartbeatFreshMs) {
      this.enterCooldown(node, "heartbeat-stale", nowMono);
    }
  }

  private computeState(node: InternalNodeRuntime, nowMono: number): WorkerNodeState {
    if (!this.config.enabled || !node.config.enabled) return "disabled";
    if (node.config.draining) return "draining";
    this.checkHeartbeatFreshness(node, nowMono);
    if (!this.hostClient) return "cooldown";
    if (node.inCooldown) return "cooldown";
    if (node.lastHealthyPingMonoMs === null) return "cooldown";
    const age = nowMono - node.lastHealthyPingMonoMs;
    if (age >= this.config.thresholds.heartbeatFreshMs) return "cooldown";
    if (
      (node.config.maxCheckSlots > 0 &&
        node.activeCheckSlots >= node.config.maxCheckSlots) ||
      (node.config.maxCheckSlots === 0 &&
        node.config.maxDelegateSlots > 0 &&
        this.activeDelegateCount(node) >= node.config.maxDelegateSlots)
    ) {
      return "busy";
    }
    return "healthy";
  }

  private enterCooldown(
    node: InternalNodeRuntime,
    reason: string,
    nowMono: number,
  ): void {
    this.invalidateSandboxProbeCache(node.config.hostId);
    // §2.3 п.3–4: While inside an unexpired cooldown window, do NOT escalate
    // cooldownStep or push out cooldownUntilMonoMs — only refresh lastError.
    if (node.inCooldown && nowMono < node.cooldownUntilMonoMs) {
      node.consecutiveHealthyPings = 0;
      node.recoveryBootId = null;
      node.lastError = reason;
      return;
    }
    if (node.inCooldown || !node.stabilizedAfterRecovery) {
      node.cooldownStep = Math.min(
        node.cooldownStep + 1,
        COOLDOWN_STEPS_MS.length - 1,
      );
    } else {
      node.cooldownStep = 0;
    }
    node.inCooldown = true;
    node.stabilizedAfterRecovery = false;
    node.consecutiveHealthyPings = 0;
    node.recoveryBootId = null;
    const duration = COOLDOWN_STEPS_MS[node.cooldownStep]!;
    node.cooldownUntilMonoMs = nowMono + duration;
    node.lastError = reason;
  }

  /**
   * Mark a node as failed due to transport error, lease expiry, verdict
   * tampering, or bwrap failure (§4.2 п.2).
   */
  reportNodeFailure(nodeId: string, reason: string): void {
    const node = this.nodes.get(nodeId);
    if (!node) return;
    const nowMono = this.monotonicNowMs();
    this.enterCooldown(node, reason, nowMono);
  }

  /**
   * Independent delegate slot accounting (§2.1, used by tests in Ф1).
   */
  tryAcquireDelegateSlot(nodeId: string): (() => void) | null {
    const node = this.nodes.get(nodeId);
    if (!node) return null;
    const nowMono = this.monotonicNowMs();
    const state = this.computeState(node, nowMono);
    if (state !== "healthy" && state !== "busy") return null;
    if (this.activeDelegateCount(node) >= node.config.maxDelegateSlots) return null;
    node.manualDelegateReservations += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      node.manualDelegateReservations = Math.max(0, node.manualDelegateReservations - 1);
    };
  }

  /**
   * Synchronously select and reserve a delegate slot by `delegationId` (§6.1 п.1).
   * Idempotent for the same `delegationId` on an eligible node; releases any
   * prior reservation when cascading to another node. Permits both `"healthy"`
   * and `"busy"` (full `checkSlots` never blocks free `delegateSlots`, §2.1).
   */
  acquireDelegateNode(
    delegationId: number,
    excludeNodeIds?: ReadonlySet<string>,
  ): AcquiredDelegateNode | null {
    if (!this.config.enabled || !this.hostClient) return null;
    const nowMono = this.monotonicNowMs();

    const prevNodeId = this.delegationNodeMap.get(delegationId);
    if (prevNodeId !== undefined) {
      const prevNode = this.nodes.get(prevNodeId);
      if (prevNode && !excludeNodeIds?.has(prevNodeId)) {
        const prevState = this.computeState(prevNode, nowMono);
        if (
          prevNode.config.enabled &&
          !prevNode.config.draining &&
          prevNode.config.maxDelegateSlots > 0 &&
          (prevState === "healthy" || prevState === "busy")
        ) {
          return {
            node: prevNode.config,
            bootId: prevNode.activeBootId ?? "",
          };
        }
      }
      this.releaseDelegateSlot(delegationId);
    }

    const candidates: InternalNodeRuntime[] = [];
    for (const node of this.nodes.values()) {
      if (excludeNodeIds?.has(node.config.id)) continue;
      if (!node.config.enabled || node.config.draining) continue;
      if (node.config.maxDelegateSlots <= 0) continue;
      const state = this.computeState(node, nowMono);
      if (
        (state === "healthy" || state === "busy") &&
        this.activeDelegateCount(node) < node.config.maxDelegateSlots
      ) {
        candidates.push(node);
      }
    }
    if (candidates.length === 0) return null;

    candidates.sort((a, b) => {
      const loadA = this.activeDelegateCount(a) / a.config.maxDelegateSlots;
      const loadB = this.activeDelegateCount(b) / b.config.maxDelegateSlots;
      if (loadA !== loadB) return loadA - loadB;
      const rttA = a.lastRttMs ?? Number.MAX_SAFE_INTEGER;
      const rttB = b.lastRttMs ?? Number.MAX_SAFE_INTEGER;
      if (rttA !== rttB) return rttA - rttB;
      return a.config.id < b.config.id ? -1 : a.config.id > b.config.id ? 1 : 0;
    });

    const chosen = candidates[0]!;
    chosen.activeDelegationIds.add(delegationId);
    this.delegationNodeMap.set(delegationId, chosen.config.id);
    return {
      node: chosen.config,
      bootId: chosen.activeBootId ?? "",
    };
  }

  /**
   * Idempotently release any delegate slot reserved for `delegationId` (§6.1 п.1).
   */
  releaseDelegateSlot(delegationId: number): boolean {
    const nodeId = this.delegationNodeMap.get(delegationId);
    if (nodeId === undefined) return false;
    this.delegationNodeMap.delete(delegationId);
    const node = this.nodes.get(nodeId);
    if (node) {
      node.activeDelegationIds.delete(delegationId);
    }
    return true;
  }

  /**
   * Reconcile per-node `activeDelegateSlots` strictly from active SQLite rows
   * (`status IN ('dispatching','running') AND remote_node_id IS NOT NULL`, §6.1 п.1).
   */
  syncActiveDelegations(
    activeRows: ReadonlyArray<ActiveRemoteDelegationRef>,
  ): void {
    for (const node of this.nodes.values()) {
      node.activeDelegationIds.clear();
    }
    this.delegationNodeMap.clear();
    for (const row of activeRows) {
      const nodeId = row.remote_node_id?.trim();
      if (!nodeId) continue;
      const node = this.nodes.get(nodeId);
      if (!node) continue;
      node.activeDelegationIds.add(row.id);
      this.delegationNodeMap.set(row.id, nodeId);
    }
  }

  /** Lookup an accepted pool node by its BB `hostId` (§5.2 п.2). */
  getNodeByHostId(hostId: string): WorkerPoolNodeLookup | null {
    const target = hostId.trim();
    if (!target) return null;
    const nowMono = this.monotonicNowMs();
    for (const node of this.nodes.values()) {
      if (node.config.hostId === target) {
        return {
          node: node.config,
          state: this.computeState(node, nowMono),
          sandboxBootId: node.activeBootId,
        };
      }
    }
    return null;
  }

  /** Read monotonic selection cache for `probeSandbox` bound to `(hostId, sandboxBootId)` (§5.3 п.1). */
  getCachedSandboxProbe(
    hostId: string,
    ttlMs: number = REMOTE_SANDBOX_PROBE_CACHE_TTL_MS,
  ): CachedSandboxProbeResult | null {
    const key = hostId.trim();
    if (!key) return null;
    const lookup = this.getNodeByHostId(key);
    if (!lookup || !lookup.node.enabled || lookup.state === "disabled" || lookup.state === "cooldown") {
      this.sandboxProbeCache.delete(key);
      return null;
    }
    const entry = this.sandboxProbeCache.get(key);
    if (!entry) return null;
    if (lookup.sandboxBootId && entry.bootId !== lookup.sandboxBootId) {
      this.sandboxProbeCache.delete(key);
      return null;
    }
    const nowMono = this.monotonicNowMs();
    if (nowMono - entry.cachedAtMonoMs >= ttlMs) {
      this.sandboxProbeCache.delete(key);
      return null;
    }
    return entry.result;
  }

  /** Store selection cache entry for `probeSandbox` bound to `(hostId, sandboxBootId)` (§5.3 п.1). */
  setCachedSandboxProbe(
    hostId: string,
    bootId: string,
    result: CachedSandboxProbeResult,
  ): void {
    const key = hostId.trim();
    const cleanBoot = bootId.trim();
    if (!key || !cleanBoot) return;
    this.sandboxProbeCache.set(key, {
      result,
      bootId: cleanBoot,
      cachedAtMonoMs: this.monotonicNowMs(),
    });
  }

  /** Invalidate cached `probeSandbox` entry for one `hostId` or the whole pool (§5.3 п.1). */
  invalidateSandboxProbeCache(hostId?: string): void {
    if (hostId === undefined) {
      this.sandboxProbeCache.clear();
      return;
    }
    this.sandboxProbeCache.delete(hostId.trim());
  }

  /**
   * Execute an active `worker-pool.ping` against one node and update health state.
   */
  async pingNode(nodeId: string): Promise<WorkerPingOutcome> {
    const node = this.nodes.get(nodeId);
    if (!node) {
      throw Object.assign(new Error(`worker node not found: ${nodeId}`), {
        code: "worker-node-not-found",
      });
    }
    const nowStart = this.monotonicNowMs();
    if (!this.config.enabled || !node.config.enabled) {
      return {
        id: node.config.id,
        hostId: node.config.hostId,
        ok: false,
        state: "disabled",
        rttMs: null,
        error: "node-disabled",
        sandboxBootId: node.activeBootId,
        freeRamMb: node.freeRamMb,
        effectiveFreeDiskMb: node.effectiveFreeDiskMb,
      };
    }
    if (!this.hostClient) {
      this.enterCooldown(node, "bb-host-transport-unavailable", nowStart);
      return {
        id: node.config.id,
        hostId: node.config.hostId,
        ok: false,
        state: "cooldown",
        rttMs: null,
        error: "bb-host-transport-unavailable",
        sandboxBootId: null,
        freeRamMb: null,
        effectiveFreeDiskMb: null,
      };
    }

    const pingTimeoutMs = this.config.thresholds.pingTimeoutMs;
    const callOptions: ExperimentalHostCallOptions = {
      hostId: node.config.hostId,
      timeoutMs: pingTimeoutMs,
      signal: AbortSignal.timeout(pingTimeoutMs),
    };

    let res: WorkerHeartbeatResponse;
    let rttMs: number;
    try {
      res = await this.hostClient.call(
        "worker-pool.ping",
        {
          ...(node.config.cacheRoot ? { cacheRoot: node.config.cacheRoot } : {}),
          ...(node.config.hostBackingDiskStatusPath
            ? { hostBackingDiskStatusPath: node.config.hostBackingDiskStatusPath }
            : {}),
        },
        callOptions,
      );
      rttMs = Math.max(0, this.monotonicNowMs() - nowStart);
    } catch (e) {
      const nowEnd = this.monotonicNowMs();
      rttMs = Math.max(0, nowEnd - nowStart);
      const reason = `ping-error: ${(e as Error).message || "failed"}`;
      node.lastRttMs = rttMs;
      if (!node.config.draining) {
        this.enterCooldown(node, reason, nowEnd);
      } else {
        node.lastError = reason;
      }
      return {
        id: node.config.id,
        hostId: node.config.hostId,
        ok: false,
        state: this.computeState(node, nowEnd),
        rttMs,
        error: reason,
        sandboxBootId: node.activeBootId,
        freeRamMb: node.freeRamMb,
        effectiveFreeDiskMb: node.effectiveFreeDiskMb,
      };
    }

    const nowEnd = this.monotonicNowMs();
    return this.applyPingResponse(node, res, rttMs, nowEnd);
  }

  private applyPingResponse(
    node: InternalNodeRuntime,
    res: WorkerHeartbeatResponse,
    rttMs: number,
    nowMono: number,
  ): WorkerPingOutcome {
    const thresholds = this.config.thresholds;
    const effectiveFreeDiskMb =
      res.hostBackingFreeDiskMb === null
        ? res.guestFreeDiskMb
        : Math.min(res.guestFreeDiskMb, res.hostBackingFreeDiskMb);

    node.lastRttMs = rttMs;
    node.freeRamMb = res.freeRamMb;
    node.guestFreeDiskMb = res.guestFreeDiskMb;
    node.hostBackingFreeDiskMb = res.hostBackingFreeDiskMb;
    node.effectiveFreeDiskMb = effectiveFreeDiskMb;
    node.runtimeAlive = res.runtimeAlive;
    node.bwrapAvailable = res.bwrapAvailable;
    node.nodeVersion = res.nodeVersion;
    node.arch = res.arch;

    const bootId = typeof res.sandbox_boot_id === "string" ? res.sandbox_boot_id.trim() : "";

    // Validate protocol version and canonical thresholds (§1.1, §2.2, §2.3)
    let failReason: string | null = null;
    if (res.protocolVersion !== WORKER_POOL_PROTOCOL_VERSION) {
      failReason = `protocol-version-mismatch: got ${res.protocolVersion}, expected ${WORKER_POOL_PROTOCOL_VERSION}`;
    } else if (!bootId) {
      failReason = "invalid-sandbox-boot-id";
    } else if (rttMs >= thresholds.pingTimeoutMs) {
      failReason = `ping-rtt-exceeded: ${rttMs}ms >= ${thresholds.pingTimeoutMs}ms`;
    } else if (res.runtimeAlive !== true) {
      failReason = "runtime-not-alive";
    } else if (res.bwrapAvailable !== true) {
      failReason = "bwrap-unavailable";
    } else if (res.hostBackingDiskError) {
      failReason = res.hostBackingDiskError;
    } else if (res.freeRamMb < thresholds.minFreeRamMb) {
      failReason = `low-ram: ${res.freeRamMb}MiB < ${thresholds.minFreeRamMb}MiB`;
    } else if (effectiveFreeDiskMb < thresholds.minFreeDiskMb) {
      failReason = `low-disk: ${effectiveFreeDiskMb}MiB < ${thresholds.minFreeDiskMb}MiB`;
    }

    // Detect unexpected sandbox_boot_id change on active healthy/busy node (§2.3 п.2)
    const wasActiveHealthy =
      !node.inCooldown &&
      node.lastHealthyPingMonoMs !== null &&
      nowMono - node.lastHealthyPingMonoMs < thresholds.heartbeatFreshMs;
    if (!failReason && wasActiveHealthy && node.activeBootId && bootId !== node.activeBootId) {
      const prevBootId = node.activeBootId;
      node.activeBootId = null;
      this.invalidateSandboxProbeCache(node.config.hostId);
      this.notifyBootChanged(node.config.id, bootId);
      this.recordEvent?.("worker-pool.boot-changed", {
        nodeId: node.config.id,
        hostId: node.config.hostId,
        previousBootId: prevBootId,
        newBootId: bootId,
      });
      if (!node.config.draining) {
        this.enterCooldown(node, "sandbox-boot-id-changed", nowMono);
      } else {
        node.lastError = "sandbox-boot-id-changed";
      }
      return {
        id: node.config.id,
        hostId: node.config.hostId,
        ok: false,
        state: this.computeState(node, nowMono),
        rttMs,
        error: "sandbox-boot-id-changed",
        sandboxBootId: bootId,
        freeRamMb: res.freeRamMb,
        effectiveFreeDiskMb,
      };
    }

    if (failReason) {
      if (!node.config.draining) {
        this.enterCooldown(node, failReason, nowMono);
      } else {
        node.lastError = failReason;
      }
      return {
        id: node.config.id,
        hostId: node.config.hostId,
        ok: false,
        state: this.computeState(node, nowMono),
        rttMs,
        error: failReason,
        sandboxBootId: bootId || node.activeBootId,
        freeRamMb: res.freeRamMb,
        effectiveFreeDiskMb,
      };
    }

    // Ping succeeded and passed all thresholds.
    if (node.config.draining) {
      node.lastHealthyPingMonoMs = nowMono;
      node.activeBootId = bootId;
      node.lastError = null;
      return {
        id: node.config.id,
        hostId: node.config.hostId,
        ok: true,
        state: "draining",
        rttMs,
        error: null,
        sandboxBootId: bootId,
        freeRamMb: res.freeRamMb,
        effectiveFreeDiskMb,
      };
    }

    if (node.inCooldown) {
      if (nowMono < node.cooldownUntilMonoMs) {
        // Cooldown window has not elapsed yet — cannot advance recovery.
        return {
          id: node.config.id,
          hostId: node.config.hostId,
          ok: true,
          state: "cooldown",
          rttMs,
          error: node.lastError,
          sandboxBootId: bootId,
          freeRamMb: res.freeRamMb,
          effectiveFreeDiskMb,
        };
      }
      // Cooldown window expired — require COOLDOWN_RECOVERY_PINGS (3) consecutive
      // healthy pings with the SAME valid sandbox_boot_id (§2.3 п.4).
      if (node.consecutiveHealthyPings === 0) {
        node.recoveryBootId = bootId;
        node.consecutiveHealthyPings = 1;
      } else if (node.recoveryBootId === bootId) {
        node.consecutiveHealthyPings += 1;
      } else {
        // Boot ID changed during recovery probe 2 or 3 -> escalate cooldown
        this.enterCooldown(node, "recovery-boot-id-changed", nowMono);
        return {
          id: node.config.id,
          hostId: node.config.hostId,
          ok: false,
          state: "cooldown",
          rttMs,
          error: "recovery-boot-id-changed",
          sandboxBootId: bootId,
          freeRamMb: res.freeRamMb,
          effectiveFreeDiskMb,
        };
      }

      if (node.consecutiveHealthyPings >= COOLDOWN_RECOVERY_PINGS) {
        node.inCooldown = false;
        node.cooldownUntilMonoMs = 0;
        node.activeBootId = bootId;
        node.recoveryBootId = null;
        node.consecutiveHealthyPings = 0;
        node.lastHealthyPingMonoMs = nowMono;
        node.lastError = null;
        // stabilizedAfterRecovery stays false until one more clean cycle passes
        this.drainQueue();
        const recoveredState = this.computeState(node, nowMono);
        if (recoveredState === "healthy" || recoveredState === "busy") {
          this.notifyNodeHealthy(node.config.id, node.config.hostId);
        }
      }
      return {
        id: node.config.id,
        hostId: node.config.hostId,
        ok: true,
        state: this.computeState(node, nowMono),
        rttMs,
        error: node.lastError,
        sandboxBootId: bootId,
        freeRamMb: res.freeRamMb,
        effectiveFreeDiskMb,
      };
    }

    // Normal healthy cycle (or initial healthy ping)
    const wasUnavailable =
      node.lastHealthyPingMonoMs === null ||
      nowMono - node.lastHealthyPingMonoMs >= thresholds.heartbeatFreshMs;
    if (node.lastHealthyPingMonoMs !== null && !node.stabilizedAfterRecovery) {
      node.stabilizedAfterRecovery = true;
      node.cooldownStep = 0;
    }
    node.lastHealthyPingMonoMs = nowMono;
    node.activeBootId = bootId;
    node.lastError = null;
    this.drainQueue();
    const nextState = this.computeState(node, nowMono);
    if (wasUnavailable && (nextState === "healthy" || nextState === "busy")) {
      this.notifyNodeHealthy(node.config.id, node.config.hostId);
    }

    return {
      id: node.config.id,
      hostId: node.config.hostId,
      ok: true,
      state: nextState,
      rttMs,
      error: null,
      sandboxBootId: bootId,
      freeRamMb: res.freeRamMb,
      effectiveFreeDiskMb,
    };
  }

  async pingAll(
    nodeId?: string,
    opts?: { skipActiveCooldown?: boolean },
  ): Promise<WorkerPingOutcome[]> {
    if (nodeId) {
      if (!this.nodes.has(nodeId)) {
        throw Object.assign(new Error(`worker node not found: ${nodeId}`), {
          code: "worker-node-not-found",
        });
      }
      return [await this.pingNode(nodeId)];
    }
    const nowMono = this.monotonicNowMs();
    const enabledIds = [...this.nodes.values()]
      .filter((n) => {
        if (!this.config.enabled || !n.config.enabled) return false;
        if (
          opts?.skipActiveCooldown &&
          n.inCooldown &&
          nowMono < n.cooldownUntilMonoMs
        ) {
          return false;
        }
        return true;
      })
      .map((n) => n.config.id);
    return Promise.all(enabledIds.map((id) => this.pingNode(id)));
  }

  /** True if there is at least one enabled, non-draining node configured with `maxCheckSlots > 0`. */
  hasEligibleCheckNodes(excludeNodeIds?: ReadonlySet<string>): boolean {
    if (!this.config.enabled || !this.hostClient) return false;
    for (const node of this.nodes.values()) {
      if (excludeNodeIds?.has(node.config.id)) continue;
      if (node.config.enabled && !node.config.draining && node.config.maxCheckSlots > 0) {
        return true;
      }
    }
    return false;
  }

  /**
   * Synchronously select and reserve a check slot on the best `healthy` node (§2.1):
   * min(activeCheckSlots / maxCheckSlots), tie-break min(lastRttMs), tie-break lexicographic id.
   */
  tryAcquireCheckSlot(
    excludeNodeIds?: ReadonlySet<string>,
  ): AcquiredCheckSlot | null {
    if (!this.config.enabled || !this.hostClient) return null;
    const nowMono = this.monotonicNowMs();
    const candidates: InternalNodeRuntime[] = [];
    for (const node of this.nodes.values()) {
      if (excludeNodeIds?.has(node.config.id)) continue;
      if (node.config.maxCheckSlots <= 0) continue;
      const state = this.computeState(node, nowMono);
      if (state === "healthy" && node.activeCheckSlots < node.config.maxCheckSlots) {
        candidates.push(node);
      }
    }
    if (candidates.length === 0) return null;

    candidates.sort((a, b) => {
      const loadA = a.activeCheckSlots / a.config.maxCheckSlots;
      const loadB = b.activeCheckSlots / b.config.maxCheckSlots;
      if (loadA !== loadB) return loadA - loadB;
      const rttA = a.lastRttMs ?? Number.MAX_SAFE_INTEGER;
      const rttB = b.lastRttMs ?? Number.MAX_SAFE_INTEGER;
      if (rttA !== rttB) return rttA - rttB;
      return a.config.id < b.config.id ? -1 : a.config.id > b.config.id ? 1 : 0;
    });

    const chosen = candidates[0]!;
    chosen.activeCheckSlots += 1;
    const bootId = chosen.activeBootId ?? "";
    let released = false;
    return {
      node: chosen.config,
      bootId,
      release: () => {
        if (released) return;
        released = true;
        chosen.activeCheckSlots = Math.max(0, chosen.activeCheckSlots - 1);
        this.drainQueue();
      },
    };
  }

  /**
   * Acquire a check slot immediately or wait in FIFO queue up to `queueWaitTimeoutMs` (§4.3).
   * Returns `null` when no slot becomes available in time or if aborted.
   */
  async acquireCheckSlot(opts: {
    excludeNodeIds?: ReadonlySet<string>;
    timeoutMs?: number;
    signal?: AbortSignal;
    onQueued?: (depth: number, budgetMs: number) => void;
  } = {}): Promise<AcquiredCheckSlot | null> {
    const exclude = opts.excludeNodeIds ?? new Set<string>();
    const immediate = this.tryAcquireCheckSlot(exclude);
    if (immediate) return immediate;

    if (!this.hasEligibleCheckNodes(exclude)) return null;
    const budgetMs = opts.timeoutMs ?? this.config.thresholds.queueWaitTimeoutMs;
    if (budgetMs <= 0 || opts.signal?.aborted) return null;

    return new Promise<AcquiredCheckSlot | null>((resolveWaiter) => {
      const waiter: QueueWaiter = {
        excludeNodeIds: exclude,
        resolve: resolveWaiter,
        timer: null,
      };
      const removeAndFinish = (slot: AcquiredCheckSlot | null) => {
        const idx = this.queue.indexOf(waiter);
        if (idx >= 0) this.queue.splice(idx, 1);
        if (waiter.timer) {
          this.clearTimeoutFn(waiter.timer);
          waiter.timer = null;
        }
        waiter.cleanupAbort?.();
        waiter.cleanupAbort = undefined;
        resolveWaiter(slot);
      };

      if (opts.signal) {
        const onAbort = () => removeAndFinish(null);
        opts.signal.addEventListener("abort", onAbort, { once: true });
        waiter.cleanupAbort = () =>
          opts.signal?.removeEventListener("abort", onAbort);
      }

      waiter.timer = this.setTimeoutFn(() => {
        removeAndFinish(null);
      }, budgetMs);

      this.queue.push(waiter);
      opts.onQueued?.(this.queue.length, budgetMs);
      this.onQueueWaiterAdded?.(this.queue.length);
    });
  }

  private drainQueue(): void {
    if (this.queue.length === 0) return;
    let i = 0;
    while (i < this.queue.length) {
      const waiter = this.queue[i]!;
      const slot = this.tryAcquireCheckSlot(waiter.excludeNodeIds);
      if (slot) {
        this.queue.splice(i, 1);
        if (waiter.timer) {
          this.clearTimeoutFn(waiter.timer);
          waiter.timer = null;
        }
        waiter.cleanupAbort?.();
        waiter.cleanupAbort = undefined;
        waiter.resolve(slot);
      } else {
        i += 1;
      }
    }
  }

  getStatusSnapshot(): WorkerPoolStatusSnapshot {
    const nowMono = this.monotonicNowMs();
    const acceptedPool = this.readAcceptedPoolRaw();
    const acceptedAllow = this.readAcceptedAllowRaw();
    const current = this.readCurrentSettingsRaw?.();

    const pendingSettingsApproval: Array<"workerPool" | "allowRemoteWorkers"> = [];
    if (current) {
      if (isWorkerPoolSettingPendingApproval("workerPool", current.workerPool, acceptedPool)) {
        pendingSettingsApproval.push("workerPool");
      }
      if (
        isWorkerPoolSettingPendingApproval(
          "allowRemoteWorkers",
          current.allowRemoteWorkers,
          acceptedAllow,
        )
      ) {
        pendingSettingsApproval.push("allowRemoteWorkers");
      }
    }

    const allowParsed = parseAllowRemoteWorkers(acceptedAllow);
    const allowedProjects = Object.entries(allowParsed.projects)
      .filter(([, v]) => v === true)
      .map(([k]) => k)
      .sort();

    const errors = [...this.configErrors, ...allowParsed.errors];
    if (this.config.enabled && !this.hostClient) {
      errors.push("bb.hosts.experimental_client unavailable (SDK/runtime incompatible)");
    }

    const nodes: WorkerNodeSnapshot[] = [];
    for (const node of this.nodes.values()) {
      const state = this.computeState(node, nowMono);
      const heartbeatAgeMs =
        node.lastHealthyPingMonoMs === null
          ? null
          : Math.max(0, nowMono - node.lastHealthyPingMonoMs);
      const cooldownRemainingMs =
        node.inCooldown && node.cooldownUntilMonoMs > nowMono
          ? node.cooldownUntilMonoMs - nowMono
          : 0;
      nodes.push({
        id: node.config.id,
        hostId: node.config.hostId,
        state,
        rttMs: node.lastRttMs,
        heartbeatAgeMs,
        freeRamMb: node.freeRamMb,
        guestFreeDiskMb: node.guestFreeDiskMb,
        hostBackingFreeDiskMb: node.hostBackingFreeDiskMb,
        effectiveFreeDiskMb: node.effectiveFreeDiskMb,
        sandboxBootId: node.activeBootId ?? node.recoveryBootId,
        runtimeAlive: node.runtimeAlive,
        bwrapAvailable: node.bwrapAvailable,
        nodeVersion: node.nodeVersion,
        arch: node.arch,
        checkSlots: {
          active: node.activeCheckSlots,
          max: node.config.maxCheckSlots,
        },
        delegateSlots: {
          active: this.activeDelegateCount(node),
          max: node.config.maxDelegateSlots,
        },
        cooldownStep: node.cooldownStep,
        cooldownRemainingMs,
        consecutiveHealthyPings: node.consecutiveHealthyPings,
        lastError: node.lastError,
      });
    }

    return {
      enabled: this.config.enabled,
      sdkTransportAvailable: this.sdkTransportAvailable,
      protocolVersion: WORKER_POOL_PROTOCOL_VERSION,
      pendingSettingsApproval,
      allowedProjects,
      queueDepth: this.queue.length,
      errors,
      nodes,
    };
  }
}

/** Explicit RPC timeout constants exposed for callers and verification (§1.1 п.4, §5.1 п.3). */
export const WORKER_POOL_RPC_TIMEOUTS = {
  cacheTipsMs: 15_000,
  bundleChunkMs: 30_000,
  finalBundleChunkMs: FINAL_BUNDLE_CHUNK_TIMEOUT_MS,
  leaseRenewMs: 10_000,
  cancelCheckMs: 15_000,
  probeSandboxMs: 10_000,
  prepareDelegationMs: 60_000,
  pullSnapshotMs: 60_000,
  pullBundleChunkMs: 30_000,
  pullBundleCloseMs: 10_000,
  cleanupDelegationMs: 15_000,
  renewDelegationLeaseMs: 10_000,
  fenceDelegationMs: 15_000,
} as const;

// ── Streaming incremental Git bundle delivery (§3.1) ──────────────────────

export interface StreamGitBundleInput {
  repoPath: string;
  repoKey: string;
  hostId: string;
  hostClient: WorkerPoolHostClient;
  candidateSha: string;
  baseSha?: string;
  bundleMaxBytes: number;
  cacheRoot?: string;
  signal?: AbortSignal;
  /** Optional observer hook (primarily for tests verifying exact `git bundle create` argv). */
  onGitBundleArgs?: (args: readonly string[]) => void;
}

export interface StreamGitBundleResult {
  cacheHit: boolean;
  mode: "cache-hit" | "incremental" | "full" | "full-fallback";
  totalBytes: number;
  chunksSent: number;
  retriedFull: boolean;
}

function runGitAsync(
  repoPath: string,
  args: readonly string[],
  stdinText?: string,
): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise) => {
    const child = spawn("git", ["-C", repoPath, ...args], {
      stdio: [stdinText !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout?.on("data", (d: Buffer) => out.push(d));
    child.stderr?.on("data", (d: Buffer) => err.push(d));
    child.once("error", (e) => {
      resolvePromise({ exitCode: 127, stdout: "", stderr: e.message });
    });
    child.once("close", (code) => {
      resolvePromise({
        exitCode: code,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
      });
    });
    if (stdinText !== undefined) {
      child.stdin?.end(stdinText);
    }
  });
}

async function filterExistingCommits(
  repoPath: string,
  tips: readonly string[],
): Promise<string[]> {
  if (tips.length === 0) return [];
  const validTips = tips.filter((t) => SHA40_RE.test(t));
  if (validTips.length === 0) return [];
  const res = await runGitAsync(
    repoPath,
    ["cat-file", "--batch-check=%(objectname) %(objecttype)"],
    validTips.join("\n") + "\n",
  );
  if (res.exitCode !== 0) return [];
  const known: string[] = [];
  for (const line of res.stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(" ");
    if (parts.length === 2 && SHA40_RE.test(parts[0]!) && parts[1] === "commit") {
      known.push(parts[0]!);
    }
  }
  return [...new Set(known)];
}

async function isCommitCachedInTips(
  repoPath: string,
  sha: string,
  knownTips: readonly string[],
): Promise<boolean> {
  for (const tip of knownTips) {
    if (tip === sha) return true;
    const res = await runGitAsync(repoPath, [
      "merge-base",
      "--is-ancestor",
      sha,
      tip,
    ]);
    if (res.exitCode === 0) return true;
  }
  return false;
}

/**
 * Stream `candidateSha` (and optional `baseSha`) to a worker's bare cache using
 * named refs (`HEAD` or `refs/bb-bundle/<transferId>`), 256 KiB backpressured
 * chunks (`inFlight = 1`), `cache hit` short-circuit via `merge-base --is-ancestor`,
 * unconditional `finally` cleanup of temporary refs, and one automatic full-bundle
 * retry on `bundle-missing-prerequisites` (§3.1).
 */
export async function streamGitBundle(
  input: StreamGitBundleInput,
): Promise<StreamGitBundleResult> {
  const tipsRes = await input.hostClient.call(
    "worker-pool.cacheTips",
    {
      repoKey: input.repoKey,
      ...(input.cacheRoot ? { cacheRoot: input.cacheRoot } : {}),
    },
    {
      hostId: input.hostId,
      timeoutMs: WORKER_POOL_RPC_TIMEOUTS.cacheTipsMs,
      ...(input.signal ? { signal: input.signal } : {}),
    },
  );
  if (tipsRes.protocolVersion !== WORKER_POOL_PROTOCOL_VERSION) {
    throw new Error(
      `protocol-version-mismatch in cacheTips: ${tipsRes.protocolVersion}`,
    );
  }

  const knownTips = await filterExistingCommits(input.repoPath, tipsRes.tips);
  const candidateCached = await isCommitCachedInTips(
    input.repoPath,
    input.candidateSha,
    knownTips,
  );
  const baseCached =
    !input.baseSha ||
    input.baseSha === input.candidateSha ||
    (await isCommitCachedInTips(input.repoPath, input.baseSha, knownTips));

  if (candidateCached && baseCached) {
    return {
      cacheHit: true,
      mode: "cache-hit",
      totalBytes: 0,
      chunksSent: 0,
      retriedFull: false,
    };
  }

  const headRes = await runGitAsync(input.repoPath, ["rev-parse", "--verify", "HEAD"]);
  const headSha = headRes.exitCode === 0 ? headRes.stdout.trim() : "";

  const sendOnce = async (incremental: boolean): Promise<{
    ok: boolean;
    errorCode?: string;
    errorMessage?: string;
    totalBytes: number;
    chunksSent: number;
  }> => {
    const transferId = `tr-${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const tempRefs: string[] = [];
    let bundleRef: string | undefined;
    let baseBundleRef: string | undefined;

    try {
      const bundleRefs: string[] = [];
      if (!incremental || !candidateCached) {
        if (headSha === input.candidateSha) {
          bundleRef = "HEAD";
        } else {
          bundleRef = `refs/bb-bundle/${transferId}`;
          const mk = await runGitAsync(input.repoPath, [
            "update-ref",
            bundleRef,
            input.candidateSha,
          ]);
          if (mk.exitCode !== 0) {
            throw new Error(`git update-ref ${bundleRef} failed: ${mk.stderr.trim()}`);
          }
          tempRefs.push(bundleRef);
        }
        bundleRefs.push(bundleRef);
      }

      if (
        input.baseSha &&
        input.baseSha !== input.candidateSha &&
        (!incremental || !baseCached)
      ) {
        baseBundleRef = `refs/bb-bundle/${transferId}-base`;
        const mkBase = await runGitAsync(input.repoPath, [
          "update-ref",
          baseBundleRef,
          input.baseSha,
        ]);
        if (mkBase.exitCode !== 0) {
          throw new Error(
            `git update-ref ${baseBundleRef} failed: ${mkBase.stderr.trim()}`,
          );
        }
        tempRefs.push(baseBundleRef);
        bundleRefs.push(baseBundleRef);
      }

      const gitArgs = ["bundle", "create", "-", ...bundleRefs];
      if (incremental && knownTips.length > 0) {
        gitArgs.push("--not", ...knownTips);
      }
      input.onGitBundleArgs?.(gitArgs);

      const child = spawn("git", ["-C", input.repoPath, ...gitArgs], {
        stdio: ["ignore", "pipe", "pipe"],
      });

      const stderrChunks: Buffer[] = [];
      child.stderr?.on("data", (d: Buffer) => stderrChunks.push(d));

      const exitPromise = new Promise<number | null>((resolveExit, rejectExit) => {
        child.once("error", rejectExit);
        child.once("close", (code) => resolveExit(code));
      });
      // Prevent unhandled rejection if `for await` exits early before awaiting exitPromise
      exitPromise.catch(() => {});

      const onAbort = () => {
        try {
          child.kill("SIGTERM");
        } catch {}
      };
      input.signal?.addEventListener("abort", onAbort, { once: true });

      const sha = createHash("sha256");
      let seq = 0;
      let totalBytes = 0;
      let chunksSent = 0;

      try {
        // Strict inFlight = 1 backpressure: `for await` pauses `child.stdout`
        // while each `bundleChunk` RPC awaits worker acknowledgement.
        for await (const raw of child.stdout!) {
          const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
          let offset = 0;
          while (offset < buf.length) {
            if (input.signal?.aborted) {
              throw new Error("bundle transfer aborted");
            }
            const slice = buf.subarray(
              offset,
              Math.min(offset + BUNDLE_CHUNK_BYTES, buf.length),
            );
            offset += slice.length;
            totalBytes += slice.length;
            if (totalBytes > input.bundleMaxBytes) {
              try {
                child.kill("SIGTERM");
              } catch {}
              throw new Error(
                `bundle-too-large: ${totalBytes} exceeds ${input.bundleMaxBytes}`,
              );
            }
            sha.update(slice);
            const ack = await input.hostClient.call(
              "worker-pool.bundleChunk",
              {
                transferId,
                repoKey: input.repoKey,
                candidateSha: input.candidateSha,
                ...(bundleRef ? { bundleRef } : {}),
                ...(input.baseSha && baseBundleRef
                  ? { baseSha: input.baseSha, baseBundleRef }
                  : {}),
                seq,
                dataBase64: slice.toString("base64"),
                eof: false,
                bundleMaxBytes: input.bundleMaxBytes,
                ...(input.cacheRoot ? { cacheRoot: input.cacheRoot } : {}),
              },
              {
                hostId: input.hostId,
                timeoutMs: WORKER_POOL_RPC_TIMEOUTS.bundleChunkMs,
                ...(input.signal ? { signal: input.signal } : {}),
              },
            );
            seq += 1;
            chunksSent += 1;
            if (ack.protocolVersion !== WORKER_POOL_PROTOCOL_VERSION) {
              throw new Error(
                `protocol-version-mismatch in bundleChunk: ${ack.protocolVersion}`,
              );
            }
            if (!ack.ok) {
              try {
                child.kill("SIGTERM");
              } catch {}
              return {
                ok: false,
                errorCode: ack.errorCode,
                errorMessage: ack.errorMessage,
                totalBytes,
                chunksSent,
              };
            }
          }
        }

        const exitCode = await exitPromise;
        if (exitCode !== 0) {
          const stderrText = Buffer.concat(stderrChunks).toString("utf8").trim();
          throw new Error(`git bundle create failed (exit ${exitCode}): ${stderrText}`);
        }

        const totalSha256 = sha.digest("hex");
        const finalAck = await input.hostClient.call(
          "worker-pool.bundleChunk",
          {
            transferId,
            repoKey: input.repoKey,
            candidateSha: input.candidateSha,
            ...(bundleRef ? { bundleRef } : {}),
            ...(input.baseSha && baseBundleRef
              ? { baseSha: input.baseSha, baseBundleRef }
              : {}),
            seq,
            dataBase64: "",
            eof: true,
            totalSha256,
            bundleMaxBytes: input.bundleMaxBytes,
            ...(input.cacheRoot ? { cacheRoot: input.cacheRoot } : {}),
          },
          {
            hostId: input.hostId,
            timeoutMs: WORKER_POOL_RPC_TIMEOUTS.finalBundleChunkMs,
            ...(input.signal ? { signal: input.signal } : {}),
          },
        );
        chunksSent += 1;
        if (finalAck.protocolVersion !== WORKER_POOL_PROTOCOL_VERSION) {
          throw new Error(
            `protocol-version-mismatch in final bundleChunk: ${finalAck.protocolVersion}`,
          );
        }
        return {
          ok: finalAck.ok,
          errorCode: finalAck.errorCode,
          errorMessage: finalAck.errorMessage,
          totalBytes,
          chunksSent,
        };
      } finally {
        input.signal?.removeEventListener("abort", onAbort);
        try {
          if (child.exitCode === null) child.kill("SIGKILL");
        } catch {}
      }
    } finally {
      for (const ref of tempRefs) {
        await runGitAsync(input.repoPath, ["update-ref", "-d", ref]).catch(() => {});
      }
    }
  };

  const wantIncremental = knownTips.length > 0;
  const first = await sendOnce(wantIncremental);
  if (first.ok) {
    return {
      cacheHit: false,
      mode: wantIncremental ? "incremental" : "full",
      totalBytes: first.totalBytes,
      chunksSent: first.chunksSent,
      retriedFull: false,
    };
  }

  // §3.1 п.4: `bundle-missing-prerequisites` is a normal cache miss — retry ONCE
  // with a full bundle from the same named refs without triggering node cooldown.
  if (wantIncremental && first.errorCode === "bundle-missing-prerequisites") {
    const second = await sendOnce(false);
    if (second.ok) {
      return {
        cacheHit: false,
        mode: "full-fallback",
        totalBytes: second.totalBytes,
        chunksSent: second.chunksSent,
        retriedFull: true,
      };
    }
    throw Object.assign(
      new Error(
        second.errorMessage ?? second.errorCode ?? "full bundle retry failed",
      ),
      { code: second.errorCode ?? "bundle-transfer-failed" },
    );
  }

  throw Object.assign(
    new Error(first.errorMessage ?? first.errorCode ?? "bundle transfer failed"),
    { code: first.errorCode ?? "bundle-transfer-failed" },
  );
}

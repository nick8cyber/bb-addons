/**
 * External worker pool health service (`WorkerPoolHealth`) and config helpers
 * (PLUG-485, §1.1–§1.2, §2.1–§2.4, §4.3, ADR-0062).
 *
 * Strictly uses the typed `bb.host` transport (`bb.hosts.experimental_client`)
 * with explicit `callOptions.timeoutMs` and monotonic clocks (`process.hrtime.bigint()`).
 * No separate `ssh` driver is permitted.
 */
import {
  COOLDOWN_RECOVERY_PINGS,
  COOLDOWN_STEPS_MS,
  FINAL_BUNDLE_CHUNK_TIMEOUT_MS,
  MAX_HOST_RPC_TIMEOUT_MS,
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
  /** Optional event sink (e.g. `store.recordTaskEvent`). */
  recordEvent?: (kind: string, payload: Record<string, unknown>) => void;
  /** Monotonic clock in milliseconds (default: `process.hrtime.bigint() / 1_000_000n`). */
  monotonicNowMs?: () => number;
  /** Optional timer scheduler override for tests. */
  setTimeoutFn?: typeof setTimeout;
  clearTimeoutFn?: typeof clearTimeout;
  log?: {
    info?(msg: string): void;
    warn?(msg: string): void;
  };
}

interface InternalNodeRuntime {
  config: WorkerPoolNodeConfig;
  activeCheckSlots: number;
  activeDelegateSlots: number;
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
  private readonly recordEvent?: (kind: string, payload: Record<string, unknown>) => void;
  private readonly monotonicNowMs: () => number;
  private readonly setTimeoutFn: typeof setTimeout;
  private readonly clearTimeoutFn: typeof clearTimeout;
  private readonly log?: { info?(msg: string): void; warn?(msg: string): void };

  private config: WorkerPoolConfig;
  private configErrors: string[] = [];
  private readonly nodes = new Map<string, InternalNodeRuntime>();
  private readonly queue: QueueWaiter[] = [];
  private readonly bootChangeListeners = new Map<string, Set<(newBootId: string | null) => void>>();
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private pollInFlight = false;

  constructor(deps: WorkerPoolHealthDeps) {
    this.hostClient = deps.hostClient;
    this.readAcceptedPoolRaw = deps.readAcceptedPoolRaw;
    this.readAcceptedAllowRaw = deps.readAcceptedAllowRaw;
    this.readCurrentSettingsRaw = deps.readCurrentSettingsRaw;
    this.recordEvent = deps.recordEvent;
    this.monotonicNowMs = deps.monotonicNowMs ?? defaultMonotonicNowMs;
    this.setTimeoutFn = deps.setTimeoutFn ?? setTimeout;
    this.clearTimeoutFn = deps.clearTimeoutFn ?? clearTimeout;
    this.log = deps.log;

    const parsed = parseWorkerPoolConfig(this.readAcceptedPoolRaw());
    this.config = parsed.config;
    this.configErrors = parsed.errors;
    this.syncNodesFromConfig();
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
    this.drainQueue();
    if (this.pollTimer) {
      this.stopPolling();
      this.startPolling();
    }
  }

  private syncNodesFromConfig(): void {
    const nextIds = new Set(this.config.nodes.map((n) => n.id));
    for (const id of [...this.nodes.keys()]) {
      if (!nextIds.has(id)) {
        this.notifyBootChanged(id, null);
        this.nodes.delete(id);
      }
    }
    for (const nodeCfg of this.config.nodes) {
      const existing = this.nodes.get(nodeCfg.id);
      if (existing) {
        const hostChanged = existing.config.hostId !== nodeCfg.hostId;
        const disabledNow = !this.config.enabled || !nodeCfg.enabled;
        existing.config = nodeCfg;
        if (hostChanged || disabledNow) {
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
          activeDelegateSlots: 0,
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
    const interval = this.config.thresholds.pollIntervalMs;
    this.pollTimer = setInterval(() => {
      if (this.pollInFlight) return;
      this.pollInFlight = true;
      void this.pingAll()
        .catch((e) => {
          this.log?.warn?.(`orchestrator: worker-pool poll error: ${(e as Error).message}`);
        })
        .finally(() => {
          this.pollInFlight = false;
        });
    }, interval);
    this.pollTimer.unref?.();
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
        node.activeDelegateSlots >= node.config.maxDelegateSlots)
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
   * Independent delegate slot accounting (§2.1, used by tests in Ф1 and delegate in Ф3А).
   */
  tryAcquireDelegateSlot(nodeId: string): (() => void) | null {
    const node = this.nodes.get(nodeId);
    if (!node) return null;
    const nowMono = this.monotonicNowMs();
    const state = this.computeState(node, nowMono);
    if (state !== "healthy" && state !== "busy") return null;
    if (node.activeDelegateSlots >= node.config.maxDelegateSlots) return null;
    node.activeDelegateSlots += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      node.activeDelegateSlots = Math.max(0, node.activeDelegateSlots - 1);
    };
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
    if (node.lastHealthyPingMonoMs !== null && !node.stabilizedAfterRecovery) {
      node.stabilizedAfterRecovery = true;
      node.cooldownStep = 0;
    }
    node.lastHealthyPingMonoMs = nowMono;
    node.activeBootId = bootId;
    node.lastError = null;
    this.drainQueue();

    return {
      id: node.config.id,
      hostId: node.config.hostId,
      ok: true,
      state: this.computeState(node, nowMono),
      rttMs,
      error: null,
      sandboxBootId: bootId,
      freeRamMb: res.freeRamMb,
      effectiveFreeDiskMb,
    };
  }

  async pingAll(nodeId?: string): Promise<WorkerPingOutcome[]> {
    if (nodeId) {
      if (!this.nodes.has(nodeId)) {
        throw Object.assign(new Error(`worker node not found: ${nodeId}`), {
          code: "worker-node-not-found",
        });
      }
      return [await this.pingNode(nodeId)];
    }
    const enabledIds = [...this.nodes.values()]
      .filter((n) => this.config.enabled && n.config.enabled)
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
      waiter.timer.unref?.();

      this.queue.push(waiter);
      opts.onQueued?.(this.queue.length, budgetMs);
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
          active: node.activeDelegateSlots,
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

/** Explicit RPC timeout constants exposed for callers and verification (§1.1 п.4). */
export const WORKER_POOL_RPC_TIMEOUTS = {
  cacheTipsMs: 15_000,
  bundleChunkMs: 30_000,
  finalBundleChunkMs: FINAL_BUNDLE_CHUNK_TIMEOUT_MS,
  leaseRenewMs: 10_000,
  cancelCheckMs: 15_000,
} as const;

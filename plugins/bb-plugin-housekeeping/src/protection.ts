export interface ThreadProtectionSnapshot {
  automationTargets: Set<string>;
  dutyThreads: Set<string>;
  orchestratorRescues: Set<string>;
  unavailable: string[];
}

export interface ThreadProtectionQueryOptions {
  checkAutomationTargets?: boolean;
  checkOrchestratorRescue?: boolean;
}

export type ThreadProtectionProvider = (
  threadIds: string[],
  options?: ThreadProtectionQueryOptions,
) => Promise<ThreadProtectionSnapshot>;

export function emptyProtectionSnapshot(): ThreadProtectionSnapshot {
  return {
    automationTargets: new Set<string>(),
    dutyThreads: new Set<string>(),
    orchestratorRescues: new Set<string>(),
    unavailable: [],
  };
}

export function failClosedProtectionSnapshot(reason: string): ThreadProtectionSnapshot {
  const snapshot = emptyProtectionSnapshot();
  snapshot.unavailable.push(reason);
  return snapshot;
}

function asArray(value: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(value)) return value.filter((v): v is Record<string, unknown> => Boolean(v) && typeof v === "object");
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    for (const key of ["automations", "items", "data", "results"]) {
      if (Array.isArray(obj[key])) {
        return (obj[key] as unknown[]).filter((v): v is Record<string, unknown> => Boolean(v) && typeof v === "object");
      }
    }
  }
  return [];
}

function automationTargetThreadId(automation: Record<string, unknown>): string | null {
  const execution = automation.execution;
  if (execution && typeof execution === "object") {
    const target = (execution as Record<string, unknown>).targetThreadId;
    if (typeof target === "string" && target) return target;
  }
  const direct = automation.targetThreadId ?? automation.threadId;
  return typeof direct === "string" && direct ? direct : null;
}

function isRecurringAutomation(automation: Record<string, unknown>): boolean {
  if (automation.enabled === false) return false;
  const execution = automation.execution;
  const schedule = automation.schedule ?? (execution && typeof execution === "object" ? (execution as Record<string, unknown>).schedule : undefined);
  if (typeof schedule === "string" && schedule.trim()) return true;
  if (schedule && typeof schedule === "object") return true;
  const type = automation.type ?? automation.kind ?? automation.triggerType;
  if (typeof type === "string" && /recurr|cron|schedule|interval/i.test(type)) return true;
  const trigger = automation.trigger;
  return Boolean(trigger && typeof trigger === "object" && (trigger as Record<string, unknown>).triggerType === "schedule");
}

export interface PluginsApiLike {
  callRpc(args: { pluginId: string; method: string; input?: unknown; outputSchema?: unknown }): Promise<unknown>;
}

export interface ProtectionProviderOptions {
  pluginsApi?: PluginsApiLike;
  automationsPluginId?: string;
  orchestratorPluginId?: string;
  checkAutomationTargets?: boolean | (() => boolean);
  checkOrchestratorRescue?: boolean | (() => boolean);
}

/**
 * Runtime protection source.
 * Addresses:
 * - O(1) single-RPC query for automations_list
 * - Chunking <= 500 for orchestrator.housekeepingProtection (.max(500))
 * - Config flags check: disabled protection does not fail-closed when plugin is absent (§8)
 */
export function createRpcThreadProtectionProvider(deps: ProtectionProviderOptions): ThreadProtectionProvider {
  const automationsPluginId = deps.automationsPluginId ?? "automations";
  const orchestratorPluginId = deps.orchestratorPluginId ?? "orchestrator";

  return async (
    threadIds: string[],
    options?: ThreadProtectionQueryOptions,
  ): Promise<ThreadProtectionSnapshot> => {
    const snapshot = emptyProtectionSnapshot();
    const uniqueIds = Array.from(new Set(threadIds.filter(Boolean)));

    const checkAutomations =
      options?.checkAutomationTargets !== undefined
        ? options.checkAutomationTargets
        : typeof deps.checkAutomationTargets === "function"
          ? deps.checkAutomationTargets()
          : deps.checkAutomationTargets !== false;

    const checkOrchestrator =
      options?.checkOrchestratorRescue !== undefined
        ? options.checkOrchestratorRescue
        : typeof deps.checkOrchestratorRescue === "function"
          ? deps.checkOrchestratorRescue()
          : deps.checkOrchestratorRescue !== false;

    // If neither protection check is requested, return empty snapshot immediately
    if (!checkAutomations && !checkOrchestrator) {
      return snapshot;
    }

    if (!deps.pluginsApi?.callRpc) {
      snapshot.unavailable.push("Plugin RPC API is unavailable");
      return snapshot;
    }

    // 1. Automations query: single O(1) call with input: {}
    if (checkAutomations) {
      try {
        const raw = await deps.pluginsApi.callRpc({
          pluginId: automationsPluginId,
          method: "automations_list",
          input: {},
        });
        for (const automation of asArray(raw)) {
          const target = automationTargetThreadId(automation);
          if (!target) continue;
          snapshot.automationTargets.add(target);
          if (isRecurringAutomation(automation)) {
            snapshot.dutyThreads.add(target);
          }
        }
      } catch (err) {
        snapshot.unavailable.push(`Automation target data is unavailable: ${String(err)}`);
      }
    }

    // 2. Orchestrator rescue query: chunked in slices of <= 500
    if (checkOrchestrator && uniqueIds.length > 0) {
      const CHUNK_SIZE = 500;
      for (let i = 0; i < uniqueIds.length; i += CHUNK_SIZE) {
        const chunk = uniqueIds.slice(i, i + CHUNK_SIZE);
        try {
          const raw = await deps.pluginsApi.callRpc({
            pluginId: orchestratorPluginId,
            method: "housekeepingProtection",
            input: { threadIds: chunk },
          });
          if (!raw || typeof raw !== "object") {
            throw new Error("invalid orchestrator protection response");
          }
          const obj = raw as Record<string, unknown>;
          const rescueIds = obj.undeliveredRescueThreadIds;
          if (!Array.isArray(rescueIds) || rescueIds.some((id) => typeof id !== "string")) {
            throw new Error("invalid orchestrator rescue response");
          }
          for (const id of rescueIds) {
            snapshot.orchestratorRescues.add(id);
          }
        } catch (err) {
          snapshot.unavailable.push(`Orchestrator rescue data is unavailable: ${String(err)}`);
          break;
        }
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 0));
      }
    }

    return snapshot;
  };
}

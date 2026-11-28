export interface ThreadProtectionSnapshot {
  automationTargets: Set<string>;
  dutyThreads: Set<string>;
  orchestratorRescues: Set<string>;
  unavailable: string[];
}

export type ThreadProtectionProvider = (threadIds: string[]) => Promise<ThreadProtectionSnapshot>;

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

interface PluginsApiLike {
  callRpc(args: { pluginId: string; method: string; input?: unknown; outputSchema?: unknown }): Promise<unknown>;
}

/**
 * Runtime protection source. It deliberately returns `unavailable` instead of
 * guessing: VETO inputs are safety-critical and missing data must block deletion.
 */
export function createRpcThreadProtectionProvider(deps: {
  pluginsApi?: PluginsApiLike;
  automationsPluginId?: string;
  orchestratorPluginId?: string;
}): ThreadProtectionProvider {
  const automationsPluginId = deps.automationsPluginId ?? "automations";
  const orchestratorPluginId = deps.orchestratorPluginId ?? "orchestrator";

  return async (threadIds) => {
    const snapshot = emptyProtectionSnapshot();
    const uniqueIds = Array.from(new Set(threadIds.filter(Boolean)));

    if (!deps.pluginsApi?.callRpc) {
      snapshot.unavailable.push("Plugin RPC API is unavailable");
      return snapshot;
    }

    let automationsFailed = false;
    for (const threadId of uniqueIds) {
      try {
        const raw = await deps.pluginsApi.callRpc({
          pluginId: automationsPluginId,
          method: "automations_list",
          input: { targetThreadId: threadId },
        });
        for (const automation of asArray(raw)) {
          const target = automationTargetThreadId(automation);
          if (!target) continue;
          snapshot.automationTargets.add(target);
          if (isRecurringAutomation(automation)) snapshot.dutyThreads.add(target);
        }
      } catch {
        automationsFailed = true;
        break;
      }
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 0));
    }
    if (automationsFailed) snapshot.unavailable.push("Automation target data is unavailable");

    try {
      const raw = await deps.pluginsApi.callRpc({
        pluginId: orchestratorPluginId,
        method: "housekeepingProtection",
        input: { threadIds: uniqueIds },
      });
      if (!raw || typeof raw !== "object") throw new Error("invalid orchestrator protection response");
      const obj = raw as Record<string, unknown>;
      const rescueIds = obj.undeliveredRescueThreadIds;
      if (!Array.isArray(rescueIds) || rescueIds.some((id) => typeof id !== "string")) {
        throw new Error("invalid orchestrator rescue response");
      }
      for (const id of rescueIds) snapshot.orchestratorRescues.add(id);
    } catch {
      snapshot.unavailable.push("Orchestrator rescue data is unavailable");
    }

    return snapshot;
  };
}

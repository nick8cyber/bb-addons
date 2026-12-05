import { readFile, stat } from "node:fs/promises";
import { z } from "zod";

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

/**
 * Zod output contracts for every `pluginsApi.callRpc` call (§8).
 * `@get-bb/plugin-sdk` calls `args.outputSchema.parse(...)` on the response,
 * so a call without `outputSchema` throws a TypeError and fails closed.
 * Schemas are permissive (`passthrough`) for additive fields of the
 * producing plugin, but strict about the fields housekeeping relies on.
 */
export const automationsOverviewOutputSchema = z
  .object({
    automations: z.array(
      z
        .object({
          automation: z.record(z.string(), z.unknown()),
        })
        .passthrough(),
    ),
  })
  .passthrough();

export const housekeepingRescueOutputSchema = z
  .object({
    undeliveredRescueThreadIds: z.array(z.string()),
  })
  .passthrough();

export const housekeepingBoundaryOutputSchema = z
  .object({
    janitorConfigured: z.boolean().optional(),
    janitorEnabled: z.boolean().optional(),
    janitorExcludedProjectIds: z.array(z.string()).optional(),
  })
  .passthrough();

export type RpcOutputSchema = z.ZodType<unknown>;

/** Thread id pattern searched for in the body of script automations (§8). */
const THREAD_ID_PATTERN = /thr_[a-z0-9]{6,}/g;
/** Upper bound for reading a stored script file; larger files are not scanned. */
const MAX_SCRIPT_FILE_BYTES = 1024 * 1024;

export function extractThreadIds(text: string): string[] {
  return Array.from(new Set(text.match(THREAD_ID_PATTERN) ?? []));
}

/** Reads a local script file; returns null when it is missing, unreadable or too large. */
export async function readLocalScriptFile(path: string): Promise<string | null> {
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size > MAX_SCRIPT_FILE_BYTES) return null;
    return await readFile(path, "utf8");
  } catch {
    return null;
  }
}

function executionOf(automation: Record<string, unknown>): Record<string, unknown> | null {
  const execution = automation.execution;
  return execution && typeof execution === "object" ? (execution as Record<string, unknown>) : null;
}

function automationTargetThreadId(automation: Record<string, unknown>): string | null {
  const execution = executionOf(automation);
  if (execution) {
    const target = execution.targetThreadId;
    if (typeof target === "string" && target) return target;
  }
  const direct = automation.targetThreadId ?? automation.threadId;
  return typeof direct === "string" && direct ? direct : null;
}

function isScriptAutomation(automation: Record<string, unknown>): boolean {
  return executionOf(automation)?.mode === "script";
}

/** Local paths of the script body: the stored copy BB runs, or an explicit script path. */
function scriptPathsOf(automation: Record<string, unknown>): string[] {
  const execution = executionOf(automation) ?? {};
  const paths = [execution.storedScriptPath, execution.scriptPath, automation.scriptPath];
  return Array.from(new Set(paths.filter((p): p is string => typeof p === "string" && p.length > 0)));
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
  callRpc(args: { pluginId: string; method: string; input?: unknown; outputSchema: RpcOutputSchema }): Promise<unknown>;
}

export interface ProtectionProviderOptions {
  pluginsApi?: PluginsApiLike;
  automationsPluginId?: string;
  orchestratorPluginId?: string;
  checkAutomationTargets?: boolean | (() => boolean);
  checkOrchestratorRescue?: boolean | (() => boolean);
  /** Reads a local script file of a script automation; defaults to the filesystem. */
  readScriptFile?: (path: string) => Promise<string | null>;
}

/**
 * Runtime protection source.
 * Addresses:
 * - O(1) single-RPC query for automations_overview (all projects; input null)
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

    // 1. Automations query: one O(1) call per pass. `automations_list` requires
    // `projectId` or `targetThreadId` (input {} is rejected with HTTP 400), so the
    // cross-project listing is `automations_overview` with input null.
    if (checkAutomations) {
      try {
        const raw = await deps.pluginsApi.callRpc({
          pluginId: automationsPluginId,
          method: "automations_overview",
          input: null,
          outputSchema: automationsOverviewOutputSchema,
        });
        const parsed = automationsOverviewOutputSchema.parse(raw);
        const readScript = deps.readScriptFile ?? readLocalScriptFile;
        for (const entry of parsed.automations) {
          const automation = entry.automation;
          const recurring = isRecurringAutomation(automation);
          const protectedIds = new Set<string>();
          const target = automationTargetThreadId(automation);
          if (target) protectedIds.add(target);
          if (automation.enabled !== false && isScriptAutomation(automation)) {
            const script = executionOf(automation)?.script;
            if (typeof script === "string") {
              for (const id of extractThreadIds(script)) protectedIds.add(id);
            }
            for (const path of scriptPathsOf(automation)) {
              const body = await readScript(path);
              if (body) {
                for (const id of extractThreadIds(body)) protectedIds.add(id);
              }
            }
          }
          for (const id of protectedIds) {
            snapshot.automationTargets.add(id);
            if (recurring) snapshot.dutyThreads.add(id);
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
            outputSchema: housekeepingRescueOutputSchema,
          });
          const { undeliveredRescueThreadIds } = housekeepingRescueOutputSchema.parse(raw);
          for (const id of undeliveredRescueThreadIds) {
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

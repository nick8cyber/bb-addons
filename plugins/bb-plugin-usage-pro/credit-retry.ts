import { defineRpcContract, type BbPluginApi, type PluginTurnFailedEvent } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const DELAYS_MINUTES = [15, 30, 60, 120] as const;
const availabilityMethod = "provider-retry.v1.availability";
const DISPATCH_AVAILABILITY_REQUEST_ID = "usage-pro:message-dispatch";
const IDLE_AVAILABILITY_REQUEST_ID = "usage-pro:thread-idle";
const HOOK_BUDGET_MS = 3_000;
const WINDOW_RESET_REASON = "Лимит окна Codex — автоповтор после сброса";
const CREDIT_FALLBACK_REASON = "Временный отказ Codex — автоматический повтор";
const MAXIMUM_WAIT_MS: Record<string, number | null> = {
  "6 hours": 21_600_000,
  "24 hours": 86_400_000,
  "No limit": null,
};
const BLOCKING_WAIT_KINDS = new Set(["interaction", "host-offline", "app-update"]);
const BLOCKING_STATES = new Set(["queued", "claimed", "failed_retrying", "failed_exhausted"]);
const NON_BLOCKING_WAITING_KINDS = new Set(["thread-busy", "turn-starting", "stopping", "provisioning", "plugin"]);

const availabilitySchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("not-routed") }),
  z.object({ kind: z.literal("ready") }),
  z.object({ kind: z.literal("blocked"), retryAt: z.number().int().nonnegative() }),
  z.object({ kind: z.literal("unavailable"), reason: z.enum(["no-enabled-account", "authentication", "reset-unknown", "source-unavailable"]) }),
]);
const diagnosticSchema = z.object({
  requestId: z.string(), attemptNumber: z.number().int(), recordedAt: z.number(),
  outcome: z.enum(["scheduled", "declined"]), reason: z.string(), sendAt: z.number().nullable(),
});
type Diagnostic = z.infer<typeof diagnosticSchema>;
interface SavedState { seen: string[]; last: Diagnostic }
export const creditRetryContract = defineRpcContract({
  "creditRetry.status": {
    experimental_description: "Read the bounded Codex workspace-member credit retry policy and last scheduling decision for a thread.",
    input: z.object({ threadId: z.string().min(1) }).strict(),
    output: z.object({ enabled: z.boolean(), delaysMinutes: z.array(z.number()), last: diagnosticSchema.nullable() }),
  },
});

const clamp01 = (x: number) => Math.max(0, Math.min(x, 1));

function formatUtcHm(ms: number): string {
  const date = new Date(ms);
  return String(date.getUTCHours()).padStart(2, "0") + ":" + String(date.getUTCMinutes()).padStart(2, "0");
}

function parseBlockedUntilMs(raw: unknown): number | null {
  const value = typeof raw === "number"
    ? raw
    : (raw && typeof raw === "object" && "blockedUntilMs" in raw ? (raw as { blockedUntilMs: unknown }).blockedUntilMs : null);
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

async function withTimeout<T>(budgetMs: number, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort(new Error("timeout"));
      reject(new Error("timeout"));
    }, budgetMs);
  });
  try {
    const work = fn(controller.signal);
    work.catch(() => {});
    return await Promise.race([work, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function blockedWindowResetAtMs(rateLimits: PluginTurnFailedEvent["rateLimits"] | undefined): number | null {
  const windows = rateLimits?.windows;
  if (!Array.isArray(windows) || windows.length === 0) return null;
  const blocked = windows.filter(window => window.status === "blocked");
  const candidates = blocked.length > 0 ? blocked : windows;
  let max: number | null = null;
  for (const window of candidates) {
    const resetsAtMs = window.resetsAtMs;
    if (typeof resetsAtMs === "number" && Number.isFinite(resetsAtMs) && resetsAtMs > 0) {
      max = max === null ? resetsAtMs : Math.max(max, resetsAtMs);
    }
  }
  return max;
}

export function isWorkspaceCreditFailure(event: PluginTurnFailedEvent): boolean {
  const rateLimits = event.rateLimits;
  if (event.errorInfo?.category !== "rate-limit") return false;
  if (!rateLimits || rateLimits.providerId !== "codex" || rateLimits.status !== "blocked" || rateLimits.kind !== "credits") {
    return false;
  }
  if (rateLimits.reachedReason === "workspace_member_credits_depleted") return true;
  return typeof rateLimits.reachedReason === "string"
    && rateLimits.reachedReason.includes("credits_depleted")
    && blockedWindowResetAtMs(rateLimits) !== null;
}

export function creditRetryAt(attemptNumber: number, now: number, random: number): number | null {
  if (!Number.isInteger(attemptNumber) || attemptNumber < 1 || attemptNumber > DELAYS_MINUTES.length) return null;
  return now + DELAYS_MINUTES[attemptNumber - 1]! * 60_000 + Math.floor(clamp01(random) * 30_000);
}

/** BB 0.52.1 queue compatibility: later scheduled drafts and passive waiting rows do not block a head-of-queue retry. */
type RetryQueue = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["queue"]["list"]>>;
function rowBlocksRetry(row: RetryQueue[number], retryAt: number): boolean {
  const waitKind: string | undefined = row.waitingOn ? (row.waitingOn as { kind?: string }).kind : undefined;
  if (row.payload.kind === "retry") {
    return row.state !== "failed_exhausted" && waitKind !== "superseded";
  }
  if (row.payload.kind !== "inline" || row.groupWithNext) return true;
  if (waitKind !== undefined && BLOCKING_WAIT_KINDS.has(waitKind)) return true;
  if (BLOCKING_STATES.has(row.state)) return true;
  if (row.state === "scheduled" && (waitKind === "time" || waitKind === "plugin")
      && typeof row.sendAt === "number" && Number.isFinite(row.sendAt) && row.sendAt > retryAt) {
    return false;
  }
  if (row.state === "waiting" && waitKind !== undefined && NON_BLOCKING_WAITING_KINDS.has(waitKind)) {
    return false;
  }
  return true;
}

export function queueBlocksRetry(queue: Readonly<RetryQueue>, retryAt: number): boolean {
  return queue.some(row => rowBlocksRetry(row, retryAt));
}

export function registerCreditRetry(bb: BbPluginApi) {
  let disposed = false;
  const inFlight = new Set<string>();
  const retryingThreads = new Set<string>();
  const windowCache = new Map<string, number | null>();
  const windowVersion = new Map<string, number>();
  const stateKey = (threadId: string) => "credit-retry:" + threadId;
  const windowKey = (hostKey: string) => "codex-window:" + hostKey;
  const hooks = bb.experimental_hooks as Partial<BbPluginApi["experimental_hooks"]> | undefined;

  const bumpVersion = (hostKey: string): number => {
    const next = (windowVersion.get(hostKey) ?? 0) + 1;
    windowVersion.set(hostKey, next);
    return next;
  };

  const resolveHostKeyFromThread = async (thread: { environmentId: string | null }): Promise<string> => {
    if (!thread.environmentId) return "default";
    try {
      const env = await bb.sdk.environments?.get?.({ environmentId: thread.environmentId });
      return env?.hostId ?? "default";
    } catch {
      return "default";
    }
  };

  const clearClosedWindow = async (hostKey: string): Promise<void> => {
    if (disposed) return;
    bumpVersion(hostKey);
    windowCache.set(hostKey, null);
    try {
      if (!disposed) await bb.storage.kv.delete(windowKey(hostKey));
    } catch (error) {
      if (!disposed) bb.log.warn("Codex window could not be cleared for " + hostKey + ": " + String(error));
    }
  };

  const recordClosedWindow = async (hostKey: string, resetsAtMs: number, now: number): Promise<void> => {
    if (disposed || !Number.isFinite(resetsAtMs) || resetsAtMs <= now) return;
    let prev = windowCache.get(hostKey) ?? null;
    if (!windowCache.has(hostKey)) {
      const verBefore = windowVersion.get(hostKey) ?? 0;
      try {
        const raw = await bb.storage.kv.get<unknown>(windowKey(hostKey));
        prev = (windowVersion.get(hostKey) ?? 0) === verBefore
          ? parseBlockedUntilMs(raw)
          : (windowCache.get(hostKey) ?? null);
      } catch (error) {
        if (!disposed) bb.log.warn("Codex window could not be read for " + hostKey + ": " + String(error));
        prev = windowCache.get(hostKey) ?? null;
      }
    }
    if (disposed) return;
    const currentMem = windowCache.get(hostKey) ?? null;
    const next = Math.max(prev ?? 0, currentMem ?? 0, resetsAtMs);
    const ver = bumpVersion(hostKey);
    windowCache.set(hostKey, next);
    try {
      if (!disposed && windowVersion.get(hostKey) === ver) {
        await bb.storage.kv.set(windowKey(hostKey), { blockedUntilMs: next });
      }
    } catch (error) {
      if (!disposed) bb.log.warn("Codex window could not be saved for " + hostKey + ": " + String(error));
    }
  };

  const readClosedWindow = async (hostKey: string, now: number): Promise<number | null> => {
    if (windowCache.has(hostKey)) {
      const cached = windowCache.get(hostKey) ?? null;
      if (cached !== null && cached <= now) {
        void clearClosedWindow(hostKey);
        return null;
      }
      return cached;
    }
    const verBefore = windowVersion.get(hostKey) ?? 0;
    const raw = await bb.storage.kv.get<unknown>(windowKey(hostKey));
    if ((windowVersion.get(hostKey) ?? 0) !== verBefore) {
      const latest = windowCache.get(hostKey) ?? null;
      if (latest !== null && latest <= now) {
        void clearClosedWindow(hostKey);
        return null;
      }
      return latest;
    }
    const loaded = parseBlockedUntilMs(raw);
    if (loaded !== null && loaded <= now) {
      bumpVersion(hostKey);
      windowCache.set(hostKey, null);
      if (!disposed) {
        void bb.storage.kv.delete(windowKey(hostKey)).catch(error => {
          if (!disposed) bb.log.warn("Codex window could not be cleared for " + hostKey + ": " + String(error));
        });
      }
      return null;
    }
    windowCache.set(hostKey, loaded);
    return loaded;
  };

  const isPoolRouted = async (threadId: string, requestId: string, signal: AbortSignal): Promise<boolean> => {
    const sources = await bb.sdk.plugins.experimental_discoverRpc({ method: availabilityMethod, signal });
    for (const source of sources) {
      if (signal.aborted) throw new Error("aborted");
      const availability = await bb.sdk.plugins.callRpc({
        pluginId: source.pluginId,
        method: availabilityMethod,
        input: { threadId, requestId },
        outputSchema: availabilitySchema,
        signal,
      });
      if (availability.kind !== "not-routed") return true;
    }
    return false;
  };

  const readMaximumWaitMs = async (): Promise<number | null> => {
    try {
      if (typeof bb.sdk.plugins.getSettings !== "function") return null;
      const settings = await bb.sdk.plugins.getSettings({ pluginId: "provider-retry" });
      const raw = settings?.values?.maximumWait ?? settings?.schema?.maximumWait?.default;
      if (typeof raw !== "string") return null;
      return Object.prototype.hasOwnProperty.call(MAXIMUM_WAIT_MS, raw) ? MAXIMUM_WAIT_MS[raw]! : null;
    } catch {
      return null;
    }
  };

  bb.onDispose(() => { disposed = true; });
  bb.rpc.register(creditRetryContract, {
    "creditRetry.status": async ({ threadId }) => ({
      enabled: !disposed, delaysMinutes: [...DELAYS_MINUTES],
      last: (await bb.storage.kv.get<SavedState>(stateKey(threadId)))?.last ?? null,
    }),
  });

  if (typeof hooks?.on === "function") {
    hooks.on("message.dispatch", async ctx => {
      try {
        if (disposed) return { action: "proceed" };
        if (ctx.requestedExecution.providerId !== "codex") return { action: "proceed" };
        if (ctx.attempt !== "start-turn") return { action: "proceed" };
        if (ctx.queuedMessages.some(message => message.payload.kind === "retry")) return { action: "proceed" };
        if (retryingThreads.has(ctx.thread.id) && ctx.initiator === "system" && ctx.queuedMessages.length === 0) {
          return { action: "proceed" };
        }

        const hostKey = ctx.environment?.hostId ?? ctx.host?.id ?? "default";
        const now = Date.now();
        if (windowCache.has(hostKey)) {
          const cached = windowCache.get(hostKey) ?? null;
          if (cached === null) return { action: "proceed" };
          if (cached <= now) {
            void clearClosedWindow(hostKey);
            return { action: "proceed" };
          }
        }

        return await withTimeout(HOOK_BUDGET_MS, async signal => {
          const blockedUntilMs = await readClosedWindow(hostKey, now);
          if (blockedUntilMs === null || blockedUntilMs <= now) {
            return { action: "proceed" as const };
          }
          const routed = await isPoolRouted(ctx.thread.id, DISPATCH_AVAILABILITY_REQUEST_ID, signal);
          if (routed || disposed) {
            return { action: "proceed" as const };
          }
          return {
            action: "wait" as const,
            reason: "Лимит окна Codex до " + formatUtcHm(blockedUntilMs) + " UTC",
            sendAt: blockedUntilMs + 45_000 + Math.floor(clamp01(Math.random()) * 15_000),
          };
        });
      } catch {
        return { action: "proceed" };
      }
    });
  }

  bb.events.on("thread.idle", async event => {
    try {
      if (disposed) return;
      if (event.thread.providerId !== "codex") return;
      if (typeof event.lastAssistantText !== "string" || event.lastAssistantText.trim().length === 0) return;

      const hostKey = await resolveHostKeyFromThread(event.thread);
      if (disposed) return;
      const now = Date.now();
      const blockedUntilMs = await readClosedWindow(hostKey, now);
      if (disposed || blockedUntilMs === null || now >= blockedUntilMs) return;

      let routed: boolean;
      try {
        routed = await withTimeout(5_000, signal =>
          isPoolRouted(event.thread.id, IDLE_AVAILABILITY_REQUEST_ID, signal),
        );
      } catch {
        return;
      }
      if (disposed || routed) return;

      const current = windowCache.get(hostKey) ?? null;
      if (current === null || Date.now() >= current) return;
      await clearClosedWindow(hostKey);
      if (disposed) return;

      if (typeof hooks?.recheck === "function") {
        try {
          await hooks.recheck("message.dispatch");
        } catch (error) {
          if (!disposed) bb.log.warn("Codex window recheck failed for " + hostKey + ": " + String(error));
        }
      }
    } catch (error) {
      if (!disposed) bb.log.warn("Codex idle window check failed for " + event.thread.id + ": " + String(error));
    }
  });

  bb.events.on("turn.failed", async event => {
    if (disposed || !isWorkspaceCreditFailure(event) || inFlight.has(event.threadId)) return;
    inFlight.add(event.threadId);
    let saved: SavedState | undefined;
    let stateLoaded = false;
    let queueCommitted = false;
    const key = stateKey(event.threadId);
    const token = event.requestId + ":" + event.attemptNumber;
    const record = async (outcome: Diagnostic["outcome"], reason: string, sendAt: number | null = null) => {
      if (disposed) return;
      await bb.storage.kv.set(key, {
        seen: outcome === "scheduled" ? [...(saved?.seen ?? []), token].slice(-32) : saved?.seen ?? [],
        last: { requestId: event.requestId, attemptNumber: event.attemptNumber, recordedAt: Date.now(), outcome, reason, sendAt },
      } satisfies SavedState);
      if (outcome === "declined") bb.log.info("Codex retry skipped for " + event.threadId + ": " + reason);
    };
    try {
      saved = await bb.storage.kv.get<SavedState>(key);
      stateLoaded = true;
      if (saved?.seen.includes(token)) return; // Cancellation/reload must not resurrect this attempt.

      // The builtin owns every routed request. Never bypass a pool's authentication/availability.
      let routed: boolean;
      try {
        routed = await isPoolRouted(event.threadId, event.requestId, AbortSignal.timeout(5_000));
      } catch {
        await record("declined", "availability-error");
        return;
      }
      if (routed) {
        await record("declined", "pool-owned");
        return;
      }

      const now = Date.now();
      const resetsAtMs = blockedWindowResetAtMs(event.rateLimits);
      if (resetsAtMs !== null && resetsAtMs > now) {
        let hostKey = "default";
        try {
          const thread = await bb.sdk.threads.get({ threadId: event.threadId });
          hostKey = await resolveHostKeyFromThread(thread);
        } catch {
          hostKey = "default";
        }
        await recordClosedWindow(hostKey, resetsAtMs, now);
      }

      if (!Number.isInteger(event.attemptNumber) || event.attemptNumber < 1 || event.attemptNumber > DELAYS_MINUTES.length) {
        await record("declined", "attempts-exhausted");
        return;
      }

      let sendAt: number;
      let diagnosticReason: string;
      let queueReason: string;
      if (resetsAtMs !== null && resetsAtMs > now) {
        const maxWaitMs = await readMaximumWaitMs();
        if (maxWaitMs !== null && resetsAtMs - now > maxWaitMs) {
          await record("declined", "beyond-maximum-wait");
          return;
        }
        sendAt = Math.max(resetsAtMs, now) + 15_000 + Math.floor(clamp01(Math.random()) * 30_000);
        diagnosticReason = "subscription-window-reset";
        queueReason = WINDOW_RESET_REASON;
      } else {
        const fallbackAt = creditRetryAt(event.attemptNumber, now, Math.random());
        if (fallbackAt === null) {
          await record("declined", "attempts-exhausted");
          return;
        }
        sendAt = fallbackAt;
        diagnosticReason = "workspace-member-credits";
        queueReason = CREDIT_FALLBACK_REASON;
      }

      const eligible = async () => {
        const thread = await bb.sdk.threads.get({ threadId: event.threadId });
        if (thread.providerId !== "codex" || thread.status !== "error" || thread.archivedAt !== null || thread.deletedAt !== null) {
          await record("declined", "thread-no-longer-eligible"); return false;
        }
        if (queueBlocksRetry(await bb.sdk.threads.queue.list({ threadId: event.threadId }), sendAt)) {
          await record("declined", "queue-takes-precedence"); return false;
        }
        return true;
      };
      if (!await eligible() || !await eligible()) {
        return;
      }
      if (disposed) return;
      // Core validates the failed request again and atomically enforces one live retry in its chain.
      retryingThreads.add(event.threadId);
      try {
        await bb.sdk.threads.retry({
          threadId: event.threadId, turnRequestId: event.requestId, sendAt,
          reason: queueReason,
        });
      } finally {
        retryingThreads.delete(event.threadId);
      }
      queueCommitted = true;
      if (!disposed) bb.log.info("Codex retry queued for " + event.threadId + " at " + new Date(sendAt).toISOString());
      await record("scheduled", diagnosticReason, sendAt);
    } catch (error) {
      if (!disposed) {
        if (stateLoaded && !queueCommitted) {
          try { await record("declined", "scheduling-error"); } catch { /* Storage may be the original failure. Keep the log below. */ }
        }
        bb.log.warn((queueCommitted ? "Codex retry queued but diagnostic could not be saved for " : "Codex retry could not be queued for ") + event.threadId + ": " + String(error));
      }
    } finally {
      inFlight.delete(event.threadId);
    }
  });
}

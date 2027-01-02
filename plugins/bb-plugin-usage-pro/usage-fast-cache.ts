import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { providerUsageRpcContract } from "./dist/provider-usage-base.js";

export const SWR_FAST_BUDGET_MS = 2_500;
export const SWR_MAX_STALE_MS = 30 * 60_000;
export const KV_SNAPSHOT_KEY = "usage-snapshot:v1";

export interface GetUsageInput {
  force: boolean;
  machineIds: string[] | null;
  providerId: string | null;
  maxAgeMs: number;
}

export interface GetUsageMachineProvider {
  providerId: string;
  [key: string]: unknown;
}

export interface GetUsageMachine {
  id: string;
  providers: GetUsageMachineProvider[];
  [key: string]: unknown;
}

export interface GetUsageSnapshot {
  machines: GetUsageMachine[];
}

export type GetUsageHandler = (
  input: GetUsageInput,
  ctx?: unknown,
) => Promise<GetUsageSnapshot>;

export type SnapshotValidationResult =
  | { success: true; data: GetUsageSnapshot }
  | { success: false; error?: unknown };

export type UsageSnapshotValidator = (raw: unknown) => SnapshotValidationResult;

export interface UsageFastCacheOptions {
  storageKv?: Pick<BbPluginApi["storage"]["kv"], "get" | "set"> | null;
  log?: Partial<Pick<BbPluginApi["log"], "debug" | "info" | "warn" | "error">> | null;
  fastBudgetMs?: number;
  maxStaleMs?: number;
  now?: () => number;
  validateSnapshot?: UsageSnapshotValidator;
}

interface CachedEntry {
  savedAtMs: number;
  snapshot: GetUsageSnapshot;
  seq: number;
}

const TIMEOUT_SENTINEL = Symbol("usage-swr-budget-timeout");

function defaultValidateSnapshot(raw: unknown): SnapshotValidationResult {
  const outputSchema = (
    providerUsageRpcContract as {
      getUsage?: {
        output?: {
          safeParse?: (v: unknown) => SnapshotValidationResult;
        };
      };
    }
  )?.getUsage?.output;

  if (outputSchema && typeof outputSchema.safeParse === "function") {
    return outputSchema.safeParse(raw);
  }
  if (
    raw !== null &&
    typeof raw === "object" &&
    Array.isArray((raw as { machines?: unknown }).machines)
  ) {
    return { success: true, data: raw as GetUsageSnapshot };
  }
  return { success: false };
}

export function normalizeUsageScopeKey(
  input: Pick<GetUsageInput, "machineIds" | "providerId">,
): string {
  const machinesPart =
    input.machineIds === null
      ? "*"
      : [...new Set(input.machineIds)].sort().join(",");
  const providerPart = input.providerId ?? "*";
  return `${machinesPart}|${providerPart}`;
}

function fullSnapshotCoversScope(
  snapshot: GetUsageSnapshot,
  input: Pick<GetUsageInput, "machineIds" | "providerId">,
): boolean {
  const machines = snapshot.machines;
  if (!Array.isArray(machines) || machines.length === 0) return false;

  let scopedMachines = machines;
  if (input.machineIds !== null) {
    const byId = new Map<string, GetUsageMachine>();
    for (const machine of machines) {
      byId.set(machine.id, machine);
    }
    const matched: GetUsageMachine[] = [];
    for (const id of input.machineIds) {
      const found = byId.get(id);
      if (!found) return false;
      matched.push(found);
    }
    scopedMachines = matched;
  }

  if (input.providerId !== null) {
    const hasProvider = scopedMachines.some(
      (machine) =>
        Array.isArray(machine.providers) &&
        machine.providers.some((provider) => provider.providerId === input.providerId),
    );
    if (!hasProvider) return false;
  }

  return true;
}

function formatErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function wrapGetUsageWithFastCache(
  baseGetUsage: GetUsageHandler,
  options: UsageFastCacheOptions = {},
): GetUsageHandler {
  const storageKv = options.storageKv ?? null;
  const log = options.log ?? null;
  const fastBudgetMs = options.fastBudgetMs ?? SWR_FAST_BUDGET_MS;
  const maxStaleMs = options.maxStaleMs ?? SWR_MAX_STALE_MS;
  const now = options.now ?? (() => Date.now());
  const validateSnapshot = options.validateSnapshot ?? defaultValidateSnapshot;

  const scopeCache = new Map<string, CachedEntry>();
  const scopeLastSeq = new Map<string, number>();
  const inFlight = new Map<string, Promise<GetUsageSnapshot>>();
  let nextRequestSeq = 0;
  let lastAppliedFullSeq = 0;
  let fullSnapshot: CachedEntry | null = null;
  let kvLoaded = false;
  let kvLoadPromise: Promise<CachedEntry | null> | null = null;

  const isFreshEnough = (entry: CachedEntry | null | undefined): entry is CachedEntry =>
    entry !== null &&
    entry !== undefined &&
    Number.isFinite(entry.savedAtMs) &&
    entry.savedAtMs >= 0 &&
    Array.isArray(entry.snapshot?.machines) &&
    entry.snapshot.machines.length > 0 &&
    now() - entry.savedAtMs <= maxStaleMs;

  const persistFullToKv = (entry: CachedEntry): void => {
    if (!storageKv || typeof storageKv.set !== "function") return;
    try {
      Promise.resolve(
        storageKv.set(KV_SNAPSHOT_KEY, {
          savedAtMs: entry.savedAtMs,
          snapshot: entry.snapshot,
        }),
      ).catch((err) => {
        log?.warn?.(
          `usage-fast-cache: failed to write KV snapshot (${KV_SNAPSHOT_KEY}): ${formatErrorMessage(err)}`,
        );
      });
    } catch (err) {
      log?.warn?.(
        `usage-fast-cache: failed to write KV snapshot (${KV_SNAPSHOT_KEY}): ${formatErrorMessage(err)}`,
      );
    }
  };

  const recordSnapshot = (
    input: GetUsageInput,
    scopeKey: string,
    snapshot: GetUsageSnapshot,
    seq: number,
  ): void => {
    if (!snapshot || !Array.isArray(snapshot.machines) || snapshot.machines.length === 0) {
      return;
    }
    const entry: CachedEntry = { savedAtMs: now(), snapshot, seq };
    const prevScopeSeq = scopeLastSeq.get(scopeKey) ?? 0;
    if (seq >= prevScopeSeq) {
      scopeCache.set(scopeKey, entry);
      scopeLastSeq.set(scopeKey, seq);
    }
    if (input.machineIds === null && input.providerId === null) {
      if (seq >= lastAppliedFullSeq) {
        fullSnapshot = entry;
        lastAppliedFullSeq = seq;
        kvLoaded = true;
        persistFullToKv(entry);
      }
    }
  };

  const loadFullSnapshotOnce = async (): Promise<CachedEntry | null> => {
    if (fullSnapshot !== null) {
      return isFreshEnough(fullSnapshot) ? fullSnapshot : null;
    }
    if (kvLoaded || !storageKv || typeof storageKv.get !== "function") {
      return null;
    }
    if (kvLoadPromise === null) {
      kvLoadPromise = (async (): Promise<CachedEntry | null> => {
        try {
          const raw = await storageKv.get<unknown>(KV_SNAPSHOT_KEY);
          kvLoaded = true;
          if (raw === undefined || raw === null) return null;
          if (typeof raw !== "object") {
            log?.warn?.(
              `usage-fast-cache: ignoring malformed KV snapshot (${KV_SNAPSHOT_KEY}): expected object`,
            );
            return null;
          }
          const savedAtMs = Reflect.get(raw, "savedAtMs");
          const rawSnapshot = Reflect.get(raw, "snapshot");
          if (
            typeof savedAtMs !== "number" ||
            !Number.isFinite(savedAtMs) ||
            savedAtMs < 0
          ) {
            log?.warn?.(
              `usage-fast-cache: ignoring malformed KV snapshot (${KV_SNAPSHOT_KEY}): invalid savedAtMs`,
            );
            return null;
          }
          const parsed = validateSnapshot(rawSnapshot);
          if (!parsed.success) {
            log?.warn?.(
              `usage-fast-cache: ignoring invalid KV snapshot (${KV_SNAPSHOT_KEY}): schema validation failed`,
            );
            return null;
          }
          if (!Array.isArray(parsed.data.machines) || parsed.data.machines.length === 0) {
            return null;
          }
          if (now() - savedAtMs > maxStaleMs) {
            return null;
          }
          const entry: CachedEntry = { savedAtMs, snapshot: parsed.data, seq: 0 };
          const currentFull = fullSnapshot as CachedEntry | null;
          if (
            lastAppliedFullSeq === 0 &&
            (currentFull === null || currentFull.savedAtMs < entry.savedAtMs)
          ) {
            fullSnapshot = entry;
          }
          return isFreshEnough(fullSnapshot) ? fullSnapshot : null;
        } catch (err) {
          kvLoaded = true;
          log?.warn?.(
            `usage-fast-cache: failed to read KV snapshot (${KV_SNAPSHOT_KEY}): ${formatErrorMessage(err)}`,
          );
          return null;
        } finally {
          kvLoadPromise = null;
        }
      })();
    }
    return kvLoadPromise;
  };

  return async function getUsageWithFastCache(
    input: GetUsageInput,
    ctx?: unknown,
  ): Promise<GetUsageSnapshot> {
    const scopeKey = normalizeUsageScopeKey(input);

    if (input.force) {
      const requestSeq = ++nextRequestSeq;
      const snapshot = await baseGetUsage(input, ctx);
      recordSnapshot(input, scopeKey, snapshot, requestSeq);
      return snapshot;
    }

    let livePromise = inFlight.get(scopeKey);
    if (!livePromise) {
      const requestSeq = ++nextRequestSeq;
      let settled = false;
      let created!: Promise<GetUsageSnapshot>;
      created = (async () => {
        try {
          const snapshot = await baseGetUsage(input, ctx);
          recordSnapshot(input, scopeKey, snapshot, requestSeq);
          return snapshot;
        } finally {
          settled = true;
          if (inFlight.get(scopeKey) === created) {
            inFlight.delete(scopeKey);
          }
        }
      })();
      // Prevent UnhandledPromiseRejection if SWR budget elapses before background failure.
      created.catch(() => {});
      if (!settled) {
        inFlight.set(scopeKey, created);
      }
      livePromise = created;
    }

    let fallback: CachedEntry | null = null;
    const exactCached = scopeCache.get(scopeKey);
    if (isFreshEnough(exactCached)) {
      fallback = exactCached;
      if (
        isFreshEnough(fullSnapshot) &&
        fullSnapshot.seq > exactCached.seq &&
        fullSnapshotCoversScope(fullSnapshot.snapshot, input)
      ) {
        fallback = fullSnapshot;
      }
    } else {
      const fullCached = await loadFullSnapshotOnce();
      if (isFreshEnough(fullCached) && fullSnapshotCoversScope(fullCached.snapshot, input)) {
        fallback = fullCached;
      }
    }

    if (fallback === null) {
      return await livePromise;
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<typeof TIMEOUT_SENTINEL>((resolve) => {
      timer = setTimeout(() => resolve(TIMEOUT_SENTINEL), fastBudgetMs);
    });

    try {
      const winner = await Promise.race([livePromise, timeoutPromise]);
      if (winner === TIMEOUT_SENTINEL) {
        log?.warn?.(
          `usage-fast-cache: getUsage exceeded ${fastBudgetMs}ms SWR budget for scope "${scopeKey}"; returning cached snapshot`,
        );
        livePromise.catch((err) => {
          log?.warn?.(
            `usage-fast-cache: background getUsage failed for scope "${scopeKey}": ${formatErrorMessage(err)}`,
          );
        });
        return fallback.snapshot;
      }
      return winner;
    } catch (err) {
      log?.warn?.(
        `usage-fast-cache: getUsage failed for scope "${scopeKey}"; returning cached snapshot: ${formatErrorMessage(err)}`,
      );
      return fallback.snapshot;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
}

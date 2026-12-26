/**
 * "Antigravity Account Pool" settings section (§8).
 * Browser-safe React component: communicates exclusively via `useRpc` (`agy-pool.v1.*`),
 * never imports Node modules, spawn helpers, or credential files.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import {
  AgyAccountRow,
  formatThresholdPercent,
  parseThresholdPercent,
  percentToThreshold,
  thresholdDraftUnchanged,
  type ClearCooldownGroup,
} from "./AgyAccountRow.tsx";
import type {
  AccountView,
  AgyPoolRpcContract,
  HostInfo,
  PoolError,
  PoolResult,
  PoolSelection,
  PoolStatus,
  RefreshJob,
} from "./pool-contracts.ts";

const STRATEGY_OPTIONS: ReadonlyArray<{ value: PoolSelection; label: string }> = [
  { value: "lru", label: "LRU (least recently used in the highest free tier, default)" },
  { value: "stay", label: "Stay (keep current until limit/cooldown)" },
  { value: "first", label: "First (always pick the first free position)" },
  { value: "spread", label: "Spread (balance turns & quota rate)" },
  { value: "expiring-first", label: "Expiring first (soonest reset)" },
];

const STATUS_REFRESH_INTERVAL_MS = 15_000;
const TIMER_TICK_INTERVAL_MS = 1_000;
const REFRESH_JOB_POLL_INTERVAL_MS = 1_000;
function formatRefreshNotice(job: RefreshJob): string {
  const failed = job.accounts.filter((a) => a.status === "failed");
  const updated = job.accounts.filter((a) => a.status === "updated" || a.status === "partial");
  const skipped = job.accounts.filter((a) => a.status === "skipped");
  if (job.status === "running") {
    const doneCount = job.accounts.filter((a) => a.status !== "pending").length;
    return `Refreshing usage (${doneCount}/${job.accounts.length})...`;
  }
  if (failed.length > 0 && updated.length === 0) {
    return `Refresh finished with failures (${failed.map((a) => `${a.label}: ${a.reason ?? "FAILED"}`).join(", ")}).`;
  }
  if (failed.length > 0) {
    return `Refresh updated ${updated.length}, skipped ${skipped.length}, failed ${failed.length}.`;
  }
  return `Refresh completed (${updated.length} updated, ${skipped.length} skipped).`;
}

/** Drafts keyed by account label. A Map: labels such as `constructor` or `__proto__` are valid. */
type LabelMap<T> = ReadonlyMap<string, T>;

function withEntry<T>(map: LabelMap<T>, label: string, value: T): LabelMap<T> {
  return new Map(map).set(label, value);
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : "Request failed.";
}

/**
 * "How the pool picks an account": the meaning of every control, in the words of
 * README "Account pool v2" and spec §5 / appendix A. Collapsed by default.
 */
function PoolHelp({ poolThreshold }: { poolThreshold: number | null }) {
  return (
    <details className="rounded-md border border-border bg-muted/20 px-3 py-2 text-[11px] text-muted-foreground">
      <summary className="cursor-pointer font-medium text-foreground">
        How the pool picks an account
      </summary>
      <ul className="mt-2 flex list-disc flex-col gap-1 pl-4 leading-relaxed">
        <li>
          <span className="font-medium text-foreground">Tier</span> — a higher tier is used first. A
          lower tier is reserve: it gets a new thread only when every account of a higher tier is
          cooling down for that model&apos;s quota group.
        </li>
        <li>
          <span className="font-medium text-foreground">Order</span> — the position inside a tier, 1
          is first. With strategy First the first free position wins; Stay keeps the current account
          and then moves on by position; with LRU, Spread and Expiring first the order only breaks
          ties.
        </li>
        <li>
          <span className="font-medium text-foreground">Enabled</span> — off means the pool never
          picks the account. It keeps its order and tier.
        </li>
        <li>
          <span className="font-medium text-foreground">Strategy</span> — how the account is picked
          inside the tier; each option is described in the list.
        </li>
        <li>
          <span className="font-medium text-foreground">Switch at</span> — the account&apos;s switch
          threshold, in % of a quota window used (100 switches only at the limit). It is a soft
          preference for new threads inside the tier, not a ban: an account whose 5h or 7d window of
          the needed group is used at or above it gives new threads to a same-tier account with
          headroom. When every free account of the tier is at or above its threshold they keep
          working, and a lower tier stays reserve. One value covers both groups (Gemini and Claude
          3P) and both windows (5h and 7d). Rows marked default use the pool threshold
          {poolThreshold !== null ? ` (Pool default: ${formatThresholdPercent(poolThreshold)} % used)` : ""};
          change it with{" "}
          <code className="break-all font-mono">
            bb provider-agy-pool config set switchThreshold &lt;0..1&gt;
          </code>
          .
        </li>
        <li>
          <span className="font-medium text-foreground">Refresh usage / Refresh quota</span> —
          re-reads /usage now, for all accounts or for this one.
        </li>
        <li>
          <span className="font-medium text-foreground">Clear cooldown</span> — forgets the recorded
          limit for the chosen group (Gemini, Claude (3P) or all groups), so the account is tried
          again.
        </li>
        <li>
          Gemini and Claude (3P) quotas are separate: a cooling Claude quota does not stop the same
          account from serving Gemini.
        </li>
      </ul>
    </details>
  );
}

export function AgyAccountPoolSection() {
  const rpc = useRpc<AgyPoolRpcContract>();
  const [hosts, setHosts] = useState<HostInfo[]>([]);
  const [selectedHostId, setSelectedHostId] = useState<string | undefined>(undefined);
  // The last status together with the machine selection it was requested for.
  const [loaded, setLoaded] = useState<{ selection: number; status: PoolStatus } | null>(null);
  const [loading, setLoading] = useState(true);
  const [hostError, setHostError] = useState<PoolError | null>(null);
  const [actionError, setActionError] = useState<{ scope: string; message: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  // §8 «Save порога»: a label is present from the first edit of its field until a
  // successful Save, Use default, a machine change or the account's disappearance.
  const [thresholdDrafts, setThresholdDrafts] = useState<LabelMap<string>>(() => new Map());
  const [positionDrafts, setPositionDrafts] = useState<LabelMap<string>>(() => new Map());
  const [tierDrafts, setTierDrafts] = useState<LabelMap<string>>(() => new Map());
  const [clearGroups, setClearGroups] = useState<LabelMap<ClearCooldownGroup>>(() => new Map());
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  const mountedRef = useRef(true);
  const pendingRef = useRef<string | null>(null);
  /**
   * The current machine selection. `id` grows on every change, so an answer
   * requested for an earlier selection is dropped even after A -> B -> A.
   */
  const selectionRef = useRef<{ id: number; hostId: string | undefined }>({ id: 0, hostId: undefined });
  const rpcRef = useRef(rpc);
  const syncedPositionsRef = useRef<LabelMap<string> | null>(null);
  const syncedTiersRef = useRef<LabelMap<string> | null>(null);

  pendingRef.current = pendingKey;
  rpcRef.current = rpc;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  /** True while `selection` is still the selected machine; answers for any other one are dropped. */
  const isCurrent = useCallback(
    (selection: number) => mountedRef.current && selectionRef.current.id === selection,
    [],
  );

  /** Starts a new machine selection: nothing of the previous machine stays usable (§8). */
  const selectHost = useCallback((hostId: string | undefined) => {
    selectionRef.current = { id: selectionRef.current.id + 1, hostId };
    pendingRef.current = null;
    syncedPositionsRef.current = null;
    syncedTiersRef.current = null;
    setSelectedHostId(hostId);
    setLoaded(null);
    setPendingKey(null);
    setHostError(null);
    setActionError(null);
    setNotice(null);
    setThresholdDrafts(new Map());
    setPositionDrafts(new Map());
    setTierDrafts(new Map());
    setClearGroups(new Map());
  }, []);

  const syncDraftsFromStatus = useCallback(
    (next: PoolStatus, opts: { preserveDirty?: boolean } = {}) => {
      const preserveDirty = opts.preserveDirty === true;
      // §8 «Save порога»: no status read replaces an entered threshold text; only
      // the drafts of accounts that are gone are dropped.
      const labels = new Set(next.accounts.map((acc) => acc.label));
      setThresholdDrafts((cur) => new Map([...cur].filter(([label]) => labels.has(label))));

      const syncRowDrafts = (
        syncedRef: { current: LabelMap<string> | null },
        setDrafts: (update: (cur: LabelMap<string>) => LabelMap<string>) => void,
        valueOf: (acc: AccountView) => number,
      ) => {
        const prevSynced = syncedRef.current;
        const nextValues = new Map(next.accounts.map((acc) => [acc.label, String(valueOf(acc))]));
        if (!preserveDirty || prevSynced === null) {
          setDrafts(() => nextValues);
        } else {
          setDrafts((cur) => {
            const merged = new Map<string, string>();
            for (const [label, nextVal] of nextValues) {
              const curVal = cur.get(label);
              const prevVal = prevSynced.get(label);
              merged.set(
                label,
                curVal === undefined || prevVal === undefined || curVal === prevVal ? nextVal : curVal,
              );
            }
            return merged;
          });
        }
        syncedRef.current = nextValues;
      };
      syncRowDrafts(syncedPositionsRef, setPositionDrafts, (acc) => acc.position);
      syncRowDrafts(syncedTiersRef, setTierDrafts, (acc) => acc.tier);
    },
    [],
  );

  /** Reads the status of the selected machine; without a selected machine nothing is sent (§8). */
  const loadStatus = useCallback(
    async (opts: { quiet?: boolean; preserveDirty?: boolean } = {}) => {
      const { id: selection, hostId } = selectionRef.current;
      if (hostId === undefined) return;
      if (!opts.quiet) setLoading(true);
      try {
        const res = await rpcRef.current.call("agy-pool.v1.status", { hostId });
        if (!isCurrent(selection)) return;
        if (!res.ok) {
          setHostError(res.error);
          if (!opts.quiet) setLoaded(null);
          return;
        }
        setHostError(null);
        setLoaded({ selection, status: res.value });
        syncDraftsFromStatus(res.value, {
          preserveDirty: opts.preserveDirty ?? opts.quiet === true,
        });
      } catch (err) {
        if (!isCurrent(selection)) return;
        setHostError({ code: "HOST_UNAVAILABLE", message: errorMessageOf(err) });
      } finally {
        if (isCurrent(selection) && !opts.quiet) setLoading(false);
      }
    },
    [isCurrent, syncDraftsFromStatus],
  );

  /**
   * Reads the machine list. Only this list or the user selects a machine (§8): the first
   * answer with machines selects one and loads its status. Once a machine is selected,
   * a late answer or failure is dropped, so the Host options and the selected machine
   * always come from the same answer.
   */
  const loadHosts = useCallback(
    async (opts: { quiet?: boolean } = {}) => {
      if (!opts.quiet) setLoading(true);
      const fail = (error: PoolError) => {
        if (!mountedRef.current || selectionRef.current.hostId !== undefined) return;
        setHostError(error);
        setLoading(false);
      };
      let res: PoolResult<{ hosts: HostInfo[] }>;
      try {
        res = await rpcRef.current.call("agy-pool.v1.hosts", {});
      } catch (err) {
        fail({ code: "HOST_UNAVAILABLE", message: errorMessageOf(err) });
        return;
      }
      if (!mountedRef.current) return;
      if (!res.ok) {
        fail(res.error);
        return;
      }
      if (selectionRef.current.hostId !== undefined) return;
      const list = res.value.hosts;
      setHosts(list);
      const initial = list.find((h) => h.connected) ?? list[0];
      if (initial === undefined) {
        fail({
          code: "HOST_UNAVAILABLE",
          message: "No machines found. Connect a machine to bb, then press Retry.",
        });
        return;
      }
      selectHost(initial.id);
      await loadStatus();
    },
    [loadStatus, selectHost],
  );

  useEffect(() => {
    void loadHosts();
  }, [loadHosts]);

  /** Retry and the background poll: the machine list until a machine is selected, then its status. */
  const reload = useCallback(
    (opts: { quiet?: boolean } = {}) =>
      selectionRef.current.hostId === undefined ? loadHosts(opts) : loadStatus(opts),
    [loadHosts, loadStatus],
  );

  // Client-side 1-second timer tick for live cooldowns and stale badges (no RPC/CLI calls).
  useEffect(() => {
    const id = setInterval(() => {
      setNowMs(Date.now());
    }, TIMER_TICK_INTERVAL_MS);
    (id as unknown as { unref?: () => void }).unref?.();
    return () => clearInterval(id);
  }, []);

  // Cache-only background refresh every 15 seconds while visible.
  useEffect(() => {
    const id = setInterval(() => {
      if (pendingRef.current !== null) return;
      void reload({ quiet: true });
    }, STATUS_REFRESH_INTERVAL_MS);
    (id as unknown as { unref?: () => void }).unref?.();
    return () => clearInterval(id);
  }, [reload]);

  const handleHostChange = useCallback(
    async (nextHostId: string) => {
      selectHost(nextHostId || undefined);
      await loadStatus();
    },
    [loadStatus, selectHost],
  );

  /**
   * Runs one action built from the shown status. Without a status of the selected
   * machine nothing is sent; an answer after a machine change is dropped.
   */
  const runAction = useCallback(
    async <T,>(
      key: string,
      scope: string,
      exec: () => Promise<PoolResult<T>>,
      onSuccess: (val: T) => Promise<void> | void,
    ) => {
      if (loaded === null || !isCurrent(loaded.selection) || pendingRef.current !== null) return;
      const { selection } = loaded;
      pendingRef.current = key;
      setPendingKey(key);
      setActionError(null);
      setNotice(null);
      try {
        const res = await exec();
        if (!isCurrent(selection)) return;
        if (!res.ok) {
          if (res.error.code === "STALE_REVISION") {
            setActionError({
              scope,
              message: "Pool state changed elsewhere; reloaded latest state. Please retry.",
            });
            await loadStatus({ quiet: true, preserveDirty: false });
          } else if (
            res.error.code === "HOST_UNAVAILABLE" ||
            res.error.code === "HOST_REQUIRED"
          ) {
            setHostError(res.error);
          } else {
            setActionError({ scope, message: `${res.error.code}: ${res.error.message}` });
          }
          return;
        }
        await onSuccess(res.value);
      } catch (err) {
        if (!isCurrent(selection)) return;
        setActionError({ scope, message: errorMessageOf(err) });
      } finally {
        if (isCurrent(selection)) {
          pendingRef.current = null;
          setPendingKey(null);
        }
      }
    },
    [isCurrent, loadStatus, loaded],
  );

  /** Applies a mutation's answer; `runAction` calls it only while the selection is unchanged. */
  const applyNewStatus = useCallback(
    (next: PoolStatus) => {
      setHostError(null);
      setLoaded({ selection: selectionRef.current.id, status: next });
      syncDraftsFromStatus(next);
    },
    [syncDraftsFromStatus],
  );

  // Every request below takes the machine, the revision and the exact pool
  // threshold from this one status.
  const status = loaded?.status ?? null;
  const isSatellite = status?.role === "satellite";
  const isBusy = pendingKey !== null;

  const handleStrategyChange = (strategy: PoolSelection) => {
    if (!status || isSatellite) return;
    void runAction(
      "config:strategy",
      "config",
      () =>
        rpc.call("agy-pool.v1.config.set", {
          hostId: status.hostId,
          key: "accountSelection",
          value: strategy,
          expectedRevision: status.routingRevision,
        }),
      applyNewStatus,
    );
  };

  const pollRefreshJob = useCallback(
    async (initialJob: RefreshJob, scope: string) => {
      const selection = selectionRef.current.id;
      let current = initialJob;
      setNotice(formatRefreshNotice(current));
      while (current.status === "running") {
        await new Promise((resolve) => setTimeout(resolve, REFRESH_JOB_POLL_INTERVAL_MS));
        if (!isCurrent(selection)) return;
        const pollRes = await rpcRef.current.call("agy-pool.v1.refresh.status", {
          hostId: current.hostId,
          jobId: current.jobId,
        });
        if (!isCurrent(selection)) return;
        if (!pollRes.ok) {
          setActionError({
            scope,
            message: `${pollRes.error.code}: ${pollRes.error.message}`,
          });
          break;
        }
        current = pollRes.value;
        setNotice(formatRefreshNotice(current));
      }
      await loadStatus({ quiet: true });
    },
    [isCurrent, loadStatus],
  );

  const handleRefresh = (label?: string) => {
    if (!status) return;
    const scope = label ? `account:${label}` : "config";
    const key = label ? `refresh:${label}` : "refresh:all";
    void runAction(
      key,
      scope,
      () =>
        rpc.call("agy-pool.v1.refresh", {
          hostId: status.hostId,
          ...(label !== undefined ? { label } : {}),
        }),
      async (job) => {
        await pollRefreshJob(job, scope);
      },
    );
  };

  const handleToggleEnabled = (account: AccountView) => {
    if (!status || isSatellite) return;
    void runAction(
      `enable:${account.label}`,
      `account:${account.label}`,
      () =>
        rpc.call("agy-pool.v1.account.setEnabled", {
          hostId: status.hostId,
          label: account.label,
          enabled: !account.enabled,
          expectedRevision: status.routingRevision,
        }),
      applyNewStatus,
    );
  };

  const handleSetPosition = (account: AccountView) => {
    if (!status || isSatellite) return;
    const raw = (positionDrafts.get(account.label) ?? "").trim();
    const parsed = /^\d+$/u.test(raw) ? Number(raw) : Number.NaN;
    if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > status.accounts.length) {
      setActionError({
        scope: `account:${account.label}`,
        message: `Position must be an integer between 1 and ${status.accounts.length}.`,
      });
      setPositionDrafts((prev) => withEntry(prev, account.label, String(account.position)));
      return;
    }
    if (parsed === account.position) return;
    void runAction(
      `position:${account.label}`,
      `account:${account.label}`,
      () =>
        rpc.call("agy-pool.v1.account.move", {
          hostId: status.hostId,
          label: account.label,
          position: parsed,
          expectedRevision: status.routingRevision,
        }),
      applyNewStatus,
    );
  };

  const handleSaveTier = (account: AccountView) => {
    if (!status || isSatellite) return;
    const raw = (tierDrafts.get(account.label) ?? "").trim();
    const parsed = /^\d+$/u.test(raw) ? Number(raw) : Number.NaN;
    if (!Number.isSafeInteger(parsed) || parsed < 1) {
      setActionError({
        scope: `account:${account.label}`,
        message:
          parsed === 0
            ? "Tier must be an integer >= 1. To turn the account off, use the Enabled switch."
            : "Tier must be an integer >= 1.",
      });
      setTierDrafts((prev) => withEntry(prev, account.label, String(account.tier)));
      return;
    }
    if (parsed === account.tier) return;
    void runAction(
      `tier:${account.label}`,
      `account:${account.label}`,
      () =>
        rpc.call("agy-pool.v1.account.setTier", {
          hostId: status.hostId,
          label: account.label,
          tier: parsed,
          expectedRevision: status.routingRevision,
        }),
      applyNewStatus,
    );
  };

  const clearThresholdDraft = (label: string) => {
    setThresholdDrafts((prev) => {
      const next = new Map(prev);
      next.delete(label);
      return next;
    });
  };

  /**
   * §8 «Save порога»: one rule for every row. Unchanged draft (untouched, or
   * the same number as the last shown value): a default row pins the exact pool threshold of
   * the last status, an own row sends nothing. Another number sends p / 100.
   * Empty or invalid input shows a row error without an RPC call.
   */
  const handleSaveThreshold = (account: AccountView) => {
    if (!status || isSatellite || account.localOnly) return;
    const scope = `account:${account.label}`;
    const shown = formatThresholdPercent(account.switchThreshold);
    const draft = thresholdDrafts.get(account.label) ?? shown;
    const percent = parseThresholdPercent(draft);
    if (percent === null) {
      setActionError({
        scope,
        message:
          "Switch threshold must be a percentage from 0 to 100 with at most 6 decimals, for example 98 or 98.5.",
      });
      return;
    }
    let value: number;
    if (thresholdDraftUnchanged(draft, shown)) {
      if (account.switchThresholdSource === "account") return;
      value = status.config.switchThreshold;
    } else {
      value = percentToThreshold(percent);
    }
    void runAction(
      `threshold:${account.label}`,
      scope,
      () =>
        rpc.call("agy-pool.v1.account.setSwitchThreshold", {
          hostId: status.hostId,
          label: account.label,
          switchThreshold: value,
          expectedRevision: status.routingRevision,
        }),
      (next) => {
        clearThresholdDraft(account.label);
        applyNewStatus(next);
      },
    );
  };

  const handleUseDefaultThreshold = (account: AccountView) => {
    if (!status || isSatellite || account.localOnly) return;
    void runAction(
      `threshold-default:${account.label}`,
      `account:${account.label}`,
      () =>
        rpc.call("agy-pool.v1.account.setSwitchThreshold", {
          hostId: status.hostId,
          label: account.label,
          switchThreshold: null,
          expectedRevision: status.routingRevision,
        }),
      (next) => {
        clearThresholdDraft(account.label);
        applyNewStatus(next);
      },
    );
  };

  const handleMove = (index: number, delta: -1 | 1) => {
    if (!status || isSatellite) return;
    const targetIndex = index + delta;
    if (targetIndex < 0 || targetIndex >= status.accounts.length) return;
    const labels = status.accounts.map((a) => a.label);
    const [moved] = labels.splice(index, 1);
    labels.splice(targetIndex, 0, moved);
    const account = status.accounts[index];
    void runAction(
      `move:${account.label}`,
      `account:${account.label}`,
      () =>
        rpc.call("agy-pool.v1.account.reorder", {
          hostId: status.hostId,
          labels,
          expectedRevision: status.routingRevision,
        }),
      applyNewStatus,
    );
  };

  const handleClearCooldown = (account: AccountView) => {
    if (!status || isSatellite) return;
    const group = clearGroups.get(account.label) ?? "all";
    void runAction(
      `clear:${account.label}`,
      `account:${account.label}`,
      () =>
        rpc.call("agy-pool.v1.account.clearCooldown", {
          hostId: status.hostId,
          label: account.label,
          group,
        }),
      applyNewStatus,
    );
  };

  const handleUnpark = (account: AccountView) => {
    if (!status || isSatellite) return;
    void runAction(
      `unpark:${account.label}`,
      `account:${account.label}`,
      () =>
        rpc.call("agy-pool.v1.account.unpark", {
          hostId: status.hostId,
          label: account.label,
        }),
      applyNewStatus,
    );
  };

  return (
    <div className="flex min-w-0 flex-col gap-3 text-xs">
      <PoolHelp poolThreshold={status ? status.config.switchThreshold : null} />

      <div className="flex flex-wrap items-end gap-3 rounded-md border border-border bg-muted/20 p-3">
        {hosts.length > 1 && (
          <label className="flex min-w-0 max-w-full flex-col gap-1">
            <span className="text-[11px] font-medium text-muted-foreground">Host</span>
            <select
              aria-label="Host machine"
              className="h-8 max-w-full rounded border border-border bg-background px-2 text-xs text-foreground"
              value={selectedHostId ?? ""}
              disabled={isBusy}
              onChange={(e) => {
                void handleHostChange(e.target.value);
              }}
            >
              {hosts.map((h) => (
                <option key={h.id} value={h.id}>
                  {h.name}
                  {h.connected ? "" : " (disconnected)"}
                </option>
              ))}
            </select>
          </label>
        )}

        <label className="flex min-w-0 max-w-full flex-col gap-1">
          <span className="text-[11px] font-medium text-muted-foreground">Strategy</span>
          <select
            aria-label="Account selection strategy"
            className="h-8 max-w-full rounded border border-border bg-background px-2 text-xs text-foreground"
            value={status?.config.accountSelection ?? "lru"}
            disabled={!status || isSatellite || isBusy}
            onChange={(e) => handleStrategyChange(e.target.value as PoolSelection)}
          >
            {STRATEGY_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </label>

        <div className="ml-auto flex flex-wrap items-center gap-2">
          {status && (
            <span className="whitespace-nowrap rounded border border-border px-2 py-1 text-[11px] text-muted-foreground">
              {status.role === "satellite" ? "Satellite (read-only)" : "Owner"} · rev{" "}
              {status.routingRevision}
            </span>
          )}
          <button
            type="button"
            aria-label="Refresh usage"
            className="h-8 whitespace-nowrap rounded border border-border bg-background px-3 text-xs font-medium text-foreground hover:bg-muted disabled:opacity-50"
            disabled={!status || isBusy}
            onClick={() => handleRefresh()}
          >
            {pendingKey === "refresh:all" ? "Refreshing..." : "Refresh usage"}
          </button>
        </div>
      </div>

      {isSatellite && (
        <div className="rounded-md border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-[11px] text-foreground">
          This host is a pool satellite. Shared routing settings, order, enable/disable, unpark,
          and cooldown clearing are read-only here and must be run on the owner host. Manual usage
          refresh remains available for locally available accounts.
        </div>
      )}

      {hostError && (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          <span>
            {hostError.code}: {hostError.message}
          </span>
          <button
            type="button"
            className="rounded border border-destructive/40 px-2 py-0.5 text-[11px] font-medium hover:bg-destructive/15"
            onClick={() => void reload()}
          >
            Retry
          </button>
        </div>
      )}

      {actionError && actionError.scope === "config" && (
        <div
          role="alert"
          className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          {actionError.message}
        </div>
      )}

      {notice && (
        <div className="rounded-md border border-border bg-muted/30 px-3 py-2 text-[11px] text-muted-foreground">
          {notice}
        </div>
      )}

      {loading && !status && !hostError && (
        <div className="rounded-md border border-border px-3 py-4 text-center text-muted-foreground">
          Loading account pool...
        </div>
      )}

      {status && status.accounts.length === 0 && (
        <div className="rounded-md border border-border px-3 py-4 text-center text-muted-foreground">
          No accounts configured in this pool.
        </div>
      )}

      {status && status.accounts.length > 0 && (
        <div className="flex flex-col divide-y divide-border rounded-md border border-border">
          {status.accounts.map((account, index) => (
            <AgyAccountRow
              key={account.label}
              account={account}
              index={index}
              accountCount={status.accounts.length}
              nowMs={nowMs}
              isSatellite={isSatellite}
              isBusy={isBusy}
              pendingKey={pendingKey}
              positionDraft={positionDrafts.get(account.label) ?? String(account.position)}
              tierDraft={tierDrafts.get(account.label) ?? String(account.tier)}
              thresholdDraft={
                thresholdDrafts.get(account.label) ?? formatThresholdPercent(account.switchThreshold)
              }
              clearGroup={clearGroups.get(account.label) ?? "all"}
              errorMessage={
                actionError && actionError.scope === `account:${account.label}`
                  ? actionError.message
                  : null
              }
              onToggleEnabled={() => handleToggleEnabled(account)}
              onPositionDraftChange={(value) =>
                setPositionDrafts((prev) => withEntry(prev, account.label, value))
              }
              onPositionCommit={() => handleSetPosition(account)}
              onMove={(delta) => handleMove(index, delta)}
              onTierDraftChange={(value) =>
                setTierDrafts((prev) => withEntry(prev, account.label, value))
              }
              onTierSave={() => handleSaveTier(account)}
              onThresholdDraftChange={(value) =>
                setThresholdDrafts((prev) => withEntry(prev, account.label, value))
              }
              onThresholdSave={() => handleSaveThreshold(account)}
              onThresholdUseDefault={() => handleUseDefaultThreshold(account)}
              onRefresh={() => handleRefresh(account.label)}
              onClearGroupChange={(group) =>
                setClearGroups((prev) => withEntry(prev, account.label, group))
              }
              onClearCooldown={() => handleClearCooldown(account)}
              onUnpark={() => handleUnpark(account)}
            />
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * One account row of the "Antigravity Account Pool" settings section (§8).
 * Presentational only: every value and callback comes from `AgyAccountPoolSection`,
 * which owns the state and the `agy-pool.v1.*` calls.
 *
 * The layout depends on the section's own width, never the window's: blocks stack
 * and wrap (`flex-wrap`), the quota cards use an auto-fit grid. No viewport
 * breakpoints (`sm:`/`md:`/`lg:`/`xl:`) — the settings column is narrower than
 * any of them would assume.
 */
import type {
  AccountUsageWindowView,
  AccountView,
  ParkedReasonPublic,
  PoolGroup,
} from "./pool-contracts.ts";

export type ClearCooldownGroup = "all" | "gemini" | "3p";

const WINDOW_STALE_MS = 15 * 60_000;

const BADGE = "whitespace-nowrap rounded border px-1.5 py-0.5 text-[11px]";
const BADGE_NEUTRAL = `${BADGE} border-border bg-muted text-muted-foreground`;
const BADGE_DANGER = `${BADGE} border-destructive/40 bg-destructive/10 text-destructive`;
const BADGE_WARN = `${BADGE} border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-400`;
const BADGE_OK = `${BADGE} border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400`;
const BADGE_ACTIVE = `${BADGE} border-foreground bg-foreground font-medium text-background`;
const CAPTION = "text-[11px] font-medium text-muted-foreground";
const SMALL_BUTTON =
  "h-7 whitespace-nowrap rounded border border-border bg-background px-2 text-[11px] text-foreground hover:bg-muted disabled:opacity-40";
const NUMBER_INPUT =
  "h-7 w-14 rounded border border-border bg-background px-1.5 text-xs tabular-nums text-foreground";

const THRESHOLD_INPUT =
  "h-7 w-[5.5rem] rounded border border-border bg-background px-1.5 text-xs tabular-nums text-foreground";

/**
 * §8 «Порог аккаунта»: the meaning of the per-account switch threshold, shown as
 * `title` and `aria-description` of the field (like the tier hint).
 */
export const SWITCH_THRESHOLD_HINT =
  "Switch threshold, in % of a quota window used: a soft preference for new threads inside the tier, not a ban. " +
  "At or above it (5h or 7d window of the needed group) the account yields new threads to same-tier accounts with " +
  "headroom; when no other account of the tier is free it keeps working, and a lower tier stays reserve. One value " +
  "covers both groups (Gemini and Claude 3P) and both windows (5h and 7d). A default row uses the pool threshold.";

/**
 * §8 display rule: `p = 100 × T` rounded to 6 decimals, without trailing zeros
 * or an exponent (`0.07` → `7`, `0.98765` → `98.765`, `1` → `100`).
 */
export function formatThresholdPercent(threshold: number): string {
  return (threshold * 100).toFixed(6).replace(/\.?0+$/u, "");
}

/**
 * §8 input rule: a decimal from 0 to 100 inclusive, `.` or `,` as the separator,
 * at most 6 digits after it; no `%`, inner spaces, exponent, sign, NaN or
 * Infinity. Returns the percentage, or null when the text is not valid.
 */
export function parseThresholdPercent(text: string): number | null {
  const trimmed = text.trim();
  if (!/^(?:\d+(?:[.,]\d{1,6})?|[.,]\d{1,6})$/u.test(trimmed)) return null;
  const percent = Number(trimmed.replace(",", "."));
  return Number.isFinite(percent) && percent >= 0 && percent <= 100 ? percent : null;
}

/** §8 save rule: `T = p / 100` rounded to 8 decimals (`98.765` → `0.98765`). */
export function percentToThreshold(percent: number): number {
  return Number((percent / 100).toFixed(8));
}

/**
 * §8 «Save порога»: a draft is unchanged when it parses by the input rule to the
 * same number as the shown value (`98`, `98.0` and `98,0` are equal).
 */
export function thresholdDraftUnchanged(draft: string, shown: string): boolean {
  const value = parseThresholdPercent(draft);
  return value !== null && value === parseThresholdPercent(shown);
}

function formatParkedLabel(reason: ParkedReasonPublic): string {
  switch (reason) {
    case "auth-dead":
      return "auth dead";
    case "tos-disabled":
      return "ToS disabled";
    case "validation-required":
      return "validation required";
    case "ineligible":
      return "ineligible";
    case "other":
      return "other";
  }
}

export function formatDurationMs(ms: number): string {
  const totalSec = Math.max(0, Math.ceil(ms / 1_000));
  const days = Math.floor(totalSec / 86_400);
  const hours = Math.floor((totalSec % 86_400) / 3_600);
  const mins = Math.floor((totalSec % 3_600) / 60);
  const secs = totalSec % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  if (mins > 0) return `${mins}m ${secs}s`;
  return `${secs}s`;
}

export function formatTimestamp(ms: number): string {
  try {
    return new Date(ms).toLocaleString(undefined, {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return new Date(ms).toISOString();
  }
}

function formatWindowTitle(durationMs: number | null): string {
  if (durationMs === null) return "Other window";
  if (durationMs === 18_000_000) return "5h";
  if (durationMs === 604_800_000) return "7d";
  if (durationMs % 86_400_000 === 0) return `${durationMs / 86_400_000}d`;
  if (durationMs % 3_600_000 === 0) return `${durationMs / 3_600_000}h`;
  if (durationMs % 60_000 === 0) return `${durationMs / 60_000}m`;
  return `${Math.round(durationMs / 1_000)}s`;
}

function formatGroupTitle(group: PoolGroup): string {
  return group === "gemini" ? "Gemini" : "Claude (3P)";
}

function formatActiveBadge(groups: readonly PoolGroup[]): string {
  const names = groups.map((g) => (g === "gemini" ? "Gemini" : "Claude"));
  return `Active (${names.join(", ")})`;
}

function isWindowStale(w: AccountUsageWindowView, nowMs: number): boolean {
  if (w.stale) return true;
  if (nowMs - w.observedAtMs > WINDOW_STALE_MS) return true;
  if (w.resetAtMs !== null && nowMs >= w.resetAtMs) return true;
  return false;
}

export interface AgyAccountRowProps {
  account: AccountView;
  index: number;
  accountCount: number;
  nowMs: number;
  isSatellite: boolean;
  isBusy: boolean;
  pendingKey: string | null;
  positionDraft: string;
  tierDraft: string;
  /** Text of the switch threshold field, in % used (§8). */
  thresholdDraft: string;
  clearGroup: ClearCooldownGroup;
  errorMessage: string | null;
  onToggleEnabled: () => void;
  onPositionDraftChange: (value: string) => void;
  onPositionCommit: () => void;
  onMove: (delta: -1 | 1) => void;
  onTierDraftChange: (value: string) => void;
  onTierSave: () => void;
  onThresholdDraftChange: (value: string) => void;
  onThresholdSave: () => void;
  onThresholdUseDefault: () => void;
  onRefresh: () => void;
  onClearGroupChange: (group: ClearCooldownGroup) => void;
  onClearCooldown: () => void;
  onUnpark: () => void;
}

function PrimaryStatusBadge({ account }: { account: AccountView }) {
  if (!account.enabled) return <span className={BADGE_NEUTRAL}>Disabled</span>;
  if (account.parkedReason !== null) {
    return <span className={BADGE_DANGER}>Parked ({formatParkedLabel(account.parkedReason)})</span>;
  }
  if (!account.locallyAvailable) return <span className={BADGE_WARN}>Unavailable</span>;
  return <span className={BADGE_OK}>Enabled</span>;
}

function CooldownBadge({ group, untilMs, nowMs }: { group: "Gemini" | "Claude"; untilMs: number; nowMs: number }) {
  return (
    <span className={BADGE_WARN} title={`${group} quota is cooling down until ${formatTimestamp(untilMs)}`}>
      Cooling ({group}) · {formatDurationMs(untilMs - nowMs)} left · until {formatTimestamp(untilMs)}
    </span>
  );
}

function GroupUsageCard({ account, group, nowMs }: { account: AccountView; group: PoolGroup; nowMs: number }) {
  const title = formatGroupTitle(group);
  const windows = account.usage?.groups[group];
  return (
    <div className="flex min-w-0 flex-col gap-1.5 rounded border border-border bg-muted/20 p-2">
      <div className="text-[11px] font-semibold text-foreground">{title}</div>
      {!windows || windows.length === 0 ? (
        <div className="text-[11px] text-muted-foreground">
          {account.usage?.errorCode ? `Unavailable (${account.usage.errorCode})` : "No usage data"}
        </div>
      ) : (
        windows.map((w) => {
          const winTitle = formatWindowTitle(w.durationMs);
          const stale = isWindowStale(w, nowMs);
          const pct = w.utilization === null ? null : Math.round(w.utilization * 100);
          return (
            <div key={w.bucketId} className="flex min-w-0 flex-col gap-0.5 text-[11px]">
              <div className="flex flex-wrap items-baseline justify-between gap-x-2">
                <span className="text-muted-foreground">{winTitle}</span>
                <span className="whitespace-nowrap tabular-nums font-medium text-foreground">
                  {pct === null ? "Unavailable" : `${pct}% used`}
                </span>
              </div>
              {pct !== null && (
                <progress
                  max={100}
                  value={pct}
                  aria-label={`${account.label} ${title} ${winTitle} usage`}
                  className="h-1.5 w-full overflow-hidden rounded"
                />
              )}
              <div className="flex flex-wrap gap-x-2 text-[10px] text-muted-foreground">
                {w.resetAtMs !== null && (
                  <span className="whitespace-nowrap">Resets {formatTimestamp(w.resetAtMs)}</span>
                )}
                {stale && (
                  <span className="whitespace-nowrap text-amber-600 dark:text-amber-400">
                    Stale · observed {formatTimestamp(w.observedAtMs)}
                  </span>
                )}
              </div>
            </div>
          );
        })
      )}
    </div>
  );
}

export function AgyAccountRow(props: AgyAccountRowProps) {
  const { account, index, accountCount, nowMs, isSatellite, isBusy, pendingKey } = props;
  const label = account.label;
  const geminiCooling = account.cooldownUntilMs.gemini > nowMs;
  const claudeCooling = account.cooldownUntilMs["3p"] > nowMs;
  const showActive =
    account.activeGroups.length > 0 &&
    account.enabled &&
    account.locallyAvailable &&
    account.parkedReason === null;
  const canRefreshRow =
    account.enabled && account.locallyAvailable && account.parkedReason === null && !isBusy;
  const tierUnchanged = props.tierDraft === String(account.tier);
  // §8: a satellite and a satellite-local row only show the effective threshold.
  const thresholdReadOnly = isSatellite || account.localOnly;
  const ownThreshold = account.switchThresholdSource === "account";
  const thresholdUnchanged = thresholdDraftUnchanged(
    props.thresholdDraft,
    formatThresholdPercent(account.switchThreshold),
  );

  return (
    <div data-account={label} className="flex min-w-0 flex-col gap-2.5 p-3">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
        <span
          className="min-w-0 max-w-full break-all font-mono text-xs font-semibold text-foreground"
          title={label}
        >
          {label}
        </span>
        <span
          className={BADGE_NEUTRAL}
          title={`Order ${account.position} of ${accountCount} (position inside the tier)`}
        >
          #{account.position}
        </span>
        <PrimaryStatusBadge account={account} />
        {account.localOnly && (
          <span
            className={BADGE_NEUTRAL}
            title="Account home exists only on this satellite; add it on the owner host to manage it"
          >
            Local only
          </span>
        )}
        {!account.enabled && account.parkedReason !== null && (
          <span className={BADGE_DANGER}>Parked ({formatParkedLabel(account.parkedReason)})</span>
        )}
        {(!account.enabled || account.parkedReason !== null) && !account.locallyAvailable && (
          <span className={BADGE_WARN}>Unavailable</span>
        )}
        {showActive && <span className={BADGE_ACTIVE}>{formatActiveBadge(account.activeGroups)}</span>}
      </div>

      {(geminiCooling || claudeCooling) && (
        <div className="flex flex-wrap gap-1.5">
          {geminiCooling && (
            <CooldownBadge group="Gemini" untilMs={account.cooldownUntilMs.gemini} nowMs={nowMs} />
          )}
          {claudeCooling && (
            <CooldownBadge group="Claude" untilMs={account.cooldownUntilMs["3p"]} nowMs={nowMs} />
          )}
        </div>
      )}

      <div className="flex flex-wrap items-end gap-x-4 gap-y-2">
        <label
          className="flex h-7 items-center gap-1.5 whitespace-nowrap text-[11px] text-foreground"
          title="Off: the pool never picks this account. It keeps its order and tier."
        >
          <input
            type="checkbox"
            aria-label={`Enable ${label}`}
            checked={account.enabled}
            disabled={isSatellite || isBusy}
            onChange={props.onToggleEnabled}
          />
          <span>Enabled</span>
        </label>

        <div
          className="flex flex-col gap-1"
          title="Order: position inside the tier, 1 is first. With strategy First the first free position wins."
        >
          <span className={CAPTION}>Order</span>
          <div className="flex items-center gap-1">
            <input
              type="number"
              min={1}
              max={accountCount}
              step={1}
              aria-label={`Position for ${label}`}
              className={NUMBER_INPUT}
              value={props.positionDraft}
              disabled={isSatellite || isBusy}
              onChange={(e) => props.onPositionDraftChange(e.target.value)}
              onBlur={props.onPositionCommit}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  props.onPositionCommit();
                }
              }}
            />
            <button
              type="button"
              aria-label={`Move ${label} up`}
              title="Move up"
              className="h-7 rounded border border-border bg-background px-2 text-xs text-foreground hover:bg-muted disabled:opacity-40"
              disabled={isSatellite || isBusy || index === 0}
              onClick={() => props.onMove(-1)}
            >
              ↑
            </button>
            <button
              type="button"
              aria-label={`Move ${label} down`}
              title="Move down"
              className="h-7 rounded border border-border bg-background px-2 text-xs text-foreground hover:bg-muted disabled:opacity-40"
              disabled={isSatellite || isBusy || index === accountCount - 1}
              onClick={() => props.onMove(1)}
            >
              ↓
            </button>
          </div>
        </div>

        <div
          className="flex flex-col gap-1"
          title="Tier: higher first. A lower tier is reserve and gets a new thread only when every account of a higher tier is cooling down."
        >
          <span className={CAPTION}>Tier</span>
          <div className="flex items-center gap-1">
            <input
              type="number"
              min={1}
              step={1}
              aria-label={`Tier for ${label}`}
              aria-description="Lower tier is reserve: used only when every account of a higher tier is cooling down"
              className={NUMBER_INPUT}
              value={props.tierDraft}
              disabled={isSatellite || isBusy}
              onChange={(e) => props.onTierDraftChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  props.onTierSave();
                }
              }}
            />
            <button
              type="button"
              aria-label={`Save tier for ${label}`}
              className={SMALL_BUTTON}
              disabled={isSatellite || isBusy || tierUnchanged}
              onClick={props.onTierSave}
            >
              Save
            </button>
          </div>
        </div>

        <div className="flex flex-col gap-1" title={SWITCH_THRESHOLD_HINT}>
          <span className={CAPTION}>Switch at</span>
          <div className="flex items-center gap-1 whitespace-nowrap">
            <input
              type="text"
              inputMode="decimal"
              aria-label={`Switch threshold for ${label}`}
              aria-description={SWITCH_THRESHOLD_HINT}
              title={SWITCH_THRESHOLD_HINT}
              className={THRESHOLD_INPUT}
              value={props.thresholdDraft}
              disabled={thresholdReadOnly || isBusy}
              onChange={(e) => props.onThresholdDraftChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  props.onThresholdSave();
                }
              }}
            />
            <span className="text-[11px] text-muted-foreground">% used</span>
            {!ownThreshold && (
              <span className={BADGE_NEUTRAL} title="No own threshold: this account uses the pool threshold">
                default
              </span>
            )}
            <button
              type="button"
              aria-label={`Save switch threshold for ${label}`}
              className={SMALL_BUTTON}
              disabled={thresholdReadOnly || isBusy || (ownThreshold && thresholdUnchanged)}
              onClick={props.onThresholdSave}
            >
              {pendingKey === `threshold:${label}` ? "Saving..." : "Save"}
            </button>
            {ownThreshold && (
              <button
                type="button"
                aria-label={`Use default switch threshold for ${label}`}
                title="Remove the own threshold; the account follows the pool threshold"
                className={SMALL_BUTTON}
                disabled={thresholdReadOnly || isBusy}
                onClick={props.onThresholdUseDefault}
              >
                {pendingKey === `threshold-default:${label}` ? "Saving..." : "Use default"}
              </button>
            )}
          </div>
        </div>

        <div className="ml-auto flex flex-wrap items-end gap-x-3 gap-y-2">
          <button
            type="button"
            aria-label={`Refresh ${label}`}
            title="Re-read /usage for this account now"
            className={SMALL_BUTTON}
            disabled={!canRefreshRow}
            onClick={props.onRefresh}
          >
            {pendingKey === `refresh:${label}` ? "Refreshing..." : "Refresh quota"}
          </button>

          <div
            className="flex flex-col gap-1"
            title="Forget the recorded limit for the chosen group, so the account is tried again"
          >
            <span className={CAPTION}>Cooldown group</span>
            <div className="flex items-center gap-1">
              <select
                aria-label={`Cooldown group for ${label}`}
                className="h-7 rounded border border-border bg-background px-1.5 text-[11px] text-foreground"
                value={props.clearGroup}
                disabled={isSatellite || isBusy}
                onChange={(e) => props.onClearGroupChange(e.target.value as ClearCooldownGroup)}
              >
                <option value="all">All groups</option>
                <option value="gemini">Gemini</option>
                <option value="3p">Claude (3P)</option>
              </select>
              <button
                type="button"
                aria-label={`Clear cooldown for ${label}`}
                className={SMALL_BUTTON}
                disabled={isSatellite || isBusy}
                onClick={props.onClearCooldown}
              >
                {pendingKey === `clear:${label}` ? "Clearing..." : "Clear cooldown"}
              </button>
            </div>
          </div>

          {account.parkedReason !== null && (
            <button
              type="button"
              aria-label={`Unpark ${label}`}
              className={SMALL_BUTTON}
              disabled={isSatellite || isBusy}
              onClick={props.onUnpark}
            >
              {pendingKey === `unpark:${label}` ? "Unparking..." : "Unpark"}
            </button>
          )}
        </div>
      </div>

      <div className="grid grid-cols-[repeat(auto-fit,minmax(min(14rem,100%),1fr))] gap-2">
        <GroupUsageCard account={account} group="gemini" nowMs={nowMs} />
        <GroupUsageCard account={account} group="3p" nowMs={nowMs} />
      </div>

      {props.errorMessage !== null && (
        <div
          role="alert"
          className="rounded border border-destructive/40 bg-destructive/10 px-2.5 py-1 text-[11px] text-destructive"
        >
          {props.errorMessage}
        </div>
      )}
    </div>
  );
}

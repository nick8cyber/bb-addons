/** §36 (PLUG-433, ADR-0057): provider-cache aware keepalive. */
import type { DelegationStore, KeepAliveStateRow } from "./store.js";
import { createT, type T } from "./i18n/index.js";

export interface KeepAliveConfig {
  enabled: boolean;
  limitCompactPercent: number | null;
  limitSkipPercent: number;
  sleepThreshold: number;
}
export interface CacheProfile {
  ttlMinutes: number;
  marginMinutes: number;
  minContextTokens: number;
  maxWarmHours: number;
  compactAtTokens: number | null;
  compactOnSleep: boolean;
}
export type CacheProfiles = Record<string, CacheProfile>;
export interface KeepAliveThreadDto {
  id: string;
  providerId?: string | null;
  projectId?: string | null;
  status: string;
  archivedAt?: number | null;
  deletedAt?: number | null;
  visibility?: string | null;
  parentThreadId?: string | null;
  sourceThreadId?: string | null;
  originPluginId?: string | null;
  queuedMessageCount?: number;
  lastReadAt?: number | null;
  latestAttentionAt?: number | null;
}
export interface KeepAliveUsageWindow {
  label: string;
  usedPercent: number;
  resetsAt?: string | null;
  kind?: string;
  model?: string;
}
export interface KeepAliveProviderUsage {
  status: string;
  windows?: KeepAliveUsageWindow[];
}
export interface KeepAliveThreadContextResult {
  usage: {
    usedTokens: number;
    modelContextWindow?: number;
    estimated?: boolean;
    snapshot?: { model?: string };
  } | null;
}
export interface KeepAliveJournalEvent {
  seq: number;
  type: string;
  createdAt: number;
  data?: unknown;
  scope?: { kind?: string; turnId?: string };
}
export interface KeepAliveThreadsArea {
  get(args: { threadId: string }): Promise<KeepAliveThreadDto>;
  context(args: { threadId: string }): Promise<KeepAliveThreadContextResult | null>;
  defaultExecutionOptions(args: { threadId: string }): Promise<{ model?: string } | null>;
  compact(args: { threadId: string }): Promise<unknown>;
  markRead(args: { threadId: string }): Promise<unknown>;
  send(args: {
    threadId: string;
    mode: string;
    input: Array<{ type: string; text: string; mentions: string[] }>;
  }): Promise<unknown>;
  events: {
    list(args: {
      threadId: string;
      order?: "asc" | "desc";
      types?: string[];
      limit?: string;
      afterSeq?: string;
    }): Promise<KeepAliveJournalEvent[]>;
  };
}
export interface KeepAliveDeps {
  store: DelegationStore;
  threads: KeepAliveThreadsArea;
  usageLimits?: (args?: { refresh?: boolean; signal?: AbortSignal }) => Promise<Record<string, KeepAliveProviderUsage>>;
  trackerTaskClosed: (taskKey: string) => boolean;
  keepAliveRaw?: () => string | undefined;
  cacheProfilesRaw?: () => string | undefined;
  /** §36.2а п.4 (PLUG-568): current plugin settings with the `warm*` switches; absent → defaults. */
  warmSettingsRaw?: () => Record<string, unknown> | undefined;
  t: T;
  now?: () => number;
  log?: { info?: (m: string) => void; warn?: (m: string) => void; error?: (m: string) => void };
}

const KEEPALIVE_PREFIX = "[orchestrator:keepalive]";
const COMPACT_TIMEOUT_MS = 15 * 60_000;
const USAGE_STALE_MS = 15 * 60_000;
const USAGE_REFRESH_MIN_MS = 5 * 60_000;
const JOURNAL_PAGE = 50;

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
function asObj(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : null;
}
function requestText(e: { data?: unknown }): string {
  const input = (asObj(e.data)?.input ?? []) as { text?: string }[];
  return (Array.isArray(input) ? input : []).map((p) => p?.text ?? "").join("").trim();
}
function requestIdOf(e: KeepAliveJournalEvent): string | null {
  const d = asObj(e.data);
  const v = d?.requestId ?? d?.request_id ?? (asObj(d?.request)?.id as string | undefined);
  return typeof v === "string" && v ? v : null;
}
function scopeTurnId(e: KeepAliveJournalEvent): string | null {
  const direct = e.scope?.turnId;
  if (typeof direct === "string" && direct) return direct;
  const d = asObj(e.data);
  const scope = asObj(d?.scope);
  const v = scope?.turnId ?? d?.turnId ?? d?.turn_id;
  return typeof v === "string" && v ? v : null;
}
function isContextCompactionItem(e: KeepAliveJournalEvent): boolean {
  const d = asObj(e.data);
  const itemType = (asObj(d?.item)?.type ?? d?.itemType ?? d?.type) as unknown;
  return itemType === "contextCompaction" || itemType === "compaction";
}
function isCompactionConfirmation(e: KeepAliveJournalEvent): boolean {
  return e.type === "thread/compacted" || (e.type === "item/completed" && isContextCompactionItem(e));
}
function hasCompactCommandMention(e: KeepAliveJournalEvent): boolean {
  const scan = (v: unknown, depth = 0): boolean => {
    if (depth > 5 || v == null) return false;
    if (Array.isArray(v)) return v.some((x) => scan(x, depth + 1));
    const o = asObj(v);
    if (!o) return false;
    if (o.kind === "command" && o.name === "compact") return true;
    return Object.values(o).some((x) => scan(x, depth + 1));
  };
  return scan(asObj(e.data)?.input) || scan(asObj(e.data)?.mentions);
}
function isCompactRequest(e: KeepAliveJournalEvent): boolean {
  return e.type === "client/turn/requested" && requestText(e) === "/compact" && hasCompactCommandMention(e);
}
function parseEpisodeIds(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw) as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch { return []; }
}
function turnStatus(e: KeepAliveJournalEvent): string {
  const v = asObj(e.data)?.status;
  return typeof v === "string" ? v : "completed";
}
function maxSeq(events: KeepAliveJournalEvent[]): number {
  return events.reduce((m, e) => Math.max(m, Number(e.seq) || 0), 0);
}

/** §36.2: deterministic parsing of the keepAlive JSON setting. */
export function parseKeepAlive(raw: string | undefined): { config: KeepAliveConfig; errors: string[] } {
  const errors: string[] = [];
  const make = (compact: number | null, skip: number): KeepAliveConfig => ({
    enabled: false,
    limitCompactPercent: compact,
    limitSkipPercent: skip,
    sleepThreshold: compact ?? skip,
  });
  if (raw === undefined || raw.trim() === "") return { config: make(85, 95), errors };
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch (e) {
    errors.push(`keepAlive: ${describeError(e)}`);
    return { config: make(85, 95), errors };
  }
  const obj = asObj(parsed);
  if (!obj) {
    errors.push("keepAlive: expected object");
    return { config: make(85, 95), errors };
  }
  let compact: number | null = 85;
  if (obj.limitCompactPercent === null) compact = null;
  else if (obj.limitCompactPercent !== undefined) {
    const v = obj.limitCompactPercent;
    if (typeof v === "number" && Number.isInteger(v) && v >= 50 && v <= 99) compact = v;
    else {
      compact = 85;
      errors.push("keepAlive.limitCompactPercent: expected integer 50..99 or null");
    }
  }
  const dependentSkip = compact === null ? 90 : 95;
  let skip = dependentSkip;
  if (obj.limitSkipPercent !== undefined) {
    const v = obj.limitSkipPercent;
    if (typeof v === "number" && Number.isInteger(v) && v >= 50 && v <= 100) skip = v;
    else errors.push("keepAlive.limitSkipPercent: expected integer 50..100");
  }
  if (compact !== null && skip <= compact) {
    compact = 85;
    skip = 95;
    errors.push("keepAlive.limitSkipPercent: must be > limitCompactPercent");
  }
  return {
    config: {
      enabled: obj.enabled === true,
      limitCompactPercent: compact,
      limitSkipPercent: skip,
      sleepThreshold: compact ?? skip,
    },
    errors,
  };
}

/** §36.2: cache profile JSON parsing; invalid entries are skipped independently. */
export function parseCacheProfiles(raw: string | undefined): { profiles: CacheProfiles; errors: string[] } {
  const errors: string[] = [];
  const profiles: CacheProfiles = {};
  if (raw === undefined || raw.trim() === "") return { profiles, errors };
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch (e) {
    errors.push(`cacheProfiles: ${describeError(e)}`);
    return { profiles, errors };
  }
  const root = asObj(parsed);
  if (!root) {
    errors.push("cacheProfiles: expected object");
    return { profiles, errors };
  }
  for (const [key, val] of Object.entries(root)) {
    const p = asObj(val);
    if (!p) { errors.push(`cacheProfiles.${key}: expected profile object`); continue; }
    const bad = (msg: string) => { errors.push(`cacheProfiles.${key}: ${msg}`); };
    if (typeof p.ttlMinutes !== "number" || !Number.isInteger(p.ttlMinutes) || p.ttlMinutes < 5 || p.ttlMinutes > 1440) { bad("ttlMinutes must be integer 5..1440"); continue; }
    if (typeof p.marginMinutes !== "number" || !Number.isInteger(p.marginMinutes) || p.marginMinutes < 1 || p.marginMinutes >= p.ttlMinutes) { bad(`marginMinutes must be integer 1..${p.ttlMinutes - 1}`); continue; }
    if (typeof p.minContextTokens !== "number" || !Number.isInteger(p.minContextTokens) || p.minContextTokens < 0) { bad("minContextTokens must be integer >= 0"); continue; }
    if (typeof p.maxWarmHours !== "number" || !Number.isFinite(p.maxWarmHours) || p.maxWarmHours < 1 || p.maxWarmHours > 168) { bad("maxWarmHours must be number 1..168"); continue; }
    let compactAtTokens: number | null = 700000;
    if (p.compactAtTokens !== undefined) {
      if (p.compactAtTokens === null) compactAtTokens = null;
      else if (typeof p.compactAtTokens === "number" && Number.isInteger(p.compactAtTokens) && p.compactAtTokens > p.minContextTokens) compactAtTokens = p.compactAtTokens;
      else { bad("compactAtTokens must be integer > minContextTokens or null"); continue; }
    }
    let compactOnSleep = true;
    if (p.compactOnSleep !== undefined) {
      if (typeof p.compactOnSleep === "boolean") compactOnSleep = p.compactOnSleep;
      else { bad("compactOnSleep must be boolean"); continue; }
    }
    profiles[key] = {
      ttlMinutes: p.ttlMinutes,
      marginMinutes: p.marginMinutes,
      minContextTokens: p.minContextTokens,
      maxWarmHours: p.maxWarmHours,
      compactAtTokens,
      compactOnSleep,
    };
  }
  return { profiles, errors };
}

export function selectProfile(
  profiles: CacheProfiles,
  providerId: string | null | undefined,
  model: string | null | undefined,
): { key: string; profile: CacheProfile } | null {
  if (!providerId) return null;
  if (model) {
    const exact = `${providerId}/${model}`;
    if (profiles[exact]) return { key: exact, profile: profiles[exact] };
  }
  if (profiles[providerId]) return { key: providerId, profile: profiles[providerId] };
  return null;
}

const CLASS_A_ROLES = new Set(["orchestrator", "architect"]);
const VISIBLE_ROOT_ROLES = new Set([
  "orchestrator",
  "architect",
  "executor",
  "auditor",
  "researcher",
  "none",
]);

export function isClassARole(role: string): boolean {
  return CLASS_A_ROLES.has(role);
}

/**
 * §36.2а (PLUG-568): per-role keep-warm switches. Plain boolean plugin
 * settings, read on every pass. Order is the status order.
 */
export const WARM_SWITCHES = [
  { key: "warmOrchestrator", role: "orchestrator", default: true },
  { key: "warmArchitect", role: "architect", default: true },
  { key: "warmExecutor", role: "executor", default: false },
  { key: "warmAuditor", role: "auditor", default: false },
  { key: "warmResearcher", role: "researcher", default: false },
  { key: "warmNoRole", role: "none", default: false },
] as const;

/**
 * §36.2а п.1: should this role get warm pings and L3 messages. `role` is
 * `thread_roles.role` (always the built-in archetype, so a role pack follows
 * its base role); a visible root without a row is `none`. A non-boolean
 * value falls back to the table default.
 */
export function warmEnabled(role: string, settings: Record<string, unknown> | undefined): boolean {
  const sw = WARM_SWITCHES.find((s) => s.role === role);
  if (!sw) return false;
  const v = settings?.[sw.key];
  return typeof v === "boolean" ? v : sw.default;
}

/** §36.2а п.7: enabled roles in table order (`none` for chats without a role). */
export function warmRoles(settings: Record<string, unknown> | undefined): string[] {
  return WARM_SWITCHES.filter((s) => warmEnabled(s.role, settings)).map((s) => s.role);
}

/** §36.1 п.2 (PLUG-504, PLUG-553): stage 1 local SQLite filter for visible root threads (0 SDK calls). */
export function resolveLocalRootRole(store: DelegationStore, threadId: string): string | null {
  const roleRow = store.threadRole(threadId);
  if (roleRow?.source === "delegate") return null;
  if (store.roleExplicitlyRemoved(threadId)) return null;
  const role = roleRow?.role ?? "none";
  if (!VISIBLE_ROOT_ROLES.has(role)) return null;
  if (store.byThreadId(threadId) != null) return null;
  if (store.helperByThreadId(threadId) != null) return null;
  return role;
}

export interface VisibleRootDtoOptions {
  allowOwnRootOrchestrator?: boolean;
  allowHandoffSuccessor?: boolean;
}

/** §36.1 п.2 (PLUG-504, PLUG-510): stage 2 thread DTO filter for visible root sidebar threads. */
export function isVisibleRootDto(
  dto: KeepAliveThreadDto | null | undefined,
  opts?: VisibleRootDtoOptions,
): boolean {
  if (!dto) return false;
  const originOk =
    dto.originPluginId == null ||
    (opts?.allowOwnRootOrchestrator === true && dto.originPluginId === "orchestrator") ||
    (opts?.allowHandoffSuccessor === true && dto.originPluginId === "handoff");
  return (
    dto.archivedAt == null &&
    dto.deletedAt == null &&
    dto.visibility !== "hidden" &&
    dto.parentThreadId == null &&
    dto.sourceThreadId == null &&
    originOk
  );
}

/** §36.3: open-work detection, SQLite/memory only. */
export function keepAliveOpenWork(
  store: DelegationStore,
  threadId: string,
  role: string,
  trackerTaskClosed: (taskKey: string) => boolean,
  projectId?: string | null,
): boolean {
  if (role === "orchestrator") {
    if ((store.listAllTasks?.() ?? []).some((task) =>
      task.coordinator_thread_id === threadId && task.status !== "done" && task.status !== "cancelled"
    )) return true;
    if (store.hasActiveForCoordinator(threadId)) return true;
    const installedAt = Number(store.metaGet("coordinator_watchdog_installed_at") ?? 0);
    return store.coordinatorPendingTasks(threadId, installedAt).some((p) => !trackerTaskClosed(p.task_key));
  }
  if (role === "architect") {
    if (!projectId) return false;
    return store.keepAliveList().some((s) =>
      s.role === "orchestrator" && s.project_id === projectId &&
      keepAliveOpenWork(store, s.thread_id, "orchestrator", trackerTaskClosed, projectId)
    );
  }
  return false;
}

/** §36.5: deterministic, local-only summary builder. */
export function buildKeepAliveSummary(
  store: DelegationStore,
  threadId: string,
  role: string,
  cursors: { summaryEventId: number; summaryTransitionId: number; lastPingAt: number | null },
  t: T,
): { lines: string[]; newSummaryEventId: number; newSummaryTransitionId: number; hasChanges: boolean; maxEventAt: number } {
  const events = store.eventsForSummary(cursors.summaryEventId);
  const transitions = store.taskTransitionsForSummary(cursors.summaryTransitionId);
  const allTasks = store.listAllTasks?.() ?? [];
  const coordinatorIds = new Set<string>();
  if (role === "orchestrator") coordinatorIds.add(threadId);
  if (role === "architect") {
    const projectId = store.keepAliveGet(threadId)?.project_id;
    if (projectId) for (const s of store.keepAliveList()) {
      if (s.role === "orchestrator" && s.project_id === projectId) coordinatorIds.add(s.thread_id);
    }
  }
  const ownedTasks = new Set(allTasks.filter((x) => coordinatorIds.has(x.coordinator_thread_id)).map((x) => x.task_key));
  const lines: string[] = [];
  const blocked = new Set<string>();
  let maxEventAt = 0;
  const push = (line: string, at: number) => { lines.push(line); maxEventAt = Math.max(maxEventAt, at || 0); };
  for (const ev of events) {
    let payload: Record<string, unknown> = {};
    try { payload = JSON.parse(ev.payload) as Record<string, unknown>; } catch { continue; }
    const coord = (payload.coordinatorThreadId ?? payload.coordinator_thread_id) as string | undefined;
    const task = (payload.taskKey ?? payload.task) as string | undefined;
    if ((!coord || !coordinatorIds.has(coord)) && (!task || !ownedTasks.has(task))) continue;
    const eventCoord = coord ?? (task ? allTasks.find((x) => x.task_key === task)?.coordinator_thread_id : undefined);
    const prefix = role === "architect" && eventCoord ? `@thread:${eventCoord} ` : "";
    let line: string | null = null;
    const sha = String(payload.sha ?? payload.resultSha ?? "").slice(0, 7);
    const reason = String(payload.reason ?? payload.error ?? "failed");
    const pr = String(payload.prUrl ?? payload.pr ?? "");
    switch (ev.kind) {
      case "release.published": line = t("keepalive.line.releasePublished", { task: task ?? "task", sha }); break;
      case "release.rejected": line = t("keepalive.line.releaseRejected", { task: task ?? "task", reason }); break;
      case "release.failed": line = t("keepalive.line.releaseFailed", { task: task ?? "task", reason }); break;
      case "pr.merged": line = t("keepalive.line.prMerged", { task: task ?? "task", pr }); break;
      case "pr.closed": line = t("keepalive.line.prClosed", { task: task ?? "task", pr }); break;
      case "delegation.done": line = t("keepalive.line.delegationDone", { task: task ?? "task" }); break;
      case "delegation.failed": line = t("keepalive.line.delegationFailed", { task: task ?? "task", reason }); break;
      case "delegation.stalled": line = t("keepalive.line.delegationStalled", { task: task ?? "task" }); break;
      case "task.blocked":
        if (task && !blocked.has(task)) {
          blocked.add(task);
          line = t("keepalive.line.taskBlocked", { task, reason: String(payload.reason ?? "blocked") });
        }
        break;
    }
    if (line) push(prefix + line, ev.created_at);
  }
  for (const tr of transitions) {
    if (!ownedTasks.has(tr.task_key) || blocked.has(tr.task_key)) continue;
    blocked.add(tr.task_key);
    const owner = allTasks.find((x) => x.task_key === tr.task_key)?.coordinator_thread_id;
    const prefix = role === "architect" && owner ? `@thread:${owner} ` : "";
    push(prefix + t("keepalive.line.taskBlocked", { task: tr.task_key, reason: tr.reason ?? "blocked" }), tr.created_at);
  }
  if (role === "architect") {
    const since = cursors.lastPingAt ?? Number(store.metaGet("keepalive_installed_at") ?? 0);
    for (const coord of coordinatorIds) {
      const w = store.coordinatorWatchdogGet(coord);
      const at = Math.max(w?.last_nudge_at ?? 0, w?.escalated_at ?? 0);
      if (at > since) push(`@thread:${coord} ` + t("keepalive.line.coordinatorIdle", { coord }), at);
    }
  }
  const maxEventId = events.length ? Math.max(...events.map((e) => e.id)) : cursors.summaryEventId;
  const maxTransitionId = transitions.length ? Math.max(...transitions.map((x) => x.id)) : cursors.summaryTransitionId;
  const finalLines = lines.length > 20 ? [...lines.slice(0, 20), t("keepalive.moreLines", { count: lines.length - 20 })] : lines;
  return {
    lines: finalLines,
    newSummaryEventId: Math.max(cursors.summaryEventId, maxEventId),
    newSummaryTransitionId: Math.max(cursors.summaryTransitionId, maxTransitionId),
    hasChanges: lines.length > 0,
    maxEventAt,
  };
}

export interface UsageWindowCache {
  label: string;
  key: string;
  usedPercent: number;
  resetsAtMs: number | null;
  kind?: string;
  model?: string;
}
export interface UsageProviderCache {
  status: string;
  windows: UsageWindowCache[];
  fetchedAt: number;
}
export type UsageCacheState = Record<string, UsageProviderCache>;
export function parseResetsAt(raw: unknown): number | null {
  if (raw == null) return null;
  if (typeof raw !== "string") return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}
function usageWindowKey(w: { label: string; model?: string }): string {
  return w.model ? `${w.label}@${w.model}` : w.label;
}
function applicableWindows(entry: UsageProviderCache, model: string | null | undefined): UsageWindowCache[] {
  return entry.windows.filter((w) => {
    if (!w.model) return true;
    if (!model) return false;
    return model.toLowerCase().includes(w.model.toLowerCase());
  });
}
export function findUsageMax(
  cache: UsageCacheState | null,
  providerId: string | null | undefined,
  model: string | null | undefined,
  nowMs: number,
): { maxPercent: number; label: string; window: string; resetsAtMs: number | null; windows: UsageWindowCache[] } | null {
  if (!cache || !providerId) return null;
  const entry = cache[providerId];
  if (!entry || entry.status !== "ok" || nowMs - entry.fetchedAt > USAGE_STALE_MS) return null;
  const windows = applicableWindows(entry, model);
  if (!windows.length) return null;
  const max = windows.reduce((a, b) => b.usedPercent > a.usedPercent ? b : a, windows[0]!);
  return { maxPercent: max.usedPercent, label: max.label, window: max.key, resetsAtMs: max.resetsAtMs, windows };
}

type CompactClose =
  | { kind: "open" }
  | { kind: "confirmed" }
  | { kind: "failed"; error: string };

export class KeepAliveService {
  private deps: KeepAliveDeps;
  private usageCache: UsageCacheState | null = null;
  private usageRefreshing = false;
  private lastUsageRefreshStarted = 0;
  private usageErrors: string[] = [];

  constructor(deps: KeepAliveDeps) {
    this.deps = deps;
  }

  getUsageCache(): UsageCacheState | null { return this.usageCache; }
  setUsageCache(cache: UsageCacheState | null): void { this.usageCache = cache; }
  getUsageErrors(): string[] { return [...this.usageErrors]; }
  private now(): number { return this.deps.now ? this.deps.now() : Date.now(); }
  private store(): DelegationStore { return this.deps.store; }

  private currentKeepAlive() {
    return parseKeepAlive(this.deps.keepAliveRaw?.());
  }
  private currentProfiles() {
    return parseCacheProfiles(this.deps.cacheProfilesRaw?.());
  }
  /** §36.2а п.1, п.4: read on every call, no shadow copy. */
  private warmEnabled(role: string): boolean {
    return warmEnabled(role, this.deps.warmSettingsRaw?.());
  }
  private event(kind: string, threadId: string, projectId: string | null | undefined, fields: Record<string, unknown>, at = this.now()): void {
    this.store().recordTaskEvent(kind, {
      threadId,
      coordinatorThreadId: threadId,
      project: projectId ?? null,
      ...fields,
    }, at);
  }
  private patch(threadId: string, role: string, patch: Partial<KeepAliveStateRow>, at = this.now()): KeepAliveStateRow {
    this.store().keepAliveUpsert({ thread_id: threadId, role, ...patch }, at);
    return this.store().keepAliveGet(threadId)!;
  }

  /** §36.6 п.3: fresh owner-limit snapshot, only for providers with a profile, max once per 5 minutes. */
  async keepAliveUsageRefresh(nowMs: number = this.now()): Promise<void> {
    if (!this.deps.usageLimits || this.usageRefreshing) return;
    if (nowMs - this.lastUsageRefreshStarted < USAGE_REFRESH_MIN_MS) return;
    const { config } = this.currentKeepAlive();
    if (!config.enabled) return;
    const { profiles } = this.currentProfiles();
    const providerOfKey = (key: string): string => {
      const idx = key.indexOf("/");
      return idx >= 0 ? key.slice(0, idx) : key;
    };
    // §36.6 п.3: only providers that have a key in the active cacheProfiles —
    // a stale profile_key left in keepalive_state does not count.
    const profileProviders = new Set(Object.keys(profiles).map(providerOfKey).filter(Boolean));
    if (profileProviders.size === 0) return;
    const states = this.store().keepAliveList();
    let targetProviders: string[] = [];
    const activeStates = states.filter((s) =>
      isClassARole(s.role)
        ? (s.profile_key != null || s.sleep_reason === "limit")
        : (s.mode === "warm" && s.profile_key != null),
    );
    if (activeStates.length > 0) {
      targetProviders = [...new Set(
        activeStates
          .map((s) => (s.profile_key ? providerOfKey(s.profile_key) : ""))
          .filter((p) => p && profileProviders.has(p)),
      )];
    } else if (states.length === 0) {
      const roles = this.store().listThreadRoles?.() ?? [];
      if (roles.some((r) => isClassARole(r.role) && resolveLocalRootRole(this.store(), r.thread_id) != null)) {
        targetProviders = [...profileProviders];
      }
    }
    if (targetProviders.length === 0) return;

    this.usageRefreshing = true;
    this.lastUsageRefreshStarted = nowMs;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    try {
      // §36.6 п.3а: exactly one usageLimits({ refresh: true, signal }) per pass;
      // failure (throw/timeout/abort) leaves usageCache untouched (п.3б).
      let data: Record<string, KeepAliveProviderUsage> | null | undefined;
      try {
        data = await this.deps.usageLimits({ refresh: true, signal: controller.signal });
      } catch (e) {
        this.deps.log?.warn?.(`keepalive: usageLimits refresh failed: ${describeError(e)}`);
        return;
      }
      const fetchedAt = this.now();
      const normalized: UsageCacheState = {};
      const errors: string[] = [];
      for (const providerId of targetProviders) {
        const usage = data?.[providerId];
        if (!usage) continue;
        const windows = (usage.windows ?? []).map((w) => {
          let resetsAtMs: number | null = null;
          if (w.resetsAt != null) {
            resetsAtMs = parseResetsAt(w.resetsAt);
            if (resetsAtMs == null) errors.push(`usageLimits.${providerId}.${usageWindowKey(w)}.resetsAt: invalid`);
          }
          return {
            label: w.label,
            key: usageWindowKey(w),
            usedPercent: w.usedPercent,
            resetsAtMs,
            ...(w.kind !== undefined ? { kind: w.kind } : {}),
            ...(w.model !== undefined ? { model: w.model } : {}),
          };
        });
        normalized[providerId] = { status: usage.status, windows, fetchedAt };
      }
      this.usageCache = normalized;
      this.usageErrors = errors;
    } finally {
      clearTimeout(timer);
      this.usageRefreshing = false;
    }
  }

  private async journalTipSeq(threadId: string): Promise<number> {
    try {
      const tip = await this.deps.threads.events.list({ threadId, order: "desc", limit: "1" });
      return Number(tip[0]?.seq ?? 0) || 0;
    } catch { return 0; }
  }

  private async readJournalAfter(
    threadId: string,
    afterSeq: number,
    types: string[],
  ): Promise<KeepAliveJournalEvent[]> {
    const out: KeepAliveJournalEvent[] = [];
    let cursor = afterSeq;
    const seen = new Set<number>();
    for (let page = 0; page < 200; page++) {
      const chunk = await this.deps.threads.events.list({
        threadId,
        afterSeq: String(cursor),
        order: "asc",
        limit: String(JOURNAL_PAGE),
        types,
      });
      if (!chunk.length) break;
      const before = cursor;
      for (const e of chunk) {
        const seq = Number(e.seq);
        if (seq > afterSeq && !seen.has(seq)) {
          seen.add(seq);
          out.push(e);
        }
      }
      cursor = Math.max(cursor, maxSeq(chunk));
      if (chunk.length < JOURNAL_PAGE || cursor === before) break;
    }
    out.sort((a, b) => a.seq - b.seq);
    return out;
  }

  private knownCompactIds(threadId: string): Set<string> {
    return new Set(parseEpisodeIds(this.store().metaGet(`keepalive_compact_rids:${threadId}`)));
  }

  private rememberCompactIds(threadId: string, ids: string[]): void {
    if (!ids.length) return;
    const merged = [...new Set([...parseEpisodeIds(this.store().metaGet(`keepalive_compact_rids:${threadId}`)), ...ids])];
    const capped = merged.length > 200 ? merged.slice(-200) : merged;
    this.store().metaSet(`keepalive_compact_rids:${threadId}`, JSON.stringify(capped));
  }

  /** §36.8 п.8: end of the last countable turn, excluding own compaction and its tail. */
  async computeTurnEnd(threadId: string, state: KeepAliveStateRow): Promise<number | null> {
    return (await this.computeTurnEndWithEpisode(threadId, state)).turnEnd;
  }

  private async computeTurnEndWithEpisode(
    threadId: string,
    state: KeepAliveStateRow,
  ): Promise<{ turnEnd: number | null; closeEpisode: boolean }> {
    let latest: KeepAliveJournalEvent | undefined;
    try {
      const tip = await this.deps.threads.events.list({
        threadId,
        order: "desc",
        types: ["turn/completed"],
        limit: "1",
      });
      latest = tip[0];
    } catch { return { turnEnd: state.turn_end_at, closeEpisode: false }; }
    if (!latest) return { turnEnd: state.turn_end_at, closeEpisode: false };
    const preSeq = Number(state.episode_pre_seq ?? -1);
    if (!state.episode_pre_seq || latest.seq <= preSeq) {
      return { turnEnd: latest.createdAt, closeEpisode: false };
    }

    let events: KeepAliveJournalEvent[] = [];
    try {
      events = await this.readJournalAfter(threadId, preSeq, [
        "client/turn/requested",
        "turn/started",
        "turn/input/accepted",
        "turn/completed",
      ]);
    } catch { return { turnEnd: state.turn_end_at, closeEpisode: false }; }
    const episodeIds = new Set(parseEpisodeIds(state.episode_request_ids));
    const byTurn = new Map<string, KeepAliveJournalEvent[]>();
    for (const e of events) {
      const id = scopeTurnId(e);
      if (!id) continue;
      const arr = byTurn.get(id) ?? [];
      arr.push(e);
      byTurn.set(id, arr);
    }
    const compactTurns = new Set<string>();
    for (const [turnId, arr] of byTurn) {
      if (arr.some((e) => e.type === "turn/input/accepted" && episodeIds.has(String(asObj(e.data)?.clientRequestId ?? "")))) {
        compactTurns.add(turnId);
      }
    }
    const compactCompletionSeqs = [...byTurn.entries()]
      .filter(([id]) => compactTurns.has(id))
      .flatMap(([, arr]) => arr.filter((e) => e.type === "turn/completed").map((e) => e.seq));
    const anchorSeqs = events
      .filter((e) => e.type === "client/turn/requested" && episodeIds.has(requestIdOf(e) ?? ""))
      .map((e) => e.seq)
      .concat(compactCompletionSeqs)
      .sort((a, b) => a - b);
    const realRequestSeqs = events
      .filter((e) => e.type === "client/turn/requested" && !episodeIds.has(requestIdOf(e) ?? ""))
      .map((e) => e.seq);

    let bestSeq = -1;
    let bestTurnId: string | null = null;
    let result: number | null = null;
    for (const [turnId, arr] of byTurn) {
      const completed = arr.filter((e) => e.type === "turn/completed").sort((a, b) => b.seq - a.seq)[0];
      if (!completed) continue;
      if (compactTurns.has(turnId)) continue;
      const hasAccepted = arr.some((e) =>
        e.type === "turn/input/accepted" && typeof asObj(e.data)?.clientRequestId === "string" && Boolean(asObj(e.data)?.clientRequestId)
      );
      const started = arr.find((e) => e.type === "turn/started");
      let tail = false;
      if (!hasAccepted && started) {
        const anchor = anchorSeqs.filter((s) => s < started.seq).at(-1);
        if (anchor !== undefined) {
          tail = !realRequestSeqs.some((s) => s > anchor && s < started.seq);
        }
      }
      if (!tail && completed.seq > bestSeq) {
        bestSeq = completed.seq;
        bestTurnId = turnId;
        result = completed.createdAt;
      }
    }

    let closeEpisode = false;
    if (state.compact_requested_at == null && bestTurnId && bestSeq === latest.seq) {
      const winningArr = byTurn.get(bestTurnId) ?? [];
      const acceptedNonCandidate = winningArr.some((e) => {
        if (e.type !== "turn/input/accepted") return false;
        const cid = asObj(e.data)?.clientRequestId;
        return typeof cid === "string" && cid.length > 0 && !episodeIds.has(cid);
      });
      if (acceptedNonCandidate) closeEpisode = true;
    }

    return { turnEnd: result ?? state.turn_end_at, closeEpisode };
  }

  /** Scan the async compaction episode and close it strictly by request/turn identifiers. */
  private async scanCompact(threadId: string, state: KeepAliveStateRow, nowMs = this.now()): Promise<KeepAliveStateRow> {
    if (state.compact_requested_at == null || state.compact_pre_seq == null) return state;
    const preSeq = Number(state.compact_pre_seq) || 0;
    let events: KeepAliveJournalEvent[] = [];
    try {
      events = await this.readJournalAfter(threadId, preSeq, [
        "client/turn/requested",
        "client/turn/rejected",
        "turn/started",
        "turn/input/accepted",
        "turn/completed",
        "thread/compacted",
        "item/completed",
      ]);
    } catch { return state; }

    const candidates = [...new Set(events.filter(isCompactRequest).map((e) => requestIdOf(e)).filter((x): x is string => Boolean(x)))];
    const oldIds = parseEpisodeIds(state.episode_request_ids);
    const ids = [...new Set([...oldIds, ...candidates])];
    this.rememberCompactIds(threadId, ids);
    let requestId: string | null = ids.length === 1 ? ids[0]! : null;
    let turnId: string | null = null;
    if (requestId) {
      const accepted = events.find((e) =>
        e.type === "turn/input/accepted" && String(asObj(e.data)?.clientRequestId ?? "") === requestId && scopeTurnId(e)
      );
      turnId = accepted ? scopeTurnId(accepted) : null;
    }
    if (ids.length !== 1) turnId = null;

    let close: CompactClose = { kind: "open" };
    if (turnId) {
      const turnEvents = events.filter((e) => scopeTurnId(e) === turnId);
      const confirmed = turnEvents.some(isCompactionConfirmation);
      const completed = turnEvents.filter((e) => e.type === "turn/completed").sort((a, b) => b.seq - a.seq)[0];
      if (confirmed) close = { kind: "confirmed" };
      else if (completed) {
        const st = turnStatus(completed);
        close = { kind: "failed", error: st === "failed" ? "turn-failed" : st === "interrupted" ? "turn-interrupted" : "not-confirmed" };
      }
    }
    if (close.kind === "open" && requestId) {
      const rejected = events.find((e) => e.type === "client/turn/rejected" && requestIdOf(e) === requestId);
      if (rejected) close = { kind: "failed", error: "rejected" };
    }
    if (close.kind === "open" && nowMs - state.compact_requested_at >= COMPACT_TIMEOUT_MS) {
      close = { kind: "failed", error: "timeout" };
    }

    const reason = this.store().metaGet(`keepalive_compact_reason:${threadId}`) ?? "no-open-work";
    if (close.kind === "open") {
      return this.patch(threadId, state.role, {
        episode_request_ids: JSON.stringify(ids),
        compact_request_id: requestId,
        compact_turn_id: turnId,
      }, nowMs);
    }

    const patched = this.patch(threadId, state.role, {
      compact_requested_at: null,
      compact_pre_seq: null,
      compact_request_id: null,
      compact_turn_id: null,
      episode_request_ids: JSON.stringify(ids),
    }, nowMs);
    this.event("keepalive.compact", threadId, patched.project_id, {
      reason,
      contextTokens: patched.context_tokens,
      outcome: close.kind === "confirmed" ? "confirmed" : "failed",
      ...(close.kind === "failed" ? { error: close.error } : {}),
    }, nowMs);
    return patched;
  }

  private async markCompactCallFailed(threadId: string, state: KeepAliveStateRow, reason: string, error: string, nowMs: number): Promise<void> {
    this.patch(threadId, state.role, {
      compact_requested_at: null,
      compact_pre_seq: null,
      compact_request_id: null,
      compact_turn_id: null,
    }, nowMs);
    this.event("keepalive.compact", threadId, state.project_id, {
      reason,
      contextTokens: state.context_tokens,
      outcome: "failed",
      error,
    }, nowMs);
  }

  private async requestCompaction(
    threadId: string,
    state: KeepAliveStateRow,
    reason: string,
    contextTokens: number | null,
    extra: Record<string, unknown>,
    nowMs: number,
    markTurnEnd: boolean,
  ): Promise<{ requested: boolean; preSeq: number }> {
    const preSeq = await this.journalTipSeq(threadId);
    this.store().metaSet(`keepalive_compact:${threadId}`, String(nowMs));
    this.store().metaSet(`keepalive_compact_reason:${threadId}`, reason);
    let st = this.patch(threadId, state.role, {
      compact_requested_at: nowMs,
      compact_pre_seq: String(preSeq),
      compact_request_id: null,
      compact_turn_id: null,
      episode_pre_seq: String(preSeq),
      episode_request_ids: "[]",
      ...(markTurnEnd ? { last_compact_turn_end: state.turn_end_at } : {}),
    }, nowMs);
    try {
      await this.deps.threads.compact({ threadId });
      this.event("keepalive.compact", threadId, st.project_id, {
        reason,
        contextTokens,
        outcome: "requested",
        ...extra,
      }, nowMs);
      return { requested: true, preSeq };
    } catch (e) {
      await this.markCompactCallFailed(threadId, st, reason, describeError(e), nowMs);
      return { requested: false, preSeq };
    }
  }

  private isRealRequest(ev: KeepAliveJournalEvent, state: KeepAliveStateRow): boolean {
    if (ev.type !== "client/turn/requested") return false;
    if (requestText(ev).startsWith(KEEPALIVE_PREFIX)) return false;
    const rid = requestIdOf(ev);
    if (rid && (parseEpisodeIds(state.episode_request_ids).includes(rid) || this.knownCompactIds(state.thread_id).has(rid))) return false;
    if (state.compact_pre_seq != null && ev.seq > Number(state.compact_pre_seq) && isCompactRequest(ev)) return false;
    return true;
  }

  /** §36.4 (PLUG-509, PLUG-529): genuine human turn predicate for warm session retention (all visible roots). */
  private isHumanTurnRequest(ev: KeepAliveJournalEvent, state: KeepAliveStateRow): boolean {
    if (!this.isRealRequest(ev, state)) return false;
    if (isCompactRequest(ev) || hasCompactCommandMention(ev)) return false;
    const text = requestText(ev);
    if (/^\/compact(?:\s|$)/i.test(text)) return false;
    if (text.startsWith("[orchestrator") || text.startsWith("[bb message from thread:")) return false;
    const d = asObj(ev.data);
    if (typeof d?.initiator === "string" && d.initiator !== "user") return false;
    if (d?.senderThreadId) return false;
    // §36.4 isHumanTurnRequest п.5 (PLUG-568): turns requested by the
    // orchestrator itself or by automations are not the owner's word. Other
    // plugins may carry the owner's own messages, so they stay human.
    if (d?.originPluginId === "orchestrator" || d?.originPluginId === "automations") return false;
    return true;
  }

  private async findRealRequests(
    threadId: string,
    state: KeepAliveStateRow,
    afterAt: number,
    inclusiveAfterAt = false,
  ): Promise<KeepAliveJournalEvent[]> {
    const afterSeq = Number(state.journal_seq ?? 0) || 0;
    let events: KeepAliveJournalEvent[] = [];
    try {
      events = await this.readJournalAfter(threadId, afterSeq, ["client/turn/requested"]);
    } catch { return []; }
    return events.filter((ev) => {
      if (inclusiveAfterAt ? ev.createdAt < afterAt : ev.createdAt <= afterAt) return false;
      return this.isRealRequest(ev, state);
    });
  }

  private emitSkip(state: KeepAliveStateRow, reason: string, nowMs: number, extra: Record<string, unknown> = {}): void {
    const turnEnd = state.turn_end_at ?? 0;
    const key = `${reason}:${turnEnd}`;
    if (state.last_skip_key === key) return;
    this.patch(state.thread_id, state.role, { last_skip_key: key }, nowMs);
    this.event("keepalive.skip", state.thread_id, state.project_id, { reason, turnEnd, ...extra }, nowMs);
  }

  /** §36.4 rules 6b/16: final race check, dedupe and send through the same seam as reminders. */
  private async sendKeepAliveMessage(params: {
    threadId: string;
    role: string;
    profileKey: string;
    trigger: "warm" | "limit-reset";
    state: KeepAliveStateRow;
    threadDto: KeepAliveThreadDto;
    contextTokens?: number;
    usedPercent?: number | null;
    nowMs: number;
    decisionTurnEnd: number | null;
    prebuiltSummary?: ReturnType<typeof buildKeepAliveSummary>;
  }): Promise<{ outcome: "sent" | "failed" | "cancelled" }> {
    const { threadId, role, profileKey, trigger, state, threadDto, contextTokens, usedPercent, nowMs, decisionTurnEnd } = params;
    const store = this.store();
    const projectId = threadDto.projectId ?? state.project_id ?? null;
    let fresh: KeepAliveThreadDto;
    try { fresh = await this.deps.threads.get({ threadId }); } catch { return { outcome: "cancelled" }; }
    if (!isVisibleRootDto(fresh, {
      allowOwnRootOrchestrator: role === "orchestrator",
      allowHandoffSuccessor: store.handoffInherited(threadId),
    })) return { outcome: "cancelled" };
    if (fresh.status !== "idle" || (fresh.queuedMessageCount ?? 0) > 0) return { outcome: "cancelled" };
    if ((fresh.providerId ?? null) !== (threadDto.providerId ?? null)) return { outcome: "cancelled" };

    let current = store.keepAliveGet(threadId);
    if (!current || current.ping_in_flight !== 0) return { outcome: "cancelled" };
    if (trigger === "warm") {
      if (current.mode !== "warm" || current.last_ping_turn_end === decisionTurnEnd) return { outcome: "cancelled" };
    } else {
      if (current.mode !== "asleep" || current.sleep_reason !== "limit" || current.last_limit_reset_sleep_at === current.asleep_at) return { outcome: "cancelled" };
    }
    const journalTurnEnd = await this.computeTurnEnd(threadId, current);
    if (journalTurnEnd !== decisionTurnEnd) return { outcome: "cancelled" };

    const summary = params.prebuiltSummary ?? buildKeepAliveSummary(store, threadId, role, {
      summaryEventId: current.summary_event_id,
      summaryTransitionId: current.summary_transition_id,
      lastPingAt: current.last_ping_at,
    }, this.deps.t);
    const wasRead = fresh.lastReadAt != null && (fresh.latestAttentionAt == null || fresh.lastReadAt >= fresh.latestAttentionAt) ? 1 : 0;
    const pingChanged = summary.hasChanges ? 1 : 0;
    store.metaSet(`keepalive_ping_trigger:${threadId}`, trigger);
    current = this.patch(threadId, role, {
      ping_in_flight: 1,
      last_ping_at: nowMs,
      ...(trigger === "warm" ? { last_ping_turn_end: decisionTurnEnd } : { last_limit_reset_sleep_at: current.asleep_at }),
      was_read: wasRead,
      ping_changed: pingChanged,
    }, nowMs);

    const header = this.deps.t(trigger === "warm" ? "keepalive.pingHeader" : "keepalive.limitResetHeader");
    const footer = this.deps.t(trigger === "warm" ? "keepalive.pingFooter" : "keepalive.limitResetFooter");
    const lines = summary.hasChanges
      ? summary.lines.map((l) => l.startsWith("- ") ? l : `- ${l}`).join("\n")
      : this.deps.t("keepalive.noChanges");
    const text = this.deps.t(trigger === "warm" ? "keepalive.ping" : "keepalive.limitReset", { header, lines, footer });
    try {
      await this.deps.threads.send({
        threadId,
        mode: "queue-if-active",
        input: [{ type: "text", text, mentions: [] }],
      });
      const newLastEventAt = Math.max(current.last_event_at ?? 0, summary.maxEventAt);
      this.patch(threadId, role, {
        summary_event_id: summary.newSummaryEventId,
        summary_transition_id: summary.newSummaryTransitionId,
        ...(newLastEventAt > (current.last_event_at ?? 0) ? { last_event_at: newLastEventAt } : {}),
      }, nowMs);
      this.event("keepalive.ping", threadId, projectId, {
        role,
        trigger,
        outcome: "sent",
        profileKey,
        contextTokens: contextTokens ?? current.context_tokens,
        changed: summary.hasChanges,
        summaryLines: summary.lines.length,
        usedPercent: usedPercent ?? null,
      }, nowMs);
      return { outcome: "sent" };
    } catch (e) {
      this.patch(threadId, role, { ping_in_flight: 0 }, nowMs);
      store.metaSet(`keepalive_ping_trigger:${threadId}`, "");
      this.event("keepalive.ping", threadId, projectId, {
        role,
        trigger,
        outcome: "failed",
        error: describeError(e),
        profileKey,
        contextTokens: contextTokens ?? current.context_tokens,
        changed: summary.hasChanges,
        summaryLines: summary.lines.length,
        usedPercent: usedPercent ?? null,
      }, nowMs);
      return { outcome: "failed" };
    }
  }

  /**
   * §36.0 п.1в / §36.2 п.1: the fallback model source — `threads.context()`
   * snapshot. The caller owns the per-pass budget of 20 reads (§36.6 п.2).
   * `context_checked_at` records the actual read time.
   */
  private async readSnapshotModel(
    threadId: string,
    role: string,
    nowMs: number,
  ): Promise<{ context: KeepAliveThreadContextResult | null; model: string | null }> {
    let context: KeepAliveThreadContextResult | null = null;
    try {
      context = await this.deps.threads.context({ threadId });
      this.patch(threadId, role, { context_checked_at: nowMs }, nowMs);
    } catch {}
    return { context, model: context?.usage?.snapshot?.model ?? null };
  }

  private async ensureState(threadId: string, role: string, dto: KeepAliveThreadDto, nowMs: number): Promise<KeepAliveStateRow> {
    const existing = this.store().keepAliveGet(threadId);
    if (existing) return existing;
    let initialTurnEnd: number | null = null;
    let tipSeq = 0;
    try {
      const tipTurn = await this.deps.threads.events.list({ threadId, order: "desc", types: ["turn/completed"], limit: "1" });
      initialTurnEnd = tipTurn[0]?.createdAt ?? null;
      tipSeq = Number(tipTurn[0]?.seq ?? 0) || 0;
    } catch {}
    try { tipSeq = Math.max(tipSeq, await this.journalTipSeq(threadId)); } catch {}
    let initialHumanTurnAt: number | null = null;
    const installedAt = Number(this.store().metaGet("keepalive_installed_at") ?? 0);
    try {
      const reqs = await this.deps.threads.events.list({
        threadId,
        order: "desc",
        types: ["client/turn/requested"],
        limit: String(JOURNAL_PAGE),
      });
      const stubState = {
        thread_id: threadId,
        episode_request_ids: null,
        compact_pre_seq: null,
      } as KeepAliveStateRow;
      for (const ev of reqs) {
        if (ev.createdAt >= installedAt && this.isHumanTurnRequest(ev, stubState)) {
          initialHumanTurnAt = Math.max(initialHumanTurnAt ?? 0, ev.createdAt);
        }
      }
    } catch {}
    this.store().keepAliveUpsert({
      thread_id: threadId,
      role,
      project_id: dto.projectId ?? null,
      project_checked_at: nowMs,
      profile_key: null,
      mode: "warm",
      warm_since: nowMs,
      turn_end_at: initialTurnEnd,
      last_event_at: initialTurnEnd,
      last_human_turn_at: initialHumanTurnAt,
      summary_event_id: this.store().maxEventId(),
      summary_transition_id: this.store().maxTaskTransitionId(),
      journal_seq: String(tipSeq),
    }, nowMs);
    return this.store().keepAliveGet(threadId)!;
  }

  private async transitionSleep(
    state: KeepAliveStateRow,
    reason: "no-open-work" | "max-warm" | "limit",
    compactRequested: boolean,
    nowMs: number,
    opts: {
      eventExtra?: Record<string, unknown>;
      sleepWindow?: string | null;
      sleepResetsAt?: number | null;
      journalSeq?: number;
    } = {},
  ): Promise<void> {
    const fresh = this.store().keepAliveGet(state.thread_id);
    const compactPreSeq = fresh?.compact_pre_seq != null ? Number(fresh.compact_pre_seq) : null;
    const journalSeq = opts.journalSeq ?? compactPreSeq ?? await this.journalTipSeq(state.thread_id);
    this.patch(state.thread_id, state.role, {
      mode: "asleep",
      asleep_at: nowMs,
      sleep_reason: reason,
      sleep_window: opts.sleepWindow ?? null,
      sleep_resets_at: opts.sleepResetsAt ?? null,
      journal_seq: String(journalSeq),
    }, nowMs);
    this.event("keepalive.sleep", state.thread_id, state.project_id, {
      reason,
      compactRequested,
      ...(opts.eventExtra ?? {}),
    }, nowMs);
  }

  /** §43.2 / §36.14 (PLUG-553): immediately put an existing keepalive row to
   * sleep without compact or SDK calls when a thread's role is set to `none`. */
  onRoleRemoved(threadId: string, at: number = this.now()): void {
    const store = this.store();
    const existing = store.keepAliveGet(threadId);
    if (!existing) return;
    store.keepAliveUpsert({
      thread_id: threadId,
      role: existing.role,
      mode: "asleep",
      asleep_at: at,
      sleep_reason: null,
      last_human_turn_at: null,
      warm_since: null,
      ping_in_flight: 0,
      compact_requested_at: null,
      compact_pre_seq: null,
      compact_request_id: null,
      compact_turn_id: null,
    }, at);
    store.metaDelete(`keepalive_compact:${threadId}`);
    this.event("keepalive.sleep", threadId, existing.project_id, {
      reason: "role-removed",
      compactRequested: false,
    }, at);
  }

  /** §36.4/§36.6: one serialized keepalive pass. */
  async keepAlivePass(nowMs: number = this.now()): Promise<void> {
    const store = this.store();
    const { config } = this.currentKeepAlive();
    const enabledLast = store.metaGet("keepalive_enabled_last");
    if (!config.enabled) {
      if (enabledLast !== "false") store.metaSet("keepalive_enabled_last", "false");
      return;
    }
    if (enabledLast !== "true") {
      store.metaSet("keepalive_installed_at", String(nowMs));
      store.metaSet("keepalive_enabled_last", "true");
      store.keepAliveResetAll();
    }
    const installedAt = Number(store.metaGet("keepalive_installed_at") ?? nowMs);
    const { profiles } = this.currentProfiles();
    const roles = new Map<string, string>();
    const existingByThread = new Map<string, KeepAliveStateRow>();
    for (const r of [
      ...(store.listThreadRoles?.({ role: "orchestrator" }) ?? []),
      ...(store.listThreadRoles?.({ role: "architect" }) ?? []),
    ]) {
      const localRole = resolveLocalRootRole(store, r.thread_id);
      if (localRole && isClassARole(localRole)) roles.set(r.thread_id, localRole);
    }
    for (const st of store.keepAliveList()) {
      const localRole = resolveLocalRootRole(store, st.thread_id);
      if (!localRole) {
        store.keepAliveDelete(st.thread_id);
        continue;
      }
      if (st.role !== localRole) {
        const synced = this.patch(st.thread_id, localRole, {}, nowMs);
        existingByThread.set(st.thread_id, synced);
      } else {
        existingByThread.set(st.thread_id, st);
      }
      roles.set(st.thread_id, localRole);
    }
    const rolePriority = (role: string): number =>
      role === "orchestrator" ? 0 : role === "architect" ? 1 : 2;
    const candidates = [...roles.entries()].sort(([a, roleA], [b, roleB]) => {
      const ca = existingByThread.get(a)?.context_checked_at ?? 0;
      const cb = existingByThread.get(b)?.context_checked_at ?? 0;
      if (ca !== cb) return ca - cb;
      return rolePriority(roleA) - rolePriority(roleB);
    });
    let contextBudget = 20;

    for (const [threadId, role] of candidates) {
      const classA = isClassARole(role);
      const existingState = existingByThread.get(threadId) ?? store.keepAliveGet(threadId);
      if (!classA && existingState?.mode === "asleep") {
        if (existingState.compact_requested_at != null) {
          await this.scanCompact(threadId, existingState, nowMs);
        }
        continue;
      }
      let dto: KeepAliveThreadDto;
      try { dto = await this.deps.threads.get({ threadId }); } catch { continue; }
      if (!isVisibleRootDto(dto, {
        allowOwnRootOrchestrator: role === "orchestrator",
        allowHandoffSuccessor: store.handoffInherited(threadId),
      })) {
        if (existingState) store.keepAliveDelete(threadId);
        continue;
      }
      let state = await this.ensureState(threadId, role, dto, nowMs);
      const projectId = dto.projectId ?? state.project_id ?? null;
      const needProjectCheck = !state.project_checked_at || nowMs - state.project_checked_at > 10 * 60_000;
      if (needProjectCheck || state.project_id !== projectId) {
        state = this.patch(threadId, role, { project_id: projectId, project_checked_at: nowMs }, nowMs);
      }

      if (state.ping_in_flight === 1) {
        if (nowMs - (state.last_ping_at ?? 0) > 10 * 60_000 && dto.status === "idle" && (dto.queuedMessageCount ?? 0) === 0) {
          const { turnEnd: freshEnd, closeEpisode } = await this.computeTurnEndWithEpisode(threadId, state);
          state = this.patch(threadId, role, {
            ping_in_flight: 0,
            turn_end_at: freshEnd,
            ...(closeEpisode ? { episode_pre_seq: null } : {}),
          }, nowMs);
          this.emitSkip(state, "ping-stuck", nowMs);
        }
        continue;
      }

      state = await this.scanCompact(threadId, state, nowMs);

      if (state.mode === "asleep") {
        if (!classA) continue;
        // §36.4 rule 3 before 6а/6б (§36.1 п.2): the profile is re-selected
        // against the active cacheProfiles; no profile → profile_key = NULL,
        // nothing else (no wake bookkeeping, no limit-reset message).
        const providerId = dto.providerId ?? null;
        const ownsKey = (key: string | null): key is string =>
          !!key && !!providerId && (key === providerId || key.startsWith(`${providerId}/`));
        let sleepKey: string | null = null;
        // §36.6 п.2: at most one threads.context() read per thread per pass —
        // a snapshot read for the profile (case «б») is reused by L3 (case «в»).
        let sleepOptsModel: string | null | undefined;
        let sleepSnapshotModel: string | null | undefined;
        if (providerId && Object.keys(profiles).some(ownsKey)) {
          if (ownsKey(state.profile_key) && profiles[state.profile_key]) {
            sleepKey = state.profile_key;
          } else {
            let sleepModel: string | null = null;
            try { sleepModel = (await this.deps.threads.defaultExecutionOptions({ threadId }))?.model ?? null; } catch {}
            sleepOptsModel = sleepModel;
            // §36.2 п.1: model unknown from the last turn's options → the
            // threads.context() snapshot, same as the warm branch, within the
            // per-pass budget (§36.6 п.2). Budget exhausted → the profile is
            // not decided this pass: profile_key stays, retry next pass.
            if (!sleepModel && Object.keys(profiles).some((k) => k.startsWith(`${providerId}/`))) {
              if (contextBudget <= 0) continue;
              contextBudget--;
              ({ model: sleepModel } = await this.readSnapshotModel(threadId, role, nowMs));
              sleepSnapshotModel = sleepModel;
            }
            sleepKey = selectProfile(profiles, providerId, sleepModel)?.key ?? null;
          }
        }
        if (!sleepKey) {
          if (state.profile_key !== null) this.patch(threadId, role, { profile_key: null }, nowMs);
          continue;
        }
        if (state.profile_key !== sleepKey) state = this.patch(threadId, role, { profile_key: sleepKey }, nowMs);
        const reals = await this.findRealRequests(threadId, state, state.asleep_at ?? 0, false);
        if (reals.length > 0) {
          const firstReal = reals[0]!;
          const lastReal = reals[reals.length - 1]!;
          const humanReals = reals.filter((ev) => this.isHumanTurnRequest(ev, state));
          const lastHuman = humanReals.length > 0 ? humanReals[humanReals.length - 1]! : null;
          const { turnEnd, closeEpisode } = await this.computeTurnEndWithEpisode(threadId, state);
          state = this.patch(threadId, role, {
            mode: "warm",
            warm_since: nowMs,
            turn_end_at: turnEnd,
            last_event_at: lastReal.createdAt,
            ...(lastHuman
              ? { last_human_turn_at: Math.max(state.last_human_turn_at ?? 0, lastHuman.createdAt) }
              : {}),
            sleep_reason: null,
            sleep_window: null,
            sleep_resets_at: null,
            journal_seq: String(lastReal.seq),
            ...(closeEpisode ? { episode_pre_seq: null } : {}),
          }, nowMs);
          this.event("keepalive.wake", threadId, projectId, { reason: "turn", turnSeq: firstReal.seq }, nowMs);
          continue;
        }
        if (state.sleep_reason === "limit") {
          const profileModel = state.profile_key?.includes("/")
            ? state.profile_key.slice(state.profile_key.indexOf("/") + 1)
            : null;
          const entry = dto.providerId ? this.usageCache?.[dto.providerId] : null;
          let reset = false;
          let percent: number | null = null;
          if (entry && entry.status === "ok" && entry.fetchedAt > (state.asleep_at ?? 0) && nowMs - entry.fetchedAt <= USAGE_STALE_MS) {
            let threadModel: string | null = profileModel;
            if (!threadModel && entry.windows.some((w) => w.model)) {
              if (sleepOptsModel !== undefined) {
                threadModel = sleepOptsModel;
              } else {
                try { threadModel = (await this.deps.threads.defaultExecutionOptions({ threadId }))?.model ?? null; } catch {}
              }
              if (!threadModel) {
                if (sleepSnapshotModel !== undefined) {
                  // Case «б» already read the snapshot this pass — no second call.
                  threadModel = sleepSnapshotModel;
                } else {
                  // §36.6 п.2в: the L3 snapshot read shares the per-pass budget.
                  // Exhausted → L3 is not decided this pass: no message, no
                  // wake, the thread stays asleep/limit until the next pass.
                  if (contextBudget <= 0) continue;
                  contextBudget--;
                  ({ model: threadModel } = await this.readSnapshotModel(threadId, role, nowMs));
                }
              }
            }
            const windows = applicableWindows(entry, threadModel);
            const target = windows.find((w) => w.key === state.sleep_window);
            if (target) {
              const resetTimeOk = state.sleep_resets_at == null || nowMs >= state.sleep_resets_at;
              const max = windows.reduce((m, w) => Math.max(m, w.usedPercent), 0);
              percent = max;
              reset = resetTimeOk && target.usedPercent < config.sleepThreshold && max < config.sleepThreshold;
            }
          }
          if (reset && state.last_limit_reset_sleep_at !== state.asleep_at && dto.status === "idle" && (dto.queuedMessageCount ?? 0) === 0) {
            const open = keepAliveOpenWork(store, threadId, role, this.deps.trackerTaskClosed, state.project_id);
            // §36.4 rule 6б (PLUG-568): L3 also needs the role's warm switch.
            if (open && this.warmEnabled(role)) {
              const sent = await this.sendKeepAliveMessage({
                threadId,
                role,
                profileKey: state.profile_key ?? "",
                trigger: "limit-reset",
                state,
                threadDto: dto,
                usedPercent: percent,
                nowMs,
                decisionTurnEnd: state.turn_end_at,
              });
              if (sent.outcome === "sent") {
                this.patch(threadId, role, {
                  mode: "warm",
                  warm_since: nowMs,
                  last_event_at: nowMs,
                  sleep_reason: null,
                  sleep_window: null,
                  sleep_resets_at: null,
                }, nowMs);
                this.event("keepalive.wake", threadId, projectId, { reason: "limit-reset" }, nowMs);
              }
            }
          }
        }
        continue;
      }

      const turnEnd = state.turn_end_at;
      if (turnEnd == null || turnEnd < installedAt) continue;

      let model: string | null = null;
      let opts: { model?: string } | null = null;
      try { opts = await this.deps.threads.defaultExecutionOptions({ threadId }); } catch {}
      model = opts?.model ?? null;
      let cachedContext: KeepAliveThreadContextResult | null = null;
      // §36.6 п.2а: a rule-8 snapshot read is reused on rule 10 (even when it
      // failed) — at most one threads.context() call per thread per pass.
      let contextRead = false;
      if (!model && dto.providerId) {
        const ttlCandidates = Object.entries(profiles)
          .filter(([key]) => key === dto.providerId || key.startsWith(`${dto.providerId}/`))
          .map(([, p]) => p.ttlMinutes * 60_000);
        const maxTtl = ttlCandidates.length ? Math.max(...ttlCandidates) : 0;
        if (maxTtl && nowMs >= turnEnd + maxTtl) {
          this.emitSkip(state, "cache-expired", nowMs);
          if (!classA) store.keepAliveDelete(threadId);
          continue;
        }
        const needsModel = Object.keys(profiles).some((k) => k.startsWith(`${dto.providerId}/`));
        if (needsModel) {
          if (contextBudget <= 0) continue;
          contextBudget--;
          ({ context: cachedContext, model } = await this.readSnapshotModel(threadId, role, nowMs));
          contextRead = true;
        }
      }

      const match = selectProfile(profiles, dto.providerId, model);
      if (!match) {
        if (!classA) {
          store.keepAliveDelete(threadId);
        } else if (state.profile_key !== null) {
          state = this.patch(threadId, role, { profile_key: null }, nowMs);
        }
        continue;
      }
      if (state.profile_key !== match.key) state = this.patch(threadId, role, { profile_key: match.key }, nowMs);
      const profile = match.profile;
      const due = turnEnd + (profile.ttlMinutes - profile.marginMinutes) * 60_000;
      const cold = turnEnd + profile.ttlMinutes * 60_000;
      if (nowMs >= cold) {
        this.emitSkip(state, "cache-expired", nowMs);
        if (!classA) store.keepAliveDelete(threadId);
        continue;
      }
      if (dto.status !== "idle" || (dto.queuedMessageCount ?? 0) > 0) {
        if (nowMs >= due) this.emitSkip(state, "thread-busy", nowMs);
        continue;
      }

      let ctx = cachedContext;
      if (!contextRead) {
        if (contextBudget <= 0) continue;
        contextBudget--;
        try { ctx = await this.deps.threads.context({ threadId }); } catch { ctx = null; }
      }
      state = this.patch(threadId, role, { context_checked_at: nowMs }, nowMs);
      if (!ctx?.usage) { this.emitSkip(state, "context-unknown", nowMs); continue; }
      const usedTokens = ctx.usage.usedTokens;
      state = this.patch(threadId, role, { context_tokens: usedTokens }, nowMs);
      if (usedTokens < profile.minContextTokens) { this.emitSkip(state, "context-small", nowMs); continue; }

      const usageMax = findUsageMax(this.usageCache, dto.providerId, model, nowMs);
      if (usageMax && usageMax.maxPercent >= config.limitSkipPercent) {
        this.emitSkip(state, "limit", nowMs, { usedPercent: usageMax.maxPercent, window: usageMax.window });
        if (nowMs >= due) {
          await this.transitionSleep(state, "limit", false, nowMs, {
            eventExtra: { usedPercent: usageMax.maxPercent, window: usageMax.window, stage: "skip" },
            sleepWindow: usageMax.window,
            sleepResetsAt: usageMax.resetsAtMs,
          });
        }
        continue;
      }

      // §36.4 rule 12 (PLUG-504, PLUG-509): silence window strictly [due, cold);
      // neither L1 stage 1 nor L2 nor sleep runs before due.
      if (nowMs < due) continue;

      // §36.4 rule 12a (PLUG-509): L1 stage 1 preemptive compaction strictly inside [due, cold).
      if (
        usageMax &&
        config.limitCompactPercent !== null &&
        usageMax.maxPercent >= config.limitCompactPercent
      ) {
        let compactRequested = false;
        let sleepSeq: number | undefined;
        if (profile.compactOnSleep !== false && state.last_compact_turn_end !== turnEnd) {
          const res = await this.requestCompaction(threadId, state, "limit", usedTokens, {
            usedPercent: usageMax.maxPercent,
            window: usageMax.window,
          }, nowMs, true);
          compactRequested = res.requested;
          sleepSeq = res.preSeq;
        }
        await this.transitionSleep(state, "limit", compactRequested, nowMs, {
          eventExtra: { usedPercent: usageMax.maxPercent, window: usageMax.window, stage: "compact" },
          sleepWindow: usageMax.window,
          sleepResetsAt: usageMax.resetsAtMs,
          journalSeq: sleepSeq,
        });
        continue;
      }

      const openWork = classA
        ? keepAliveOpenWork(store, threadId, role, this.deps.trackerTaskClosed, state.project_id)
        : false;
      const recentHumanSession =
        state.last_human_turn_at != null &&
        nowMs - state.last_human_turn_at < profile.maxWarmHours * 3_600_000;
      const activeSession = openWork || recentHumanSession;
      const summary = activeSession
        ? buildKeepAliveSummary(store, threadId, role, {
            summaryEventId: state.summary_event_id,
            summaryTransitionId: state.summary_transition_id,
            lastPingAt: state.last_ping_at,
          }, this.deps.t)
        : null;
      const effectiveLastEvent = Math.max(
        state.last_event_at ?? turnEnd,
        state.last_human_turn_at ?? 0,
        summary?.maxEventAt ?? 0,
      );
      const maxWarm = nowMs - effectiveLastEvent >= profile.maxWarmHours * 3_600_000;

      // §36.4 rule 13 (PLUG-504, PLUG-509, PLUG-529): sleep check runs BEFORE L2 inside [due, cold).
      if (!activeSession || maxWarm) {
        const reason = maxWarm ? ("max-warm" as const) : ("no-open-work" as const);
        let compactRequested = false;
        let sleepSeq: number | undefined;
        if (profile.compactOnSleep !== false && state.last_compact_turn_end !== turnEnd) {
          const res = await this.requestCompaction(threadId, state, reason, usedTokens, {}, nowMs, true);
          compactRequested = res.requested;
          sleepSeq = res.preSeq;
        }
        await this.transitionSleep(state, reason, compactRequested, nowMs, { journalSeq: sleepSeq });
        continue;
      }

      // §36.4 rule 14 (PLUG-504, PLUG-509, PLUG-529): L2 size compaction strictly inside [due, cold) for warm visible root threads with activeSession.
      if (profile.compactAtTokens != null && usedTokens >= profile.compactAtTokens && state.last_compact_turn_end !== turnEnd) {
        await this.requestCompaction(threadId, state, "size", usedTokens, {}, nowMs, true);
        continue;
      }

      // §36.4 rule 15 (PLUG-568): warm ping only for roles whose switch is on;
      // a switched-off role stays warm until the next turn or cache-expired.
      if (!this.warmEnabled(role)) continue;
      if (state.last_ping_turn_end === turnEnd) continue;
      await this.sendKeepAliveMessage({
        threadId,
        role,
        profileKey: match.key,
        trigger: "warm",
        state,
        threadDto: dto,
        contextTokens: usedTokens,
        usedPercent: usageMax?.maxPercent ?? null,
        nowMs,
        decisionTurnEnd: turnEnd,
        prebuiltSummary: summary ?? undefined,
      });
    }
  }

  /** §36.5 п.3/§36.8: idle handler runs strictly after the coordinator watchdog. */
  async onThreadIdle(thread: { id: string }): Promise<void> {
    const store = this.store();
    const localRole = resolveLocalRootRole(store, thread.id);
    if (!localRole) {
      if (store.keepAliveGet(thread.id)) store.keepAliveDelete(thread.id);
      return;
    }
    const classA = isClassARole(localRole);
    let state = store.keepAliveGet(thread.id);
    const nowMs = this.now();
    let matchedProfileKey: string | null = null;

    if (!classA) {
      const { config } = this.currentKeepAlive();
      if (!config.enabled) return;
      let dto: KeepAliveThreadDto;
      try { dto = await this.deps.threads.get({ threadId: thread.id }); } catch { return; }
      const { profiles } = this.currentProfiles();
      const providerId = dto.providerId ?? null;
      const hasProviderProfile = Boolean(
        providerId && Object.keys(profiles).some((k) => k === providerId || k.startsWith(`${providerId}/`)),
      );
      if (!isVisibleRootDto(dto, { allowHandoffSuccessor: store.handoffInherited(thread.id) }) || !hasProviderProfile) {
        if (state) store.keepAliveDelete(thread.id);
        return;
      }
      let model: string | null = null;
      try { model = (await this.deps.threads.defaultExecutionOptions({ threadId: thread.id }))?.model ?? null; } catch {}
      matchedProfileKey = selectProfile(profiles, providerId, model)?.key ?? null;
      if (!state) {
        state = await this.ensureState(thread.id, localRole, dto, nowMs);
        if (matchedProfileKey != null && state.profile_key !== matchedProfileKey) {
          this.patch(thread.id, localRole, { profile_key: matchedProfileKey }, nowMs);
        }
        return;
      }
    } else if (!state) {
      const { config } = this.currentKeepAlive();
      if (!config.enabled) return;
      let dto: KeepAliveThreadDto;
      try { dto = await this.deps.threads.get({ threadId: thread.id }); } catch { return; }
      if (!isVisibleRootDto(dto, {
        allowOwnRootOrchestrator: localRole === "orchestrator",
        allowHandoffSuccessor: store.handoffInherited(thread.id),
      })) return;
      await this.ensureState(thread.id, localRole, dto, nowMs);
      return;
    }

    state = await this.scanCompact(thread.id, state, nowMs);
    const { turnEnd, closeEpisode } = await this.computeTurnEndWithEpisode(thread.id, state);

    const installedAt = Number(store.metaGet("keepalive_installed_at") ?? 0);
    const afterAt = state.mode === "asleep" ? (state.asleep_at ?? 0) : installedAt;
    const reals = await this.findRealRequests(thread.id, state, afterAt, state.mode !== "asleep");
    const firstReal = reals[0] ?? null;
    const lastReal = reals.length > 0 ? reals[reals.length - 1]! : null;
    const humanReals = reals.filter((ev) => this.isHumanTurnRequest(ev, state!));
    const lastHuman = humanReals.length > 0 ? humanReals[humanReals.length - 1]! : null;
    const patch: Partial<KeepAliveStateRow> = {
      turn_end_at: turnEnd,
      ...(lastReal ? { journal_seq: String(lastReal.seq) } : {}),
      ...(closeEpisode ? { episode_pre_seq: null } : {}),
      ...(!classA && matchedProfileKey != null && state.profile_key !== matchedProfileKey ? { profile_key: matchedProfileKey } : {}),
    };
    if (lastReal) {
      patch.last_event_at = Math.max(state.last_event_at ?? 0, lastReal.createdAt);
    }
    if (lastHuman) {
      patch.last_human_turn_at = Math.max(state.last_human_turn_at ?? 0, lastHuman.createdAt);
    }

    if (state.mode === "asleep") {
      if (firstReal && lastReal && lastReal.createdAt > (state.asleep_at ?? 0)) {
        Object.assign(patch, {
          mode: "warm",
          warm_since: nowMs,
          sleep_reason: null,
          sleep_window: null,
          sleep_resets_at: null,
          ping_in_flight: 0,
        });
        this.patch(thread.id, localRole, patch, nowMs);
        this.event("keepalive.wake", thread.id, state.project_id, { reason: "turn", turnSeq: firstReal.seq }, nowMs);
      } else if (closeEpisode || state.role !== localRole) {
        this.patch(thread.id, localRole, { ...(closeEpisode ? { episode_pre_seq: null } : {}) }, nowMs);
      }
      return;
    }

    const trigger = store.metaGet(`keepalive_ping_trigger:${thread.id}`);
    if (state.ping_in_flight === 1 && state.was_read === 1 && state.ping_changed === 0 && trigger === "warm") {
      try { await this.deps.threads.markRead({ threadId: thread.id }); } catch (e) {
        this.deps.log?.warn?.(`keepalive: markRead failed: ${describeError(e)}`);
      }
    }
    Object.assign(patch, { ping_in_flight: 0, was_read: 0, ping_changed: 0 });
    store.metaSet(`keepalive_ping_trigger:${thread.id}`, "");
    this.patch(thread.id, localRole, patch, nowMs);
  }

  /** §36.5 п.3 (PLUG-504): remove keepalive state on thread.archived / thread.deleted. */
  async onThreadGone(thread: { id: string }): Promise<void> {
    if (!thread?.id) return;
    if (this.store().keepAliveGet(thread.id)) {
      this.store().keepAliveDelete(thread.id);
    }
  }

  /** §36.8 п.4в/§36.5 п.3: failed ping/compaction never leaves a stuck flight flag. */
  async onThreadFailed(thread: { id: string }): Promise<void> {
    const state = this.store().keepAliveGet(thread.id);
    if (!state) return;
    const nowMs = this.now();
    if (state.compact_requested_at != null) {
      let ids = parseEpisodeIds(state.episode_request_ids);
      if (state.compact_pre_seq != null) {
        try {
          const events = await this.readJournalAfter(thread.id, Number(state.compact_pre_seq) || 0, ["client/turn/requested"]);
          const candidates = events.filter(isCompactRequest).map((e) => requestIdOf(e)).filter((x): x is string => Boolean(x));
          ids = [...new Set([...ids, ...candidates])];
          this.rememberCompactIds(thread.id, ids);
        } catch {}
      }
      const reason = this.store().metaGet(`keepalive_compact_reason:${thread.id}`) ?? "no-open-work";
      this.patch(thread.id, state.role, {
        compact_requested_at: null,
        compact_pre_seq: null,
        compact_request_id: null,
        compact_turn_id: null,
        episode_request_ids: JSON.stringify(ids),
        ping_in_flight: 0,
      }, nowMs);
      this.event("keepalive.compact", thread.id, state.project_id, {
        reason,
        contextTokens: state.context_tokens,
        outcome: "failed",
        error: "thread-failed",
      }, nowMs);
    } else if (state.ping_in_flight === 1) {
      this.patch(thread.id, state.role, { ping_in_flight: 0 }, nowMs);
    }
  }
}

function pad2(n: number): string { return n < 10 ? `0${n}` : String(n); }
function formatHHMM(ms: number | null | undefined): string {
  if (ms == null) return "--:--";
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** §36.10: status block, local state only. */
export function getKeepAliveStatus(
  store: DelegationStore,
  acceptedKeepAliveRaw: string | undefined,
  acceptedCacheProfilesRaw: string | undefined,
  usageErrors: string[] = [],
  t: T = createT("ru"),
  warmSettings?: Record<string, unknown>,
): {
  enabled: boolean;
  limitCompactPercent: number | null;
  limitSkipPercent: number;
  /** §36.2а п.7: enabled warm switches in table order, `none` for chats without a role. */
  warmRoles: string[];
  errors: string[];
  threads: Array<{
    threadId: string;
    role: string;
    profileKey: string | null;
    mode: "warm" | "asleep";
    sleepReason: string | null;
    warmUntil: number | null;
    asleepAt: number | null;
    lastPingAt: number | null;
    contextTokens: number | null;
    statusText: string;
  }>;
} {
  const { config, errors: kaErrors } = parseKeepAlive(acceptedKeepAliveRaw);
  const { profiles, errors: cpErrors } = parseCacheProfiles(acceptedCacheProfilesRaw);
  const threads = store.keepAliveList().map((s) => {
    const profile = s.profile_key ? profiles[s.profile_key] : null;
    const warmUntil = profile && s.turn_end_at != null ? s.turn_end_at + profile.ttlMinutes * 60_000 : null;
    let statusText: string;
    // §18.1: status texts come from the dictionaries (keepalive.status.*).
    if (s.profile_key == null) statusText = t("keepalive.status.noProfile");
    else if (s.mode === "asleep") {
      statusText = s.sleep_reason === "limit"
        ? t("keepalive.status.asleepLimit", { time: formatHHMM(s.asleep_at) })
        : t("keepalive.status.asleep", { time: formatHHMM(s.asleep_at) });
    } else if (profile && s.context_tokens != null && s.context_tokens < profile.minContextTokens) statusText = t("keepalive.status.smallContext");
    else statusText = t("keepalive.status.warmUntil", { time: formatHHMM(warmUntil) });
    return {
      threadId: s.thread_id,
      role: s.role,
      profileKey: s.profile_key,
      mode: s.mode,
      sleepReason: s.sleep_reason,
      warmUntil,
      asleepAt: s.asleep_at,
      lastPingAt: s.last_ping_at,
      contextTokens: s.context_tokens,
      statusText,
    };
  });
  return {
    enabled: config.enabled,
    limitCompactPercent: config.limitCompactPercent,
    limitSkipPercent: config.limitSkipPercent,
    warmRoles: warmRoles(warmSettings),
    errors: [...kaErrors, ...cpErrors, ...usageErrors],
    threads,
  };
}

/**
 * §36.2а п.7: the «warming: …» line of the status text block. Lists the
 * enabled roles from `warmRoles`; `none` is shown with the localized
 * no-role label. With keepAlive switched off nobody is warmed whatever the
 * switches say, so the line says so (`warmRoles` in JSON still follows the
 * switches).
 */
export function formatWarmRolesLine(status: { enabled: boolean; warmRoles: string[] }, t: T): string {
  if (!status.enabled) return t("keepalive.status.warmDisabled");
  if (status.warmRoles.length === 0) return t("keepalive.status.warmNone");
  const roles = status.warmRoles.map((r) => (r === "none" ? t("keepalive.status.noRole") : r)).join(", ");
  return t("keepalive.status.warmRoles", { roles });
}

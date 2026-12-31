/** §36 (PLUG-433, ADR-0057): provider-cache aware keepalive. */
import type { DelegationStore, KeepAliveStateRow } from "./store.js";
import { createT, type T } from "./i18n/index.js";
import {
  JUDGE_TAIL_MESSAGES,
  JUDGE_THRESHOLD,
  JudgeClient,
  buildJudgePacket,
  judgeConfigured,
  parseJudgeUrl,
  type JudgeFailReason,
  type JudgeMessage,
  type JudgePacket,
  type JudgeResult,
  type JudgeSettings,
} from "./keepalive-judge.js";

export interface KeepAliveConfig {
  enabled: boolean;
  limitCompactPercent: number | null;
  limitSkipPercent: number;
  sleepThreshold: number;
}
/** §36.2 / §36.4а (PLUG-564): token thresholds of one role group. */
export interface CompactRoleTokens {
  pauseTokens: number;
  alwaysTokens: number;
}
export type CompactRoleKey = "orchestrator" | "architect" | "*";
export interface CacheProfile {
  ttlMinutes: number;
  marginMinutes: number;
  minContextTokens: number;
  maxWarmHours: number;
  /**
   * §36.2 (PLUG-564): `null` switches size compaction (Р1–Р3, С8) off; a
   * number is an extra ceiling of «Перерос»; absent (`undefined`) — size
   * compaction on without a ceiling (the old 700000 default is gone).
   */
  compactAtTokens?: number | null;
  compactOnSleep: boolean;
  /** §36.2 (PLUG-564): resolved per-group tokens (defaults filled in). */
  compactRoles: Record<CompactRoleKey, CompactRoleTokens>;
}
export type CacheProfiles = Record<string, CacheProfile>;
export interface KeepAliveThreadDto {
  id: string;
  title?: string | null;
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
  /** §36.4а «Простой» (PLUG-564): background agents still running. */
  activeBackgroundAgentCount?: number;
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
    /**
     * §36.4а HANDOFF п.5 (PLUG-564): BB 0.52 does not stamp it on a plugin's
     * `threads.send` (it only corrects a wrong claim), so keepalive passes it.
     */
    originPluginId?: string;
  }): Promise<unknown>;
  /** §36.4а «Простой» (PLUG-564): pending interactions of the thread. */
  interactions?: {
    list(args: { threadId: string }): Promise<unknown[] | null | undefined>;
  };
  events: {
    list(args: {
      threadId: string;
      order?: "asc" | "desc";
      types?: string[];
      limit?: string;
      afterSeq?: string;
      beforeSeq?: string;
    }): Promise<KeepAliveJournalEvent[]>;
  };
}
export interface KeepAliveDeps {
  store: DelegationStore;
  threads: KeepAliveThreadsArea;
  /** §60.9 п.2 (PLUG-565): the thread is being taken over right now. */
  deliveriesHeld?: (threadId: string) => boolean;
  usageLimits?: (args?: { refresh?: boolean; signal?: AbortSignal }) => Promise<Record<string, KeepAliveProviderUsage>>;
  trackerTaskClosed: (taskKey: string) => boolean;
  keepAliveRaw?: () => string | undefined;
  cacheProfilesRaw?: () => string | undefined;
  /** §36.2а п.4 (PLUG-568): current plugin settings with the `warm*` switches; absent → defaults. */
  warmSettingsRaw?: () => Record<string, unknown> | undefined;
  /** §36.4а HANDOFF п.1 (PLUG-564): the `handoffPath` setting for a project. */
  handoffPath?: (projectId?: string | null) => string;
  /**
   * §36.4а С8 пп.5, 8 (PLUG-564): owner notification on the watchdog
   * escalation path (`bb push-notifications send … --thread T`).
   */
  notifyOwner?: (threadId: string, title: string, body: string) => Promise<void>;
  /** §36.15 п.2 (PLUG-630): current judge settings; absent → not configured. */
  judgeSettings?: () => JudgeSettings;
  /** §36.15 п.6.2: runs the judge's answer in the queue of the handlers and the pass. */
  runExclusive?: <R>(fn: () => Promise<R>) => Promise<R>;
  /** HTTP seam of the judge; absent → the global `fetch`. */
  fetch?: typeof fetch;
  t: T;
  now?: () => number;
  log?: { info?: (m: string) => void; warn?: (m: string) => void; error?: (m: string) => void };
}

const KEEPALIVE_PREFIX = "[orchestrator:keepalive]";
const RESEND_PREFIX = "[orchestrator:resend]";
/** §36.4а HANDOFF п.5 / С8 п.2: own requests carry this origin explicitly. */
const OWN_PLUGIN_ID = "orchestrator";
const COMPACT_TIMEOUT_MS = 15 * 60_000;
const USAGE_STALE_MS = 15 * 60_000;
const USAGE_REFRESH_MIN_MS = 5 * 60_000;
/** §36.6 п.3 / §36.4а Р3 п.2 (PLUG-564): fast limit refresh, one minute (5 s timer jitter). */
const USAGE_REFRESH_FAST_MS = 55_000;
const JOURNAL_PAGE = 50;

/** §36.4а (PLUG-564): module constants — no per-model numbers anywhere. */
export const SIZE_PAUSE_PERCENT = 50;
export const SIZE_ALWAYS_PERCENT = 70;
export const LIMIT_NEAR_TOKENS = 150_000;
export const COLD_LARGE_TOKENS = 150_000;
export const LIMIT_NEAR_FIVE_HOUR_PERCENT = 80;
export const LIMIT_NEAR_WEEKLY_PERCENT = 97;
const LIMIT_FAST_FIVE_HOUR_PERCENT = 70;
const LIMIT_FAST_WEEKLY_PERCENT = 95;
const SIZE_HOURLY_MS = 60 * 60_000;
const HANDOFF_ASK_TTL_MS = 30 * 60_000;
const HANDOFF_ASK_WAIT_MS = 5 * 60_000;
const HANDOFF_PRE_DUE_MS = 5 * 60_000;
const FULL_WINDOW_PERCENT = 90;
const RUNNING_RELEASE_MS = 30 * 60_000;
const PAUSE_MAX_MS = 10 * 60_000;
/** §36.15 (PLUG-630): silence of the fallback layer, stale `pending`, tail reading. */
const JUDGE_QUIET_MS = 10 * 60_000;
const JUDGE_PENDING_MAX_MS = 60_000;
const JUDGE_TAIL_PAGES = 5;
/** §36.4а С8 п.1: overflow error patterns (no provider names). */
const OVERFLOW_PATTERNS: readonly RegExp[] = [/prompt is too long/i];

export const COMPACT_ROLE_DEFAULTS: Readonly<Record<CompactRoleKey, CompactRoleTokens>> = {
  orchestrator: { pauseTokens: 200_000, alwaysTokens: 350_000 },
  architect: { pauseTokens: 400_000, alwaysTokens: 600_000 },
  "*": { pauseTokens: 400_000, alwaysTokens: 600_000 },
};

const DEFAULT_HANDOFF_BASENAME = "HANDOFF.md";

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

/**
 * §60.3 «Слово владельца» (PLUG-565): the part of `isHumanTurnRequest` that
 * needs no keepalive state. `requireInitiator` — an event without `initiator`
 * does not count: the keepalive tolerates it, a takeover does not.
 */
export function isOwnerTurnRequest(
  ev: KeepAliveJournalEvent,
  opts: { requireInitiator: boolean },
): boolean {
  if (ev.type !== "client/turn/requested") return false;
  if (isCompactRequest(ev) || hasCompactCommandMention(ev)) return false;
  const text = requestText(ev);
  if (/^\/compact(?:\s|$)/i.test(text)) return false;
  if (text.startsWith("[orchestrator") || text.startsWith("[bb message from thread:")) return false;
  const d = asObj(ev.data);
  if (opts.requireInitiator || typeof d?.initiator === "string") {
    if (d?.initiator !== "user") return false;
  }
  if (d?.senderThreadId) return false;
  // §36.4 isHumanTurnRequest п.5 (PLUG-568): turns requested by the
  // orchestrator itself or by automations are not the owner's word. Other
  // plugins may carry the owner's own messages, so they stay human.
  return d?.originPluginId !== "orchestrator" && d?.originPluginId !== "automations";
}

/** §60.3 «Слово владельца» (в): the message names the thread — its id in the
 * text, or a thread mention. BB 0.52 keeps mentions inside `data.input[]`. */
export function turnRequestNamesThread(ev: KeepAliveJournalEvent, threadId: string): boolean {
  const mentionsThread = (list: unknown): boolean =>
    Array.isArray(list) &&
    list.some((m) => {
      const resource = asObj(asObj(m)?.resource);
      return resource?.kind === "thread" && resource.threadId === threadId;
    });
  const id = threadId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const inText = new RegExp(`(?<![A-Za-z0-9_])${id}(?![A-Za-z0-9_])`);
  const d = asObj(ev.data);
  if (mentionsThread(d?.mentions)) return true;
  return (Array.isArray(d?.input) ? d.input : []).some((part) => {
    const item = asObj(part);
    return (typeof item?.text === "string" && inText.test(item.text)) || mentionsThread(item?.mentions);
  });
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
    // §36.2 (PLUG-564): absent → size compaction on without a ceiling; the
    // old 700000 default no longer applies. `null` → off; number → ceiling.
    let compactAtTokens: number | null | undefined;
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
    const roles = parseCompactRoles(key, p.compactRoles, p.minContextTokens, errors);
    if (!roles) continue;
    profiles[key] = {
      ttlMinutes: p.ttlMinutes,
      marginMinutes: p.marginMinutes,
      minContextTokens: p.minContextTokens,
      maxWarmHours: p.maxWarmHours,
      ...(compactAtTokens !== undefined ? { compactAtTokens } : {}),
      compactOnSleep,
      compactRoles: roles,
    };
  }
  return { profiles, errors };
}

/**
 * §36.2 `compactRoles` (PLUG-564): tokens only. A missing field of a key comes
 * from that key's default; `architect` without its own key is `*`. Retired
 * `pausePercent`/`alwaysPercent` are ignored with a warning; tokens out of
 * range or `pauseTokens > alwaysTokens` skip the whole profile (null).
 */
function parseCompactRoles(
  key: string,
  raw: unknown,
  minContextTokens: number,
  errors: string[],
): Record<CompactRoleKey, CompactRoleTokens> | null {
  const out: Record<CompactRoleKey, CompactRoleTokens> = {
    orchestrator: { ...COMPACT_ROLE_DEFAULTS.orchestrator },
    architect: { ...COMPACT_ROLE_DEFAULTS.architect },
    "*": { ...COMPACT_ROLE_DEFAULTS["*"] },
  };
  if (raw === undefined) return out;
  const obj = asObj(raw);
  if (!obj) { errors.push(`cacheProfiles.${key}: compactRoles must be an object`); return null; }
  const explicit = new Set<CompactRoleKey>();
  for (const [roleKey, val] of Object.entries(obj)) {
    if (roleKey !== "orchestrator" && roleKey !== "architect" && roleKey !== "*") {
      errors.push(`cacheProfiles.${key}.compactRoles.${roleKey}: ignored`);
      continue;
    }
    const entry = asObj(val);
    if (!entry) { errors.push(`cacheProfiles.${key}: compactRoles.${roleKey} must be an object`); return null; }
    explicit.add(roleKey);
    for (const [field, v] of Object.entries(entry)) {
      if (field === "pauseTokens" || field === "alwaysTokens") {
        if (typeof v !== "number" || !Number.isInteger(v) || v <= minContextTokens) {
          errors.push(`cacheProfiles.${key}: compactRoles.${roleKey}.${field} must be integer > minContextTokens`);
          return null;
        }
        out[roleKey][field] = v;
      } else {
        errors.push(`cacheProfiles.${key}.compactRoles.${roleKey}.${field}: ignored`);
      }
    }
  }
  if (!explicit.has("architect") && explicit.has("*")) out.architect = { ...out["*"] };
  for (const roleKey of ["orchestrator", "architect", "*"] as const) {
    if (out[roleKey].pauseTokens > out[roleKey].alwaysTokens) {
      errors.push(`cacheProfiles.${key}: compactRoles.${roleKey}.pauseTokens must be <= alwaysTokens`);
      return null;
    }
  }
  return out;
}

/** §36.4а `sizeOn(P)`: `compactAtTokens: null` switches Р1–Р3 and С8 off. */
export function sizeOn(profile: CacheProfile | null | undefined): boolean {
  return profile != null && profile.compactAtTokens !== null;
}

export interface SizeThresholds {
  /** Window W when known (positive number), else null — Р1–Р3 then never fire. */
  window: number | null;
  pauseAt: number | null;
  alwaysAt: number | null;
  /** Only orchestrator and architect; absent for every other role. */
  limitAt?: number;
}

/** §36.4а thresholds for a role and window W; null when size compaction is off. */
export function sizeThresholds(
  profile: CacheProfile,
  role: string,
  window: number | null | undefined,
): SizeThresholds | null {
  if (!sizeOn(profile)) return null;
  const W = typeof window === "number" && Number.isFinite(window) && window > 0 ? window : null;
  const group: CompactRoleKey = role === "orchestrator" ? "orchestrator" : role === "architect" ? "architect" : "*";
  const tokens = profile.compactRoles?.[group] ?? COMPACT_ROLE_DEFAULTS[group];
  const ceiling = typeof profile.compactAtTokens === "number" ? profile.compactAtTokens : Infinity;
  const out: SizeThresholds = {
    window: W,
    pauseAt: W == null ? null : Math.min(tokens.pauseTokens, Math.floor(SIZE_PAUSE_PERCENT * W / 100)),
    alwaysAt: W == null ? null : Math.min(tokens.alwaysTokens, ceiling, Math.floor(SIZE_ALWAYS_PERCENT * W / 100)),
  };
  if (isClassARole(role)) out.limitAt = LIMIT_NEAR_TOKENS;
  return out;
}

/** §36.4а `pauseMs = min(10 min, ⌊ttl / 3⌋)` — only from the profile. */
export function pauseMsOf(profile: CacheProfile): number {
  return Math.min(PAUSE_MAX_MS, Math.floor(profile.ttlMinutes * 60_000 / 3));
}

/** §36.10 п.3: `keepalive size: ready profiles=<sizeOn keys> off=<null keys>`. */
export function formatSizeReadyLine(cacheProfilesRaw: string | undefined): string {
  const { profiles } = parseCacheProfiles(cacheProfilesRaw);
  const on = Object.keys(profiles).filter((k) => sizeOn(profiles[k]));
  const off = Object.keys(profiles).filter((k) => !sizeOn(profiles[k]));
  return `orchestrator: keepalive size: ready profiles=${on.length ? on.join(",") : "-"} off=${off.length ? off.join(",") : "-"}`;
}

function shellTokens(segment: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: string | null = null;
  let has = false;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === "'" || ch === "\"") { quote = ch; has = true; continue; }
    if (/\s/.test(ch)) {
      if (has || cur) out.push(cur);
      cur = ""; has = false;
      continue;
    }
    cur += ch; has = true;
  }
  if (has || cur) out.push(cur);
  return out;
}

function splitShellSegments(command: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: string | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      cur += ch;
      continue;
    }
    if (ch === "'" || ch === "\"") { quote = ch; cur += ch; continue; }
    if (ch === "\n" || ch === ";" || ch === "|" || (ch === "&" && command[i + 1] === "&")) {
      out.push(cur);
      cur = "";
      if (ch === "&" || (ch === "|" && command[i + 1] === "|")) i++;
      continue;
    }
    cur += ch;
  }
  out.push(cur);
  return out.map((s) => s.trim()).filter(Boolean);
}

function pathHasBasename(target: string, basename: string): boolean {
  const clean = target.replace(/^["']|["']$/g, "");
  return clean === basename || clean.endsWith(`/${basename}`);
}

/**
 * §36.4а HANDOFF п.1: does a shell command write to a file named `basename`?
 * Targets of `>`/`>>`, `tee`, `sed -i`, destinations of `cp`/`mv`, or a script
 * with `open(…, 'w'|'a')`, `.write(`, `write_text`, `writeFile` mentioning the
 * name. `2>&1`, `>/dev/null`, reads and cp/mv sources do not count.
 */
export function commandWritesFile(command: string, basename: string = DEFAULT_HANDOFF_BASENAME): boolean {
  if (!command || !basename || !command.includes(basename)) return false;
  const redirect = /(?:^|[^<>&\d])\d?>>?\s*(?!&)("[^"]*"|'[^']*'|[^\s;|&<>()]+)/g;
  for (const m of command.matchAll(redirect)) {
    if (pathHasBasename(m[1]!, basename)) return true;
  }
  for (const segment of splitShellSegments(command)) {
    const tokens = shellTokens(segment);
    let i = 0;
    while (i < tokens.length && (/^\w+=/.test(tokens[i]!) || tokens[i] === "sudo" || tokens[i] === "command")) i++;
    const cmd = (tokens[i] ?? "").split("/").pop() ?? "";
    const args = tokens.slice(i + 1);
    const operands = args.filter((a) => !a.startsWith("-"));
    if (cmd === "tee") {
      if (operands.some((a) => pathHasBasename(a, basename))) return true;
    } else if (cmd === "sed") {
      if (args.some((a) => a === "--in-place" || a.startsWith("--in-place=") || /^-[a-zA-Z]*i/.test(a)) &&
        operands.slice(1).some((a) => pathHasBasename(a, basename))) return true;
    } else if (cmd === "cp" || cmd === "mv" || cmd === "install") {
      const tIdx = args.findIndex((a) => a === "-t" || a === "--target-directory");
      if (tIdx >= 0) continue;
      const dest = operands.at(-1);
      if (operands.length >= 2 && dest && pathHasBasename(dest, basename)) return true;
    }
  }
  if (/open\([^)]*,\s*['"][wa]\+?b?['"]/.test(command) || /\.write\(|write_text|writeFile/.test(command)) {
    return true;
  }
  return false;
}

const FILE_CHANGE_KINDS = new Set(["add", "update"]);

/**
 * §36.4а HANDOFF п.1 (б) (PLUG-580): does a completed `fileChange` item
 * add or update a file whose last path segment (`/` or `\`) equals `basename`?
 */
function fileChangeWritesFile(item: Record<string, unknown>, basename: string): boolean {
  if (item.type !== "fileChange" || item.status !== "completed") return false;
  if (!basename || !Array.isArray(item.changes)) return false;
  return item.changes.some((entry) => {
    const change = asObj(entry);
    if (!change) return false;
    if (typeof change.kind !== "string" || !FILE_CHANGE_KINDS.has(change.kind)) return false;
    return typeof change.path === "string" && (change.path.split(/[/\\]/).pop() ?? "") === basename;
  });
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

type SizeTrigger = "pause" | "due" | "turn-end" | "limit-near";
type JudgeRule = "r1" | "r2";
/** §36.15 п.6.3: `plugin_meta` `keepalive_judge:<threadId>`. */
interface JudgeDecision {
  turnEnd: number;
  rule: JudgeRule;
  state: "pending" | "proceed" | "waiting" | "quiet";
  source: "judge" | "fallback";
  at: number;
}
/** Numbers of one decision for `keepalive.judge`; no chat text here. */
interface JudgeFacts {
  contextTokens: number;
  contextWindow: number;
  messages: number;
  redactions: number;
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
  /** §60.9 п.2: overflow resends put off by a takeover (memory, like the hold itself). */
  private heldResends = new Set<string>();
  /** §36.4а (PLUG-564, item 6): trigger of the open HANDOFF request, in memory. */
  private pendingAsks = new Map<string, { trigger: SizeTrigger; askedAt: number; deferredBy?: JudgeDecision["source"] }>();
  /** §36.10 п.3: last logged «Лимит близко» state per provider. */
  private limitNearLogged = new Map<string, boolean>();
  /** §36.15 п.6 (PLUG-630): background requests to the judge. */
  private judgeClient: JudgeClient;

  constructor(deps: KeepAliveDeps) {
    this.deps = deps;
    this.judgeClient = new JudgeClient(deps.fetch);
  }

  /** §36.15 п.6.7: plugin stop — open requests are cancelled without events. */
  stop(): void { this.judgeClient.stop(); }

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
    // §36.6 п.3 / §36.4а Р3 п.2 (PLUG-564): once a minute while any cached
    // provider has five-hour ≥ 70% or weekly ≥ 95% (by `kind`), else 5 min.
    const interval = this.usageFast() ? USAGE_REFRESH_FAST_MS : USAGE_REFRESH_MIN_MS;
    if (nowMs - this.lastUsageRefreshStarted < interval) return;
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
      this.logLimitNear(normalized);
    } finally {
      clearTimeout(timer);
      this.usageRefreshing = false;
    }
  }

  private usageFast(): boolean {
    return Object.values(this.usageCache ?? {}).some((entry) => entry.status === "ok" && entry.windows.some((w) =>
      (w.kind === "five-hour" && w.usedPercent >= LIMIT_FAST_FIVE_HOUR_PERCENT) ||
      (w.kind === "weekly" && w.usedPercent >= LIMIT_FAST_WEEKLY_PERCENT)));
  }

  /** §36.10 п.3: `keepalive limit-near: on|off …` on a provider state change. */
  private logLimitNear(cache: UsageCacheState): void {
    for (const [providerId, entry] of Object.entries(cache)) {
      if (entry.status !== "ok") continue;
      const hits = entry.windows.filter((w) =>
        (w.kind === "five-hour" && w.usedPercent >= LIMIT_NEAR_FIVE_HOUR_PERCENT) ||
        (w.kind === "weekly" && w.usedPercent >= LIMIT_NEAR_WEEKLY_PERCENT));
      const on = hits.length > 0;
      if ((this.limitNearLogged.get(providerId) ?? false) === on) continue;
      this.limitNearLogged.set(providerId, on);
      const w = on
        ? hits.reduce((a, b) => (b.usedPercent > a.usedPercent ? b : a), hits[0]!)
        : entry.windows.find((x) => x.kind === "five-hour") ?? entry.windows[0];
      const resets = w?.resetsAtMs != null ? new Date(w.resetsAtMs).toISOString() : "-";
      this.deps.log?.info?.(
        `orchestrator: keepalive limit-near: ${on ? "on" : "off"} provider=${providerId} window=${w?.kind ?? "-"} used=${w?.usedPercent ?? "-"} resets=${resets}`,
      );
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
    const trigger = this.store().metaGet(`keepalive_compact_trigger:${threadId}`) || null;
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
      ...(trigger ? { trigger } : {}),
      contextTokens: patched.context_tokens,
      outcome: close.kind === "confirmed" ? "confirmed" : "failed",
      ...(close.kind === "failed" ? { error: close.error } : {}),
    }, nowMs);
    if (trigger && close.kind === "confirmed") {
      this.deps.log?.info?.(`orchestrator: keepalive size: confirmed ${threadId} trigger=${trigger}`);
    }
    await this.afterCompactClosed(threadId, close.kind === "confirmed", close.kind === "failed" ? close.error : null, nowMs);
    return this.store().keepAliveGet(threadId) ?? patched;
  }

  /**
   * §36.8 п.5а (PLUG-564): after any own compaction closes — the hourly
   * stamp and the size right after it; an С8 episode continues or gives up.
   */
  private async afterCompactClosed(threadId: string, confirmed: boolean, error: string | null, nowMs: number): Promise<void> {
    const state = this.store().keepAliveGet(threadId);
    if (!state) return;
    if (confirmed) {
      let raw: number | null = null;
      try { raw = (await this.deps.threads.context({ threadId }))?.usage?.usedTokens ?? null; } catch {}
      const after = raw != null && Number.isFinite(raw) && raw > 0 ? raw : null;
      this.patch(threadId, state.role, {
        compact_confirmed_at: nowMs,
        compact_after_tokens: after,
        ...(raw != null ? { context_tokens: after } : {}),
      }, nowMs);
    }
    if (state.overflow_state === "compacting") {
      if (confirmed) await this.overflowAfterCompact(threadId, nowMs);
      else await this.overflowGiveUp(threadId, error ?? "compact-failed", nowMs);
    }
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
  ): Promise<{ requested: boolean; preSeq: number; busy?: boolean }> {
    const preSeq = await this.journalTipSeq(threadId);
    // §60.9 п.2: like a busy thread — no state, no failed event, a later pass.
    if (this.deps.deliveriesHeld?.(threadId)) return { requested: false, preSeq, busy: true };
    const before = this.store().keepAliveGet(threadId) ?? state;
    this.store().metaSet(`keepalive_compact:${threadId}`, String(nowMs));
    this.store().metaSet(`keepalive_compact_reason:${threadId}`, reason);
    this.store().metaSet(`keepalive_compact_trigger:${threadId}`, typeof extra.trigger === "string" ? extra.trigger : "");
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
      if (await this.compactRefusedBusy(threadId, e)) {
        // §36.8 п.5 (PLUG-564): a busy thread (409, or a queued message started
        // a turn) is not an error — markers cleared, no failed event, the turn
        // end stays open for the next turn end (Р2) or pass (Р1, Р3).
        st = this.patch(threadId, state.role, {
          compact_requested_at: null,
          compact_pre_seq: null,
          compact_request_id: null,
          compact_turn_id: null,
          episode_pre_seq: before.episode_pre_seq,
          episode_request_ids: before.episode_request_ids,
          ...(markTurnEnd ? { last_compact_turn_end: before.last_compact_turn_end } : {}),
        }, nowMs);
        this.emitSkip(st, "queue-drained", nowMs);
        return { requested: false, preSeq, busy: true };
      }
      await this.markCompactCallFailed(threadId, st, reason, describeError(e), nowMs);
      return { requested: false, preSeq };
    }
  }

  /** §36.8 п.5: 409 from `threads.compact`, or the thread is no longer idle/error. */
  private async compactRefusedBusy(threadId: string, e: unknown): Promise<boolean> {
    const o = asObj(e);
    const status = o?.status ?? o?.statusCode ?? asObj(o?.response)?.status;
    if (status === 409 || /\b409\b|conflict/i.test(describeError(e))) return true;
    try {
      const fresh = await this.deps.threads.get({ threadId });
      return fresh.status !== "idle" && fresh.status !== "error";
    } catch { return false; }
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
    return this.isRealRequest(ev, state) && isOwnerTurnRequest(ev, { requireInitiator: false });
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

  /**
   * One `keepalive.skip` per reason and turn end (§36.9 `last_skip_key`). The
   * key keeps the last few `<reason>:<turnEnd>` entries so two reasons of one
   * turn end do not re-emit each other; `keyOverride` serves «одно на
   * asleep_at». The last entry is the last skip reason shown by `status`.
   */
  private emitSkip(state: KeepAliveStateRow, reason: string, nowMs: number, extra: Record<string, unknown> = {}, keyOverride?: string): void {
    const turnEnd = state.turn_end_at ?? 0;
    const key = keyOverride ?? `${reason}:${turnEnd}`;
    const current = this.store().keepAliveGet(state.thread_id)?.last_skip_key ?? state.last_skip_key ?? "";
    const keys = current.split("|").filter(Boolean);
    if (keys.includes(key)) return;
    const next = [...keys.slice(-7), key].join("|");
    this.patch(state.thread_id, state.role, { last_skip_key: next }, nowMs);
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
    if (trigger === "warm") {
      // §36.4 rule 16а п.4 (PLUG-564): a /compact from anyone after the turn
      // end — the chat gets compaction or a ping, never both.
      if (current.last_compact_turn_end === decisionTurnEnd) return { outcome: "cancelled" };
      let recent: KeepAliveJournalEvent[] = [];
      try {
        recent = await this.deps.threads.events.list({
          threadId,
          order: "desc",
          types: ["client/turn/requested"],
          limit: String(JOURNAL_PAGE),
        });
      } catch {}
      if (recent.some((e) => e.createdAt > (decisionTurnEnd ?? 0) && (requestText(e) === "/compact" || hasCompactCommandMention(e)))) {
        this.emitSkip(current, "compact-seen", nowMs);
        return { outcome: "cancelled" };
      }
    }

    // §60.9 п.2: nothing below awaits before the send.
    if (this.deps.deliveriesHeld?.(threadId)) return { outcome: "cancelled" };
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
        originPluginId: OWN_PLUGIN_ID,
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
    store.metaDelete(`keepalive_judge:${threadId}`);
    this.event("keepalive.sleep", threadId, existing.project_id, {
      reason: "role-removed",
      compactRequested: false,
    }, at);
  }

  // ───────────────────────── §36.4а (PLUG-564) ─────────────────────────

  private handoffBasename(projectId: string | null | undefined): string {
    const raw = this.deps.handoffPath?.(projectId) ?? DEFAULT_HANDOFF_BASENAME;
    return raw.split("/").pop()?.trim() || DEFAULT_HANDOFF_BASENAME;
  }

  /** §36.4а HANDOFF п.2: fresh — written after the last event. */
  private handoffFresh(state: KeepAliveStateRow): boolean {
    return state.handoff_written_at != null && state.handoff_written_at > (state.last_event_at ?? 0);
  }

  /**
   * §36.4а HANDOFF пп.4–5: the HANDOFF request state. Not ended and < 5 min —
   * `waiting`; not ended 5–30 min — `stalled` (no compaction by it, no second
   * request); not ended 30 min and more — `expired` (the request never got a
   * turn); ended — `updated`/`not-updated`. An ended request keeps its outcome
   * with no time limit until a real request comes after it; only then the 30
   * minutes count and it turns `expired` (a new request is allowed).
   */
  private askState(state: KeepAliveStateRow, nowMs: number): "none" | "waiting" | "stalled" | "expired" | "updated" | "not-updated" {
    const askedAt = state.handoff_asked_at;
    if (askedAt == null) return "none";
    const age = nowMs - askedAt;
    const ended = state.turn_end_at != null && state.turn_end_at > askedAt;
    if (!ended) return age < HANDOFF_ASK_WAIT_MS ? "waiting" : age < HANDOFF_ASK_TTL_MS ? "stalled" : "expired";
    if (age >= HANDOFF_ASK_TTL_MS && this.realRequestAfterAsk(state)) return "expired";
    return state.handoff_written_at != null && state.handoff_written_at > askedAt ? "updated" : "not-updated";
  }

  /** §36.4а HANDOFF п.4: a real request (`isRealRequest`) came after the last request. */
  private realRequestAfterAsk(state: KeepAliveStateRow): boolean {
    return state.handoff_asked_at != null &&
      this.store().metaGet(`keepalive_handoff_real:${state.thread_id}`) === String(state.handoff_asked_at);
  }

  /** Marks that a real request came after the open HANDOFF request (read by `askState`). */
  private noteRealRequest(state: KeepAliveStateRow, realAt: number | null | undefined): void {
    const askedAt = state.handoff_asked_at;
    if (askedAt == null || realAt == null || realAt <= askedAt) return;
    const key = `keepalive_handoff_real:${state.thread_id}`;
    if (this.store().metaGet(key) !== String(askedAt)) this.store().metaSet(key, String(askedAt));
  }

  /** §36.4а HANDOFF п.5: the request turn has not ended yet. */
  private askOpen(state: KeepAliveStateRow, nowMs: number): boolean {
    const s = this.askState(state, nowMs);
    return s === "waiting" || s === "stalled";
  }

  /**
   * §36.4а HANDOFF п.4 before a size compaction. `go` — compact now (`why`
   * says on what grounds); `ask` — one request now; `skip` — architect whose
   * request was not fulfilled (Р1/Р3 only); `wait` — a request is open.
   */
  private handoffGate(
    role: string,
    state: KeepAliveStateRow,
    usedTokens: number,
    window: number | null,
    nowMs: number,
    rule: "r1" | "r2" | "r3",
  ): { kind: "go"; why: "role" | "fresh" | "updated" | "full" | "not-updated" } | { kind: "ask" } | { kind: "skip" } | { kind: "wait" } {
    if (!isClassARole(role)) return { kind: "go", why: "role" };
    if (this.handoffFresh(state)) return { kind: "go", why: "fresh" };
    const s = this.askState(state, nowMs);
    if (s === "updated") return { kind: "go", why: "updated" };
    if (window != null && usedTokens * 100 >= FULL_WINDOW_PERCENT * window) {
      // One `skipped` per turn end: the gate may be asked on every pass.
      const key = `keepalive_handoff_full:${state.thread_id}`;
      const mark = String(state.turn_end_at ?? 0);
      if (this.store().metaGet(key) !== mark) {
        this.store().metaSet(key, mark);
        this.event("keepalive.handoff", state.thread_id, state.project_id, { role, action: "asked", outcome: "skipped" }, nowMs);
      }
      return { kind: "go", why: "full" };
    }
    if (s === "waiting" || s === "stalled") return { kind: "wait" };
    if (s === "not-updated") {
      return role === "orchestrator" || rule === "r2" ? { kind: "go", why: "not-updated" } : { kind: "skip" };
    }
    return { kind: "ask" };
  }

  /**
   * §36.4а HANDOFF п.1: stamp `handoff_written_at` from successful
   * `commandExecution` and `fileChange` items writing the HANDOFF file. The
   * first look starts at the last real request, then pages on by
   * `handoff_scan_seq`.
   */
  private async scanHandoff(threadId: string, state: KeepAliveStateRow, nowMs: number): Promise<KeepAliveStateRow> {
    let afterSeq = Number(state.handoff_scan_seq ?? NaN);
    if (!Number.isFinite(afterSeq)) {
      afterSeq = 0;
      try {
        const reqs = await this.deps.threads.events.list({
          threadId,
          order: "desc",
          types: ["client/turn/requested"],
          limit: String(JOURNAL_PAGE),
        });
        const lastReal = reqs.find((ev) => this.isRealRequest(ev, state));
        afterSeq = lastReal ? Number(lastReal.seq) || 0 : Math.max(0, ...reqs.map((e) => Number(e.seq) || 0));
      } catch { return state; }
    }
    let items: KeepAliveJournalEvent[] = [];
    try { items = await this.readJournalAfter(threadId, afterSeq, ["item/completed"]); } catch { return state; }
    const basename = this.handoffBasename(state.project_id);
    let writtenAt = state.handoff_written_at;
    for (const e of items) {
      const item = asObj(asObj(e.data)?.item);
      if (!item) continue;
      if (item.type === "commandExecution") {
        if (item.status !== undefined && item.status !== "completed") continue;
        if (typeof item.exitCode === "number" && item.exitCode !== 0) continue;
        if (typeof item.command === "string" && commandWritesFile(item.command, basename)) {
          writtenAt = Math.max(writtenAt ?? 0, e.createdAt);
        }
      } else if (item.type === "fileChange") {
        if (fileChangeWritesFile(item, basename)) {
          writtenAt = Math.max(writtenAt ?? 0, e.createdAt);
        }
      }
    }
    const scanSeq = Math.max(afterSeq, maxSeq(items));
    return this.patch(threadId, state.role, {
      handoff_scan_seq: String(scanSeq),
      ...(writtenAt !== state.handoff_written_at ? { handoff_written_at: writtenAt } : {}),
    }, nowMs);
  }

  /** §36.4а «Не чаще раза в час» for Р1 and Р3 (architect). */
  private hourlyBlocked(state: KeepAliveStateRow, nowMs: number): boolean {
    return state.compact_confirmed_at != null && nowMs - state.compact_confirmed_at < SIZE_HOURLY_MS;
  }

  /** §36.4а «Не чаще раза в час» for Р2: only if the last compaction gave little or its size is unknown. */
  private hourlyBlockedR2(state: KeepAliveStateRow, alwaysAt: number, nowMs: number): boolean {
    if (!this.hourlyBlocked(state, nowMs)) return false;
    return state.compact_after_tokens == null || state.compact_after_tokens >= Math.ceil(alwaysAt / 2);
  }

  /**
   * §36.4а «Не чаще раза в час» for Р3 (PLUG-606): orchestrator uses the Р2
   * effectiveness rule; architect stays unconditional.
   */
  private hourlyBlockedR3(state: KeepAliveStateRow, role: string, limitAt: number, nowMs: number): boolean {
    return role === "orchestrator"
      ? this.hourlyBlockedR2(state, limitAt, nowMs)
      : this.hourlyBlocked(state, nowMs);
  }

  /** §36.8 п.5а (PLUG-606): refine compact_after_tokens strictly downwards on normal context reads. */
  private lowerCompactAfterTokens(state: KeepAliveStateRow, usedTokens: number): { compact_after_tokens?: number } {
    return state.compact_confirmed_at != null &&
      state.compact_after_tokens != null &&
      Number.isFinite(usedTokens) &&
      usedTokens > 0 &&
      usedTokens < state.compact_after_tokens
      ? { compact_after_tokens: usedTokens }
      : {};
  }

  /**
   * §36.4а «Простой» (Р1, Р3): idle without queue, no ping in flight, no open
   * own compaction or HANDOFF request, no background agents, no active plugin
   * helpers, no pending owner question and (Р1/Р3) no running release.
   */
  private async isSimple(threadId: string, state: KeepAliveStateRow, dto: KeepAliveThreadDto, nowMs: number): Promise<boolean> {
    if (dto.status !== "idle" || (dto.queuedMessageCount ?? 0) > 0) return false;
    if (state.ping_in_flight !== 0 || state.compact_requested_at != null) return false;
    if (this.askOpen(state, nowMs)) return false;
    if ((dto.activeBackgroundAgentCount ?? 0) > 0) return false;
    const store = this.store();
    if ((store.activeHelpersByCaller?.(threadId) ?? []).length > 0) return false;
    if (store.keepAliveRunningRelease?.(threadId, nowMs - RUNNING_RELEASE_MS)) return false;
    if (this.deps.threads.interactions) {
      try {
        const pending = await this.deps.threads.interactions.list({ threadId });
        if (Array.isArray(pending) && pending.length > 0) return false;
      } catch {}
    }
    return true;
  }

  /** §36.4а Р3 п.1: enabling windows — fresh limits, `kind` only, no speed. */
  private limitNearWindows(providerId: string | null | undefined, model: string | null | undefined, nowMs: number): UsageWindowCache[] {
    if (!providerId) return [];
    const entry = this.usageCache?.[providerId];
    if (!entry || entry.status !== "ok" || nowMs - entry.fetchedAt > USAGE_STALE_MS) return [];
    return applicableWindows(entry, model).filter((w) =>
      (w.kind === "five-hour" && w.usedPercent >= LIMIT_NEAR_FIVE_HOUR_PERCENT) ||
      (w.kind === "weekly" && w.usedPercent >= LIMIT_NEAR_WEEKLY_PERCENT));
  }

  /** §36.4а Р3 п.3: not when any enabling window is full, nor when all reset before the chat cools. */
  private limitNearApplies(windows: UsageWindowCache[], cold: number): boolean {
    if (!windows.length) return false;
    if (windows.some((w) => w.usedPercent >= 100)) return false;
    return windows.some((w) => w.resetsAtMs == null || w.resetsAtMs >= cold);
  }

  /** «Сжатие по размеру»: one own compaction with `reason: "size"` and a trigger. */
  private async compactSize(
    threadId: string,
    state: KeepAliveStateRow,
    trigger: SizeTrigger,
    usedTokens: number,
    window: number | null,
    threshold: number | null,
    nowMs: number,
    deferredBy?: JudgeDecision["source"],
  ): Promise<{ requested: boolean; busy?: boolean }> {
    const res = await this.requestCompaction(threadId, state, "size", usedTokens, {
      trigger,
      ...(window != null ? { contextWindow: window } : {}),
      ...(threshold != null ? { thresholdTokens: threshold } : {}),
      ...(deferredBy ? { deferredBy } : {}),
    }, nowMs, true);
    if (res.requested) {
      this.deps.log?.info?.(
        `orchestrator: keepalive size: compact ${threadId} trigger=${trigger} used=${usedTokens} window=${window ?? "-"} threshold=${threshold ?? "-"}`,
      );
    }
    return res;
  }

  /** Event-driven compaction (Р2, Р3 at turn end, after a request turn): the
   * thread must be idle or error by a fresh read; a queue is allowed. */
  private async compactAtTurnEnd(
    threadId: string,
    state: KeepAliveStateRow,
    trigger: SizeTrigger,
    usedTokens: number,
    window: number | null,
    threshold: number | null,
    nowMs: number,
    deferredBy?: JudgeDecision["source"],
  ): Promise<boolean> {
    let fresh: KeepAliveThreadDto;
    try { fresh = await this.deps.threads.get({ threadId }); } catch { return false; }
    if (fresh.status !== "idle" && fresh.status !== "error") {
      this.emitSkip(state, "queue-drained", nowMs);
      return false;
    }
    return (await this.compactSize(threadId, state, trigger, usedTokens, window, threshold, nowMs, deferredBy)).requested;
  }

  /** §36.4а HANDOFF п.4: one request before a size compaction. */
  private async sendHandoffAsk(
    threadId: string,
    state: KeepAliveStateRow,
    trigger: SizeTrigger,
    nowMs: number,
    deferredBy?: JudgeDecision["source"],
  ): Promise<boolean> {
    let fresh: KeepAliveThreadDto;
    try { fresh = await this.deps.threads.get({ threadId }); } catch { return false; }
    if (!isVisibleRootDto(fresh, {
      allowOwnRootOrchestrator: state.role === "orchestrator",
      allowHandoffSuccessor: this.store().handoffInherited(threadId),
    })) return false;
    if (fresh.status !== "idle" || (fresh.queuedMessageCount ?? 0) > 0) return false;
    if (this.deps.deliveriesHeld?.(threadId)) return false; // §60.9 п.2
    // Stamped before `send`: the request turn may end before `send` returns.
    const previousAskedAt = state.handoff_asked_at;
    this.patch(threadId, state.role, { handoff_asked_at: nowMs }, nowMs);
    this.pendingAsks.set(threadId, { trigger, askedAt: nowMs, ...(deferredBy ? { deferredBy } : {}) });
    try {
      await this.deps.threads.send({
        threadId,
        mode: "queue-if-active",
        input: [{ type: "text", text: this.deps.t("keepalive.handoffBeforeCompact"), mentions: [] }],
        originPluginId: OWN_PLUGIN_ID,
      });
    } catch (e) {
      // A request that never reached the chat is not `not-updated`: restore
      // the previous request time so nothing waits on it.
      if (this.store().keepAliveGet(threadId)?.handoff_asked_at === nowMs) {
        this.patch(threadId, state.role, { handoff_asked_at: previousAskedAt }, nowMs);
      }
      if (this.pendingAsks.get(threadId)?.askedAt === nowMs) this.pendingAsks.delete(threadId);
      this.deps.log?.warn?.(`keepalive: HANDOFF request ${threadId}: ${describeError(e)}`);
      return false;
    }
    this.event("keepalive.handoff", threadId, state.project_id, { role: state.role, action: "asked", trigger }, nowMs);
    return true;
  }

  // ───────────────────────── §36.15 (PLUG-630) ─────────────────────────

  /** The decision for this turn end; one for another turn end is void. */
  private judgeDecision(threadId: string, turnEnd: number): JudgeDecision | null {
    const raw = this.store().metaGet(`keepalive_judge:${threadId}`);
    if (!raw) return null;
    try {
      const v = JSON.parse(raw) as JudgeDecision;
      return v.turnEnd === turnEnd ? v : null;
    } catch { return null; }
  }

  private saveJudgeDecision(threadId: string, decision: JudgeDecision): void {
    this.store().metaSet(`keepalive_judge:${threadId}`, JSON.stringify(decision));
  }

  /** §36.15 п.1: pressure — 90% of the window, or a near provider limit from 150k. */
  private judgePressure(
    usedTokens: number,
    window: number,
    providerId: string | null | undefined,
    model: string | null,
    nowMs: number,
  ): boolean {
    return usedTokens * 100 >= FULL_WINDOW_PERCENT * window ||
      (usedTokens >= LIMIT_NEAR_TOKENS && this.limitNearWindows(providerId, model, nowMs).length > 0);
  }

  /** §36.15 п.1: a HANDOFF request of the last 30 minutes with no real request
   * after it — the decision was made before the request. */
  private askInForce(state: KeepAliveStateRow, nowMs: number): boolean {
    return state.handoff_asked_at != null && nowMs - state.handoff_asked_at <= HANDOFF_ASK_TTL_MS &&
      !this.realRequestAfterAsk(state);
  }

  private judgeEvent(
    threadId: string,
    state: KeepAliveStateRow,
    decision: JudgeDecision,
    facts: JudgeFacts,
    extra: { reason?: JudgeFailReason; probability?: number; latencyMs?: number },
    nowMs: number,
  ): void {
    this.event("keepalive.judge", threadId, state.project_id, {
      role: state.role,
      rule: decision.rule,
      outcome: decision.source === "fallback" ? "fallback" : decision.state === "waiting" ? "waiting_human" : "safe_to_compact",
      action: decision.state === "waiting" ? "defer-due" : decision.state === "quiet" ? "defer-quiet" : "proceed",
      ...extra,
      ...facts,
      minutesSinceHuman: this.minutesSinceHuman(state, decision.at),
    }, nowMs);
  }

  private minutesSinceHuman(state: KeepAliveStateRow, at: number): number | null {
    return state.last_human_turn_at == null ? null : Math.max(0, Math.floor((at - state.last_human_turn_at) / 60_000));
  }

  /** §36.15 п.7: no answer from the judge. `at` — when the turn end (or the pause) was handled. */
  private judgeFallback(
    threadId: string,
    state: KeepAliveStateRow,
    rule: JudgeRule,
    turnEnd: number,
    at: number,
    reason: JudgeFailReason,
    facts: JudgeFacts,
    nowMs: number,
    latencyMs?: number,
  ): JudgeDecision {
    const quiet = rule === "r2" && state.last_human_turn_at != null && at - state.last_human_turn_at <= JUDGE_QUIET_MS;
    const decision: JudgeDecision = { turnEnd, rule, state: quiet ? "quiet" : "proceed", source: "fallback", at };
    this.saveJudgeDecision(threadId, decision);
    this.judgeEvent(threadId, state, decision, facts, { reason, ...(latencyMs !== undefined ? { latencyMs } : {}) }, nowMs);
    return decision;
  }

  /** §36.15 п.3.2: the last six messages of the chat, oldest first. */
  private async judgeTail(threadId: string, state: KeepAliveStateRow): Promise<JudgeMessage[]> {
    const events = new Map<number, KeepAliveJournalEvent>();
    let tail: JudgeMessage[] = [];
    let beforeSeq: number | null = null;
    for (let page = 0; page < JUDGE_TAIL_PAGES; page++) {
      const chunk: KeepAliveJournalEvent[] = await this.deps.threads.events.list({
        threadId,
        order: "desc",
        types: ["client/turn/requested", "turn/input/accepted", "item/completed"],
        limit: String(JOURNAL_PAGE),
        ...(beforeSeq != null ? { beforeSeq: String(beforeSeq) } : {}),
      });
      const known = events.size;
      for (const e of chunk) events.set(Number(e.seq), e);
      const parsed = this.judgeMessages([...events.values()].sort((a, b) => a.seq - b.seq), state);
      tail = parsed.messages;
      if (parsed.complete || chunk.length < JOURNAL_PAGE || events.size === known) break;
      beforeSeq = Math.min(...events.keys());
    }
    return tail;
  }

  /** Messages of a journal slice; `complete` — older pages cannot change them. */
  private judgeMessages(
    events: KeepAliveJournalEvent[],
    state: KeepAliveStateRow,
  ): { messages: JudgeMessage[]; complete: boolean } {
    // Not chat messages: /compact and the keepalive's own ones, with their answers.
    const skipped = new Set<string>();
    const turnRequests = new Map<string, string[]>();
    const lastAnswer = new Map<string, KeepAliveJournalEvent>();
    const isService = (e: KeepAliveJournalEvent) =>
      requestText(e).startsWith(KEEPALIVE_PREFIX) || hasCompactCommandMention(e) || /^\/compact(?:\s|$)/i.test(requestText(e));
    const answerText = (e: KeepAliveJournalEvent): string => {
      const item = asObj(asObj(e.data)?.item);
      return item?.type === "agentMessage" && typeof item.text === "string" ? item.text.trim() : "";
    };
    for (const e of events) {
      if (e.type === "client/turn/requested") {
        const rid = requestIdOf(e);
        if (rid && isService(e)) skipped.add(rid);
      } else if (e.type === "turn/input/accepted") {
        const turnId = scopeTurnId(e);
        const rid = asObj(e.data)?.clientRequestId;
        if (turnId && typeof rid === "string" && rid) turnRequests.set(turnId, [...(turnRequests.get(turnId) ?? []), rid]);
      } else if (answerText(e)) {
        lastAnswer.set(scopeTurnId(e) ?? `seq:${e.seq}`, e);
      }
    }
    const compactIds = this.knownCompactIds(state.thread_id);
    const out: Array<JudgeMessage & { settled: boolean }> = [];
    for (const e of events) {
      if (e.type === "client/turn/requested") {
        const text = this.judgeRequestText(e);
        if (isService(e) || !text) continue;
        out.push({ label: this.isHumanTurnRequest(e, state) ? "human" : "service", text, settled: true });
        continue;
      }
      if (e.type !== "item/completed") continue;
      const turnId = scopeTurnId(e) ?? `seq:${e.seq}`;
      if (lastAnswer.get(turnId) !== e) continue;
      const requests = turnRequests.get(turnId);
      if (requests?.every((rid) => skipped.has(rid) || compactIds.has(rid))) continue;
      const text = answerText(e);
      // §36.0 п.1б: the service tail of /compact is a turn without an accepted request.
      if (!requests && /^context compacted\.?$/i.test(text)) continue;
      out.push({ label: "agent", text, settled: requests !== undefined });
    }
    const last = out.slice(-JUDGE_TAIL_MESSAGES);
    return {
      messages: last.map(({ label, text }) => ({ label, text })),
      complete: last.length === JUDGE_TAIL_MESSAGES && last.every((m) => m.settled),
    };
  }

  private judgeRequestText(e: KeepAliveJournalEvent): string {
    const input = asObj(e.data)?.input;
    return (Array.isArray(input) ? input : []).map((p) => {
      const o = asObj(p);
      return typeof o?.text === "string" && (o.type === undefined || o.type === "text") ? o.text : "[attachment]";
    }).join("\n").trim();
  }

  /**
   * §36.15 пп.6–7: one decision for this turn end. Everything local happens
   * here, in the plugin queue; the HTTP request goes to the background and its
   * answer returns through `runExclusive`.
   */
  private async askJudge(
    threadId: string,
    state: KeepAliveStateRow,
    dto: KeepAliveThreadDto,
    rule: JudgeRule,
    turnEnd: number,
    usedTokens: number,
    window: number,
    nowMs: number,
  ): Promise<JudgeDecision> {
    const facts: JudgeFacts = { contextTokens: usedTokens, contextWindow: window, messages: 0, redactions: 0 };
    const fallback = (reason: JudgeFailReason) =>
      this.judgeFallback(threadId, state, rule, turnEnd, nowMs, reason, facts, nowMs);
    const settings = this.deps.judgeSettings?.();
    if (!settings || !judgeConfigured(settings)) return fallback("not-configured");
    const url = parseJudgeUrl(settings.url);
    if (!url) return fallback("invalid-url");
    const apiKey = settings.apiKey.trim();
    let messages: JudgeMessage[] = [];
    try { messages = await this.judgeTail(threadId, state); } catch {}
    if (!messages.length) return fallback("no-tail");
    const classA = isClassARole(state.role);
    let packet: JudgePacket;
    try {
      packet = buildJudgePacket({
        role: classA ? state.role as "orchestrator" | "architect" : "none",
        title: dto.title ?? "",
        minutesSinceHuman: this.minutesSinceHuman(state, nowMs),
        handoffFresh: classA ? (this.handoffFresh(state) ? "yes" : "no") : "n/a",
        messages,
      }, apiKey);
    } catch { return fallback("redact-failed"); }
    facts.messages = packet.messages;
    facts.redactions = packet.redactions;
    const decision: JudgeDecision = { turnEnd, rule, state: "pending", source: "judge", at: nowMs };
    this.saveJudgeDecision(threadId, decision);
    this.judgeClient.submit(url, apiKey, packet, (result) => {
      const apply = () => this.onJudgeResult(threadId, decision, facts, result);
      void (this.deps.runExclusive ? this.deps.runExclusive(apply) : apply()).catch((e) => {
        this.deps.log?.warn?.(`orchestrator: keepalive judge ${threadId}: ${describeError(e)}`);
      });
    });
    return decision;
  }

  /** §36.15 пп.6.2, 6.4: the answer (or a failure) back in the plugin queue. */
  private async onJudgeResult(
    threadId: string,
    asked: JudgeDecision,
    facts: JudgeFacts,
    result: JudgeResult,
  ): Promise<void> {
    if (!this.currentKeepAlive().config.enabled) return;
    const state = this.store().keepAliveGet(threadId);
    if (!state || state.turn_end_at !== asked.turnEnd || state.last_compact_turn_end === asked.turnEnd) return;
    const current = this.judgeDecision(threadId, asked.turnEnd);
    if (current?.state !== "pending" || current.at !== asked.at) return;
    // A newer turn may have ended while its thread.idle still waits in the queue.
    if (await this.computeTurnEnd(threadId, state) !== asked.turnEnd) return;
    const nowMs = this.now();
    let decision: JudgeDecision;
    if (result.ok) {
      decision = { ...asked, state: result.probability >= JUDGE_THRESHOLD ? "waiting" : "proceed" };
      this.saveJudgeDecision(threadId, decision);
      this.judgeEvent(threadId, state, decision, facts, { probability: result.probability, latencyMs: result.latencyMs }, nowMs);
    } else {
      decision = this.judgeFallback(threadId, state, asked.rule, asked.turnEnd, asked.at, result.reason, facts, nowMs, result.latencyMs);
    }
    // Р2 goes its usual way again with fresh reads; Р1 acts on the next pass.
    if (asked.rule === "r2" && decision.state === "proceed") await this.endOfTurn(threadId, state.role, nowMs);
  }

  /** §36.15 п.6.5: a `pending` older than a minute lost its request (plugin restart). */
  private settleJudgeDecision(
    threadId: string,
    state: KeepAliveStateRow,
    decision: JudgeDecision,
    usedTokens: number,
    window: number,
    nowMs: number,
  ): JudgeDecision {
    if (decision.state !== "pending" || nowMs - decision.at <= JUDGE_PENDING_MAX_MS) return decision;
    return this.judgeFallback(threadId, state, decision.rule, decision.turnEnd, decision.at, "interrupted",
      { contextTokens: usedTokens, contextWindow: window, messages: 0, redactions: 0 }, nowMs);
  }

  /** Profile of a thread for event handlers: recorded key if still active, else re-selected. */
  private async profileFor(
    threadId: string,
    state: KeepAliveStateRow | null,
    dto: KeepAliveThreadDto,
  ): Promise<{ key: string; profile: CacheProfile; model: string | null } | null> {
    const { profiles } = this.currentProfiles();
    const providerId = dto.providerId ?? null;
    if (!providerId) return null;
    let model: string | null = null;
    try { model = (await this.deps.threads.defaultExecutionOptions({ threadId }))?.model ?? null; } catch {}
    const key = state?.profile_key;
    if (!model && key && profiles[key] && (key === providerId || key.startsWith(`${providerId}/`))) {
      return { key, profile: profiles[key]!, model: key.includes("/") ? key.slice(key.indexOf("/") + 1) : null };
    }
    const match = selectProfile(profiles, providerId, model);
    return match ? { ...match, model } : null;
  }

  /**
   * §36.5 п.3 / §36.4а (PLUG-564): the end-of-turn steps — HANDOFF stamp, the
   * end of a HANDOFF request turn, then Р2 and the Р3 turn-end step. Only a
   * warm thread with a warm cache; the BB queue is not held.
   */
  private async endOfTurn(threadId: string, role: string, nowMs: number): Promise<void> {
    if (!this.currentKeepAlive().config.enabled) return;
    let state = this.store().keepAliveGet(threadId);
    if (!state || state.mode !== "warm") return;
    const classA = isClassARole(role);
    if (classA) state = await this.scanHandoff(threadId, state, nowMs);

    // HANDOFF request turn ended → outcome (once per request).
    let resolved: "updated" | "not-updated" | null = null;
    if (classA && state.handoff_asked_at != null) {
      const s = this.askState(state, nowMs);
      const marker = `keepalive_handoff_resolved:${threadId}`;
      if ((s === "updated" || s === "not-updated") && this.store().metaGet(marker) !== String(state.handoff_asked_at)) {
        this.store().metaSet(marker, String(state.handoff_asked_at));
        resolved = s;
        this.event("keepalive.handoff", threadId, state.project_id, {
          role,
          action: "asked",
          outcome: s,
          ...(state.handoff_written_at != null ? { writtenAt: state.handoff_written_at } : {}),
        }, nowMs);
      }
    }
    const pending = this.pendingAsks.get(threadId);
    if (pending && (pending.askedAt !== state.handoff_asked_at || resolved || this.askState(state, nowMs) === "expired")) {
      this.pendingAsks.delete(threadId);
    }

    let dto: KeepAliveThreadDto;
    try { dto = await this.deps.threads.get({ threadId }); } catch { return; }
    if (!isVisibleRootDto(dto, {
      allowOwnRootOrchestrator: role === "orchestrator",
      allowHandoffSuccessor: this.store().handoffInherited(threadId),
    })) return;
    const prof = await this.profileFor(threadId, state, dto);
    if (!prof || !sizeOn(prof.profile)) return;
    const turnEnd = state.turn_end_at;
    if (turnEnd == null) return;
    const cold = turnEnd + prof.profile.ttlMinutes * 60_000;
    if (nowMs >= cold) return;
    if (state.compact_requested_at != null || state.last_compact_turn_end === turnEnd) return;

    let ctx: KeepAliveThreadContextResult | null = null;
    try { ctx = await this.deps.threads.context({ threadId }); } catch {}
    if (!ctx?.usage) return;
    const used = ctx.usage.usedTokens;
    const size = sizeThresholds(prof.profile, role, ctx.usage.modelContextWindow);
    state = this.patch(threadId, role, {
      context_tokens: used,
      context_window: size?.window ?? null,
      ...this.lowerCompactAfterTokens(state, used),
    }, nowMs);
    if (!size || size.window == null) {
      if (size) this.emitSkip(state, "window-unknown", nowMs);
      return;
    }
    const W = size.window;

    // Compaction at the end of the HANDOFF request turn (trigger from memory).
    // §36.15 п.1 (PLUG-630): a real request after the HANDOFF request ended the
    // grounds of that decision — Р1 and Р2 ask the judge again.
    const pressure = this.judgePressure(used, W, dto.providerId, prof.model, nowMs);
    const askAnswered = this.realRequestAfterAsk(state) && !pressure && pending?.trigger !== "limit-near";
    if (resolved && pending && pending.askedAt === state.handoff_asked_at && !askAnswered) {
      const trigger = pending.trigger;
      const threshold = trigger === "turn-end" ? size.alwaysAt : trigger === "limit-near" ? (size.limitAt ?? null) : size.pauseAt;
      if (threshold != null && used >= threshold) {
        const architectSkips = resolved === "not-updated" && role === "architect" && trigger !== "turn-end" && used * 100 < FULL_WINDOW_PERCENT * W;
        const hourly = trigger === "turn-end"
          ? this.hourlyBlockedR2(state, threshold, nowMs)
          : trigger === "limit-near"
            ? this.hourlyBlockedR3(state, role, threshold, nowMs)
            : this.hourlyBlocked(state, nowMs);
        if (architectSkips) {
          this.emitSkip(state, "handoff-not-updated", nowMs);
        } else if (hourly) {
          this.emitSkip(state, "size-hourly", nowMs);
        } else if (trigger === "turn-end" || await this.isSimple(threadId, state, dto, nowMs)) {
          if (await this.compactAtTurnEnd(threadId, state, trigger, used, W, threshold, nowMs, pending.deferredBy)) return;
          state = this.store().keepAliveGet(threadId) ?? state;
        }
      }
    }
    if (this.askOpen(state, nowMs)) return;

    // Р2 «Перерос».
    if (size.alwaysAt != null && used >= size.alwaysAt) {
      if (this.hourlyBlockedR2(state, size.alwaysAt, nowMs)) {
        this.emitSkip(state, "size-hourly", nowMs);
        return;
      }
      if (!pressure && !this.askInForce(state, nowMs)) {
        // §36.15 (PLUG-630): the judge is asked last, before the HANDOFF
        // request; what it defers is finished by rule 10б of the pass.
        if (dto.status !== "idle" && dto.status !== "error") {
          this.emitSkip(state, "queue-drained", nowMs);
          return;
        }
        const decision = this.judgeDecision(threadId, turnEnd) ??
          await this.askJudge(threadId, state, dto, "r2", turnEnd, used, W, nowMs);
        if (decision.state !== "proceed") return;
      }
      const gate = this.handoffGate(role, state, used, W, nowMs, "r2");
      if (gate.kind === "ask") { await this.sendHandoffAsk(threadId, state, "turn-end", nowMs); return; }
      if (gate.kind === "go") await this.compactAtTurnEnd(threadId, state, "turn-end", used, W, size.alwaysAt, nowMs);
      return;
    }

    // Р3 turn-end step (orchestrator, architect): no two-slot limit here.
    if (classA && size.limitAt != null && used >= size.limitAt) {
      const enabling = this.limitNearWindows(dto.providerId, prof.model, nowMs);
      if (!this.limitNearApplies(enabling, cold)) return;
      if (this.store().keepAliveRunningRelease?.(threadId, nowMs - RUNNING_RELEASE_MS)) return;
      if (this.hourlyBlockedR3(state, role, size.limitAt, nowMs)) { this.emitSkip(state, "size-hourly", nowMs); return; }
      const gate = this.handoffGate(role, state, used, W, nowMs, "r3");
      if (gate.kind === "skip") { this.emitSkip(state, "handoff-not-updated", nowMs); return; }
      if (gate.kind === "ask") { await this.sendHandoffAsk(threadId, state, "limit-near", nowMs); return; }
      if (gate.kind === "go") await this.compactAtTurnEnd(threadId, state, "limit-near", used, W, size.limitAt, nowMs);
    }
  }

  /** §36.4а С8 п.6: the first completed countable turn after the episode clears it. */
  private async maybeResetOverflow(threadId: string, state: KeepAliveStateRow, nowMs: number): Promise<KeepAliveStateRow> {
    if (state.overflow_state !== "resent" && state.overflow_state !== "gave-up") return state;
    const marker = state.overflow_resent_at ?? 0;
    let latest: KeepAliveJournalEvent | undefined;
    try {
      latest = (await this.deps.threads.events.list({ threadId, order: "desc", types: ["turn/completed"], limit: "1" }))[0];
    } catch { return state; }
    if (!latest || turnStatus(latest) !== "completed") return state;
    if (latest.createdAt <= marker || state.turn_end_at !== latest.createdAt) return state;
    return this.patch(threadId, state.role, { overflow_state: null, overflow_request_ids: null, overflow_resent_at: null }, nowMs);
  }

  private async isOverflowTurn(threadId: string, turnId: string | null | undefined): Promise<boolean> {
    if (!turnId) return false;
    let events: KeepAliveJournalEvent[] = [];
    try {
      events = await this.deps.threads.events.list({
        threadId,
        order: "desc",
        types: ["provider/error", "item/completed"],
        limit: String(JOURNAL_PAGE),
      });
    } catch { return false; }
    const matches = (v: unknown) => typeof v === "string" && OVERFLOW_PATTERNS.some((re) => re.test(v));
    return events.some((e) => {
      if (scopeTurnId(e) !== turnId) return false;
      const d = asObj(e.data);
      if (e.type === "provider/error") return matches(d?.detail) || matches(d?.message);
      const item = asObj(d?.item);
      return item?.type === "agentMessage" && matches(item.text);
    });
  }

  private isOwnPluginRequest(ev: KeepAliveJournalEvent): boolean {
    const text = requestText(ev);
    return asObj(ev.data)?.originPluginId === OWN_PLUGIN_ID &&
      (text.startsWith(KEEPALIVE_PREFIX) || text.startsWith(RESEND_PREFIX));
  }

  /** §36.4а С8 п.2: original requests after the last completed turn, no own messages, no dupes. */
  private async collectOverflowRequests(threadId: string): Promise<{ fromSeq: number; requests: KeepAliveJournalEvent[] }> {
    let fromSeq = 0;
    try {
      const ends = await this.deps.threads.events.list({ threadId, order: "desc", types: ["turn/completed"], limit: String(JOURNAL_PAGE) });
      const ok = ends.find((e) => turnStatus(e) === "completed");
      if (ok) fromSeq = Number(ok.seq) || 0;
      else if (ends.length >= JOURNAL_PAGE) fromSeq = Number(ends.at(-1)?.seq ?? 0) || 0;
    } catch {}
    let reqs: KeepAliveJournalEvent[] = [];
    try { reqs = await this.readJournalAfter(threadId, fromSeq, ["client/turn/requested"]); } catch {}
    const seenIds = new Set<string>();
    const seenTexts = new Set<string>();
    const out: KeepAliveJournalEvent[] = [];
    for (const ev of reqs) {
      if (isCompactRequest(ev) || this.isOwnPluginRequest(ev)) continue;
      const rid = requestIdOf(ev);
      const text = this.overflowText(ev);
      if ((rid && seenIds.has(rid)) || seenTexts.has(text)) continue;
      if (rid) seenIds.add(rid);
      seenTexts.add(text);
      out.push(ev);
    }
    return { fromSeq, requests: out };
  }

  private overflowText(ev: KeepAliveJournalEvent): string {
    const input = asObj(ev.data)?.input;
    const parts = Array.isArray(input) ? input : [];
    return parts.map((p) => {
      const o = asObj(p);
      if (o?.type === "text" || (o && o.type === undefined && typeof o.text === "string")) return String(o.text ?? "");
      return this.deps.t("keepalive.overflowAttachment");
    }).join("\n").trim();
  }

  private async notifyOwner(threadId: string, body: string): Promise<void> {
    if (!this.deps.notifyOwner) {
      this.deps.log?.warn?.(`orchestrator: keepalive overflow: no owner notification for ${threadId}: ${body}`);
      return;
    }
    try { await this.deps.notifyOwner(threadId, this.deps.t("keepalive.overflowAlertTitle"), body); } catch (e) {
      this.deps.log?.warn?.(`orchestrator: keepalive overflow notify ${threadId}: ${describeError(e)}`);
    }
  }

  private overflowCount(state: KeepAliveStateRow): number {
    return parseEpisodeIds(state.overflow_request_ids).length;
  }

  /** §36.4а С8 п.5: no more tries; owner notified. */
  private async overflowGiveUp(threadId: string, error: string, nowMs: number, notify = true): Promise<void> {
    const state = this.store().keepAliveGet(threadId);
    if (!state) return;
    const st = this.patch(threadId, state.role, { overflow_state: "gave-up", overflow_resent_at: nowMs }, nowMs);
    const count = this.overflowCount(st);
    this.event("keepalive.overflow", threadId, st.project_id, {
      phase: "gave-up",
      count,
      requestIds: parseEpisodeIds(st.overflow_request_ids),
      error,
    }, nowMs);
    this.deps.log?.info?.(`orchestrator: keepalive overflow: gave-up ${threadId} count=${count}`);
    if (notify) await this.notifyOwner(threadId, this.deps.t("keepalive.overflowNotifyGaveUp"));
  }

  /** §36.4а С8 пп.4, 8: after the confirmed compaction — resend (orchestrator,
   * architect) or owner notification (Class B). */
  private async overflowAfterCompact(threadId: string, nowMs: number): Promise<void> {
    const state = this.store().keepAliveGet(threadId);
    if (!state) return;
    const role = resolveLocalRootRole(this.store(), threadId) ?? state.role;
    const ids = parseEpisodeIds(state.overflow_request_ids);
    if (!isClassARole(role)) {
      const st = this.patch(threadId, state.role, { overflow_state: "gave-up", overflow_resent_at: nowMs }, nowMs);
      await this.notifyOwner(threadId, this.deps.t("keepalive.overflowNotifyClassB"));
      this.event("keepalive.overflow", threadId, st.project_id, { phase: "gave-up", count: ids.length, requestIds: ids }, nowMs);
      this.deps.log?.info?.(`orchestrator: keepalive overflow: gave-up ${threadId} count=${ids.length}`);
      return;
    }
    const fromSeq = Number(this.store().metaGet(`keepalive_overflow_from:${threadId}`) ?? 0) || 0;
    let reqs: KeepAliveJournalEvent[] = [];
    try { reqs = await this.readJournalAfter(threadId, fromSeq, ["client/turn/requested"]); } catch {}
    const byId = new Map<string, KeepAliveJournalEvent>();
    for (const ev of reqs) { const rid = requestIdOf(ev); if (rid && !byId.has(rid)) byId.set(rid, ev); }
    const texts = ids.map((id) => byId.get(id)).filter((e): e is KeepAliveJournalEvent => !!e).map((e) => this.overflowText(e));
    if (texts.length === 0) {
      // Nothing to resend (the original requests are not in the journal):
      // no «0 messages» resend — the chat is compacted, the owner sends again.
      const st = this.patch(threadId, state.role, { overflow_state: "gave-up", overflow_resent_at: nowMs }, nowMs);
      this.event("keepalive.overflow", threadId, st.project_id, { phase: "gave-up", count: ids.length, requestIds: ids, error: "no-texts" }, nowMs);
      this.deps.log?.info?.(`orchestrator: keepalive overflow: gave-up ${threadId} count=${ids.length}`);
      await this.notifyOwner(threadId, this.deps.t("keepalive.overflowNotifyClassB"));
      return;
    }
    const blocks = texts.map((tx, i) => `— ${i + 1} —\n${tx}`).join("\n\n");
    const text = this.deps.t("keepalive.overflowResend", { count: texts.length, blocks });
    if (this.deps.deliveriesHeld?.(threadId)) {
      // §60.9 п.2: the episode stays open; the next pass after the hold resends.
      this.heldResends.add(threadId);
      return;
    }
    // State first: the resend goes out exactly once per episode.
    const st = this.patch(threadId, state.role, { overflow_state: "resent", overflow_resent_at: nowMs }, nowMs);
    try {
      await this.deps.threads.send({ threadId, mode: "queue-if-active", input: [{ type: "text", text, mentions: [] }], originPluginId: OWN_PLUGIN_ID });
    } catch (e) {
      await this.overflowGiveUp(threadId, `send: ${describeError(e)}`, nowMs);
      return;
    }
    this.event("keepalive.overflow", threadId, st.project_id, { phase: "resent", count: texts.length, requestIds: ids }, nowMs);
    this.deps.log?.info?.(`orchestrator: keepalive overflow: resent ${threadId} count=${texts.length}`);
  }

  /**
   * §36.4а С8 (PLUG-564): `turn.failed` with «Prompt is too long» — compact at
   * any cache state, then resend the original texts once (or notify for
   * Class B). A missing state row is created; hidden or delegated threads,
   * no profile or `compactAtTokens: null` → nothing.
   */
  async onTurnFailed(e: { threadId: string; turnId?: string | null; requestId?: string | null }): Promise<void> {
    const threadId = e?.threadId;
    if (!threadId) return;
    const { config } = this.currentKeepAlive();
    if (!config.enabled) return;
    const store = this.store();
    const role = resolveLocalRootRole(store, threadId);
    if (!role) return;
    let state = store.keepAliveGet(threadId);
    if (state?.overflow_state === "gave-up") return;
    if (!(await this.isOverflowTurn(threadId, e.turnId))) return;
    const nowMs = this.now();
    if (state?.overflow_state === "compacting") {
      const { requests } = await this.collectOverflowRequests(threadId);
      const ids = [...new Set([...parseEpisodeIds(state.overflow_request_ids), ...requests.map((r) => requestIdOf(r)).filter((x): x is string => !!x)])];
      this.patch(threadId, state.role, { overflow_request_ids: JSON.stringify(ids) }, nowMs);
      return;
    }
    let dto: KeepAliveThreadDto;
    try { dto = await this.deps.threads.get({ threadId }); } catch { return; }
    if (!isVisibleRootDto(dto, {
      allowOwnRootOrchestrator: role === "orchestrator",
      allowHandoffSuccessor: store.handoffInherited(threadId),
    })) return;
    const prof = await this.profileFor(threadId, state, dto);
    if (!prof || !sizeOn(prof.profile)) return;
    if (!state) state = await this.ensureState(threadId, role, dto, nowMs);
    if (state.profile_key !== prof.key) state = this.patch(threadId, role, { profile_key: prof.key }, nowMs);
    if (state.overflow_state === "resent") {
      await this.overflowGiveUp(threadId, "resend-failed", nowMs);
      return;
    }
    const { fromSeq, requests } = await this.collectOverflowRequests(threadId);
    const ids = requests.map((r) => requestIdOf(r)).filter((x): x is string => !!x);
    store.metaSet(`keepalive_overflow_from:${threadId}`, String(fromSeq));
    state = this.patch(threadId, role, {
      overflow_state: "compacting",
      overflow_request_ids: JSON.stringify(ids),
      overflow_resent_at: null,
    }, nowMs);
    this.event("keepalive.overflow", threadId, state.project_id, { phase: "detected", count: ids.length, requestIds: ids }, nowMs);
    this.deps.log?.info?.(`orchestrator: keepalive overflow: detected ${threadId} count=${ids.length}`);
    if (isClassARole(role) && !this.handoffFresh(state)) {
      this.event("keepalive.handoff", threadId, state.project_id, { role, action: "asked", outcome: "skipped" }, nowMs);
    }
    let fresh: KeepAliveThreadDto;
    try { fresh = await this.deps.threads.get({ threadId }); } catch { fresh = dto; }
    if (fresh.status !== "idle" && fresh.status !== "error") {
      this.patch(threadId, role, { overflow_state: null }, nowMs);
      this.emitSkip(state, "queue-drained", nowMs);
      return;
    }
    const res = await this.requestCompaction(threadId, state, "overflow", state.context_tokens, {}, nowMs, false);
    if (res.requested) return;
    if (res.busy) this.patch(threadId, role, { overflow_state: null }, nowMs);
    else await this.overflowGiveUp(threadId, "compact-call-failed", nowMs);
  }

  /**
   * §36.4а HANDOFF п.3: delegation results, release lines and
   * `orchestrator_tell` to an orchestrator/architect get the last line
   * `keepalive.handoffReminder` when no HANDOFF write followed the previous
   * such message (the first one — when HANDOFF is stale). `accepted()` after
   * a successful send stamps `handoff_stage_at`. No extra turn is started.
   */
  decorateHandoffReminder(threadId: string, text: string): { text: string; accepted: (at?: number) => void } {
    const noop = { text, accepted: () => {} };
    if (!this.currentKeepAlive().config.enabled) return noop;
    const role = resolveLocalRootRole(this.store(), threadId);
    if (!role || !isClassARole(role)) return noop;
    const state = this.store().keepAliveGet(threadId);
    if (!state) return noop;
    const need = state.handoff_stage_at == null
      ? !this.handoffFresh(state)
      : !(state.handoff_written_at != null && state.handoff_written_at > state.handoff_stage_at);
    return {
      text: need ? `${text}\n${this.deps.t("keepalive.handoffReminder")}` : text,
      accepted: (at = this.now()) => {
        const cur = this.store().keepAliveGet(threadId);
        if (!cur) return;
        this.patch(threadId, cur.role, { handoff_stage_at: at }, at);
        if (need) this.event("keepalive.handoff", threadId, cur.project_id, { role, action: "reminded" }, at);
      },
    };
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
    const r3Candidates: Array<{ threadId: string; role: string; used: number; window: number | null; ask: boolean; turnEnd: number }> = [];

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
      if (this.heldResends.has(threadId) && !this.deps.deliveriesHeld?.(threadId)) {
        this.heldResends.delete(threadId);
        await this.overflowAfterCompact(threadId, nowMs);
        state = store.keepAliveGet(threadId) ?? state;
      }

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
        let sleepContextRead = false;
        let sleepContextTokens: number | null = null;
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
              let snap: KeepAliveThreadContextResult | null;
              ({ model: sleepModel, context: snap } = await this.readSnapshotModel(threadId, role, nowMs));
              sleepSnapshotModel = sleepModel;
              sleepContextRead = true;
              sleepContextTokens = snap?.usage?.usedTokens ?? null;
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
          this.noteRealRequest(state, lastReal.createdAt);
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
                  let snap: KeepAliveThreadContextResult | null;
                  ({ model: threadModel, context: snap } = await this.readSnapshotModel(threadId, role, nowMs));
                  sleepContextRead = true;
                  sleepContextTokens = snap?.usage?.usedTokens ?? null;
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
              // §36.4а Р4 (PLUG-564): a cooled thread from 150k gets no L3.
              const sleepProfile = profiles[sleepKey];
              const cooled = sleepProfile != null && state.turn_end_at != null &&
                nowMs >= state.turn_end_at + sleepProfile.ttlMinutes * 60_000;
              if (cooled) {
                let tokens = state.context_tokens;
                if (tokens == null) {
                  if (sleepContextRead) tokens = sleepContextTokens;
                  else {
                    if (contextBudget <= 0) continue;
                    contextBudget--;
                    const { context: snap } = await this.readSnapshotModel(threadId, role, nowMs);
                    tokens = snap?.usage?.usedTokens ?? null;
                    if (tokens != null) state = this.patch(threadId, role, { context_tokens: tokens }, nowMs);
                  }
                }
                if (tokens == null) continue;
                if (tokens >= COLD_LARGE_TOKENS) {
                  this.emitSkip(state, "cold-large", nowMs, {}, `cold-large:${state.asleep_at ?? 0}`);
                  continue;
                }
              }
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
          if (!classA && state.overflow_state == null && state.compact_requested_at == null) store.keepAliveDelete(threadId);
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
        if (!classA && state.overflow_state == null && state.compact_requested_at == null) store.keepAliveDelete(threadId);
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
      const sizeT = sizeThresholds(profile, role, ctx.usage.modelContextWindow);
      state = this.patch(threadId, role, {
        context_tokens: usedTokens,
        context_window: sizeT?.window ?? null,
        ...this.lowerCompactAfterTokens(state, usedTokens),
      }, nowMs);
      if (usedTokens < profile.minContextTokens) { this.emitSkip(state, "context-small", nowMs); continue; }
      // §36.4а: W unknown → Р1–Р3 do not fire, one window-unknown per turn end.
      if (sizeT && sizeT.window == null) this.emitSkip(state, "window-unknown", nowMs);
      const size = sizeT && sizeT.window != null ? sizeT : null;
      const W = size?.window ?? null;
      const hourly = this.hourlyBlocked(state, nowMs);

      const usageMax = findUsageMax(this.usageCache, dto.providerId, model, nowMs);

      // §36.4 rule 10а (PLUG-564, §36.4а Р3): «Лимит близко» — orchestrator and
      // architect only; candidates are compacted after the walk, largest first.
      if (classA && size && size.limitAt != null && usedTokens >= size.limitAt && state.last_compact_turn_end !== turnEnd) {
        const enabling = this.limitNearWindows(dto.providerId, model, nowMs);
        if (this.limitNearApplies(enabling, cold)) {
          if (this.hourlyBlockedR3(state, role, size.limitAt, nowMs)) this.emitSkip(state, "size-hourly", nowMs);
          else if (await this.isSimple(threadId, state, dto, nowMs)) {
            const gate = this.handoffGate(role, state, usedTokens, W, nowMs, "r3");
            if (gate.kind === "skip") this.emitSkip(state, "handoff-not-updated", nowMs);
            else if (gate.kind === "go" || gate.kind === "ask") {
              r3Candidates.push({ threadId, role, used: usedTokens, window: W, ask: gate.kind === "ask", turnEnd });
              continue;
            }
          }
        }
      }

      // §36.4 rule 10б (PLUG-630, §36.15 п.6.5): the deferred Р2 — by Р2 rights,
      // before rule 11 and with no ping on this turn end.
      let judged = W != null ? this.judgeDecision(threadId, turnEnd) : null;
      let r2Deferred = false;
      if (judged && W != null && state.last_compact_turn_end !== turnEnd && state.compact_requested_at == null) {
        judged = this.settleJudgeDecision(threadId, state, judged, usedTokens, W, nowMs);
        if (judged.rule === "r2") {
          const ready = judged.state === "proceed" ||
            (judged.state === "waiting" && nowMs >= due) ||
            (judged.state === "quiet" && nowMs >= Math.min(turnEnd + JUDGE_QUIET_MS, due)) ||
            this.judgePressure(usedTokens, W, dto.providerId, model, nowMs);
          r2Deferred = !ready;
          if (ready && size?.alwaysAt != null && usedTokens >= size.alwaysAt) {
            if (this.hourlyBlockedR2(state, size.alwaysAt, nowMs)) this.emitSkip(state, "size-hourly", nowMs);
            else {
              const deferredBy = judged.state === "waiting" || judged.state === "quiet" ? judged.source : undefined;
              const gate = this.handoffGate(role, state, usedTokens, W, nowMs, "r2");
              if (gate.kind === "ask") await this.sendHandoffAsk(threadId, state, "turn-end", nowMs, deferredBy);
              if (gate.kind === "go") await this.compactAtTurnEnd(threadId, state, "turn-end", usedTokens, W, size.alwaysAt, nowMs, deferredBy);
              continue;
            }
          }
        }
      }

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

      // §36.4 rule 11а (PLUG-564, §36.4а Р1 пп.1–2): silence and the request
      // before due — orchestrator and architect only; Class B is not
      // compacted by silence.
      if (
        classA && size && W != null && size.pauseAt != null && usedTokens >= size.pauseAt &&
        state.last_compact_turn_end !== turnEnd && !r2Deferred &&
        nowMs < due && nowMs >= turnEnd + pauseMsOf(profile)
      ) {
        if (hourly) this.emitSkip(state, "size-hourly", nowMs);
        else if (await this.isSimple(threadId, state, dto, nowMs)) {
          const gate = this.handoffGate(role, state, usedTokens, W, nowMs, "r1");
          const preDue = nowMs >= Math.max(turnEnd + pauseMsOf(profile), due - HANDOFF_PRE_DUE_MS);
          const compactNow = gate.kind === "go" && (gate.why === "fresh" || gate.why === "updated" || preDue);
          const askNow = preDue && gate.kind === "ask";
          if (compactNow || askNow) {
            // §36.15 (PLUG-630): the judge is asked last; `pending` and
            // `waiting` — nothing on this pass, rule 14 decides at due.
            if (!this.judgePressure(usedTokens, W, dto.providerId, model, nowMs) && !this.askInForce(state, nowMs)) {
              judged ??= await this.askJudge(threadId, state, dto, "r1", turnEnd, usedTokens, W, nowMs);
              if (judged.state === "pending" || judged.state === "waiting") continue;
            }
            if (compactNow) await this.compactSize(threadId, state, "pause", usedTokens, W, size.pauseAt, nowMs);
            else await this.sendHandoffAsk(threadId, state, "pause", nowMs);
            continue;
          }
          if (preDue && gate.kind === "skip") this.emitSkip(state, "handoff-not-updated", nowMs);
        }
      }

      // §36.4 rule 12 (PLUG-504, PLUG-509): silence window strictly [due, cold);
      // neither L1 stage 1 nor sleep nor a ping runs before due.
      if (nowMs < due) continue;

      // §36.4 rule 12a (PLUG-509): L1 stage 1 preemptive compaction strictly
      // inside [due, cold). PLUG-564: Class B only sleeps, no compaction.
      if (
        usageMax &&
        config.limitCompactPercent !== null &&
        usageMax.maxPercent >= config.limitCompactPercent
      ) {
        let compactRequested = false;
        let sleepSeq: number | undefined;
        if (classA && profile.compactOnSleep !== false && state.last_compact_turn_end !== turnEnd) {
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

      // §36.4 rule 14 (PLUG-564, §36.4а Р1 п.3, former L2): compaction instead
      // of the ping at due. "done" — compaction, request or open request (no
      // ping on this pass); "ping" — fall through to rules 15–16.
      const rule14 = async (): Promise<"done" | "ping"> => {
        if (!size || size.pauseAt == null || usedTokens < size.pauseAt || state.last_compact_turn_end === turnEnd) return "ping";
        if (hourly) { this.emitSkip(state, "size-hourly", nowMs); return "ping"; }
        if (this.askOpen(state, nowMs)) return "done";
        if (!(await this.isSimple(threadId, state, dto, nowMs))) return "ping";
        const gate = this.handoffGate(role, state, usedTokens, W, nowMs, "r1");
        if (gate.kind === "go") {
          const res = await this.compactSize(threadId, state, "due", usedTokens, W, size.pauseAt, nowMs);
          return res.busy ? "ping" : "done";
        }
        if (gate.kind === "ask") { await this.sendHandoffAsk(threadId, state, "due", nowMs); return "done"; }
        if (gate.kind === "wait") return "done";
        this.emitSkip(state, "handoff-not-updated", nowMs);
        return "ping";
      };

      if (!classA) {
        // §36.4 rules 14 then 13 for Class B (PLUG-564): compaction instead of
        // the ping without the session condition; then the ping by the switch
        // with an active session, otherwise sleep WITHOUT compaction.
        if (await rule14() === "done") continue;
        if (!(this.warmEnabled(role) && activeSession && !maxWarm)) {
          const reason = maxWarm ? ("max-warm" as const) : ("no-open-work" as const);
          await this.transitionSleep(state, reason, false, nowMs);
          continue;
        }
      } else {
        // §36.4 rule 13 (PLUG-504, PLUG-509, PLUG-529): sleep check runs BEFORE rule 14 inside [due, cold).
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
        if (await rule14() === "done") continue;
      }

      // §36.4 rule 15 (PLUG-568, PLUG-564): warm ping only for roles whose
      // switch is on; never after an own compaction of this turn end, never
      // while a HANDOFF request is open.
      if (!this.warmEnabled(role)) continue;
      const latest = store.keepAliveGet(threadId) ?? state;
      if (latest.last_compact_turn_end === turnEnd) continue;
      if (this.askOpen(latest, nowMs)) continue;
      if (latest.last_ping_turn_end === turnEnd) continue;
      await this.sendKeepAliveMessage({
        threadId,
        role,
        profileKey: match.key,
        trigger: "warm",
        state: latest,
        threadDto: dto,
        contextTokens: usedTokens,
        usedPercent: usageMax?.maxPercent ?? null,
        nowMs,
        decisionTurnEnd: turnEnd,
        prebuiltSummary: summary ?? undefined,
      });
    }

    // §36.4 rule 10а after the walk: Р3 candidates by size, while fewer than
    // two own compactions are open across all threads. The rest wait.
    if (r3Candidates.length) {
      r3Candidates.sort((a, b) => b.used - a.used);
      let open = store.keepAliveList().filter((s) => s.compact_requested_at != null).length;
      for (const c of r3Candidates) {
        if (open >= 2) break;
        const st = store.keepAliveGet(c.threadId);
        if (!st || st.compact_requested_at != null || st.last_compact_turn_end === c.turnEnd || st.turn_end_at !== c.turnEnd) continue;
        if (c.ask) {
          await this.sendHandoffAsk(c.threadId, st, "limit-near", nowMs);
          continue;
        }
        const res = await this.compactSize(c.threadId, st, "limit-near", c.used, c.window, LIMIT_NEAR_TOKENS, nowMs);
        if (res.requested) open++;
      }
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
        // §36.4а Р2 (PLUG-564): also on the first registration of the row.
        await this.endOfTurn(thread.id, localRole, nowMs);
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
      await this.endOfTurn(thread.id, localRole, nowMs);
      return;
    }

    state = await this.scanCompact(thread.id, state, nowMs);
    const { turnEnd, closeEpisode } = await this.computeTurnEndWithEpisode(thread.id, state);

    const installedAt = Number(store.metaGet("keepalive_installed_at") ?? 0);
    const afterAt = state.mode === "asleep" ? (state.asleep_at ?? 0) : installedAt;
    const reals = await this.findRealRequests(thread.id, state, afterAt, state.mode !== "asleep");
    const firstReal = reals[0] ?? null;
    const lastReal = reals.length > 0 ? reals[reals.length - 1]! : null;
    this.noteRealRequest(state, lastReal?.createdAt);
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
        const woke = this.patch(thread.id, localRole, patch, nowMs);
        this.event("keepalive.wake", thread.id, state.project_id, { reason: "turn", turnSeq: firstReal.seq }, nowMs);
        await this.maybeResetOverflow(thread.id, woke, nowMs);
        await this.endOfTurn(thread.id, localRole, nowMs);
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
    const next = this.patch(thread.id, localRole, patch, nowMs);
    // §36.4а (PLUG-564): С8 reset, then HANDOFF stamp → request end → Р2/Р3.
    await this.maybeResetOverflow(thread.id, next, nowMs);
    if (this.currentKeepAlive().config.enabled) await this.endOfTurn(thread.id, localRole, nowMs);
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
    if (state.compact_requested_at != null && state.overflow_state === "compacting" && state.compact_pre_seq != null) {
      // §36.4а С8: the thread.failed of the overflowed turn itself may arrive
      // after С8 requested its compaction — only a failure after the request
      // closes it.
      let failedAfter = false;
      try {
        const ends = await this.readJournalAfter(thread.id, Number(state.compact_pre_seq) || 0, ["turn/completed"]);
        failedAfter = ends.some((e) => turnStatus(e) !== "completed");
      } catch {}
      if (!failedAfter) return;
    }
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
      if (state.overflow_state === "compacting") await this.overflowGiveUp(thread.id, "thread-failed", nowMs);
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

export interface KeepAliveStatusSize {
  on: boolean;
  contextWindow: number | null;
  pauseAt: number | null;
  alwaysAt: number | null;
  limitAt?: number;
  afterTokens: number | null;
  compactConfirmedAt: number | null;
  handoffWrittenAt: number | null;
  handoffStale: boolean | null;
  overflowState: string | null;
  cold: boolean;
}

/** §36.10: status block, local state only. */
export function getKeepAliveStatus(
  store: DelegationStore,
  acceptedKeepAliveRaw: string | undefined,
  acceptedCacheProfilesRaw: string | undefined,
  usageErrors: string[] = [],
  t: T = createT("ru"),
  warmSettings?: Record<string, unknown>,
  nowMs: number = Date.now(),
  judgeSettings?: JudgeSettings,
): {
  enabled: boolean;
  limitCompactPercent: number | null;
  limitSkipPercent: number;
  /** §36.2а п.7: enabled warm switches in table order, `none` for chats without a role. */
  warmRoles: string[];
  /** §36.15 п.2.4 (PLUG-630): are the judge's address and key set. */
  judge: { configured: boolean };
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
    /** §36.10 п.2 (PLUG-564): last `keepalive.skip` reason of the thread. */
    lastSkipReason: string | null;
    /** §36.10 п.2 (PLUG-564): size compaction block; `limitAt` only for orchestrator/architect. */
    size: KeepAliveStatusSize;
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
    const on = sizeOn(profile);
    const thr = profile && on ? sizeThresholds(profile, s.role, s.context_window) : null;
    const cold = warmUntil != null && nowMs >= warmUntil;
    const size: KeepAliveStatusSize = {
      on,
      contextWindow: s.context_window,
      pauseAt: thr?.pauseAt ?? null,
      alwaysAt: thr?.alwaysAt ?? null,
      ...(isClassARole(s.role) ? { limitAt: LIMIT_NEAR_TOKENS } : {}),
      afterTokens: s.compact_after_tokens,
      compactConfirmedAt: s.compact_confirmed_at,
      handoffWrittenAt: s.handoff_written_at,
      handoffStale: isClassARole(s.role)
        ? !(s.handoff_written_at != null && s.handoff_written_at > (s.last_event_at ?? 0))
        : null,
      overflowState: s.overflow_state,
      cold,
    };
    if (profile) {
      if (cold && s.context_tokens != null) statusText += `, ${t("keepalive.status.cold", { used: s.context_tokens })}`;
      else if (!on) statusText += `, ${t("keepalive.status.sizeOff")}`;
      else if (s.context_tokens != null && thr?.window != null) {
        statusText += `, ${t("keepalive.status.size", { used: s.context_tokens, window: thr.window, pause: thr.pauseAt ?? "-", always: thr.alwaysAt ?? "-" })}`;
      }
    }
    const lastKey = (s.last_skip_key ?? "").split("|").filter(Boolean).at(-1) ?? null;
    const lastSkipReason = lastKey ? lastKey.slice(0, lastKey.lastIndexOf(":") > 0 ? lastKey.lastIndexOf(":") : lastKey.length) : null;
    if (lastSkipReason) statusText += `, ${t("keepalive.status.lastSkip", { reason: lastSkipReason })}`;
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
      lastSkipReason,
      size,
      statusText,
    };
  });
  return {
    enabled: config.enabled,
    limitCompactPercent: config.limitCompactPercent,
    limitSkipPercent: config.limitSkipPercent,
    warmRoles: warmRoles(warmSettings),
    judge: { configured: judgeConfigured(judgeSettings) },
    errors: [
      ...kaErrors,
      ...cpErrors,
      ...usageErrors,
      // The value itself is never shown.
      ...(judgeSettings?.url.trim() && !parseJudgeUrl(judgeSettings.url) ? ["decisionGatewayUrl: invalid"] : []),
    ],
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

/**
 * §36.4а С8 (PLUG-564): the `turn.failed` chain — the watchdog first, then the
 * keepalive handler, which runs even if the watchdog threw (its error is
 * rethrown afterwards for the log).
 */
export async function runTurnFailedChain(watchdog: () => Promise<unknown>, keepAlive: () => Promise<unknown>): Promise<void> {
  let failed = false;
  let error: unknown;
  try { await watchdog(); } catch (e) { failed = true; error = e; }
  await keepAlive();
  if (failed) throw error;
}

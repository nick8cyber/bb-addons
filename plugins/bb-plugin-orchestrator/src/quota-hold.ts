/**
 * orchestrator §52 (r34.80, PLUG-591, ADR-0101): how long an exhausted
 * quota group stays closed, and the hidden probe that finds out the limit
 * has opened. The classification part is pure; `createQuotaProbe` gets
 * every side effect through its deps.
 */
import { randomUUID } from "node:crypto";
import { type BbCli, runJson, runChecked } from "./bb-cli.js";
import type { PresetShowResponse } from "./delegate.js";
import { isThreadGoneError } from "./errors.js";
import {
  findUsageMax,
  parseResetsAt,
  type KeepAliveProviderUsage,
  type UsageWindowCache,
} from "./keepalive.js";
import { findRoute, isProviderRefusalAnswer, type Policy } from "./policy.js";
import { parsePiGatewayModel } from "./public-egress.js";
import type { DelegationStore, RouteHoldKind, RouteHoldRow } from "./store.js";
import type {
  WatchdogDeps,
  WatchdogThreadDto,
  WatchdogThreadEvent,
  turnTailVerdict,
} from "./watchdog.js";
import { rejectedStart } from "./turn-tail.js";
import { effectiveRouteTrust } from "./zero-leak-gate.js";

const MINUTE_MS = 60_000;
/** §52.1 п.1: the hold outlives the announced reset by this much. */
const RESET_MARGIN_MS = MINUTE_MS;
/** §52.1 п.1: the room a `long` hold leaves for its own probe. */
const PROBE_GRACE_MS = 60 * MINUTE_MS;
/** §52.1 п.2: a reset further away than this is not believed. */
const RESET_MAX_AHEAD_MS = 35 * 24 * 60 * MINUTE_MS;
/** §52.4 п.4: a claimed probe keeps the group closed at least this long. */
const PROBE_MIN_HOLD_MS = 15 * MINUTE_MS;
/** §52.4 п.5: no verdict within this window — «другая ошибка». */
export const PROBE_TIMEOUT_MS = 10 * MINUTE_MS;
export const PROBE_PROMPT = "Reply with OK. Do not use tools.";
/** §52.5 п.1: `timing.longQuotaHoldMinutes` default — a day. */
export const DEFAULT_LONG_QUOTA_HOLD_MINUTES = 1440;

/** §5.2 typed signal: `errorInfo.category` values that mean quota. */
export const QUOTA_CATEGORIES: ReadonlySet<string> = new Set(["rate-limit", "billing"]);

/**
 * §52.1 п.3: whole provider phrases about a monthly or weekly limit;
 * `routes.*.longQuotaPatterns` extends. A bare `monthly` is deliberately
 * absent — «upgrade your monthly plan» also rides short-limit texts.
 */
export const BUILTIN_LONG_QUOTA_PATTERNS = [
  "monthly google ai ultra allowance",
  "weekly usage quota has been exhausted",
  "weekly individual quota reached",
  "weekly individual usage limit reached",
  "weekly third-party quota reached",
  "weekly third-party usage limit reached",
  "monthly individual quota reached",
  "monthly individual usage limit reached",
  "monthly third-party quota reached",
  "monthly third-party usage limit reached",
] as const;

/**
 * §64.8 п.1 (r34.96, PLUG-648): empty-balance refusal phrases (case-insensitive).
 * Unlike short quota exhaustion, an empty balance stays held for `longQuotaHoldMinutes`.
 */
export const EMPTY_BALANCE_PATTERNS = [
  "insufficient_quota",
  "insufficient_user_quota",
  "insufficient quota",
  "insufficient balance",
  "insufficient_balance",
  "balance exhausted",
  "balance is exhausted",
  "credit balance is too low",
  "payment required",
  "余额不足",
  "额度不足",
] as const;

const HTTP_402_RE =
  /(?:^\s*|\b(?:http|status(?:[\s_-]+code)?|error)(?:\s*[:=]\s*|\s+))402\b/i;

/**
 * §64.8 п.1: whether a provider refusal means empty balance (not a short window).
 * Plain `"402"` inside text (ports, line numbers, token counts like `"read 1402 tokens"`)
 * is rejected; only `status === 402`, leading `402`, `HTTP 402` / `status [code] 402` /
 * `error: 402`, or an `EMPTY_BALANCE_PATTERNS` phrase matches.
 */
export function isEmptyBalance(
  text: string | null | undefined,
  status?: number | null,
): boolean {
  if (status === 402) return true;
  if (!text) return false;
  if (matchesPatterns(text, EMPTY_BALANCE_PATTERNS)) return true;
  return HTTP_402_RE.test(text);
}

export const matchesPatterns = (text: string, patterns: readonly string[]): boolean => {
  const hay = text.toLowerCase();
  return patterns.some((p) => hay.includes(p.toLowerCase()));
};

/** The full refusal text and the journal time of the event carrying it. */
export interface QuotaRefusal {
  text: string;
  at: number;
  /** §64.8 п.2: optional HTTP status code from `errorInfo.httpStatusCode`. */
  status?: number;
}

export interface QuotaHoldPlan {
  kind: RouteHoldKind;
  until: number;
  probeAt: number | null;
}

const DURATION_PART =
  String.raw`\d+\s*(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])`;
// A digit right after the unit («2h2m») is allowed, a letter is not.
const RESETS_IN = new RegExp(
  String.raw`\bresets in\s+(${DURATION_PART}(?:[\s,]*(?:and\s+)?${DURATION_PART})*)`,
  "gi",
);
const DURATION_UNIT = /(\d+)\s*([dhms])/gi;
const UNIT_MS: Readonly<Record<string, number>> = {
  d: 24 * 60 * MINUTE_MS,
  h: 60 * MINUTE_MS,
  m: MINUTE_MS,
  s: 1000,
};
/** The zone must be complete: `UTC+8` is not `UTC`. */
const RESETS_AT =
  /\bresets at\s+(\d{4}-\d{2}-\d{2})[T\s]\s*(\d{2}:\d{2}(?::\d{2})?)(?:\.\d+)?\s*(UTC|Z|[+-]\d{2}:\d{2})(?![\w+:-])/gi;
/** The JSON may itself be quoted inside the text, hence `\\*`. */
const RESETS_AT_FIELD =
  /"?\b(?:resetsAt|resets_at|reset_at)\\*"\s*:\s*(?:\\*"([^"\\]+)\\*"|(\d+))/gi;
const ISO_WITH_ZONE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i;

function unixTime(digits: string): number {
  if (/^\d{10}$/.test(digits)) return Number(digits) * 1000;
  if (/^\d{13}$/.test(digits)) return Number(digits);
  return Number.NaN;
}

const believable = (at: number, now: number): boolean =>
  Number.isFinite(at) && at > now && at <= now + RESET_MAX_AHEAD_MS;

/**
 * §52.1 п.2: the latest usable reset time named by a refusal text, or
 * null. `resets in` counts from the refusal itself (`at`), not from the
 * moment the plugin got to it.
 */
export function parseResetTime(text: string, at: number, now: number): number | null {
  const found: number[] = [];
  for (const m of text.matchAll(RESETS_IN)) {
    let ms = 0;
    for (const part of m[1]!.matchAll(DURATION_UNIT)) {
      ms += Number(part[1]) * UNIT_MS[part[2]!.toLowerCase()]!;
    }
    found.push(at + ms);
  }
  for (const m of text.matchAll(RESETS_AT)) {
    const zone = /^utc$/i.test(m[3]!) ? "Z" : m[3]!.toUpperCase();
    found.push(Date.parse(`${m[1]}T${m[2]}${zone}`));
  }
  for (const m of text.matchAll(RESETS_AT_FIELD)) {
    if (m[2] !== undefined) found.push(unixTime(m[2]));
    else if (ISO_WITH_ZONE.test(m[1]!)) found.push(Date.parse(m[1]!.replace(" ", "T")));
    else found.push(unixTime(m[1]!));
  }
  const usable = found.filter((t) => believable(t, now));
  return usable.length ? Math.max(...usable) : null;
}

/** §52.1 п.1 row 1 and п.5: the plan for a known reset time. */
export function resetHoldPlan(input: {
  resetAt: number;
  /** `set_at` of the hold — the probe step counts from it (§52.4 п.2). */
  setAt: number;
  longMinutes: number;
  probeAllowed: boolean;
}): QuotaHoldPlan {
  const until = input.resetAt + RESET_MARGIN_MS;
  const step = input.setAt + input.longMinutes * MINUTE_MS;
  return {
    kind: "reset",
    until,
    probeAt: input.probeAllowed && until > step ? step : null,
  };
}

function longHoldPlan(now: number, longMinutes: number, probeAllowed: boolean): QuotaHoldPlan {
  const step = now + longMinutes * MINUTE_MS;
  return probeAllowed
    ? { kind: "long", until: step + PROBE_GRACE_MS, probeAt: step }
    : { kind: "long", until: step, probeAt: null };
}

/** §52.1 п.1 / §64.8 п.3: the single place that decides how long a group is closed. */
export function classifyQuotaHold(input: {
  text: string;
  /** When the provider refused (`createdAt` of the journal event). */
  at: number;
  now: number;
  longPatterns: readonly string[];
  shortMinutes: number;
  longMinutes: number;
  probeAllowed: boolean;
  /** §64.8 п.1: optional HTTP status code from `errorInfo.httpStatusCode`. */
  status?: number;
}): QuotaHoldPlan {
  const { text, now, longMinutes, probeAllowed } = input;
  const resetAt = parseResetTime(text, input.at, now);
  if (resetAt !== null) {
    return resetHoldPlan({ resetAt, setAt: now, longMinutes, probeAllowed });
  }
  if (matchesPatterns(text, input.longPatterns) || isEmptyBalance(text, input.status)) {
    return longHoldPlan(now, longMinutes, probeAllowed);
  }
  return { kind: "short", until: now + input.shortMinutes * MINUTE_MS, probeAt: null };
}

/**
 * §52.1 п.5: the latest reset among the provider's fully used windows, or
 * null. `model` is asked for only when an exhausted window names one.
 */
export async function usageResetAt(
  usage: KeepAliveProviderUsage | undefined,
  model: () => Promise<string | null | undefined>,
  now: number,
): Promise<number | null> {
  if (!usage || usage.status !== "ok") return null;
  const windows = (usage.windows ?? []).flatMap((w): UsageWindowCache[] => {
    const resetsAtMs = parseResetsAt(w.resetsAt);
    if (!(w.usedPercent >= 100) || resetsAtMs === null || !believable(resetsAtMs, now)) return [];
    return [{
      label: w.label,
      key: w.label,
      usedPercent: w.usedPercent,
      resetsAtMs,
      ...(w.model !== undefined ? { model: w.model } : {}),
    }];
  });
  if (!windows.length) return null;
  const modelId = windows.some((w) => w.model) ? await model() : null;
  // `findUsageMax` applies the `applicableWindows` rule of §36.6.
  const mine = findUsageMax(
    { p: { status: "ok", windows, fetchedAt: now } }, "p", modelId, now,
  )?.windows ?? [];
  return mine.length ? Math.max(...mine.map((w) => w.resetsAtMs!)) : null;
}

const ONE_OFF_PREFIX = "preset:";

/**
 * §52.4 п.3 / §64.8 п.4: whether the route behind a hold may be probed.
 * Trusted routes are probed via hidden BB threads; a `public` route is probed
 * ONLY when guarded (via the egress guard's direct probe, never a BB thread).
 */
export function probeAllowedFor(
  policy: Policy | null | undefined,
  route: string,
  provider: string,
  guarded?: boolean | { guarded?: boolean },
): boolean {
  const isGuarded = typeof guarded === "boolean" ? guarded : guarded?.guarded === true;
  if (route.startsWith(ONE_OFF_PREFIX)) {
    const trust = effectiveRouteTrust({ provider }).trust;
    return trust !== "public" || isGuarded;
  }
  const found = findRoute(policy, route);
  if (!found) return false;
  return effectiveRouteTrust(found).trust !== "public" || isGuarded;
}

export const describeHold = (
  action: string,
  hold: Pick<RouteHoldRow, "quota_group" | "kind" | "until">,
): string =>
  `quota-hold: ${action} group=${hold.quota_group} kind=${hold.kind} ` +
  `until=${new Date(hold.until).toISOString()}`;

export interface QuotaProbeDeps {
  store: DelegationStore;
  bbCli: BbCli;
  threads: WatchdogDeps["threads"];
  loadPolicy(): Promise<{ policy: Policy | null }>;
  /** §16.1: drop BB's queued auto-retries of the probe thread. */
  cancelRetries(threadId: string): Promise<true | string>;
  turnTailVerdict: typeof turnTailVerdict;
  /** §5.2: the built-in short patterns; the long ones are added here. */
  quotaPatterns: readonly string[];
  /** §64.8 п.4: direct HTTP balance probe via the local egress guard (no BB thread). */
  probeGuardedGateway?: (
    gatewayId: string,
    modelId: string,
    quotaPatterns: readonly string[],
  ) => Promise<ProbeOutcome>;
  now(): number;
  log: { info?(m: string): void; warn?(m: string): void };
}

interface ActiveProbe {
  token: string;
  route: string;
  startedAt: number;
  threadId: string | null;
}

type ProbeOutcome =
  | { kind: "ok" }
  | { kind: "quota"; text: string; at: number; status?: number }
  | { kind: "other"; why: string };

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The thread DTO has no fixed error field — take the first one present. */
function threadErrorText(thread: WatchdogThreadDto): string | null {
  const dto = thread as unknown as Record<string, unknown>;
  for (const value of [dto.error, dto.lastError, dto.errorMessage, dto.statusReason]) {
    const text = typeof value === "string"
      ? value
      : (value as { message?: unknown } | null | undefined)?.message;
    if (typeof text === "string" && text.length > 0) return text;
  }
  return null;
}

/**
 * §52.4: one short hidden request per closed group per step — never a
 * delegation. `tick` runs on the 60 s beat outside `deps.enqueue`; the
 * claim lives in SQLite, so a restart neither loses nor repeats a probe.
 */
export function createQuotaProbe(deps: QuotaProbeDeps) {
  const { store, log } = deps;
  /** Kept in memory too: a new hold may replace the rows mid-probe, and
   * the thread still has to be finished and cleaned up. */
  let active: ActiveProbe | null = null;
  let busy = false;

  const longStepMs = (policy: Policy | null): number =>
    (policy?.timing?.longQuotaHoldMinutes ?? DEFAULT_LONG_QUOTA_HOLD_MINUTES) * MINUTE_MS;

  const logRows = (action: string, rows: readonly RouteHoldRow[]) => {
    for (const row of rows) log.info?.(describeHold(action, row));
  };

  const applyOutcome = async (probe: ActiveProbe, outcome: ProbeOutcome): Promise<void> => {
    const rows = store.quotaHoldsByToken(probe.token);
    if (outcome.kind === "ok") {
      store.releaseHolds(probe.token);
      logRows("probe-ok", rows);
      return;
    }
    if (outcome.kind === "other") {
      store.finishProbe(probe.token);
      logRows("probe-failed", rows);
      log.warn?.(`orchestrator: quota probe ${probe.route}: ${outcome.why.slice(0, 200)}`);
      return;
    }
    const at = deps.now();
    const longMinutes = longStepMs((await deps.loadPolicy()).policy) / MINUTE_MS;
    const resetAt = parseResetTime(outcome.text, outcome.at, at);
    for (const row of rows) {
      // No time named: `reset` keeps its own `until`, `long` starts over.
      const plan = resetAt !== null
        ? resetHoldPlan({ resetAt, setAt: at, longMinutes, probeAllowed: true })
        : row.kind === "long"
          ? longHoldPlan(at, longMinutes, true)
          : null;
      store.replaceHold(row.quota_group, probe.token, plan
        ? {
            kind: plan.kind,
            until: plan.until,
            set_at: at,
            probe_at: plan.probeAt,
            reason: `probe: ${outcome.text}`.slice(0, 200),
          }
        : {});
    }
    store.finishProbe(probe.token);
    logRows("probe-refused", store.quotaHoldsByToken(probe.token));
  };

  /** §52.4 п.5: stop the auto-retry, the turn, the thread, its folder. */
  const cleanup = async (threadId: string): Promise<void> => {
    const step = async (name: string, fn: () => Promise<unknown>) => {
      try {
        return await fn();
      } catch (e) {
        log.warn?.(`orchestrator: quota probe ${name} ${threadId}: ${message(e)}`);
        return undefined;
      }
    };
    const cancelled = await deps.cancelRetries(threadId);
    if (cancelled !== true) log.warn?.(`orchestrator: quota probe ${threadId}: ${cancelled}`);
    const read = () =>
      step("threads.get", () => deps.threads.get({ threadId })) as Promise<WatchdogThreadDto | undefined>;
    const thread = await read();
    if (!thread || (thread.status !== "idle" && thread.status !== "error")) {
      await step("threads.stop", () => deps.threads.stop({ threadId }));
    }
    await step("threads.archive", async () => deps.threads.archive?.({ threadId }));
    // The spawn answer may lack it while the thread is `starting`.
    const environmentId = thread?.environmentId ?? (await read())?.environmentId;
    if (!environmentId) return;
    await step("environment delete", () =>
      runChecked(deps.bbCli, ["environment", "delete", environmentId], { timeoutMs: 60_000 }));
  };

  const finish = async (probe: ActiveProbe, outcome: ProbeOutcome): Promise<void> => {
    await applyOutcome(probe, outcome);
    active = null;
    if (probe.threadId) await cleanup(probe.threadId);
  };

  /** The preset the probe may run with, or why it must not start. */
  const probePreset = async (
    route: string,
  ): Promise<
    NonNullable<PresetShowResponse["preset"]> & {
      providerId: string;
      guardedGateway?: { gatewayId: string; modelId: string };
    }
  > => {
    const { policy } = await deps.loadPolicy();
    const oneOff = route.startsWith(ONE_OFF_PREFIX);
    const found = oneOff ? undefined : findRoute(policy, route);
    if (!oneOff && !found) throw new Error("route is not in the policy");
    const name = found?.preset ?? route.slice(ONE_OFF_PREFIX.length);
    const { preset } = await runJson<PresetShowResponse>(
      deps.bbCli, ["tasks", "preset", "show", name, "--json"], { timeoutMs: 15_000 },
    );
    const providerId = preset?.providerId;
    if (!preset || !providerId) throw new Error(`preset ${name} has no provider`);
    // The trust was granted to the route's provider, not to another one.
    if (found && found.provider !== providerId) throw new Error(`preset ${name} changed its provider`);
    const parsedModel = providerId === "pi" ? parsePiGatewayModel(preset.modelId ?? found?.model) : null;
    const enabledGateways = new Set(policy?.publicEgress?.gateways ?? []);
    const isGuarded = Boolean(
      !oneOff &&
      found &&
      effectiveRouteTrust(found).trust === "public" &&
      parsedModel?.isGuardEntry &&
      enabledGateways.has(parsedModel.gatewayId),
    );
    if (!probeAllowedFor(policy, route, providerId, isGuarded)) {
      throw new Error("route is public");
    }
    return {
      ...preset,
      providerId,
      ...(isGuarded && parsedModel
        ? { guardedGateway: { gatewayId: parsedModel.gatewayId, modelId: parsedModel.modelId } }
        : {}),
    };
  };

  const launch = async (probe: ActiveProbe): Promise<void> => {
    let threadId: string;
    try {
      const preset = await probePreset(probe.route);
      // §64.8 п.4: guarded `public` routes probe directly through the egress guard — no BB thread!
      if (preset.guardedGateway) {
        if (!deps.probeGuardedGateway) {
          await finish(probe, { kind: "other", why: "egress guard probe is not configured" });
          return;
        }
        const route = findRoute((await deps.loadPolicy()).policy, probe.route);
        const patterns = [
          ...deps.quotaPatterns,
          ...BUILTIN_LONG_QUOTA_PATTERNS,
          ...(route?.quotaPatterns ?? []),
          ...(route?.longQuotaPatterns ?? []),
        ];
        const outcome = await deps.probeGuardedGateway(
          preset.guardedGateway.gatewayId,
          preset.guardedGateway.modelId,
          patterns,
        );
        await finish(probe, outcome);
        return;
      }
      const projects = await runJson<{ id?: string; kind?: string }[]>(
        deps.bbCli, ["project", "list", "--include-personal", "--json"], { timeoutMs: 15_000 },
      );
      const personal = Array.isArray(projects)
        ? projects.find((p) => p?.kind === "personal")?.id
        : undefined;
      if (!personal) throw new Error("personal project not found");
      const spawned = await runJson<{ id?: unknown }>(deps.bbCli, [
        "thread", "spawn",
        "--project", personal,
        "--new-environment", "personal",
        "--visibility", "hidden",
        "--title", "Quota probe",
        "--provider", preset.providerId,
        ...(preset.modelId ? ["--model", preset.modelId] : []),
        ...(preset.reasoningLevel ? ["--reasoning-level", preset.reasoningLevel] : []),
        ...(preset.permissionMode ? ["--permission-mode", preset.permissionMode] : []),
        ...(preset.serviceTier ? ["--service-tier", preset.serviceTier] : []),
        "--prompt", PROBE_PROMPT,
        "--json",
      ], { unsetEnv: ["BB_THREAD_ID"] });
      if (typeof spawned?.id !== "string" || !spawned.id) throw new Error("spawn returned no thread id");
      threadId = spawned.id;
    } catch (e) {
      await finish(probe, { kind: "other", why: `not started: ${message(e)}` });
      return;
    }
    probe.threadId = threadId;
    store.setProbeThread(probe.token, threadId);
  };

  /** `null` — no verdict yet, the next tick reads again. */
  const readOutcome = async (probe: ActiveProbe): Promise<ProbeOutcome | null> => {
    const threadId = probe.threadId;
    if (!threadId) return { kind: "other", why: "no thread recorded" };
    if (deps.now() - probe.startedAt >= PROBE_TIMEOUT_MS) {
      return { kind: "other", why: "no answer in time" };
    }
    let thread: WatchdogThreadDto;
    let events: WatchdogThreadEvent[];
    try {
      thread = await deps.threads.get({ threadId });
      if (thread.deletedAt || thread.archivedAt) return { kind: "other", why: "thread is gone" };
      events = await deps.threads.events.list({ threadId, order: "desc", limit: "100" });
    } catch (e) {
      return isThreadGoneError(e) ? { kind: "other", why: "thread is gone" } : null;
    }
    const verdict = deps.turnTailVerdict(events);
    const failure: (QuotaRefusal & { category?: string }) | null =
      "text" in verdict
        ? verdict
        : rejectedStart(events) ??
          (thread.status === "error"
            ? { text: threadErrorText(thread) ?? "thread failed", at: deps.now() }
            : null);
    if (failure) {
      const route = findRoute((await deps.loadPolicy()).policy, probe.route);
      const quota =
        (failure.category !== undefined && QUOTA_CATEGORIES.has(failure.category)) ||
        isEmptyBalance(failure.text, failure.status) ||
        matchesPatterns(failure.text, [
          ...deps.quotaPatterns,
          ...BUILTIN_LONG_QUOTA_PATTERNS,
          ...(route?.quotaPatterns ?? []),
          ...(route?.longQuotaPatterns ?? []),
        ]);
      return quota
        ? { kind: "quota", text: failure.text, at: failure.at, ...(failure.status !== undefined ? { status: failure.status } : {}) }
        : { kind: "other", why: failure.text };
    }
    if (thread.status !== "idle" || !("clean" in verdict)) return null;
    if (verdict.interrupted) return { kind: "other", why: "turn interrupted" };
    if (!verdict.completed) return null;
    const answer = await deps.threads.output({ threadId }).catch(() => null);
    if (!answer?.output?.trim()) return null;
    return isProviderRefusalAnswer(answer.output)
      ? { kind: "other", why: "provider refused in the answer" }
      : { kind: "ok" };
  };

  const pass = async (): Promise<void> => {
    if (!active) {
      const row = store.activeProbeHold();
      if (row) {
        active = {
          token: row.token!,
          route: row.probe_route ?? "",
          startedAt: row.probe_started_at!,
          threadId: row.probe_thread_id,
        };
      }
    }
    if (active) {
      const outcome = await readOutcome(active);
      if (outcome) await finish(active, outcome);
      return;
    }
    const at = deps.now();
    const claimed = store.claimProbe({
      now: at,
      stepMs: longStepMs((await deps.loadPolicy()).policy),
      minHoldMs: PROBE_MIN_HOLD_MS,
      token: randomUUID(),
    });
    if (!claimed.length) return;
    logRows("probe", claimed);
    active = {
      token: claimed[0]!.token!,
      route: claimed[0]!.probe_route!,
      startedAt: at,
      threadId: null,
    };
    await launch(active);
  };

  return {
    /** One step of the probe; overlapping ticks collapse into one. */
    tick: async (): Promise<void> => {
      if (busy) return;
      busy = true;
      try {
        await pass();
      } finally {
        busy = false;
      }
    },
  };
}

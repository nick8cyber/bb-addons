/**
 * What the account pill, the server, the host RPC and both bridges agree on
 * (provider-agy-acp §13, PLUG-626): schemas, RPC contracts and the pure
 * functions that turn them into text.
 *
 * This file is bundled into the browser. It must not import `node:*`,
 * `src/accounts.ts` or anything that pulls them in: `bb plugin build` then
 * fails with `Could not resolve "node:fs"`. A type needed from a Node module
 * is repeated here instead. Schemas never transform a value, so the input and
 * output types of each Standard Schema are the same.
 */
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

/** Local name of the `extension.state` kind; the wire adds the plugin id. */
export const ACCOUNT_STATE_KIND = "account-state";
export const ACCOUNT_STATUS_TAG = "agy:account-status";
export const DEFAULT_PRESERVE_WAIT_MS = 15 * 60_000;

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

export const switchReasonSchema = z.enum([
  "quota",
  "validation-required",
  "tos-disabled",
  "ineligible",
  "auth-dead",
  "model",
  "install",
  "manual",
  "manual-fallback",
]);
export type SwitchReason = z.infer<typeof switchReasonSchema>;

export const agyAccountStateSchema = z.object({
  mode: z.enum(["pool", "direct", "relay"]),
  accountLabel: z.string().nullable(),
  install: z.string().nullable(),
  model: z.string().nullable(),
  status: z.enum([
    "active",
    "waiting-preserve",
    "cooling",
    "deferred",
    "parked",
  ]),
  resetAtMs: z.number().nullable(),
  waitUntilAtMs: z.number().nullable(),
  /** The one sign of a switch: non-null means there was one (§13.2). */
  previousAccountLabel: z.string().nullable(),
  previousResetAtMs: z.number().nullable(),
  switchReason: switchReasonSchema.nullable(),
  switchedAtMs: z.number().nullable(),
  /** The account picked by hand; null is "Auto". */
  preferredAccountLabel: z.string().nullable(),
  /** Stamp of the last pick or reset; null — nobody ever picked. */
  preferredAccountUpdatedAtMs: z.number().nullable(),
  updatedAtMs: z.number(),
});
export type AgyAccountState = z.infer<typeof agyAccountStateSchema>;

export const agyPoolAccountSchema = z.object({
  label: z.string(),
  priority: z.number(),
  install: z.string().nullable(),
  parkedReason: z
    .enum(["validation-required", "tos-disabled", "auth-dead", "other"])
    .nullable(),
  geminiCooldownUntilMs: z.number().nullable(),
  threePartyCooldownUntilMs: z.number().nullable(),
  selectedModelCooldownUntilMs: z.number().nullable(),
  modelSupport: z.enum(["supports", "unsupported", "unknown"]),
  lastUsedMs: z.number().nullable(),
  status: z.enum([
    "disabled",
    "parked",
    "unavailable",
    "unsupported",
    "cooling",
    "free",
  ]),
});
export type AgyPoolAccount = z.infer<typeof agyPoolAccountSchema>;

export const agyHostAccountStatusSchema = z.object({
  poolConfigured: z.boolean(),
  snapshotAtMs: z.number(),
  resolvedModel: z.string().nullable(),
  pinnedAccountLabel: z.string().nullable(),
  pinnedUpdatedAtMs: z.number().nullable(),
  threadState: agyAccountStateSchema.nullable(),
  preferredAccountLabel: z.string().nullable(),
  preferredAccountUpdatedAtMs: z.number().nullable(),
  predictedAccountLabel: z.string().nullable(),
  nextCandidateLabel: z.string().nullable(),
  earliestPoolResetAtMs: z.number().nullable(),
  accounts: z.array(agyPoolAccountSchema),
});
export type AgyHostAccountStatus = z.infer<typeof agyHostAccountStatusSchema>;

export const agyAccountStatusSchema = agyHostAccountStatusSchema.extend({
  isAgyThread: z.boolean(),
  hostAvailable: z.boolean(),
});
export type AgyAccountStatus = z.infer<typeof agyAccountStatusSchema>;

export const selectionRefusalSchema = z.enum([
  "pool-off",
  "unknown-account",
  "disabled",
  "parked",
  "install-unavailable",
  "write-failed",
  "not-agy",
  "host-unavailable",
  "no-project",
]);
export type SelectionRefusal = z.infer<typeof selectionRefusalSchema>;

export const accountSelectionResultSchema = z.object({
  ok: z.boolean(),
  reason: selectionRefusalSchema.nullable(),
  preferredAccountLabel: z.string().nullable(),
  preferredAccountUpdatedAtMs: z.number().nullable(),
});
export type AccountSelectionResult = z.infer<
  typeof accountSelectionResultSchema
>;

export function emptyHostAccountStatus(nowMs: number): AgyHostAccountStatus {
  return {
    poolConfigured: false,
    snapshotAtMs: nowMs,
    resolvedModel: null,
    pinnedAccountLabel: null,
    pinnedUpdatedAtMs: null,
    threadState: null,
    preferredAccountLabel: null,
    preferredAccountUpdatedAtMs: null,
    predictedAccountLabel: null,
    nextCandidateLabel: null,
    earliestPoolResetAtMs: null,
    accounts: [],
  };
}

// ---------------------------------------------------------------------------
// RPC contracts
// ---------------------------------------------------------------------------

/** Server → host. Only the read may be retried by the SDK. */
export const agyHostContract = defineRpcContract({
  accountStatus: {
    experimental_retryable: true,
    input: z.object({
      threadId: z.string().nullable(),
      model: z.string().nullable(),
    }),
    output: agyHostAccountStatusSchema,
  },
  selectAccount: {
    input: z.object({
      threadId: z.string(),
      accountLabel: z.string().nullable(),
    }),
    output: accountSelectionResultSchema,
  },
  skipPreserveWait: {
    input: z.object({ threadId: z.string() }),
    output: accountSelectionResultSchema,
  },
});

/** Browser → server. */
export const rpcContract = defineRpcContract({
  accountStatus: {
    tags: () => [ACCOUNT_STATUS_TAG],
    input: z.object({
      threadId: z.string().nullable(),
      projectId: z.string().nullable(),
      model: z.string().nullable(),
      hostId: z.string().nullable(),
      environmentId: z.string().nullable(),
    }),
    output: agyAccountStatusSchema,
  },
  selectAccount: {
    input: z.object({
      threadId: z.string().nullable(),
      projectId: z.string().nullable(),
      hostId: z.string().nullable(),
      environmentId: z.string().nullable(),
      accountLabel: z.string().nullable(),
    }),
    output: accountSelectionResultSchema,
  },
  skipPreserveWait: {
    input: z.object({ threadId: z.string() }),
    output: accountSelectionResultSchema,
  },
});

// ---------------------------------------------------------------------------
// `session/replaced` text (§13.8) — one function for both transports
// ---------------------------------------------------------------------------

export interface AccountSwitchReasonArgs {
  from: string;
  to: string;
  /** Null: the thread moved without a refusal to blame (compaction restore). */
  reason: SwitchReason | null;
  /** The label picked by hand that did not start; only for manual-fallback. */
  requested?: string | null;
  /** The eligibility check is what asked for the verification. */
  eligibilityRefusal?: boolean;
  resetAtMs?: number | null;
  tail: string;
}

/** Why `from` was left, in the words the diagnostics already grep for. */
export function accountSwitchCause(
  from: string,
  reason: SwitchReason,
  options: { requested?: string | null; eligibilityRefusal?: boolean } = {},
): string {
  switch (reason) {
    case "quota":
      return `the quota window closed on ${from}`;
    case "validation-required":
      return options.eligibilityRefusal === true
        ? `${from} failed Google's Antigravity eligibility check and needs Google account verification`
        : `${from} needs Google account verification`;
    case "tos-disabled":
      return `${from} was disabled by Google (Terms of Service)`;
    case "ineligible":
      return `${from} failed Google's Antigravity eligibility check`;
    case "auth-dead":
      return `${from} lost its Google sign-in (auth_required)`;
    case "model":
      return `${from} does not offer the selected model`;
    case "install":
      return `${from} cannot run on this host (its install is unavailable)`;
    case "manual":
      return "switched manually in composer";
    case "manual-fallback":
      return `the account ${options.requested ?? from} selected in composer could not start`;
  }
}

export function formatAccountSwitchReason(
  args: AccountSwitchReasonArgs,
): string {
  const head = `Account switched ${args.from} → ${args.to}: `;
  if (args.reason === null) {
    return `${head}${args.tail}`;
  }
  const cause = accountSwitchCause(args.from, args.reason, args);
  const resets =
    typeof args.resetAtMs === "number"
      ? ` (resets at ${new Date(args.resetAtMs).toISOString()})`
      : "";
  return `${head}${cause}${resets}; ${args.tail}`;
}

// ---------------------------------------------------------------------------
// Labels and countdowns
// ---------------------------------------------------------------------------

const SHORT_LABEL_MAX = 18;
const PAIR_LABEL_MAX = 28;

function clip(text: string, max: number): string {
  const chars = [...text];
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join("")}…`;
}

/** The part before `@`, at most 18 characters with the ellipsis. */
export function shortAccountLabel(label: string): string {
  const at = label.indexOf("@");
  return clip(at > 0 ? label.slice(0, at) : label, SHORT_LABEL_MAX);
}

/** Two short labels that never read the same for two different accounts. */
export function shortAccountPair(from: string, to: string): [string, string] {
  const pair: [string, string] = [
    shortAccountLabel(from),
    shortAccountLabel(to),
  ];
  return pair[0] === pair[1] && from !== to
    ? [clip(from, PAIR_LABEL_MAX), clip(to, PAIR_LABEL_MAX)]
    : pair;
}

/** `45с`, `12м 05с`, `3ч 12м`, `2д 4ч`. */
export function formatCountdown(remainingMs: number): string {
  const total = Math.max(0, Math.ceil(remainingMs / 1_000));
  const days = Math.floor(total / 86_400);
  const hours = Math.floor((total % 86_400) / 3_600);
  const minutes = Math.floor((total % 3_600) / 60);
  const seconds = total % 60;
  if (days > 0) {
    return `${days}д ${hours}ч`;
  }
  if (hours > 0) {
    return `${hours}ч ${minutes}м`;
  }
  if (minutes > 0) {
    return `${minutes}м ${String(seconds).padStart(2, "0")}с`;
  }
  return `${seconds}с`;
}

/** How long until the next repaint of a countdown to `untilMs`. */
export function countdownTickMs(untilMs: number, nowMs: number): number {
  return untilMs - nowMs < 3_600_000 ? 1_000 : 15_000;
}

const SWITCH_REASON_TEXT: Record<SwitchReason, string> = {
  quota: "кончилась квота",
  "validation-required": "нужна проверка аккаунта Google",
  "tos-disabled": "отключён Google за нарушение условий",
  ineligible: "Google не допустил аккаунт",
  "auth-dead": "слетел вход Google",
  model: "нет выбранной модели",
  install: "установка agy недоступна",
  manual: "выбран вручную в композере",
  "manual-fallback": "выбранный вручную аккаунт не запустился",
};

export function switchReasonText(reason: SwitchReason | null): string {
  return reason === null
    ? "не удалось сжать разговор"
    : SWITCH_REASON_TEXT[reason];
}

const PARKED_REASON_TEXT: Record<
  NonNullable<AgyPoolAccount["parkedReason"]>,
  string
> = {
  "validation-required": "нужна проверка аккаунта Google",
  "tos-disabled": "отключён Google за нарушение условий",
  "auth-dead": "слетел вход Google",
  other: "припаркован",
};

export function parkedReasonText(
  reason: NonNullable<AgyPoolAccount["parkedReason"]>,
): string {
  return PARKED_REASON_TEXT[reason];
}

const SELECTION_REFUSAL_TEXT: Record<SelectionRefusal, string> = {
  "pool-off": "Пул аккаунтов на этой машине выключен",
  "unknown-account": "Такого аккаунта больше нет в пуле",
  disabled: "Аккаунт отключён: приоритет 0",
  parked: "Аккаунт припаркован",
  "install-unavailable": "Установка agy этого аккаунта недоступна",
  "write-failed": "Не удалось сохранить выбор, попробуйте ещё раз",
  "not-agy": "Этот тред работает не на Antigravity",
  "host-unavailable": "Хост недоступен",
  "no-project": "Проект ещё не выбран",
};

export function selectionRefusalText(reason: SelectionRefusal | null): string {
  return reason === null
    ? "Не удалось сохранить выбор"
    : SELECTION_REFUSAL_TEXT[reason];
}

// ---------------------------------------------------------------------------
// Merging the live thread state with the pool snapshot (§13.7)
// ---------------------------------------------------------------------------

export interface MergedSwitch {
  from: string;
  reason: SwitchReason | null;
  resetAtMs: number | null;
  atMs: number | null;
}

export interface MergedAccountStatus {
  isNewThread: boolean;
  hostAvailable: boolean;
  poolConfigured: boolean;
  mode: AgyAccountState["mode"] | null;
  accountLabel: string | null;
  install: string | null;
  status: AgyAccountState["status"];
  resetAtMs: number | null;
  waitUntilAtMs: number | null;
  switched: MergedSwitch | null;
  preferredAccountLabel: string | null;
  preferredAccountUpdatedAtMs: number | null;
  predictedAccountLabel: string | null;
  nextCandidateLabel: string | null;
  earliestPoolResetAtMs: number | null;
  accounts: readonly AgyPoolAccount[];
}

export function parseAccountState(value: unknown): AgyAccountState | null {
  const parsed = agyAccountStateSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export function accountOf(
  accounts: readonly AgyPoolAccount[],
  label: string | null,
): AgyPoolAccount | null {
  return label === null
    ? null
    : (accounts.find((account) => account.label === label) ?? null);
}

/**
 * One view of the thread. The label comes from whichever source saw it last;
 * status and switch only from a record that names that same label; the manual
 * pick by its own stamp, because the host RPC changes it without touching
 * `updatedAtMs`; the pool always from the RPC.
 */
export function mergeAccountStatus(
  live: AgyAccountState | null,
  rpc: AgyAccountStatus | null,
  options: { isNewThread?: boolean } = {},
): MergedAccountStatus {
  const accounts = rpc?.accounts ?? [];
  const accountLabel =
    live !== null && live.updatedAtMs >= (rpc?.pinnedUpdatedAtMs ?? 0)
      ? live.accountLabel
      : (rpc?.pinnedAccountLabel ?? live?.accountLabel ?? null);
  const states = [live, rpc?.threadState ?? null]
    .filter((state): state is AgyAccountState => state !== null)
    .filter((state) => state.accountLabel === accountLabel)
    .sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  const state = states[0] ?? null;
  const row = accountOf(accounts, accountLabel);
  const rowStatus: AgyAccountState["status"] =
    row?.status === "parked"
      ? "parked"
      : row?.status === "cooling"
        ? "cooling"
        : "active";
  // An "active" thread state predates a window another thread closed since, or
  // speaks for another model: a newer pool snapshot knows better.
  const rowWins =
    state === null ||
    (state.status === "active" &&
      rowStatus !== "active" &&
      (rpc?.snapshotAtMs ?? 0) >= state.updatedAtMs);
  const liveStamp = live?.preferredAccountUpdatedAtMs ?? -1;
  const rpcStamp = rpc?.preferredAccountUpdatedAtMs ?? -1;
  const preferred = live !== null && liveStamp >= rpcStamp ? live : rpc;
  return {
    isNewThread: options.isNewThread === true,
    // Until the first answer nothing says the host is down.
    hostAvailable: rpc?.hostAvailable ?? true,
    poolConfigured: rpc?.poolConfigured ?? false,
    mode: state?.mode ?? null,
    accountLabel,
    install: state?.install ?? row?.install ?? null,
    status: rowWins ? rowStatus : state.status,
    resetAtMs: rowWins
      ? (row?.selectedModelCooldownUntilMs ?? null)
      : state.resetAtMs,
    waitUntilAtMs: state?.waitUntilAtMs ?? null,
    switched:
      state !== null && state.previousAccountLabel !== null
        ? {
            from: state.previousAccountLabel,
            reason: state.switchReason,
            resetAtMs: state.previousResetAtMs,
            atMs: state.switchedAtMs,
          }
        : null,
    preferredAccountLabel: preferred?.preferredAccountLabel ?? null,
    preferredAccountUpdatedAtMs: preferred?.preferredAccountUpdatedAtMs ?? null,
    predictedAccountLabel: rpc?.predictedAccountLabel ?? null,
    nextCandidateLabel: rpc?.nextCandidateLabel ?? null,
    earliestPoolResetAtMs: rpc?.earliestPoolResetAtMs ?? null,
    accounts,
  };
}

/** The status right now: a window that has already reopened reads as active. */
export function effectiveStatus(
  merged: MergedAccountStatus,
  nowMs: number,
): { status: AgyAccountState["status"]; untilMs: number | null } {
  switch (merged.status) {
    case "waiting-preserve":
      return merged.waitUntilAtMs !== null && merged.waitUntilAtMs > nowMs
        ? { status: "waiting-preserve", untilMs: merged.waitUntilAtMs }
        : { status: "active", untilMs: null };
    case "cooling":
    case "deferred":
      return merged.resetAtMs !== null && merged.resetAtMs > nowMs
        ? { status: merged.status, untilMs: merged.resetAtMs }
        : { status: "active", untilMs: null };
    case "parked":
      return { status: "parked", untilMs: null };
    case "active":
      return { status: "active", untilMs: null };
  }
}

/**
 * Whether a hand-picked account can still take the thread. Cooling counts as
 * usable only for a new thread, whose window may open before it starts.
 */
export function preferredIsUsable(merged: MergedAccountStatus): boolean {
  const label = merged.preferredAccountLabel;
  if (label === null) {
    return false;
  }
  if (label === merged.accountLabel) {
    return true;
  }
  const row = accountOf(merged.accounts, label);
  // No snapshot yet: nothing says the pick is dead.
  return row === null
    ? merged.accounts.length === 0
    : row.status === "free" || row.status === "cooling";
}

// ---------------------------------------------------------------------------
// The pill
// ---------------------------------------------------------------------------

export interface AccountPillView {
  text: string;
  title: string;
  tone: "ok" | "wait" | "bad" | "muted";
  /** The deadline the text counts down to, for the ticker. */
  untilMs: number | null;
}

/** First matching row of the §13.7 table; null draws nothing. */
export function accountPillView(
  merged: MergedAccountStatus,
  nowMs: number,
  preserveWaitMs: number = DEFAULT_PRESERVE_WAIT_MS,
): AccountPillView | null {
  const view = (
    text: string,
    title: string,
    tone: AccountPillView["tone"],
    untilMs: number | null = null,
  ): AccountPillView => ({ text, title, tone, untilMs });
  const left = (untilMs: number): string =>
    `сброс ${formatCountdown(untilMs - nowMs)}`;

  // Host first: while it is down nobody knows whether it has a pool.
  if (!merged.hostAvailable && merged.accountLabel === null) {
    return view("● хост недоступен", "Хост недоступен", "muted");
  }
  if (!merged.poolConfigured && merged.accountLabel === null) {
    return null;
  }

  if (merged.isNewThread) {
    const picked = preferredIsUsable(merged)
      ? merged.preferredAccountLabel
      : null;
    const label = picked ?? merged.predictedAccountLabel;
    if (label === null) {
      return view("⛔ нет аккаунта", "Нет подходящего аккаунта", "bad");
    }
    const short = shortAccountLabel(label);
    const row = accountOf(merged.accounts, label);
    const until = row?.selectedModelCooldownUntilMs ?? null;
    if (until !== null && until > nowMs) {
      return view(
        `⏳ ${picked !== null ? "📌" : "Авто →"} ${short} · ${left(until)}`,
        label,
        "wait",
        until,
      );
    }
    if (picked !== null) {
      return view(`📌 ${short}`, label, "ok");
    }
    const { free, eligible } = poolCounts(merged.accounts);
    return view(`● Авто → ${short} · ${free}/${eligible}`, label, "ok");
  }

  const label = merged.accountLabel;
  if (label === null) {
    // A pool exists but this thread has no account yet.
    return null;
  }
  const short = shortAccountLabel(label);
  const manual = preferredIsUsable(merged);
  const preferred = manual ? merged.preferredAccountLabel : null;
  if (preferred !== null && preferred !== label) {
    const target = accountOf(merged.accounts, preferred);
    if (target?.status === "free") {
      const [a, b] = shortAccountPair(label, preferred);
      return view(
        `📌 ${a} → ${b}`,
        `${label} → ${preferred}: перейдёт на ${preferred} со следующим сообщением`,
        "ok",
      );
    }
  }
  // Below this line the pick, if any, is the account the thread is on.
  const pinned = preferred === label;
  const { status, untilMs } = effectiveStatus(merged, nowMs);
  const pin = pinned ? "📌 " : "";
  if (status === "waiting-preserve" && untilMs !== null) {
    return view(`⏳ ${pin}${short} · ${left(untilMs)}`, label, "wait", untilMs);
  }
  const row = accountOf(merged.accounts, label);
  const longCooldown =
    untilMs !== null && untilMs - nowMs > preserveWaitMs;
  const needsRotation =
    status === "parked" ||
    row?.status === "unsupported" ||
    row?.status === "unavailable" ||
    longCooldown;
  if (needsRotation && merged.nextCandidateLabel !== null) {
    const next = merged.nextCandidateLabel;
    const [a, b] = shortAccountPair(label, next);
    return view(
      `↻ ${a} → ${b}${untilMs !== null ? ` · ${left(untilMs)}` : ""}`,
      `${label} → ${next}: перейдёт на ${next} со следующим сообщением`,
      "wait",
      untilMs,
    );
  }
  if (status === "parked") {
    return view(`⛔ ${short}`, label, "bad");
  }
  const moved =
    merged.switched !== null
      ? shortAccountPair(merged.switched.from, label).join(" → ")
      : null;
  const movedTitle =
    merged.switched !== null
      ? `${merged.switched.from} → ${label}: переехал с ${merged.switched.from} на ${label}`
      : label;
  if ((status === "cooling" || status === "deferred") && untilMs !== null) {
    return view(
      `⏳ ${pin}${moved ?? short} · ${left(untilMs)}`,
      movedTitle,
      "wait",
      untilMs,
    );
  }
  if (moved !== null) {
    return view(`${pinned ? "📌" : "●"} ${moved}`, movedTitle, "ok");
  }
  return view(pinned ? `📌 ${short}` : `● Авто: ${short}`, label, "ok");
}

/** Accounts that could take the model, and how many of them are open now. */
export function poolCounts(accounts: readonly AgyPoolAccount[]): {
  free: number;
  eligible: number;
} {
  const free = accounts.filter((account) => account.status === "free").length;
  const cooling = accounts.filter(
    (account) => account.status === "cooling",
  ).length;
  return { free, eligible: free + cooling };
}

/** The nearest future moment at which something on screen changes. */
export function nextDeadlineMs(
  merged: MergedAccountStatus,
  nowMs: number,
): number | null {
  const candidates = [
    merged.resetAtMs,
    merged.waitUntilAtMs,
    merged.switched?.resetAtMs ?? null,
    ...merged.accounts.flatMap((account) => [
      account.geminiCooldownUntilMs,
      account.threePartyCooldownUntilMs,
      account.selectedModelCooldownUntilMs,
    ]),
  ].filter((ms): ms is number => ms !== null && ms > nowMs);
  return candidates.length > 0 ? Math.min(...candidates) : null;
}

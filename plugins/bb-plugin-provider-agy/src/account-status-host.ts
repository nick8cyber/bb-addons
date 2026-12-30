/**
 * The Node half of the account status (provider-agy-acp §13, PLUG-626):
 *
 * - `thread-accounts-state.json` — the last account state shown per thread,
 *   plus the manual pick and the "don't wait" request. Two processes write
 *   it, the bridge and the host RPC, so every write re-reads the file,
 *   replaces its own key and renames a temp file over it;
 * - the switch bookkeeping both transports share (`AccountTrack`);
 * - the host RPC: `accountStatus` strictly reads, `selectAccount` and
 *   `skipPreserveWait` write this one file and nothing else.
 *
 * Imported only by host.ts and the two bridges — never by server.ts or the
 * browser bundle.
 */
import { readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  type AccountSelectionResult,
  type AccountSessionOption,
  type AgyAccountState,
  type AgyHostAccountStatus,
  type AgyPoolAccount,
  type SelectionRefusal,
  type SwitchReason,
  AUTO_ACCOUNT,
  accountSwitchCause,
  agyAccountStateSchema,
  emptyHostAccountStatus,
  formatAccountSwitchReason,
  modelAccountOptions,
  threadAccountOption,
} from "./account-status-contract.js";
import {
  type AccountHome,
  type AccountLedgerEntry,
  type AccountModelCatalog,
  type AccountsLedger,
  TOS_DISABLED_COOLDOWN_UNTIL_MS,
  accountModelState,
  accountPriority,
  accountsEnabled,
  conversationAccount,
  effectiveCooldownUntilMs,
  listAccounts,
  loadAccountModels,
  loadLedger,
  modelFamilyOf,
  pickAccount,
  quotaGroupOf,
} from "./accounts.js";
import {
  INSTALL_NAME_RE,
  installAvailable,
  installsRegistry,
} from "./installs.js";

export const THREAD_ACCOUNTS_STATE_FILE = "thread-accounts-state.json";
const THREADS_STATE_FILE = "threads-state.json";
export const MAX_RECORDS = 2_000;

/** What the file keeps per thread; the extra field never leaves the host. */
export type ThreadAccountRecord = AgyAccountState & {
  skipWaitRequestedAtMs?: number | null;
};

// ---------------------------------------------------------------------------
// Where the data lives
// ---------------------------------------------------------------------------

/**
 * The daemon hands the bridge `…/bridge-data` and the host RPC its sibling
 * `…/host-data`. The pool lives in the former.
 */
export function resolveBridgeDataDir(
  hostDataDir: string,
  env: NodeJS.ProcessEnv,
): string {
  const override = env.AGY_BRIDGE_DATA_DIR?.trim();
  if (override !== undefined && override.length > 0) {
    return override;
  }
  return basename(hostDataDir) === "bridge-data"
    ? hostDataDir
    : join(dirname(hostDataDir), "bridge-data");
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// thread-accounts-state.json
// ---------------------------------------------------------------------------

type RawThreads = Record<string, unknown>;

function threadsOf(path: string): RawThreads {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as {
      threads?: unknown;
    } | null;
    const threads = parsed?.threads;
    return typeof threads === "object" &&
      threads !== null &&
      !Array.isArray(threads)
      ? (threads as RawThreads)
      : {};
  } catch {
    return {};
  }
}

/**
 * Identity of the file on disk, or null when it is missing. Every writer
 * renames a fresh temp file, so a rewrite within one mtime tick still
 * changes the inode.
 */
export function threadAccountsSignature(dataDir: string): string | null {
  return fileSignature(join(dataDir, THREAD_ACCOUNTS_STATE_FILE));
}

function fileSignature(path: string): string | null {
  try {
    const stat = statSync(path);
    return `${stat.ino}:${stat.mtimeMs}:${stat.size}`;
  } catch {
    return null;
  }
}

/** Parsed `threads` maps of the two big files, keyed by path. */
const threadsCache = new Map<string, { signature: string; threads: RawThreads }>();

function cachedThreadsOf(path: string): RawThreads {
  const signature = fileSignature(path);
  if (signature === null) {
    threadsCache.delete(path);
    return {};
  }
  const hit = threadsCache.get(path);
  if (hit !== undefined && hit.signature === signature) {
    return hit.threads;
  }
  const threads = threadsOf(path);
  threadsCache.set(path, { signature, threads });
  return threads;
}

/** Null for a missing or broken record: a bad one is skipped, not guessed. */
function parseRecord(raw: unknown): ThreadAccountRecord | null {
  const parsed = agyAccountStateSchema.safeParse(raw);
  if (!parsed.success) {
    return null;
  }
  const skip = (raw as { skipWaitRequestedAtMs?: unknown })
    .skipWaitRequestedAtMs;
  return typeof skip === "number" && Number.isFinite(skip)
    ? { ...parsed.data, skipWaitRequestedAtMs: skip }
    : parsed.data;
}

function ownRecord(
  threads: RawThreads,
  threadId: string,
): ThreadAccountRecord | null {
  return Object.hasOwn(threads, threadId)
    ? parseRecord(threads[threadId])
    : null;
}

export function readThreadAccountRecord(
  dataDir: string,
  threadId: string,
): ThreadAccountRecord | null {
  return dataDir === ""
    ? null
    : ownRecord(
        threadsOf(join(dataDir, THREAD_ACCOUNTS_STATE_FILE)),
        threadId,
      );
}

function recordAge(raw: unknown): number {
  const rec = raw as {
    updatedAtMs?: unknown;
    preferredAccountUpdatedAtMs?: unknown;
  } | null;
  const at = (value: unknown): number =>
    typeof value === "number" && Number.isFinite(value) ? value : 0;
  return Math.max(at(rec?.updatedAtMs), at(rec?.preferredAccountUpdatedAtMs));
}

let tmpSeq = 0;

/**
 * Re-read the file, replace one key, rename. Synchronous from the read to
 * the rename. `update` gets the record on disk; null removes it. Returns
 * false when nothing could be written — a lost record costs a pill, never a
 * turn.
 */
export function updateThreadAccountRecord(
  dataDir: string,
  threadId: string,
  update: (current: ThreadAccountRecord | null) => ThreadAccountRecord | null,
): boolean {
  if (dataDir === "") {
    return false;
  }
  const path = join(dataDir, THREAD_ACCOUNTS_STATE_FILE);
  const threads = threadsOf(path);
  const next = update(ownRecord(threads, threadId));
  if (next === null) {
    if (!Object.hasOwn(threads, threadId)) {
      return true;
    }
    delete threads[threadId];
  } else {
    // defineProperty, not assignment: a `__proto__` key must stay a key.
    Object.defineProperty(threads, threadId, {
      value: next,
      configurable: true,
      enumerable: true,
      writable: true,
    });
  }
  const keys = Object.keys(threads);
  if (keys.length > MAX_RECORDS) {
    const byAge = keys
      .filter((key) => key !== threadId)
      .map((key) => ({ key, atMs: recordAge(threads[key]) }))
      .sort((a, b) => a.atMs - b.atMs);
    for (const { key } of byAge.slice(0, keys.length - MAX_RECORDS)) {
      delete threads[key];
    }
  }
  const tmp = `${path}.${process.pid}.${++tmpSeq}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify({ threads })}\n`, "utf8");
    renameSync(tmp, path);
    return true;
  } catch {
    return false;
  }
}

export function forgetThreadAccountRecord(
  dataDir: string,
  threadId: string,
): void {
  updateThreadAccountRecord(dataDir, threadId, () => null);
}

// ---------------------------------------------------------------------------
// The manual pick (§13.10)
// ---------------------------------------------------------------------------

export interface PreferredChoice {
  /** Null is "Auto". */
  label: string | null;
  /** Null: nobody ever picked anything. */
  stampMs: number | null;
}

export const NO_CHOICE: PreferredChoice = { label: null, stampMs: null };

export type PreferredRefusal =
  | "unknown-account"
  | "disabled"
  | "parked"
  | "install-unavailable"
  | "unsupported"
  | "cooling";

function entryOf(
  ledger: AccountsLedger,
  label: string,
): AccountLedgerEntry | undefined {
  return Object.hasOwn(ledger.accounts, label)
    ? ledger.accounts[label]
    : undefined;
}

/** Why the picked account cannot take the thread now, or null when it can. */
export function checkPreferredAccount(args: {
  ledger: AccountsLedger;
  accounts: readonly AccountHome[];
  models: AccountModelCatalog;
  label: string;
  family: string | null;
  nowMs: number;
  locallyAvailable: (label: string) => boolean;
}): PreferredRefusal | null {
  const { label, family, nowMs } = args;
  if (!args.accounts.some((account) => account.label === label)) {
    return "unknown-account";
  }
  const entry = entryOf(args.ledger, label);
  if (accountPriority(entry) === 0) {
    return "disabled";
  }
  if (entry?.parkedReason !== undefined) {
    return "parked";
  }
  if (!args.locallyAvailable(label)) {
    return "install-unavailable";
  }
  if (
    family !== null &&
    accountModelState(
      Object.hasOwn(args.models, label) ? args.models[label] : undefined,
      family,
      nowMs,
    ) === "unsupported"
  ) {
    return "unsupported";
  }
  return effectiveCooldownUntilMs(entry, family) > nowMs ? "cooling" : null;
}

/** A stamp newer than every known one, however far the clocks disagree. */
export function nextChoiceStamp(
  known: number | null | undefined,
  nowMs: number,
): number {
  return Math.max(nowMs, (known ?? 0) + 1);
}

/** The server's word, when it has one: absent fields mean "I don't know". */
export function choiceFromProviderOptions(
  providerOptions: Record<string, unknown>,
): PreferredChoice {
  const stampMs = providerOptions.preferredAccountUpdatedAtMs;
  const label = providerOptions.preferredAccountLabel;
  return typeof stampMs === "number" &&
    Number.isFinite(stampMs) &&
    (label === null || typeof label === "string")
    ? { label, stampMs }
    : NO_CHOICE;
}

function newerChoice(a: PreferredChoice, b: PreferredChoice): PreferredChoice {
  return (b.stampMs ?? -1) > (a.stampMs ?? -1) ? b : a;
}

function choiceOf(record: ThreadAccountRecord | null): PreferredChoice {
  return record === null
    ? NO_CHOICE
    : {
        label: record.preferredAccountLabel,
        stampMs: record.preferredAccountUpdatedAtMs,
      };
}

// ---------------------------------------------------------------------------
// Switch bookkeeping, one per bridge session (§13.3–13.4)
// ---------------------------------------------------------------------------

export interface PendingSwitch {
  from: string;
  reason: SwitchReason | null;
  /** The hand-picked label that did not start (manual-fallback). */
  requested: string | null;
  eligibilityRefusal: boolean;
  /** Stream-json announces before the spawn: the label already named. */
  announcedTo: string | null;
  /** The pick this move knew of: a newer one is not spent by its landing. */
  choiceStampMs: number | null;
}

export interface LandedSwitch extends PendingSwitch {
  to: string;
  resetAtMs: number | null;
  /** False: the chain came back to the account it started from. */
  moved: boolean;
}

export interface AccountTrack {
  previousAccountLabel: string | null;
  previousResetAtMs: number | null;
  switchReason: SwitchReason | null;
  switchedAtMs: number | null;
  pending: PendingSwitch | null;
  /** What the last `thread/identity` landed, for the notice that follows. */
  landed: LandedSwitch | null;
  preferred: PreferredChoice;
  /** The last `sessionOptions.account` this session took (§13.10). */
  menuPick: string | null;
  /** bb sent `menuPick` again: the next option goes out even unchanged. */
  menuPickRepeated: boolean;
  /** The option already said `value: menuPick` since that pick. */
  menuPickShown: boolean;
  /** The last option sent, with deadlines instead of countdowns. */
  lastSessionOptionsJson: string | null;
  /** The thread's menu holds an `account` option of ours. */
  optionShown: boolean;
  /** A `thread/start` that has not reached its first identity yet. */
  starting: boolean;
  /** The file's history was offered to this session once. */
  historyRead: boolean;
  /** When the armed same-account wait fires, and when it was armed. */
  waitUntilAtMs: number | null;
  waitStartedAtMs: number | null;
  lastFileKey: string | null;
  lastSentKey: string | null;
  lastState: AgyAccountState | null;
}

export function newAccountTrack(options: { starting: boolean }): AccountTrack {
  return {
    previousAccountLabel: null,
    previousResetAtMs: null,
    switchReason: null,
    switchedAtMs: null,
    pending: null,
    landed: null,
    preferred: NO_CHOICE,
    menuPick: null,
    menuPickRepeated: false,
    menuPickShown: false,
    lastSessionOptionsJson: null,
    optionShown: false,
    starting: options.starting,
    historyRead: false,
    waitUntilAtMs: null,
    waitStartedAtMs: null,
    lastFileKey: null,
    lastSentKey: null,
    lastState: null,
  };
}

const ELIGIBILITY_REFUSAL = /not eligible for antigravity|eligibility check/iu;

/**
 * An account change began. A change already under way keeps its first `from`
 * and reason: `a1 → a2 → a3` with a dead `a2` is one move `a1 → a3`. The
 * exception is a manual pick that did not start — the reader must not be
 * told they chose `a3`.
 */
export function beginSwitch(
  track: AccountTrack,
  dataDir: string,
  from: string | null,
  reason: SwitchReason | null,
  target: string | null,
): void {
  if (track.pending !== null) {
    if (track.pending.reason === "manual") {
      track.pending.reason = "manual-fallback";
    }
    track.pending.choiceStampMs = track.preferred.stampMs;
    return;
  }
  if (from === null) {
    return;
  }
  // The eligibility check itself may have asked for the verification: then
  // the account is parked for that, and both facts belong in the text. The
  // refusal is often classified by its second half alone, so the ledger's
  // copy of it is asked too.
  const entry =
    dataDir !== "" && (reason === "ineligible" || reason === "validation-required")
      ? entryOf(loadLedger(dataDir), from)
      : undefined;
  const eligibilityRefusal =
    entry?.parkedReason === "validation-required" &&
    (reason === "ineligible" ||
      ELIGIBILITY_REFUSAL.test(entry.lastError ?? ""));
  track.pending = {
    from,
    reason: eligibilityRefusal ? "validation-required" : reason,
    requested: reason === "manual" ? target : null,
    eligibilityRefusal,
    announcedTo: null,
    choiceStampMs: track.preferred.stampMs,
  };
}

/** When `from` reopens, by the ledger as it is now (§13.4 п. 5). */
export function switchResetAtMs(
  dataDir: string,
  pending: PendingSwitch,
  family: string | null,
): number | null {
  if (
    dataDir === "" ||
    pending.reason === "model" ||
    pending.reason === "install"
  ) {
    return null;
  }
  const entry = entryOf(loadLedger(dataDir), pending.from);
  return entry?.parkedReason !== undefined
    ? null
    : futureCooldown(entry, family, Date.now());
}

/**
 * The change is over: the new session announced itself on `label`. Comparing
 * here, not at the start, is what catches `a1 → a2 → a1`.
 */
export function landSwitch(
  track: AccountTrack,
  dataDir: string,
  label: string | null,
  family: string | null,
): LandedSwitch | null {
  const { pending } = track;
  track.pending = null;
  track.landed = null;
  if (
    (pending !== null
      ? pending.choiceStampMs === track.preferred.stampMs
      : track.starting) &&
    track.preferred.label !== null &&
    track.preferred.label !== label
  ) {
    // The thread landed elsewhere: the wish is spent.
    resetChoice(track);
  }
  track.starting = false;
  if (pending === null || label === null) {
    return null;
  }
  const landed: LandedSwitch = {
    ...pending,
    to: label,
    resetAtMs: switchResetAtMs(dataDir, pending, family),
    moved: pending.from !== label,
  };
  if (landed.moved) {
    track.previousAccountLabel = landed.from;
    track.previousResetAtMs = landed.resetAtMs;
    track.switchReason = landed.reason;
    track.switchedAtMs = Date.now();
    track.historyRead = true;
  }
  track.landed = landed;
  return landed;
}

export function resetChoice(track: AccountTrack): void {
  track.preferred = {
    label: null,
    stampMs: nextChoiceStamp(track.preferred.stampMs, Date.now()),
  };
}

/**
 * The newest of the three places a pick can come from: the server's provider
 * options, the file, this session's memory. The winner goes to memory and,
 * when the file is behind, to the file.
 */
export function syncChoice(
  track: AccountTrack,
  dataDir: string,
  threadId: string,
  providerOptions: Record<string, unknown>,
): ThreadAccountRecord | null {
  const record = readThreadAccountRecord(dataDir, threadId);
  const onDisk = choiceOf(record);
  const winner = newerChoice(
    newerChoice(track.preferred, onDisk),
    choiceFromProviderOptions(providerOptions),
  );
  track.preferred = winner;
  if (record !== null && (winner.stampMs ?? -1) > (onDisk.stampMs ?? -1)) {
    saveChoice(dataDir, threadId, winner);
  }
  return record;
}

/** Put a newer pick into the thread's record; without one there is no file. */
function saveChoice(
  dataDir: string,
  threadId: string,
  choice: PreferredChoice,
): void {
  if (readThreadAccountRecord(dataDir, threadId) === null) {
    return;
  }
  updateThreadAccountRecord(dataDir, threadId, (current) =>
    current === null ||
    (current.preferredAccountUpdatedAtMs ?? -1) >= (choice.stampMs ?? -1)
      ? current
      : {
          ...current,
          preferredAccountLabel: choice.label,
          preferredAccountUpdatedAtMs: choice.stampMs,
        },
  );
}

/**
 * §13.10: the account a request carries from the model menu, read once per
 * request and after `syncChoice` — it has no stamp and is newer than anything
 * known. bb repeats a pick until it sees it settled, so the same value again
 * is no new wish: it must not undo what happened to the first one. Returns
 * whether the request carried a pick, that is whether the thread has news.
 */
export function takeMenuPick(
  track: AccountTrack,
  dataDir: string,
  threadId: string,
  pick: string | null,
): boolean {
  if (pick === null || dataDir === "" || poolOff(dataDir)) {
    track.menuPick = null;
    return false;
  }
  if (pick === track.menuPick) {
    track.menuPickRepeated = true;
    return true;
  }
  track.menuPick = pick;
  track.menuPickShown = false;
  const label = pick === AUTO_ACCOUNT ? null : pick;
  if (track.preferred.label !== label) {
    track.preferred = {
      label,
      stampMs: nextChoiceStamp(track.preferred.stampMs, Date.now()),
    };
    saveChoice(dataDir, threadId, track.preferred);
  }
  return true;
}

// ---------------------------------------------------------------------------
// `session/replaced` text (§13.8)
// ---------------------------------------------------------------------------

export type ReplacedKind = { kind: "turn" } | { kind: "resume"; id: string };

/**
 * The reason of a replacement caused by an account refusal or a manual pick.
 * When the chain came back to the same account the names would lie, so only
 * the cause and a fresh conversation are stated.
 */
export function replacedReason(landed: LandedSwitch, what: ReplacedKind): string {
  const lost = "so the conversation context does not carry over";
  if (!landed.moved && landed.reason !== null) {
    return `${accountSwitchCause(landed.from, landed.reason, landed)}; ${
      what.kind === "turn"
        ? "the turn is being re-run on a fresh conversation"
        : `resumed conversation ${what.id} continues on a fresh conversation`
    }, ${lost}`;
  }
  const subject =
    what.kind === "turn"
      ? landed.reason === "manual"
        ? "the turn continues"
        : "the turn is being re-run"
      : `resumed conversation ${what.id} continues`;
  return formatAccountSwitchReason({
    ...landed,
    tail:
      landed.reason === "manual"
        ? `${subject} on ${landed.to} with a summary handoff of the previous conversation`
        : `${subject} on ${landed.to}, ${lost}`,
  });
}

/** `Account switched …; <text>` after a move, `text` alone without one. */
export function withSwitchPrefix(
  landed: LandedSwitch | null,
  text: string,
): string {
  return landed !== null && landed.moved
    ? formatAccountSwitchReason({ ...landed, tail: text })
    : text;
}

// ---------------------------------------------------------------------------
// Building and publishing the state
// ---------------------------------------------------------------------------

/** A future cooldown end; permanent parking is not a reset time. */
function futureCooldown(
  entry: AccountLedgerEntry | undefined,
  family: string | null,
  nowMs: number,
): number | null {
  const until = effectiveCooldownUntilMs(entry, family);
  return until > nowMs && until < TOS_DISABLED_COOLDOWN_UNTIL_MS
    ? until
    : null;
}

/** The bound install, else the registry default; null for anything else. */
function installNameOf(
  dataDir: string,
  entry: AccountLedgerEntry | undefined,
): string | null {
  const bound: unknown = entry?.install;
  if (bound !== undefined) {
    return typeof bound === "string" && INSTALL_NAME_RE.test(bound)
      ? bound
      : null;
  }
  const registry = installsRegistry(dataDir);
  return registry.kind === "ok" ? registry.registry.default : null;
}

export interface AccountStateInput {
  dataDir: string;
  threadId: string;
  track: AccountTrack;
  /** The session's account; a pending switch still shows the old one. */
  accountLabel: string | null;
  relay: boolean;
  model: string | null;
  /** A same-account wait is armed. */
  waiting: boolean;
  deferred: boolean;
  /** Outside the pool the only cooldown known is the blocked snapshot. */
  blockedUntilMs: number | null;
}

function buildAccountState(
  input: AccountStateInput,
  nowMs: number,
): AgyAccountState {
  const { dataDir, track, model } = input;
  const wanted = track.pending?.from ?? input.accountLabel;
  const label =
    wanted !== null &&
    dataDir !== "" &&
    accountsEnabled(process.env) &&
    listAccounts(dataDir).some((account) => account.label === wanted)
      ? wanted
      : null;
  const family = model === null ? null : modelFamilyOf(model);
  const entry =
    label === null ? undefined : entryOf(loadLedger(dataDir), label);
  const parked = entry?.parkedReason !== undefined;
  const cooldown = label !== null
    ? futureCooldown(entry, family, nowMs)
    : input.blockedUntilMs !== null && input.blockedUntilMs > nowMs
      ? input.blockedUntilMs
      : null;
  const status: AgyAccountState["status"] =
    input.waiting && track.waitUntilAtMs !== null
      ? "waiting-preserve"
      : parked
        ? "parked"
        : cooldown === null
          ? "active"
          : input.deferred
            ? "deferred"
            : "cooling";
  // `a1 → a1` is never shown, whatever path led here.
  const switched =
    track.previousAccountLabel !== null && track.previousAccountLabel !== label;
  return {
    mode: label !== null ? "pool" : input.relay ? "relay" : "direct",
    accountLabel: label,
    install: label === null ? null : installNameOf(dataDir, entry),
    model,
    status,
    resetAtMs: parked ? null : cooldown,
    waitUntilAtMs: status === "waiting-preserve" ? track.waitUntilAtMs : null,
    previousAccountLabel: switched ? track.previousAccountLabel : null,
    previousResetAtMs: switched ? track.previousResetAtMs : null,
    switchReason: switched ? track.switchReason : null,
    switchedAtMs: switched ? track.switchedAtMs : null,
    preferredAccountLabel: track.preferred.label,
    preferredAccountUpdatedAtMs: track.preferred.stampMs,
    updatedAtMs: nowMs,
  };
}

/** The last switch survives a bridge restart, but only for the same account. */
function restoreHistory(input: AccountStateInput): void {
  const { track } = input;
  if (track.historyRead) {
    return;
  }
  track.historyRead = true;
  const record = readThreadAccountRecord(input.dataDir, input.threadId);
  if (
    record !== null &&
    record.accountLabel !== null &&
    record.accountLabel === (track.pending?.from ?? input.accountLabel)
  ) {
    track.previousAccountLabel = record.previousAccountLabel;
    track.previousResetAtMs = record.previousResetAtMs;
    track.switchReason = record.switchReason;
    track.switchedAtMs = record.switchedAtMs;
  }
}

/**
 * Write the state to the file and return it when a delta is due. An unchanged
 * state is neither written nor sent: each delta is an event in bb's database.
 * With `emit: false` only the file is written, and the same state goes out on
 * the next call that may emit.
 */
export function recordAccountState(
  input: AccountStateInput,
  options: { emit: boolean },
): AgyAccountState | null {
  const { track, dataDir, threadId } = input;
  restoreHistory(input);
  const keyOf = (state: AgyAccountState): string =>
    JSON.stringify({ ...state, updatedAtMs: 0 });
  let state = buildAccountState(input, Date.now());
  if (keyOf(state) !== track.lastFileKey) {
    updateThreadAccountRecord(dataDir, threadId, (current) => {
      // The host RPC may have written since this session last looked.
      const newest = newerChoice(track.preferred, choiceOf(current));
      if (newest !== track.preferred) {
        track.preferred = newest;
        state = buildAccountState(input, state.updatedAtMs);
      }
      const skip = current?.skipWaitRequestedAtMs;
      return typeof skip === "number"
        ? { ...state, skipWaitRequestedAtMs: skip }
        : state;
    });
    track.lastFileKey = keyOf(state);
    track.lastState = state;
  } else if (track.lastState !== null) {
    state = track.lastState;
  }
  const key = keyOf(state);
  if (!options.emit || key === track.lastSentKey) {
    return null;
  }
  track.lastSentKey = key;
  return state;
}

// ---------------------------------------------------------------------------
// The `account` option of the model menu (§13.11)
// ---------------------------------------------------------------------------

/**
 * The option for each model family of `model/list`, or null when there is no
 * pool to choose from. Reads files only: no probe, no child, no write.
 */
export function modelListAccountOptions(
  dataDir: string,
  families: readonly string[],
): Map<string, AccountSessionOption> | null {
  if (dataDir === "" || poolOff(dataDir)) {
    return null;
  }
  const nowMs = Date.now();
  const pool = readPool(dataDir, nowMs);
  return modelAccountOptions(
    [...new Set(families)].map((family) => ({
      family,
      group: quotaGroupOf(family),
      candidate: pool.pick(family, null),
      accounts: pool.rows(family),
    })),
    nowMs,
  );
}

type Json =
  | string
  | number
  | boolean
  | null
  | Json[]
  | { [key: string]: Json };
/** One option as it goes on the wire, ours or the inner bridge's. */
export type WireSessionOption = { [key: string]: Json };

/** bb takes at most this many options in one state. */
const MAX_SESSION_OPTIONS = 64;

/**
 * What `bb/session-options` has to say after `recordAccountState`: a list of
 * payloads, each for a notification of its own. Usually one or none; a pick
 * the thread did not keep takes two. bb stops repeating a pick when the last
 * state either names it as the value or does not list it, and it may read the
 * two at once — so the first names the pick and the second leaves it out.
 */
export function nextSessionOptions(args: {
  dataDir: string;
  track: AccountTrack;
  /** The inner bridge's own options; null — it has sent none. */
  inner: readonly WireSessionOption[] | null;
}): WireSessionOption[][] {
  const { dataDir, track, inner } = args;
  const state = track.lastState;
  if (state === null) {
    return [];
  }
  const nowMs = Date.now();
  const pool =
    state.mode === "pool" && dataDir !== "" ? readPool(dataDir, nowMs) : null;
  if (pool === null || pool.homes.length === 0) {
    // The pool is gone: take our option back and leave the others alone.
    const key = JSON.stringify(inner ?? []);
    const news =
      track.optionShown ||
      (inner !== null && key !== track.lastSessionOptionsJson);
    track.optionShown = false;
    track.lastSessionOptionsJson = key;
    return news ? [[...(inner ?? [])]] : [];
  }
  const { menuPick } = track;
  const repeated = track.menuPickRepeated;
  track.menuPickRepeated = false;
  const refused =
    menuPick !== null &&
    menuPick !== AUTO_ACCOUNT &&
    menuPick !== state.preferredAccountLabel
      ? menuPick
      : null;
  const option = {
    state,
    accounts: pool.rows(familyFor(state.model)),
    nowMs,
    refused,
  };
  const withInner = (account: AccountSessionOption): WireSessionOption[] => [
    ...(inner ?? []).slice(0, MAX_SESSION_OPTIONS - 1),
    { ...account },
  ];
  const out: WireSessionOption[][] = [];
  if (refused !== null && (repeated || !track.menuPickShown)) {
    out.push(withInner(threadAccountOption({ ...option, acknowledge: true })));
    track.menuPickShown = true;
  }
  // Deadlines, not countdowns: a text that only ticked is not news.
  const key = JSON.stringify(
    withInner(threadAccountOption({ ...option, until: String })),
  );
  if (repeated || out.length > 0 || key !== track.lastSessionOptionsJson) {
    const account = threadAccountOption(option);
    out.push(withInner(account));
    if (account.value === menuPick) {
      track.menuPickShown = true;
    }
  }
  track.lastSessionOptionsJson = key;
  track.optionShown = true;
  return out;
}

// ---------------------------------------------------------------------------
// "Don't wait" (§13.10)
// ---------------------------------------------------------------------------

export const WAIT_WATCH_INTERVAL_MS = 1_000;

/**
 * Watch the file while a same-account wait is armed. `onReason(requested)`
 * runs when there is a reason to look for another account: a request newer
 * than this wait, or a pick on file. It answers whether the wait ended. An
 * unchanged file with nothing asked costs one `stat` per second.
 */
export function watchPreserveWait(args: {
  dataDir: string;
  threadId: string;
  track: AccountTrack;
  /** Is the wait still the session's? False stops the watch. */
  alive: () => boolean;
  providerOptions: () => Record<string, unknown>;
  onReason: (requested: boolean) => boolean;
}): NodeJS.Timeout {
  const { dataDir, threadId, track } = args;
  const startedAtMs = track.waitStartedAtMs ?? Date.now();
  let requested = false;
  const look = (): void => {
    const record = syncChoice(track, dataDir, threadId, args.providerOptions());
    requested ||= (record?.skipWaitRequestedAtMs ?? 0) > startedAtMs;
  };
  let signature = threadAccountsSignature(dataDir);
  look();
  const timer = setInterval(() => {
    if (!args.alive()) {
      clearInterval(timer);
      return;
    }
    const now = threadAccountsSignature(dataDir);
    if (now !== signature) {
      signature = now;
      look();
    }
    if ((requested || track.preferred.label !== null) && args.onReason(requested)) {
      clearInterval(timer);
    }
  }, WAIT_WATCH_INTERVAL_MS);
  timer.unref();
  return timer;
}

// ---------------------------------------------------------------------------
// Host RPC: accountStatus — reads, and only reads
// ---------------------------------------------------------------------------

const KNOWN_PARKED_REASONS = [
  "validation-required",
  "tos-disabled",
  "auth-dead",
] as const;

function publicParkedReason(raw: unknown): AgyPoolAccount["parkedReason"] {
  return raw === undefined
    ? null
    : (KNOWN_PARKED_REASONS.find((reason) => reason === raw) ?? "other");
}

function familyFor(model: string | null | undefined): string | null {
  return model === null ||
    model === undefined ||
    model.length === 0 ||
    model === "acp-default"
    ? null
    : modelFamilyOf(model);
}

/** The pool as the files describe it, read once and written never. */
interface PoolView {
  homes: AccountHome[];
  ledger: AccountsLedger;
  /** Every account as a model family sees it; null — no model asked. */
  rows(family: string | null): AgyPoolAccount[];
  /** Whom the pool would give, a cooling account when nobody is free. */
  pick(family: string | null, exclude: string | null): string | null;
}

function readPool(dataDir: string, nowMs: number): PoolView {
  const homes = accountsEnabled(process.env) ? listAccounts(dataDir) : [];
  const ledger = loadLedger(dataDir, { readOnly: true });
  const models = loadAccountModels(dataDir);
  const available = new Map<string, boolean>();
  const locallyAvailable = (label: string): boolean => {
    let known = available.get(label);
    if (known === undefined) {
      known = installAvailable(dataDir, entryOf(ledger, label)?.install);
      available.set(label, known);
    }
    return known;
  };
  const rowOf = (label: string, family: string | null): AgyPoolAccount => {
    const entry = entryOf(ledger, label);
    const priority = accountPriority(entry);
    const modelSupport =
      family === null
        ? "supports"
        : accountModelState(
            Object.hasOwn(models, label) ? models[label] : undefined,
            family,
            nowMs,
          );
    const lastUsedMs = entry?.lastUsedMs;
    return {
      label,
      priority,
      install: installNameOf(dataDir, entry),
      parkedReason: publicParkedReason(entry?.parkedReason),
      geminiCooldownUntilMs: futureCooldown(entry, "gemini", nowMs),
      threePartyCooldownUntilMs: futureCooldown(entry, "claude-", nowMs),
      selectedModelCooldownUntilMs: futureCooldown(entry, family, nowMs),
      modelSupport,
      lastUsedMs:
        typeof lastUsedMs === "number" && lastUsedMs > 0 ? lastUsedMs : null,
      status:
        priority === 0
          ? "disabled"
          : entry?.parkedReason !== undefined
            ? "parked"
            : !locallyAvailable(label)
              ? "unavailable"
              : modelSupport === "unsupported"
                ? "unsupported"
                : effectiveCooldownUntilMs(entry, family) > nowMs
                  ? "cooling"
                  : "free",
    };
  };
  return {
    homes,
    ledger,
    rows: (family) => homes.map(({ label }) => rowOf(label, family)),
    pick: (family, exclude) =>
      pickAccount(ledger, homes, exclude, {
        family,
        models,
        nowMs,
        locallyAvailable,
      })?.label ?? null,
  };
}

interface PinnedAccount {
  label: string | null;
  atMs: number | null;
}

/**
 * The thread's account. The conversation's owner works for threads older
 * than this file; the record covers stream-json and temporary ids. When the
 * two disagree the fresher one is right: a thread restarted on `a2` still
 * has the `a1` conversation in threads-state.json.
 */
function pinnedAccountOf(
  dataDir: string,
  threadId: string,
  ledger: AccountsLedger,
  record: ThreadAccountRecord | null,
): PinnedAccount {
  const threads = cachedThreadsOf(join(dataDir, THREADS_STATE_FILE));
  const raw = (
    Object.hasOwn(threads, threadId) ? threads[threadId] : null
  ) as { providerThreadId?: unknown; atMs?: unknown } | null;
  const owner =
    accountsEnabled(process.env) && typeof raw?.providerThreadId === "string"
      ? conversationAccount(ledger, raw.providerThreadId)
      : null;
  const ownerAtMs = typeof raw?.atMs === "number" ? raw.atMs : null;
  if (
    record !== null &&
    record.accountLabel !== null &&
    (owner === null || record.updatedAtMs >= (ownerAtMs ?? 0))
  ) {
    return { label: record.accountLabel, atMs: record.updatedAtMs };
  }
  return { label: owner, atMs: owner === null ? null : ownerAtMs };
}

export function readHostAccountStatus(args: {
  bridgeDataDir: string;
  threadId: string | null;
  model: string | null;
}): AgyHostAccountStatus {
  const { bridgeDataDir: dataDir, threadId } = args;
  const nowMs = Date.now();
  if (!isDirectory(dataDir)) {
    return emptyHostAccountStatus(nowMs);
  }
  const pool = readPool(dataDir, nowMs);
  const { homes, ledger } = pool;
  const record =
    threadId === null
      ? null
      : ownRecord(
          cachedThreadsOf(join(dataDir, THREAD_ACCOUNTS_STATE_FILE)),
          threadId,
        );
  const family = familyFor(args.model) ?? familyFor(record?.model);
  const pinned: PinnedAccount =
    threadId === null
      ? { label: null, atMs: null }
      : pinnedAccountOf(dataDir, threadId, ledger, record);
  const pick = (exclude: string | null): string | null =>
    pool.pick(family, exclude);
  const accounts = pool.rows(family);
  const sibling = pinned.label === null ? null : pick(pinned.label);
  const resets = accounts
    .filter((account) => account.status === "cooling")
    .map((account) => account.selectedModelCooldownUntilMs)
    .filter((ms): ms is number => ms !== null);
  const choice = choiceOf(record);
  const state =
    record !== null && record.accountLabel === pinned.label ? record : null;
  return {
    poolConfigured: homes.length > 0,
    snapshotAtMs: nowMs,
    resolvedModel: family,
    pinnedAccountLabel: pinned.label,
    pinnedUpdatedAtMs: pinned.atMs,
    // Parsed again to drop the host-only field.
    threadState: state === null ? null : agyAccountStateSchema.parse(state),
    preferredAccountLabel: choice.label,
    preferredAccountUpdatedAtMs: choice.stampMs,
    predictedAccountLabel: threadId === null ? pick(null) : null,
    nextCandidateLabel:
      accounts.find((account) => account.label === sibling)?.status === "free"
        ? sibling
        : null,
    earliestPoolResetAtMs: resets.length > 0 ? Math.min(...resets) : null,
    accounts,
  };
}

// ---------------------------------------------------------------------------
// Host RPC: the two writers
// ---------------------------------------------------------------------------

const WRITE_VERIFY_DELAY_MS = 50;
const WRITE_ATTEMPTS = 3;

function refused(reason: SelectionRefusal): AccountSelectionResult {
  return {
    ok: false,
    reason,
    preferredAccountLabel: null,
    preferredAccountUpdatedAtMs: null,
  };
}

/** A record for a thread that has not published one yet. */
function blankRecord(accountLabel: string | null): ThreadAccountRecord {
  return {
    mode: "pool",
    accountLabel,
    install: null,
    model: null,
    status: "active",
    resetAtMs: null,
    waitUntilAtMs: null,
    previousAccountLabel: null,
    previousResetAtMs: null,
    switchReason: null,
    switchedAtMs: null,
    preferredAccountLabel: null,
    preferredAccountUpdatedAtMs: null,
    updatedAtMs: Date.now(),
  };
}

/**
 * Write, wait, look again. The rename is atomic but the bridge may have read
 * the file a moment earlier and put its older copy back on top. A stamp newer
 * than ours is not a loss: somebody answered it.
 */
async function writeVerified(
  dataDir: string,
  threadId: string,
  change: (record: ThreadAccountRecord) => ThreadAccountRecord,
): Promise<AccountSelectionResult> {
  for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt += 1) {
    let written: ThreadAccountRecord | null = null;
    const ok = updateThreadAccountRecord(dataDir, threadId, (current) => {
      written = change(
        current ??
          blankRecord(
            pinnedAccountOf(
              dataDir,
              threadId,
              loadLedger(dataDir, { readOnly: true }),
              null,
            ).label,
          ),
      );
      return written;
    });
    if (!ok || written === null) {
      continue;
    }
    const mine: ThreadAccountRecord = written;
    await new Promise((resolve) => setTimeout(resolve, WRITE_VERIFY_DELAY_MS));
    const onDisk = readThreadAccountRecord(dataDir, threadId);
    if (
      onDisk !== null &&
      (onDisk.preferredAccountUpdatedAtMs ?? 0) >=
        (mine.preferredAccountUpdatedAtMs ?? 0) &&
      (onDisk.skipWaitRequestedAtMs ?? 0) >= (mine.skipWaitRequestedAtMs ?? 0)
    ) {
      return {
        ok: true,
        reason: null,
        preferredAccountLabel: mine.preferredAccountLabel,
        preferredAccountUpdatedAtMs: mine.preferredAccountUpdatedAtMs,
      };
    }
  }
  return refused("write-failed");
}

/** `checkPreferredAccount` over the files as they are, without a write. */
function refusalOnDisk(
  dataDir: string,
  label: string,
  model: string | null,
): PreferredRefusal | null {
  const ledger = loadLedger(dataDir, { readOnly: true });
  return checkPreferredAccount({
    ledger,
    accounts: listAccounts(dataDir),
    models: loadAccountModels(dataDir),
    label,
    family: familyFor(model),
    nowMs: Date.now(),
    locallyAvailable: (candidate) =>
      installAvailable(dataDir, entryOf(ledger, candidate)?.install),
  });
}

function poolOff(dataDir: string): boolean {
  return !accountsEnabled(process.env) || listAccounts(dataDir).length === 0;
}

export async function selectAccount(args: {
  bridgeDataDir: string;
  threadId: string;
  accountLabel: string | null;
}): Promise<AccountSelectionResult> {
  const { bridgeDataDir: dataDir, threadId, accountLabel } = args;
  if (!isDirectory(dataDir)) {
    return refused("pool-off");
  }
  if (accountLabel !== null) {
    if (poolOff(dataDir)) {
      return refused("pool-off");
    }
    // No model here, so neither the catalog nor a cooldown decides: the
    // bridge looks again when the turn comes.
    const refusal = refusalOnDisk(dataDir, accountLabel, null);
    if (
      refusal !== null &&
      refusal !== "cooling" &&
      refusal !== "unsupported"
    ) {
      return refused(refusal);
    }
  }
  return writeVerified(dataDir, threadId, (record) => ({
    ...record,
    preferredAccountLabel: accountLabel,
    preferredAccountUpdatedAtMs: nextChoiceStamp(
      record.preferredAccountUpdatedAtMs,
      Date.now(),
    ),
    ...(record.status === "waiting-preserve" &&
    accountLabel !== null &&
    accountLabel !== record.accountLabel &&
    refusalOnDisk(dataDir, accountLabel, record.model) === null
      ? { skipWaitRequestedAtMs: Date.now() }
      : {}),
  }));
}

export async function skipPreserveWait(args: {
  bridgeDataDir: string;
  threadId: string;
}): Promise<AccountSelectionResult> {
  const { bridgeDataDir: dataDir, threadId } = args;
  if (!isDirectory(dataDir) || poolOff(dataDir)) {
    return refused("pool-off");
  }
  return writeVerified(dataDir, threadId, (record) => {
    const label = record.preferredAccountLabel;
    // A pick that would keep the thread where it is contradicts the request.
    const spent =
      label !== null &&
      (label === record.accountLabel ||
        refusalOnDisk(dataDir, label, record.model) !== null);
    return {
      ...record,
      skipWaitRequestedAtMs: Date.now(),
      ...(spent
        ? {
            preferredAccountLabel: null,
            preferredAccountUpdatedAtMs: nextChoiceStamp(
              record.preferredAccountUpdatedAtMs,
              Date.now(),
            ),
          }
        : {}),
    };
  });
}

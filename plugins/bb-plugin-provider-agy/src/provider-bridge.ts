/**
 * The `agy` provider bridge: Antigravity's CLI as a first-class bb provider,
 * speaking the bb Provider Bridge Protocol natively (line-delimited JSON-RPC
 * 2.0 on stdin/stdout, protocol version 2, `thread/delta` grammar.
 *
 * Topology: one bridge process serves every thread on this provider, and each
 * thread owns one `agy` child held open in stream-json mode. A turn is one
 * NDJSON line written to that child's stdin; agy answers with a run of
 * `step_update` events and exactly one `result`, which is this bridge's turn
 * boundary.
 *
 * What the protocol demands and where it is honoured:
 * - Hygiene: unknown method → METHOD_NOT_FOUND, invalid params →
 *   INVALID_PARAMS with the issues, non-JSON and response-shaped lines
 *   ignored without taking the bridge down.
 * - Ids: provider turn and item ids are minted here, with per-process entropy,
 *   and the runtime maps them into its own canonical id space.
 * - Grammar: every accepted turn settles exactly once; every item opens before
 *   any text delta; `thread/identity` and `session.reset` precede the thread's
 *   first delta; a `release` stop fabricates no interruption.
 * - Steering: `steerMode: "queue"`. agy cannot inject into a running turn, so
 *   an accepted `turn/steer` becomes the next turn in this bridge's own queue
 *   — never a dropped request. Only a steer that names a turn the session is
 *   no longer running is refused, with the `staleTurn` hint the runtime keys
 *   on.
 * - Child processes: finalize on `close`, not `exit`; a stale child's output
 *   can never reach a fresh session (`generation` is checked in every
 *   callback); the child's env is derived from this process's, not inherited
 *   implicitly.
 */
import {
  type PromptInput,
  type ThreadDelta,
  type ThreadEventTokenUsageBreakdown,
  BRIDGE_JSON_RPC_ERRORS,
  BRIDGE_NOTIFICATION_METHODS,
  BRIDGE_REQUEST_METHODS,
  PROVIDER_BRIDGE_PROTOCOL_VERSION,
  THREAD_DELTA_GRAMMAR_V3,
  THREAD_DELTA_NOTIFICATION_METHOD,
  experimental_defineProviderBridge,
  initializeParamsSchema,
  modelListParamsSchema,
  threadResumeParamsSchema,
  threadStartParamsSchema,
  threadStopParamsSchema,
  turnStartParamsSchema,
  turnSteerParamsSchema,
  withoutBridgeRuntimeEnv,
} from "@get-bb/plugin-sdk/provider-bridge";
import {
  type ChildProcessWithoutNullStreams,
  execFileSync,
  spawn,
} from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  AGY_NOISE_STEP_TYPES,
  type AgyUsage,
  agySpawnArgs,
  agyUserMessageLine,
  fileTokenStorageEnv,
  parseAgyLine,
  parseAgyModelsOutput,
  resolveAgyCommand,
} from "./agy-cli.js";
import {
  accountByLabel,
  accountPriority,
  accountsEnabled,
  checkIneligibleBreaker,
  clearAccountGroupQuotaCooldown,
  effectiveCooldownUntilMs,
  hasVerificationRequest,
  ineligibleCooldownMs,
  ineligibleStderrBlock,
  isAccountIneligible,
  isLicenseRefusal,
  isValidationRequired,
  listAccounts,
  loadAccountModels,
  loadLedger,
  markAccountCooldown,
  markAccountIneligible,
  markAccountQuotaCooldown,
  markAccountUse,
  modelFamilyOf,
  pickAccount,
  rememberConversation,
  conversationAccount,
  saveLedger,
  type AccountHome,
  type AccountsLedger,
} from "./accounts.js";
import {
  registryLogLine,
  resolveInstall,
  type InstallResolution,
} from "./installs.js";
import {
  classifyError,
  contextRecoveryHint,
  HANDOFF_FILES_HINT,
  httpStatusCodeFor,
  isKeepalivePrompt,
} from "./recovery.js";
import {
  ACCOUNT_STATE_KIND,
  SESSION_OPTIONS_KIND,
  accountSwitchCause,
  menuPickOf,
  withoutMenuPick,
} from "./account-status-contract.js";
import {
  type AccountTrack,
  type LandedSwitch,
  beginSwitch,
  checkPreferredAccount,
  landSwitch,
  modelListAccountOptions,
  newAccountTrack,
  nextSessionOptions,
  recordAccountState,
  replacedReason,
  resetChoice,
  switchResetAtMs,
  syncChoice,
  takeMenuPick,
  watchPreserveWait,
  withSwitchPrefix,
} from "./account-status-host.js";

// ---------------------------------------------------------------------------
// Wire plumbing. One stdout writer, protocol traffic only — a stray log line
// on stdout is invisible to the runtime's reader and a debugging sinkhole, so
// everything diagnostic goes to stderr.
// ---------------------------------------------------------------------------

type JsonRpcId = string | number;

function writeMessage(message: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
}

function respondResult(id: JsonRpcId, result: unknown): void {
  writeMessage({ id, result });
}

function respondError(
  id: JsonRpcId,
  code: number,
  message: string,
  data?: unknown,
): void {
  writeMessage({
    id,
    error: { code, message, ...(data !== undefined ? { data } : {}) },
  });
}

function notify(method: string, params: Record<string, unknown>): void {
  writeMessage({ method, params });
}

/**
 * Diagnostics. The daemon does not capture a bridge's stderr anywhere, so the
 * bridge keeps its own log in the plugin's dataDir — without it, "agy did not
 * report a conversation id" is an unfalsifiable claim.
 */
let logFile: string | null = null;

function log(message: string): void {
  const line = `${new Date().toISOString()} [provider-agy] ${message}\n`;
  process.stderr.write(line);
  if (logFile !== null) {
    try {
      appendFileSync(logFile, line);
    } catch {
      // A log that cannot be written must never break a turn.
    }
  }
}

/**
 * A `turn/steer` that names a turn this session is not running any more. The
 * typed `staleTurn` hint is what the runtime keys on — it drops the steer
 * instead of pattern-matching error text — and `retryable: false` says a
 * second attempt would be just as stale.
 */
function refuseStaleSteer(id: JsonRpcId, message: string): void {
  respondError(id, BRIDGE_JSON_RPC_ERRORS.NO_ACTIVE_TURN, message, {
    recovery: { kind: "staleTurn", message, retryable: false },
  });
}

function invalidParams(id: JsonRpcId, method: string, issues: unknown): void {
  respondError(
    id,
    BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS,
    `Invalid params for ${method}`,
    issues,
  );
}

// ---------------------------------------------------------------------------
// Minted ids. Per-process entropy plus a monotonic counter, so ids never
// collide across bridge restarts or session resumes (#1224).
// ---------------------------------------------------------------------------

const instanceNonce = randomUUID().replaceAll("-", "").slice(0, 12);
let turnCounter = 0;

function mintTurnId(): string {
  turnCounter += 1;
  return `turn_agy_${instanceNonce}_${turnCounter}`;
}

const ZERO_USAGE: ThreadEventTokenUsageBreakdown = {
  totalTokens: 0,
  inputTokens: 0,
  cachedInputTokens: 0,
  outputTokens: 0,
  reasoningOutputTokens: 0,
};

function toBreakdown(usage: AgyUsage): ThreadEventTokenUsageBreakdown {
  return {
    totalTokens: usage.totalTokens,
    inputTokens: usage.inputTokens,
    cachedInputTokens: usage.cacheReadTokens,
    outputTokens: usage.outputTokens,
    reasoningOutputTokens: usage.thinkingTokens,
  };
}

/** agy reports cumulative session usage; bb wants this turn's slice too. */
function subtractUsage(
  total: ThreadEventTokenUsageBreakdown,
  previous: ThreadEventTokenUsageBreakdown,
): ThreadEventTokenUsageBreakdown {
  const nonNegative = (value: number): number => (value > 0 ? value : 0);
  return {
    totalTokens: nonNegative(total.totalTokens - previous.totalTokens),
    inputTokens: nonNegative(total.inputTokens - previous.inputTokens),
    cachedInputTokens: nonNegative(
      total.cachedInputTokens - previous.cachedInputTokens,
    ),
    outputTokens: nonNegative(total.outputTokens - previous.outputTokens),
    reasoningOutputTokens: nonNegative(
      total.reasoningOutputTokens - previous.reasoningOutputTokens,
    ),
  };
}

/**
 * Context-window size by model family, in tokens. agy never reports the
 * window itself, so every size here is an estimate — enough for the thread's
 * usage meter, never a billing claim. Unknown families stay null rather than
 * invented: the meter then shows usage without a denominator.
 */
function contextWindowSize(model: string | undefined): number | null {
  if (model === undefined) {
    return null;
  }
  if (/gemini/i.test(model)) {
    return 1_000_000;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Sessions and turns
// ---------------------------------------------------------------------------

interface OpenItem {
  itemId: string;
  text: string;
}

/** A tool step currently shown live as a `tool` item in the thread. */
interface OpenToolItem {
  itemId: string;
  name: string;
  error: string | null;
  durationMs: number | null;
}

interface Turn {
  turnId: string;
  /**
   * bb's "/compact" — agy runs it as its own compaction. Its failures are
   * never tagged for bb's provider-retry (that re-run is "Please continue.",
   * a normal agent turn, not a compaction), and a rotation re-runs it
   * verbatim, never wrapped in a work handoff.
   */
  compact: boolean;
  /**
   * A bridge-made step of the compaction fallback (see startCompactFallback):
   * "summary" asks the agent, on the conversation that could not be
   * compacted, for its own summary; "seed" opens a fresh conversation with
   * that summary (or the bridge's memo when there is none).
   */
  compactFallback: "summary" | "seed" | undefined;
  /** Everything this turn streamed as agent text (capped). */
  fullText: string;
  /** Absent for the first turn carried on thread/start. */
  clientRequestId: string | undefined;
  prompt: string;
  /** Emitted once the turn reaches the head of the queue. */
  started: boolean;
  /** Wall-clock ms when `writeTurn` handed this turn's prompt to `agy`. */
  startedAtMs: number | null;
  /** agy step_index → the assistant-message item that step streams into. */
  items: Map<number, OpenItem>;
  itemOrdinal: number;
  /**
   * agy step_index (or a negative fallback when the step carries none) → the
   * live `tool` item for a tool step. agy reports tool calls as bare
   * start/settle step_updates — no args, no output — so the item carries the
   * one thing the step does name: which tool ran, when it started, and how it
   * settled. Entries leave the map when the step settles; whatever is still
   * open at the turn's end is closed with the turn.
   */
  toolItems: Map<number, OpenToolItem>;
  /** Distinct keys for tool steps that arrive without a step_index. */
  toolOrdinal: number;
  /**
   * Tool-step errors seen in this turn, verbatim. agy's `result.error` is the
   * last one of these even when the agent retried and finished the work, so
   * the set is what tells a recovered hiccup from a dead turn.
   */
  toolErrors: Set<string>;
  /** A tool step settled after one of `toolErrors` — the agent recovered. */
  toolRecovered: boolean;
  /**
   * How many times this turn was re-driven after agy refused a `write_to_file`
   * as an artifact write (see ARTIFACT_PATH_REFUSAL).
   */
  artifactRetries: number;
  /**
   * The turn streamed assistant text. An artifact refusal on a turn that
   * answered is agy talking about one rejected tool call, not about the turn.
   */
  producedText: boolean;
  /**
   * The turn's agent_response step ran to DONE with text on the wire. A
   * `result` whose status is ERROR on top of a completed reply is agy's
   * conversation-level baggage (the quota-rejection text it re-attaches to
   * every later turn, reproduced live on conversation 44069b14), not a dead
   * turn: the content actually streamed, so the turn settles completed on it.
   * A turn whose reply never completed still fails honestly.
   */
  responseCompleted: boolean;
  /**
   * The input of the most recent agy API call this turn, from a step's own
   * usage. That single number is what the model actually saw last — the
   * honest occupancy of the context window right now. The turn's slice (the
   * cumulative diff) instead sums every call's input, so one heavy multi-tool
   * turn reads as a full window even right after a "/compact" (measured
   * 22.09 on the duty thread: slice 747,867 while the window held ~70k).
   */
  lastStepInputTokens: number | null;
}

/** What a child was spawned with, kept so a dead one can be rebuilt. */
interface SpawnConfig {
  model: string | undefined;
  reasoningLevel: string | undefined;
  envVars: Record<string, string> | undefined;
}

interface Session {
  threadId: string;
  /** agy's conversation id; null until the child's `init` event arrives. */
  providerThreadId: string | null;
  cwd: string;
  child: ChildProcessWithoutNullStreams | null;
  /** Bumped on every child construction; stale callbacks check it (#1402). */
  generation: number;
  /**
   * Whether the CURRENT child has announced itself (`thread/identity` +
   * `session.reset`). Cleared by every child construction, including a
   * rebuild onto the same conversation: the id may be unchanged, but the
   * provider session behind it is new, and the runtime's assembler keeps
   * item/turn maps and open streams until the reset says otherwise. Nothing
   * from a child may be emitted before its own announcement.
   */
  identityAnnounced: boolean;
  /** agy runs one turn per stdin line, in order, so a FIFO is exact. */
  turns: Turn[];
  usageTotal: ThreadEventTokenUsageBreakdown;
  /** Turn text waiting for the child's `init`. */
  pending: Turn[];
  /** Resolved once `init` names the conversation, or the child dies first. */
  identityWaiters: ((providerThreadId: string | null) => void)[];
  stopping: boolean;
  spawnConfig: SpawnConfig;
  /** Why the child died, so a rejected thread/start can say what happened. */
  lastFailure: string | null;
  /** agy's own last words, which usually name the real cause. */
  lastStderr: string | null;
  /** Stderr framing and diagnostics for this child, since its current turn began. */
  childStderr: { tail: string; history: string };
  /**
   * The last error text surfaced to the thread as a `provider.error`, so a
   * tool error, an ERROR result and a stderr banner all carrying the same
   * message do not become three identical error rows. Reset on every
   * `turn.open` so a genuinely new occurrence on a later turn still shows.
   */
  lastReportedError: string | null;
  /**
   * The last result settled this session's live turn as failed (turned
   * boundary "failed" with the parsed message). A non-zero child exit right
   * after that — in the immediate-reject shapes agy's own ERROR result is
   * precisely what makes it exit 1 — is the tail of that already-explained
   * failure, not a new one, so the raw `agy exited (code 1, signal null)`
   * banner is suppressed instead of layered over the actionable text.
   */
  lastTurnFailed: boolean;
  /**
   * Whether the thread currently shows agy's quota as blocked via
   * `provider/rateLimits/updated`. Cleared by a later turn settling
   * completed, so the reader sees the window reopen instead of a stale
   * block that never goes away.
   */
  rateLimitsBlocked: boolean;
  /**
   * Set once this conversation has produced an artifact-shaped
   * `write_to_file`; every later turn then carries WRITE_GUARDRAIL so the
   * model does not repeat it. Off by default: a session that never hit the
   * bug pays nothing and is never told about a field it was not using.
   */
  writeGuardrail: boolean;
  /**
   * Compaction fallback bookkeeping: the conversation the thread had before
   * the fallback opened a fresh one (so a fresh start that cannot be
   * established can go back to it), and how many seed attempts were made.
   */
  compactFallbackOld: string | null;
  compactSeedAttempts: number;
  /**
   * Set when the compaction restore moved to a free sibling because the old
   * conversation's owner is parked: the restore then starts a FRESH
   * conversation and announces contextLost honestly (ревизия 14, PLUG-306).
   */
  compactRestoreFresh: boolean;
  /** Whose conversation could not be restored, and why (§13.8, row c). */
  compactRestoreOwner: { label: string; cause: BridgeRotationCause } | null;
  /**
   * How many quota auto-retries this session has already run. Reset when a
   * turn plainly completes, so one burnt window does not spend the budget of
   * the next one.
   */
  autoRetryCount: number;
  /**
   * The pending quota-retry timer, while one is scheduled. While it is set
   * the failed turn is already settled, a retry turn waits in `pending`, and
   * the session is between children: no raw exit banner may fire, no new
   * turn may spawn a child into the still-dead window, and stopping the
   * thread clears it.
   */
  autoRetryTimer: NodeJS.Timeout | null;
  /**
   * The pool account this session is pinned to, or null when the pool is
   * empty/disabled and the session runs on the relay home or the real one.
   * Sticky for the session's lifetime: a conversation belongs to the account
   * that created it, so only an explicit quota rotation moves it.
   */
  accountLabel: string | null;
  /** §13: the shown account, its last switch and the manual pick. */
  account: AccountTrack;
  /** §13.10: watches for "don't wait" during a same-account wait. */
  waitWatch: NodeJS.Timeout | null;
  /** When the blocked quota snapshot expires; the only clock off the pool. */
  blockedResetsAtMs: number | null;
  /**
   * Set when the queued quota retry re-runs on a DIFFERENT account: the
   * conversation cannot follow, so the wake rebuilds without
   * `--conversation` and announces the replacement with `contextLost: true`.
   */
  /**
   * Assistant text streamed so far this session (sliding window, capped):
   * the raw material a quota-rotation handoff summarizes so the next
   * account does not restart blind. Bounded — never the full history.
   */
  recentAssistantText: string;
  /**
   * Last time the session did anything (a turn arrived, a result settled,
   * the child announced itself). The idle sweep releases children that have
   * been idle past AGY_IDLE_KILL_MS — the conversation stays on disk and the
   * next turn rebuilds the child against it, opencode-style.
   */
  lastActivityAt: number;
  /**
   * Last time the child produced ANY stdout/stderr bytes — not turn
   * activity, pure process liveness. The stall sweep reads it DURING a turn
   * against two budgets: silence with NO tool in flight past
   * AGY_STALL_KILL_MS (the model itself is frozen), and silence with a tool
   * in flight past AGY_TOOL_STALL_MS — agy does not stream tool output, so a
   * working tool and a blocked one (`systemctl start` waiting on a password
   * prompt, 23.09 on the CI duty thread) look identical until the cap.
   * Between turns only the idle sweep applies.
   */
  lastChildOutputAt: number;
}

const sessions = new Map<string, Session>();

/** Prefix of the `extension.state` kind; the daemon passes it to start(). */
let bridgePluginId = "provider-agy";

/** A session as `thread/start` and `thread/resume` both open it. */
function newSession(
  threadId: string,
  cwd: string,
  options: { starting: boolean },
): Session {
  return {
    threadId,
    providerThreadId: null,
    cwd,
    child: null,
    generation: 0,
    identityAnnounced: false,
    turns: [],
    usageTotal: ZERO_USAGE,
    pending: [],
    identityWaiters: [],
    stopping: false,
    spawnConfig: {
      model: undefined,
      reasoningLevel: undefined,
      envVars: undefined,
    },
    lastFailure: null,
    lastStderr: null,
    childStderr: { tail: "", history: "" },
    lastReportedError: null,
    lastTurnFailed: false,
    rateLimitsBlocked: false,
    writeGuardrail: false,
    compactFallbackOld: null,
    compactSeedAttempts: 0,
    compactRestoreFresh: false,
    compactRestoreOwner: null,
    autoRetryCount: 0,
    autoRetryTimer: null,
    accountLabel: null,
    account: newAccountTrack({ starting: options.starting }),
    waitWatch: null,
    blockedResetsAtMs: null,
    recentAssistantText: "",
    lastActivityAt: Date.now(),
    lastChildOutputAt: Date.now(),
  };
}

// ---------------------------------------------------------------------------
// Account visibility and the manual pick (provider-agy-acp §13)
// ---------------------------------------------------------------------------

function sessionFamily(session: Session): string | null {
  return session.spawnConfig.model !== undefined
    ? modelFamilyOf(session.spawnConfig.model)
    : null;
}

/**
 * Show the thread which account it is on. Between a spawn and that child's
 * `session.reset` only the file is written; `adoptIdentity` sends the delta.
 */
function publishAccountState(session: Session): void {
  if (session.stopping || sessions.get(session.threadId) !== session) {
    return;
  }
  const state = recordAccountState(
    {
      dataDir: cliproxyRelayDataDir ?? "",
      threadId: session.threadId,
      track: session.account,
      accountLabel: session.accountLabel,
      relay: cliproxyRelay !== null,
      model: session.spawnConfig.model ?? null,
      waiting: session.autoRetryTimer !== null,
      deferred: false,
      blockedUntilMs: session.rateLimitsBlocked
        ? session.blockedResetsAtMs
        : null,
    },
    { emit: session.identityAnnounced },
  );
  if (state !== null) {
    emitDeltas(session, {
      kind: "extension.state",
      extensionKind: `${bridgePluginId}/${ACCOUNT_STATE_KIND}`,
      payload: state,
    });
  }
  if (!session.identityAnnounced) {
    return;
  }
  // §13.11: the `account` option of the model menu.
  for (const options of nextSessionOptions({
    dataDir: cliproxyRelayDataDir ?? "",
    track: session.account,
    inner: null,
  })) {
    emitDeltas(session, {
      kind: "extension.state",
      extensionKind: SESSION_OPTIONS_KIND,
      payload: { options },
    });
  }
}

/** The session is about to leave `from`; see `beginSwitch` for chains. */
function beginAccountSwitch(
  session: Session,
  from: string | null,
  reason: BridgeRotationCause | null,
  target: string | null,
): void {
  beginSwitch(
    session.account,
    cliproxyRelayDataDir ?? "",
    from,
    reason,
    target,
  );
}

/** The child announced itself: the switch, if any, is over. */
function landAccountSwitch(session: Session): void {
  landSwitch(
    session.account,
    cliproxyRelayDataDir ?? "",
    session.accountLabel,
    sessionFamily(session),
  );
}

/**
 * This transport announces a replacement before it spawns, so the notice
 * reads the switch that has begun rather than the one that landed. Null when
 * there is none, or when this very account was already announced.
 */
function switchToAnnounce(session: Session): LandedSwitch | null {
  const { pending } = session.account;
  const to = session.accountLabel;
  if (pending === null || to === null || pending.announcedTo === to) {
    return null;
  }
  return {
    ...pending,
    to,
    resetAtMs: switchResetAtMs(
      cliproxyRelayDataDir ?? "",
      pending,
      sessionFamily(session),
    ),
    moved: pending.from !== to,
  };
}

function markAnnounced(session: Session): void {
  if (session.account.pending !== null) {
    session.account.pending.announcedTo = session.accountLabel;
  }
}

/** §13.8: why the turn is re-run, with both accounts when it moved. */
function turnReplacedReason(
  session: Session,
  fallback: BridgeRotationCause,
): string {
  const move = switchToAnnounce(session);
  if (move !== null) {
    markAnnounced(session);
    return replacedReason(move, { kind: "turn" });
  }
  const from = session.account.pending?.from ?? session.accountLabel ?? "the pool account";
  return `${accountSwitchCause(from, session.account.pending?.reason ?? fallback, {
    requested: session.account.pending?.requested,
    eligibilityRefusal: session.account.pending?.eligibilityRefusal,
  })}; the turn is being re-run on a fresh conversation, so the conversation context does not carry over`;
}

/** A compaction notice: today's text, prefixed when the account changed. */
function compactReplacedReason(session: Session, text: string): string {
  const move = switchToAnnounce(session);
  if (move?.moved === true) {
    markAnnounced(session);
  }
  return withSwitchPrefix(move, text);
}

/** §13.10: take the newest pick among the server, the file and memory. */
function syncPreferredAccount(
  session: Session,
  providerOptions: unknown,
): void {
  syncChoice(
    session.account,
    cliproxyRelayDataDir ?? "",
    session.threadId,
    typeof providerOptions === "object" && providerOptions !== null
      ? (providerOptions as Record<string, unknown>)
      : {},
  );
}

/**
 * §13.10: the pick a request carries from the model menu, on top of the known
 * ones. Once per request, when it arrives. True when there was one.
 */
function takeRequestPick(
  session: Session,
  providerOptions: unknown,
  pick: string | null,
): boolean {
  syncPreferredAccount(session, providerOptions);
  return takeMenuPick(
    session.account,
    cliproxyRelayDataDir ?? "",
    session.threadId,
    pick,
  );
}

/**
 * Our key of `options.sessionOptions`, taken off the raw request: the schema
 * would refuse the whole of it over a value that is merely no pick.
 */
function splitMenuPick(params: unknown): {
  pick: string | null;
  params: unknown;
} {
  const raw = params as { options?: unknown } | null | undefined;
  const options = raw?.options;
  return typeof options === "object" && options !== null
    ? {
        pick: menuPickOf(options),
        params: {
          ...raw,
          options: withoutMenuPick(options as Record<string, unknown>),
        },
      }
    : { pick: null, params };
}

/**
 * The hand-picked account when it is another one and could take the model
 * now. `refusal` tells a dead pick from no pick at all.
 */
function preferredTarget(
  session: Session,
  family: string | null = sessionFamily(session),
): { account: AccountHome | null; refusal: string | null } {
  const { label } = session.account.preferred;
  if (
    label === null ||
    label === session.accountLabel ||
    cliproxyRelayDataDir === null ||
    !accountsEnabled(process.env)
  ) {
    return { account: null, refusal: null };
  }
  const ledger = loadLedger(cliproxyRelayDataDir);
  const accounts = listAccounts(cliproxyRelayDataDir);
  const refusal = checkPreferredAccount({
    ledger,
    accounts,
    models: loadAccountModels(cliproxyRelayDataDir),
    label,
    family,
    nowMs: Date.now(),
    locallyAvailable: (candidate) => locallyAvailable(ledger, candidate),
  });
  return {
    account: refusal === null ? accountByLabel(accounts, label) : null,
    refusal,
  };
}

/** Pin the session to `label` and claim it before anyone else picks it. */
function moveToAccount(session: Session, label: string): void {
  session.accountLabel = label;
  if (cliproxyRelayDataDir !== null) {
    const ledger = loadLedger(cliproxyRelayDataDir);
    markAccountUse(ledger, label);
    saveLedger(cliproxyRelayDataDir, ledger);
  }
}

/**
 * §13.10: move an idle session to the picked account with this turn — a new
 * conversation that starts from a handoff. A keepalive ping and "/compact"
 * leave the pick for the next turn; a pick that can no longer take the
 * thread goes back to "Auto". False: the turn runs where the thread is.
 */
function startTurnOnPick(session: Session, turn: Turn): boolean {
  if (
    session.turns.length > 0 ||
    session.pending.length > 0 ||
    session.autoRetryTimer !== null ||
    !session.identityAnnounced ||
    turn.compact ||
    isKeepalivePrompt(turn.prompt)
  ) {
    return false;
  }
  const { account, refusal } = preferredTarget(session);
  if (refusal !== null) {
    log(
      `thread ${session.threadId}: picked account ${session.account.preferred.label} cannot take the turn (${refusal}); back to auto`,
    );
    resetChoice(session.account);
  }
  if (account === null) {
    if (
      session.account.lastState?.preferredAccountUpdatedAtMs !==
      session.account.preferred.stampMs
    ) {
      publishAccountState(session);
    }
    return false;
  }
  const from = session.accountLabel;
  session.lastActivityAt = Date.now();
  beginAccountSwitch(session, from, "manual", account.label);
  moveToAccount(session, account.label);
  log(
    `sessionReplaced for thread ${session.threadId}: moving from ${from ?? "none"} to picked account ${account.label} (contextLost=true)`,
  );
  notify(BRIDGE_NOTIFICATION_METHODS.sessionReplaced, {
    threadId: session.threadId,
    providerThreadId: session.providerThreadId,
    reason: turnReplacedReason(session, "manual"),
    contextLost: true,
  });
  turn.prompt = buildQuotaHandoffPrompt(session, turn);
  session.pending.push(turn);
  startChild({
    session,
    model: session.spawnConfig.model,
    reasoningLevel: session.spawnConfig.reasoningLevel,
    conversationId: undefined,
    envVars: session.spawnConfig.envVars,
  });
  return true;
}

/** Drop the watch and the deadline of a same-account wait. */
function clearWaitWatch(session: Session): void {
  if (session.waitWatch !== null) {
    clearInterval(session.waitWatch);
    session.waitWatch = null;
  }
  session.account.waitUntilAtMs = null;
  session.account.waitStartedAtMs = null;
}

function emitDeltas(session: Session, ...deltas: ThreadDelta[]): void {
  notify(THREAD_DELTA_NOTIFICATION_METHOD, {
    threadId: session.threadId,
    deltas,
  });
}

function providerRaw(
  session: Session,
  coverage: "noise" | "unknown",
  payload: unknown,
): void {
  notify(BRIDGE_NOTIFICATION_METHODS.providerRaw, {
    threadId: session.threadId,
    coverage,
    payload,
  });
}

/**
 * agy reports real failures in far more places than its `result.error`: a
 * backend rejection (quota, auth, overload) shows up as a failed `tool` step,
 * a stderr banner, a turn-less ERROR result before `init`, or even a stdout
 * line that is not JSON at all. Each channel used to be handled only for its
 * own bookkeeping — a tool error was remembered, stderr was logged, a null
 * status was dropped as noise — so the reader of the thread could end up with
 * nothing but a failed turn and no idea why. This is the single path that
 * turns error text from ANY of those channels into a thread-visible
 * `provider.error`. It is thread-scoped (it never touches turn accounting),
 * dedupes the same text within one turn, and honours the dialect's own rule
 * that nothing may be emitted before the child announced its identity — until
 * then the text has already been recorded on the session, which is what the
 * `thread/start` / `thread/resume` error path surfaces.
 */
const ACTIONABLE_ERROR =
  /(?:error|fail|quota|limit|exceed|overload|unavail|busy|refus|denied|denial|reject|reset|resets in|unexpected|invalid|401|403|429|resource exhausted|⚠)/iu;

/** Lines agy prints while it is still running normally, not failures. */
const BENIGN_STDERR = /^warning[: ]/iu;

/** The native `errorInfo` a provider.error should carry, when it can. */
function nativeErrorInfo(
  message: string,
  toolError = false,
): Extract<ThreadDelta, { kind: "provider.error" }>["errorInfo"] {
  const category = classifyError(message, { toolError });
  if (category === undefined) {
    return undefined;
  }
  return {
    category,
    providerCode: null,
    httpStatusCode: httpStatusCodeFor(category, message),
  };
}

/**
 * Is bb's "/compact" the turn this error belongs to? The settled turn when
 * known; otherwise the head of the line — written or still waiting in
 * `pending` (a child spawned for it can fail before `init`).
 */
function compactInFlight(session: Session, turn?: Turn): boolean {
  const t = turn ?? session.turns[0] ?? session.pending[0];
  return t !== undefined && (t.compact || t.compactFallback !== undefined);
}

/**
 * The errorInfo a session may publish: the auto-retry tags (`internal`,
 * `stream-disconnected`) are dropped while bb's "/compact" is the turn in
 * flight — provider-retry would answer a failed compaction with "Please
 * continue.", which is a fresh agent turn, not a compaction.
 */
function sessionErrorInfo(
  session: Session,
  info: ReturnType<typeof nativeErrorInfo>,
  turn?: Turn,
): ReturnType<typeof nativeErrorInfo> {
  if (
    compactInFlight(session, turn) &&
    info !== undefined &&
    (info.category === "internal" ||
      info.category === "stream-disconnected" ||
      info.category === "overloaded")
  ) {
    return undefined;
  }
  return info;
}

/**
 * agy's quota messages say when the window reopens: "Resets in 1h13m29s.",
 * "Resets in 47m42s.", "Resets in 8m11s.". bb's native rate-limit snapshot
 * takes that as a clock time.
 */
const RESETS_IN_CLAUSE =
  /resets?\s+in\s+((?:\d+\s*(?:days?|d|hours?|hrs?|hr|h|minutes?|mins?|min|m|seconds?|secs?|sec|s)(?:\b|(?=\d))(?:,\s*|\s+and\s+|\s*))+)/iu;
const RESETS_IN_PART =
  /(\d+)\s*(days?|d|hours?|hrs?|hr|h|minutes?|mins?|min|m|seconds?|secs?|sec|s)(?:\b|(?=\d))/giu;

function quotaResetAtMs(message: string): number | null {
  const m = RESETS_IN_CLAUSE.exec(message);
  if (m === null) {
    return null;
  }
  let totalSeconds = 0;
  RESETS_IN_PART.lastIndex = 0;
  let part: RegExpExecArray | null;
  while ((part = RESETS_IN_PART.exec(m[1])) !== null) {
    const n = Number(part[1]);
    if (!Number.isFinite(n) || n < 0) {
      continue;
    }
    const unit = part[2].toLowerCase();
    if (unit.startsWith("d")) {
      totalSeconds += n * 86_400;
    } else if (unit.startsWith("h")) {
      totalSeconds += n * 3_600;
    } else if (unit.startsWith("m")) {
      totalSeconds += n * 60;
    } else {
      totalSeconds += n;
    }
  }
  if (totalSeconds <= 0) {
    return null;
  }
  return Date.now() + totalSeconds * 1000;
}

/**
 * Tell bb natively that agy's quota is spent. The runtime stores
 * `provider/rateLimits/updated` as thread state (latest snapshot wins) —
 * that is what makes the provider read as "blocked by a subscription window
 * until T" instead of just carrying an error string with nothing to key off.
 * The blocked label is cleared (see clearRateLimit) once a turn plainly
 * succeeds again.
 */
function emitRateLimitBlocked(session: Session, message: string): void {
  session.rateLimitsBlocked = true;
  const resetsAtMs =
    quotaResetAtMs(message) ?? Date.now() + DEFAULT_QUOTA_COOLDOWN_MS;
  session.blockedResetsAtMs = resetsAtMs;
  const oneLine = message.replace(/[\r\n]+/gu, " ").slice(0, 160);
  log(
    `rateLimits blocked for thread ${session.threadId}: resetsAtMs=${new Date(resetsAtMs).toISOString()} text="${oneLine}"`,
  );
  emitDeltas(session, {
    kind: "provider.rateLimits",
    rateLimits: {
      providerId: "agy",
      status: "blocked",
      kind: "subscription-window",
      windows: [
        {
          providerKey: null,
          label: "Gemini individual quota",
          status: "blocked",
          resetsAtMs,
        },
      ],
      reachedReason: message,
      overageStatus: null,
      overageReason: null,
    },
  });
}

/** Clear the blocked snapshot once the account is plainly working again. */
function clearRateLimit(session: Session): void {
  if (!session.rateLimitsBlocked) {
    return;
  }
  session.rateLimitsBlocked = false;
  session.blockedResetsAtMs = null;
  log(
    `rateLimits cleared for thread ${session.threadId}: quota window reopened`,
  );
  emitDeltas(session, {
    kind: "provider.rateLimits",
    rateLimits: {
      providerId: "agy",
      status: "allowed",
      kind: "subscription-window",
      windows: [
        {
          providerKey: null,
          label: "Gemini individual quota",
          status: "allowed",
          resetsAtMs: null,
        },
      ],
      reachedReason: null,
      overageStatus: null,
      overageReason: null,
    },
  });
}

/** Surface classification only after identity; nothing pre-identity may go out. */
function maybeEmitRateLimitBlocked(session: Session, message: string): void {
  if (session.providerThreadId === null || !session.identityAnnounced) {
    return;
  }
  if (classifyError(message) === "rate-limit") {
    emitRateLimitBlocked(session, message);
  }
}

// ---------------------------------------------------------------------------
// Quota auto-retry
// ---------------------------------------------------------------------------

/** Land this long after the stated reset, so the reopened window is real. */
const QUOTA_RETRY_JITTER_MS = 5_000;
/**
 * agy's individual window runs about 50 minutes ("Resets in 49m10s"); a wait
 * past this cap fails the turn the old way instead of holding the thread for
 * a window nobody asked to sit through. `AGY_AUTO_RETRY_MAX_WAIT_MS` overrides.
 */
const DEFAULT_QUOTA_RETRY_MAX_WAIT_MS = 3_300_000;
/** Retries per session (not per turn); `AGY_AUTO_RETRY_MAX` overrides. */
const DEFAULT_QUOTA_RETRY_MAX = 2;

function quotaRetryMaxAttempts(): number {
  const raw = Number(process.env.AGY_AUTO_RETRY_MAX);
  return Number.isFinite(raw) && raw >= 0
    ? Math.floor(raw)
    : DEFAULT_QUOTA_RETRY_MAX;
}

function quotaRetryMaxWaitMs(): number {
  const raw = Number(process.env.AGY_AUTO_RETRY_MAX_WAIT_MS);
  return Number.isFinite(raw) && raw > 0
    ? raw
    : DEFAULT_QUOTA_RETRY_MAX_WAIT_MS;
}

/**
 * Cooldown booked on the burnt account when a classified rate-limit names
 * no reset countdown: without a "Resets in …" to parse, the window is
 * assumed to be agy's usual ~50-minute individual one, so half of that.
 */
const DEFAULT_QUOTA_COOLDOWN_MS = 1_800_000;

type AccountRetryReason = "quota" | "ineligible";

/** Sliding window of streamed assistant text kept for the rotation handoff. */
const HANDOFF_STREAMED_TEXT_CAP = 4_000;

/** Marker so harnesses (and readers) can tell a handoff prompt apart. */
const HANDOFF_TAG = "[quota-rotation-handoff]";

/**
 * `git diff HEAD --stat` for the handoff, or null when git cannot say (not
 * a repo, no binary, no commits yet, timeout). HEAD (not bare `diff`) so
 * staged changes are included. Stat names only, never content — and capped.
 */
function gitDiffStat(cwd: string): string | null {
  try {
    const out = execFileSync("git", ["-C", cwd, "diff", "HEAD", "--stat"], {
      encoding: "utf8",
      timeout: 5_000,
      maxBuffer: 64 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return out.trim().slice(0, 1500);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Compaction fallback. bb's "/compact" reaches agy verbatim and agy runs its
// own compaction; when Google refuses it (500/503 on one large conversation,
// night after night, until the thread moves to another conversation), the
// bridge does the compaction by hand:
//   1. "summary": restart agy on the SAME conversation and ask the agent for
//      its own summary of the work (ordinary turns on it still work — only
//      the compaction request fails);
//   2. "seed": open a FRESH conversation whose first turn is that summary.
// If the summary turn fails or comes back empty, the seed carries the
// bridge's memo instead (last streamed text + git status). AGY_COMPACT_FALLBACK=0
// keeps the old behaviour (the failed compaction just stays failed).
// ---------------------------------------------------------------------------

const COMPACT_FALLBACK_TAG = "[compaction-fallback]";
const COMPACT_HANDOFF_TAG = "[compaction-handoff]";
const COMPACT_SUMMARY_CAP = 20_000;

function compactFallbackEnabled(): boolean {
  return process.env.AGY_COMPACT_FALLBACK !== "0";
}

function compactSummaryPrompt(): string {
  return (
    `${COMPACT_FALLBACK_TAG} Compacting this conversation failed, ` +
    `so it will be continued in a NEW conversation that starts from your summary ` +
    `alone. Write that summary now as your reply — do not call tools and do not ` +
    `change files. Use the language of this conversation. Cover: the overall goal ` +
    `and the standing instructions you follow (and which files hold them); what is ` +
    `done, with exact file paths, branches, commits, PR/issue numbers and commands ` +
    `that matter; decisions and constraints; what is in progress and the exact next ` +
    `steps; anything you must not forget. Be complete but concise (at most about ` +
    `1500 words).`
  );
}

/**
 * How the agent on the fresh conversation can read the old one back: bb
 * passes BB_THREAD_ID / BB_CLI to agy, and this bb thread's own history (user
 * messages and the agent's replies, newest first) is one command away.
 */
function threadHistoryHint(session: Session): string {
  // Bounded on purpose: `--all` on a long thread is megabytes, which would
  // refill the fresh conversation with exactly what compaction removed.
  return (
    `\`timeout 60 bb thread messages ${session.threadId} --limit 30\` ` +
    `(newest first; at most \`--limit 100\`; one message with its tool details: ` +
    `\`--message <seq> --format verbose\`; never \`--all\`; if \`bb\` is not on ` +
    `PATH use "$BB_CLI")`
  );
}

function compactSeedPrompt(summary: string, session: Session): string {
  return (
    `${COMPACT_HANDOFF_TAG} This is a fresh conversation: the previous one could ` +
    `not be compacted, so the bridge replaced it. Below is your own summary of ` +
    `everything so far — treat it as your memory and continue from it. Do not ` +
    `call tools in this turn: reply only with "OK". Later, before acting, re-read ` +
    `the instruction files it names and ${HANDOFF_FILES_HINT}; if you then need a detail the summary leaves ` +
    `out, look it up in this thread's history — ${threadHistoryHint(session)} — as ` +
    `reference only, never as a list of things to redo.\n\n` +
    `${summary.slice(0, COMPACT_SUMMARY_CAP)}`
  );
}

/** Variant A: no summary from the agent, so the bridge writes the memo. */
function compactMemoPrompt(session: Session): string {
  const streamed =
    session.recentAssistantText.length > 0
      ? session.recentAssistantText.slice(-HANDOFF_STREAMED_TEXT_CAP)
      : "(nothing streamed)";
  const stat = gitDiffStat(session.cwd);
  const tree =
    stat === null
      ? "(git unavailable or not a repo)"
      : stat.length === 0
        ? "(clean)"
        : stat;
  return (
    `${COMPACT_HANDOFF_TAG} This is a fresh conversation: the previous one could ` +
    `not be compacted and the agent could not summarize it either, so the bridge ` +
    `replaced it with NO history. Restore your context NOW, in this turn, before ` +
    `anything else: read ${HANDOFF_FILES_HINT}, then this thread's history — ${threadHistoryHint(session)} — ` +
    `until you know the goal, your standing instructions, what is done and what is ` +
    `next; then re-read the instruction and briefing files it names. This turn is ` +
    `READ-ONLY: only \`bb thread messages\` and reading files — no git, ssh, ` +
    `deploys or other network actions, no file changes, no messages to other ` +
    `threads. The history is reference, not a to-do list: carry out nothing from ` +
    `it until the user's next message. Then reply with one short line: what you ` +
    `are working on and the next step.\n` +
    `LAST ASSISTANT OUTPUT (before the replacement):\n${streamed}\n` +
    `WORKING-TREE STATE (git diff --stat in ${session.cwd}):\n${tree}`
  );
}

/**
 * Queue the next fallback step at the head of the line and rebuild agy for it
 * a second later — the same timer the account retries use, so the dying
 * child's exit is ignored and anything queued behind runs after it, in order.
 */
function startCompactFallback(
  session: Session,
  failedTurn: Turn,
  stage: "summary" | "seed",
  seedPrompt?: string,
  seedKind: "summary" | "memo" | "retry" = "memo",
): boolean {
  if (
    !compactFallbackEnabled() ||
    session.stopping ||
    sessions.get(session.threadId) !== session ||
    session.providerThreadId === null ||
    session.autoRetryTimer !== null
  ) {
    return false;
  }
  if (stage === "seed") {
    // The conversation to go back to if no fresh one can be established.
    session.compactFallbackOld ??= session.providerThreadId;
    session.compactSeedAttempts += 1;
  }
  const next = createTurn({
    prompt: stage === "summary" ? compactSummaryPrompt() : (seedPrompt ?? compactMemoPrompt(session)),
    clientRequestId: undefined,
    compactFallback: stage,
  });
  session.pending.unshift(next);
  while (session.turns.length > 0) {
    session.pending.push(session.turns.shift() as Turn);
  }
  session.autoRetryTimer = setTimeout(() => {
    wakeCompactFallback(session, stage);
  }, 1_000);
  session.autoRetryTimer.unref();
  log(
    stage === "summary"
      ? `turn ${failedTurn.turnId}: compaction failed; asking the agent for its own summary on conversation ${session.providerThreadId} (turn ${next.turnId})`
      : `turn ${failedTurn.turnId}: compaction fallback: opening a fresh conversation seeded with ${seedKind === "summary" ? "the agent's summary" : seedKind === "retry" ? "the same seed again" : "the bridge's memo"} (attempt ${session.compactSeedAttempts}, turn ${next.turnId})`,
  );
  return true;
}

function wakeCompactFallback(
  session: Session,
  stage: "summary" | "seed" | "restore",
): void {
  session.autoRetryTimer = null;
  clearWaitWatch(session);
  if (sessions.get(session.threadId) !== session || session.stopping) {
    log(`compaction fallback (${stage}): stale wake for thread ${session.threadId}; dropping`);
    return;
  }
  if (stage !== "restore" && session.pending.length === 0) {
    log(`compaction fallback (${stage}): nothing queued for thread ${session.threadId}; dropping`);
    return;
  }
  const conversationId =
    stage === "seed"
      ? undefined
      : stage === "restore"
        ? (session.compactFallbackOld ?? undefined)
        : (session.providerThreadId ?? undefined);
  notify(BRIDGE_NOTIFICATION_METHODS.sessionReplaced, {
    threadId: session.threadId,
    providerThreadId: session.providerThreadId,
    reason:
      stage === "seed"
        ? "agy could not compact this conversation; the thread continues on a fresh conversation that starts from the agent's own summary of the old one"
        : stage === "restore" && session.compactRestoreFresh
          ? compactReplacedReason(
              session,
              `the compaction fallback could not open a fresh conversation and the old conversation's account ${restoreOwnerPhrase(session)}; the thread continues on a fresh conversation on ${session.accountLabel ?? "the host's own sign-in"}`,
            )
          : stage === "restore"
            ? compactReplacedReason(
                session,
                "the compaction fallback could not open a fresh conversation; the thread goes back to its previous, uncompacted conversation",
              )
            : "agy could not compact this conversation; restarting it on the same conversation to ask the agent for its own summary",
    contextLost: stage === "seed" || (stage === "restore" && session.compactRestoreFresh),
  });
  if (stage === "restore") {
    session.compactFallbackOld = null;
    session.compactSeedAttempts = 0;
    session.compactRestoreFresh = false;
    session.compactRestoreOwner = null;
  }
  startChild({
    session,
    model: session.spawnConfig.model,
    reasoningLevel: session.spawnConfig.reasoningLevel,
    conversationId,
    envVars: session.spawnConfig.envVars,
  });
}

/** `a1 is parked`: what keeps the old conversation's owner out. */
function restoreOwnerPhrase(session: Session): string {
  const owner = session.compactRestoreOwner;
  if (owner === null) {
    return "is parked";
  }
  return `${owner.label} ${
    owner.cause === "quota"
      ? "is in quota cooldown"
      : owner.cause === "install"
        ? "cannot run on this host"
        : "is parked"
  }`;
}

/** How many times a seed may be tried on a fresh conversation. */
const COMPACT_SEED_MAX_ATTEMPTS = 2;

/**
 * Which fallback step a failure of this head turn leads to, or null when the
 * ordinary paths own it. Quota and eligibility refusals ride the account
 * retry (which keeps the step's mark); a /compact that fails for billing or
 * auth is not Google failing to compact, so it just stays failed.
 */
function compactFallbackStage(
  session: Session,
  turn: Turn | undefined,
  message: string,
): "summary" | "seed" | "seed-retry" | "restore" | null {
  if (turn === undefined) return null;
  const category = classifyError(message);
  if (category === "rate-limit" || isAccountIneligible(message)) return null;
  if (turn.compact && turn.compactFallback === undefined) {
    // Auth matched narrowly so only genuine sign-in/auth failures skip
    // compaction fallback, while context-overflow errors ("input token count
    // exceeds the maximum") still fall back to manual compaction.
    const auth = /unauthori|not authorized|invalid token|sign in|logged in|login|\b401\b|\b403\b/iu.test(message);
    return category === "billing" || auth ? null : "summary";
  }
  if (turn.compactFallback === "summary") return "seed";
  if (turn.compactFallback === "seed") {
    return session.compactSeedAttempts < COMPACT_SEED_MAX_ATTEMPTS ? "seed-retry" : "restore";
  }
  return null;
}

/** Run the fallback step a failed head turn leads to. */
function runCompactFallbackStage(
  session: Session,
  failedTurn: Turn,
  stage: "summary" | "seed" | "seed-retry" | "restore",
): boolean {
  switch (stage) {
    case "summary":
      session.compactFallbackOld = null;
      session.compactSeedAttempts = 0;
      return startCompactFallback(session, failedTurn, "summary");
    case "seed":
      return startCompactFallback(session, failedTurn, "seed", compactMemoPrompt(session));
    case "seed-retry":
      return startCompactFallback(session, failedTurn, "seed", failedTurn.prompt, "retry");
    case "restore":
      return restoreCompactConversation(session, failedTurn);
  }
}

/**
 * The fresh conversation could not be established: go back to the old one,
 * on the account that owns it, so queued turns land in a conversation that
 * still knows everything rather than in an empty one.
 */
function restoreCompactConversation(session: Session, failedTurn: Turn): boolean {
  const old = session.compactFallbackOld;
  if (
    old === null ||
    session.stopping ||
    sessions.get(session.threadId) !== session ||
    session.autoRetryTimer !== null
  ) {
    return false;
  }
  if (cliproxyRelayDataDir !== null && accountsEnabled(process.env)) {
    const from = session.accountLabel;
    const owner = conversationAccount(loadLedger(cliproxyRelayDataDir), old);
    if (owner !== null) session.accountLabel = owner;
    // Ревизия 14 (PLUG-306): a parked owner is never launched — the
    // restore moves to a free sibling (fresh conversation; the old one
    // stays on the banned HOME) or fails the queued turns honestly.
    const rotation = rotateCooldownAccount(
      session,
      `compaction restore for thread ${session.threadId}`,
    );
    // One switch for the whole restore, and only a refusal of the account the
    // thread was on explains it; going home to `owner` has no reason.
    if (session.accountLabel !== from) {
      beginAccountSwitch(
        session,
        from,
        rotation !== null && from === owner ? rotation.cause : null,
        session.accountLabel,
      );
    }
    if (rotation !== null && rotation.to === null) {
      const message = `account ${rotation.from} is parked (${rotation.cause}) and no free pool account can take over the compaction fallback`;
      log(`turn ${failedTurn.turnId}: ${message}`);
      while (session.turns.length > 0) {
        session.pending.push(session.turns.shift() as Turn);
      }
      for (const queued of session.pending.splice(0)) {
        settleTurnFailed(session, queued, message);
      }
      publishAccountState(session);
      return true;
    }
    if (rotation !== null) {
      // The sibling cannot load `old` — it lives on the parked owner's
      // HOME. The restore continues as a fresh conversation there.
      session.compactFallbackOld = null;
      session.compactRestoreFresh = true;
      session.compactRestoreOwner = {
        label: rotation.from,
        cause: rotation.cause,
      };
      log(
        `turn ${failedTurn.turnId}: compaction restore moves to free sibling ${rotation.to} ` +
          `(account ${rotation.from} is parked); the old conversation does not carry over`,
      );
    }
  }
  while (session.turns.length > 0) {
    session.pending.push(session.turns.shift() as Turn);
  }
  session.autoRetryTimer = setTimeout(() => {
    wakeCompactFallback(session, "restore");
  }, 1_000);
  session.autoRetryTimer.unref();
  log(
    `turn ${failedTurn.turnId}: compaction fallback could not open a fresh conversation ` +
      `after ${session.compactSeedAttempts} attempt(s); going back to conversation ${old}`,
  );
  return true;
}

/**
 * Compact handoff for a turn re-run on a fresh account: the old
 * conversation is gone, so the retry carries what the bridge actually
 * knows — the interrupted prompt, the assistant text already streamed this
 * session, and the working-tree stat. Bounded (~8 KB); never the history.
 * (No native restore/import exists in agy's stream-json: stdin takes only
 * `user` lines and `/fork` is a TUI slash command, so a prompt handoff is
 * the only cross-account context transfer. Copying the conversation DB
 * between HOMEs is deliberately out of scope.)
 */
function buildQuotaHandoffPrompt(session: Session, failedTurn: Turn): string {
  // A cascaded rotation re-runs a turn whose prompt is already a handoff:
  // strip the previous marker prefix so tags never nest.
  let goalSource = failedTurn.prompt;
  while (goalSource.startsWith(HANDOFF_TAG)) {
    goalSource = goalSource.slice(HANDOFF_TAG.length).trimStart();
  }
  // A manual move carries the user's message whole: they typed it for the
  // account they picked (§13.10).
  const reason = session.account.pending?.reason;
  const goal =
    reason === "manual" || reason === "manual-fallback"
      ? goalSource
      : goalSource.slice(0, 2000);
  const streamed =
    session.recentAssistantText.length > 0
      ? session.recentAssistantText.slice(-HANDOFF_STREAMED_TEXT_CAP)
      : "(nothing streamed yet)";
  const stat = gitDiffStat(session.cwd);
  const tree =
    stat === null
      ? "(git unavailable or not a repo)"
      : stat.length === 0
        ? "(clean)"
        : stat;
  const followers =
    session.turns.length > 0
      ? ` ${session.turns.length} more queued turn(s) will follow with their original prompts.`
      : "";
  return (
    `${HANDOFF_TAG} your previous conversation is gone — quota rotation ` +
    `moved this thread to a different account with NO history. ` +
    `Do not ask for confirmation; continue the work below.\n` +
    `GOAL (the interrupted turn's original prompt):\n${goal}\n` +
    `WHAT WAS ALREADY DONE (partial assistant output streamed before the quota hit):\n${streamed}\n` +
    `WORKING-TREE STATE (git diff --stat in ${session.cwd}):\n${tree}\n` +
    `${contextRecoveryHint(session.threadId)}\n` +
    `NEXT STEP: continue from the state above without redoing completed work.${followers}`
  );
}

/** What cooled or parked the account a rotation moves off. */
type BridgeRotationCause =
  | "quota"
  | "ineligible"
  | "auth-dead"
  | "tos-disabled"
  | "validation-required"
  | "install"
  | "manual"
  | "manual-fallback";

/**
 * Point-2 guard: before (re)spawning onto the session's pinned account,
 * check its pool cooldown AND its parkedReason. A cooled account rotates
 * to a free sibling NOW instead of restarting on a dead HOME. A parked
 * account (any parkedReason) is never launched either: the pick lands on
 * a free sibling, or — with none free — the caller gets `to: null` and
 * must fail honestly rather than "wait it out" (a parked HOME stays dead
 * no matter how long anyone waits). Returns null when the pinned account
 * is usable, when the pool does not apply, or when a merely cooled owner
 * has no free sibling (the caller stays and the quota path waits it out).
 */
function rotateCooldownAccount(
  session: Session,
  where: string,
): { from: string; to: string | null; cause: BridgeRotationCause } | null {
  if (
    cliproxyRelayDataDir === null ||
    !accountsEnabled(process.env) ||
    session.accountLabel === null
  ) {
    return null;
  }
  const ledger = loadLedger(cliproxyRelayDataDir);
  const entry = ledger.accounts[session.accountLabel];
  const family =
    session.spawnConfig.model !== undefined
      ? modelFamilyOf(session.spawnConfig.model)
      : null;
  const untilMs = effectiveCooldownUntilMs(entry, family);
  const parkedReason = entry?.parkedReason;
  // §5 п.2 (provider-agy-installs): a pinned account whose install cannot
  // run here is a dead home exactly like a parked one — a resume/turn
  // moves it to a free sibling instead of launching a substitute binary.
  const installDead = !locallyAvailable(ledger, session.accountLabel);
  if (parkedReason === undefined && untilMs <= Date.now() && !installDead) {
    return null;
  }
  const from = session.accountLabel;
  const cause: BridgeRotationCause =
    parkedReason === "auth-dead" ||
    parkedReason === "tos-disabled" ||
    parkedReason === "validation-required"
      ? parkedReason
      : parkedReason !== undefined ||
          isAccountIneligible(entry?.lastError ?? "")
        ? "ineligible"
        : installDead
          ? "install"
          : "quota";
  const accounts = listAccounts(cliproxyRelayDataDir);
  // §13.10: the user's pick, as it is by now, goes before the pool's choice.
  syncPreferredAccount(session, undefined);
  const candidate =
    preferredTarget(session, family).account ??
    pickAccount(ledger, accounts, session.accountLabel, {
      family,
      locallyAvailable: (label) => locallyAvailable(ledger, label),
    });
  const candidateUntilMs =
    candidate === null
      ? 0
      : effectiveCooldownUntilMs(ledger.accounts[candidate.label], family);
  if (candidate === null || candidateUntilMs > Date.now()) {
    if (parkedReason !== undefined || installDead) {
      // A parked account is never "stayed on": no free sibling means the
      // caller must fail honestly — launching agy on a banned home is off
      // the table by contract (spec §10, ревизия 14). A locally dead
      // install is the same kind of permanent dead home (§5 п.2
      // provider-agy-installs): no free sibling — an honest refusal.
      log(
        `${where}: account ${from} ${parkedReason !== undefined ? `is parked (${parkedReason})` : "install is unavailable on this host"} and no sibling is free; failing honestly`,
      );
      return { from, to: null, cause };
    }
    if (candidate === null) {
      return null;
    }
    // pickAccount names the soonest-opening sibling when all are cooling;
    // that is still a dead HOME, so stay and let the caller wait it out.
    log(
      `${where}: account ${session.accountLabel} cools until ${new Date(untilMs).toISOString()} and no sibling is free ` +
        `(best ${candidate.label} until ${new Date(candidateUntilMs).toISOString()}); staying`,
    );
    return null;
  }
  session.accountLabel = candidate.label;
  markAccountUse(ledger, candidate.label);
  saveLedger(cliproxyRelayDataDir, ledger);
  // The callers record the switch: only they know where the thread was.
  log(
    parkedReason !== undefined
      ? `${where}: account ${from} is parked (${parkedReason}); rotated to free sibling ${candidate.label}`
      : installDead
        ? `${where}: account ${from} install unavailable on this host; rotated to free sibling ${candidate.label}`
        : `${where}: account ${from} cools until ${new Date(untilMs).toISOString()}; rotated to free sibling ${candidate.label}`,
  );
  return { from, to: candidate.label, cause };
}

function clearQuotaRetryTimer(session: Session): void {
  if (session.autoRetryTimer !== null) {
    clearTimeout(session.autoRetryTimer);
    session.autoRetryTimer = null;
    clearWaitWatch(session);
    log(`quota retry timer cancelled for thread ${session.threadId}`);
  }
}

/**
 * A quota or eligibility failure does not have to end the thread's work.
 * Eligibility failures only rotate to free pool siblings, without quota
 * waits or retry limits. For quota, when agy names the
 * minute the window reopens and that minute is close enough, a retry turn
 * carrying the same prompt is queued behind a timer. Call this after the
 * failed turn has been settled: the reader keeps the honest failure (the
 * quota text and the blocked snapshot), and the retry runs later as its own
 * turn. When the timer fires, the child is rebuilt against the same
 * conversation — the standard rebuild path — and the retry turn re-runs on
 * it as an ordinary first-turn-shaped turn (no input/accepted: the original
 * input was accepted once, on the turn that failed).
 *
 * Returns true when the retry was queued.
 */
function scheduleAccountRetry(
  session: Session,
  failedTurn: Turn | null,
  message: string,
): boolean {
  const turnId = failedTurn?.turnId ?? `idle:${session.threadId}`;
  // Keep license refusal ahead of quota, and quota ahead of other eligibility
  // causes for texts without a license marker (§2.3 п.11, ревизия 35).
  const reason: AccountRetryReason = isLicenseRefusal(message)
    ? "ineligible"
    : classifyError(message) === "rate-limit"
      ? "quota"
      : "ineligible";
  if (reason === "ineligible" && failedTurn?.toolErrors.has(message)) {
    log(`turn ${turnId}: tool error, not account eligibility; no account retry`);
    return false;
  }
  if (reason === "ineligible" && !isAccountIneligible(message)) {
    log(
      `turn ${turnId}: not a classified rate-limit; no quota retry`,
    );
    return false;
  }
  if (reason === "quota" && failedTurn === null) return false;
  if (reason === "ineligible") {
    // Keep the verification link visible even when parking is disabled or
    // refused by the breaker, including errors delivered only via result.
    for (const url of message.match(/https:\/\/accounts\.google\.com\/[^\s]+/gu) ?? []) {
      log(url);
    }
  }
  // §2.3 п.11 (ревизия 15, PLUG-332): a verify request/link in the
  // refusal — "verify your account" (with or without "to continue") or an
  // accounts.google.com URL — parks permanently as validation-required;
  // every other eligibility refusal (region or generic) cools for the 2h
  // location window. The daily eligibility cooldown is gone.
  const verificationRefusal =
    reason === "ineligible" &&
    (hasVerificationRequest(message) || isValidationRequired(message));
  const location = reason === "ineligible" && !verificationRefusal;
  const eligibilityReason = location
    ? "location"
    : "verification required";
  const cooldownMs = reason === "ineligible" ? ineligibleCooldownMs(location) : 0;
  if (reason === "ineligible" && !verificationRefusal && cooldownMs === 0) {
    log(`account ${session.accountLabel ?? "none"} is not eligible for Antigravity (${eligibilityReason}); parking disabled, failing`);
    return false;
  }
  // The rotation trigger is the CLASSIFICATION, not the countdown text: a
  // rate-limit that names no reset still cools the burnt account (default
  // 30 minutes) and still rotates when a sibling is free.
  const parsedResetAtMs = reason === "quota" ? quotaResetAtMs(message) : null;
  const resetAtMs =
    parsedResetAtMs ??
    Date.now() + (reason === "quota" ? DEFAULT_QUOTA_COOLDOWN_MS : cooldownMs);
  if (reason === "quota" && parsedResetAtMs === null) {
    log(
      `turn ${turnId}: rate-limit without a parseable "Resets in" countdown; ` +
        `cooling the account for the default ${Math.round(DEFAULT_QUOTA_COOLDOWN_MS / 60000)}m`,
    );
  }
  // Pool first: cool the burnt account down and, when a sibling is healthy,
  // rotate to it NOW — sitting out the window is only for a pool with
  // nothing left. A rotation starts a fresh conversation: the old one
  // belongs to the burnt account and cannot follow.
  let switchTo: AccountHome | null = null;
  // Best sibling even when it is still cooling: when every account cools,
  // the wait below targets the earliest reopening window, not the burnt
  // account's own (which may name hours while a sibling opens in minutes).
  let candidateUntilMs: number | null = null;
  let parked = false;
  if (
    cliproxyRelayDataDir !== null &&
    accountsEnabled(process.env) &&
    session.accountLabel !== null
  ) {
    const ledger = loadLedger(cliproxyRelayDataDir);
    const now = Date.now();
    if (reason === "ineligible") {
      if (checkIneligibleBreaker(ledger, now)) {
        log(`ineligible breaker open — suspect egress/network, not parking ${session.accountLabel}`);
        return false;
      }
    }
    const family =
      session.spawnConfig.model !== undefined
        ? modelFamilyOf(session.spawnConfig.model)
        : null;
    if (verificationRefusal) {
      // Permanent validation parking: parkedReason + ineligibleAtMs +
      // lastError, NO cooldownUntilMs — the parked mark alone removes the
      // account from selection and only a manual unpark brings it back.
      markAccountIneligible(ledger, session.accountLabel, {
        parkedReason: "validation-required",
        lastError: message,
      });
      parked = true;
    } else if (reason === "quota") {
      markAccountQuotaCooldown(
        ledger,
        session.accountLabel,
        resetAtMs + QUOTA_RETRY_JITTER_MS,
        message,
        family,
      );
    } else {
      markAccountCooldown(
        ledger,
        session.accountLabel,
        resetAtMs,
        message,
      );
      if (reason === "ineligible") {
        markAccountIneligible(ledger, session.accountLabel);
        parked = true;
      }
    }
    const accounts = listAccounts(cliproxyRelayDataDir);
    // §13.10: the user's pick, as it is by now, goes before the pool's choice.
    syncPreferredAccount(session, undefined);
    const candidate =
      failedTurn === null
        ? null
        : (preferredTarget(session, family).account ??
          pickAccount(ledger, accounts, session.accountLabel, {
            family,
            locallyAvailable: (label) => locallyAvailable(ledger, label),
          }));
    const candidateCooldown =
      candidate !== null
        ? effectiveCooldownUntilMs(ledger.accounts[candidate.label], family)
        : 0;
    if (candidate !== null && candidateCooldown <= Date.now()) {
      switchTo = candidate;
      // Claim the sibling now, not at child start 1–2s later: two sessions
      // hitting quota at once must not both pick the same LRU candidate.
      markAccountUse(ledger, candidate.label);
    } else if (candidate !== null) {
      candidateUntilMs = candidateCooldown;
      log(
        `turn ${turnId}: pool candidate ${candidate.label} still cools until ` +
          `${new Date(candidateUntilMs ?? 0).toISOString()}; no rotation`,
      );
    }
    saveLedger(cliproxyRelayDataDir, ledger);
  } else {
    log(
      `turn ${turnId}: no pool rotation (dataDir=${cliproxyRelayDataDir === null ? "none" : "ok"} ` +
        `accounts=${accountsEnabled(process.env) ? "on" : "off"} account=${session.accountLabel ?? "none"}); same-account wait only`,
    );
  }
  // Verification failures never wait for a quota window or spend its budget.
  if (reason === "ineligible") {
    if (parked) {
      log(
        `account ${session.accountLabel} is not eligible for Antigravity (${eligibilityReason}); ` +
          (verificationRefusal
            ? "parked permanently (validation-required; manual unpark required)"
            : `parked for ${cooldownMs / 3_600_000}h`) +
          (failedTurn === null
            ? "; no turn queued, failing"
            : switchTo === null ? "; no free sibling, failing" : `, rotating to ${switchTo.label}`),
      );
    }
    if (switchTo === null) {
      return false;
    }
  }
  if (failedTurn === null) return false;
  const maxAttempts = reason === "quota" ? quotaRetryMaxAttempts() : 0;
  if (switchTo === null && session.autoRetryCount >= maxAttempts) {
    log(
      `turn ${turnId}: quota retry budget spent (${session.autoRetryCount}/${maxAttempts}); failing`,
    );
    return false;
  }
  // Same-account wait targets the earliest reopening window known: the
  // burnt account's own, or a still-cooling sibling's when that opens first.
  const waitTargetMs =
    candidateUntilMs !== null
      ? Math.min(resetAtMs, candidateUntilMs)
      : resetAtMs;
  const waitMs =
    switchTo !== null
      ? 1_000
      : Math.max(waitTargetMs + QUOTA_RETRY_JITTER_MS - Date.now(), 1_000);
  if (reason === "quota" && waitMs > quotaRetryMaxWaitMs()) {
    log(
      `turn ${turnId}: quota reopens in ${Math.round(waitMs / 1000)}s, past the ${Math.round(quotaRetryMaxWaitMs() / 1000)}s auto-retry cap; failing`,
    );
    return false;
  }
  // The budget counts WINDOW WAITS, not rotations: a rotation is bounded by
  // the pool itself (each switch cools one account) and should never be
  // throttled by a counter meant for sitting on one's hands.
  if (switchTo === null) {
    session.autoRetryCount += 1;
  }
  // A compaction-fallback summary moved to another account would ask an empty
  // conversation for a summary: it becomes the bridge's memo seed instead.
  if (
    switchTo !== null &&
    (reason === "quota" || session.providerThreadId !== null)
  ) {
    // Under the same condition that announces it: a refusal before the first
    // `init` moves a thread nobody has seen yet.
    beginAccountSwitch(
      session,
      session.accountLabel,
      reason === "quota"
        ? "quota"
        : isValidationRequired(message)
          ? "validation-required"
          : "ineligible",
      switchTo.label,
    );
  }
  const summaryToSeed = failedTurn.compactFallback === "summary" && switchTo !== null;
  if (summaryToSeed) {
    session.compactFallbackOld ??= session.providerThreadId;
    session.compactSeedAttempts += 1;
  }
  const retryTurn = createTurn({
    // A "/compact" (and a fallback step) is re-run verbatim: wrapped in a
    // work handoff it would become "continue the work" for the agent.
    prompt: summaryToSeed
      ? compactMemoPrompt(session)
      : switchTo !== null &&
          !failedTurn.compact &&
          failedTurn.compactFallback === undefined &&
          (reason === "quota" || session.providerThreadId !== null)
        ? buildQuotaHandoffPrompt(session, failedTurn)
        : failedTurn.prompt,
    clientRequestId: undefined,
    compactFallback: summaryToSeed ? "seed" : failedTurn.compactFallback,
  });
  session.pending.unshift(retryTurn);
  // Turns already queued behind the failed one ride the same closed window:
  // move them into `pending` BEHIND the retry so the wake re-runs the failed
  // head first, then everything else in order, on the rebuilt child —
  // instead of writing them into a child that is mid-exit. (A push here
  // would corrupt FIFO: an already-queued turn would run ahead of the
  // failed head, on a fresh account with no handoff.)
  while (session.turns.length > 0) {
    session.pending.push(session.turns.shift() as Turn);
  }
  if (switchTo !== null) {
    session.accountLabel = switchTo.label;
  }
  const attempt = session.autoRetryCount;
  session.autoRetryTimer = setTimeout(() => {
    // A seed's whole point is a fresh conversation: re-open one even when the
    // retry waits on the same account (before the seed's init the session
    // still names the OLD conversation, which a same-conversation wake would
    // resume — the uncompacted one, told it is fresh).
    wakeAccountRetry(
      session,
      attempt,
      waitMs,
      switchTo !== null || retryTurn.compactFallback === "seed",
      reason,
    );
  }, waitMs);
  session.autoRetryTimer.unref();
  log(
    switchTo !== null
      ? `turn ${turnId}: ${reason} on the session's account; rotating to account ${switchTo.label} in ${Math.round(waitMs / 1000)}s (turn ${retryTurn.turnId}, autoRetryCount=${attempt}, fresh conversation)`
      : `turn ${turnId}: quota until ${new Date(resetAtMs).toISOString()}; ` +
        `retry ${attempt}/${maxAttempts} queued as turn ${retryTurn.turnId} in ${Math.round(waitMs / 1000)}s`,
  );
  if (switchTo === null) {
    session.account.waitStartedAtMs = Date.now();
    session.account.waitUntilAtMs = Date.now() + waitMs;
    publishAccountState(session);
    if (!retryTurn.compact && retryTurn.compactFallback === undefined) {
      watchQuotaWait(session, retryTurn, attempt);
    }
  }
  return true;
}

/**
 * §13.10: "don't wait" and a new pick end a same-account quota wait early.
 * The target comes first — with nowhere to go the window stays the best plan
 * and the next tick looks again.
 */
function watchQuotaWait(
  session: Session,
  retryTurn: Turn,
  attempt: number,
): void {
  if (cliproxyRelayDataDir === null || session.accountLabel === null) {
    return;
  }
  const dataDir = cliproxyRelayDataDir;
  session.waitWatch = watchPreserveWait({
    dataDir,
    threadId: session.threadId,
    track: session.account,
    alive: () =>
      session.autoRetryTimer !== null &&
      !session.stopping &&
      sessions.get(session.threadId) === session,
    providerOptions: () => ({}),
    onReason: (requested) => {
      const picked = preferredTarget(session).account;
      const target = picked ?? (requested ? freeSibling(session) : null);
      if (target === null) {
        return false;
      }
      const from = session.accountLabel;
      log(
        `thread ${session.threadId}: quota wait on ${from} interrupted (${picked !== null ? "picked" : "skip requested"}); moving to ${target.label}`,
      );
      clearQuotaRetryTimer(session);
      beginAccountSwitch(
        session,
        from,
        picked !== null ? "manual" : "quota",
        target.label,
      );
      moveToAccount(session, target.label);
      retryTurn.prompt = buildQuotaHandoffPrompt(session, retryTurn);
      wakeAccountRetry(session, attempt, 0, true, "quota");
      return true;
    },
  });
}

/** An account other than the session's that is open right now, or null. */
function freeSibling(session: Session): AccountHome | null {
  if (cliproxyRelayDataDir === null || !accountsEnabled(process.env)) {
    return null;
  }
  const ledger = loadLedger(cliproxyRelayDataDir);
  const family = sessionFamily(session);
  const candidate = pickAccount(
    ledger,
    listAccounts(cliproxyRelayDataDir),
    session.accountLabel,
    { family, locallyAvailable: (label) => locallyAvailable(ledger, label) },
  );
  return candidate !== null &&
    effectiveCooldownUntilMs(ledger.accounts[candidate.label], family) <=
      Date.now()
    ? candidate
    : null;
}

/** The window reopened (or a sibling account took over): rebuild the child
 * and let `drainPending` run the queued retry turn plus anything behind it. */
function wakeAccountRetry(
  session: Session,
  attempt: number,
  waitMs: number,
  freshConversation: boolean,
  reason: AccountRetryReason,
): void {
  session.autoRetryTimer = null;
  clearWaitWatch(session);
  // The session may have been stopped, or replaced by a fresh thread/start,
  // while the timer slept; a stale wake owns nothing.
  if (sessions.get(session.threadId) !== session) {
    log(
      `quota retry ${attempt}: stale wake, session for thread ${session.threadId} was replaced; dropping`,
    );
    return;
  }
  if (session.stopping || (session.providerThreadId === null && !freshConversation)) {
    log(
      `quota retry ${attempt}: stale wake for thread ${session.threadId} (stopping=${session.stopping}); dropping`,
    );
    return;
  }
  if (session.pending.length === 0) {
    log(
      `quota retry ${attempt}: nothing queued for thread ${session.threadId}; dropping`,
    );
    return;
  }
  const hadConversation = session.providerThreadId !== null;
  const contextLost = freshConversation && (reason === "quota" || hadConversation);
  log(
    freshConversation
      ? `${reason} retry ${attempt}: rebuilding thread ${session.threadId} (contextLost=${contextLost}), rotating to account ${session.accountLabel ?? "?"} after ${Math.round(waitMs / 1000)}s on a fresh conversation`
      : `quota retry ${attempt}: sessionReplaced for thread ${session.threadId} (contextLost=false), window reopened after ${Math.round(waitMs / 1000)}s; rebuilding agy on conversation ${session.providerThreadId ?? "?"}`,
  );
  // Before the first init there is no conversation context to lose.
  if (reason === "quota" || hadConversation) {
    notify(BRIDGE_NOTIFICATION_METHODS.sessionReplaced, {
      threadId: session.threadId,
      providerThreadId: session.providerThreadId,
      reason: freshConversation && session.pending[0]?.compactFallback === "seed"
        ? compactReplacedReason(
            session,
            "the compaction fallback's fresh conversation is being opened again after an account refusal; it starts from the agent's summary of the old one",
          )
        : freshConversation
        ? turnReplacedReason(session, reason)
        : "the quota window reopened; the turn is being re-run on the resumed conversation",
      contextLost,
    });
  }
  startChild({
    session,
    model: session.spawnConfig.model,
    reasoningLevel: session.spawnConfig.reasoningLevel,
    // Guarded above: a same-conversation wake always has an identity; the
    // `?? undefined` is only for the type checker.
    conversationId: freshConversation
      ? undefined
      : (session.providerThreadId ?? undefined),
    envVars: session.spawnConfig.envVars,
  });
}

function reportError(
  session: Session,
  message: string,
  source: string,
): void {
  // agy may paint its banner with ANSI SGR colours even off a tty; the thread
  // should see the words, not the paint.
  const text = message.replace(/\u001b\[[0-9;]*m/gu, "").trim();
  if (text.length === 0) {
    return;
  }
  // agy's own stream-input warnings are it explaining its own protocol back
  // to us; they live in the bridge log, not the thread.
  if (BENIGN_STDERR.test(text)) {
    log(`stderr (${session.threadId}) is process chatter, not a thread error: ${text}`);
    return;
  }
  if (!ACTIONABLE_ERROR.test(text)) {
    return;
  }
  // Identity first: the runtime drops anything emitted before the child
  // announced itself (threadIdentity + session.reset). Until then the text
  // has already been recorded on the session and reaches the thread through
  // the start/resume reply instead.
  if (session.providerThreadId === null || !session.identityAnnounced) {
    return;
  }
  if (session.lastReportedError === text) {
    return;
  }
  session.lastReportedError = text;
  const classified = classifyError(text, {
    toolError: source === "agy tool step",
  });
  const category =
    classified === "internal" && compactInFlight(session) ? undefined : classified;
  log(
    `reporting error from ${source} for thread ${session.threadId}: ${text}`,
  );
  maybeEmitRateLimitBlocked(session, text);
  emitDeltas(session, {
    kind: "provider.error",
    message: text,
    threadScoped: true,
    ...(category === undefined
      ? {}
      : {
          category,
          errorInfo: {
            category,
            providerCode: null,
            httpStatusCode: httpStatusCodeFor(category, text),
          },
        }),
  });
}

function promptText(input: readonly PromptInput[]): string {
  const parts: string[] = [];
  for (const item of input) {
    if (item.type === "text") {
      parts.push(item.text);
      continue;
    }
    // agy's stream-json input carries text only; a path is the most useful
    // thing we can say about an attachment without inventing a shape.
    if (item.type === "localImage" || item.type === "localFile") {
      parts.push(item.path);
      continue;
    }
    if (item.type === "image") {
      parts.push(item.url);
    }
  }
  return parts.join("\n");
}

// ---------------------------------------------------------------------------
// Cliproxy relay mode
// ---------------------------------------------------------------------------

/**
 * When an agent-proxy core (CLIProxyAPI) is reachable, the child does not have
 * to talk to Antigravity with its own single HOME credential: agy runs in its
 * Gemini-API mode pointed at the local core, and the CORE owns the accounts
 * (its auth dir), the rotation, the quota cooldowns and the per-credential
 * `proxy_url` egress — many accounts, many IPs, nothing keyed to this HOME.
 *
 * Detection, in order: `AGY_CLIPROXY=0` forces direct mode; `AGY_CLIPROXY_API_KEY`
 * names the key outright; otherwise the agent-proxy plugin's managed config
 * (`~/.bb/plugins/agent-proxy/core/config.yaml`, the only place its local API
 * keys live) is read for its first `api-keys:` entry. Resolved once at start.
 */
interface CliproxyRelay {
  baseUrl: string;
  apiKey: string;
  home: string;
}

let cliproxyRelayDataDir: string | null = null;
let cliproxyRelay: CliproxyRelay | null = null;
let cliproxyRelaySignature = "";

function firstListedApiKey(yaml: string): string | null {
  const m = /^api-keys?:\s*\n\s*-\s+(\S+)/m.exec(yaml);
  return m === null ? null : m[1].replace(/^["']|["']$/gu, "");
}

function resolveCliproxyRelay(dataDir: string): CliproxyRelay | null {
  if (process.env.AGY_CLIPROXY === "0") {
    return null;
  }
  const baseUrl = (
    process.env.AGY_CLIPROXY_URL ?? "http://127.0.0.1:8317"
  ).replace(/\/+$/u, "");
  let apiKey = process.env.AGY_CLIPROXY_API_KEY;
  if ((apiKey ?? "").length === 0) {
    apiKey = undefined;
    const managedConfig = join(
      process.env.HOME ?? "",
      ".bb",
      "plugins",
      "agent-proxy",
      "core",
      "config.yaml",
    );
    try {
      const yaml = readFileSync(managedConfig, "utf8");
      apiKey = firstListedApiKey(yaml) ?? undefined;
    } catch {
      return null;
    }
  }
  if ((apiKey ?? "").length === 0) {
    return null;
  }
  // agy reads its provider switch from the HOME-scoped settings file; the
  // relay home carries nothing else — no token, nothing to rotate.
  const home = join(dataDir, "cliproxy-home");
  const settingsDir = join(home, ".gemini", "antigravity-cli");
  try {
    mkdirSync(settingsDir, { recursive: true });
    writeFileSync(
      join(settingsDir, "settings.json"),
      `${JSON.stringify({ modelProvider: "gemini" })}\n`,
      { encoding: "utf8", mode: 0o600 },
    );
  } catch {
    return null;
  }
  return { baseUrl, apiKey: apiKey as string, home };
}

/** The relay env laid over a child's environment, or nothing in direct mode.
 * Re-resolved per spawn: a key added to the managed config, or the
 * AGY_CLIPROXY=0 kill switch, reaches new children without a plugin reload. */
function cliproxyChildEnvOverlay(): Record<string, string> {
  if (cliproxyRelayDataDir === null) {
    return {};
  }
  const relay = resolveCliproxyRelay(cliproxyRelayDataDir);
  const signature = relay === null ? "off" : `${relay.baseUrl}:${relay.home}`;
  if (signature !== cliproxyRelaySignature) {
    log(
      relay === null
        ? "cliproxy relay off: direct Antigravity mode"
        : `cliproxy relay on: ${relay.baseUrl}`,
    );
    cliproxyRelaySignature = signature;
  }
  cliproxyRelay = relay;
  if (relay === null) {
    return {};
  }
  return {
    HOME: relay.home,
    GEMINI_API_KEY: relay.apiKey,
    GOOGLE_GEMINI_BASE_URL: relay.baseUrl,
  };
}

// ---------------------------------------------------------------------------
// Parallel installs (provider-agy-installs): the registry at
// <dataDir>/agy-installs.json binds each account's `install` field to a
// binary — strictly, with no substitution (§5). The bridge resolves it for
// every pick and every spawn; without the file the resolveAgyCommand answer
// is exactly what it was before.
// ---------------------------------------------------------------------------

/** One locally-unavailable warning per account per 5 minutes (§5 п.2). */
const installUnavailableLoggedAt = new Map<string, number>();

function noteInstallUnavailable(label: string, reason: string): void {
  const now = Date.now();
  if (now - (installUnavailableLoggedAt.get(label) ?? 0) < 5 * 60_000) {
    return;
  }
  installUnavailableLoggedAt.set(label, now);
  log(`account ${label} install unavailable on this host: ${reason}`);
}

/** The §5 п.2 availability gate for pickAccount calls in this bridge. */
function locallyAvailable(ledger: AccountsLedger, label: string): boolean {
  if (cliproxyRelayDataDir === null) {
    return true;
  }
  const entry = Object.hasOwn(ledger.accounts, label)
    ? ledger.accounts[label]
    : undefined;
  const resolution = resolveInstall(cliproxyRelayDataDir, entry?.install);
  if (
    resolution.kind === "unavailable" ||
    resolution.kind === "broken"
  ) {
    noteInstallUnavailable(label, resolution.reason);
    return false;
  }
  return true;
}

/** The install resolution behind a session's pinned account (§6 п.9). */
function sessionInstallResolution(session: Session): InstallResolution {
  if (cliproxyRelayDataDir === null) {
    return { kind: "legacy" };
  }
  const install =
    session.accountLabel !== null
      ? (() => {
          const accounts = loadLedger(cliproxyRelayDataDir).accounts;
          return Object.hasOwn(accounts, session.accountLabel as string)
            ? accounts[session.accountLabel as string]?.install
            : undefined;
        })()
      : undefined;
  return resolveInstall(cliproxyRelayDataDir, install);
}

/**
 * The account-pool overlay, and the first word on where a child lives: when
 * the pool has accounts, every session is pinned to one and runs agy as a
 * native Antigravity install in that account's own HOME — its own token, its
 * own installation id, its own egress (`HTTPS_PROXY` from the account's
 * `proxy` file). Only when the pool yields nothing do the cliproxy relay and
 * then the real HOME get their turn. `AGY_ACCOUNTS=0` skips the pool.
 */
function childEnvOverlay(session: Session): Record<string, string> {
  if (cliproxyRelayDataDir !== null && accountsEnabled(process.env)) {
    const accounts = listAccounts(cliproxyRelayDataDir);
    if (accounts.length > 0) {
      if (session.accountLabel === null) {
        const ledger = loadLedger(cliproxyRelayDataDir);
        const picked = pickAccount(ledger, accounts, null, {
          locallyAvailable: (label) => locallyAvailable(ledger, label),
        });
        session.accountLabel = picked?.label ?? null;
        log(
          `session ${session.threadId}: pinned to account ${session.accountLabel ?? "none"} (pool ${accounts.length})`,
        );
      }
      const account = accountByLabel(accounts, session.accountLabel);
      if (account === null) {
        log(
          `session ${session.threadId}: account ${session.accountLabel ?? "none"} not in pool (${accounts.length}); falling back to relay/direct`,
        );
      }
      if (account !== null) {
        const overlay: Record<string, string> = {
          ...fileTokenStorageEnv(process.env), // provider-agy-acp §2.3 п.14
          HOME: account.home,
        };
        if (account.proxy !== null) {
          overlay.HTTPS_PROXY = account.proxy;
          overlay.https_proxy = account.proxy;
          overlay.HTTP_PROXY = account.proxy;
          overlay.http_proxy = account.proxy;
        }
        return overlay;
      }
    }
  }
  return cliproxyChildEnvOverlay();
}

// ---------------------------------------------------------------------------
// The agy child
// ---------------------------------------------------------------------------

/** Overlay keys a session's envVars passthrough may not override. */
const PROTECTED_CHILD_ENV = new Set([
  "HOME",
  "ELECTRON_RUN_AS_NODE",
  "GEMINI_API_KEY",
  "GOOGLE_GEMINI_BASE_URL",
  "HTTPS_PROXY",
  "https_proxy",
  "HTTP_PROXY",
  "http_proxy",
  "ALL_PROXY",
  "all_proxy",
  "NO_PROXY",
  "no_proxy",
]);

interface StartChildArgs {
  session: Session;
  model: string | undefined;
  reasoningLevel: string | undefined;
  conversationId: string | undefined;
  envVars: Record<string, string> | undefined;
}

function startChild(args: StartChildArgs): void {
  const { session } = args;
  session.spawnConfig = {
    model: args.model,
    reasoningLevel: args.reasoningLevel,
    envVars: args.envVars,
  };
  // A live predecessor must not survive the spawn: residue-mode agy keeps
  // running after a quota rejection, and two processes on one HOME would
  // race the very token file the pool exists to keep exclusive.
  if (session.child !== null) {
    killChild(session);
  }
  session.generation += 1;
  // A new provider session starts unannounced, and its usage baseline starts
  // at zero: agy counts tokens cumulatively per process, so a rebuilt child
  // counts from zero again and a carried-over baseline would clamp every
  // later turn's `last` to nothing. Both are the `session.reset` boundary.
  session.identityAnnounced = false;
  session.usageTotal = ZERO_USAGE;
  session.lastStderr = null;
  session.lastReportedError = null;
  session.lastTurnFailed = false;
  const childStderr = { tail: "", history: "" };
  session.childStderr = childStderr;
  const generation = session.generation;
  const spawnArgs = agySpawnArgs({
    model: args.model,
    reasoningLevel: args.reasoningLevel,
    conversationId: args.conversationId,
    // The thread's directory has to be named on the command line, not just
    // handed to spawn as cwd: agy's workspace comes from --add-dir alone.
    addDirs: [session.cwd],
  });
  // The child's environment is constructed, never implicitly inherited
  // (#1366, #1545): this process's env minus the runtime's own markers, plus
  // the session's declared passthrough.
  const env = withoutBridgeRuntimeEnv(process.env);
  const overlay = childEnvOverlay(session);
  // §6 п.9 (provider-agy-installs): the overlay just pinned the account,
  // so its install resolves now — a bound account never sees another
  // install's binary (§5 п.2), and the install's env rides as the first
  // layer under the passthrough and the protected overlay keys.
  const resolution = sessionInstallResolution(session);
  let command: string;
  if (resolution.kind === "unavailable" || resolution.kind === "broken") {
    noteInstallUnavailable(
      session.accountLabel ?? "direct",
      resolution.reason,
    );
    failSession(session, `agy install unavailable: ${resolution.reason}`);
    return;
  }
  if (resolution.kind === "bin") {
    command = resolution.bin;
    for (const [key, value] of Object.entries(resolution.env)) {
      env[key] = value;
    }
  } else {
    try {
      command = resolveAgyCommand(process.env);
    } catch (error) {
      failSession(session, error instanceof Error ? error.message : String(error));
      return;
    }
  }
  const dropSsh =
    session.accountLabel !== null && process.env.AGY_KEYRING !== "1";
  for (const [key, value] of Object.entries(args.envVars ?? {})) {
    if (
      PROTECTED_CHILD_ENV.has(key) ||
      key.startsWith("AGY_") ||
      (dropSsh && key === "SSH_CONNECTION")
    ) {
      continue;
    }
    env[key] = value;
  }
  // The overlay's identity keys get the last word: a passthrough HOME or
  // proxy would silently strand the conversation outside the pinned account.
  for (const [key, value] of Object.entries(overlay)) {
    if (PROTECTED_CHILD_ENV.has(key) || key === "SSH_CONNECTION") {
      env[key] = value;
    }
  }
  if (!("GEMINI_API_KEY" in overlay)) {
    // agy's Gemini-API mode keys off these; an inherited stray (the daemon
    // env, another plugin) must not flip a direct/pool child into it.
    delete env.GEMINI_API_KEY;
    delete env.GOOGLE_GEMINI_BASE_URL;
  }
  log(
    `spawn gen ${generation} conv ${args.conversationId ?? "fresh"} account ${session.accountLabel ?? "none"} env ${"GEMINI_API_KEY" in overlay ? "relay" : session.accountLabel !== null ? "pool" : "direct"}${resolution.kind === "bin" ? ` install=${resolution.name}` : ""} HOME ${env.HOME ?? "<unset>"} proxy ${"HTTPS_PROXY" in overlay ? "yes" : "no"}: ${command} ${spawnArgs.map((a) => JSON.stringify(a)).join(" ")} (cwd ${session.cwd})`,
  );
  const child = spawn(command, spawnArgs, {
    cwd: session.cwd,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  }) as ChildProcessWithoutNullStreams;
  // A write racing the child's exit is an expected EPIPE, not a bridge
  // crash: the close handler owns the session's fate.
  child.stdin.on("error", (error: Error) => {
    log(`stdin write failed (${session.threadId}): ${error.message}`);
  });
  session.child = child;
  // The silence budget starts at spawn: a child that never says a word is
  // exactly the stall the sweep must catch once a turn is waiting on it.
  session.lastChildOutputAt = Date.now();

  let stdoutTail = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    if (session.generation !== generation) {
      return;
    }
    session.lastChildOutputAt = Date.now();
    stdoutTail += chunk;
    for (;;) {
      const newline = stdoutTail.indexOf("\n");
      if (newline === -1) {
        break;
      }
      const line = stdoutTail.slice(0, newline).trim();
      stdoutTail = stdoutTail.slice(newline + 1);
      if (line.length === 0) {
        continue;
      }
      handleAgyLine(session, generation, line);
    }
  });

  // agy's stderr is where its banners live (the ⚠ quota notice, auth
  // failures, API rejections) and "data" can split them across chunks, so it
  // is reassembled line by line: the last complete line becomes the session's
  // last words for the exit message, and every error-looking line is also
  // surfaced to the thread as a scoped provider.error, not just logged.
  child.stderr.setEncoding("utf8");
  // Keep the multi-line verification diagnostic, including its URL, even
  // before init (reportError deliberately cannot publish it at that point).
  child.stderr.on("data", (chunk: string) => {
    if (session.generation !== generation) {
      return;
    }
    session.lastChildOutputAt = Date.now();
    childStderr.tail += chunk;
    childStderr.history = (childStderr.history + chunk).slice(-16_384);
    for (;;) {
      const newline = childStderr.tail.indexOf("\n");
      if (newline === -1) {
        break;
      }
      const line = childStderr.tail.slice(0, newline).trim();
      childStderr.tail = childStderr.tail.slice(newline + 1);
      if (line.length === 0) {
        continue;
      }
      session.lastStderr = line.slice(0, 2000);
      log(`agy stderr (${session.threadId}): ${line}`);
      reportError(session, line, "agy stderr");
    }
    // A trailing line with no newline is kept for the exit message even
    // though it never completes on its own.
    if (childStderr.tail.trim().length > 0) {
      session.lastStderr = childStderr.tail.slice(0, 2000);
    }
  });

  child.on("error", (error: Error) => {
    if (session.generation !== generation) {
      return;
    }
    failSession(session, `agy could not be started: ${error.message}`);
  });

  // Finalize on close, not exit: exit can fire while stdout still holds the
  // lines that explain why the turn ended (#1402).
  child.on("close", (code, signal) => {
    if (session.generation !== generation) {
      return;
    }
    session.child = null;
    if (session.stopping) {
      return;
    }
    if (session.autoRetryTimer !== null) {
      // A quota retry owns the story now: the failed turn is settled, the
      // retry turn is queued, and the code-1 exit is the quota tail this
      // feature exists to sit out. Neither the raw exit banner nor a session
      // failure may land on work that is scheduled, not lost.
      return;
    }
    // These diagnostics belong ONLY to this child generation. Session-level
    // error deduplication and the blocked snapshot can outlive a rotation.
    // Prefer the isolated eligibility block over any earlier quota chatter.
    const ineligibleMessage = ineligibleStderrBlock(childStderr.history);
    if (ineligibleMessage !== null) {
      const liveTurn = session.turns.shift() ?? session.pending.shift();
      if (liveTurn !== undefined) {
        settleTurnFailed(session, liveTurn, ineligibleMessage);
      }
      if (scheduleAccountRetry(session, liveTurn ?? null, ineligibleMessage)) return;
      failSession(session, ineligibleMessage, {
        surfaceError: session.lastReportedError !== ineligibleMessage,
      });
      return;
    }
    // Quota keeps main's rule: agy's LAST stderr words, then the last
    // actionable error of this turn (a tool-step 429). Scanning the whole
    // stderr window is for the eligibility block only: a 429 banner that
    // trails a completed turn can land after the next turn was written, and
    // must not turn that turn's unrelated crash into a quota rotation. Both
    // sources reset per spawn and per turn; the session-level blocked flag
    // is deliberately not consulted (it outlives a rotation).
    const exitQuotaMsg =
      session.lastStderr !== null && classifyError(session.lastStderr) === "rate-limit"
        ? session.lastStderr
        : session.lastReportedError !== null &&
            classifyError(session.lastReportedError) === "rate-limit"
          ? session.lastReportedError
          : null;
    if (
      exitQuotaMsg !== null &&
      (session.turns.length > 0 || session.pending.length > 0)
    ) {
      log(
        `agy child closed (code ${String(code)}, signal ${String(signal)}) before result with a rate-limit in stderr; routing to quota rotation`,
      );
      const liveTurn = session.turns.shift() ?? session.pending.shift();
      if (liveTurn !== undefined) {
        settleTurnFailed(session, liveTurn, exitQuotaMsg);
        if (scheduleAccountRetry(session, liveTurn, exitQuotaMsg)) {
          return;
        }
      }
    }
    const detail = session.lastStderr === null ? "" : `: ${session.lastStderr}`;
    const message = `agy exited (code ${String(code)}, signal ${String(
      signal,
    )})${detail}`;
    const explained =
      code !== 0 &&
      session.lastTurnFailed &&
      session.lastReportedError !== null &&
      session.lastReportedError !== message;
    failSession(session, message, { surfaceError: !explained });
  });
}

/**
 * Settle one live turn as failed outside `handleResult` (the close
 * handler's quota-rotation path): the same surfacing — one provider.error
 * unless the text is already on the thread, the blocked snapshot, the
 * boundary — so an exit before `result` reads exactly like the result that
 * never arrived.
 */
function settleTurnFailed(
  session: Session,
  turn: Turn,
  message: string,
): void {
  maybeEmitRateLimitBlocked(session, message);
  if (!turn.started) {
    emitTurnStarted(session, turn);
  }
  closeOpenItems(session, turn);
  const alreadyShown = message === session.lastReportedError;
  if (!alreadyShown) {
    session.lastReportedError = message;
    emitDeltas(session, {
      kind: "provider.error",
      providerTurnId: turn.turnId,
      message,
      settlesTurn: false,
      ...(sessionErrorInfo(session, nativeErrorInfo(message), turn) === undefined
        ? {}
        : { errorInfo: sessionErrorInfo(session, nativeErrorInfo(message), turn) }),
    });
  }
  emitDeltas(session, {
    kind: "turn.boundary",
    providerTurnId: turn.turnId,
    status: "failed",
    error: { message },
  });
  session.lastTurnFailed = true;
}

/**
 * The child is gone or unusable: settle everything in flight as failed so no
 * accepted turn is left without a terminal state, then release identity
 * waiters so a pending thread/start cannot hang.
 *
 * `surfaceError: false` skips the provider.error delta but still records the
 * failure and settles turns: used when the exit that triggered this was the
 * ordinary tail of a turn that already failed with a parsed, surfaced message
 * (an ERROR result whose own text was delivered), so the raw exit would only
 * bury the actionable text in the reader's error list.
 */
function failSession(
  session: Session,
  message: string,
  opts: {
    surfaceError?: boolean;
    /** Overrides the text classification (e.g. a model-tier stall). */
    errorInfo?: ReturnType<typeof nativeErrorInfo>;
  } = {},
): void {
  // A compaction (or its summary) that dies outside a result — agy's exit
  // before `result`, a stall kill — hands over to the compaction fallback
  // instead of failing the whole session; the turns queued behind it wait.
  const fallbackHead = session.turns[0] ?? session.pending[0];
  const fallbackStage = compactFallbackStage(session, fallbackHead, message);
  if (fallbackHead !== undefined && fallbackStage !== null && compactFallbackEnabled() &&
      !session.stopping && session.autoRetryTimer === null &&
      (session.providerThreadId !== null || fallbackStage === "restore")) {
    if (session.turns[0] === fallbackHead) session.turns.shift();
    else session.pending.shift();
    settleTurnFailed(session, fallbackHead, message);
    if (runCompactFallbackStage(session, fallbackHead, fallbackStage)) {
      log(`session ${session.threadId}: ${fallbackHead.compact ? "compaction" : `compaction ${fallbackHead.compactFallback ?? ""}`} failed outside a result (${message.replace(/[\r\n]+/gu, " ").slice(0, 200)}); compaction fallback takes over`);
      return;
    }
  }
  const surfaceError = opts.surfaceError ?? true;
  const errorInfo = sessionErrorInfo(
    session,
    opts.errorInfo ?? nativeErrorInfo(message),
  );
  const failCategory = errorInfo?.category ?? "unclassified";
  const failOneLine = message.replace(/[\r\n]+/gu, " ").slice(0, 300);
  log(`session ${session.threadId} failed [${failCategory}]: ${failOneLine}`);
  // A session failure is the verdict, whatever retry was pending: settle
  // everything failed (including the queued retry turn) and stop the timer.
  clearQuotaRetryTimer(session);
  session.lastFailure = message;
  maybeEmitRateLimitBlocked(session, message);
  if (surfaceError && session.providerThreadId !== null) {
    emitDeltas(session, {
      kind: "provider.error",
      message,
      threadScoped: true,
      ...(errorInfo === undefined ? {} : { errorInfo }),
    });
  }
  const turns = [...session.turns, ...session.pending];
  session.turns = [];
  session.pending = [];
  for (const turn of turns) {
    if (session.providerThreadId === null) {
      continue;
    }
    if (!turn.started) {
      emitTurnStarted(session, turn);
    }
    closeOpenItems(session, turn);
    emitDeltas(session, {
      kind: "turn.boundary",
      providerTurnId: turn.turnId,
      status: "failed",
      error: { message },
    });
  }
  const move = session.account.pending;
  if (
    (move?.reason === "manual" || move?.reason === "manual-fallback") &&
    !session.identityAnnounced
  ) {
    // The picked account never came up, and the conversation still belongs
    // to the account before it: the next turn must not resume it elsewhere,
    // nor try the same pick again.
    if (session.account.preferred.label === move.requested) {
      resetChoice(session.account);
    }
    session.accountLabel = move.from;
    session.account.pending = null;
  }
  publishAccountState(session);
  const waiters = session.identityWaiters;
  session.identityWaiters = [];
  for (const waiter of waiters) {
    waiter(session.providerThreadId);
  }
}

// ---------------------------------------------------------------------------
// agy dialect → bb thread events
// ---------------------------------------------------------------------------

function handleAgyLine(
  session: Session,
  generation: number,
  line: string,
): void {
  const event = parseAgyLine(line);
  if (session.generation !== generation) {
    return;
  }
  switch (event.event) {
    case "init": {
      adoptIdentity(session, event.conversationId);
      return;
    }
    case "step_update": {
      handleStepUpdate(session, event);
      return;
    }
    case "result": {
      handleResult(session, event);
      return;
    }
    default: {
      // A line the dialect parser did not recognize is also the one place agy
      // reports a startup failure, so it is logged as well as forwarded.
      log(`agy said something unrecognized: ${JSON.stringify(event.payload).slice(0, 500)}`);
      if (
        typeof event.payload === "string" &&
        ACTIONABLE_ERROR.test(event.payload)
      ) {
        reportError(session, event.payload, "agy stdout");
      }
      providerRaw(session, "unknown", event.payload);
    }
  }
}

/**
 * Identity precedes traffic. A fresh session learns its id from `init`; a
 * resumed or rebuilt one confirms the id it already carried. Either way this
 * is the child's announcement, and it is made once per child: the id being
 * unchanged does not make the provider session behind it the same one, so a
 * rebuild resets the id space too. Only after it may the turns that were
 * waiting for a session to exist be drained.
 */
function adoptIdentity(session: Session, conversationId: string | null): void {
  if (conversationId === null) {
    return;
  }
  session.lastActivityAt = Date.now();
  const announce =
    !session.identityAnnounced || session.providerThreadId !== conversationId;
  session.providerThreadId = conversationId;
  if (announce) {
    session.identityAnnounced = true;
    notify(BRIDGE_NOTIFICATION_METHODS.threadIdentity, {
      threadId: session.threadId,
      providerThreadId: conversationId,
      sessionRestorable: true,
    });
    emitDeltas(session, { kind: "session.reset" });
  }
  if (cliproxyRelayDataDir !== null && session.accountLabel !== null) {
    const ledger = loadLedger(cliproxyRelayDataDir);
    rememberConversation(ledger, conversationId, session.accountLabel);
    markAccountUse(ledger, session.accountLabel);
    saveLedger(cliproxyRelayDataDir, ledger);
  }
  if (announce) {
    // After `session.reset`, before any turn: the state belongs to this child.
    landAccountSwitch(session);
    publishAccountState(session);
  }
  const waiters = session.identityWaiters;
  session.identityWaiters = [];
  for (const waiter of waiters) {
    waiter(conversationId);
  }
  drainPending(session);
}

function drainPending(session: Session): void {
  if (session.providerThreadId === null || session.child === null) {
    return;
  }
  const pending = session.pending;
  session.pending = [];
  for (const turn of pending) {
    enqueueTurn(session, turn);
  }
}

function handleStepUpdate(
  session: Session,
  event: Extract<ReturnType<typeof parseAgyLine>, { event: "step_update" }>,
): void {
  const turn = session.turns[0];
  if (turn === undefined) {
    // A step with no accepted turn to hang it on: droppable diagnostics
    // rather than a fabricated turn (the protocol forbids inventing one).
    providerRaw(session, "noise", event);
    return;
  }
  // A step's usage is that API call's own numbers. The window occupancy is
  // the call's whole input — fresh and cache-served alike (cached input is
  // still fed to the model, it is just billed/read differently) — so both
  // parts sum into the freshest reading this turn has. Kept on the turn for
  // the result-time meter.
  const stepUsage = event.usage;
  if (stepUsage !== null && stepUsage.inputTokens !== null) {
    turn.lastStepInputTokens =
      (stepUsage.inputTokens ?? 0) + (stepUsage.cacheReadTokens ?? 0);
  }
  const stepType = event.stepType ?? "";
  if (stepType !== "agent_response") {
    if (stepType === "tool") {
      // agy 1.1.19 reports a turn's last tool error as the turn's own error,
      // even when the model retried the call and the work landed (a
      // write_to_file whose first call comes back
      // "not a valid artifact path" and whose second call writes the file).
      // Remembering the tool errors and whether a later tool step settled is
      // what lets handleResult tell that apart from a turn that really died.
      if (event.state === "ERROR" && event.toolError !== null) {
        turn.toolErrors.add(event.toolError);
        // The error is recorded above for the recovered-step judgement and
        // surfaced here, so the reader sees a tool step fail even when the
        // turn itself recovers and settles completed.
        reportError(session, event.toolError, "agy tool step");
      } else if (event.state === "DONE" && turn.toolErrors.size > 0) {
        turn.toolRecovered = true;
      }
      handleToolStep(session, turn, event);
    }
    providerRaw(
      session,
      AGY_NOISE_STEP_TYPES.has(stepType) ? "noise" : "unknown",
      event,
    );
    return;
  }
  const stepIndex = event.stepIndex ?? 0;
  let item = turn.items.get(stepIndex);
  if (item === undefined) {
    turn.itemOrdinal += 1;
    item = { itemId: `${turn.turnId}_item_${turn.itemOrdinal}`, text: "" };
    turn.items.set(stepIndex, item);
    // Every item's first event is item/started — agy streams delta-first, so
    // the opening event is synthesized here.
    emitDeltas(session, {
      kind: "item.open",
      providerTurnId: turn.turnId,
      key: { providerItemId: item.itemId },
      item: { type: "agentMessage", text: "" },
    });
  }
  if (event.textDelta !== null && event.textDelta.length > 0) {
    turn.producedText = true;
    item.text += event.textDelta;
    if (turn.compactFallback === "summary" && turn.fullText.length < COMPACT_SUMMARY_CAP) {
      turn.fullText = (turn.fullText + event.textDelta).slice(0, COMPACT_SUMMARY_CAP);
    }
    // Feed the rotation handoff's sliding window: what streamed is what a
    // fresh account needs to avoid redoing.
    session.recentAssistantText += event.textDelta;
    if (session.recentAssistantText.length > HANDOFF_STREAMED_TEXT_CAP) {
      session.recentAssistantText = session.recentAssistantText.slice(
        -HANDOFF_STREAMED_TEXT_CAP,
      );
    }
    emitDeltas(session, {
      kind: "item.textDelta",
      providerTurnId: turn.turnId,
      key: { providerItemId: item.itemId },
      channel: "agentMessage",
      text: event.textDelta,
    });
  }
  if (event.state === "DONE") {
    if (turn.producedText) {
      turn.responseCompleted = true;
    }
    emitDeltas(session, {
      kind: "item.close",
      providerTurnId: turn.turnId,
      key: { providerItemId: item.itemId },
      item: { type: "agentMessage", text: item.text },
      status: "completed",
    });
    turn.items.delete(stepIndex);
  }
}

/**
 * Stream a tool step into the thread as it happens: `item.open` names the
 * tool the moment its step first shows up, `item.progress` says it started
 * (`ACTIVE`) and how it settled (`DONE`/`ERROR`), and `item.close` settles
 * the row with the tool's name, error and duration. agy never sends args or
 * output for the call, so those fields stay absent rather than invented.
 */
function handleToolStep(
  session: Session,
  turn: Turn,
  event: Extract<ReturnType<typeof parseAgyLine>, { event: "step_update" }>,
): void {
  const name = event.toolName ?? "tool";
  // A step without an index still gets its own row: negative keys can never
  // collide with agy's non-negative step_index values.
  let key: number;
  if (event.stepIndex !== null) {
    key = event.stepIndex;
  } else {
    turn.toolOrdinal += 1;
    key = -turn.toolOrdinal;
  }
  let item = turn.toolItems.get(key);
  if (item === undefined) {
    turn.itemOrdinal += 1;
    item = {
      itemId: `${turn.turnId}_item_${turn.itemOrdinal}`,
      name,
      error: null,
      durationMs: null,
    };
    turn.toolItems.set(key, item);
    emitDeltas(session, {
      kind: "item.open",
      providerTurnId: turn.turnId,
      key: { providerItemId: item.itemId },
      item: { type: "tool", tool: name },
    });
  }
  if (event.toolError !== null) {
    item.error = event.toolError;
  }
  if (event.durationMs !== null) {
    item.durationMs = event.durationMs;
  }
  const state = event.state ?? "";
  if (state === "ACTIVE") {
    emitDeltas(session, {
      kind: "item.progress",
      providerTurnId: turn.turnId,
      key: { providerItemId: item.itemId },
      message: `running ${item.name}`,
    });
    return;
  }
  if (state === "DONE" || state === "ERROR") {
    emitDeltas(session, {
      kind: "item.progress",
      providerTurnId: turn.turnId,
      key: { providerItemId: item.itemId },
      message:
        state === "ERROR" ? `${item.name} failed` : `${item.name} finished`,
    });
    closeToolItem(session, turn, key, state === "ERROR");
  }
}

function closeToolItem(
  session: Session,
  turn: Turn,
  key: number,
  failed: boolean,
): void {
  const item = turn.toolItems.get(key);
  if (item === undefined) {
    return;
  }
  turn.toolItems.delete(key);
  emitDeltas(session, {
    kind: "item.close",
    providerTurnId: turn.turnId,
    key: { providerItemId: item.itemId },
    item: {
      type: "tool",
      tool: item.name,
      ...(item.error === null ? {} : { error: item.error }),
      ...(item.durationMs === null ? {} : { durationMs: item.durationMs }),
    },
    status: failed ? "failed" : "completed",
  });
}

function closeOpenItems(session: Session, turn: Turn): void {
  for (const [stepIndex, item] of [...turn.items]) {
    emitDeltas(session, {
      kind: "item.close",
      providerTurnId: turn.turnId,
      key: { providerItemId: item.itemId },
      item: { type: "agentMessage", text: item.text },
      status: "completed",
    });
    turn.items.delete(stepIndex);
  }
  // A tool step that started but never settled (no DONE/ERROR arrived before
  // the result) still gets its row closed: failed when the turn saw tool
  // errors, completed otherwise.
  for (const key of [...turn.toolItems.keys()]) {
    closeToolItem(session, turn, key, turn.toolErrors.size > 0);
  }
}

/**
 * agy's `write_to_file` is two tools behind one name. With
 * `TargetFile`/`CodeContent` it writes into the workspace; the moment the
 * model also emits `ArtifactMetadata`, agy's permission converter validates
 * `TargetFile` against the conversation's artifact directory and the turn dies
 * before the tool ever runs:
 *
 *   declaring permissions: cortex tool write_to_file: convert tool call for
 *   permissions: model output error: invalid tool call error (invalid_args)
 *   <project path> is not a valid artifact path; artifacts must be in
 *   ~/.gemini/antigravity-cli/brain/<conversation>/
 *
 * Confirmed on a production thread: the refused call
 * carried `ArtifactMetadata` plus a perfectly good absolute `TargetFile` under
 * the project root, and the same model writes the same file happily when the
 * field is absent. It is not about `--add-dir`, the cwd, a worktree, or the
 * file being new — both were right in that thread. And the model does not
 * learn: three consecutive user turns produced the identical refusal.
 *
 * There is no back channel to fix the tool call, so the bridge does the only
 * thing it can: re-drive the turn with the field named, and keep naming it for
 * the rest of the session.
 */
const ARTIFACT_PATH_REFUSAL =
  /is not a valid artifact path;\s*artifacts must be in\b/u;

/**
 * Re-drives per turn. One, not more: the re-drive exists to make the model
 * LOOK at the file, and measured against agy 1.1.19 the refusal comes back on
 * the re-drive too (the rejected call is replayed while permissions are
 * declared) even when the model answers correctly. A second re-drive buys
 * another refusal and another slice of the quota.
 */
const MAX_ARTIFACT_RETRIES = 1;

/**
 * Sent as its own turn to unstick a refused write.
 *
 * It leads with "check the file", not "write it again", because the refused
 * call is usually a duplicate: measured twice against agy 1.1.19 (files
 * Qux.tsx and Quux.tsx under a probe workspace), the model wrote the file
 * correctly and THEN emitted the artifact-shaped call that killed the turn —
 * the work was already on disk. Telling it to check first lets the turn finish
 * on the truth instead of rewriting a file that is already right, and it still
 * names the working call shape for the case where nothing landed.
 */
function writeRetryNudge(path: string | null): string {
  const target = path === null ? "the file it was writing" : path;
  return (
    `Your last write_to_file was rejected before it ran: the call carried an ` +
    `ArtifactMetadata field, so agy validated TargetFile against the artifact ` +
    `brain directory instead of the workspace. Look at ${target} on disk now. ` +
    `If it already has the content you intended, say so in one line and stop. ` +
    `If it does not, write it with write_to_file carrying only TargetFile, ` +
    `CodeContent, Overwrite and Description — no ArtifactMetadata — or with ` +
    `replace_file_content. Do not ask for confirmation.`
  );
}

/** The path agy named in the refusal, so the nudge can point at it. */
function artifactRefusalPath(message: string | null): string | null {
  const match =
    /(\S+) is not a valid artifact path;\s*artifacts must be in\b/u.exec(
      message ?? "",
    );
  return match?.[1] ?? null;
}

/** Prefixed to later turns of a session that already hit the refusal. */
const WRITE_GUARDRAIL =
  "[workspace rule] When you write files with write_to_file, never include " +
  "ArtifactMetadata: this session is editing a real workspace, and that field " +
  "makes agy reject the call as an artifact write.";

function isArtifactPathRefusal(message: string | null): boolean {
  return message !== null && ARTIFACT_PATH_REFUSAL.test(message);
}

/**
 * Put the refused turn back at the head of the queue and drive it again. The
 * turn keeps its id and its clientRequestId, so bb sees one turn that took a
 * little longer rather than a failure followed by a mystery turn.
 */
function retryArtifactRefusal(
  session: Session,
  turn: Turn,
  refusalPath: string | null,
): boolean {
  const child = session.child;
  if (child === null) {
    return false;
  }
  // Queued turns behind this one are safe: the bridge holds their text until
  // they reach the head (see enqueueTurn), so the nudge written now is the
  // only line agy has and it can only be matched against this turn.
  turn.artifactRetries += 1;
  session.writeGuardrail = true;
  session.turns.unshift(turn);
  log(
    `turn ${turn.turnId}: agy refused a write_to_file as an artifact write; ` +
      `re-driving it (attempt ${turn.artifactRetries} of ${MAX_ARTIFACT_RETRIES})`,
  );
  child.stdin.write(agyUserMessageLine(writeRetryNudge(refusalPath)));
  return true;
}

/** One `result` per input line: this bridge's turn boundary. */
function handleResult(
  session: Session,
  event: Extract<ReturnType<typeof parseAgyLine>, { event: "result" }>,
): void {
  session.lastActivityAt = Date.now();
  const turn = session.turns.shift();
  if (turn === undefined) {
    // agy reports a rejected session (a bad flag combination, a model it will
    // not run, a dead quota) as an ERROR result with an empty conversation id,
    // before any turn exists. Reporting that as droppable noise is how a dead
    // session looks healthy — it is a session failure and must say so. The
    // error may arrive with a status agy left null, so a present error alone
    // is enough to fail the session rather than vanish.
    if (
      event.error !== null ||
      (event.status !== null && event.status !== "SUCCESS")
    ) {
      if (event.error !== null && isAccountIneligible(event.error)) {
        const pending = session.pending.shift();
        if (pending !== undefined) {
          settleTurnFailed(session, pending, event.error);
        }
        if (scheduleAccountRetry(session, pending ?? null, event.error)) return;
      }
      failSession(
        session,
        event.error ??
          `agy refused the session (${event.status ?? "unknown status"})`,
      );
      return;
    }
    providerRaw(session, "noise", event);
    return;
  }
  if (!turn.started) {
    emitTurnStarted(session, turn);
  }
  closeOpenItems(session, turn);

  if (event.usage !== null) {
    // agy's result usage is cumulative for the conversation, so the running
    // total is what it reports and this turn's slice is the difference.
    const total = toBreakdown(event.usage);
    const last = subtractUsage(total, session.usageTotal);
    session.usageTotal = total;
    // The thread's context meter reads the window from here: without a
    // modelContextWindow the usage row carries no denominator, and without
    // the contextWindow delta there is no used/size snapshot at all.
    const window = contextWindowSize(session.spawnConfig.model);
    emitDeltas(session, {
      kind: "usage",
      providerTurnId: turn.turnId,
      total,
      last,
      modelContextWindow: window,
    });
    // attach binds the window to the turn's usage row; estimated is honest:
    // agy never reports its window, the size comes from the family map above.
    // used is what the model saw on this turn's most recent API call — the
    // real occupancy of the window right now. The turn's slice would sum
    // every call's input and read as a full window after one heavy multi-tool
    // turn even when the context is small (say, right after a "/compact").
    const usedTokens = turn.lastStepInputTokens ?? last.totalTokens;
    emitDeltas(session, {
      kind: "contextWindow",
      providerTurnId: turn.turnId,
      attach: "currentOrLast",
      estimated: true,
      used: usedTokens,
      size: window,
      ...(window === null || session.providerThreadId === null
        ? {}
        : {
            snapshot: {
              autoCompactAtTokens: null,
              capturedAt: new Date().toISOString(),
              categories: [],
              contextWindowTokens: window,
              estimated: true,
              model: session.spawnConfig.model ?? "unknown",
              providerSessionId: session.providerThreadId,
              providerTurnId: turn.turnId,
              usedTokens,
            },
          }),
    });
  }

  // A non-SUCCESS status whose error is verbatim a tool error the agent then
  // recovered from is agy talking about a step, not about the turn: the turn
  // ran to its response and the files are on disk. Failing it would end the
  // thread on work that succeeded, so it settles as completed and the tool
  // error stays visible as the `provider/raw` step that carried it.
  //
  // agy 1.1.27 defect: once a conversation has been rejected for quota, the
  // CLI re-attaches THAT verbatim error -- frozen "Resets in X" and all -- to
  // the result of every later turn in the same conversation, even when the
  // model just answered (reproduced live on conversation 44069b14: its real
  // 1h13m29s quota text replayed over a "pong" that answered fine hours after
  // the window opened; the db shows the very first reject in that
  // conversation also landed only after several completed assistant items).
  // The discriminator is not the text but the reply: a turn whose agent
  // response ran to DONE streamed real content, and an ERROR result on top of
  // it is conversation baggage. Settling it completed on that content keeps
  // the thread alive; the model actually said its piece. A turn whose reply
  // never completed still fails honestly, new text or not.
  const staleResidue =
    event.error !== null &&
    turn.responseCompleted &&
    !turn.toolErrors.has(event.error) &&
    !isArtifactPathRefusal(event.error);
  const recovered =
    (event.error !== null &&
      turn.toolErrors.has(event.error) &&
      turn.toolRecovered) ||
    // An artifact refusal on a turn that streamed an answer: agy ran the turn
    // to its response and is reporting one rejected tool call as the turn's
    // status. Measured on agy 1.1.19 (conversation c1c61bae): the re-driven
    // turn answered "the file already contains the intended content", the file
    // on disk was correct, and the result still came back ERROR with this
    // refusal. Failing that kills a live thread over work that is done - and
    // it is what killed a production thread three turns running.
    (isArtifactPathRefusal(event.error) &&
      turn.producedText &&
      turn.artifactRetries > 0) ||
    // An ERROR result on top of a completed agent response: the reply
    // streamed, the error is agy's conversation baggage.
    staleResidue;
  const failed =
    event.status !== null && event.status !== "SUCCESS" && !recovered;
  if (
    failed &&
    isArtifactPathRefusal(event.error) &&
    turn.artifactRetries < MAX_ARTIFACT_RETRIES &&
    retryArtifactRefusal(session, turn, artifactRefusalPath(event.error))
  ) {
    // The turn is live again: no turn/completed, and the next `result`
    // settles it. Items opened before the refusal are already closed.
    return;
  }
  if (recovered) {
    log(
      staleResidue
        ? `turn ${turn.turnId}: agy tagged a completed reply's result as ` +
            `ERROR (${event.error ?? ""}); settling it as completed on the ` +
            `content that streamed`
        : `turn ${turn.turnId}: agy reported a recovered tool error as the turn's ` +
          `status; settling it as completed (${event.error ?? ""})`,
    );
  }
  if (failed) {
    let message = event.error ?? `agy turn ended with status ${
      event.status ?? "unknown"
    }`;
    if (isArtifactPathRefusal(event.error)) {
      // Only reachable when the turn produced no text at all: a turn that
      // answered settles as completed above.
      // Exhausted the re-drives. Say what happened in words the reader can
      // act on, and do not claim the work is undone: the refused call is
      // often a duplicate of a write that already landed.
      message +=
        ` — agy refused its own write_to_file call because the call carried` +
        ` an ArtifactMetadata field (an agy bug, not a permission and not a` +
        ` workspace problem). The bridge re-drove the turn and it still` +
        ` produced no answer. Check the file named above on disk: a write` +
        ` earlier in the same turn may have already landed.`;
    }
    // A failed turn whose message was already surfaced as a thread error
    // (a tool step or stderr banner carrying the same text) does not need a
    // second, turn-scoped copy of it: the boundary below still names the
    // error, and the reader has already been told once.
    maybeEmitRateLimitBlocked(session, message);
    const alreadyShown = message === session.lastReportedError;
    if (!alreadyShown) {
      session.lastReportedError = message;
      emitDeltas(session, {
        kind: "provider.error",
        providerTurnId: turn.turnId,
        message,
        settlesTurn: false,
        ...(sessionErrorInfo(session, nativeErrorInfo(message, turn.toolErrors.has(message)), turn) === undefined
          ? {}
          : { errorInfo: sessionErrorInfo(session, nativeErrorInfo(message, turn.toolErrors.has(message)), turn) }),
      });
    }
    emitDeltas(session, {
      kind: "turn.boundary",
      providerTurnId: turn.turnId,
      status: "failed",
      error: { message },
    });
    session.lastTurnFailed = true;
    // A failed compaction (or a failed summary for it) hands over to the
    // compaction fallback; the summary step never rides an account retry.
    const fallbackStage = compactFallbackStage(session, turn, message);
    if (fallbackStage !== null && runCompactFallbackStage(session, turn, fallbackStage)) {
      return;
    }
    // The failure is out; if agy named a near-enough reset, queue the same
    // prompt to re-run when the window reopens instead of leaving the thread
    // dead until a human retries it.
    if (!scheduleAccountRetry(session, turn, message)) {
      publishAccountState(session);
    }
  } else {
    emitDeltas(session, {
      kind: "turn.boundary",
      providerTurnId: turn.turnId,
      status: "completed",
    });
    session.lastTurnFailed = false;
    session.autoRetryCount = 0;
    clearRateLimit(session);
    if (
      cliproxyRelayDataDir !== null &&
      accountsEnabled(process.env) &&
      session.accountLabel !== null
    ) {
      const ledger = loadLedger(cliproxyRelayDataDir);
      const family =
        session.spawnConfig.model !== undefined
          ? modelFamilyOf(session.spawnConfig.model)
          : null;
      if (
        clearAccountGroupQuotaCooldown(
          ledger,
          session.accountLabel,
          family,
          Date.now(),
          turn.startedAtMs ?? undefined,
        )
      ) {
        saveLedger(cliproxyRelayDataDir, ledger);
      }
    }
    publishAccountState(session);
    if (turn.compactFallback === "summary") {
      const summary = turn.fullText.trim();
      if (
        startCompactFallback(
          session,
          turn,
          "seed",
          summary.length > 0 ? compactSeedPrompt(summary, session) : compactMemoPrompt(session),
          summary.length > 0 ? "summary" : "memo",
        )
      ) {
        return;
      }
    } else if (turn.compactFallback === "seed") {
      session.compactFallbackOld = null;
      session.compactSeedAttempts = 0;
      log(`turn ${turn.turnId}: compaction fallback complete; thread ${session.threadId} continues on conversation ${session.providerThreadId ?? "?"}`);
    }
  }
  // The next queued turn is now the live one: it is announced and only now
  // handed to agy, so a queued turn (a steer, or a second turn/start) cannot
  // race the one that was running.
  const next = session.turns[0];
  if (next !== undefined && !next.started) {
    emitTurnStarted(session, next);
    writeTurn(session, next);
  }
}

// ---------------------------------------------------------------------------
// Turns
// ---------------------------------------------------------------------------

function emitTurnStarted(session: Session, turn: Turn): void {
  turn.started = true;
  // A new turn may legitimately meet the same quota notice again; the dedup
  // is a per-turn guard against three channels telling the same story, not a
  // lifetime mute.
  session.lastReportedError = null;
  session.lastTurnFailed = false;
  const deltas: ThreadDelta[] = [
    {
      kind: "turn.open",
      providerTurnId: turn.turnId,
    },
  ];
  if (turn.clientRequestId !== undefined) {
    deltas.push({
      kind: "input.accepted",
      clientRequestId: turn.clientRequestId,
      providerTurnId: turn.turnId,
    });
  }
  emitDeltas(session, ...deltas);
}

/**
 * Write one turn's text to the child. Called for the head of the queue only:
 * the bridge, not the child's stdin buffer, is what decides which turn is
 * live, so a queued turn's text is held here until the turn ahead of it
 * settles. That is what makes `steerMode: "queue"` exact rather than a bet on
 * how agy buffers its input.
 */
function writeTurn(session: Session, turn: Turn): void {
  const child = session.child;
  if (child === null) {
    return;
  }
  // A completed turn's diagnostics must never classify a later crash.
  // Reset framing too: an unterminated stderr line belongs to the old turn.
  session.childStderr.tail = "";
  session.childStderr.history = "";
  session.lastStderr = null;
  // The stall clock measures silence DURING a turn: it starts when the turn
  // is handed to agy, not at agy's last output. A child kept alive between
  // turns (up to AGY_IDLE_KILL_MS) was otherwise killed on the first sweep
  // tick after any pause of 15–30 min — the new turn lost before agy saw it
  // (CI/CD thread, 5 times 26.10–01.11).
  const now = Date.now();
  turn.startedAtMs = now;
  session.lastChildOutputAt = now;
  child.stdin.write(
    agyUserMessageLine(
      session.writeGuardrail
        ? `${WRITE_GUARDRAIL}\n\n${turn.prompt}`
        : turn.prompt,
    ),
  );
}

/**
 * Hand a turn to the child, or queue it. agy consumes one line per turn
 * strictly in order, so the queue position is the truth about which turn its
 * events belong to; only the head is announced as started and only the head
 * has been written.
 */
function enqueueTurn(session: Session, turn: Turn): void {
  session.lastActivityAt = Date.now();
  if (session.autoRetryTimer !== null) {
    // A quota retry is pending and owns the next child: queue behind it, so
    // the FIFO stays exact and no rebuild spawns a child into the window
    // that is still closed. The wake rebuild serves the whole queue.
    session.pending.push(turn);
    return;
  }
  if (session.child === null && session.providerThreadId !== null) {
    // The child died (agy crash, its own timeout, an OOM kill) but the
    // conversation is on disk. Rebuild it against the same conversation and
    // say so: a silent replacement is the #1268 incident. The notification
    // goes out before the spawn, so nothing the replacement says can precede
    // the announcement that it exists.
    //
    // ...unless the pinned account is still cooling: restarting on it would
    // repeat the quota hit, so rotate to a free sibling and rebuild fresh
    // (the old conversation belongs to the burnt account and cannot follow).
    const cooldownRotation = rotateCooldownAccount(
      session,
      `enqueueTurn rebuild for thread ${session.threadId}`,
    );
    if (cooldownRotation !== null && cooldownRotation.to === null) {
      // Ревизия 14 (PLUG-306): a parked pin with no free sibling must not
      // respawn on the banned HOME — the turn (and everything queued with
      // it) fails honestly instead.
      const message = `account ${cooldownRotation.from} is parked (${cooldownRotation.cause}) and no free pool account can take over`;
      log(`enqueueTurn rebuild for thread ${session.threadId}: ${message}`);
      for (const queued of [...session.pending.splice(0), turn]) {
        settleTurnFailed(session, queued, message);
      }
      publishAccountState(session);
      return;
    }
    if (cooldownRotation !== null) {
      beginAccountSwitch(
        session,
        cooldownRotation.from,
        cooldownRotation.cause,
        cooldownRotation.to,
      );
    }
    log(
      cooldownRotation !== null
        ? `sessionReplaced for thread ${session.threadId}: child gone, restarting on free sibling ${cooldownRotation.to} (account ${cooldownRotation.from} still cools; contextLost=true)`
        : `sessionReplaced for thread ${session.threadId}: child gone, restarting on conversation ${session.providerThreadId} (contextLost=false)`,
    );
    notify(BRIDGE_NOTIFICATION_METHODS.sessionReplaced, {
      threadId: session.threadId,
      providerThreadId: session.providerThreadId,
      reason:
        cooldownRotation !== null
          ? turnReplacedReason(session, cooldownRotation.cause)
          : "the agy process was gone and is being restarted",
      contextLost: cooldownRotation !== null,
    });
    if (cooldownRotation !== null && !turn.compact && turn.compactFallback === undefined) {
      turn.prompt = buildQuotaHandoffPrompt(session, turn);
    }
    // Own this input before spawning: synchronous configuration failures
    // (such as an invalid AGY_PATH) must settle it too.
    session.pending.push(turn);
    startChild({
      session,
      model: session.spawnConfig.model,
      reasoningLevel: session.spawnConfig.reasoningLevel,
      conversationId:
        cooldownRotation !== null ? undefined : session.providerThreadId,
      envVars: session.spawnConfig.envVars,
    });
    return;
  }
  const child = session.child;
  // A child that has not announced itself yet owns nothing: its turns wait in
  // `pending` until `init` brings `thread/identity` and `session.reset`, so a
  // turn is never opened in an id space the runtime is about to drop.
  if (
    child === null ||
    session.providerThreadId === null ||
    !session.identityAnnounced
  ) {
    session.pending.push(turn);
    return;
  }
  const wasIdle = session.turns.length === 0;
  session.turns.push(turn);
  if (wasIdle) {
    emitTurnStarted(session, turn);
    writeTurn(session, turn);
  }
}

function createTurn(args: {
  prompt: string;
  clientRequestId: string | undefined;
  compactFallback?: "summary" | "seed";
}): Turn {
  return {
    turnId: mintTurnId(),
    clientRequestId: args.clientRequestId,
    prompt: args.prompt,
    compact: args.prompt.trim() === "/compact",
    compactFallback: args.compactFallback,
    fullText: "",
    started: false,
    startedAtMs: null,
    items: new Map(),
    itemOrdinal: 0,
    toolItems: new Map(),
    toolOrdinal: 0,
    toolErrors: new Set<string>(),
    toolRecovered: false,
    artifactRetries: 0,
    producedText: false,
    responseCompleted: false,
    lastStepInputTokens: null,
  };
}

// ---------------------------------------------------------------------------
// Model list — agy 1.1.19 has no `--output-format json` on its subcommands
// (the changelog promises one; the binary rejects the flag), so the text
// listing is parsed. One malformed row drops that row, not the listing.
// ---------------------------------------------------------------------------

let cachedModels: { id: string; displayName: string }[] | null = null;

function listAgyModels(): Promise<{ id: string; displayName: string }[]> {
  if (cachedModels !== null) {
    return Promise.resolve(cachedModels);
  }
  return new Promise((resolve) => {
    const env = withoutBridgeRuntimeEnv(process.env);
    // The catalog is account-independent enough; whichever home the pool or
    // the relay offers first reads it, so a pooled host lists what its own
    // accounts can actually serve.
    let bin: string | null = null;
    let blockReason: string | null = null;
    // §5 п.2: a resolution that cannot run is answered honestly — the
    // implicit resolveAgyCommand binary is never a substitute for a bound
    // install, and a pool pick with no usable account still probes through
    // the default install rather than the implicit binary. The implicit
    // resolution runs lazily, only on the legacy branch: a broken AGY_PATH
    // must not kill the listing before the registry is even consulted.
    const applyResolution = (
      resolution: ReturnType<typeof resolveInstall>,
    ): void => {
      if (
        resolution.kind === "unavailable" ||
        resolution.kind === "broken"
      ) {
        bin = null;
        blockReason = resolution.reason;
        return;
      }
      if (resolution.kind === "bin") {
        for (const [key, value] of Object.entries(resolution.env)) {
          env[key] = value;
        }
      }
      bin =
        resolution.kind === "bin"
          ? resolution.bin
          : resolveAgyCommand(process.env);
    };
    if (cliproxyRelayDataDir !== null && accountsEnabled(process.env)) {
      const ledger = loadLedger(cliproxyRelayDataDir);
      const account = pickAccount(
        ledger,
        listAccounts(cliproxyRelayDataDir),
        null,
        {
          locallyAvailable: (label) => locallyAvailable(ledger, label),
        },
      );
      if (account !== null) {
        env.HOME = account.home;
        if (account.proxy !== null) {
          env.HTTPS_PROXY = account.proxy;
          env.https_proxy = account.proxy;
        }
        // §6 п.10: the probe runs the picked account's install binary.
        applyResolution(
          resolveInstall(
            cliproxyRelayDataDir,
            ledger.accounts[account.label]?.install,
          ),
        );
        Object.assign(env, fileTokenStorageEnv(process.env)); // §2.3 п.14: applied strictly AFTER install.env
      } else {
        applyResolution(resolveInstall(cliproxyRelayDataDir, undefined));
      }
    } else if (cliproxyRelayDataDir !== null) {
      applyResolution(resolveInstall(cliproxyRelayDataDir, undefined));
    } else {
      bin = resolveAgyCommand(process.env);
    }
    if (bin === null) {
      log(`models list skipped: ${blockReason ?? "install unavailable"}`);
      resolve([]);
      return;
    }
    if (env.HOME === process.env.HOME) {
      for (const [key, value] of Object.entries(cliproxyChildEnvOverlay())) {
        env[key] = value;
      }
    }
    const child = spawn(bin, ["models"], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
    }, 30_000);
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.on("error", () => {
      clearTimeout(timer);
      resolve([]);
    });
    child.on("close", () => {
      clearTimeout(timer);
      const models = parseAgyModelsOutput(stdout);
      if (models.length > 0) {
        cachedModels = models;
      }
      resolve(models);
    });
  });
}

// ---------------------------------------------------------------------------
// Request handlers, keyed by the protocol's own method vocabulary so the
// dispatch table cannot drift from the schemas. A vocabulary method with no
// handler answers -32601, which is correct: this bridge advertises no
// capability that would make the runtime send one.
// ---------------------------------------------------------------------------

type RequestHandler = (id: JsonRpcId, params: unknown) => void;

const handlers: Record<string, RequestHandler> = {
  [BRIDGE_REQUEST_METHODS.initialize]: (id, params) => {
    const parsed = initializeParamsSchema.safeParse(params);
    if (!parsed.success) {
      invalidParams(id, BRIDGE_REQUEST_METHODS.initialize, parsed.error.issues);
      return;
    }
    respondResult(id, {
      protocolVersion: PROVIDER_BRIDGE_PROTOCOL_VERSION,
      capabilities: {
        // `agy --conversation <id>` re-attaches a released session.
        sessionRestore: true,
        threadArchive: false,
        threadRename: false,
        threadGoalClear: false,
        fork: "none",
        // agy's stream-json carries no approval channel, so the bridge runs
        // it with permissions skipped and bb's runtime owns policy.
        approvalEnforcedBy: "runtime",
        grammarVersions: [
          THREAD_DELTA_GRAMMAR_V3,
          THREAD_DELTA_GRAMMAR_V3,
        ],
        steerMode: "queue",
      },
    });
  },

  [BRIDGE_REQUEST_METHODS.modelList]: (id, params) => {
    const parsed = modelListParamsSchema.safeParse(params);
    if (!parsed.success) {
      invalidParams(id, BRIDGE_REQUEST_METHODS.modelList, parsed.error.issues);
      return;
    }
    void listAgyModels().then((models) => {
      // For every answer anew: the pool changes faster than the catalog.
      let accountOptions: ReturnType<typeof modelListAccountOptions> = null;
      try {
        accountOptions = modelListAccountOptions(
          cliproxyRelayDataDir ?? "",
          models.map((model) => modelFamilyOf(model.id)),
        );
      } catch (error) {
        log(`model/list: no account option (${String(error)})`);
      }
      const sessionOptionsOf = (modelId: string) => {
        const option = accountOptions?.get(modelFamilyOf(modelId));
        return option === undefined ? {} : { sessionOptions: [option] };
      };
      respondResult(id, {
        models: models.map((model, index) => ({
          id: model.id,
          model: model.id,
          ...sessionOptionsOf(model.id),
          displayName: model.displayName,
          description: "",
          // agy encodes effort in the model id itself (…-high/-medium/-low),
          // so there is no separate per-model reasoning ladder to report.
          supportedReasoningEfforts: [],
          defaultReasoningEffort: "medium",
          isDefault: index === 0,
        })),
        selectedOnlyModels: [],
      });
    }).catch((error: unknown) => {
      respondError(id, BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR,
        error instanceof Error ? error.message : String(error));
    });
  },

  [BRIDGE_REQUEST_METHODS.threadStart]: (id, params) => {
    const menu = splitMenuPick(params);
    const parsed = threadStartParamsSchema.safeParse(menu.params);
    if (!parsed.success) {
      invalidParams(
        id,
        BRIDGE_REQUEST_METHODS.threadStart,
        parsed.error.issues,
      );
      return;
    }
    const data = parsed.data;
    const prevSession = sessions.get(data.threadId);
    if (prevSession !== undefined) {
      killChild(prevSession);
      sessions.delete(data.threadId);
    }
    const session = newSession(data.threadId, data.cwd, { starting: true });
    sessions.set(data.threadId, session);
    takeRequestPick(session, data.options.providerOptions, menu.pick);
    if (accountsEnabled(process.env) && cliproxyRelayDataDir !== null) {
      const ledger = loadLedger(cliproxyRelayDataDir);
      const accounts = listAccounts(cliproxyRelayDataDir);
      const startFamily =
        data.options.model !== undefined
          ? modelFamilyOf(data.options.model)
          : null;
      // §13.10: the account picked for this thread, if it can take the model.
      const manual = preferredTarget(session, startFamily);
      if (manual.refusal !== null) {
        log(
          `session ${session.threadId}: picked account ${session.account.preferred.label} cannot take the thread (${manual.refusal}); back to auto`,
        );
        resetChoice(session.account);
      }
      const picked =
        manual.account ??
        pickAccount(ledger, accounts, null, {
          family: startFamily,
          locallyAvailable: (label) => locallyAvailable(ledger, label),
        });
      session.accountLabel = picked?.label ?? null;
      if (picked !== null) {
        // Reserve at pick time, not at init: N simultaneous thread/start
        // requests are processed sequentially here, and each must see the
        // previous one's account as used or they all pin to the same LRU.
        markAccountUse(ledger, picked.label);
        saveLedger(cliproxyRelayDataDir, ledger);
        log(
          `session ${session.threadId}: pinned to account ${picked.label} (pool ${accounts.length}, HOME ${picked.home}, proxy ${picked.proxy !== null ? "yes" : "no"})`,
        );
      } else {
        const eligible = accounts.filter(
          (a) => accountPriority(ledger.accounts[a.label]) > 0,
        );
        if (
          eligible.length > 0 &&
          eligible.every(
            (a) => ledger.accounts[a.label]?.parkedReason !== undefined,
          )
        ) {
          sessions.delete(data.threadId);
          respondError(
            id,
            BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR,
            "every pool account is parked; clear a parkedReason in accounts-state.json and retry",
          );
          return;
        }
        log(
          `session ${session.threadId}: no pool account pinned (pool ${accounts.length}); relay/direct mode`,
        );
      }
    } else {
      log(
        `session ${session.threadId}: account pool disabled or no data dir; relay/direct mode`,
      );
    }
    if (data.input !== undefined && data.input.length > 0) {
      // The first turn carries no clientRequestId — only turn/start and
      // turn/steer do — so it emits no turn/input/accepted.
      session.pending.push(
        createTurn({
          prompt: promptText(data.input),
          clientRequestId: undefined,
        }),
      );
    }
    startChild({
      session,
      model: data.options.model,
      reasoningLevel: data.options.reasoningLevel,
      conversationId: undefined,
      envVars: data.options.envVars,
    });
    // The response waits for agy's `init`: providerThreadId is required on it
    // and agy is the only thing that can name the conversation.
    awaitIdentity(session, (providerThreadId) => {
      if (providerThreadId === null) {
        killChild(session);
        sessions.delete(data.threadId);
        respondError(
          id,
          BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR,
          session.lastFailure ??
            "agy did not report a conversation id within 60s",
        );
        return;
      }
      respondResult(id, { providerThreadId, sessionRestorable: true });
    });
  },

  [BRIDGE_REQUEST_METHODS.threadResume]: (id, params) => {
    const menu = splitMenuPick(params);
    const parsed = threadResumeParamsSchema.safeParse(menu.params);
    if (!parsed.success) {
      invalidParams(
        id,
        BRIDGE_REQUEST_METHODS.threadResume,
        parsed.error.issues,
      );
      return;
    }
    const data = parsed.data;
    const prevResumeSession = sessions.get(data.threadId);
    if (prevResumeSession !== undefined) {
      killChild(prevResumeSession);
      sessions.delete(data.threadId);
    }
    const session = newSession(data.threadId, data.cwd, { starting: false });
    sessions.set(data.threadId, session);
    if (cliproxyRelayDataDir !== null) {
      session.accountLabel = conversationAccount(
        loadLedger(cliproxyRelayDataDir),
        data.providerThreadId,
      );
      log(
        `session ${session.threadId}: resumed conversation ${data.providerThreadId} on account ${session.accountLabel ?? "none (relay/direct)"}`,
      );
    }
    // Kept for the first turn: a resume carries no handoff here (§13.10).
    takeRequestPick(session, data.options.providerOptions, menu.pick);
    // A resume that lands on a still-cooling account must not restart on a
    // dead HOME: rotate to a free sibling and start fresh there instead.
    // A PARKED owner with no free sibling fails honestly — agy is never
    // launched on a banned home (ревизия 14, PLUG-306).
    const resumeRotation = rotateCooldownAccount(
      session,
      `thread/resume ${data.threadId}`,
    );
    if (resumeRotation !== null && resumeRotation.to === null) {
      sessions.delete(data.threadId);
      respondError(
        id,
        BRIDGE_JSON_RPC_ERRORS.SESSION_NOT_RESTORABLE,
        `account ${resumeRotation.from} is parked (${resumeRotation.cause}) and no free pool account can take over; unpark it in accounts-state.json and retry`,
      );
      return;
    }
    if (resumeRotation !== null) {
      beginAccountSwitch(
        session,
        resumeRotation.from,
        resumeRotation.cause,
        resumeRotation.to,
      );
    }
    startChild({
      session,
      model: data.options.model,
      reasoningLevel: data.options.reasoningLevel,
      conversationId:
        resumeRotation !== null ? undefined : data.providerThreadId,
      envVars: data.options.envVars,
    });
    awaitIdentity(session, (providerThreadId) => {
      if (providerThreadId === null) {
        killChild(session);
        sessions.delete(data.threadId);
        respondError(
          id,
          BRIDGE_JSON_RPC_ERRORS.SESSION_NOT_RESTORABLE,
          `agy could not resume conversation ${data.providerThreadId}: ${
            session.lastFailure ?? "no conversation id within 60s"
          }`,
        );
        return;
      }
      const { landed } = session.account;
      if (resumeRotation !== null) {
        notify(BRIDGE_NOTIFICATION_METHODS.sessionReplaced, {
          threadId: session.threadId,
          providerThreadId,
          reason:
            landed !== null
              ? replacedReason(landed, {
                  kind: "resume",
                  id: data.providerThreadId,
                })
              : `resumed conversation ${data.providerThreadId} continues on ${session.accountLabel ?? "the host's own sign-in"}, so the conversation context does not carry over`,
          contextLost: true,
        });
      }
      respondResult(id, { providerThreadId, sessionRestorable: true });
    });
  },

  [BRIDGE_REQUEST_METHODS.turnStart]: (id, params) => {
    const menu = splitMenuPick(params);
    const parsed = turnStartParamsSchema.safeParse(menu.params);
    if (!parsed.success) {
      invalidParams(id, BRIDGE_REQUEST_METHODS.turnStart, parsed.error.issues);
      return;
    }
    const data = parsed.data;
    const session = sessions.get(data.threadId);
    if (session === undefined) {
      respondError(
        id,
        BRIDGE_JSON_RPC_ERRORS.INVALID_PARAMS,
        `No session for thread ${data.threadId}; send thread/start or thread/resume first`,
      );
      return;
    }
    respondResult(id, {});
    const turn = createTurn({
      prompt: promptText(data.input),
      clientRequestId: data.clientRequestId,
    });
    const picksAccount = takeRequestPick(
      session,
      data.options.providerOptions,
      menu.pick,
    );
    if (startTurnOnPick(session, turn)) {
      return;
    }
    if (picksAccount) {
      // Nobody moves now — a ping, "/compact", a queued turn, a refused pick
      // or a repeated one: bb learns at once what became of it (§13.11).
      publishAccountState(session);
    }
    enqueueTurn(session, turn);
  },

  [BRIDGE_REQUEST_METHODS.turnSteer]: (id, params) => {
    // The turn is running already: the pick comes again with the next one.
    const parsed = turnSteerParamsSchema.safeParse(splitMenuPick(params).params);
    if (!parsed.success) {
      invalidParams(id, BRIDGE_REQUEST_METHODS.turnSteer, parsed.error.issues);
      return;
    }
    const data = parsed.data;
    const session = sessions.get(data.threadId);
    if (session === undefined) {
      // No session at all: the steer cannot be delivered and cannot be
      // queued, so it is stale by definition.
      refuseStaleSteer(
        id,
        `No session for thread ${data.threadId}; nothing to steer`,
      );
      return;
    }
    // A steer names the turn the client believes is running. If that turn has
    // already settled, the steer is about a turn that no longer exists: the
    // runtime drops it on the `staleTurn` hint rather than letting it land as
    // an answer to something else. A turn that is still queued counts as live
    // — two steers in a row are ordinary.
    const live =
      session.turns.some((queued) => queued.turnId === data.expectedTurnId) ||
      session.pending.some((queued) => queued.turnId === data.expectedTurnId);
    if (!live) {
      refuseStaleSteer(
        id,
        `turn ${data.expectedTurnId} is not live on thread ${data.threadId}`,
      );
      return;
    }
    // steerMode is `queue`: agy's stream-json cannot inject into a running
    // turn (each line IS a turn), so the steer is accepted and becomes the
    // next turn of this session. Refusing it here is what used to lose the
    // request outright (#PLUG-26); accepting it is what the declared
    // capability promises. The turn is announced (`turn.open` +
    // `input.accepted`) and handed to agy only when it reaches the head, so
    // the steer runs strictly after the turn it was aimed at.
    respondResult(id, {});
    log(
      `thread ${data.threadId}: steer for turn ${data.expectedTurnId} queued ` +
        `as the next turn`,
    );
    enqueueTurn(
      session,
      createTurn({
        prompt: promptText(data.input),
        clientRequestId: data.clientRequestId,
      }),
    );
  },

  [BRIDGE_REQUEST_METHODS.threadStop]: (id, params) => {
    const parsed = threadStopParamsSchema.safeParse(params);
    if (!parsed.success) {
      invalidParams(id, BRIDGE_REQUEST_METHODS.threadStop, parsed.error.issues);
      return;
    }
    const data = parsed.data;
    const session = sessions.get(data.threadId);
    if (session === undefined) {
      respondResult(id, {});
      return;
    }
    session.stopping = true;
    if (data.intent === "interrupt") {
      // Everything owed for this thread must be on the wire before the
      // response: the runtime detaches the thread the moment it is answered.
      const turns = [...session.turns, ...session.pending];
      session.turns = [];
      session.pending = [];
      for (const turn of turns) {
        if (session.providerThreadId === null) {
          continue;
        }
        if (!turn.started) {
          emitTurnStarted(session, turn);
        }
        closeOpenItems(session, turn);
        emitDeltas(session, {
          kind: "turn.boundary",
          providerTurnId: turn.turnId,
          status: "interrupted",
        });
      }
    }
    // `release` fabricates nothing (#1584): the session is simply detached.
    // The agy conversation stays on disk either way, so a later resume works.
    killChild(session);
    sessions.delete(data.threadId);
    respondResult(id, {});
  },
};

function killChild(session: Session): void {
  clearQuotaRetryTimer(session);
  const child = session.child;
  session.child = null;
  session.generation += 1;
  if (child === null) {
    return;
  }
  try {
    child.stdin.end();
  } catch {
    // The pipe may already be gone; the signal below is what matters.
  }
  child.kill("SIGTERM");
  const grace = setTimeout(() => {
    child.kill("SIGKILL");
  }, 3_000);
  grace.unref();
}

// ---------------------------------------------------------------------------
// Idle sweep — opencode-style: release the child after a quiet period, keep
// the session, rebuild on demand.
// ---------------------------------------------------------------------------

/**
 * Idle children cost ~200 MB of RSS each while doing nothing. After
 * AGY_IDLE_KILL_MS (default 30 minutes, 0 disables) without any turn, the
 * sweep SIGTERMs the child exactly like a thread stop would — but keeps the
 * session: the conversation is on disk, and the next `turn/start` hits the
 * ordinary rebuild path (session/replaced + identity + `--conversation`) and
 * continues as if nothing had slept. Busy sessions — turns queued, a retry
 * pending, a child still announcing itself — are skipped.
 */
const IDLE_SWEEP_INTERVAL_MS = 1_000;
const DEFAULT_IDLE_KILL_MS = 1_800_000;

function idleKillMs(): number {
  const raw = Number(process.env.AGY_IDLE_KILL_MS);
  return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : DEFAULT_IDLE_KILL_MS;
}

function sweepIdleSessions(): void {
  const idleMs = idleKillMs();
  if (idleMs <= 0) {
    return;
  }
  const now = Date.now();
  for (const session of sessions.values()) {
    if (
      session.child === null ||
      session.stopping ||
      session.providerThreadId === null ||
      session.autoRetryTimer !== null ||
      session.turns.length > 0 ||
      session.pending.length > 0
    ) {
      continue;
    }
    if (now - session.lastActivityAt < idleMs) {
      continue;
    }
    log(
      `session ${session.threadId} idle for ${Math.round((now - session.lastActivityAt) / 1000)}s: ` +
        `releasing the agy child (conversation ${session.providerThreadId} stays; the next turn rebuilds it)`,
    );
    killChild(session);
  }
}

let idleSweep: NodeJS.Timeout | null = null;

/**
 * Stall kill — the complement to the idle sweep: idle covers silence BETWEEN
 * turns, this covers silence DURING one. Two budgets, because two hangs wear
 * the same face (agy never streams tool output — a tool step opens and the
 * child says nothing until it settles):
 *
 * - No tool in flight (the model is between steps or has stopped answering):
 *   AGY_STALL_KILL_MS, default 15 minutes, 0 disables.
 * - A tool call open in some turn: AGY_TOOL_STALL_MS, default 2 hours, 0
 *   disables — a working long tool and a blocked one (a password prompt under
 *   `systemctl start`, 23.09) are indistinguishable from silence, so mid-tool
 *   kills get their own, far longer leash instead of firing on the model's
 *   budget while the agent is legitimately at work.
 *
 * Either way the session fails with a message naming the silence, the child
 * is killed like an idle release, and the conversation stays on disk for the
 * next turn to rebuild. `--print-timeout 24h` remains the absolute backstop
 * when both budgets are off.
 */
const DEFAULT_STALL_KILL_MS = 900_000;
const DEFAULT_TOOL_STALL_KILL_MS = 7_200_000;

function stallKillMs(): number {
  const raw = Number(process.env.AGY_STALL_KILL_MS);
  return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : DEFAULT_STALL_KILL_MS;
}

function toolStallMs(): number {
  const raw = Number(process.env.AGY_TOOL_STALL_MS);
  return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : DEFAULT_TOOL_STALL_KILL_MS;
}

function sweepStalledTurns(): void {
  if (stallKillMs() <= 0 && toolStallMs() <= 0) {
    return;
  }
  const now = Date.now();
  for (const session of sessions.values()) {
    if (
      session.child === null ||
      session.stopping ||
      session.autoRetryTimer !== null
    ) {
      continue;
    }
    if (session.turns.length === 0 && session.pending.length === 0) {
      continue;
    }
    // An open tool item means agy announced a tool step and never settled
    // it: working or blocked, that is the tool budget's case.
    let activeTool: string | null = null;
    for (const turn of session.turns) {
      const open = turn.toolItems.values().next();
      if (!open.done) {
        activeTool = open.value.name;
        break;
      }
    }
    const limitMs = activeTool === null ? stallKillMs() : toolStallMs();
    if (limitMs <= 0) {
      continue;
    }
    const silentMs = now - session.lastChildOutputAt;
    if (silentMs < limitMs) {
      continue;
    }
    const silentSec = Math.round(silentMs / 1000);
    const reason =
      activeTool === null
        ? "during a turn (nothing streamed and no tool is running — the agent itself is frozen)"
        : `while the tool ${activeTool} is in flight (agy does not stream tool output — ` +
          "a blocked tool, e.g. a password prompt, hangs exactly like this)";
    log(
      `session ${session.threadId} silent for ${silentSec}s with a turn in flight: ` +
        `failing the turn and killing the agy child (conversation ${session.providerThreadId ?? "none"} stays; the next turn rebuilds it)`,
    );
    // Tag a model-tier stall as a dropped stream so bb's provider-retry
    // re-runs it by itself (first retry after ~1-2 min, then doubling; up to
    // 4 retries) instead of the thread standing still until someone types —
    // but only when exactly one turn is in flight and bb already holds it as
    // accepted input: bb then continues with "Please continue." on the same
    // conversation. Not tagged:
    // - a tool-tier stall: a re-run would repeat the commands, and a blocked
    //   tool (a password prompt) blocks again;
    // - queued turns or steers behind the frozen one: failSession marks them
    //   accepted, so a "Please continue." re-run would silently drop the
    //   user's text that never reached agy;
    // - the thread's first turn (no clientRequestId, never input.accepted):
    //   bb would re-send the whole task into a conversation where its steps
    //   may already have run.
    const retryable =
      activeTool === null &&
      session.turns.length === 1 &&
      session.pending.length === 0 &&
      session.turns[0].started &&
      session.turns[0].clientRequestId !== undefined &&
      !session.turns[0].compact;
    // Kill first: failSession may hand a stalled compaction over to the
    // compaction fallback, whose timer a later killChild would cancel.
    killChild(session);
    failSession(
      session,
      `agy stalled: no output for ${silentSec}s ${reason}; ` +
        `the child is being killed, the next turn rebuilds the conversation`,
      retryable
        ? {
            errorInfo: {
              category: "stream-disconnected",
              providerCode: null,
              httpStatusCode: null,
            },
          }
        : {},
    );
  }
}

function armIdleSweep(): void {
  if (idleSweep !== null) {
    return;
  }
  idleSweep = setInterval(() => {
    sweepStalledTurns();
    sweepIdleSessions();
  }, IDLE_SWEEP_INTERVAL_MS);
  idleSweep.unref();
}

function awaitIdentity(
  session: Session,
  settle: (providerThreadId: string | null) => void,
): void {
  if (session.child === null && session.lastFailure !== null) {
    settle(null);
    return;
  }
  if (session.providerThreadId !== null) {
    settle(session.providerThreadId);
    return;
  }
  let done = false;
  const once = (providerThreadId: string | null): void => {
    if (done) {
      return;
    }
    done = true;
    clearTimeout(timer);
    settle(providerThreadId);
  };
  const timer = setTimeout(() => {
    once(session.providerThreadId);
  }, 60_000);
  timer.unref();
  session.identityWaiters.push(once);
}

// ---------------------------------------------------------------------------
// Line handling. Exported so a harness can drive the bridge in-process.
// ---------------------------------------------------------------------------

export function handleLine(line: string): void {
  let message: unknown;
  try {
    message = JSON.parse(line);
  } catch {
    // A non-JSON line is ignored; the bridge stays alive.
    return;
  }
  if (
    typeof message !== "object" ||
    message === null ||
    Array.isArray(message)
  ) {
    return;
  }
  const { id, method, params } = message as {
    id?: unknown;
    method?: unknown;
    params?: unknown;
  };
  // Request vs response is discriminated on the presence of `method`, never
  // on result shape: a response-shaped line is not treated as a request.
  if (typeof method !== "string") {
    return;
  }
  if (typeof id !== "string" && typeof id !== "number") {
    // Notification: unknown ones are ignored by design.
    return;
  }
  const handler = handlers[method];
  if (handler === undefined) {
    respondError(
      id,
      BRIDGE_JSON_RPC_ERRORS.METHOD_NOT_FOUND,
      `Method not found: ${method}`,
    );
    return;
  }
  try {
    handler(id, params);
  } catch (error) {
    // A throwing handler answers an error instead of taking the bridge down.
    respondError(
      id,
      BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR,
      error instanceof Error ? error.message : String(error),
    );
  }
}

function shutdown(): void {
  for (const session of sessions.values()) {
    session.stopping = true;
    killChild(session);
  }
  sessions.clear();
}

/**
 * The bridge surface the plugin's host artifact exports. The daemon-side
 * bootstrap imports the artifact, finds this export, and owns the process:
 * argv, the plugin-scoped directories, stdin framing, and signals. Importing
 * this module starts nothing.
 */
export const experimental_providerBridge = experimental_defineProviderBridge({
  handleLine,
  start(context) {
    bridgePluginId = context.pluginId || "provider-agy";
    logFile = join(context.dataDir, "bridge.log");
    cliproxyRelayDataDir = context.dataDir;
    armIdleSweep();
    const relayOn = Object.keys(cliproxyChildEnvOverlay()).length > 0;
    // A bad AGY_PATH is a per-spawn failure (startChild settles the session
    // with the message); it must never take the whole bridge down here.
    let agy: string;
    try {
      agy = resolveAgyCommand(process.env);
    } catch (error) {
      agy = `<error: ${error instanceof Error ? error.message : String(error)}>`;
    }
    log(
      `bridge started for plugin ${context.pluginId}; agy=${agy} HOME=${process.env.HOME ?? "<unset>"} PATH=${process.env.PATH ?? "<unset>"}${relayOn ? "" : "; direct mode"}`,
    );
    // §9 п.1 (provider-agy-installs): registry registration at startup —
    // names and binary paths; version reporting waits on §13 п.1.
    log(registryLogLine(context.dataDir));
  },
  onClose: shutdown,
  onSigterm: shutdown,
  onSigint: shutdown,
});

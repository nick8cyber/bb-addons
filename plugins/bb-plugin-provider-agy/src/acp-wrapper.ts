/**
 * The `agy` ACP transport: `experimental_providerBridge` wrapped around the
 * SDK's `experimental_acpProviderBridge` (generic ACP bridge). The generic
 * bridge owns the ACP wire — initialize, session/new|load, session/prompt,
 * session/update translation, permissions, steer. This wrapper owns
 * everything proprietary the spec keeps on our side:
 *
 *   - account pool via `--gemini-dir <account-home>/.gemini` injected into
 *     each session's acpLaunchSpec (the only isolation flag; HOME untouched),
 *     proxy via launch env, sticky owner through accounts-state.json;
 *   - quota/eligibility rotation: the prompt error is suppressed so the
 *     daemon's turn stays open, a sibling session is synthesized
 *     (thread/start → sessionReplaced → handoff turn), and the queue of
 *     turns lives here because the generic queue does not survive a prompt
 *     failure;
 *   - usage per turn: the stdio shim (src/acp-shim.mjs) sniffs the
 *     session/prompt response on the private pipe into a side-channel file;
 *   - compaction fallback (ADR-0003), ArtifactMetadata guardrail+nudge,
 *     pending interaction resolution on session release, model list with
 *     effort mapping, permission-mode → session/set_mode via the shim.
 *
 * Boundary interception is bidirectional: inbound lines are rewritten and
 * delegated through `acpBridge.handleLine`, outbound lines are intercepted
 * by patching `process.stdout.write` (the SDK resolves it per call, so a
 * patch installed before the first write sees every byte the bridge emits).
 */
import { experimental_acpProviderBridge as acpBridge } from "@get-bb/plugin-sdk/provider-bridge/acp";
import { ACP_SHIM_SOURCE_B64 } from "./acp-shim-source.js";
import { randomBytes, randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ACCOUNT_MODELS_TTL_MS,
  COLD_PROBE_SPACING_MS,
  COOLDOWN_LIFT_PROBE_MIN_INTERVAL_MS,
  GLOBAL_PROBE_SPACING_MS,
  TOS_DISABLED_COOLDOWN_UNTIL_MS,
  accountByLabel,
  accountModelState,
  accountPriority,
  accountsDir,
  accountsEnabled,
  conversationAccount,
  checkIneligibleBreaker,
  clearAccountGroupQuotaCooldown,
  effectiveCooldownUntilMs,
  getLastGlobalProbeAtMs,
  soonestCooldownEndMs,
  hasVerificationRequest,
  ineligibleCooldownMs,
  ineligibleStderrBlock,
  isAccountIneligible,
  isAgentInterruptedMessage,
  isAgentLicenseMessage,
  isAgentQuotaMessage,
  isAgentValidationMessage,
  isAgentMarkerCandidate,
  isAuthDead,
  isAuthRefreshNetworkError,
  isLicenseRefusal,
  isModelRefusal,
  isProbeParkingLimitReached,
  isProbeStateBackedOff,
  isProbeStateInFlight,
  isQuotaCooldownOnly,
  isTosDisabled,
  isValidationRequired,
  listAccounts,
  loadAccountModels,
  loadLedger,
  markAccountCooldown,
  markAccountIneligible,
  markAccountModelUnsupported,
  markAccountObservedParked,
  markAccountQuotaCooldown,
  markAccountUse,
  pickAccount,
  recentAgyAuthNetworkError,
  reconcileAccountQuotaCooldown,
  recordAccountModelProbeHeldRefusal,
  recordAccountModelProbeParked,
  recordAccountModelProbeSuccess,
  recordAccountModelProbeUnrecognizedFailure,
  rememberConversation,
  rollbackAccountModelProbeClaim,
  saveLedger,
  setAccountModelsWarnLogger,
  syncObservedParkedAccounts,
  tryClaimAccountModelProbe,
  type AccountHome,
  type AccountLedgerEntry,
  type AccountModelCatalog,
  type AccountsLedger,
  type ProbeClaimKind,
  type ProbeClaimSnapshot,
} from "./accounts.js";
import {
  ACCOUNT_OPTION_ID,
  ACCOUNT_STATE_KIND,
  SESSION_OPTIONS_KIND,
  accountSwitchCause,
  menuPickOf,
  withoutMenuPick,
} from "./account-status-contract.js";
import {
  type AccountTrack,
  type WireSessionOption,
  beginSwitch,
  checkPreferredAccount,
  forgetThreadAccountRecord,
  landSwitch,
  modelListAccountOptions,
  newAccountTrack,
  nextSessionOptions,
  recordAccountState,
  replacedReason,
  resetChoice,
  syncChoice,
  takeMenuPick,
  watchPreserveWait,
  withSwitchPrefix,
} from "./account-status-host.js";
import {
  ARTIFACT_PATH_REFUSAL,
  COMPACT_SEED_MAX_ATTEMPTS,
  DEFAULT_QUOTA_COOLDOWN_MS,
  HANDOFF_STREAMED_TEXT_CAP,
  HANDOFF_TAG,
  MAX_ARTIFACT_RETRIES,
  PROTECTED_CHILD_ENV,
  QUOTA_RETRY_JITTER_MS,
  WRITE_GUARDRAIL,
  ZERO_USAGE,
  acpUsageToBreakdown,
  artifactRefusalPath,
  buildQuotaHandoffPrompt,
  classifyError,
  compactFallbackEnabled,
  compactMemoPrompt,
  compactSeedPrompt,
  compactSummaryPrompt,
  contextWindowSize,
  formatShortDuration,
  isKeepalivePrompt,
  nativeErrorInfo,
  preserveContextMaxWaitMs,
  quotaResetAtMs,
  quotaRetryMaxAttempts,
  quotaRetryMaxWaitMs,
  resolveCliproxyRelay,
  writeRetryNudge,
  type AcpUsage,
  type TokenBreakdown,
} from "./recovery.js";
import {
  fileTokenStorageEnv,
  parseAgyModelsOutput,
  parseAgyUsageQuota,
  resolveAgyCommand,
} from "./agy-cli.js";
import {
  INSTALL_NAME_RE,
  installsRegistry,
  registryLogLine,
  resolveInstall,
  type InstallResolution,
} from "./installs.js";
import {
  ORPHAN_STOP_TIMEOUT_MS,
  type OrphanThresholds,
  hasFreshTranscript,
  listCommandIds,
  nudgePrompt,
  nudgeWarning,
  orphanCheckPeriodMs,
  orphanVerdict,
  readOrphanThresholds,
  steerResponseAction,
  stopWarning,
} from "./orphan-watchdog.js";

type JsonRpcId = string | number;
interface ProviderBridgeContext {
  pluginId: string;
  dataDir: string;
  tempDir: string;
}

// ---------------------------------------------------------------------------
// Parallel installs (provider-agy-installs): the registry at
// <dataDir>/agy-installs.json binds each account's `install` field to a
// binary — strictly, no substitution (§5).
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

/**
 * The §5 п.2 availability gate for pickAccount and the catalog paths: an
 * account whose install cannot run here is out, exactly like a parked one.
 * With no registry and no bindings this predicate costs one stat and
 * always passes — the no-registry path stays byte-identical.
 */
function locallyAvailable(ledger: AccountsLedger, label: string): boolean {
  if (dataDir === "") {
    return true;
  }
  const entry = Object.hasOwn(ledger.accounts, label)
    ? ledger.accounts[label]
    : undefined;
  const resolution = resolveInstall(dataDir, entry?.install);
  if (
    resolution.kind === "unavailable" ||
    resolution.kind === "broken"
  ) {
    noteInstallUnavailable(label, resolution.reason);
    return false;
  }
  return true;
}

/**
 * The install a session's binary comes from. `undefined` install means the
 * registry default (or the implicit resolveAgyCommand without a registry).
 */
function sessionInstall(session: WSession): InstallResolution {
  if (dataDir === "") {
    return { kind: "legacy" };
  }
  const install =
    session.accountLabel !== null
      ? (() => {
          const accounts = loadLedger(dataDir).accounts;
          return Object.hasOwn(accounts, session.accountLabel as string)
            ? accounts[session.accountLabel as string]?.install
            : undefined;
        })()
      : undefined;
  return resolveInstall(dataDir, install);
}

/**
 * The install name a journal line names (§9 п.2): the account's binding
 * when it is a valid name, else the registry default — or null outside
 * registry mode, where lines keep their old shape byte-for-byte.
 */
function installNameFor(label: string | null): string | null {
  if (dataDir === "") {
    return null;
  }
  const state = installsRegistry(dataDir);
  if (state.kind !== "ok") {
    return null;
  }
  if (label !== null) {
    const accounts = loadLedger(dataDir).accounts;
    const raw = Object.hasOwn(accounts, label)
      ? accounts[label]?.install
      : undefined;
    if (typeof raw === "string" && INSTALL_NAME_RE.test(raw)) {
      return raw;
    }
  }
  return state.registry.default;
}

// ---------------------------------------------------------------------------
// Plumbing
// ---------------------------------------------------------------------------

let dataDir = "";
let logFile = "";
/** Prefix of the `extension.state` kind; the daemon passes it to start(). */
let bridgePluginId = "provider-agy";

function log(message: string): void {
  if (logFile === "") {
    return;
  }
  try {
    appendFileSync(logFile, `${new Date().toISOString()} ${message}\n`);
  } catch {
    // Diagnostics must never take the bridge down.
  }
}

// process.stdout.write is the bridge's only outbound channel. The SDK binds
// `(line) => process.stdout.write(line)` so this patch sees every line the
// generic bridge emits; lines we do not suppress go to `rawWrite`.
type WriteFn = (
  chunk: string | Uint8Array,
  encoding?: BufferEncoding | ((err?: Error | null) => void),
  callback?: (err?: Error | null) => void,
) => boolean;

let rawWrite: WriteFn = process.stdout.write.bind(process.stdout) as WriteFn;
let outBuffer = "";
let patched = false;

function patchStdout(): void {
  if (patched) {
    return;
  }
  patched = true;
  rawWrite = process.stdout.write.bind(process.stdout) as WriteFn;
  process.stdout.write = function patchedWrite(
    chunk: string | Uint8Array,
    encoding?: BufferEncoding | ((err?: Error | null) => void),
    callback?: (err?: Error | null) => void,
  ): boolean {
    const cb = typeof encoding === "function" ? encoding : callback;
    try {
      outBuffer += typeof chunk === "string" ? chunk : chunk.toString();
      for (;;) {
        const nl = outBuffer.indexOf("\n");
        if (nl === -1) {
          break;
        }
        const line = outBuffer.slice(0, nl);
        outBuffer = outBuffer.slice(nl + 1);
        if (line.trim().length > 0) {
          interceptOutbound(line);
        }
      }
    } catch (error) {
      log(`outbound interceptor failed open: ${String(error)}`);
    }
    cb?.();
    return true;
  } as typeof process.stdout.write;
}

/** Write one message the daemon is meant to see (passthrough + synthesized). */
function writeOutbound(message: Record<string, unknown>): void {
  rawWrite(`${JSON.stringify(message)}\n`);
}

/**
 * Daemon-visible terminal answers captured for wrapper-driven requests: an
 * internal id registered here still runs the WHOLE normal handler (pool
 * picks, retries, sibling transforms — only the final response is diverted
 * to the waiter instead of the wire). The unknown-session restore
 * (PLUG-310) re-drives the daemon's own thread/resume end-to-end this way.
 */
const internalAnswers = new Map<
  JsonRpcId,
  (ok: boolean, result: unknown, error: unknown) => void
>();

function sendResult(id: JsonRpcId, result: unknown): void {
  const sink = internalAnswers.get(id);
  if (sink !== undefined) {
    internalAnswers.delete(id);
    sink(true, result, undefined);
    return;
  }
  replayedInits.delete(id);
  writeOutbound({ jsonrpc: "2.0", id, result });
}

function sendError(id: JsonRpcId, code: number, message: string): void {
  const sink = internalAnswers.get(id);
  if (sink !== undefined) {
    internalAnswers.delete(id);
    sink(false, undefined, { code, message });
    return;
  }
  writeOutbound({ jsonrpc: "2.0", id, error: { code, message } });
  failTurnsBehindReplayedInit(id, message);
}

function sendNotification(method: string, params: Record<string, unknown>): void {
  log(`emit ${method} threadId=${String(params.threadId ?? "")}`);
  if (method === "session/replaced") {
    noteSessionReplaced(params.threadId);
  }
  writeOutbound({ jsonrpc: "2.0", method, params });
}

function emitDeltas(threadId: string, ...deltas: Record<string, unknown>[]): void {
  if (deltas.length === 0) {
    return;
  }
  sendNotification("thread/delta", { threadId, deltas });
}

/**
 * The env keys acp-shim.mjs reads at startup (it exits 2 when REAL_BIN is
 * absent). Kept in sync with src/acp-shim.mjs's prologue.
 */
const REQUIRED_SHIM_ENV = [
  "AGY_SHIM_REAL_BIN",
  "AGY_SHIM_EVENTS",
  "AGY_SHIM_CONTROL",
  "AGY_SHIM_THREAD_ID",
  "AGY_SHIM_NONCE",
  "AGY_SHIM_SET_MODE",
] as const;

/**
 * PLUG-310 belt: a request must NEVER carry our shim spec without its
 * AGY_SHIM_* env — the bridge merges launchSpec.env into the child env at
 * spawn AND at every reconcile-driven rebuild, so an env-less spec makes
 * the shim exit 2 ("AGY_SHIM_REAL_BIN is not set"). A spec on a known
 * session is topped up from session.launchEnv; an env-less spec on an
 * unknown thread gets a minimal synthesized set so the shim at least runs
 * (its events are ignored — the nonce is not ours).
 */
function completeShimLaunchEnv(message: Record<string, unknown>): void {
  const params = optionsRecord(message.params);
  const options = optionsRecord(params.options);
  const providerOptions = optionsRecord(options.providerOptions);
  const spec = providerOptions.acpLaunchSpec;
  if (typeof spec !== "object" || spec === null || Array.isArray(spec)) {
    return;
  }
  const rec = spec as Record<string, unknown>;
  // Only OUR shim spec — a static/foreign spec (command "agy" from the
  // server's bridgeOptions) stays untouched.
  if (rec.command !== process.execPath) {
    return;
  }
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(optionsRecord(rec.env))) {
    if (typeof v === "string") {
      env[k] = v;
    }
  }
  if (
    REQUIRED_SHIM_ENV.every((k) => typeof env[k] === "string") &&
    env.AGY_SHIM_REAL_BIN !== "" &&
    env.AGY_SHIM_THREAD_ID !== ""
  ) {
    return;
  }
  const session =
    typeof params.threadId === "string"
      ? sessions.get(params.threadId)
      : undefined;
  if (session !== undefined && Object.keys(session.launchEnv).length > 0) {
    rec.env = { ...env, ...session.launchEnv };
  } else {
    // §6 п.2 (provider-agy-installs): the defensive fill answers the
    // binary the thread's account is bound to — for a known account with
    // an unavailable install that is "" (an honest launch failure), never
    // a silent default substitution. An unknown thread resolves through
    // the registry default, not the implicit binary.
    const realBin = (() => {
      const r =
        dataDir === ""
          ? ({ kind: "legacy" } as InstallResolution)
          : session === undefined
            ? resolveInstall(dataDir, undefined)
            : sessionInstall(session);
      return r.kind === "bin"
        ? r.bin
        : r.kind === "legacy"
          ? resolveAgyCommand(process.env)
          : "";
    })();
    const fill: Record<string, string> = {
      AGY_SHIM_REAL_BIN: realBin,
      AGY_SHIM_EVENTS: dataDir !== "" ? eventsFilePath() : "",
      AGY_SHIM_CONTROL: "",
      AGY_SHIM_THREAD_ID:
        typeof params.threadId === "string" ? params.threadId : "",
      AGY_SHIM_NONCE: "",
      AGY_SHIM_SET_MODE: "",
    };
    const merged: Record<string, string> = {
      ...shimRuntimeEnv(),
      ...fill,
      ...env,
    };
    for (const k of REQUIRED_SHIM_ENV) {
      if (typeof merged[k] !== "string") {
        merged[k] = fill[k];
      }
    }
    if (merged.AGY_SHIM_REAL_BIN === "") {
      merged.AGY_SHIM_REAL_BIN = fill.AGY_SHIM_REAL_BIN;
    }
    if (merged.AGY_SHIM_THREAD_ID === "") {
      merged.AGY_SHIM_THREAD_ID = fill.AGY_SHIM_THREAD_ID;
    }
    rec.env = merged;
  }
  log(
    `thread ${String(params.threadId ?? "?")}: ${String(message.method)} carried a shim launch spec without AGY_SHIM_* — completed defensively`,
  );
}

function feedLine(message: Record<string, unknown>): void {
  completeShimLaunchEnv(message);
  acpBridge.handleLine(JSON.stringify(message));
}

function optionsRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

// ---------------------------------------------------------------------------
// Shim side channel (dataDir/acp-shim/events.ndjson, appended by every shim)
// ---------------------------------------------------------------------------

let eventsFd: number | null = null;
let eventsOffset = 0;
let eventsTail = "";

/**
 * PLUG-373: the side-channel drain also runs on this interval, not only at
 * the top of an intercepted outbound line — an early shim death emits no
 * outbound traffic, so without a timer its events sat unread forever.
 */
const SHIM_EVENTS_DRAIN_MS = 1_000;
let eventsDrainTimer: NodeJS.Timeout | null = null;

function shimDir(): string {
  return join(dataDir, "acp-shim");
}

function eventsFilePath(): string {
  return join(shimDir(), "events.ndjson");
}

function ensureShimDir(): void {
  try {
    mkdirSync(shimDir(), { recursive: true });
  } catch {
    // The first spawn fails anyway if the data dir is unusable.
  }
}

interface ShimEvent {
  nonce: string | null;
  threadId: string | null;
  t: string;
  method?: string;
  sessionId?: string | null;
  childPid?: number | null;
  usage?: AcpUsage | null;
  toolCalls?: number;
  error?: { code: number | null; message: string } | null;
  text?: string;
  reason?: string;
  exit?: number | null;
  spawnError?: string | null;
  stderr?: string | null;
  mode?: string;
  ok?: boolean;
}

/**
 * Read everything the shims appended since the last drain. Called at the top
 * of every intercepted outbound line: the shim writes its event BEFORE it
 * relays the line that produced it, so an event is always visible here
 * before the boundary traffic it can trigger.
 */
function drainShimEvents(): void {
  if (dataDir === "") {
    return;
  }
  try {
    if (eventsFd === null) {
      const file = eventsFilePath();
      if (!existsSync(file)) {
        return;
      }
      eventsFd = openSync(file, "r");
      eventsOffset = 0;
    }
    // Cheap size probe first — the 1s timer calls this mostly to find
    // nothing, so skip the 1 MiB alloc when the file hasn't grown.
    let size = fstatSync(eventsFd).size;
    if (size < eventsOffset) {
      eventsOffset = 0;
      eventsTail = "";
    }
    if (size <= eventsOffset) {
      return;
    }
    const buf = Buffer.alloc(1 << 20);
    for (let iter = 0; iter < 16 && eventsOffset < size; iter += 1) {
      const read = readSync(eventsFd, buf, 0, buf.length, eventsOffset);
      if (read <= 0) {
        break;
      }
      eventsOffset += read;
      eventsTail += buf.subarray(0, read).toString("utf8");
      size = fstatSync(eventsFd).size;
    }
    for (;;) {
      const nl = eventsTail.indexOf("\n");
      if (nl === -1) {
        break;
      }
      const line = eventsTail.slice(0, nl);
      eventsTail = eventsTail.slice(nl + 1);
      if (line.trim().length === 0) {
        continue;
      }
      try {
        handleShimEvent(JSON.parse(line) as ShimEvent);
      } catch (error) {
        log(`shim event dropped: ${String(error)}`);
      }
    }
  } catch (error) {
    log(`shim events drain failed: ${String(error)}`);
  }
}

function handleShimEvent(event: ShimEvent): void {
  const threadId = event.threadId;
  if (threadId === null) {
    return;
  }
  const session = sessions.get(threadId);
  if (session === undefined || session.nonce !== event.nonce) {
    return; // stale shim of a released construction
  }
  switch (event.t) {
    case "prompt-result": {
      if (
        typeof event.childPid === "number" &&
        Number.isInteger(event.childPid) &&
        event.childPid > 0
      ) {
        session.lastChildPid = event.childPid;
      }
      if (event.error) {
        const message = event.error.message;
        log(
          `shim: session/prompt error on thread ${threadId}: ${message.slice(0, 200)}`,
        );
        session.armedError = { message, atMs: Date.now(), handled: false };
      }
      if (event.usage) {
        emitUsage(session, event.usage, event.toolCalls ?? 0);
      }
      return;
    }
    case "session-init-error": {
      if (
        typeof event.childPid === "number" &&
        Number.isInteger(event.childPid) &&
        event.childPid > 0
      ) {
        session.lastChildPid = event.childPid;
      }
      if (event.error?.message) {
        log(
          `shim: ${event.method ?? "session/init"} error on thread ${threadId}: ${event.error.message.slice(0, 200)}`,
        );
      }
      return;
    }
    case "tool-refusal": {
      const text = event.text ?? "";
      if (
        session.bridgeTurnBusy &&
        !session.rotating &&
        session.compact === null &&
        ARTIFACT_PATH_REFUSAL.test(text) &&
        session.artifactRetries < MAX_ARTIFACT_RETRIES &&
        !session.artifactNudgeQueued
      ) {
        session.artifactNudgeQueued = true;
        session.artifactRetries += 1;
        const path = artifactRefusalPath(text);
        log(
          `thread ${threadId}: artifact-path refusal seen by shim; queuing write retry nudge`,
        );
        session.queue.unshift({
          kind: "internal",
          tag: "artifact-nudge",
          input: [{ type: "text", text: writeRetryNudge(path) }],
          suppressOpen: false,
          suppressAccepted: true,
          onSettled: null,
        });
        drainQueue(session);
      }
      return;
    }
    case "shim-shutdown": {
      onShimShutdown(session, event);
      return;
    }
    case "set-mode-result": {
      if (event.ok === false) {
        const mode = event.mode ?? "?";
        const reason = event.reason ?? "error";
        const detail =
          typeof event.error?.message === "string" &&
          event.error.message.length > 0
            ? `: ${event.error.message.slice(0, 200)}`
            : "";
        log(
          `shim: session/set_mode failed on thread ${threadId} (mode=${mode}, reason=${reason})${detail}`,
        );
      }
      return;
    }
    default:
      return;
  }
}

/**
 * The shim is down. Orderly reasons (stdin-eof, signals, parent-death) are
 * the §12.1 lifecycle — journal only. A child that died on its own
 * (child-close, no-real-bin — a failed spawn also arrives as child-close
 * carrying spawnError) before the session init resolved is the PLUG-373
 * blind spot. In practice the generic bridge always answers the pending
 * request on shim exit — its answer carries the child's stderr and drives
 * the refusal classification (park / sibling retry). So the pending gets a
 * grace window (EARLY_EXIT_GRACE_MS): a bridge answer inside it wins and is
 * classified normally; only an expiry synthesizes -32000, itself run
 * through the same classification so a refusal in the stderr tail still
 * parks the account. A late duplicate bridge answer is swallowed via
 * PendingDaemonSession.synthesized.
 */
function onShimShutdown(session: WSession, event: ShimEvent): void {
  const reason = event.reason ?? "?";
  const stderrText =
    typeof event.stderr === "string" ? event.stderr.trim() : "";
  const exitText =
    event.exit !== null && event.exit !== undefined
      ? ` exit=${event.exit}`
      : "";
  const spawnErrorText =
    typeof event.spawnError === "string" && event.spawnError !== ""
      ? ` spawnError=${event.spawnError}`
      : "";
  log(
    `shim down on thread ${session.threadId}: ${reason}${exitText}${spawnErrorText}` +
      `${stderrText !== "" ? ` — ${stderrText.slice(0, 300)}` : ""}` +
      `${stderrFileHint(session, reason)}`,
  );
  if (reason !== "child-close" && reason !== "no-real-bin") {
    return;
  }
  const detail =
    spawnErrorText !== ""
      ? ` (${event.spawnError as string})`
      : stderrText !== ""
        ? `: ${stderrText.slice(-400)}`
        : "";
  const message = `agy exited before the session was ready${exitText !== "" ? ` (${reason}${exitText})` : ` (${reason})`}${detail}`;
  for (const [reqId, pending] of pendingDaemonSessions) {
    if (
      pending.session !== session ||
      pending.synthesized === true ||
      pending.earlyExit !== undefined
    ) {
      continue;
    }
    const timer = setTimeout(() => {
      settleEarlyExitAnswer(reqId);
    }, EARLY_EXIT_GRACE_MS);
    timer.unref?.();
    pending.earlyExit = { timer, message };
    log(
      `thread ${session.threadId}: ${pending.kind} id=${String(reqId)} open after shim ${reason}${exitText} — ${EARLY_EXIT_GRACE_MS}ms grace for the bridge's own answer`,
    );
  }
}

/**
 * Grace window elapsed with no bridge answer: synthesize the -32000, but
 * run its text through the same refusal classification as a real response
 * — a VALIDATION_REQUIRED/ToS/eligibility/model-refusal in the captured
 * stderr still parks or rotates the account instead of failing blind.
 */
function settleEarlyExitAnswer(reqId: JsonRpcId): void {
  const pending = pendingDaemonSessions.get(reqId);
  if (pending === undefined || pending.synthesized === true) {
    return;
  }
  const message =
    pending.earlyExit?.message ?? "agy exited before the session was ready";
  pending.earlyExit = undefined;
  pending.synthesized = true;
  const { session } = pending;
  if (
    session.accountLabel !== null &&
    session.model !== undefined &&
    dataDir !== "" &&
    !isLicenseRefusal(message) &&
    isModelRefusal(message)
  ) {
    retryDaemonSession(reqId, pending, {});
    return;
  }
  if (!isLicenseRefusal(message) && isAuthDead(message)) {
    const netErr = sessionAuthRefreshNetworkError(session, message);
    if (netErr !== null) {
      settleOfflineSessionInit(reqId, pending, undefined, netErr);
      return;
    }
  }
  const parkedCause =
    session.accountLabel !== null && dataDir !== ""
      ? internalRefusalCauseOf(message, session)
      : null;
  if (parkedCause !== null) {
    retryDaemonSessionParked(reqId, pending, parkedCause, message);
    return;
  }
  const finalEarlyMsg =
    session.accountLabel === null &&
    !isLicenseRefusal(message) &&
    isAuthDead(message)
      ? formatHonestAuthDeadMessage(session, null)
      : message;
  log(
    `thread ${session.threadId}: ${pending.kind} id=${String(reqId)} answered with early-exit error after grace (no bridge answer)`,
  );
  sendError(reqId, -32000, finalEarlyMsg);
}

/** Point the journal at the file the shim just died writing to. */
function stderrFileHint(session: WSession, reason: string): string {
  // Orderly exits deleted their own file — the hint would point at nothing.
  if (reason === "stdin-eof" || reason.startsWith("sig-")) {
    return "";
  }
  return session.nonce !== ""
    ? ` [stderr: acp-shim/stderr-${session.threadId}-${session.nonce}.log]`
    : "";
}

function emitUsage(session: WSession, usage: AcpUsage, toolCalls = 0): void {
  const last = acpUsageToBreakdown(usage);
  const total: TokenBreakdown = {
    totalTokens: session.usageTotal.totalTokens + last.totalTokens,
    inputTokens: session.usageTotal.inputTokens + last.inputTokens,
    cachedInputTokens:
      session.usageTotal.cachedInputTokens + last.cachedInputTokens,
    outputTokens: session.usageTotal.outputTokens + last.outputTokens,
    reasoningOutputTokens:
      session.usageTotal.reasoningOutputTokens + last.reasoningOutputTokens,
  };
  session.usageTotal = total;
  const window = contextWindowSize(session.model);
  emitDeltas(session.threadId, {
    kind: "usage",
    total,
    last,
    modelContextWindow: window,
  });
  // The thread's context meter needs a contextWindow delta, not just the
  // usage row — without it bb shows "Context usage is not available yet".
  // agy's result.usage aggregates EVERY model call of the turn: each call
  // re-reads ~the whole cached prefix, so input+cachedRead of a multi-step
  // turn is N× the real window (a 15-call turn read "3m / 1m"). Estimate the
  // live edge as per-call average input + the turn's generated tokens:
  // used ≈ (input + cachedRead)/steps + output + thought. Model calls that
  // carry no tool_call (summarization, steering) are not in `steps`, so an
  // edge turn can overshoot the window — cap it: >100% of the window is
  // impossible by definition and renders as a saturated "100" meter.
  const steps = 1 + Math.max(0, toolCalls);
  const rawUsed = Math.round(
    ((usage.inputTokens ?? 0) + (usage.cachedReadTokens ?? 0)) / steps +
      (usage.outputTokens ?? 0) +
      (usage.thoughtTokens ?? 0),
  );
  const usedTokens = window === null ? rawUsed : Math.min(rawUsed, window);
  emitDeltas(session.threadId, {
    kind: "contextWindow",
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
            model: session.model ?? "unknown",
            providerSessionId: session.providerThreadId,
            providerTurnId: null,
            usedTokens,
          },
        }),
  });
}

// ---------------------------------------------------------------------------
// Session state
// ---------------------------------------------------------------------------

interface ArmedError {
  message: string;
  atMs: number;
  handled: boolean;
}

/**
 * Why the automaton replaced the session's account. "model" is the §2.3
 * in-flight refusal or model switch: not quota, so nothing is cooled —
 * the family is marked unsupported for the account instead. "tos-disabled"
 * is permanent parking until a manual unpark. "manual" is the account the
 * user picked in the composer, "manual-fallback" the move off a pick that
 * did not start (§13.10).
 */
type RotationCause =
  | "quota"
  | "ineligible"
  | "auth-dead"
  | "tos-disabled"
  | "validation-required"
  | "model"
  | "manual"
  | "manual-fallback";

interface QueuedDaemonTurn {
  kind: "daemon";
  requestId: JsonRpcId;
  params: Record<string, unknown>;
  /** True when turn/steer already answered requestId on receipt. */
  alreadyAcked?: boolean;
}

interface QueuedInternalTurn {
  kind: "internal";
  tag:
    | "handoff"
    | "same-session-replay"
    | "compact-summary"
    | "compact-seed"
    | "artifact-nudge";
  input: { type: string; text: string }[];
  /** The daemon's turn is still open: hide this turn's open boundary. */
  suppressOpen: boolean;
  suppressAccepted: boolean;
  /** A daemon turn consumed by this replay: owed accepted+result now. */
  consumeRequestId?: JsonRpcId;
  consumeClientRequestId?: string;
  onSettled:
    | ((
        session: WSession,
        status: string,
        boundary?: Record<string, unknown>,
      ) => void)
    | null;
}

type QueuedTurn = QueuedDaemonTurn | QueuedInternalTurn;

interface CompactFallback {
  stage: "summary" | "seed" | "restore";
  summaryBuf: string;
  collecting: boolean;
  seedAttempts: number;
  oldProviderThreadId: string | null;
  seedPromptText: string;
  /** A fresh conversation is being opened: announce it once it exists. */
  replacedNoticeDue: boolean;
}

/** Prefix for temporary providerThreadId returned by a deferred thread/start (§2.3 п.20). */
const DEFERRED_THREAD_ID_PREFIX = "agy-deferred-";

interface WSession {
  threadId: string;
  cwd: string;
  providerThreadId: string | null;
  accountLabel: string | null;
  /** Construction nonce: the env that tells this session's shim apart. */
  nonce: string;
  controlFile: string;
  launchSpec: Record<string, unknown>;
  launchEnv: Record<string, string>;
  /** options.envVars after PROTECTED filtering at construction. */
  envVars: Record<string, string>;
  baseOptions: Record<string, unknown>;
  baseParams: Record<string, unknown>;
  declaredMode: string | null;
  agyMode: string | null;
  model: string | undefined;
  reasoningLevel: string | undefined;
  rotating: boolean;
  /** Waiting out a short quota window in-place on the sticky session. */
  waitingSameSession: boolean;
  /** True once this session has prior conversation history worth preserving. */
  hasConversationHistory: boolean;
  /** Session is being rebuilt from a thread record (unknown-session
   * restore): every queued turn waits until the resume resolves. */
  restoring: boolean;
  /** Session is reconciling a quota cooldown via `agy -p /usage`. */
  quotaProbing: boolean;
  /** Daemon thread/start or thread/resume id awaiting async pre-bridge probes. */
  pendingInitId: JsonRpcId | null;
  rotationCause: RotationCause | null;
  armedError: ArmedError | null;
  waitTimer: NodeJS.Timeout | null;
  waitUntilMs: number;
  queue: QueuedTurn[];
  /** A prompt is open inside the generic bridge (seen turn.open). */
  bridgeTurnBusy: boolean;
  /** The daemon's turn is open from its point of view. */
  daemonTurnOpen: boolean;
  suppressOpenNext: boolean;
  suppressAcceptedNext: boolean;
  /** Swallow the next `error` notification for this thread. */
  suppressErrorNotify: boolean;
  /** The prompt text of the currently open / last delegated turn. */
  lastTurnPrompt: string | null;
  /** Client request id of an open turn whose prompt has not yet been handed to `agy`. */
  unacceptedClientRequestId: string | null;
  /** Client request id awaiting the SDK bridge's `input.accepted` after `session/prompt` is sent. */
  pendingAcceptedClientRequestId: string | null;
  /** Wall-clock ms when `drainQueue` handed the active turn's prompt to `agy`. */
  turnStartedAtMs: number | null;
  /** The daemon turn a cooldown-triggered rotation replays as handoff. */
  pendingConsume: QueuedDaemonTurn | null;
  settledInternal: QueuedInternalTurn["onSettled"];
  recentAssistantText: string;
  usageTotal: TokenBreakdown;
  rateLimitsBlocked: boolean;
  artifactRetries: number;
  artifactNudgeQueued: boolean;
  compactInFlight: boolean;
  compact: CompactFallback | null;
  needsHandoff: boolean;
  autoRetryCount: number;
  stopped: boolean;
  /** §2.3 п.11: a VALIDATION_REQUIRED answer surfaced as agent text — the
   * turn must not deliver it, its boundary becomes a parking+rotation. */
  validationRefusal: boolean;
  /** §2.3 п.13: the swallowed "⚠ Individual quota reached…" text, or null. */
  quotaRefusalText: string | null;
  /** §2.3 п.11 (ревизия 13.1): text of the CURRENT agent message — the
   * strict marker match runs only against this, never against the
   * cross-turn recentAssistantText tail. */
  agentMessageText: string;
  /** §2.3 п.10: families this session already moved once for — a second
   * refusal for the same family fails honestly instead of chaining. */
  modelRefusalMoved: Set<string>;
  /** §2.3 п.13 (ревизия 18): candidate buffer holding agentMessage deltas while matching prefix/marker */
  candidateBuffer: Record<string, unknown>[];
  /** §2.3 п.13 (ревизия 18): held item.textClose event awaiting turn.boundary confirmation */
  heldTextClose: Record<string, unknown> | null;
  /** §2.3 п.13 (ревизия 18): effective resetsAtMs for rateLimitsBlocked */
  blockedResetsAtMs: number | null;
  /** §2.3 п.13 (ревизия 18): unblock timer for direct/relay mode rateLimitsBlocked */
  unblockTimer: NodeJS.Timeout | null;
  /** §2.3 п.13 (ревизия 18): true if at least one agentMessage text delta has been sent to client in current segment */
  streamedAgentMessage: boolean;
  /** §2.3 п.15 (ревизия 19): true if agy interrupted stream message was suppressed and continuation is pending */
  interruptedPending: boolean;
  /** Resolved `--gemini-dir` for the current launch (or ~/.gemini in direct mode). */
  geminiDir: string | null;
  /** Last spawned `agy acp` child PID reported by the shim for exact log correlation. */
  lastChildPid: number | null;
  /** Non-null when a daemon `thread/resume` hit an offline OAuth refresh error and deferred turn classification until `turn/start` arrives. */
  offlineResumeError: string | null;
  /** §2.3 п.20 (ревизия 38, PLUG-622): session deferred on a cooled pool without spawning `agy acp`; launched lazily on the first runnable turn. */
  deferredLaunch: { kind: "start" | "resume"; accountLabel: string } | null;
  /** §13: the shown account, its last switch and the manual pick. */
  account: AccountTrack;
  /** §13.11: the SDK bridge's own `bb/session-options`, ours aside; null —
   * this conversation has sent none. */
  innerSessionOptions: WireSessionOption[] | null;
  /** They changed and the thread has not seen it yet. */
  innerSessionOptionsDue: boolean;
  /** §13.10: watches for "don't wait" while `waitTimer` is armed. */
  waitWatch: NodeJS.Timeout | null;
  /** §14.2: last sign of life of the open turn. */
  lastTurnActivityAtMs: number;
  openCommandIds: Set<string>;
  /** Open tool calls that are not commands: item id → tool name. */
  openToolCallIds: Map<string, string>;
  /** Commands this turn was already reminded of. A cancelled prompt closes
   * them on the wire while their processes may well live on. */
  suspectCommandIds: Set<string>;
  /** §14.5: the reminder the agent has not answered yet. */
  orphanNudge: {
    clientRequestId: string;
    sentAtMs: number;
    /** When the bridge handed the reminder to the agent. */
    acceptedAtMs: number | null;
    graceFromMs: number;
  } | null;
  /** The user's steers the bridge took but has not handed to the agent. */
  unacceptedSteers: UnacceptedSteer[];
  /** §14.6: the turn is being stopped, the thread's requests are held. */
  orphanStop: boolean;
  /** §14.4: an unreadable `brain/` is journaled once per session. */
  brainErrorLogged: boolean;
}

interface UnacceptedSteer {
  requestId: JsonRpcId;
  /** As the daemon sent them, before `rewriteOptions`. */
  params: Record<string, unknown>;
  /** The daemon already has the `result` for `requestId`. */
  alreadyAcked: boolean;
}

const sessions = new Map<string, WSession>();
const stoppingSessions = new Map<string, WSession>();

function newSession(
  threadId: string,
  cwd: string,
  options: { starting?: boolean } = {},
): WSession {
  return {
    threadId,
    cwd,
    providerThreadId: null,
    accountLabel: null,
    nonce: "",
    controlFile: "",
    launchSpec: {},
    launchEnv: {},
    envVars: {},
    baseOptions: {},
    baseParams: {},
    declaredMode: null,
    agyMode: null,
    model: undefined,
    reasoningLevel: undefined,
    rotating: false,
    waitingSameSession: false,
    hasConversationHistory: false,
    restoring: false,
    quotaProbing: false,
    pendingInitId: null,
    rotationCause: null,
    armedError: null,
    waitTimer: null,
    waitUntilMs: 0,
    queue: [],
    bridgeTurnBusy: false,
    daemonTurnOpen: false,
    suppressOpenNext: false,
    suppressAcceptedNext: false,
    suppressErrorNotify: false,
    lastTurnPrompt: null,
    unacceptedClientRequestId: null,
    pendingAcceptedClientRequestId: null,
    turnStartedAtMs: null,
    pendingConsume: null,
    settledInternal: null,
    recentAssistantText: "",
    usageTotal: { ...ZERO_USAGE },
    rateLimitsBlocked: false,
    artifactRetries: 0,
    artifactNudgeQueued: false,
    compactInFlight: false,
    compact: null,
    needsHandoff: false,
    autoRetryCount: 0,
    stopped: false,
    validationRefusal: false,
    quotaRefusalText: null,
    agentMessageText: "",
    modelRefusalMoved: new Set<string>(),
    candidateBuffer: [],
    heldTextClose: null,
    blockedResetsAtMs: null,
    unblockTimer: null,
    streamedAgentMessage: false,
    interruptedPending: false,
    geminiDir: null,
    lastChildPid: null,
    offlineResumeError: null,
    deferredLaunch: null,
    account: newAccountTrack({ starting: options.starting === true }),
    innerSessionOptions: null,
    innerSessionOptionsDue: false,
    waitWatch: null,
    lastTurnActivityAtMs: Date.now(),
    openCommandIds: new Set<string>(),
    openToolCallIds: new Map<string, string>(),
    suspectCommandIds: new Set<string>(),
    orphanNudge: null,
    unacceptedSteers: [],
    orphanStop: false,
    brainErrorLogged: false,
  };
}

// ---------------------------------------------------------------------------
// Account visibility and the manual pick (§13)
// ---------------------------------------------------------------------------

/**
 * Show the thread which account it is on. One separate `thread/delta` after
 * whatever caused the change — never inside the §2.3 п.19 quota packet, and
 * never before the session's `thread/identity` line is out.
 */
function publishAccountState(session: WSession): void {
  if (session.stopped || sessions.get(session.threadId) !== session) {
    return;
  }
  const state = recordAccountState(
    {
      dataDir,
      threadId: session.threadId,
      track: session.account,
      accountLabel: session.accountLabel,
      relay: session.launchEnv.GEMINI_API_KEY !== undefined,
      model: session.model ?? null,
      waiting: session.waitTimer !== null,
      deferred: session.deferredLaunch !== null,
      blockedUntilMs: session.rateLimitsBlocked
        ? session.blockedResetsAtMs
        : null,
    },
    { emit: true },
  );
  if (state !== null) {
    emitDeltas(session.threadId, {
      kind: "extension.state",
      extensionKind: `${bridgePluginId}/${ACCOUNT_STATE_KIND}`,
      payload: state,
    });
  }
  publishSessionOptions(session);
}

/**
 * §13.11: the `account` option of the model menu, merged with the SDK
 * bridge's own options — bb keeps only the last state of a kind.
 */
function publishSessionOptions(session: WSession): void {
  session.innerSessionOptionsDue = false;
  for (const options of nextSessionOptions({
    dataDir,
    track: session.account,
    inner: session.innerSessionOptions,
  })) {
    emitDeltas(session.threadId, {
      kind: "extension.state",
      extensionKind: SESSION_OPTIONS_KIND,
      payload: { options },
    });
  }
}

/** Has the thread seen this session's state, and is that state settled? */
function accountStateSettled(session: WSession): boolean {
  return (
    session.account.lastSentKey !== null &&
    !session.rotating &&
    !session.stopped &&
    sessions.get(session.threadId) === session
  );
}

/** Options the SDK bridge sent since; `thread/identity` picks up the rest. */
function publishInnerSessionOptions(threadId: string): void {
  const session = sessions.get(threadId);
  if (session?.innerSessionOptionsDue === true && accountStateSettled(session)) {
    publishSessionOptions(session);
  }
}

/** The session is about to leave `from`; see `beginSwitch` for chains. */
function beginAccountSwitch(
  session: WSession,
  from: string | null,
  reason: RotationCause | "install",
  target: string | null,
): void {
  beginSwitch(session.account, dataDir, from, reason, target);
}

/** The session is up on `session.accountLabel`: the switch, if any, is over. */
function landAccountSwitch(session: WSession): void {
  landSwitch(
    session.account,
    dataDir,
    session.accountLabel,
    session.model ?? null,
  );
}

/** §13.10: take the newest pick among the server, the file and memory. */
function syncPreferredAccount(
  session: WSession,
  options: Record<string, unknown>,
): void {
  syncChoice(
    session.account,
    dataDir,
    session.threadId,
    optionsRecord(options.providerOptions),
  );
}

/**
 * §13.10: take the pick a request carries from the model menu, on top of the
 * known ones, and hand back the options without it. Once per request, when it
 * arrives: a turn leaving the queue must not bring an older pick back.
 */
function takeRequestPick(
  session: WSession,
  options: Record<string, unknown>,
): { options: Record<string, unknown>; picked: boolean } {
  syncPreferredAccount(session, options);
  return {
    picked: takeMenuPick(
      session.account,
      dataDir,
      session.threadId,
      menuPickOf(options),
    ),
    options: withoutMenuPick(options),
  };
}

/** A pick that did not start is spent, unless a newer one came meanwhile. */
function dropFailedPick(session: WSession, label: string): void {
  if (session.account.preferred.label === label) {
    resetChoice(session.account);
  }
}

/**
 * The hand-picked account when it is another one and could take `model` now.
 * `refusal` tells a dead pick from no pick at all.
 */
function preferredTarget(
  session: WSession,
  options: { model?: string; freshModelOnly?: boolean } = {},
): { account: AccountHome | null; refusal: string | null } {
  const none = { account: null, refusal: null };
  const { label } = session.account.preferred;
  if (
    label === null ||
    label === session.accountLabel ||
    dataDir === "" ||
    !accountsEnabled(process.env)
  ) {
    return none;
  }
  const model = options.model ?? session.model;
  const ledger = loadLedger(dataDir);
  const accounts = listAccounts(dataDir);
  const models = loadAccountModels(dataDir);
  const nowMs = Date.now();
  const refusal = checkPreferredAccount({
    ledger,
    accounts,
    models,
    label,
    family: model ?? null,
    nowMs,
    locallyAvailable: (candidate) => locallyAvailable(ledger, candidate),
  });
  if (refusal !== null) {
    return { account: null, refusal };
  }
  if (options.freshModelOnly === true && model !== undefined) {
    // §2.3 п.10 holds for a pick too: after a model refusal only a fresh
    // catalog that names the family is good enough.
    const record = Object.hasOwn(models, label) ? models[label] : undefined;
    if (
      record === undefined ||
      nowMs - record.atMs > ACCOUNT_MODELS_TTL_MS ||
      accountModelState(record, model, nowMs) !== "supports"
    ) {
      return { account: null, refusal: "unsupported" };
    }
  }
  return { account: accountByLabel(accounts, label), refusal: null };
}

/** Where a rotation goes: the pick first, then the pool's own choice. */
function rotationTarget(
  session: WSession,
  exclude: string | null,
  options: { freshModelOnly?: boolean } = {},
): AccountHome | null {
  return (
    preferredTarget(session, options).account ??
    freeSibling(session, exclude, options).account
  );
}

/**
 * §13.10: before an ordinary turn, is there a pick to move to? A keepalive
 * ping guards the current conversation's cache and a "/compact" has nothing
 * to compact elsewhere: both leave the pick for the next turn. A pick that
 * can no longer take the thread goes back to "Auto".
 */
function manualTargetForTurn(
  session: WSession,
  params: Record<string, unknown>,
  model: string | undefined,
): AccountHome | null {
  const prompt = promptText(params.input as PromptItem[] | undefined);
  if (isKeepalivePrompt(prompt) || prompt.trim() === "/compact") {
    return null;
  }
  syncPreferredAccount(session, optionsRecord(params.options));
  const { account, refusal } = preferredTarget(session, { model });
  if (refusal !== null) {
    log(
      `thread ${session.threadId}: picked account ${session.account.preferred.label} cannot take the turn (${refusal}); back to auto`,
    );
    resetChoice(session.account);
  }
  if (
    account === null &&
    session.account.lastState !== null &&
    session.account.lastState.preferredAccountUpdatedAtMs !==
      session.account.preferred.stampMs
  ) {
    publishAccountState(session);
  }
  return account;
}

/** What a rotation onto the pick says if the pick vanished meanwhile. */
function pickGoneText(label: string): string {
  return `the account ${label} selected in composer is no longer in the pool`;
}

/**
 * A manual move carries the user's message whole: they typed it for the
 * account they picked, and nobody has seen it yet. Every other handoff keeps
 * the 2 000-character cut.
 */
function handoffGoalLimit(session: WSession): { goalLimit?: number } {
  const reason = session.rotationCause ?? session.account.landed?.reason;
  return reason === "manual" || reason === "manual-fallback"
    ? { goalLimit: Number.POSITIVE_INFINITY }
    : {};
}

/** Drop the same-account wait together with its watch. */
function clearPreserveWait(session: WSession): void {
  if (session.waitTimer !== null) {
    clearTimeout(session.waitTimer);
    session.waitTimer = null;
  }
  if (session.waitWatch !== null) {
    clearInterval(session.waitWatch);
    session.waitWatch = null;
  }
  session.account.waitUntilAtMs = null;
  session.account.waitStartedAtMs = null;
}

// ---------------------------------------------------------------------------
// Thread records (dataDir/threads-state.json): bbThreadId -> {cwd,
// providerThreadId}. Outlives a wrapper restart — the unknown-session
// restore (PLUG-310) rebuilds a session from this when a turn arrives for a
// thread the wrapper no longer has in memory.
// ---------------------------------------------------------------------------

const THREADS_STATE_FILE = "threads-state.json";
/** §12.6 (ревизия 14): the file is bounded — evict beyond this count. */
const THREADS_STATE_MAX_RECORDS = 2_000;

interface ThreadRecord {
  cwd: string;
  providerThreadId: string | null;
  /** Last write time; a record without it counts as the oldest on evict. */
  atMs?: number;
}

function loadThreadRecords(): Record<string, ThreadRecord> {
  if (dataDir === "") {
    return {};
  }
  try {
    const parsed = JSON.parse(
      readFileSync(join(dataDir, THREADS_STATE_FILE), "utf8"),
    ) as {
      threads?: Record<
        string,
        { cwd?: unknown; providerThreadId?: unknown; atMs?: unknown }
      >;
    };
    const out: Record<string, ThreadRecord> = {};
    for (const [tid, rec] of Object.entries(parsed.threads ?? {})) {
      if (typeof rec?.cwd === "string" && rec.cwd.length > 0) {
        out[tid] = {
          cwd: rec.cwd,
          providerThreadId:
            typeof rec.providerThreadId === "string"
              ? rec.providerThreadId
              : null,
          ...(typeof rec.atMs === "number" ? { atMs: rec.atMs } : {}),
        };
      }
    }
    return out;
  } catch {
    return {};
  }
}

let threadsTmpSeq = 0;

function writeThreadRecords(records: Record<string, ThreadRecord>): void {
  if (dataDir === "") {
    return;
  }
  // §12.6 (ревизия 14): bound the file — over the cap, the oldest records
  // by atMs are evicted first; a record without atMs counts as the oldest.
  const keys = Object.keys(records);
  if (keys.length > THREADS_STATE_MAX_RECORDS) {
    const byAge = keys
      .map((key) => ({ key, atMs: records[key]?.atMs ?? 0 }))
      .sort((a, b) => a.atMs - b.atMs);
    for (const { key } of byAge.slice(
      0,
      keys.length - THREADS_STATE_MAX_RECORDS,
    )) {
      delete records[key];
    }
  }
  const target = join(dataDir, THREADS_STATE_FILE);
  const tmp = `${target}.${process.pid}.${++threadsTmpSeq}.tmp`;
  try {
    writeFileSync(
      tmp,
      `${JSON.stringify({ threads: records }, null, 1)}\n`,
      "utf8",
    );
    renameSync(tmp, target);
  } catch {
    // Best-effort bookkeeping: a lost record only means a later restore
    // cannot happen — never a wrong session.
  }
}

function rememberThreadRecord(
  threadId: string,
  cwd: string,
  providerThreadId: string | null,
): void {
  const records = loadThreadRecords();
  records[threadId] = {
    cwd,
    providerThreadId:
      providerThreadId ?? records[threadId]?.providerThreadId ?? null,
    atMs: Date.now(),
  };
  writeThreadRecords(records);
}

function threadRecord(threadId: string): ThreadRecord | null {
  return loadThreadRecords()[threadId] ?? null;
}

function forgetThreadRecord(threadId: string): void {
  const records = loadThreadRecords();
  if (Object.hasOwn(records, threadId)) {
    delete records[threadId];
    writeThreadRecords(records);
  }
}

// ---------------------------------------------------------------------------
// Prompt helpers
// ---------------------------------------------------------------------------

interface PromptItem {
  type?: string;
  text?: string;
  path?: string;
  url?: string;
}

function promptText(input: readonly PromptItem[] | undefined): string {
  const parts: string[] = [];
  for (const item of input ?? []) {
    if (item.type === "text") {
      parts.push(item.text ?? "");
      continue;
    }
    if (item.type === "localImage" || item.type === "localFile") {
      parts.push(item.path ?? "");
      continue;
    }
    if (item.type === "image") {
      parts.push(item.url ?? "");
    }
  }
  return parts.join("\n");
}

// ---------------------------------------------------------------------------
// Launch spec
// ---------------------------------------------------------------------------

/**
 * Where the shim lives at runtime. The host artifact is a single bundled
 * file — no sidecar ships — so the shim source travels as base64 inside it
 * and is materialized into the provider dataDir (rewritten whenever the
 * embedded bytes differ). Dev checkouts fall back to src/acp-shim.mjs.
 */
let materializedShimPath: string | null = null;

function materializeShim(): string {
  if (dataDir !== "") {
    const target = join(dataDir, "acp-shim.mjs");
    try {
      const bytes = Buffer.from(ACP_SHIM_SOURCE_B64, "base64");
      const existing = existsSync(target)
        ? readFileSync(target)
        : null;
      if (existing === null || !existing.equals(bytes)) {
        writeFileSync(target, bytes);
      }
      try {
        chmodSync(target, 0o755);
      } catch {
        // Mode is cosmetic: the child runs through process.execPath anyway.
      }
      materializedShimPath = target;
      return target;
    } catch (error) {
      log(`shim materialization failed: ${String(error)}`);
    }
  }
  // Dev fallback: run straight from the source tree.
  const here = dirname(fileURLToPath(import.meta.url));
  for (const candidate of [
    join(here, "acp-shim.mjs"),
    join(here, "src", "acp-shim.mjs"),
    join(here, "..", "src", "acp-shim.mjs"),
  ]) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return join(here, "acp-shim.mjs");
}

// ---------------------------------------------------------------------------
// Orphan-shim reaper and graceful process-tree kills (spec §12.3, the
// defense-in-depth half of incident 16.11 — the shim's own §12.2 lifecycle is
// the primary fix; this reaps shims that outlived their bridge worker anyway
// and sweeps stale harness tmp roots).
// ---------------------------------------------------------------------------

const REAPER_TERM_GRACE_MS = 9_000;
const STALE_SHIM_TMP_MS = 60 * 60_000;
const PROC_DESCENDANT_CAP = 512;
const PROC_FD_SCAN_CAP = 200_000;

function readProcText(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/** Direct + transitive children of pid, read BEFORE the pid is killed —
 * afterwards they re-parent and the tree becomes invisible (the same orphan
 * class this reaper exists to remove). */
function procDescendants(pid: number): number[] {
  const seen = new Set<number>([pid]);
  const queue = [pid];
  const out: number[] = [];
  while (queue.length > 0 && out.length < PROC_DESCENDANT_CAP) {
    const cur = queue.shift() as number;
    let tids: string[] = [];
    try {
      tids = readdirSync(`/proc/${cur}/task`);
    } catch {
      continue;
    }
    for (const tid of tids) {
      const text = readProcText(`/proc/${cur}/task/${tid}/children`);
      if (text === null) continue;
      for (const tok of text.trim().split(/\s+/)) {
        const child = Number(tok);
        if (!Number.isInteger(child) || child <= 0 || seen.has(child)) {
          continue;
        }
        seen.add(child);
        out.push(child);
        queue.push(child);
      }
    }
  }
  return out;
}

function procPpid(pid: number): number | null {
  const status = readProcText(`/proc/${pid}/status`);
  const match = status?.match(/^PPid:\s*(\d+)$/m);
  return match ? Number(match[1]) : null;
}

function procComm(pid: number): string | null {
  const comm = readProcText(`/proc/${pid}/comm`);
  return comm === null ? null : comm.trim();
}

/** argv[0] must be the node interpreter itself (or the host's own runtime —
 * desktop bb runs the shim on its Electron binary, spec §12.5) and argv[1]
 * the shim — a `vim`/`grep acp-shim.mjs` cmdline must never earn a kill
 * (spec §12.3). */
function isAcpShimProcess(pid: number): boolean {
  let raw: Buffer;
  try {
    raw = readFileSync(`/proc/${pid}/cmdline`);
  } catch {
    return false;
  }
  const argv = raw
    .toString("utf8")
    .split("\0")
    .filter((part) => part.length > 0);
  if (argv.length < 2) {
    return false;
  }
  if (
    !/^node(js)?$/.test(basename(argv[0])) &&
    argv[0] !== process.execPath
  ) {
    return false;
  }
  return basename(argv[1]) === "acp-shim.mjs";
}

/** Orphan = reparented: straight to PID 1, or adopted by a systemd
 * (user-)instance/subreaper — no resolve of the foreign pid needed. */
function isOrphanProcess(pid: number): boolean {
  const ppid = procPpid(pid);
  if (ppid === null) {
    return false;
  }
  return ppid === 1 || procComm(ppid) === "systemd";
}

function procStartTime(pid: number): string | null {
  const stat = readProcText(`/proc/${pid}/stat`);
  if (stat === null) return null;
  const idx = stat.lastIndexOf(")");
  if (idx === -1) return null;
  const fields = stat.slice(idx + 2).trim().split(/\s+/);
  // Field 22 in /proc/<pid>/stat (starttime) sits at index 19 after "(comm) ".
  return fields[19] ?? null;
}

function reapOrphanShim(pid: number): void {
  const startTime = procStartTime(pid);
  const environ = readProcText(`/proc/${pid}/environ`);
  const threadId =
    environ
      ?.split("\0")
      .find((kv) => kv.startsWith("AGY_SHIM_THREAD_ID="))
      ?.slice("AGY_SHIM_THREAD_ID=".length) ?? "?";
  let ageS = -1;
  try {
    ageS = Math.round((Date.now() - statSync(`/proc/${pid}`).mtimeMs) / 1000);
  } catch {}
  log(`reaper: orphan acp-shim pid=${pid} thread=${threadId} age=${ageS}s TERM`);
  try {
    process.kill(pid, "SIGTERM");
  } catch {}
  // The TERM grace lets a current shim run its own §12.2 shutdown (it
  // group-kills agy acp itself); an old shim at least forwards it. On KILL
  // the shim's children are taken down explicitly — collect them BEFORE the
  // kill or agy's tree re-orphans, the same leak class this removes.
  const killTimer = setTimeout(() => {
    if (startTime !== null && procStartTime(pid) !== startTime) {
      return;
    }
    if (startTime === null && !isAcpShimProcess(pid)) {
      return;
    }
    const descendants = procDescendants(pid);
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
    for (const descendant of descendants) {
      try {
        process.kill(descendant, "SIGKILL");
      } catch {}
    }
    log(
      `reaper: orphan acp-shim pid=${pid} KILL sent (+${descendants.length} descendants)`,
    );
  }, REAPER_TERM_GRACE_MS);
  killTimer.unref?.();
}

/** TERM → grace → KILL ladder for the maintenance probes — the bare
 * child.kill("SIGKILL") they used left `agy acp` behind on stdin EOF. */
function killProcessTreeGracefully(child: ChildProcess): void {
  const pid = child.pid;
  const startTime = pid !== undefined ? procStartTime(pid) : null;
  let exited = child.exitCode !== null || child.signalCode !== null;
  try {
    child.kill("SIGTERM");
  } catch {}
  if (pid === undefined || exited) {
    return;
  }
  const killTimer = setTimeout(() => {
    if (exited) {
      return;
    }
    if (startTime !== null && procStartTime(pid) !== startTime) {
      return;
    }
    const descendants = procDescendants(pid);
    try {
      child.kill("SIGKILL");
    } catch {}
    for (const descendant of descendants) {
      try {
        process.kill(descendant, "SIGKILL");
      } catch {}
    }
  }, REAPER_TERM_GRACE_MS);
  killTimer.unref?.();
  child.once("exit", () => {
    exited = true;
    clearTimeout(killTimer);
  });
}

function newestMtimeMs(dir: string, budget: { left: number }): number {
  if (budget.left <= 0) {
    return Number.POSITIVE_INFINITY;
  }
  let newest = 0;
  try {
    newest = statSync(dir).mtimeMs;
  } catch {
    return 0;
  }
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return newest;
  }
  for (const name of names) {
    if (budget.left <= 0) {
      return Number.POSITIVE_INFINITY;
    }
    budget.left -= 1;
    const path = join(dir, name);
    let st;
    try {
      st = statSync(path);
    } catch {
      continue;
    }
    if (st.mtimeMs > newest) newest = st.mtimeMs;
    if (st.isDirectory()) {
      const nested = newestMtimeMs(path, budget);
      if (nested > newest) newest = nested;
    }
  }
  return newest;
}

export function procSession(pid: string): string | null {
  let stat: string;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch {
    return null;
  }
  const idx = stat.lastIndexOf(")");
  if (idx === -1) return null;
  const fields = stat.substring(idx + 2).split(" ");
  return fields[3] || null;
}

export type ProcAccessOutcome = "skipProcess" | "reference" | "dead";

/** Classifies an unreadable same-uid process (cwd/fd error) per spec §12.3(c) rev 9.
 * Only ENOENT/ESRCH means the process exited (dead, not a reference).
 * EPERM/EACCES is resolved by session: foreign session daemons (setsid, dumpable=0)
 * with a known session differing from ours are skipped. Same-uid processes in our own session,
 * or when our own session cannot be determined, conservatively count as a reference (fail-close).
 * Any other cwd/fd error (or missing error code) is conservatively treated as a reference.
 * When reading /proc/<pid>/stat, only ENOENT/ESRCH means the process exited (dead).
 * Any other stat read error (EPERM/EACCES) or unparseable stat is conservatively treated
 * as a reference. */
export function classifyUnreadableProcess(
  pid: string,
  error: unknown,
  ourSession: string | null,
): ProcAccessOutcome {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOENT" || code === "ESRCH") {
    return "dead"; // Process exited during readlink/readdir — not a reference
  }
  if (code !== "EPERM" && code !== "EACCES") {
    return "reference"; // EIO, ENOMEM, or missing/unknown error code — fail-close: conservative reference
  }
  let stat: string;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch (err) {
    const statCode = (err as NodeJS.ErrnoException | undefined)?.code;
    if (statCode === "ENOENT" || statCode === "ESRCH") {
      return "dead"; // Process exited during stat — not a reference
    }
    // Any other read error on stat (EPERM, EACCES, etc.) — fail-close: conservative reference
    return "reference";
  }
  const idx = stat.lastIndexOf(")");
  if (idx === -1) {
    return "reference"; // Unparseable stat — conservative reference
  }
  const fields = stat.substring(idx + 2).split(" ");
  const session = fields[3] || null;
  if (session === null) {
    return "reference"; // Missing session field — conservative reference
  }
  if (ourSession === null || session === ourSession) {
    return "reference"; // Our session unknown or same-uid process in our own session
  }
  return "skipProcess"; // Known foreign-session daemon
}

/** Every filesystem target visible in /proc — cwd and fd symlinks of processes
 * belonging to our uid. Foreign processes are skipped without reading cwd/fd
 * (mkdtemp roots are 0700 so foreign uids cannot enter them, per spec §12.3(c) rev 9).
 * Unreadable same-uid processes (EPERM/EACCES) are resolved by session via /proc/<pid>/stat:
 * foreign session daemons (dumpable=0) in a known different session are skipped, while
 * same-uid processes in our own session (or when session cannot be determined) conservatively
 * count as a reference and return null. Returns null on scan budget overflow or when our
 * own session cannot be determined. */
export function procVisibleTargets(): Set<string> | null {
  let pids: string[] = [];
  try {
    pids = readdirSync("/proc").filter((e) => /^\d+$/.test(e));
  } catch {
    return null;
  }
  const myUid = typeof process.getuid === "function" ? process.getuid() : -1;
  const ourSession = procSession("self");
  if (ourSession === null) {
    return null;
  }
  const targets = new Set<string>();
  let scanned = 0;
  for (const pid of pids) {
    let st;
    try {
      st = statSync(`/proc/${pid}`);
    } catch {
      continue; // raced exit before stat — not a reference
    }
    if (st.uid !== myUid) {
      // 0700 mkdtemp roots cannot be accessed by foreign uids; skip without reading
      continue;
    }
    try {
      targets.add(readlinkSync(`/proc/${pid}/cwd`));
    } catch (error) {
      const outcome = classifyUnreadableProcess(pid, error, ourSession);
      if (outcome === "reference") return null;
      continue; // skipProcess or dead: do not scan fds
    }
    let fds: string[] = [];
    try {
      fds = readdirSync(`/proc/${pid}/fd`);
    } catch (error) {
      const outcome = classifyUnreadableProcess(pid, error, ourSession);
      if (outcome === "reference") return null;
      continue; // skipProcess or dead
    }
    for (const fd of fds) {
      scanned += 1;
      if (scanned > PROC_FD_SCAN_CAP) return null;
      try {
        targets.add(readlinkSync(`/proc/${pid}/fd/${fd}`));
      } catch (error) {
        // fd churn between readdir and readlink is normal — but only
        // ENOENT/ESRCH mean the fd vanished; anything else (e.g. EACCES
        // when dumpable drops mid-scan) is classified per spec §12.3(c).
        const outcome = classifyUnreadableProcess(pid, error, ourSession);
        if (outcome === "reference") return null;
      }
    }
  }
  return targets;
}

/** Leftover `<os.tmpdir()>/agy-acp-*` roots of dead harnesses. A dir is
 * removed only when it is not this instance's own dataDir/shimDir (or their
 * ancestor), carries no file younger than an hour, and no live process
 * references it — all three, per spec §12.3. */
export function sweepStaleShimTmpDirs(): void {
  let names: string[] = [];
  try {
    names = readdirSync(tmpdir());
  } catch {
    return;
  }
  const candidates = names
    .filter((name) => name.startsWith("agy-acp-"))
    .map((name) => join(tmpdir(), name))
    .filter((dir) => {
      try {
        return statSync(dir).isDirectory();
      } catch {
        return false;
      }
    });
  if (candidates.length === 0) {
    return;
  }
  const targets = procVisibleTargets();
  for (const dir of candidates) {
    try {
      const resolved = resolve(dir);
      const own =
        [dataDir, shimDir()]
          .filter((base) => base !== "")
          .map((base) => resolve(base))
          .some(
            (base) => resolved === base || base.startsWith(resolved + sep),
          );
      if (own) continue;
      const budget = { left: 10_000 };
      if (Date.now() - newestMtimeMs(dir, budget) < STALE_SHIM_TMP_MS) {
        continue;
      }
      if (
        targets === null ||
        [...targets].some(
          (t) => t === resolved || t.startsWith(resolved + sep),
        )
      ) {
        continue;
      }
      rmSync(dir, { recursive: true, force: true });
      log(`reaper: removed stale shim tmp dir ${dir}`);
    } catch {
      // A dir that resists any check is left for the next pass.
    }
  }
}

/** Per-spawn stderr files from abnormal deaths are postmortem material —
 * keep them for a while (orderly shutdowns delete their own file inside
 * the shim), then sweep so the dir can't grow unbounded (~640 spawns/day).
 */
const STDERR_LOG_TTL_MS = 48 * 3_600_000;
function sweepStaleStderrLogs(): void {
  try {
    for (const name of readdirSync(shimDir())) {
      if (!name.startsWith("stderr-") || !name.endsWith(".log")) {
        continue;
      }
      try {
        const file = join(shimDir(), name);
        if (Date.now() - statSync(file).mtimeMs > STDERR_LOG_TTL_MS) {
          unlinkSync(file);
          log(`reaper: removed stale shim stderr log ${name}`);
        }
      } catch {}
    }
  } catch {}
}

function addProtectedControlPath(protectedPaths: Set<string>, path: string): void {
  if (!path) {
    return;
  }
  protectedPaths.add(path);
  protectedPaths.add(resolve(path));
  try {
    protectedPaths.add(realpathSync(path));
  } catch {}
}

function isProtectedControlPath(
  protectedPaths: Set<string>,
  file: string,
): boolean {
  if (protectedPaths.has(file) || protectedPaths.has(resolve(file))) {
    return true;
  }
  try {
    if (protectedPaths.has(realpathSync(file))) {
      return true;
    }
  } catch {}
  return false;
}

/** Fail-closed scan of live shim control file references per spec §12.3 (rev 39, PLUG-624).
 * Combines in-memory sessions/stoppingSessions with AGY_SHIM_CONTROL from /proc/<pid>/environ
 * for all processes of our uid. Any ambiguity aborts the sweep with 0 control-file deletions. */
function collectProtectedControlPaths():
  | { ok: true; paths: Set<string> }
  | { ok: false; reason: string } {
  const myUid = typeof process.getuid === "function" ? process.getuid() : -1;
  if (myUid < 0) {
    return { ok: false, reason: "unable to determine process uid" };
  }
  const ourSession = procSession("self");
  if (ourSession === null) {
    return { ok: false, reason: "unable to determine own session from /proc/self/stat" };
  }
  let pids: string[];
  try {
    pids = readdirSync("/proc").filter((entry) => /^\d+$/.test(entry));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code ?? "error";
    return { ok: false, reason: `failed to read /proc (${code})` };
  }
  const protectedPaths = new Set<string>();
  for (const session of sessions.values()) {
    if (session.controlFile) {
      addProtectedControlPath(protectedPaths, session.controlFile);
    }
  }
  for (const session of stoppingSessions.values()) {
    if (session.controlFile) {
      addProtectedControlPath(protectedPaths, session.controlFile);
    }
  }
  for (const pid of pids) {
    let st;
    try {
      st = statSync(`/proc/${pid}`);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT" || code === "ESRCH") {
        continue;
      }
      return {
        ok: false,
        reason: `failed to stat /proc/${pid} (${code ?? "error"})`,
      };
    }
    if (st.uid !== myUid) {
      continue;
    }
    let rawEnv: unknown;
    try {
      rawEnv = readFileSync(`/proc/${pid}/environ`, "utf8");
    } catch (error) {
      const outcome = classifyUnreadableProcess(pid, error, ourSession);
      if (outcome === "dead" || outcome === "skipProcess") {
        continue;
      }
      const code = (error as NodeJS.ErrnoException | undefined)?.code ?? "error";
      return {
        ok: false,
        reason: `unreadable /proc/${pid}/environ (${code})`,
      };
    }
    const envText =
      typeof rawEnv === "string"
        ? rawEnv
        : Buffer.isBuffer(rawEnv)
          ? rawEnv.toString("utf8")
          : "";
    for (const entry of envText.split("\0")) {
      if (!entry.startsWith("AGY_SHIM_CONTROL=")) {
        continue;
      }
      const value = entry.slice("AGY_SHIM_CONTROL=".length);
      if (value !== "") {
        addProtectedControlPath(protectedPaths, value);
      }
    }
  }
  return { ok: true, paths: protectedPaths };
}

/** Fail-closed sweep of orphaned acp-shim/ctl-*.ndjson files older than
 * STDERR_LOG_TTL_MS (48 h), per spec §12.3 (rev 39, PLUG-624).
 * Never runs outside Linux; never throws into start()/onClose(). */
function sweepStaleControlFiles(): void {
  if (process.platform !== "linux") {
    return;
  }
  try {
    let names: string[];
    try {
      names = readdirSync(shimDir());
    } catch {
      return;
    }
    const candidates: Array<{ name: string; file: string }> = [];
    for (const name of names) {
      if (!name.startsWith("ctl-") || !name.endsWith(".ndjson")) {
        continue;
      }
      const file = join(shimDir(), name);
      try {
        const st = lstatSync(file);
        if (!st.isFile()) {
          continue;
        }
        if (Date.now() - st.mtimeMs > STDERR_LOG_TTL_MS) {
          candidates.push({ name, file });
        }
      } catch {}
    }
    if (candidates.length === 0) {
      return;
    }
    const collected = collectProtectedControlPaths();
    if (!collected.ok) {
      log(`reaper: stale shim control sweep skipped: ${collected.reason}`);
      return;
    }
    const { paths: protectedPaths } = collected;
    for (const { name, file } of candidates) {
      try {
        if (isProtectedControlPath(protectedPaths, file)) {
          continue;
        }
        const st = lstatSync(file);
        if (st.isFile() && Date.now() - st.mtimeMs > STDERR_LOG_TTL_MS) {
          unlinkSync(file);
          log(`reaper: removed stale shim control file ${name}`);
        }
      } catch {}
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code ?? "error";
    log(`reaper: stale shim control sweep skipped: unexpected error (${code})`);
  }
}

/** Defense in depth: shims orphaned onto init/systemd are reaped here even
 * though the shim's own lifecycle is the primary fix. No-op outside Linux;
 * any scan failure degrades to log+skip — start()/onClose() never fall. */
function reapOrphanShims(): void {
  if (process.platform !== "linux") {
    return;
  }
  try {
    for (const entry of readdirSync("/proc")) {
      if (!/^\d+$/.test(entry)) continue;
      const pid = Number(entry);
      if (!isAcpShimProcess(pid) || !isOrphanProcess(pid)) continue;
      reapOrphanShim(pid);
    }
    sweepStaleShimTmpDirs();
  } catch (error) {
    log(`reaper: scan failed: ${String(error)}`);
  }
}

/**
 * Declared bb permission mode → boundary policy quadruple + agy
 * session/set_mode id. The boundary discriminated union knows only
 * accept-edits | auto | full, each with its own scope/reviewer/escalation
 * companions — so the whole policy is rewritten, not just the mode key.
 */
function mapPermissionMode(mode: string | undefined | null): {
  policy: {
    permissionMode: "full" | "auto" | "accept-edits";
    permissionScope: "full" | "workspace";
    approvalReviewer: "user" | "automatic" | null;
    permissionEscalation: "ask" | "deny" | null;
  };
  agy: string | null;
} {
  switch (mode) {
    case "full":
      return {
        policy: {
          permissionMode: "full",
          permissionScope: "full",
          approvalReviewer: null,
          permissionEscalation: null,
        },
        agy: "full",
      };
    case "plan":
      return {
        policy: {
          permissionMode: "accept-edits",
          permissionScope: "workspace",
          approvalReviewer: "user",
          permissionEscalation: "ask",
        },
        agy: "plan",
      };
    case "default":
      return {
        policy: {
          permissionMode: "accept-edits",
          permissionScope: "workspace",
          approvalReviewer: "user",
          permissionEscalation: "ask",
        },
        agy: "default",
      };
    case "auto":
      return {
        policy: {
          permissionMode: "auto",
          permissionScope: "workspace",
          approvalReviewer: "automatic",
          permissionEscalation: "ask",
        },
        agy: "full",
      };
    case "accept-edits":
    case "workspace-write":
      return {
        policy: {
          permissionMode: "accept-edits",
          permissionScope: "workspace",
          approvalReviewer: "user",
          permissionEscalation: "ask",
        },
        agy: "accept-edits",
      };
    default:
      return {
        policy: {
          permissionMode: "full",
          permissionScope: "full",
          approvalReviewer: null,
          permissionEscalation: null,
        },
        agy: "full",
      };
  }
}

const EFFORT_SUFFIX = /-(none|low|medium|high|xhigh|ultra|ultracode|max)$/u;

interface ModelCatalog {
  raw: { id: string; displayName: string }[];
  atMs: number;
}

let modelCatalog: ModelCatalog | null = null;
let modelDiskCacheMtimeMs: number | null = null;
const MODEL_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const modelDiskCachePath = (): string => join(dataDir, "acp-models-cache.json");

function invalidateModelCatalogCache(): void {
  modelCatalog = null;
  modelDiskCacheMtimeMs = null;
  if (dataDir !== "") {
    try {
      unlinkSync(modelDiskCachePath());
    } catch {}
  }
}

/**
 * Determine whether the in-memory model catalog is stale (§2.3 п.21, рев. 43):
 * - `"ttl"`: absent or past 6h TTL (full refresh allowed);
 * - `"disk"`: `dataDir !== ""` and `acp-models-cache.json` is missing on disk
 *   or its `mtimeMs` is newer than `modelCatalog.atMs` AND differs from the
 *   `mtimeMs` remembered from this process's own last read/write (rebuild from
 *   `accounts-models.json` only, zero Google calls);
 * - `"none"`: fresh.
 */
function modelCacheStaleReason(): "none" | "ttl" | "disk" {
  if (
    modelCatalog === null ||
    Date.now() - modelCatalog.atMs > MODEL_CACHE_TTL_MS
  ) {
    return "ttl";
  }
  if (dataDir !== "") {
    try {
      const st = statSync(modelDiskCachePath());
      if (
        st.mtimeMs > modelCatalog.atMs &&
        st.mtimeMs !== modelDiskCacheMtimeMs
      ) {
        return "disk";
      }
    } catch {
      return "disk";
    }
  }
  return "none";
}

function modelCacheStale(): boolean {
  return modelCacheStaleReason() !== "none";
}

function loadModelDiskCache(): boolean {
  if (dataDir === "") {
    return false;
  }
  try {
    const path = modelDiskCachePath();
    const st = statSync(path);
    const parsed = JSON.parse(readFileSync(path, "utf8")) as {
      raw?: { id: string; displayName: string }[];
      atMs?: number;
    };
    if (Array.isArray(parsed.raw) && parsed.raw.length > 0) {
      modelCatalog = { raw: parsed.raw, atMs: parsed.atMs ?? 0 };
      modelDiskCacheMtimeMs = st.mtimeMs;
      return true;
    }
  } catch {
    // Cold start with no cache.
  }
  return false;
}

function saveModelDiskCache(): void {
  if (modelCatalog === null || dataDir === "") {
    return;
  }
  const path = modelDiskCachePath();
  // §2.3 п.21: rewrite only when the file is absent or its `raw` differs from
  // the newly assembled catalog — otherwise two processes would ping-pong
  // cache mtimes indefinitely.
  try {
    const existing = JSON.parse(readFileSync(path, "utf8")) as {
      raw?: unknown;
    };
    if (
      Array.isArray(existing.raw) &&
      JSON.stringify(existing.raw) === JSON.stringify(modelCatalog.raw)
    ) {
      modelDiskCacheMtimeMs = statSync(path).mtimeMs;
      return;
    }
  } catch {
    // Missing or unreadable cache file — write below.
  }
  try {
    writeFileSync(
      path,
      `${JSON.stringify({ raw: modelCatalog.raw, atMs: modelCatalog.atMs })}\n`,
      "utf8",
    );
    modelDiskCacheMtimeMs = statSync(path).mtimeMs;
  } catch {
    // Cache is an optimization.
  }
}

/** Split `<model>-<effort>` into family + effort, or null when no suffix. */
function splitModelEffort(model: string): {
  model: string;
  effort: string;
} | null {
  const match = EFFORT_SUFFIX.exec(model);
  if (match === null) {
    return null;
  }
  const base = model.slice(0, match.index);
  return base.length > 0 ? { model: base, effort: match[1] } : null;
}

function familySupportsXhigh(family: string): boolean {
  return /^gemini-\d+-(?:neon|hydrogen)$/iu.test(family);
}

function normalizeFamilyEffort(
  family: string | undefined,
  effort: string | undefined,
): string | undefined {
  if (effort === undefined) {
    return undefined;
  }
  if (
    family !== undefined &&
    !familySupportsXhigh(family) &&
    /^(?:xhigh|ultra|ultracode|max)$/iu.test(effort)
  ) {
    return "high";
  }
  return effort;
}

/**
 * Where an inbound model choice lands on the wire: the family goes to the
 * session's model config option, the effort to `thought_level` — per spec §8
 * ("gemini-3.8-flash + supportedReasoningEfforts → session/set_config_option").
 * An explicit options.reasoningLevel is the fallback when the id is bare.
 */
function resolveModelSelection(
  model: string | undefined,
  reasoningLevel: string | undefined,
): { modelId: string | undefined; reasoningLevel: string | undefined } {
  if (model === undefined || model.length === 0 || model === "acp-default") {
    return { modelId: undefined, reasoningLevel };
  }
  const split = splitModelEffort(model);
  if (split !== null) {
    return {
      modelId: split.model,
      reasoningLevel: normalizeFamilyEffort(split.model, split.effort),
    };
  }
  return {
    modelId: model,
    reasoningLevel: normalizeFamilyEffort(model, reasoningLevel),
  };
}

/**
 * The shim is JS and runs on the host's own runtime (process.execPath). In
 * desktop bb that is the Electron app binary, which acts as Node only with
 * ELECTRON_RUN_AS_NODE=1 — and the SDK bridge strips that from the child env
 * (withoutBridgeRuntimeEnv). Without it bb.app boots as the app and exits 0
 * before ACP initialize (spec §12.5). Server bb runs on node: env unchanged.
 */
function shimRuntimeEnv(): Record<string, string> {
  return process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {};
}

function shimEnvFor(
  session: WSession,
  realBin: string,
): Record<string, string> {
  return {
    ...shimRuntimeEnv(),
    AGY_SHIM_REAL_BIN: realBin,
    AGY_SHIM_EVENTS: eventsFilePath(),
    AGY_SHIM_CONTROL: session.controlFile,
    AGY_SHIM_THREAD_ID: session.threadId,
    AGY_SHIM_NONCE: session.nonce,
    AGY_SHIM_SET_MODE: session.agyMode ?? "",
  };
}

/**
 * Build this session's acpLaunchSpec. `--gemini-dir <account-home>/.gemini`
 * (absolute) is the only isolation flag; proxy rides the env; the cliproxy
 * relay contributes its api env + own gemini dir. Direct mode gets neither —
 * agy then defaults to the real HOME's ~/.gemini.
 */
/**
 * bb owns every subagent — agy must not run its own invoke_subagent/swarm/
 * boost invisibly inside a thread. The hard lever is the shim's
 * disableBuiltInTools injection on session/new|load; this stamps the same
 * intent into the account home's settings.json (antigravityConfig is the
 * UserConfig section) as a second layer for paths that carry no session
 * params. Additive merge: other keys are preserved; both casings are
 * written because the reader is unknown (protojson accepts both).
 */
function providerSettings(
  subagentsEnabled: boolean,
  memoryEnabled: boolean,
): Record<string, unknown> {
  return {
    antigravityConfig: {
      subagentsConfig: { enabled: subagentsEnabled },
      boostCommandDisabled: !subagentsEnabled,
      memoryConfig: { enabled: memoryEnabled },
    },
    antigravity_config: {
      subagents_config: { enabled: subagentsEnabled },
      boost_command_disabled: !subagentsEnabled,
      memory_config: { enabled: memoryEnabled },
    },
  };
}

/**
 * Whether agy may spawn native subagents for this session. Resolution order:
 * `AGY_DISABLE_SUBAGENTS` env override ("0" allows, anything else forbids) >
 * `providerOptions.providerSubagentsEnabled` derived by the server from the
 * `subagentsDisabled` plugin setting > default OFF (bb owns every subagent).
 */
function subagentsEnabledFor(session: WSession): boolean {
  const override = process.env.AGY_DISABLE_SUBAGENTS;
  if (override !== undefined && override !== "") {
    return override === "0";
  }
  const derived = optionsRecord(session.baseOptions.providerOptions)
    .providerSubagentsEnabled;
  if (typeof derived === "boolean") {
    return derived;
  }
  return false;
}

/**
 * Whether agy may use its native memory tools for this session. Same
 * resolution ladder as subagents: `AGY_DISABLE_MEMORY` env ("0" allows) >
 * `providerOptions.providerMemoryEnabled` from the `memoryEnabled` plugin
 * setting > default OFF (bb does not run hidden provider memory).
 */
function memoryEnabledFor(session: WSession): boolean {
  const override = process.env.AGY_DISABLE_MEMORY;
  if (override !== undefined && override !== "") {
    return override === "0";
  }
  const derived = optionsRecord(session.baseOptions.providerOptions)
    .providerMemoryEnabled;
  if (typeof derived === "boolean") {
    return derived;
  }
  return false;
}

function stampProviderConfig(
  geminiDir: string,
  subagentsEnabled: boolean,
  memoryEnabled: boolean,
): void {
  const file = join(geminiDir, "settings.json");
  try {
    let doc: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        doc = parsed as Record<string, unknown>;
      }
    } catch {
      // Missing or unparsable: a malformed file would fail agy on load, so
      // leave a broken one alone rather than making the session unbootable.
      if (existsSync(file)) {
        return;
      }
    }
    for (const [section, fields] of Object.entries(
      providerSettings(subagentsEnabled, memoryEnabled),
    )) {
      const existing =
        doc[section] !== null &&
        typeof doc[section] === "object" &&
        !Array.isArray(doc[section])
          ? (doc[section] as Record<string, unknown>)
          : {};
      doc[section] = deepMergeSettings(
        existing,
        fields as Record<string, unknown>,
      );
    }
    writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
  } catch {}
}

function deepMergeSettings(
  existing: Record<string, unknown>,
  ours: Record<string, unknown>,
): Record<string, unknown> {
  const out = { ...ours };
  for (const [k, v] of Object.entries(existing)) {
    if (
      k in ours &&
      v !== null &&
      typeof v === "object" &&
      !Array.isArray(v) &&
      typeof ours[k] === "object" &&
      ours[k] !== null &&
      !Array.isArray(ours[k])
    ) {
      out[k] = deepMergeSettings(
        v as Record<string, unknown>,
        ours[k] as Record<string, unknown>,
      );
    } else if (!(k in ours)) {
      out[k] = v;
    }
    // Our key wins when present — that is the point of the stamp.
  }
  return out;
}

/**
 * Build this session's launch spec. Returns null on success; on a locally
 * unavailable install (or a broken registry) returns the §5 п.2 reason
 * instead of a spec — the caller answers honestly and no binary launches.
 * The spawn still re-checks the file at exec time: a registry edit between
 * pick and launch loses to the same strict check here.
 */
function buildLaunch(session: WSession): string | null {
  const resolution = sessionInstall(session);
  if (
    resolution.kind === "unavailable" ||
    resolution.kind === "broken"
  ) {
    return resolution.reason;
  }
  session.nonce = randomUUID().replaceAll("-", "").slice(0, 12);
  session.controlFile = join(
    shimDir(),
    `ctl-${session.threadId}-${session.nonce}.ndjson`,
  );
  ensureShimDir();
  // The shim fs.watch()es this file: it must exist before the shim starts or
  // the watch silently never registers (ENOENT swallowed by catch).
  try {
    appendFileSync(session.controlFile, "");
  } catch {}
  const realBin =
    resolution.kind === "bin"
      ? resolution.bin
      : resolveAgyCommand(process.env);
  // §8: the install's env rides as the first layer — the account's proxy
  // and the relay's api keys still override it below, and the schema
  // forbids install env from carrying any of those keys anyway.
  const env = {
    ...(resolution.kind === "bin" ? resolution.env : {}),
    ...shimEnvFor(session, realBin),
  };
  const subagentsOn = subagentsEnabledFor(session);
  env.AGY_DISABLE_SUBAGENTS = subagentsOn ? "0" : "1";
  const memoryOn = memoryEnabledFor(session);
  env.AGY_DISABLE_MEMORY = memoryOn ? "0" : "1";
  const args: string[] = [materializeShim(), "acp"];
  let geminiDir: string | null = null;
  if (session.accountLabel !== null && dataDir !== "") {
    const account = accountByLabel(
      listAccounts(dataDir),
      session.accountLabel,
    );
    if (account !== null) {
      geminiDir = join(account.home, ".gemini");
      // §2.3 п.14: the pool account's token is its own file, never the
      // machine-wide OS keyring.
      Object.assign(env, fileTokenStorageEnv(process.env));
      if (account.proxy !== null) {
        env.HTTPS_PROXY = account.proxy;
        env.https_proxy = account.proxy;
        env.HTTP_PROXY = account.proxy;
        env.http_proxy = account.proxy;
      }
    } else {
      log(
        `thread ${session.threadId}: account ${session.accountLabel} left the pool; relay/direct`,
      );
    }
  }
  if (geminiDir === null && dataDir !== "") {
    const relay = resolveCliproxyRelay(dataDir);
    if (relay !== null) {
      geminiDir = join(relay.home, ".gemini");
      env.GEMINI_API_KEY = relay.apiKey;
      env.GOOGLE_GEMINI_BASE_URL = relay.baseUrl;
    }
  }
  if (geminiDir !== null) {
    stampProviderConfig(geminiDir, subagentsOn, memoryOn);
    args.push("--gemini-dir", geminiDir);
  }
  session.geminiDir = geminiDir ?? join(homedir(), ".gemini");
  session.lastChildPid = null;
  session.offlineResumeError = null;
  session.launchEnv = env;
  session.launchSpec = {
    displayName: "Antigravity (agy)",
    command: process.execPath,
    args,
    env,
    permissionCli: {
      full: ["--dangerously-skip-permissions"],
      insertAfterArgs: 2,
    },
    nativeReasoning: {
      configId: "thought_level",
      supportedLevels: [...THOUGHT_LEVELS, "xhigh"],
      defaultLevel: "medium",
      levelValues: {
        none: "low",
        ultra: "xhigh",
        ultracode: "xhigh",
        max: "xhigh",
      },
    },
  };
  return null;
}

/** providerOptions payload the bridge sees for this session right now. */
function providerOptionsFor(session: WSession): Record<string, unknown> {
  return { acpLaunchSpec: session.launchSpec, acpDialect: "generic" };
}

function filterEnvVars(
  envVars: unknown,
  isPoolAccount = false,
): Record<string, string> {
  const out: Record<string, string> = {};
  const dropSsh = isPoolAccount && process.env.AGY_KEYRING !== "1";
  for (const [key, value] of Object.entries(optionsRecord(envVars))) {
    if (
      PROTECTED_CHILD_ENV.has(key) ||
      key.startsWith("AGY_") ||
      (dropSsh && key === "SSH_CONNECTION") ||
      typeof value !== "string"
    ) {
      continue;
    }
    out[key] = value;
  }
  return out;
}

/**
 * Rewrite a thread-bound request's options for the bridge: our launch spec,
 * a boundary-legal permissionMode (the declared mode rides the shim env /
 * control file instead), filtered envVars, resolved model selection, and the
 * ArtifactMetadata guardrail in the session instructions.
 */
function rewriteOptions(
  session: WSession,
  options: Record<string, unknown>,
): Record<string, unknown> {
  const declared =
    typeof options.permissionMode === "string"
      ? options.permissionMode
      : (session.declaredMode ?? "full");
  const mapped = mapPermissionMode(declared);
  const prevPolicyMode =
    session.declaredMode !== null
      ? mapPermissionMode(session.declaredMode).policy.permissionMode
      : null;
  const policyReconciles =
    prevPolicyMode !== null && prevPolicyMode !== mapped.policy.permissionMode;
  if (
    session.declaredMode !== null &&
    declared !== session.declaredMode &&
    session.controlFile !== ""
  ) {
    // Live mode change: the session is not rebuilt for it — session/set_mode
    // lands through the shim's control file.
    try {
      appendFileSync(
        session.controlFile,
        `${JSON.stringify({ cmd: "set_mode", mode: mapped.agy })}\n`,
      );
      log(
        `thread ${session.threadId}: permission mode ${session.declaredMode} → ${declared} (session/set_mode ${mapped.agy ?? "?"})`,
      );
    } catch {
      // The shim dies with its session anyway.
    }
  }
  session.declaredMode = declared;
  session.agyMode = mapped.agy;
  const nextShimMode = mapped.agy ?? "";
  if (Object.keys(session.launchEnv).length > 0) {
    session.launchEnv.AGY_SHIM_SET_MODE = nextShimMode;
  }
  const specEnv = session.launchSpec.env;
  if (
    typeof specEnv === "object" &&
    specEnv !== null &&
    !Array.isArray(specEnv)
  ) {
    (specEnv as Record<string, string>).AGY_SHIM_SET_MODE = nextShimMode;
  }
  const selection = resolveModelSelection(
    typeof options.model === "string" ? options.model : undefined,
    typeof options.reasoningLevel === "string"
      ? options.reasoningLevel
      : undefined,
  );
  session.model = selection.modelId ?? session.model;
  session.reasoningLevel = selection.reasoningLevel ?? session.reasoningLevel;
  const providerOptions: Record<string, unknown> = {
    ...optionsRecord(options.providerOptions),
    ...providerOptionsFor(session),
  };
  // Ours alone: a pick must not look like a changed launch to the bridge.
  delete providerOptions.preferredAccountLabel;
  delete providerOptions.preferredAccountUpdatedAtMs;
  const instructions =
    typeof options.instructions === "string" ? options.instructions : "";
  const filteredEnv = filterEnvVars(
    options.envVars ?? session.envVars,
    session.accountLabel !== null,
  );
  if (policyReconciles && Object.keys(filteredEnv).length === 0) {
    filteredEnv.AGY_SHIM_SET_MODE = nextShimMode;
  }
  return {
    ...withoutMenuPick(options),
    ...selection.modelId !== undefined ? { model: selection.modelId } : {},
    ...selection.reasoningLevel !== undefined
      ? { reasoningLevel: selection.reasoningLevel }
      : {},
    permissionMode: mapped.policy.permissionMode,
    permissionScope: mapped.policy.permissionScope,
    approvalReviewer: mapped.policy.approvalReviewer,
    permissionEscalation:
      mapped.policy.permissionMode === "full"
        ? null
        : options.permissionEscalation === "deny"
          ? "deny"
          : "ask",
    providerOptions,
    instructions: instructions.includes(WRITE_GUARDRAIL)
      ? instructions
      : `${instructions}${instructions.length > 0 ? "\n\n" : ""}${WRITE_GUARDRAIL}`,
    envVars: filteredEnv,
  };
}

/**
 * The launch env for `agy models` / cold ACP probes: first pooled account.
 * `bin` is the picked account's install binary (null when the only usable
 * resolution is blocked — §5 п.2), `blockReason` its log text.
 */
function maintenanceEnvAndArgs(): {
  env: Record<string, string>;
  args: string[];
  home: string | null;
  /** Pool label the pick landed on, or null on relay/direct. */
  label: string | null;
  bin: string | null;
  blockReason: string | null;
} {
  const env: Record<string, string> = {};
  const args: string[] = [];
  if (dataDir !== "" && accountsEnabled(process.env)) {
    const ledger = loadLedger(dataDir);
    const account = pickAccount(ledger, listAccounts(dataDir), null, {
      locallyAvailable: (label) => locallyAvailable(ledger, label),
    });
    if (account !== null) {
      // The pick passed the §5 gate, so a non-bin resolution here is only
      // the registry/bin racing the pick — still answered honestly.
      const resolution = resolveInstall(
        dataDir,
        ledger.accounts[account.label]?.install,
      );
      if (
        resolution.kind === "unavailable" ||
        resolution.kind === "broken"
      ) {
        return {
          env,
          args,
          home: null,
          label: account.label,
          bin: null,
          blockReason: resolution.reason,
        };
      }
      if (resolution.kind === "bin") {
        for (const [key, value] of Object.entries(resolution.env)) {
          env[key] = value;
        }
      }
      args.push("--gemini-dir", join(account.home, ".gemini"));
      Object.assign(env, fileTokenStorageEnv(process.env)); // §2.3 п.14
      if (account.proxy !== null) {
        env.HTTPS_PROXY = account.proxy;
        env.https_proxy = account.proxy;
        env.HTTP_PROXY = account.proxy;
        env.http_proxy = account.proxy;
      }
      return {
        env,
        args,
        home: account.home,
        label: account.label,
        bin:
          resolution.kind === "bin"
            ? resolution.bin
            : resolveAgyCommand(process.env),
        blockReason: null,
      };
    }
  }
  if (dataDir !== "") {
    const relay = resolveCliproxyRelay(dataDir);
    if (relay !== null) {
      const resolution = resolveInstall(dataDir, undefined);
      if (
        resolution.kind === "unavailable" ||
        resolution.kind === "broken"
      ) {
        return {
          env,
          args,
          home: null,
          label: null,
          bin: null,
          blockReason: resolution.reason,
        };
      }
      if (resolution.kind === "bin") {
        for (const [key, value] of Object.entries(resolution.env)) {
          env[key] = value;
        }
      }
      args.push("--gemini-dir", join(relay.home, ".gemini"));
      env.GEMINI_API_KEY = relay.apiKey;
      env.GOOGLE_GEMINI_BASE_URL = relay.baseUrl;
      // The relay home holds the Gemini-API settings flip — without it
      // `agy models` would run on the user's real Antigravity account.
      return {
        env,
        args,
        home: relay.home,
        label: null,
        bin:
          resolution.kind === "bin"
            ? resolution.bin
            : resolveAgyCommand(process.env),
        blockReason: null,
      };
    }
    const resolution = resolveInstall(dataDir, undefined);
    if (
      resolution.kind === "unavailable" ||
      resolution.kind === "broken"
    ) {
      return {
        env,
        args,
        home: null,
        label: null,
        bin: null,
        blockReason: resolution.reason,
      };
    }
    if (resolution.kind === "bin") {
      for (const [key, value] of Object.entries(resolution.env)) {
        env[key] = value;
      }
      return {
        env,
        args,
        home: null,
        label: null,
        bin: resolution.bin,
        blockReason: null,
      };
    }
  }
  return {
    env,
    args,
    home: null,
    label: null,
    bin: resolveAgyCommand(process.env),
    blockReason: null,
  };
}

// ---------------------------------------------------------------------------
// Model list
// ---------------------------------------------------------------------------

const EFFORT_ORDER = [
  "none",
  "low",
  "medium",
  "high",
  "xhigh",
  "ultra",
  "ultracode",
  "max",
];

/** Levels `thought_level` accepts — shared with nativeReasoning in the launch spec. */
const THOUGHT_LEVELS = ["low", "medium", "high"];

function buildModelListResult(
  rawOverride?: { id: string; displayName: string }[],
): {
  models: Record<string, unknown>[];
  selectedOnlyModels: string[];
} {
  const raw = rawOverride ?? modelCatalog?.raw ?? [];
  const families = new Map<
    string,
    { displayName: string; variants: Map<string, string>; explicit: boolean }
  >();
  for (const entry of raw) {
    const split = splitModelEffort(entry.id);
    const family = split?.model ?? entry.id;
    const effort = split?.effort ?? "medium";
    let fam = families.get(family);
    if (fam === undefined) {
      fam = {
        displayName:
          split === null
            ? entry.displayName
            : entry.displayName.replace(/\s*\([^)]*\)\s*$/u, "") || family,
        variants: new Map(),
        explicit: false,
      };
      families.set(family, fam);
    }
    fam.variants.set(effort, entry.id);
    if (split !== null) {
      fam.explicit = true;
    }
  }
  const flash = [...families.keys()].filter((id) => id.includes("flash"));
  const defaultFamily =
    flash.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))[0] ??
    families.keys().next().value ??
    "";
  // Computed for every answer and never cached: the pool changes faster than
  // the catalog (§13.11).
  let accountOptions: ReturnType<typeof modelListAccountOptions> = null;
  try {
    accountOptions = modelListAccountOptions(dataDir, [...families.keys()]);
  } catch (error) {
    log(`model/list: no account option (${String(error)})`);
  }
  const models = [...families.entries()].map(([id, fam]) => {
    // `agy models` now reports bare family ids — without a `<model>-<effort>`
    // suffix there is no per-id ladder to parse, so the family offers the
    // standard thought_level ladder instead of collapsing to medium only.
    const efforts = fam.explicit
      ? [...fam.variants.keys()].sort(
          (a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b),
        )
      : familySupportsXhigh(id)
        ? [...THOUGHT_LEVELS, "xhigh"]
        : THOUGHT_LEVELS;
    const accountOption = accountOptions?.get(id);
    return {
      id,
      model: id,
      ...(accountOption !== undefined
        ? { sessionOptions: [accountOption] }
        : {}),
      displayName: fam.displayName,
      description: "",
      supportedReasoningEfforts: efforts.map((effort) => ({
        reasoningEffort: effort,
        description: `${effort.charAt(0).toUpperCase()}${effort.slice(1)} reasoning effort`,
      })),
      defaultReasoningEffort: efforts.includes("medium")
        ? "medium"
        : (efforts[0] ?? "medium"),
      isDefault: id === defaultFamily,
    };
  });
  return { models, selectedOnlyModels: [] };
}

/**
 * Per-label budget of cold ACP discovery calls (`queryAcpSessionModels`)
 * earned by failed `agy models` probes actually executed by THIS process
 * (§2.3 п.21, ревизия 43). When a probe claim was refused and this process
 * ran no `agy models` probe for the label, cold ACP is skipped.
 */
const coldAcpBudgetByLabel = new Map<string, number>();

function grantColdAcpBudget(label: string): void {
  coldAcpBudgetByLabel.set(label, (coldAcpBudgetByLabel.get(label) ?? 0) + 1);
}

function clearColdAcpBudget(label: string): void {
  coldAcpBudgetByLabel.delete(label);
}

function consumeColdAcpBudget(label: string): boolean {
  const cur = coldAcpBudgetByLabel.get(label) ?? 0;
  if (cur <= 0) {
    return false;
  }
  if (cur === 1) {
    coldAcpBudgetByLabel.delete(label);
  } else {
    coldAcpBudgetByLabel.set(label, cur - 1);
  }
  return true;
}

function queryAgyModels(): Promise<{ id: string; displayName: string }[]> {
  return new Promise((resolve) => {
    // §2.3 п.1 (ревизия 13.2): `agy models` takes no --gemini-dir — the
    // account is addressed through HOME, like the per-account probes.
    const { env, home, label, bin, blockReason } = maintenanceEnvAndArgs();
    const isPoolAccount =
      label !== null && dataDir !== "" && accountsEnabled(process.env);
    let claimSnapshot: ProbeClaimSnapshot | null = null;
    if (isPoolAccount) {
      const ledger = loadLedger(dataDir);
      const entry = ledger.accounts[label];
      if (
        accountPriority(entry) <= 0 ||
        entry?.parkedReason !== undefined ||
        !locallyAvailable(ledger, label)
      ) {
        log(`models query skipped for ${label}: excluded by ledger/install`);
        resolve([]);
        return;
      }
      const claim = tryClaimAccountModelProbe(dataDir, label, {
        kind: "normal",
        urgent: true,
        spacingMs: COLD_PROBE_SPACING_MS,
      });
      if (!claim.claimed) {
        log(`models query skipped for ${label}: claim refused (${claim.reason})`);
        resolve([]);
        return;
      }
      claimSnapshot = claim.snapshot;
    }
    if (bin === null) {
      if (isPoolAccount && claimSnapshot !== null) {
        rollbackAccountModelProbeClaim(dataDir, label, claimSnapshot, log);
      }
      log(`models query skipped: ${blockReason ?? "install unavailable"}`);
      resolve([]);
      return;
    }
    let settled = false;
    let child: ChildProcess;
    try {
      child = spawn(
        bin,
        ["models"],
        {
          env: {
            ...process.env,
            ...env,
            ...(home !== null ? { HOME: home } : {}),
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
    } catch (err) {
      settled = true;
      if (isPoolAccount) {
        grantColdAcpBudget(label);
      }
      handleFailedAgyModelsProbe({
        label,
        exitText: "spawn-error",
        stderr: err instanceof Error ? err.message : String(err),
        isSpawnError: true,
      });
      resolve([]);
      return;
    }
    let stdout = "";
    const stderrBuf = createProbeStderrBuffer();
    const timer = setTimeout(() => {
      killProcessTreeGracefully(child);
    }, 30_000);
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderrBuf.append(chunk);
    });
    child.on("error", (err: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (isPoolAccount) {
        grantColdAcpBudget(label);
      }
      handleFailedAgyModelsProbe({
        label,
        exitText: "spawn-error",
        stderr: err.message,
        isSpawnError: true,
      });
      resolve([]);
    });
    child.on("close", (code) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      const raw = parseAgyModelsOutput(stdout);
      if (raw.length > 0) {
        if (isPoolAccount) {
          clearColdAcpBudget(label);
          recordAccountModelProbeSuccess(dataDir, label, raw, Date.now(), log);
        }
      } else {
        if (isPoolAccount) {
          grantColdAcpBudget(label);
        }
        handleFailedAgyModelsProbe({
          label,
          exitText: code !== null ? String(code) : "signal",
          stderr: stderrBuf.text,
          isSpawnError: false,
        });
      }
      resolve(raw);
    });
  });
}

/** Serial for the models-probe shim nonce (per-spawn stderr file name). */
let modelsProbeSeq = 0;

/**
 * Cold-path discovery against a live `agy acp`: session/new's configOptions
 * name the selectable model values when `agy models` cannot answer.
 */
function queryAcpSessionModels(): Promise<{ id: string; displayName: string }[]> {
  return new Promise((resolve) => {
    const { env, args, label, bin, blockReason } = maintenanceEnvAndArgs();
    if (label !== null && dataDir !== "" && accountsEnabled(process.env)) {
      if (!consumeColdAcpBudget(label)) {
        log(
          `acp models query skipped for ${label}: no failed agy models probe in this process`,
        );
        resolve([]);
        return;
      }
    }
    if (bin === null) {
      log(`acp models query skipped: ${blockReason ?? "install unavailable"}`);
      resolve([]);
      return;
    }
    const probeSeq = `${process.pid}-${++modelsProbeSeq}`;
    const controlFile = join(shimDir(), `ctl-models-${probeSeq}.ndjson`);
    const cleanupControlFile = () => {
      try {
        unlinkSync(controlFile);
      } catch {
        // ENOENT is expected when the shim cleaned up on orderly shutdown.
      }
    };
    let child;
    try {
      child = spawn(process.execPath, [materializeShim(), "acp", ...args], {
        env: {
          ...process.env,
          ...env,
          ...shimRuntimeEnv(),
          AGY_SHIM_REAL_BIN: bin,
          AGY_SHIM_EVENTS: eventsFilePath(),
          AGY_SHIM_CONTROL: controlFile,
          AGY_SHIM_THREAD_ID: "__models__",
          // Unique per probe: concurrent probes sharing one name would
          // write the same stderr-<id>-<nonce>.log / ctl-models-<seq>.ndjson
          // and an orderly probe would delete a sibling's file mid-write.
          AGY_SHIM_NONCE: `models-${probeSeq}`,
          AGY_SHIM_SET_MODE: "",
        },
        stdio: ["pipe", "pipe", "ignore"],
      });
    } catch {
      cleanupControlFile();
      resolve([]);
      return;
    }
    let settled = false;
    let tail = "";
    const pending = new Map<
      number,
      {
        resolve: (value: { result: unknown; error: unknown }) => void;
        reject: (err: Error) => void;
        timer: NodeJS.Timeout;
      }
    >();
    let nextId = 1;
    const rejectAllPending = (err: Error) => {
      for (const [id, entry] of pending) {
        clearTimeout(entry.timer);
        pending.delete(id);
        entry.reject(err);
      }
    };
    const finish = (models: { id: string; displayName: string }[]) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(models);
    };
    const timer = setTimeout(() => {
      rejectAllPending(new Error("probe timeout"));
      killProcessTreeGracefully(child);
      finish([]);
    }, 15_000);
    timer.unref?.();
    const send = (method: string, params: Record<string, unknown>) =>
      new Promise<{ result: unknown; error: unknown }>((res, rej) => {
        if (settled) {
          rej(new Error("probe closed"));
          return;
        }
        const id = nextId++;
        const reqTimer = setTimeout(() => {
          pending.delete(id);
          rej(new Error("timeout"));
        }, 14_000);
        reqTimer.unref?.();
        pending.set(id, { resolve: res, reject: rej, timer: reqTimer });
        try {
          child.stdin.write(
            `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
          );
        } catch (err) {
          clearTimeout(reqTimer);
          pending.delete(id);
          rej(err instanceof Error ? err : new Error(String(err)));
        }
      });
    child.stdin?.on("error", () => {});
    child.once("error", (err) => {
      log(`acp models query child error: ${err.message}`);
      rejectAllPending(err);
      cleanupControlFile();
      finish([]);
    });
    child.once("exit", (code, signal) => {
      rejectAllPending(
        new Error(`probe exited (${code ?? signal ?? "unknown"})`),
      );
      cleanupControlFile();
      finish([]);
    });
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      tail += chunk;
      for (;;) {
        const nl = tail.indexOf("\n");
        if (nl === -1) {
          break;
        }
        const line = tail.slice(0, nl);
        tail = tail.slice(nl + 1);
        try {
          const msg = JSON.parse(line) as {
            id?: number;
            result?: unknown;
            error?: unknown;
          };
          if (typeof msg.id === "number") {
            const entry = pending.get(msg.id);
            if (entry !== undefined) {
              clearTimeout(entry.timer);
              pending.delete(msg.id);
              entry.resolve({ result: msg.result, error: msg.error });
            }
          }
        } catch {
          // Non-JSON noise.
        }
      }
    });
    void (async () => {
      try {
        await send("initialize", {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: "bb", version: "1" },
        });
        const newResp = await send("session/new", {
          cwd: process.cwd(),
          mcpServers: [],
        });
        // §2.3 п.11 (ревизия 14): the probe reads session/new's error — a
        // VALIDATION_REQUIRED/ToS refusal parks the maintenance pick; the
        // probe reports nothing (the §8 cache fallback covers the list).
        if (newResp.error !== undefined && newResp.error !== null) {
          const errorText = errorMessageOf(newResp.error);
          const parkedCause = parkedCauseOf(errorText);
          if (dataDir !== "" && label !== null && parkedCause !== null) {
            parkAccountPermanently(
              label,
              parkedCause,
              errorText.slice(0, 300),
            );
            log(
              `models probe: account ${label} parked (${parkedCause}) on session/new refusal${parkedCause === "validation-required" ? "; owner verifies the account in a browser: https://support.google.com/accounts/answer/185833" : ""}`,
            );
          } else if (
            dataDir !== "" &&
            label !== null &&
            isAccountIneligible(errorText)
          ) {
            // §2.3 п.11 (ревизия 38): the eligibility family splits the same
            // way here — a verify request/link parks permanently through the
            // single parkAccountPermanently stamp (far-future cooldownUntilMs),
            // any other refusal cools for the 2h location window; the mass-park
            // breaker is checked first.
            const ledger = loadLedger(dataDir);
            if (checkIneligibleBreaker(ledger, Date.now())) {
              log(
                `models probe: ineligible breaker open; not parking ${label}`,
              );
            } else if (hasVerificationRequest(errorText)) {
              parkAccountPermanently(
                label,
                "validation-required",
                errorText.slice(0, 300),
              );
              log(
                `models probe: account ${label} parked (validation-required) on session/new refusal; owner verifies the account in a browser: https://support.google.com/accounts/answer/185833`,
              );
            } else {
              markAccountCooldown(
                ledger,
                label,
                Date.now() + ineligibleCooldownMs(true),
                errorText.slice(0, 300),
              );
              markAccountIneligible(ledger, label);
              saveLedger(dataDir, ledger);
              log(
                `models probe: account ${label} cooled 2h (location) on session/new refusal`,
              );
            }
          }
          finish([]);
          return;
        }
        const session = newResp.result as {
          configOptions?: {
            id?: string;
            options?: { value?: string; name?: string }[];
          }[];
        } | null;
        const options =
          session?.configOptions?.find((c) => c.id === "model")?.options ?? [];
        finish(
          options
            .filter((o) => typeof o.value === "string" && o.value.length > 0)
            .map((o) => ({
              id: o.value as string,
              displayName: (o.name as string) ?? (o.value as string),
            })),
        );
      } catch {
        finish([]);
      } finally {
        clearTimeout(timer);
        rejectAllPending(new Error("probe finished"));
        killProcessTreeGracefully(child);
      }
    })();
  });
}

// ---------------------------------------------------------------------------
// Per-account model catalog (spec §2.3, ADR-0030)
// ---------------------------------------------------------------------------

/** At most one `agy models` probe runs at a time in this process (§2.3 п.21). */
const MAX_MODEL_PROBES = 1;
/** Rolling stderr tail buffer kept for `agy models` failure diagnosis (§2.3 п.1). */
const PROBE_STDERR_BUFFER_CHARS = 16_384;
/** Redacted stderr tail length written to the probe failure log line (§2.3 п.1). */
const PROBE_STDERR_LOG_CHARS = 400;
/** Polling interval while waiting on another process's `in-flight` probe (§2.3 п.21). */
const FOREIGN_IN_FLIGHT_POLL_MS = 250;

/**
 * Background spacing between different accounts' probes (§2.3 п.21, рев. 43).
 * Overridable in offline harnesses via `AGY_GLOBAL_PROBE_SPACING_MS` (integer >= 0).
 */
function backgroundProbeSpacingMs(): number {
  const raw = process.env.AGY_GLOBAL_PROBE_SPACING_MS?.trim();
  if (raw !== undefined && /^\d+$/u.test(raw)) {
    const parsed = Number(raw);
    if (Number.isSafeInteger(parsed) && parsed >= 0) {
      return parsed;
    }
  }
  return GLOBAL_PROBE_SPACING_MS;
}

/** Random jitter added when arming the background probe timer (0..spacing/4). */
function backgroundProbeJitterMs(spacingMs: number): number {
  if (spacingMs <= 0) {
    return 0;
  }
  const maxJitter = Math.floor(spacingMs / 4);
  return Math.floor(Math.random() * (maxJitter + 1));
}

const modelProbes = {
  running: 0,
  runningLabel: null as string | null,
  runningUrgent: false,
  urgentQueue: new Map<string, ProbeClaimKind>(),
  bgQueue: new Map<string, ProbeClaimKind>(),
  urgentTimer: null as ReturnType<typeof setTimeout> | null,
  bgTimer: null as ReturnType<typeof setTimeout> | null,
  urgentWaiters: [] as (() => void)[],
  progressListeners: new Set<() => void>(),
};

function hasLocalUrgentWork(): boolean {
  return (
    modelProbes.urgentQueue.size > 0 ||
    (modelProbes.running > 0 && modelProbes.runningUrgent)
  );
}

function notifyUrgentWaitersIfIdle(): void {
  if (!hasLocalUrgentWork()) {
    for (const waiter of modelProbes.urgentWaiters.splice(0)) {
      waiter();
    }
  }
}

function demoteUrgentProbesToBackground(labels: readonly string[]): void {
  let moved = false;
  for (const label of labels) {
    const kind = modelProbes.urgentQueue.get(label);
    if (kind !== undefined) {
      modelProbes.urgentQueue.delete(label);
      if (
        kind === "normal" &&
        !modelProbes.bgQueue.has(label) &&
        modelProbes.runningLabel !== label
      ) {
        modelProbes.bgQueue.set(label, "normal");
      }
      moved = true;
    }
  }
  if (moved) {
    notifyUrgentWaitersIfIdle();
  }
}

/**
 * Reconcile `parkedReason` in the ledger against `probeState.observedParked`
 * (§2.3 п.21): stamps `observedParked: true` once when parked, and clears +
 * resets `nextEligibleAtMs = 0` / `consecutiveFailures = 0` + invalidates the
 * merged cache when `parkedReason` is removed. Queues the highest-priority
 * unparked account urgently and the rest in the background.
 */
function syncObservedParked(ledger: AccountsLedger): boolean {
  if (dataDir === "" || !accountsEnabled(process.env)) {
    return false;
  }
  const accounts = listAccounts(dataDir);
  const { unparked } = syncObservedParkedAccounts(
    dataDir,
    ledger,
    accounts,
    log,
  );
  if (unparked.length === 0) {
    return false;
  }
  invalidateModelCatalogCache();
  const now = Date.now();
  const eligible = unparked
    .filter((label) => {
      const entry = ledger.accounts[label];
      return (
        accountPriority(entry) > 0 &&
        entry?.parkedReason === undefined &&
        locallyAvailable(ledger, label) &&
        soonestCooldownEndMs(entry) - now <= ACCOUNT_MODELS_TTL_MS
      );
    })
    .sort(
      (a, b) =>
        accountPriority(ledger.accounts[b]) -
          accountPriority(ledger.accounts[a]) || a.localeCompare(b),
    );
  for (let i = 0; i < eligible.length; i += 1) {
    enqueueModelProbe(eligible[i], {
      kind: "normal",
      urgent: i === 0,
    });
  }
  return true;
}

/**
 * Load the per-account catalog and lazily queue background refreshes for
 * eligible accounts whose record is missing, stale, or explicitly reset
 * (`probeState.nextEligibleAtMs === 0`). Never polled (§2.3 п.1): priority 0,
 * parked accounts (any `parkedReason`), unavailable installs, and accounts
 * cooling down past the record's whole TTL for every quota group.
 */
function accountModelCatalog(): AccountModelCatalog {
  if (dataDir === "" || !accountsEnabled(process.env)) {
    return {};
  }
  const ledger = loadLedger(dataDir);
  syncObservedParked(ledger);
  const catalog = loadAccountModels(dataDir);
  const now = Date.now();
  for (const account of listAccounts(dataDir)) {
    const entry = ledger.accounts[account.label];
    if (accountPriority(entry) <= 0) {
      continue;
    }
    if (entry?.parkedReason !== undefined) {
      continue;
    }
    // §5 п.3: an account whose install cannot run here is never probed.
    if (!locallyAvailable(ledger, account.label)) {
      continue;
    }
    if (soonestCooldownEndMs(entry) - now > ACCOUNT_MODELS_TTL_MS) {
      continue;
    }
    const record = Object.hasOwn(catalog, account.label)
      ? catalog[account.label]
      : undefined;
    const ps = record?.probeState;
    const explicitReset = ps !== undefined && ps.nextEligibleAtMs === 0;
    const isFresh =
      record !== undefined &&
      record.raw.length > 0 &&
      record.atMs > 0 &&
      now - record.atMs <= ACCOUNT_MODELS_TTL_MS;
    if (isFresh && !explicitReset) {
      continue;
    }
    if (isProbeStateInFlight(ps, now) || isProbeStateBackedOff(ps, now)) {
      continue;
    }
    enqueueModelProbe(account.label, { kind: "normal", urgent: false });
  }
  return catalog;
}

function enqueueModelProbe(
  label: string,
  options: { kind?: ProbeClaimKind; urgent?: boolean; front?: boolean } = {},
): void {
  const kind: ProbeClaimKind = options.kind ?? "normal";
  const urgent =
    options.urgent === true || kind === "license" || kind === "cooldown-lift";
  if (modelProbes.runningLabel === label) {
    if (urgent) {
      modelProbes.runningUrgent = true;
    }
    return;
  }
  if (urgent) {
    modelProbes.bgQueue.delete(label);
    const existing = modelProbes.urgentQueue.get(label);
    const mergedKind: ProbeClaimKind =
      existing !== undefined && existing !== "normal" && kind === "normal"
        ? existing
        : kind;
    if (options.front === true) {
      const next = new Map<string, ProbeClaimKind>();
      next.set(label, mergedKind);
      for (const [k, v] of modelProbes.urgentQueue) {
        if (k !== label) {
          next.set(k, v);
        }
      }
      modelProbes.urgentQueue = next;
    } else if (existing === undefined || existing !== mergedKind) {
      modelProbes.urgentQueue.set(label, mergedKind);
    }
  } else {
    if (modelProbes.urgentQueue.has(label) || modelProbes.bgQueue.has(label)) {
      return;
    }
    modelProbes.bgQueue.set(label, kind);
  }
  pumpModelProbes();
}

/**
 * Queue an immediate out-of-band `agy models` probe at the front of the urgent
 * queue after an account is cooled on a `#3501` license refusal (§2.3 пп. 11, 21).
 * The 5-minute throttle, in-flight check, held-refusal 6h silence, and 1.5s
 * spacing are enforced atomically in `tryClaimAccountModelProbe`.
 */
function scheduleLicenseRefusalProbe(label: string): void {
  if (dataDir === "" || !accountsEnabled(process.env)) {
    return;
  }
  const ledger = loadLedger(dataDir);
  const entry = ledger.accounts[label];
  if (accountPriority(entry) <= 0 || entry?.parkedReason !== undefined) {
    return;
  }
  if (!locallyAvailable(ledger, label)) {
    return;
  }
  if (accountByLabel(listAccounts(dataDir), label) === null) {
    return;
  }
  enqueueModelProbe(label, { kind: "license", urgent: true, front: true });
}

function launchClaimedModelProbe(
  account: AccountHome,
  claimSnapshot: ProbeClaimSnapshot,
  urgent: boolean,
): void {
  modelProbes.running += 1;
  modelProbes.runningLabel = account.label;
  modelProbes.runningUrgent = urgent;
  runModelProbe(account, claimSnapshot, () => {
    modelProbes.running -= 1;
    modelProbes.runningLabel = null;
    modelProbes.runningUrgent = false;
    // Notify progress listeners BEFORE pumping so model-refusal early-stop can
    // demote remaining urgent siblings before the next probe starts (§2.3 п.21).
    for (const listener of [...modelProbes.progressListeners]) {
      listener();
    }
    pumpModelProbes();
    notifyUrgentWaitersIfIdle();
  });
}

function pumpModelProbes(): void {
  if (dataDir === "" || !accountsEnabled(process.env)) {
    return;
  }
  if (modelProbes.running >= MAX_MODEL_PROBES) {
    return;
  }

  // Priority 1: urgent queue (cold start, model refusal, license, cooldown-lift, unpark).
  while (modelProbes.urgentQueue.size > 0) {
    if (modelProbes.urgentTimer !== null) {
      clearTimeout(modelProbes.urgentTimer);
      modelProbes.urgentTimer = null;
    }
    const first = modelProbes.urgentQueue.entries().next().value as
      | [string, ProbeClaimKind]
      | undefined;
    if (first === undefined) {
      break;
    }
    const [label, kind] = first;
    const ledger = loadLedger(dataDir);
    const entry = ledger.accounts[label];
    const account = accountByLabel(listAccounts(dataDir), label);
    const now = Date.now();
    if (
      account === null ||
      accountPriority(entry) <= 0 ||
      entry?.parkedReason !== undefined ||
      !locallyAvailable(ledger, label) ||
      (kind === "normal" &&
        soonestCooldownEndMs(entry) - now > ACCOUNT_MODELS_TTL_MS)
    ) {
      modelProbes.urgentQueue.delete(label);
      continue;
    }
    const claim = tryClaimAccountModelProbe(dataDir, label, {
      kind,
      urgent: true,
      spacingMs: COLD_PROBE_SPACING_MS,
      nowMs: now,
    });
    if (claim.claimed) {
      modelProbes.urgentQueue.delete(label);
      launchClaimedModelProbe(account, claim.snapshot, true);
      return;
    }
    if (claim.reason === "spacing") {
      // Keep the label in the urgent queue until its spacing slot opens.
      const waitMs = Math.max(10, claim.retryAfterMs ?? COLD_PROBE_SPACING_MS);
      modelProbes.urgentTimer = setTimeout(() => {
        modelProbes.urgentTimer = null;
        pumpModelProbes();
      }, waitMs);
      modelProbes.urgentTimer.unref?.();
      return;
    }
    // Any other refusal (lock-busy, in-flight, fresh, backoff, throttle) drops the label.
    modelProbes.urgentQueue.delete(label);
  }

  notifyUrgentWaitersIfIdle();

  // Priority 2: background queue — single unref timer spaced by `lastGlobalProbeAtMs`.
  if (modelProbes.bgTimer !== null) {
    return;
  }
  while (modelProbes.bgQueue.size > 0) {
    const first = modelProbes.bgQueue.entries().next().value as
      | [string, ProbeClaimKind]
      | undefined;
    if (first === undefined) {
      break;
    }
    const [label, kind] = first;
    const spacingMs = backgroundProbeSpacingMs();
    const now = Date.now();
    const lastGlobal = getLastGlobalProbeAtMs(dataDir, now);
    if (spacingMs > 0 && lastGlobal > 0 && now - lastGlobal < spacingMs) {
      const delayMs =
        Math.max(10, spacingMs - (now - lastGlobal)) +
        backgroundProbeJitterMs(spacingMs);
      modelProbes.bgTimer = setTimeout(() => {
        modelProbes.bgTimer = null;
        pumpModelProbes();
      }, delayMs);
      modelProbes.bgTimer.unref?.();
      return;
    }
    const ledger = loadLedger(dataDir);
    const entry = ledger.accounts[label];
    const account = accountByLabel(listAccounts(dataDir), label);
    if (
      account === null ||
      accountPriority(entry) <= 0 ||
      entry?.parkedReason !== undefined ||
      !locallyAvailable(ledger, label) ||
      soonestCooldownEndMs(entry) - now > ACCOUNT_MODELS_TTL_MS
    ) {
      modelProbes.bgQueue.delete(label);
      continue;
    }
    const claim = tryClaimAccountModelProbe(dataDir, label, {
      kind,
      urgent: false,
      spacingMs,
      nowMs: now,
    });
    if (claim.claimed) {
      modelProbes.bgQueue.delete(label);
      launchClaimedModelProbe(account, claim.snapshot, false);
      return;
    }
    if (claim.reason === "spacing") {
      const delayMs =
        Math.max(10, claim.retryAfterMs ?? spacingMs) +
        backgroundProbeJitterMs(spacingMs);
      modelProbes.bgTimer = setTimeout(() => {
        modelProbes.bgTimer = null;
        pumpModelProbes();
      }, delayMs);
      modelProbes.bgTimer.unref?.();
      return;
    }
    modelProbes.bgQueue.delete(label);
  }
}

/**
 * Rolling stderr tail buffer for `agy models` probes (§2.3 п.1, ревизия 35):
 * keeps at most the last `PROBE_STDERR_BUFFER_CHARS` (16 384) characters. When
 * trimming cuts inside a non-whitespace run (`\S+` — never `\b`, which splits
 * tokens on `.`, `-`, `+`, `~`), the entire remaining fragment up to the first
 * whitespace character is dropped so a sliced token (<24 chars left) cannot
 * survive unredacted.
 */
function createProbeStderrBuffer(): {
  readonly text: string;
  append(chunk: string): void;
} {
  let buf = "";
  let droppingWord = false;
  return {
    get text() {
      return buf;
    },
    append(chunk: string) {
      if (chunk.length === 0) {
        return;
      }
      let nextChunk = chunk;
      if (droppingWord) {
        const wsIdx = nextChunk.search(/\s/u);
        if (wsIdx === -1) {
          return;
        }
        droppingWord = false;
        nextChunk = nextChunk.slice(wsIdx);
      }
      const combined = buf + nextChunk;
      if (combined.length <= PROBE_STDERR_BUFFER_CHARS) {
        buf = combined;
        return;
      }
      const cutIndex = combined.length - PROBE_STDERR_BUFFER_CHARS;
      const cutInsideWord =
        cutIndex > 0 &&
        !/\s/u.test(combined[cutIndex - 1]) &&
        !/\s/u.test(combined[cutIndex]);
      let tail = combined.slice(cutIndex);
      if (cutInsideWord) {
        const wsIdx = tail.search(/\s/u);
        if (wsIdx === -1) {
          buf = "";
          droppingWord = true;
          return;
        }
        tail = tail.slice(wsIdx);
      }
      buf = tail;
    },
  };
}

/**
 * Mask token-looking runs across the WHOLE buffer first, flatten newlines to
 * ` | `, then take the last `PROBE_STDERR_LOG_CHARS` (400) characters so
 * truncation can never slice a token and leak its fragment (§2.3 п.1, рев. 35).
 */
function formatProbeStderrTail(rawBuffer: string): string {
  const redacted = rawBuffer
    .replace(/[A-Za-z0-9_\-.+~]{24,}/gu, "<redacted>")
    .trim()
    .replace(/\r?\n+/gu, " | ");
  if (redacted.length <= PROBE_STDERR_LOG_CHARS) {
    return redacted;
  }
  return redacted.slice(-PROBE_STDERR_LOG_CHARS).trim();
}

type ProbeFailureCause =
  | "validation-required"
  | "tos-disabled"
  | "unrecognized";

/**
 * Classify failed `agy models` stderr before masking (§2.3 п.11, ревизия 35):
 * only explicit verification or ToS refusal text yields a parking cause. A
 * bare `accounts.google.com` sign-in prompt outside an eligibility block,
 * location refusal, `#3501` without verification request, network error, or
 * timeout all stay `unrecognized`.
 */
function classifyProbeStderr(rawBuffer: string): {
  cause: ProbeFailureCause;
  diagnostic: string;
} {
  if (isValidationRequired(rawBuffer)) {
    return {
      cause: "validation-required",
      diagnostic: formatProbeStderrTail(rawBuffer).slice(-300).trim(),
    };
  }
  const block = ineligibleStderrBlock(rawBuffer);
  if (block !== null && hasVerificationRequest(block)) {
    const redactedBlock = block
      .replace(/[A-Za-z0-9_\-.+~]{24,}/gu, "<redacted>")
      .trim()
      .replace(/\r?\n+/gu, " | ");
    return {
      cause: "validation-required",
      diagnostic: redactedBlock.slice(0, 300).trim(),
    };
  }
  if (isTosDisabled(rawBuffer)) {
    return {
      cause: "tos-disabled",
      diagnostic: formatProbeStderrTail(rawBuffer).slice(-300).trim(),
    };
  }
  return { cause: "unrecognized", diagnostic: "" };
}

/**
 * Shared failure handler for both `runModelProbe` and `queryAgyModels`
 * (§2.3 пп. 1, 11, ревизия 35, PLUG-613). Fires at most once per probe and
 * only on failure. When `label` is null (direct/relay `queryAgyModels`), logs
 * only. When `cause` is explicit (`validation-required` / `tos-disabled`),
 * checks synchronously on fresh `loadLedger`:
 *   already parked -> breaker (excluding self) -> probe parking limit (2/6h) -> parkAccountPermanently.
 * Unrecognized failures never park and increment `probeFailure` in
 * `accounts-models.json`.
 */
function handleFailedAgyModelsProbe(args: {
  label: string | null;
  exitText: string;
  stderr: string;
  isSpawnError: boolean;
}): void {
  const { label, exitText, stderr, isSpawnError } = args;
  const { cause, diagnostic } = isSpawnError
    ? { cause: "unrecognized" as const, diagnostic: "" }
    : classifyProbeStderr(stderr);
  const tail = formatProbeStderrTail(stderr);
  const labelTag = label ?? "default";
  log(
    `models probe for ${labelTag} failed: exit ${exitText} cause=${cause}` +
      (tail !== "" ? ` — ${tail}` : ""),
  );
  if (label === null || dataDir === "" || !accountsEnabled(process.env)) {
    return;
  }
  if (cause === "validation-required" || cause === "tos-disabled") {
    const now = Date.now();
    const ledger = loadLedger(dataDir);
    if (ledger.accounts[label]?.parkedReason !== undefined) {
      recordAccountModelProbeParked(dataDir, label, cause, now, log);
      return;
    }
    if (checkIneligibleBreaker(ledger, now, label)) {
      recordAccountModelProbeHeldRefusal(dataDir, label, cause, now, log);
      log(
        `models probe: ineligible breaker open; not parking ${label} (${cause})`,
      );
      return;
    }
    if (isProbeParkingLimitReached(ledger, now)) {
      recordAccountModelProbeHeldRefusal(dataDir, label, cause, now, log);
      log(
        `models probe: parking limit reached; not parking ${label} (${cause})`,
      );
      return;
    }
    parkAccountPermanently(
      label,
      cause,
      diagnostic || `agy models probe refused (${cause})`,
    );
    recordAccountModelProbeParked(dataDir, label, cause, now, log);
    log(
      `models probe: account ${label} parked (${cause}) on agy models refusal` +
        (cause === "validation-required"
          ? "; owner verifies the account in a browser: https://support.google.com/accounts/answer/185833"
          : ""),
    );
    return;
  }
  const { failure, shouldAlert } = recordAccountModelProbeUnrecognizedFailure(
    dataDir,
    label,
    Date.now(),
    log,
  );
  if (shouldAlert) {
    log(
      `models probe for ${label} keeps failing without a recognized cause: ${failure.count} in a row since ${new Date(failure.sinceMs).toISOString()}` +
        (tail !== "" ? ` — ${tail}` : ""),
    );
  }
}

function runModelProbe(
  account: AccountHome,
  claimSnapshot: ProbeClaimSnapshot,
  done: () => void,
): void {
  // §6 п.6: the probe runs the account's own install binary — never the
  // default's — and an unavailable install rolls back the pre-spawn claim
  // without incrementing failures (§2.3 п.21, ревизия 43).
  const resolution =
    dataDir !== ""
      ? resolveInstall(
          dataDir,
          loadLedger(dataDir).accounts[account.label]?.install,
        )
      : ({ kind: "legacy" } as InstallResolution);
  if (
    resolution.kind === "unavailable" ||
    resolution.kind === "broken"
  ) {
    rollbackAccountModelProbeClaim(dataDir, account.label, claimSnapshot, log);
    noteInstallUnavailable(account.label, resolution.reason);
    done();
    return;
  }
  const bin =
    resolution.kind === "bin"
      ? resolution.bin
      : resolveAgyCommand(process.env);
  let settled = false;
  let child: ChildProcess;
  try {
    // §2.3 п.1 (ревизия 13.2): --gemini-dir exists only on `agy acp`;
    // `agy models` is addressed through the account's HOME (plus its proxy).
    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...(resolution.kind === "bin" ? resolution.env : {}),
      ...fileTokenStorageEnv(process.env), // §2.3 п.14
      HOME: account.home,
      ...(account.proxy !== null
        ? {
            HTTPS_PROXY: account.proxy,
            https_proxy: account.proxy,
            HTTP_PROXY: account.proxy,
            http_proxy: account.proxy,
          }
        : {}),
    };
    delete childEnv.GEMINI_API_KEY;
    delete childEnv.GOOGLE_GEMINI_BASE_URL;
    child = spawn(
      bin,
      ["models"],
      {
        env: childEnv,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
  } catch (err) {
    settled = true;
    grantColdAcpBudget(account.label);
    handleFailedAgyModelsProbe({
      label: account.label,
      exitText: "spawn-error",
      stderr: err instanceof Error ? err.message : String(err),
      isSpawnError: true,
    });
    done();
    return;
  }
  let stdout = "";
  const stderrBuf = createProbeStderrBuffer();
  const timer = setTimeout(() => {
    killProcessTreeGracefully(child);
  }, 30_000);
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    stderrBuf.append(chunk);
  });
  child.on("error", (err: Error) => {
    if (settled) {
      return;
    }
    settled = true;
    clearTimeout(timer);
    grantColdAcpBudget(account.label);
    handleFailedAgyModelsProbe({
      label: account.label,
      exitText: "spawn-error",
      stderr: err.message,
      isSpawnError: true,
    });
    done();
  });
  child.on("close", (code) => {
    if (settled) {
      return;
    }
    settled = true;
    clearTimeout(timer);
    const raw = parseAgyModelsOutput(stdout);
    // An empty or failed answer never overwrites a previous valid record.
    // A valid catalog never parks the account regardless of stderr (§2.3 п.1).
    if (raw.length > 0) {
      clearColdAcpBudget(account.label);
      recordAccountModelProbeSuccess(
        dataDir,
        account.label,
        raw,
        Date.now(),
        log,
      );
      const missingInMemory =
        modelCatalog !== null &&
        raw.some((r) => !modelCatalog!.raw.some((m) => m.id === r.id));
      let missingOnDisk = false;
      if (!missingInMemory && dataDir !== "") {
        try {
          const disk = JSON.parse(
            readFileSync(modelDiskCachePath(), "utf8"),
          ) as { raw?: { id?: string }[] };
          if (
            Array.isArray(disk.raw) &&
            raw.some((r) => !disk.raw!.some((m) => m?.id === r.id))
          ) {
            missingOnDisk = true;
          }
        } catch {
          // No disk cache file.
        }
      }
      if (missingInMemory || missingOnDisk) {
        invalidateModelCatalogCache();
      }
      log(`models catalog for ${account.label}: ${raw.length} entries`);
    } else {
      grantColdAcpBudget(account.label);
      handleFailedAgyModelsProbe({
        label: account.label,
        exitText: code !== null ? String(code) : "signal",
        stderr: stderrBuf.text,
        isSpawnError: false,
      });
    }
    done();
  });
}

function hasForeignInFlightOnDisk(labels: readonly string[]): boolean {
  if (labels.length === 0 || dataDir === "") {
    return false;
  }
  const catalog = loadAccountModels(dataDir);
  const now = Date.now();
  return labels.some(
    (label) =>
      label !== modelProbes.runningLabel &&
      isProbeStateInFlight(catalog[label]?.probeState, now),
  );
}

/** §2.3 п.9: a cold-start or model-refusal pick waits on urgent probes at most this long. */
const MODEL_PICK_PROBE_WAIT_MS = 30_000;

/**
 * Wait for local urgent probes and any watched foreign `in-flight` probes on
 * disk (polled every 250 ms), capped at `MODEL_PICK_PROBE_WAIT_MS` (30 s) and
 * optionally stopping early when `stopWhen` becomes true (§2.3 п.21). Never
 * waits on the background queue.
 */
function waitModelProbesBounded(options: {
  watchLabels?: readonly string[];
  stopWhen?: () => boolean;
  demoteOnFinish?: readonly string[];
} = {}): Promise<void> {
  const watchLabels = options.watchLabels ?? [];
  const stopWhen = options.stopWhen;
  const demoteOnFinish = options.demoteOnFinish ?? [];

  const isDone = (): boolean => {
    if (stopWhen?.() === true) {
      return true;
    }
    return !hasLocalUrgentWork() && !hasForeignInFlightOnDisk(watchLabels);
  };

  if (isDone()) {
    if (demoteOnFinish.length > 0) {
      demoteUrgentProbesToBackground(demoteOnFinish);
    }
    return Promise.resolve();
  }

  return new Promise<void>((resolve) => {
    let settled = false;
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    let deadlineTimer: ReturnType<typeof setTimeout> | null = null;

    const finish = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (pollTimer !== null) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      if (deadlineTimer !== null) {
        clearTimeout(deadlineTimer);
        deadlineTimer = null;
      }
      modelProbes.progressListeners.delete(check);
      const idx = modelProbes.urgentWaiters.indexOf(check);
      if (idx >= 0) {
        modelProbes.urgentWaiters.splice(idx, 1);
      }
      if (demoteOnFinish.length > 0) {
        demoteUrgentProbesToBackground(demoteOnFinish);
      }
      resolve();
    };

    const check = (): void => {
      if (isDone()) {
        finish();
      }
    };

    modelProbes.progressListeners.add(check);
    modelProbes.urgentWaiters.push(check);

    if (watchLabels.length > 0) {
      pollTimer = setInterval(check, FOREIGN_IN_FLIGHT_POLL_MS);
      pollTimer.unref?.();
    }

    deadlineTimer = setTimeout(finish, MODEL_PICK_PROBE_WAIT_MS);
    deadlineTimer.unref?.();
  });
}

/**
 * §2.3 п.10: queue a background `agy models` probe for an account a refusal
 * just disproved (subject to §2.3 п.1 exclusions and shared claim п.21).
 */
function maybeProbeCatalog(label: string): void {
  if (dataDir === "" || !accountsEnabled(process.env)) {
    return;
  }
  const ledger = loadLedger(dataDir);
  const entry = ledger.accounts[label];
  if (accountPriority(entry) <= 0 || entry?.parkedReason !== undefined) {
    return;
  }
  if (!locallyAvailable(ledger, label)) {
    return;
  }
  if (soonestCooldownEndMs(entry) - Date.now() > ACCOUNT_MODELS_TTL_MS) {
    return;
  }
  if (accountByLabel(listAccounts(dataDir), label) !== null) {
    enqueueModelProbe(label, { kind: "normal", urgent: false });
  }
}

/**
 * §2.3 п.9 / п.21 cold start: no eligible account's record names `family`
 * while at least one has no usable record (`raw` empty). Enqueues those
 * recordless accounts into the urgent queue (1.5 s spacing, one at a time)
 * and returns the labels worth waiting on (including foreign `in-flight`).
 */
function coldStartNeedsProbes(family: string): {
  needsWait: boolean;
  watchLabels: string[];
} {
  if (dataDir === "" || !accountsEnabled(process.env)) {
    return { needsWait: false, watchLabels: [] };
  }
  const ledger = loadLedger(dataDir);
  const catalog = accountModelCatalog();
  const now = Date.now();
  let supporter = false;
  const unknownLabels: string[] = [];
  for (const account of listAccounts(dataDir)) {
    const entry = ledger.accounts[account.label];
    if (accountPriority(entry) <= 0) {
      continue;
    }
    if (entry?.parkedReason !== undefined) {
      continue;
    }
    if (!locallyAvailable(ledger, account.label)) {
      continue;
    }
    if (soonestCooldownEndMs(entry) - now > ACCOUNT_MODELS_TTL_MS) {
      continue;
    }
    const record = Object.hasOwn(catalog, account.label)
      ? catalog[account.label]
      : undefined;
    if (record !== undefined && record.families.includes(family)) {
      supporter = true;
      continue;
    }
    if (record === undefined || record.families.length === 0) {
      unknownLabels.push(account.label);
    }
  }
  if (supporter || unknownLabels.length === 0) {
    return { needsWait: false, watchLabels: [] };
  }
  const watchLabels: string[] = [];
  for (const label of unknownLabels) {
    const ps = catalog[label]?.probeState;
    if (isProbeStateInFlight(ps, now)) {
      watchLabels.push(label);
      if (modelProbes.runningLabel === label) {
        modelProbes.runningUrgent = true;
      }
      continue;
    }
    if (isProbeStateBackedOff(ps, now)) {
      continue;
    }
    watchLabels.push(label);
    enqueueModelProbe(label, { kind: "normal", urgent: true });
  }
  const needsWait =
    watchLabels.length > 0 &&
    (hasLocalUrgentWork() || hasForeignInFlightOnDisk(watchLabels));
  return { needsWait, watchLabels };
}

/**
 * §2.3 п.5 / п.21 model-refusal urgent queue: only accounts with a stale or
 * empty catalog whose previous catalog names `family` (or `raw` is empty),
 * without a fresh `unsupported` mark for `family`. Ordered by `priority` desc,
 * then label asc.
 */
function queueModelRefusalUrgentProbes(
  family: string,
  excludeLabel: string | null,
): string[] {
  if (dataDir === "" || !accountsEnabled(process.env)) {
    return [];
  }
  const ledger = loadLedger(dataDir);
  const catalog = loadAccountModels(dataDir);
  const now = Date.now();
  const candidates = listAccounts(dataDir)
    .filter((a) => {
      if (excludeLabel !== null && a.label === excludeLabel) {
        return false;
      }
      const entry = ledger.accounts[a.label];
      if (accountPriority(entry) <= 0 || entry?.parkedReason !== undefined) {
        return false;
      }
      if (!locallyAvailable(ledger, a.label)) {
        return false;
      }
      if (soonestCooldownEndMs(entry) - now > ACCOUNT_MODELS_TTL_MS) {
        return false;
      }
      const record = Object.hasOwn(catalog, a.label)
        ? catalog[a.label]
        : undefined;
      // Already fresh? Not a stale candidate.
      const isFresh =
        record !== undefined &&
        record.raw.length > 0 &&
        record.atMs > 0 &&
        now - record.atMs <= ACCOUNT_MODELS_TTL_MS;
      if (isFresh) {
        return false;
      }
      // Fresh unsupported mark disqualifies.
      const marked =
        record !== undefined && Object.hasOwn(record.unsupported, family)
          ? record.unsupported[family]
          : undefined;
      if (typeof marked === "number" && now - marked <= ACCOUNT_MODELS_TTL_MS) {
        return false;
      }
      // Either previous catalog named the family or raw is empty.
      return (
        record === undefined ||
        record.raw.length === 0 ||
        record.families.includes(family)
      );
    })
    .sort(
      (a, b) =>
        accountPriority(ledger.accounts[b.label]) -
          accountPriority(ledger.accounts[a.label]) ||
        a.label.localeCompare(b.label),
    );

  const watchLabels: string[] = [];
  for (const account of candidates) {
    const ps = catalog[account.label]?.probeState;
    if (modelProbes.runningLabel === account.label) {
      modelProbes.runningUrgent = true;
      watchLabels.push(account.label);
      continue;
    }
    if (isProbeStateInFlight(ps, now)) {
      watchLabels.push(account.label);
      continue;
    }
    if (isProbeStateBackedOff(ps, now)) {
      continue;
    }
    watchLabels.push(account.label);
    enqueueModelProbe(account.label, { kind: "normal", urgent: true });
  }
  return watchLabels;
}

/** Merge eligible per-account `raw` catalogs currently on disk (no probes). */
function mergeAccountCatalogsFromDisk(
  ledger: AccountsLedger,
): { id: string; displayName: string }[] | null {
  if (dataDir === "" || !accountsEnabled(process.env)) {
    return null;
  }
  const fresh = loadAccountModels(dataDir);
  const eligible = listAccounts(dataDir)
    .filter(
      (a) =>
        accountPriority(ledger.accounts[a.label]) > 0 &&
        ledger.accounts[a.label]?.parkedReason === undefined &&
        locallyAvailable(ledger, a.label),
    )
    .sort((a, b) => a.label.localeCompare(b.label));
  const seen = new Set<string>();
  const merged: { id: string; displayName: string }[] = [];
  for (const account of eligible) {
    const record = Object.hasOwn(fresh, account.label)
      ? fresh[account.label]
      : undefined;
    if (record === undefined) {
      continue;
    }
    for (const entry of record.raw) {
      if (!seen.has(entry.id)) {
        seen.add(entry.id);
        merged.push(entry);
      }
    }
  }
  return merged.length > 0 ? merged : null;
}

/**
 * The union of every eligible account's `raw` catalog (§2.3 п.2, п.21):
 * - When at least one eligible account already has a non-empty `raw`, returns
 *   immediately WITHOUT waiting for probes and kicks stale refreshes in the
 *   background.
 * - When NO eligible account has any `raw` yet (true cold start), queues
 *   urgent probes (1.5 s spacing, one at a time) and waits bounded to 30 s
 *   (including foreign `in-flight` probes polled every 250 ms).
 */
async function mergedAccountCatalog(): Promise<
  { id: string; displayName: string }[] | null
> {
  if (dataDir === "" || !accountsEnabled(process.env)) {
    return null;
  }
  const ledger = loadLedger(dataDir);
  syncObservedParked(ledger);
  const immediate = mergeAccountCatalogsFromDisk(ledger);
  if (immediate !== null) {
    accountModelCatalog(); // kick stale refreshes in background without waiting
    return immediate;
  }
  // True cold start: no eligible account has non-empty `raw`.
  const catalog = loadAccountModels(dataDir);
  const now = Date.now();
  const eligible = listAccounts(dataDir)
    .filter(
      (a) =>
        accountPriority(ledger.accounts[a.label]) > 0 &&
        ledger.accounts[a.label]?.parkedReason === undefined &&
        locallyAvailable(ledger, a.label) &&
        soonestCooldownEndMs(ledger.accounts[a.label]) - now <=
          ACCOUNT_MODELS_TTL_MS,
    )
    .sort((a, b) => a.label.localeCompare(b.label));
  const watchLabels: string[] = [];
  for (const account of eligible) {
    const ps = catalog[account.label]?.probeState;
    if (isProbeStateInFlight(ps, now)) {
      watchLabels.push(account.label);
      if (modelProbes.runningLabel === account.label) {
        modelProbes.runningUrgent = true;
      }
      continue;
    }
    if (isProbeStateBackedOff(ps, now)) {
      continue;
    }
    watchLabels.push(account.label);
    enqueueModelProbe(account.label, { kind: "normal", urgent: true });
  }
  await waitModelProbesBounded({
    watchLabels,
    demoteOnFinish: watchLabels,
  });
  return mergeAccountCatalogsFromDisk(loadLedger(dataDir));
}

/**
 * Can any eligible account serve the family right now? Catalog-less
 * accounts count — only a fresh catalog that lacks the family (or a fresh
 * refusal mark) disqualifies.
 */
function poolOffersModel(
  ledger: AccountsLedger,
  accounts: AccountHome[],
  catalog: AccountModelCatalog,
  family: string,
): boolean {
  const now = Date.now();
  return accounts.some(
    (a) =>
      accountPriority(ledger.accounts[a.label]) > 0 &&
      ledger.accounts[a.label]?.parkedReason === undefined &&
      locallyAvailable(ledger, a.label) &&
      accountModelState(
        Object.hasOwn(catalog, a.label) ? catalog[a.label] : undefined,
        family,
        now,
      ) !== "unsupported",
  );
}

function handleModelList(id: JsonRpcId): void {
  // §2.3 п.21: check for manual unpark even on the fresh-cache path using a
  // read-only ledger load; writes nothing when nothing changed.
  if (dataDir !== "" && accountsEnabled(process.env)) {
    syncObservedParked(loadLedger(dataDir, { readOnly: true }));
  }
  const staleReason = modelCacheStaleReason();
  if (staleReason === "none") {
    sendResult(id, buildModelListResult());
    return;
  }
  if (staleReason === "disk") {
    // §2.3 п.21: disk-cache deletion or external update only rebuilds from
    // `accounts-models.json` without querying Google. In direct/relay mode
    // (no account catalogs), the in-memory catalog stays intact.
    if (dataDir !== "" && accountsEnabled(process.env)) {
      const merged = mergeAccountCatalogsFromDisk(
        loadLedger(dataDir, { readOnly: true }),
      );
      if (merged !== null) {
        modelCatalog = { raw: merged, atMs: Date.now() };
        saveModelDiskCache();
        accountModelCatalog();
      }
    }
    sendResult(id, buildModelListResult());
    return;
  }
  void (async () => {
    // §2.3: the provider's model list is the union of the per-account
    // catalogs; the single-account probe stays as the cold fallback while
    // no account catalog exists.
    const merged = await mergedAccountCatalog();
    if (merged !== null) {
      modelCatalog = { raw: merged, atMs: Date.now() };
      saveModelDiskCache();
      sendResult(id, buildModelListResult());
      return;
    }
    let raw = await queryAgyModels();
    if (raw.length === 0) {
      raw = await queryAcpSessionModels();
    }
    if (raw.length > 0) {
      modelCatalog = { raw, atMs: Date.now() };
      saveModelDiskCache();
      sendResult(id, buildModelListResult());
      return;
    }
    if (modelCatalog === null) {
      // Nothing to serve and nothing cached: report one honest default
      // without poisoning modelCatalog for 6h so the next model/list retries.
      sendResult(
        id,
        buildModelListResult([
          { id: "gemini-3.8-flash", displayName: "Gemini 3.8 Flash" },
        ]),
      );
      return;
    }
    sendResult(id, buildModelListResult());
  })().catch((error: unknown) => {
    sendError(id, -32000, error instanceof Error ? error.message : String(error));
  });
}

// ---------------------------------------------------------------------------
// Internal requests (synthesized thread/start, turn/start, resolutions)
// ---------------------------------------------------------------------------

let internalIdCounter = 0;
const internalWaiters = new Map<
  number,
  (ok: boolean, result: unknown, error: unknown) => void
>();

function internalRequest(
  method: string,
  params: Record<string, unknown>,
): Promise<{ ok: boolean; result: unknown; error: unknown }> {
  internalIdCounter -= 1;
  const id = internalIdCounter;
  return new Promise((resolve) => {
    internalWaiters.set(id, (ok, result, error) => {
      resolve({ ok, result, error });
    });
    feedLine({ jsonrpc: "2.0", id, method, params });
  });
}

// ---------------------------------------------------------------------------
// Rate-limit snapshots
// ---------------------------------------------------------------------------

const MAX_SET_TIMEOUT_MS = 2_147_000_000;

function armRateLimitUnblockTimer(session: WSession): void {
  if (session.unblockTimer !== null) {
    clearTimeout(session.unblockTimer);
    session.unblockTimer = null;
  }
  const targetAt =
    session.blockedResetsAtMs ?? Date.now() + DEFAULT_QUOTA_COOLDOWN_MS;
  const remainingMs = Math.max(0, targetAt - Date.now());
  const delay = Math.min(remainingMs, MAX_SET_TIMEOUT_MS);
  session.unblockTimer = setTimeout(() => {
    session.unblockTimer = null;
    if (session.stopped || sessions.get(session.threadId) !== session) {
      return;
    }
    const left =
      (session.blockedResetsAtMs ?? 0) - Date.now();
    if (left > 0) {
      armRateLimitUnblockTimer(session);
      return;
    }
    session.rateLimitsBlocked = false;
    session.blockedResetsAtMs = null;
    emitRateLimits(session, "allowed", null, null);
    drainQueue(session);
  }, delay);
  session.unblockTimer.unref?.();
}

const RATE_LIMIT_ERROR_INFO = {
  category: "rate-limit" as const,
  providerCode: null,
  httpStatusCode: 429,
};

const PROVIDER_RETRY_CONTINUE_PROMPT = "Please continue.";

function isContinueRetryPrompt(text: string): boolean {
  return text.trim() === PROVIDER_RETRY_CONTINUE_PROMPT;
}

function recordLastTurnPrompt(session: WSession, text: string): void {
  const hasExisting =
    session.lastTurnPrompt !== null && session.lastTurnPrompt.trim().length > 0;
  const trimmed = text.trim();
  if (
    hasExisting &&
    (isContinueRetryPrompt(text) ||
      trimmed === "/compact" ||
      text.startsWith(HANDOFF_TAG))
  ) {
    return;
  }
  session.lastTurnPrompt = text;
}

function resolveHandoffGoalPrompt(
  session: WSession,
  incomingPrompt: string,
): string {
  if (
    isContinueRetryPrompt(incomingPrompt) &&
    session.lastTurnPrompt !== null &&
    session.lastTurnPrompt.trim().length > 0
  ) {
    return session.lastTurnPrompt;
  }
  return incomingPrompt;
}

function computeEffectiveResetsAtMs(
  session: WSession,
  message: string,
  blockedUntilMs?: number,
): number {
  let effective =
    blockedUntilMs ??
    quotaResetAtMs(message) ??
    nearestCooldownEnd(session) ??
    Date.now() + DEFAULT_QUOTA_COOLDOWN_MS;
  if (session.accountLabel === null) {
    // §2.3 п.13 & п.19: direct mode & relay clamp to DEFAULT_QUOTA_COOLDOWN_MS
    const maxResetsAt = Date.now() + DEFAULT_QUOTA_COOLDOWN_MS;
    effective = Math.min(effective, maxResetsAt);
  }
  return effective;
}

function makeRateLimitsDelta(
  status: "blocked" | "allowed",
  resetsAtMs: number | null,
  reason: string | null,
): Record<string, unknown> {
  return {
    kind: "provider.rateLimits",
    rateLimits: {
      providerId: "agy",
      status,
      kind: "subscription-window",
      windows: [
        {
          providerKey: null,
          label: "Gemini individual quota",
          status,
          resetsAtMs,
        },
      ],
      reachedReason: reason,
      overageStatus: null,
      overageReason: null,
    },
  };
}

/**
 * Drain queued daemon turns into an atomic quota-block delta batch in exact
 * FIFO queue order (§2.3 п.19):
 * - Unacked requests receive `sendResult` (never `-32000`); alreadyAcked
 *   requests receive no second reply.
 * - Normal turns get `turn.open` -> `provider.error (429, settlesTurn: false)`
 *   -> `turn.boundary (failed)` with NO `input.accepted`.
 * - `[orchestrator:keepalive]` pings close in-place with `provider.warning`
 *   and `turn.boundary (completed)` right at their queue position.
 */
function drainQueuedDaemonTurnsIntoQuotaPacket(
  session: WSession,
  message: string,
  deltas: Record<string, unknown>[],
): void {
  const remaining: QueuedTurn[] = [];
  const daemonItems: QueuedDaemonTurn[] = [];
  for (const item of session.queue) {
    if (item.kind === "daemon") {
      daemonItems.push(item);
    } else {
      remaining.push(item);
    }
  }
  session.queue = remaining;
  for (const item of daemonItems) {
    if (!item.alreadyAcked) {
      sendResult(item.requestId, { threadId: session.threadId });
    }
  }
  const ownerLabel = session.accountLabel ?? "direct";
  for (const item of daemonItems) {
    const itemPrompt = promptText(item.params.input as PromptItem[] | undefined);
    if (isKeepalivePrompt(itemPrompt)) {
      log(
        `thread ${session.threadId}: skipping [orchestrator:keepalive] during quota cooldown on ${ownerLabel} to preserve session context`,
      );
      const creqId =
        typeof item.params.clientRequestId === "string"
          ? item.params.clientRequestId
          : undefined;
      deltas.push(
        { kind: "turn.open" },
        ...(creqId !== undefined
          ? [{ kind: "input.accepted", clientRequestId: creqId }]
          : []),
        {
          kind: "provider.warning",
          summary:
            "Keepalive ping skipped during quota cooldown to preserve session context.",
          details: message.slice(0, 300),
          vouchedTurn: true,
        },
        { kind: "turn.boundary", status: "completed" },
      );
    } else {
      deltas.push(
        { kind: "turn.open" },
        {
          kind: "provider.error",
          message,
          errorInfo: RATE_LIMIT_ERROR_INFO,
          category: RATE_LIMIT_ERROR_INFO.category,
          settlesTurn: false,
        },
        {
          kind: "turn.boundary",
          status: "failed",
          error: { message },
        },
      );
    }
  }
}

function emitRateLimits(
  session: WSession,
  status: "blocked" | "allowed",
  resetsAtMs: number | null,
  reason: string | null,
): void {
  if (status === "blocked") {
    const retryMsg =
      reason ?? "⚠ Rate limit reached (429): slow down and try again later.";
    const effectiveResetsAtMs = computeEffectiveResetsAtMs(
      session,
      retryMsg,
      resetsAtMs ?? undefined,
    );
    session.rateLimitsBlocked = true;
    session.blockedResetsAtMs = effectiveResetsAtMs;
    armRateLimitUnblockTimer(session);
    const deltas: Record<string, unknown>[] = [
      makeRateLimitsDelta("blocked", effectiveResetsAtMs, reason),
    ];
    drainQueuedDaemonTurnsIntoQuotaPacket(session, retryMsg, deltas);
    emitDeltas(session.threadId, ...deltas);
  } else {
    if (session.unblockTimer !== null) {
      clearTimeout(session.unblockTimer);
      session.unblockTimer = null;
    }
    session.rateLimitsBlocked = false;
    session.blockedResetsAtMs = null;
    emitDeltas(
      session.threadId,
      makeRateLimitsDelta("allowed", null, null),
    );
  }
}

function clearRateLimit(session: WSession): void {
  if (session.rateLimitsBlocked) {
    if (session.unblockTimer !== null) {
      clearTimeout(session.unblockTimer);
      session.unblockTimer = null;
    }
    session.rateLimitsBlocked = false;
    session.blockedResetsAtMs = null;
    emitRateLimits(session, "allowed", null, null);
  }
}

// ---------------------------------------------------------------------------
// Turn queue: the generic bridge runs one prompt per session at a time; the
// wrapper serializes daemon turns and its own synthesized turns here.
// ---------------------------------------------------------------------------

const pendingDaemonTurns = new Map<
  JsonRpcId,
  { session: WSession; turn: QueuedDaemonTurn }
>();

function hasPendingDaemonSession(session: WSession): boolean {
  for (const pending of pendingDaemonSessions.values()) {
    if (pending.session === session && pending.synthesized !== true) {
      return true;
    }
  }
  return false;
}

function sessionAuthRefreshNetworkError(
  session: WSession | undefined,
  errorText: string,
): string | null {
  if (isAuthRefreshNetworkError(errorText)) {
    return errorText.trim().slice(0, 300);
  }
  if (session === undefined) {
    return null;
  }
  return recentAgyAuthNetworkError(session.geminiDir, {
    childPid: session.lastChildPid,
  });
}

function formatOfflineAuthMessage(detail: string): string {
  const clean = detail.trim().slice(0, 200);
  return clean.length > 0
    ? `Antigravity could not refresh its OAuth token due to a network error (${clean}); check internet/DNS and retry`
    : "Antigravity could not refresh its OAuth token due to a network error (oauth2.googleapis.com unreachable); check internet/DNS and retry";
}

function formatHonestAuthDeadMessage(
  session: WSession,
  ownerLabel: string | null,
): string {
  if (ownerLabel !== null) {
    const gdir =
      session.geminiDir ??
      (dataDir !== ""
        ? join(accountsDir(dataDir), ownerLabel, ".gemini")
        : `${ownerLabel}/.gemini`);
    return `account ${ownerLabel} lost its Google sign-in (auth_required); re-authenticate with: AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy --gemini-dir ${gdir} login --no-browser`;
  }
  return "Antigravity lost its Google sign-in (auth_required); re-authenticate with: agy login";
}

function classifyRotationCause(
  errorText: string,
  session?: WSession,
): RotationCause | null {
  const category = classifyError(errorText);
  if (isTosDisabled(errorText)) {
    return "tos-disabled";
  }
  if (isLicenseRefusal(errorText)) {
    return isValidationRequired(errorText)
      ? "validation-required"
      : "ineligible";
  }
  if (category === "rate-limit") {
    return "quota";
  }
  if (isValidationRequired(errorText)) {
    return "validation-required";
  }
  if (isAuthDead(errorText)) {
    if (sessionAuthRefreshNetworkError(session, errorText) !== null) {
      return null;
    }
    return "auth-dead";
  }
  if (isModelRefusal(errorText)) {
    return "model";
  }
  if (isAccountIneligible(errorText)) {
    return "ineligible";
  }
  return null;
}

function handlePreOpenTurnError(
  session: WSession,
  turn: QueuedDaemonTurn,
  errorText: string,
  rawLine: string | null,
): void {
  if (!session.daemonTurnOpen) {
    session.bridgeTurnBusy = false;
  }
  if (
    !isTosDisabled(errorText) &&
    !isValidationRequired(errorText) &&
    !isLicenseRefusal(errorText) &&
    isAuthDead(errorText) &&
    !session.stopped
  ) {
    const netErr = sessionAuthRefreshNetworkError(session, errorText);
    if (netErr !== null) {
      const honestOffline = formatOfflineAuthMessage(netErr);
      const turnPrompt = promptText(
        turn.params.input as PromptItem[] | undefined,
      );
      if (isKeepalivePrompt(turnPrompt)) {
        skipKeepaliveOnOfflineAuth(session, honestOffline, turn);
        return;
      }
      session.pendingConsume = turn;
      failOut(session, honestOffline);
      return;
    }
  }
  const cause = classifyRotationCause(errorText, session);
  if (cause !== null && !session.stopped) {
    session.pendingConsume = turn;
    if (
      cause === "model" &&
      dataDir !== "" &&
      session.accountLabel !== null &&
      session.model !== undefined
    ) {
      markAccountModelUnsupported(
        dataDir,
        session.accountLabel,
        session.model,
      );
    }
    handleClassifiedError(session, cause, errorText);
    return;
  }
  if (rawLine !== null) {
    rawWrite(`${rawLine}\n`);
  } else if (!turn.alreadyAcked) {
    sendError(turn.requestId, -32000, errorText);
  } else {
    session.pendingConsume = turn;
    failOut(session, errorText);
    return;
  }
  queueMicrotask(() => {
    if (sessions.get(session.threadId) === session && !session.stopped) {
      drainQueue(session);
    }
  });
}

function enqueueDaemonTurn(
  session: WSession,
  requestId: JsonRpcId,
  params: Record<string, unknown>,
  alreadyAcked = false,
): void {
  session.queue.push({ kind: "daemon", requestId, params, alreadyAcked });
}

/** The turn packet that ends a request nobody can answer with an error. */
function failedTurnDeltas(message: string): Record<string, unknown>[] {
  const info = nativeErrorInfo(message);
  return [
    { kind: "turn.open" },
    {
      kind: "provider.error",
      message,
      ...(info === undefined ? {} : { errorInfo: info, category: info.category }),
      settlesTurn: false,
    },
    { kind: "turn.boundary", status: "failed", error: { message } },
  ];
}

/**
 * The session these turns wait for will not come up. An unanswered request
 * gets the reason as its error; one the daemon already holds a `result` for
 * must not get a second answer, so it ends as a visible failed turn.
 */
function failDaemonTurn(
  threadId: string,
  turn: { requestId: JsonRpcId; alreadyAcked?: boolean },
  message: string,
): void {
  if (turn.alreadyAcked === true) {
    emitDeltas(threadId, ...failedTurnDeltas(message));
  } else {
    sendError(turn.requestId, -32000, message);
  }
}

function failQueuedDaemonTurns(session: WSession, message: string): void {
  for (const queued of session.queue.splice(0)) {
    if (queued.kind === "daemon") {
      failDaemonTurn(session.threadId, queued, message);
    }
  }
}

/**
 * §2.3 п.20 (ревизия 38, PLUG-622): lazily spawn `agy acp` for a deferred
 * session on the first runnable daemon turn, keeping the turn at the head of
 * `session.queue` so concurrent turns/steers preserve order and only one
 * launch happens.
 */
function launchDeferredSession(
  session: WSession,
  head: QueuedDaemonTurn,
): void {
  const deferred = session.deferredLaunch;
  if (deferred === null) {
    return;
  }
  const rawTurnOpts = optionsRecord(head.params.options);
  const queuedSel = resolveModelSelection(
    typeof rawTurnOpts.model === "string" ? rawTurnOpts.model : undefined,
    typeof rawTurnOpts.reasoningLevel === "string"
      ? rawTurnOpts.reasoningLevel
      : undefined,
  );
  session.baseOptions = { ...session.baseOptions, ...rawTurnOpts };
  if (queuedSel.modelId !== undefined) {
    session.model = queuedSel.modelId;
  }
  if (queuedSel.reasoningLevel !== undefined) {
    session.reasoningLevel = queuedSel.reasoningLevel;
  }
  session.restoring = true;
  const label = session.accountLabel ?? deferred.accountLabel;
  log(
    `thread ${session.threadId}: launching deferred ${deferred.kind} on ${label}`,
  );
  const launchError = buildLaunch(session);
  if (launchError !== null) {
    session.restoring = false;
    const idx = session.queue.indexOf(head);
    if (idx !== -1) {
      session.queue.splice(idx, 1);
    }
    handlePreOpenTurnError(
      session,
      head,
      `agy cannot launch: ${launchError}`,
      null,
    );
    return;
  }
  const req =
    deferred.kind === "resume" && session.providerThreadId !== null
      ? internalRequest("thread/resume", {
          ...session.baseParams,
          threadId: session.threadId,
          cwd: session.cwd,
          providerThreadId: session.providerThreadId,
          options: rewriteOptions(session, { ...session.baseOptions }),
        })
      : synthThreadStart(session);
  void req.then(({ ok, error }) => {
    if (session.stopped || sessions.get(session.threadId) !== session) {
      return;
    }
    session.restoring = false;
    if (ok) {
      clearRateLimit(session);
      drainQueue(session);
      return;
    }
    const idx = session.queue.indexOf(head);
    if (idx !== -1) {
      session.queue.splice(idx, 1);
    }
    handlePreOpenTurnError(session, head, errorMessageOf(error), null);
  });
}

function drainQueue(session: WSession): void {
  for (;;) {
    if (
      session.stopped ||
      session.orphanStop ||
      session.pendingInitId !== null ||
      hasPendingDaemonSession(session) ||
      session.bridgeTurnBusy ||
      session.restoring ||
      session.quotaProbing ||
      session.queue.length === 0
    ) {
      return;
    }
    const head = session.queue[0];
    // Daemon turns wait out rotations and the compaction automaton; internal
    // turns ARE the automaton and always drain.
    if (
      head.kind === "daemon" &&
      (session.rotating ||
        session.waitingSameSession ||
        session.compact !== null ||
        session.rateLimitsBlocked)
    ) {
      return;
    }
    if (head.kind === "daemon") {
      const params = head.params;
      const rawTurnOpts = optionsRecord(params.options);
      const queuedSel = resolveModelSelection(
        typeof rawTurnOpts.model === "string" ? rawTurnOpts.model : undefined,
        typeof rawTurnOpts.reasoningLevel === "string"
          ? rawTurnOpts.reasoningLevel
          : undefined,
      );
      const nextModel = queuedSel.modelId ?? session.model;
      const picked = manualTargetForTurn(session, params, nextModel);
      if (picked !== null) {
        session.queue.shift();
        session.artifactRetries = 0;
        session.artifactNudgeQueued = false;
        session.baseOptions = { ...session.baseOptions, ...rawTurnOpts };
        if (queuedSel.modelId !== undefined) {
          session.model = queuedSel.modelId;
        }
        if (queuedSel.reasoningLevel !== undefined) {
          session.reasoningLevel = queuedSel.reasoningLevel;
        }
        session.pendingConsume = head;
        startRotation(session, "manual", pickGoneText(picked.label), {
          targetAccountLabel: picked.label,
        });
        return;
      }
      if (
        dataDir !== "" &&
        accountsEnabled(process.env) &&
        session.accountLabel !== null
      ) {
        const ledger = loadLedger(dataDir);
        const ownerEntry = ledger.accounts[session.accountLabel];
        const cooledForNext =
          effectiveCooldownUntilMs(ownerEntry, nextModel ?? null) > Date.now();
        if (ownerEntry?.parkedReason !== undefined || cooledForNext) {
          session.queue.shift();
          session.artifactRetries = 0;
          session.artifactNudgeQueued = false;
          session.baseOptions = { ...session.baseOptions, ...rawTurnOpts };
          if (queuedSel.modelId !== undefined) {
            session.model = queuedSel.modelId;
          }
          if (queuedSel.reasoningLevel !== undefined) {
            session.reasoningLevel = queuedSel.reasoningLevel;
          }
          session.pendingConsume = head;
          const rotCause: RotationCause =
            ownerEntry?.parkedReason === "auth-dead"
              ? "auth-dead"
              : ownerEntry?.parkedReason === "tos-disabled"
                ? "tos-disabled"
                : ownerEntry?.parkedReason === "validation-required"
                  ? "validation-required"
                  : isEligibilityCooled(ownerEntry)
                    ? "ineligible"
                    : "quota";
          if (rotCause === "quota") {
            const queuedPrompt = promptText(
              params.input as PromptItem[] | undefined,
            );
            if (isKeepalivePrompt(queuedPrompt)) {
              skipKeepaliveOnQuota(
                session,
                ownerEntry?.lastError ?? "account in quota cooldown",
              );
              return;
            }
            const remMs = Math.max(
              effectiveCooldownUntilMs(ownerEntry, nextModel ?? null) -
                Date.now(),
              1_000,
            );
            if (canWaitToPreserveContext(session, remMs)) {
              session.autoRetryCount += 1;
              session.waitUntilMs = remMs;
              schedulePreserveContextWait(
                session,
                remMs,
                ownerEntry?.lastError ?? "account in quota cooldown",
              );
              return;
            }
          }
          startRotation(
            session,
            rotCause,
            rotCause === "auth-dead"
              ? "account lost its Google sign-in (auth_required)"
              : rotCause === "tos-disabled"
                ? "account disabled by Google (Terms of Service)"
                : rotCause === "validation-required"
                  ? "account needs Google account verification"
                  : rotCause === "ineligible"
                    ? "account parked after eligibility refusal"
                    : "account in quota cooldown",
          );
          return;
        }
      }
      if (session.deferredLaunch !== null) {
        launchDeferredSession(session, head);
        return;
      }
      session.queue.shift();
      session.artifactRetries = 0;
      session.artifactNudgeQueued = false;
      session.baseOptions = { ...session.baseOptions, ...rawTurnOpts };
      params.options = rewriteOptions(session, rawTurnOpts);
      // The turn may have been addressed to a conversation this session has
      // replaced since: a deferred start, or a thread/start that outran it.
      if (
        session.providerThreadId !== null &&
        typeof params.providerThreadId === "string"
      ) {
        params.providerThreadId = session.providerThreadId;
      }
      recordLastTurnPrompt(session, promptText(params.input as PromptItem[]));
      session.bridgeTurnBusy = true;
      session.turnStartedAtMs = Date.now();
      if (head.alreadyAcked) {
        internalIdCounter -= 1;
        const turnReqId = internalIdCounter;
        internalWaiters.set(turnReqId, (ok, _r, error) => {
          if (!ok) {
            handlePreOpenTurnError(
              session,
              head,
              errorMessageOf(error),
              null,
            );
          }
        });
        feedLine({
          jsonrpc: "2.0",
          id: turnReqId,
          method: "turn/start",
          params,
        });
        return;
      }
      pendingDaemonTurns.set(head.requestId, { session, turn: head });
      feedLine({
        jsonrpc: "2.0",
        id: head.requestId,
        method: "turn/start",
        params,
      });
      // The bridge answers this request id itself when the prompt is accepted.
      return;
    }
    session.queue.shift();
    if (head.tag === "artifact-nudge") {
      session.artifactNudgeQueued = false;
    }
    // Internal turn: minted request id, response swallowed; its boundary
    // drives the next automaton step via onSettled.
    internalIdCounter -= 1;
    const id = internalIdCounter;
    const params: Record<string, unknown> = {
      threadId: session.threadId,
      input: head.input,
      options: rewriteOptions(session, { ...session.baseOptions }),
    };
    internalWaiters.set(id, (ok, _r, error) => {
      if (!ok) {
        const errMsg = errorMessageOf(error);
        log(
          `internal turn/start rejected for ${session.threadId} (${head.tag}): ${errMsg.slice(0, 400)}`,
        );
        if (!session.daemonTurnOpen) {
          session.bridgeTurnBusy = false;
        }
        session.suppressOpenNext = false;
        session.suppressAcceptedNext = false;
        session.pendingAcceptedClientRequestId = null;
        session.armedError = {
          message: errMsg,
          atMs: Date.now(),
          handled: false,
        };
        const settled = session.settledInternal;
        session.settledInternal = null;
        queueMicrotask(() => {
          if (sessions.get(session.threadId) !== session || session.stopped) {
            return;
          }
          if (settled !== null) {
            settled(session, "failed");
          } else {
            drainQueue(session);
          }
        });
      }
    });
    params.providerThreadId = session.providerThreadId ?? session.threadId;
    params.clientRequestId = `creq_zzzzzzzz${"23456789abcdefghjkmnpqrstuvwxyz"[-id % 24]}${"23456789abcdefghjkmnpqrstuvwxyz"[-id % 23]}`;
    if (head.suppressOpen) {
      session.suppressOpenNext = true;
    }
    if (head.suppressAccepted) {
      session.suppressAcceptedNext = true;
    }
    session.settledInternal = head.onSettled;
    if (head.consumeRequestId !== undefined) {
      sendResult(head.consumeRequestId, { threadId: session.threadId });
    }
    session.pendingAcceptedClientRequestId =
      head.consumeClientRequestId ?? null;
    log(
      `injecting internal turn ${head.tag} on ${session.threadId} (queue left ${session.queue.length})`,
    );
    session.bridgeTurnBusy = true;
    session.turnStartedAtMs = Date.now();
    session.lastTurnActivityAtMs = Date.now();
    feedLine({ jsonrpc: "2.0", id, method: "turn/start", params });
    return;
  }
}

// ---------------------------------------------------------------------------
// Rotation automaton (spec §3)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Live `/usage` quota reconciliation for quota-cooled pool accounts
// ---------------------------------------------------------------------------

const DEFAULT_QUOTA_PROBE_TTL_MS = 30_000;
const DEFAULT_QUOTA_PROBE_TIMEOUT_MS = 10_000;
const quotaProbeLastAtMs = new Map<string, number>();
const inFlightQuotaProbes = new Map<string, Promise<boolean>>();

function quotaProbeTtlMs(): number {
  const raw = Number(process.env.AGY_QUOTA_PROBE_TTL_MS);
  return Number.isFinite(raw) && raw >= 0 ? raw : DEFAULT_QUOTA_PROBE_TTL_MS;
}

function quotaProbeTimeoutMs(): number {
  const raw = Number(process.env.AGY_QUOTA_PROBE_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_QUOTA_PROBE_TIMEOUT_MS;
}

function canProbeQuotaUsage(label: string, nowMs = Date.now()): boolean {
  if (
    dataDir === "" ||
    !accountsEnabled(process.env) ||
    process.env.AGY_QUOTA_PROBE === "0"
  ) {
    return false;
  }
  if (inFlightQuotaProbes.has(label)) {
    return true;
  }
  const lastAt = quotaProbeLastAtMs.get(label);
  if (lastAt !== undefined && nowMs - lastAt < quotaProbeTtlMs()) {
    return false;
  }
  const ledger = loadLedger(dataDir);
  const entry = ledger.accounts[label];
  if (!isQuotaCooldownOnly(entry, nowMs)) {
    return false;
  }
  return locallyAvailable(ledger, label);
}

/**
 * Run native `agy --output-format json -p /usage` on `label`'s own HOME and
 * reconcile its quota cooldowns in `accounts-state.json` + `accounts-overlay.json`.
 * Returns `true` when the ledger was updated (e.g. subscription upgrade or
 * early bucket reset cleared the cooldown). Offline fakes that do not emit a
 * `/usage` payload return `false` and leave ledger marks untouched.
 */
function reconcileCooledAccountViaUsage(label: string): Promise<boolean> {
  const existing = inFlightQuotaProbes.get(label);
  if (existing !== undefined) {
    return existing;
  }
  const now = Date.now();
  if (!canProbeQuotaUsage(label, now)) {
    return Promise.resolve(false);
  }
  quotaProbeLastAtMs.set(label, now);
  const run = new Promise<boolean>((resolve) => {
    const ledgerSnapshot = loadLedger(dataDir);
    const account = accountByLabel(listAccounts(dataDir), label);
    if (account === null || !isQuotaCooldownOnly(ledgerSnapshot.accounts[label], now)) {
      resolve(false);
      return;
    }
    const resolution = resolveInstall(
      dataDir,
      ledgerSnapshot.accounts[label]?.install,
    );
    if (resolution.kind === "unavailable" || resolution.kind === "broken") {
      noteInstallUnavailable(label, resolution.reason);
      resolve(false);
      return;
    }
    const bin =
      resolution.kind === "bin"
        ? resolution.bin
        : resolveAgyCommand(process.env);
    let child: ChildProcess;
    try {
      const usageEnv: NodeJS.ProcessEnv = {
        ...process.env,
        ...(resolution.kind === "bin" ? resolution.env : {}),
        ...fileTokenStorageEnv(process.env),
        HOME: account.home,
        ...(account.proxy !== null
          ? {
              HTTPS_PROXY: account.proxy,
              https_proxy: account.proxy,
              HTTP_PROXY: account.proxy,
              http_proxy: account.proxy,
            }
          : {}),
      };
      delete usageEnv.GEMINI_API_KEY;
      delete usageEnv.GOOGLE_GEMINI_BASE_URL;
      child = spawn(bin, ["--output-format", "json", "-p", "/usage"], {
        env: usageEnv,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch {
      resolve(false);
      return;
    }
    let stdout = "";
    const timer = setTimeout(() => {
      killProcessTreeGracefully(child);
    }, quotaProbeTimeoutMs());
    timer.unref?.();
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (stdout.length < 262_144) {
        stdout += chunk;
      }
    });
    child.stderr?.resume();
    child.on("error", () => {
      clearTimeout(timer);
      resolve(false);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        resolve(false);
        return;
      }
      const finishNow = Date.now();
      const snapshot = parseAgyUsageQuota(
        stdout,
        finishNow,
        DEFAULT_QUOTA_COOLDOWN_MS,
      );
      if (snapshot === null) {
        resolve(false);
        return;
      }
      const freshLedger = loadLedger(dataDir);
      const beforeEntry = freshLedger.accounts[label];
      const beforeGeminiCool = effectiveCooldownUntilMs(
        beforeEntry,
        "gemini-4-neon",
      );
      const before3pCool = effectiveCooldownUntilMs(
        beforeEntry,
        "claude-opus-5-5",
      );
      const changed = reconcileAccountQuotaCooldown(
        freshLedger,
        label,
        snapshot,
        QUOTA_RETRY_JITTER_MS,
        finishNow,
      );
      if (changed) {
        saveLedger(dataDir, freshLedger);
        const afterEntry = freshLedger.accounts[label];
        const geminiLifted =
          beforeGeminiCool > finishNow &&
          effectiveCooldownUntilMs(afterEntry, "gemini-4-neon") <= finishNow;
        const threePartyLifted =
          before3pCool > finishNow &&
          effectiveCooldownUntilMs(afterEntry, "claude-opus-5-5") <= finishNow;
        if (
          (afterEntry?.cooldownUntilMs ?? 0) <= finishNow ||
          geminiLifted ||
          threePartyLifted
        ) {
          log(`quota probe for ${label}: cooldown lifted via live /usage`);
          // Subscription upgrade may also unlock Ultra/3P models — allow an
          // urgent `cooldown-lift` probe when the catalog predates the lift
          // (§2.3 п.21, ревизия 43).
          const catalogRec = loadAccountModels(dataDir)[label];
          if (
            catalogRec === undefined ||
            catalogRec.raw.length === 0 ||
            finishNow - catalogRec.atMs >= COOLDOWN_LIFT_PROBE_MIN_INTERVAL_MS
          ) {
            enqueueModelProbe(label, { kind: "cooldown-lift", urgent: true });
          }
        } else {
          log(
            `quota probe for ${label}: reconciled cooldown until ${new Date(afterEntry?.cooldownUntilMs ?? 0).toISOString()}`,
          );
        }
      }
      resolve(changed);
    });
  }).finally(() => {
    inFlightQuotaProbes.delete(label);
  });
  inFlightQuotaProbes.set(label, run);
  return run;
}

/** The account sits out an eligibility refusal, not a quota window. */
function isEligibilityCooled(entry: AccountLedgerEntry | undefined): boolean {
  return (
    entry?.ineligibleAtMs !== undefined &&
    (entry.cooldownUntilMs ?? 0) > Date.now() &&
    (isAccountIneligible(entry.lastError ?? "") ||
      Date.now() - entry.ineligibleAtMs < ineligibleCooldownMs(true))
  );
}

function sessionAccountCooled(
  session: WSession,
): { cooled: boolean; untilMs: number } {
  if (
    dataDir === "" ||
    !accountsEnabled(process.env) ||
    session.accountLabel === null
  ) {
    return { cooled: false, untilMs: 0 };
  }
  const ledger = loadLedger(dataDir);
  const untilMs = effectiveCooldownUntilMs(
    ledger.accounts[session.accountLabel],
    session.model ?? null,
  );
  return { cooled: untilMs > Date.now(), untilMs };
}

function freeSibling(
  session: WSession,
  exclude: string | null,
  options: { freshModelOnly?: boolean } = {},
): { account: { label: string; home: string; proxy: string | null } | null } {
  if (dataDir === "" || !accountsEnabled(process.env)) {
    return { account: null };
  }
  const ledger = loadLedger(dataDir);
  let accounts = listAccounts(dataDir);
  let modelsForPick: AccountModelCatalog | undefined;
  if (options.freshModelOnly === true && session.model !== undefined) {
    // §2.3 п.10: a move after a model refusal may land only on an account
    // whose FRESH catalog names the family — stale records and unpolled
    // accounts are exactly the guesses that chained the live incident.
    const now = Date.now();
    const catalog = loadAccountModels(dataDir);
    modelsForPick = catalog;
    accounts = accounts.filter((a) => {
      const record = Object.hasOwn(catalog, a.label)
        ? catalog[a.label]
        : undefined;
      return (
        record !== undefined &&
        now - record.atMs <= ACCOUNT_MODELS_TTL_MS &&
        accountModelState(record, session.model as string, now) === "supports"
      );
    });
  }
  // §2.3: a sibling must also offer the session's model family — the
  // catalog drives the filter, an unpolled account only counts as a
  // last resort behind known supporters.
  const candidate = pickAccount(ledger, accounts, exclude, {
    family: session.model ?? null,
    models: modelsForPick ?? accountModelCatalog(),
    locallyAvailable: (label) => locallyAvailable(ledger, label),
  });
  if (candidate === null) {
    return { account: null };
  }
  const until = effectiveCooldownUntilMs(
    ledger.accounts[candidate.label],
    session.model ?? null,
  );
  if (until > Date.now()) {
    return { account: null };
  }
  return { account: candidate };
}

/**
 * Permanent parking for a bare pool label (§2.3 пп. 7, 11): far-future
 * cooldown + parkedReason, manual operator unpark only. Session-bound
 * callers go through coolSessionAccount for the thread-tagged log line;
 * session-less paths (the models probe) call this directly.
 */
function parkAccountPermanently(
  label: string,
  cause: "tos-disabled" | "validation-required",
  message: string,
): void {
  if (dataDir === "") {
    return;
  }
  const ledger = loadLedger(dataDir);
  markAccountCooldown(ledger, label, TOS_DISABLED_COOLDOWN_UNTIL_MS, message);
  markAccountIneligible(ledger, label, { parkedReason: cause });
  saveLedger(dataDir, ledger);
  markAccountObservedParked(dataDir, label, log);
}

/**
 * Book the failure on the session's account: quota cools it (reset text or
 * the default 30m), an eligibility refusal parks it for the long cooldown —
 * unless the breaker sees a wave of parkings and suspects the egress. A
 * tos-disabled refusal parks permanently (manual unpark only, no breaker);
 * a model refusal needs nothing here — its mark already lives in
 * accounts-models.json.
 */
function coolSessionAccount(
  session: WSession,
  cause: RotationCause,
  message: string,
): "cooled" | "breaker" | "none" {
  if (
    dataDir === "" ||
    !accountsEnabled(process.env) ||
    session.accountLabel === null
  ) {
    return "none";
  }
  const ledger = loadLedger(dataDir);
  const now = Date.now();
  if (cause === "model") {
    return "none";
  }
  if (cause === "tos-disabled" || cause === "validation-required") {
    // Permanent parking: no retry timer, no breaker — only a manual
    // operator unpark brings this account back (§2.3 пп. 7, 11).
    parkAccountPermanently(session.accountLabel, cause, message.slice(0, 300));
    log(
      cause === "validation-required"
        ? `thread ${session.threadId}: account ${session.accountLabel} parked (validation-required; manual unpark required); owner verifies the account in a browser: https://support.google.com/accounts/answer/185833`
        : `thread ${session.threadId}: account ${session.accountLabel} parked (tos-disabled; manual unpark required)`,
    );
    return "cooled";
  }
  if (cause === "ineligible" || cause === "auth-dead") {
    if (checkIneligibleBreaker(ledger, now)) {
      log(
        `thread ${session.threadId}: ${cause} breaker open; not parking ${session.accountLabel}`,
      );
      return "breaker";
    }
    // §2.3 п.11 (ревизия 38, PLUG-622): a refusal asking the owner to verify
    // the account — "verify your account" (with or without "to continue") or
    // an accounts.google.com link — parks permanently through the unified
    // parkAccountPermanently stamp (far-future cooldownUntilMs).
    if (cause === "ineligible" && hasVerificationRequest(message)) {
      parkAccountPermanently(
        session.accountLabel,
        "validation-required",
        message.slice(0, 300),
      );
      log(
        `thread ${session.threadId}: account ${session.accountLabel} parked (validation-required; manual unpark required); owner verifies the account in a browser: https://support.google.com/accounts/answer/185833`,
      );
      return "cooled";
    }
    // Every other eligibility refusal (region, generic, or #3501 license
    // refusal without verification request/link) takes the short 2h cooldown;
    // auth-dead keeps 24h.
    const location = cause === "ineligible";
    markAccountCooldown(
      ledger,
      session.accountLabel,
      now + ineligibleCooldownMs(location),
      message.slice(0, 300),
    );
    markAccountIneligible(ledger, session.accountLabel, {
      ...(cause === "auth-dead" ? { parkedReason: "auth-dead" } : {}),
    });
    saveLedger(dataDir, ledger);
    log(
      `thread ${session.threadId}: account ${session.accountLabel} parked (${cause === "auth-dead" ? "auth-dead" : "location"})`,
    );
    if (cause === "ineligible" && isLicenseRefusal(message)) {
      scheduleLicenseRefusalProbe(session.accountLabel);
    }
    return "cooled";
  }
  const resetAt = quotaResetAtMs(message) ?? now + DEFAULT_QUOTA_COOLDOWN_MS;
  quotaProbeLastAtMs.set(session.accountLabel, now);
  markAccountQuotaCooldown(
    ledger,
    session.accountLabel,
    resetAt + QUOTA_RETRY_JITTER_MS,
    message,
    session.model ?? null,
  );
  saveLedger(dataDir, ledger);
  log(
    `thread ${session.threadId}: account ${session.accountLabel} cooled until ${new Date(resetAt + QUOTA_RETRY_JITTER_MS).toISOString()}`,
  );
  return "cooled";
}

function sessionPreserveContextMaxWaitMs(session: WSession): number {
  const optVal = optionsRecord(session.baseOptions.providerOptions)
    .preserveContextMaxWaitMs;
  return preserveContextMaxWaitMs(
    typeof optVal === "number" ? optVal : undefined,
  );
}

function canWaitToPreserveContext(
  session: WSession,
  waitMs: number,
  options: { ignoreRetryCount?: boolean } = {},
): boolean {
  const capMs = sessionPreserveContextMaxWaitMs(session);
  return (
    capMs > 0 &&
    session.compact === null &&
    session.hasConversationHistory &&
    session.providerThreadId !== null &&
    session.accountLabel !== null &&
    waitMs <= capMs &&
    waitMs <= quotaRetryMaxWaitMs() &&
    (options.ignoreRetryCount === true
      ? quotaRetryMaxAttempts() > 0
      : session.autoRetryCount < quotaRetryMaxAttempts())
  );
}

/**
 * Decide what a quota/eligibility failure does to the still-open daemon
 * turn: wait in-place on the sticky session when a short reset is imminent
 * and prior history exists, rotate now on a free sibling, or let the failure
 * reach the daemon (whole-pool quota waits are delegated to bb provider-retry).
 */
function planRotation(
  session: WSession,
  cause: RotationCause,
  message: string,
): "rotate" | "wait-preserve" | "fail" {
  const cooled = coolSessionAccount(session, cause, message);
  if (cooled === "breaker") {
    return "fail";
  }
  // §2.3 п.10: one move for a model refusal, and only onto a fresh-catalog
  // supporter — the second refusal for the same family fails honestly.
  if (
    cause === "model" &&
    session.model !== undefined &&
    session.modelRefusalMoved.has(session.model)
  ) {
    return "fail";
  }
  // §13.10: a pick waiting for its turn goes first, even before a short wait.
  syncPreferredAccount(session, session.baseOptions);
  const freshModelOnly = cause === "model";
  if (preferredTarget(session, { freshModelOnly }).account !== null) {
    return "rotate";
  }
  if (cause === "quota") {
    const resetAt = quotaResetAtMs(message);
    const shortWaitMs =
      resetAt === null
        ? Number.POSITIVE_INFINITY
        : Math.max(resetAt + QUOTA_RETRY_JITTER_MS - Date.now(), 1_000);
    if (canWaitToPreserveContext(session, shortWaitMs)) {
      session.autoRetryCount += 1;
      session.waitUntilMs = shortWaitMs;
      return "wait-preserve";
    }
  }
  const { account } = freeSibling(session, session.accountLabel, {
    freshModelOnly,
  });
  if (account !== null) {
    return "rotate";
  }
  return "fail";
}

function nearestCooldownEnd(session: WSession): number | null {
  if (dataDir === "") {
    return null;
  }
  const ledger = loadLedger(dataDir);
  // §2.3: the reported resetsAt is computed over accounts that could serve
  // the session's model — a cooled account without the family must not
  // pull the estimate early.
  const catalog = accountModelCatalog();
  const family = session.model;
  const now = Date.now();
  const ends = listAccounts(dataDir)
    .filter(
      (a) =>
        accountPriority(ledger.accounts[a.label]) > 0 &&
        ledger.accounts[a.label]?.parkedReason === undefined &&
        locallyAvailable(ledger, a.label),
    )
    .filter(
      (a) =>
        family === undefined ||
        accountModelState(
          Object.hasOwn(catalog, a.label) ? catalog[a.label] : undefined,
          family,
          now,
        ) !== "unsupported",
    )
    .map((a) =>
      effectiveCooldownUntilMs(ledger.accounts[a.label], family ?? null),
    )
    .filter((ms) => ms > now);
  return ends.length > 0 ? Math.min(...ends) : null;
}

/**
 * The failure reaches the daemon (§2.3 п.19):
 * - For quota refusals: single atomic delta packet starting with
 *   `provider.rateLimits (blocked)` carrying a finite `resetsAtMs`, followed
 *   by optional `turn.open`, `provider.error (429, settlesTurn: false)`, and
 *   `turn.boundary (failed)` — with `sendResult` (never `-32000`) and NO
 *   `input.accepted` for unaccepted turns, plus queued daemon turns drained in
 *   queue order.
 * - For non-quota refusals: `-32000` for unacked pre-open requests, or
 *   `provider.error (settlesTurn: false)` + `turn.boundary (failed)` for open
 *   or alreadyAcked turns.
 */
function failOut(
  session: WSession,
  message: string,
  options: { blockedUntilMs?: number } = {},
): void {
  resolveInteractions(session.threadId);
  resetOrphanTracking(session);
  const pending = session.pendingConsume;
  session.pendingConsume = null;
  session.unacceptedClientRequestId = null;
  session.pendingAcceptedClientRequestId = null;
  const info =
    options.blockedUntilMs !== undefined
      ? RATE_LIMIT_ERROR_INFO
      : nativeErrorInfo(message);
  const isQuotaRefusal =
    options.blockedUntilMs !== undefined || info?.category === "rate-limit";

  if (isQuotaRefusal) {
    const effectiveResetsAtMs = computeEffectiveResetsAtMs(
      session,
      message,
      options.blockedUntilMs,
    );
    session.rateLimitsBlocked = true;
    session.blockedResetsAtMs = effectiveResetsAtMs;
    armRateLimitUnblockTimer(session);
    if (pending !== null && !pending.alreadyAcked) {
      sendResult(pending.requestId, { threadId: session.threadId });
    }
    const deltas: Record<string, unknown>[] = [
      makeRateLimitsDelta("blocked", effectiveResetsAtMs, message),
    ];
    if (session.daemonTurnOpen) {
      deltas.push(
        {
          kind: "provider.error",
          message,
          errorInfo: RATE_LIMIT_ERROR_INFO,
          category: RATE_LIMIT_ERROR_INFO.category,
          settlesTurn: false,
        },
        {
          kind: "turn.boundary",
          status: "failed",
          error: { message },
        },
      );
      session.daemonTurnOpen = false;
    } else if (pending !== null) {
      deltas.push(
        { kind: "turn.open" },
        {
          kind: "provider.error",
          message,
          errorInfo: RATE_LIMIT_ERROR_INFO,
          category: RATE_LIMIT_ERROR_INFO.category,
          settlesTurn: false,
        },
        {
          kind: "turn.boundary",
          status: "failed",
          error: { message },
        },
      );
    } else {
      deltas.push({
        kind: "provider.error",
        message,
        errorInfo: RATE_LIMIT_ERROR_INFO,
        category: RATE_LIMIT_ERROR_INFO.category,
        settlesTurn: false,
      });
    }
    drainQueuedDaemonTurnsIntoQuotaPacket(session, message, deltas);
    emitDeltas(session.threadId, ...deltas);
  } else {
    const errorDelta: Record<string, unknown> = {
      kind: "provider.error",
      message,
      ...(info === undefined ? {} : { errorInfo: info, category: info.category }),
      settlesTurn: false,
    };
    if (session.daemonTurnOpen) {
      if (pending !== null && !pending.alreadyAcked) {
        sendError(pending.requestId, -32000, message);
      }
      emitDeltas(session.threadId, errorDelta, {
        kind: "turn.boundary",
        status: "failed",
        error: { message },
      });
      session.daemonTurnOpen = false;
    } else if (pending !== null) {
      if (!pending.alreadyAcked) {
        sendError(pending.requestId, -32000, message);
      } else {
        emitDeltas(session.threadId, ...failedTurnDeltas(message));
      }
    } else {
      emitDeltas(session.threadId, errorDelta);
    }
  }

  session.rotating = false;
  session.waitingSameSession = false;
  session.rotationCause = null;
  if (session.deferredLaunch?.kind === "resume") {
    session.accountLabel = session.deferredLaunch.accountLabel;
    session.hasConversationHistory = true;
    session.envVars = filterEnvVars(
      session.baseOptions.envVars,
      session.accountLabel !== null,
    );
    // The owner keeps the thread: the move never happened.
    session.account.pending = null;
  }
  publishAccountState(session);
  queueMicrotask(() => {
    if (sessions.get(session.threadId) === session && !session.stopped) {
      drainQueue(session);
    }
  });
}

/**
 * Pool-exhausted quota refusal (§2.3 п.19): use the nearest suitable carrier's
 * cooldown end (a sibling may reopen earlier than the failing account's text)
 * and include `earliest window reopens at <ISO>` in the message.
 */
function failOutQuotaExhausted(session: WSession, message: string): void {
  if (session.accountLabel !== null) {
    const resetsAt = nearestCooldownEnd(session) ?? quotaResetAtMs(message);
    if (resetsAt !== null) {
      const text = message.includes("earliest window reopens at ")
        ? message
        : `earliest window reopens at ${new Date(resetsAt).toISOString()} (${message})`;
      failOut(session, text, { blockedUntilMs: resetsAt });
      return;
    }
  }
  failOut(session, message);
}

/**
 * §2.3 п.5: a model failure ends two ways. No pool account can serve the
 * family → the honest "not offered" refusal, no cooldowns, no rotation.
 * Suitable carriers exist but every one is cooling → the §3
 * whole-pool-cooled branch: provider.error carrying rate-limit errorInfo
 * and rateLimits blocked until the nearest suitable resetsAt, so
 * provider-retry waits the window out and re-runs the turn.
 */
function failOutModel(session: WSession, message: string): void {
  const resetsAt = nearestCooldownEnd(session);
  if (resetsAt === null) {
    failOut(
      session,
      `model ${session.model ?? "?"} is not offered by any pool account`,
    );
    return;
  }
  failOut(
    session,
    `model ${session.model ?? "?"} is cooling on every pool account that offers it; ` +
      `earliest window reopens at ${new Date(resetsAt).toISOString()} (${message})`,
    { blockedUntilMs: resetsAt },
  );
}

/** Synthesize thread/start for the session's current account. */
function synthThreadStart(session: WSession): Promise<{
  ok: boolean;
  result: unknown;
  error: unknown;
}> {
  const params = {
    ...session.baseParams,
    threadId: session.threadId,
    cwd: session.cwd,
    options: rewriteOptions(session, { ...session.baseOptions }),
  };
  delete (params as { providerThreadId?: unknown }).providerThreadId;
  return internalRequest("thread/start", params);
}

/**
 * Drive the rotation: a fresh session on the sibling, sessionReplaced, then
 * the handoff turn carrying the interrupted prompt. `targetAccountLabel`
 * names the account instead of asking the pool (§13.10).
 */
function startRotation(
  session: WSession,
  cause: RotationCause,
  message: string,
  options: { allowSameAccount?: boolean; targetAccountLabel?: string } = {},
): void {
  // The dying session's pending permission dialogs would hang in the UI
  // forever — resolve them before the session is released or replaced.
  resolveInteractions(session.threadId);
  resetOrphanTracking(session);
  // A quota-wait retry may land back on the session's own account: that is
  // the window it waited on — every other caller rotates OFF it (§2.3).
  const account =
    options.targetAccountLabel !== undefined
      ? (accountByLabel(listAccounts(dataDir), options.targetAccountLabel) ??
        rotationTarget(session, session.accountLabel))
      : rotationTarget(
          session,
          options.allowSameAccount === true ? null : session.accountLabel,
          { freshModelOnly: cause === "model" },
        );
  if (account === null) {
    log(
      `thread ${session.threadId}: rotation found no free sibling; failing out`,
    );
    if (cause === "model") {
      // §2.3 п.10: nothing fresh-catalogued carries the family — probe the
      // refuser so the next pick knows better, then fail honestly.
      if (session.accountLabel !== null) {
        maybeProbeCatalog(session.accountLabel);
      }
      failOutModel(session, message);
    } else if (cause === "quota") {
      failOutQuotaExhausted(session, message);
    } else {
      failOut(session, poolExhaustedText(cause, message));
    }
    return;
  }
  if (session.deferredLaunch?.kind === "start") {
    if (cause === "model" && session.model !== undefined) {
      session.modelRefusalMoved.add(session.model);
    }
    const movedFrom = session.accountLabel;
    beginAccountSwitch(session, movedFrom, cause, account.label);
    session.accountLabel = account.label;
    // The temporary id is already announced: nothing else to wait for.
    landAccountSwitch(session);
    session.deferredLaunch = { kind: "start", accountLabel: account.label };
    session.envVars = filterEnvVars(
      session.baseOptions.envVars,
      session.accountLabel !== null,
    );
    if (dataDir !== "") {
      const ledger = loadLedger(dataDir);
      markAccountUse(ledger, account.label);
      saveLedger(dataDir, ledger);
    }
    const moveInstall = installNameFor(account.label);
    log(
      `thread ${session.threadId}: move ${movedFrom ?? "none"} → ${account.label} (${cause}${moveInstall !== null ? `, install=${moveInstall}` : ""})`,
    );
    const pending = session.pendingConsume;
    session.pendingConsume = null;
    if (pending !== null) {
      session.queue.unshift(pending);
    }
    session.rotating = false;
    session.waitingSameSession = false;
    session.rotationCause = null;
    if (session.rateLimitsBlocked) {
      clearRateLimit(session);
    }
    publishAccountState(session);
    drainQueue(session);
    return;
  }
  session.rotating = true;
  session.waitingSameSession = false;
  session.hasConversationHistory = false;
  session.rotationCause = cause;
  if (cause === "model" && session.model !== undefined) {
    session.modelRefusalMoved.add(session.model);
  }
  const movedFrom = session.accountLabel;
  beginAccountSwitch(session, movedFrom, cause, account.label);
  session.accountLabel = account.label;
  session.envVars = filterEnvVars(
    session.baseOptions.envVars,
    session.accountLabel !== null,
  );
  if (dataDir !== "") {
    const ledger = loadLedger(dataDir);
    markAccountUse(ledger, account.label);
    saveLedger(dataDir, ledger);
  }
  // §13.10: a pick that does not start gives way to the pool's own choice,
  // which may well be the account the thread came from.
  const next = (refusal: string): void => {
    if (cause !== "manual") {
      startRotation(session, cause, message);
      return;
    }
    dropFailedPick(session, account.label);
    startRotation(session, "manual-fallback", refusal);
  };
  const launchError = buildLaunch(session);
  // §2.3 п.12: every move is journaled — thread, from → to, reason.
  const moveInstall = installNameFor(account.label);
  log(
    `thread ${session.threadId}: move ${movedFrom ?? "none"} → ${account.label} (${cause}${moveInstall !== null ? `, install=${moveInstall}` : ""})`,
  );
  if (launchError !== null) {
    // The sibling's install went unavailable between pick and launch:
    // §5 п.2 forbids the substitute binary — drop this sibling and let
    // the automaton pick the next candidate (locallyAvailable already
    // excludes it, so the retry cannot loop on the same account).
    log(
      `thread ${session.threadId}: sibling ${account.label} cannot launch: ${launchError}`,
    );
    next(`agy cannot launch: ${launchError}`);
    return;
  }
  void synthThreadStart(session).then(({ ok, error }) => {
    if (ok) {
      // Only now is the generic bridge's session registered — inject the
      // queued handoff turn.
      drainQueue(session);
      return;
    }
    const errorText = errorMessageOf(error);
    log(
      `thread ${session.threadId}: rotation session failed to start: ${errorText.slice(0, 300)}`,
    );
    // A model refusal disproves the sibling's catalog record: mark the
    // family unsupported. For the "model" cause this was the one allowed
    // move (§2.3 п.10) — probe the refuser and fail honestly instead of
    // chaining to the next guess.
    if (
      dataDir !== "" &&
      session.model !== undefined &&
      !isLicenseRefusal(errorText) &&
      isModelRefusal(errorText)
    ) {
      markAccountModelUnsupported(dataDir, account.label, session.model);
      if (cause === "model") {
        maybeProbeCatalog(account.label);
        failOutModel(session, message);
        return;
      }
      next(errorText);
      return;
    }
    // §2.3 п.11 (ревизия 13.1): a sibling answering the internal start
    // with VALIDATION_REQUIRED/ToS parks permanently — never the 60 s
    // blind cooldown — and the rotation moves to the next free one. The
    // same split covers the eligibility family (ревизия 15).
    const parkedCause = internalRefusalCauseOf(errorText, session);
    if (dataDir !== "" && parkedCause !== null) {
      const cooled = coolSessionAccount(session, parkedCause, errorText);
      if (cooled === "breaker" && cause !== "manual") {
        failOut(session, errorText.slice(0, 300));
        return;
      }
      next(errorText);
      return;
    }
    if (isAuthDead(errorText)) {
      const netErr = sessionAuthRefreshNetworkError(session, errorText);
      if (netErr !== null) {
        failOut(session, formatOfflineAuthMessage(netErr));
        return;
      }
    }
    // Park this sibling briefly and try the next; give up into failOut.
    if (dataDir !== "") {
      const ledger = loadLedger(dataDir);
      markAccountCooldown(
        ledger,
        account.label,
        Date.now() + 60_000,
        "session start failed",
      );
      saveLedger(dataDir, ledger);
    }
    next(errorText);
  });
}

/**
 * Skip an `[orchestrator:keepalive]` cache-warming ping when the sticky
 * account is in quota cooldown: never rotate onto another account (which
 * would wipe the conversation context and prompt cache the ping came to
 * keep warm) and never leave the turn hanging or red-failed.
 */
function skipKeepaliveWithWarning(
  session: WSession,
  summary: string,
  reasonText: string,
  logContext: string,
  preOpenTurn?: QueuedDaemonTurn,
): void {
  resolveInteractions(session.threadId);
  resetOrphanTracking(session);
  const consumed = preOpenTurn ?? session.pendingConsume;
  session.pendingConsume = null;
  session.unacceptedClientRequestId = null;
  session.pendingAcceptedClientRequestId = null;
  const ownerLabel = session.accountLabel ?? "direct";
  log(
    `thread ${session.threadId}: skipping [orchestrator:keepalive] ${logContext} on ${ownerLabel} to preserve session context`,
  );
  const warningDelta = {
    kind: "provider.warning",
    summary,
    details: reasonText.slice(0, 300),
    vouchedTurn: true,
  };
  if (consumed !== null) {
    if (!consumed.alreadyAcked) {
      sendResult(consumed.requestId, { threadId: session.threadId });
    }
    const creqId =
      typeof consumed.params.clientRequestId === "string"
        ? consumed.params.clientRequestId
        : undefined;
    emitDeltas(
      session.threadId,
      { kind: "turn.open" },
      ...(creqId !== undefined
        ? [{ kind: "input.accepted", clientRequestId: creqId }]
        : []),
      warningDelta,
      { kind: "turn.boundary", status: "completed" },
    );
    session.daemonTurnOpen = false;
    session.bridgeTurnBusy = false;
  } else if (session.daemonTurnOpen) {
    emitDeltas(session.threadId, warningDelta, {
      kind: "turn.boundary",
      status: "completed",
    });
    session.daemonTurnOpen = false;
    session.bridgeTurnBusy = false;
  }
  session.rotating = false;
  session.waitingSameSession = false;
  session.rotationCause = null;
  publishAccountState(session);
  queueMicrotask(() => {
    if (sessions.get(session.threadId) === session && !session.stopped) {
      drainQueue(session);
    }
  });
}

function skipKeepaliveOnQuota(
  session: WSession,
  reasonText: string,
  preOpenTurn?: QueuedDaemonTurn,
): void {
  skipKeepaliveWithWarning(
    session,
    "Keepalive ping skipped during quota cooldown to preserve session context.",
    reasonText,
    "during quota cooldown",
    preOpenTurn,
  );
}

function skipKeepaliveOnOfflineAuth(
  session: WSession,
  reasonText: string,
  preOpenTurn?: QueuedDaemonTurn,
): void {
  skipKeepaliveWithWarning(
    session,
    "Keepalive ping skipped while network was unavailable (OAuth token refresh failed offline) to preserve session context.",
    reasonText,
    "during offline OAuth token refresh",
    preOpenTurn,
  );
}

/**
 * Wait out a short quota window (`<= preserveContextMaxWaitMs`) on the
 * sticky account and resume the SAME `providerThreadId` with the original
 * prompt, avoiding `session/replaced` (`contextLost: true`) on threads that
 * already hold conversation history.
 */
function schedulePreserveContextWait(
  session: WSession,
  waitMs: number,
  message: string,
  preOpenTurn?: QueuedDaemonTurn,
): void {
  resolveInteractions(session.threadId);
  const consumed = preOpenTurn ?? session.pendingConsume;
  session.pendingConsume = null;
  const replayPrompt =
    consumed !== null
      ? promptText(consumed.params.input as PromptItem[] | undefined)
      : (session.lastTurnPrompt ?? "");
  const targetConvId = session.providerThreadId;
  const ownerLabel = session.accountLabel ?? "this account";
  const clampedWaitMs = Math.min(Math.max(waitMs, 1_000), MAX_SET_TIMEOUT_MS);
  const waitHuman = formatShortDuration(clampedWaitMs);
  const warningDelta = {
    kind: "provider.warning",
    summary: `Quota resets in ${waitHuman} — waiting on ${ownerLabel} to preserve conversation context.`,
    details: message.slice(0, 300),
    vouchedTurn: true,
  };
  if (consumed !== null) {
    recordLastTurnPrompt(session, replayPrompt);
    if (!consumed.alreadyAcked) {
      sendResult(consumed.requestId, { threadId: session.threadId });
    }
    const creqId =
      typeof consumed.params.clientRequestId === "string"
        ? consumed.params.clientRequestId
        : null;
    session.unacceptedClientRequestId = creqId;
    emitDeltas(session.threadId, { kind: "turn.open" }, warningDelta);
    session.daemonTurnOpen = true;
  } else {
    emitDeltas(session.threadId, warningDelta);
  }
  session.waitingSameSession = true;
  session.rotating = false;
  session.rotationCause = null;
  clearPreserveWait(session);
  session.account.waitStartedAtMs = Date.now();
  session.account.waitUntilAtMs = Date.now() + clampedWaitMs;
  session.waitTimer = setTimeout(() => {
    clearPreserveWait(session);
    if (session.stopped || sessions.get(session.threadId) !== session) {
      return;
    }
    log(
      `thread ${session.threadId}: preserve-context quota wait elapsed; resuming ${targetConvId ?? "?"} on ${ownerLabel}`,
    );
    const launchError = buildLaunch(session);
    if (launchError !== null || targetConvId === null) {
      session.waitingSameSession = false;
      startRotation(session, "quota", message);
      return;
    }
    const resumeParams = {
      ...session.baseParams,
      threadId: session.threadId,
      cwd: session.cwd,
      providerThreadId: targetConvId,
      options: rewriteOptions(session, { ...session.baseOptions }),
    };
    void internalRequest("thread/resume", resumeParams).then(
      ({ ok, error }) => {
        if (session.stopped || sessions.get(session.threadId) !== session) {
          return;
        }
        if (!ok) {
          const errText = errorMessageOf(error);
          log(
            `thread ${session.threadId}: preserve-context resume failed (${errText.slice(0, 200)}); falling back to rotation`,
          );
          session.waitingSameSession = false;
          startRotation(session, "quota", errText || message);
          return;
        }
        session.hasConversationHistory = true;
        const replayCreqId = session.unacceptedClientRequestId ?? undefined;
        session.queue.unshift({
          kind: "internal",
          tag: "same-session-replay",
          input: [{ type: "text", text: replayPrompt }],
          suppressOpen: session.daemonTurnOpen,
          suppressAccepted: true,
          consumeClientRequestId: replayCreqId,
          onSettled: (s, status, boundary) => {
            if (status === "completed") {
              s.autoRetryCount = 0;
              clearRateLimit(s);
            }
            s.waitingSameSession = false;
            if (status === "failed") {
              s.bridgeTurnBusy = false;
              const armed = s.armedError;
              const armedMsg =
                armed !== null && !armed.handled ? armed.message : "";
              if (armed !== null) {
                armed.handled = true;
              }
              const boundaryMsg =
                boundary !== undefined &&
                typeof boundary.error === "object" &&
                boundary.error !== null &&
                typeof (boundary.error as { message?: unknown }).message ===
                  "string"
                  ? (boundary.error as { message: string }).message
                  : "";
              const errMsg = armedMsg || boundaryMsg || "turn failed";
              const cause = classifyRotationCause(errMsg, s);
              if (cause !== null) {
                handleClassifiedError(s, cause, errMsg);
              } else {
                failOut(s, errMsg);
              }
              return;
            }
            drainQueue(s);
          },
        });
        drainQueue(session);
      },
    );
  }, clampedWaitMs);
  session.waitTimer.unref?.();
  log(
    `thread ${session.threadId}: preserving session context on ${ownerLabel}; waiting ${Math.round(clampedWaitMs / 1000)}s for quota reset (attempt ${session.autoRetryCount}/${quotaRetryMaxAttempts()})`,
  );
  publishAccountState(session);
  session.waitWatch = watchPreserveWait({
    dataDir,
    threadId: session.threadId,
    track: session.account,
    alive: () =>
      session.waitTimer !== null &&
      !session.stopped &&
      sessions.get(session.threadId) === session,
    providerOptions: () => optionsRecord(session.baseOptions.providerOptions),
    onReason: (requested) => {
      // The target first, the cancellation second: with nowhere to go the
      // window is still the best plan, and the next tick looks again.
      const picked = preferredTarget(session).account;
      const target =
        picked ??
        (requested ? freeSibling(session, session.accountLabel).account : null);
      if (target === null) {
        return false;
      }
      log(
        `thread ${session.threadId}: quota wait on ${ownerLabel} interrupted (${picked !== null ? "picked" : "skip requested"}); moving to ${target.label}`,
      );
      clearPreserveWait(session);
      session.waitingSameSession = false;
      startRotation(session, picked !== null ? "manual" : "quota", message, {
        targetAccountLabel: target.label,
      });
      return true;
    },
  });
}

/** The classified error now decides the open turn's fate. */
function poolExhaustedText(cause: RotationCause, message: string): string {
  return cause === "auth-dead"
    ? `${message} — every pool account lost its Google sign-in; re-authenticate one and retry`
    : message;
}

function handleCompactClassifiedError(
  session: WSession,
  cause: RotationCause,
  message: string,
): void {
  const compact = session.compact;
  if (compact === null) {
    return;
  }
  // §2.3 п.13 (ревизия 18): if refusal hits at compact-summary stage,
  // prepare seed prompt from partial summaryBuf (if non-empty) or memo prompt.
  if (compact.stage === "summary") {
    const summary = compact.summaryBuf.trim();
    const usable = summary.length > 0;
    compact.collecting = false;
    compact.seedPromptText = usable
      ? compactSeedPrompt(summary, session.threadId)
      : compactMemoPrompt({
          recentAssistantText: session.recentAssistantText,
          cwd: session.cwd,
          threadId: session.threadId,
        });
  }

  const finishCompactFail = (): void => {
    const wasFreshConversation =
      compact.stage !== "summary" ||
      (compact.oldProviderThreadId !== null &&
        session.providerThreadId !== compact.oldProviderThreadId);
    session.compact = null;
    session.settledInternal = null;
    if (cause === "quota") {
      if (wasFreshConversation) {
        session.needsHandoff = true;
      }
      failOutQuotaExhausted(session, message);
      return;
    }
    failOut(
      session,
      cause === "validation-required"
        ? `account ${session.accountLabel ?? "?"} needs Google account verification and no free pool account can take over the compaction fallback`
        : cause === "tos-disabled"
          ? `account ${session.accountLabel ?? "?"} was disabled by Google (Terms of Service) and no free pool account can take over the compaction fallback`
          : poolExhaustedText(cause, message),
    );
  };

  const plan = planRotation(session, cause, message);
  switch (plan) {
    case "rotate": {
      if (compact.seedAttempts >= COMPACT_SEED_MAX_ATTEMPTS) {
        finishCompactFail();
        return;
      }
      let account = rotationTarget(session, session.accountLabel);
      while (account !== null) {
        const movedFrom = session.accountLabel;
        beginAccountSwitch(session, movedFrom, cause, account.label);
        session.accountLabel = account.label;
        session.envVars = filterEnvVars(
          session.baseOptions.envVars,
          session.accountLabel !== null,
        );
        if (dataDir !== "") {
          const ledger = loadLedger(dataDir);
          markAccountUse(ledger, account.label);
          saveLedger(dataDir, ledger);
        }
        const launchErr = buildLaunch(session);
        if (launchErr !== null) {
          log(
            `thread ${session.threadId}: compaction sibling ${account.label} cannot launch: ${launchErr}`,
          );
          account = rotationTarget(session, account.label);
          continue;
        }
        log(
          `thread ${session.threadId}: move ${movedFrom ?? "none"} → ${account.label} (compaction ${cause})`,
        );
        runCompactSeed(session);
        return;
      }
      finishCompactFail();
      return;
    }
    case "wait-preserve":
    case "fail": {
      finishCompactFail();
      return;
    }
  }
}

function handleClassifiedError(
  session: WSession,
  cause: RotationCause,
  message: string,
): void {
  if (session.compact !== null) {
    handleCompactClassifiedError(session, cause, message);
    return;
  }
  const activePrompt =
    session.pendingConsume !== null
      ? promptText(session.pendingConsume.params.input as PromptItem[] | undefined)
      : session.lastTurnPrompt;
  if (cause === "quota" && isKeepalivePrompt(activePrompt)) {
    coolSessionAccount(session, "quota", message);
    skipKeepaliveOnQuota(session, message);
    return;
  }
  const plan = planRotation(session, cause, message);
  switch (plan) {
    case "rotate":
      startRotation(session, cause, message);
      return;
    case "wait-preserve":
      schedulePreserveContextWait(session, session.waitUntilMs, message);
      return;
    case "fail":
      if (cause === "model") {
        // §2.3 п.10: no fresh supporter to move to — re-poll the refuser's
        // catalog (throttle permitting) so the next pick knows better.
        if (session.accountLabel !== null) {
          maybeProbeCatalog(session.accountLabel);
        }
        failOutModel(session, message);
      } else if (cause === "quota") {
        failOutQuotaExhausted(session, message);
      } else {
        failOut(session, poolExhaustedText(cause, message));
      }
      return;
  }
}

// ---------------------------------------------------------------------------
// Handoff: the rotation's replay turn
// ---------------------------------------------------------------------------

function queueHandoffTurn(session: WSession, consume?: QueuedDaemonTurn): void {
  const daemonOpen = session.daemonTurnOpen;
  session.needsHandoff = false;
  const incomingPrompt =
    consume !== undefined
      ? promptText(consume.params.input as PromptItem[] | undefined)
      : (session.lastTurnPrompt ?? "");
  const prompt = resolveHandoffGoalPrompt(session, incomingPrompt);
  recordLastTurnPrompt(session, prompt);
  const text = buildQuotaHandoffPrompt({
    prompt,
    recentAssistantText: session.recentAssistantText,
    cwd: session.cwd,
    queuedFollowers: session.queue.length,
    threadId: session.threadId,
    ...handoffGoalLimit(session),
  });
  const consumeClientRequestId =
    typeof consume?.params.clientRequestId === "string"
      ? consume.params.clientRequestId
      : (session.unacceptedClientRequestId ?? undefined);
  session.unacceptedClientRequestId = consumeClientRequestId ?? null;
  session.queue.unshift({
    kind: "internal",
    tag: "handoff",
    input: [{ type: "text", text }],
    suppressOpen: daemonOpen,
    suppressAccepted: true,
    consumeRequestId:
      consume !== undefined && !consume.alreadyAcked
        ? consume.requestId
        : undefined,
    consumeClientRequestId,
    onSettled: (s, status) => {
      if (status === "completed") {
        s.autoRetryCount = 0;
        clearRateLimit(s);
      }
      s.rotating = false;
      s.rotationCause = null;
      drainQueue(s);
    },
  });
  // Consumed into the handoff prompt above; clear so a later unrelated
  // turn does not inherit stale pre-rotation output, unless this handoff
  // itself cascades into a second rotation before streaming anything.
  session.recentAssistantText = "";
}

// ---------------------------------------------------------------------------
// Compaction fallback (ADR-0003 in the wrapper)
// ---------------------------------------------------------------------------

function startCompactFallback(session: WSession): void {
  if (!compactFallbackEnabled()) {
    return;
  }
  session.compact = {
    stage: "summary",
    summaryBuf: "",
    collecting: true,
    seedAttempts: 0,
    oldProviderThreadId: session.providerThreadId,
    seedPromptText: "",
    replacedNoticeDue: false,
  };
  session.queue.unshift({
    kind: "internal",
    tag: "compact-summary",
    input: [{ type: "text", text: compactSummaryPrompt() }],
    suppressOpen: false,
    suppressAccepted: true,
    onSettled: (s, status) => {
      const summary = s.compact?.summaryBuf.trim() ?? "";
      const usable = status === "completed" && summary.length > 0;
      if (s.compact !== null) {
        s.compact.collecting = false;
        s.compact.seedPromptText = usable
          ? compactSeedPrompt(summary, s.threadId)
          : compactMemoPrompt({
              recentAssistantText: s.recentAssistantText,
              cwd: s.cwd,
              threadId: s.threadId,
            });
      }
      runCompactSeed(s);
    },
  });
  log(
    `thread ${session.threadId}: compaction failed; asking the agent for its own summary`,
  );
  drainQueue(session);
}

function runCompactSeed(session: WSession): void {
  const compact = session.compact;
  if (compact === null) {
    return;
  }
  compact.stage = "seed";
  compact.seedAttempts += 1;
  session.hasConversationHistory = false;
  // Announced from onThreadIdentity, when there is a conversation to name: a
  // sibling that never starts must not show up in the thread.
  compact.replacedNoticeDue = true;
  void synthThreadStart(session).then(({ ok, error }) => {
    if (!ok) {
      const errorText = errorMessageOf(error);
      // §2.3 п.11 (ревизия 14): the internal start reads its error — a
      // VALIDATION_REQUIRED/ToS refusal parks the account and moves the
      // compaction to a sibling; staying on the dead session is not an
      // option.
      const parkedCause =
        dataDir !== "" ? internalRefusalCauseOf(errorText, session) : null;
      if (parkedCause !== null) {
        if (compact.seedAttempts >= COMPACT_SEED_MAX_ATTEMPTS) {
          coolSessionAccount(session, parkedCause, errorText);
          session.compact = null;
          failOut(session, errorText.slice(0, 300));
          return;
        }
        compactParked(session, parkedCause, errorText);
        return;
      }
      if (classifyError(errorText) === "rate-limit") {
        handleCompactClassifiedError(session, "quota", errorText);
        return;
      }
      compactRestore(session);
      return;
    }
    session.queue.unshift({
      kind: "internal",
      tag: "compact-seed",
      input: [{ type: "text", text: compact.seedPromptText }],
      suppressOpen: session.daemonTurnOpen,
      suppressAccepted: true,
      onSettled: (s, status) => {
        if (status === "completed") {
          s.compact = null;
          drainQueue(s);
          return;
        }
        const armed = s.armedError;
        const errText = armed !== null && !armed.handled ? armed.message : "";
        const strictParked = parkedCauseOf(errText);
        if (strictParked !== null) {
          if (armed !== null) {
            armed.handled = true;
          }
          compactParked(s, strictParked, errText);
          return;
        }
        if (dataDir !== "" && isLicenseRefusal(errText)) {
          if (armed !== null) {
            armed.handled = true;
          }
          compactParked(s, "ineligible", errText);
          return;
        }
        if (
          classifyError(errText) === "rate-limit" ||
          isAgentQuotaMessage(s.agentMessageText)
        ) {
          handleCompactClassifiedError(s, "quota", errText);
          return;
        }
        const otherParked =
          dataDir !== "" ? internalRefusalCauseOf(errText, s) : null;
        if (otherParked !== null) {
          if (armed !== null) {
            armed.handled = true;
          }
          compactParked(s, otherParked, errText);
          return;
        }
        if (
          s.compact !== null &&
          s.compact.seedAttempts < COMPACT_SEED_MAX_ATTEMPTS
        ) {
          log(
            `thread ${s.threadId}: compact seed failed; retrying fresh conversation (${s.compact.seedAttempts}/${COMPACT_SEED_MAX_ATTEMPTS})`,
          );
          runCompactSeed(s);
          return;
        }
        compactRestore(s);
      },
    });
    drainQueue(session);
  });
}

function compactRestore(session: WSession): void {
  const compact = session.compact;
  if (compact === null || compact.oldProviderThreadId === null) {
    session.compact = null;
    drainQueue(session);
    return;
  }
  compact.stage = "restore";
  sendNotification("session/replaced", {
    threadId: session.threadId,
    providerThreadId: compact.oldProviderThreadId,
    reason:
      "the compaction fallback could not open a fresh conversation; the thread goes back to its previous, uncompacted conversation",
    contextLost: false,
  });
  const params = {
    ...session.baseParams,
    threadId: session.threadId,
    cwd: session.cwd,
    providerThreadId: compact.oldProviderThreadId,
    options: rewriteOptions(session, { ...session.baseOptions }),
  };
  void internalRequest("thread/resume", params).then(({ ok, error }) => {
    if (!ok) {
      const errorText = errorMessageOf(error);
      // §2.3 п.11 (ревизия 14): the restore reads its error too — the
      // account answering VALIDATION_REQUIRED/ToS parks, and the thread
      // continues on a sibling or fails honestly, never silently parked
      // on a dead session.
      const parkedCause =
        dataDir !== "" ? internalRefusalCauseOf(errorText, session) : null;
      if (parkedCause !== null) {
        compactParked(session, parkedCause, errorText);
        return;
      }
      if (classifyError(errorText) === "rate-limit") {
        handleCompactClassifiedError(session, "quota", errorText);
        return;
      }
      log(
        `thread ${session.threadId}: compaction restore failed: ${errorText.slice(0, 300)}`,
      );
    } else {
      session.providerThreadId = compact.oldProviderThreadId;
      session.hasConversationHistory = true;
    }
    session.compact = null;
    drainQueue(session);
  });
  log(
    `thread ${session.threadId}: compaction fallback restores conversation ${compact.oldProviderThreadId}`,
  );
}

/**
 * §2.3 п.11 (ревизия 14): a compaction internal start/resume answered
 * with a parked cause (VALIDATION_REQUIRED/ToS). The account parks for
 * good; the thread continues on a free sibling — the seed stage re-runs
 * there, which is the best context the fallback can still offer — or
 * fails honestly when no sibling is free. The dead session is never kept.
 */
function compactParked(
  session: WSession,
  cause: "validation-required" | "tos-disabled" | "ineligible" | "auth-dead",
  errorText: string,
): void {
  const cooled = coolSessionAccount(session, cause, errorText);
  if (cooled === "breaker") {
    session.compact = null;
    failOut(session, errorText.slice(0, 300));
    return;
  }
  let account = rotationTarget(session, session.accountLabel);
  while (account !== null) {
    const movedFrom = session.accountLabel;
    beginAccountSwitch(session, movedFrom, cause, account.label);
    session.accountLabel = account.label;
    session.envVars = filterEnvVars(
      session.baseOptions.envVars,
      session.accountLabel !== null,
    );
    const ledger = loadLedger(dataDir);
    markAccountUse(ledger, account.label);
    saveLedger(dataDir, ledger);
    const launchErr = buildLaunch(session);
    if (launchErr !== null) {
      log(
        `thread ${session.threadId}: compaction sibling ${account.label} cannot launch: ${launchErr}`,
      );
      account = rotationTarget(session, account.label);
      continue;
    }
    log(
      `thread ${session.threadId}: move ${movedFrom ?? "none"} → ${account.label} (${cause})`,
    );
    if (session.compact === null) {
      drainQueue(session);
      return;
    }
    runCompactSeed(session);
    return;
  }
  const owner = session.accountLabel;
  session.compact = null;
  failOut(
    session,
    cause === "validation-required"
      ? `account ${owner ?? "?"} needs Google account verification and no free pool account can take over the compaction fallback`
      : cause === "tos-disabled"
        ? `account ${owner ?? "?"} was disabled by Google (Terms of Service) and no free pool account can take over the compaction fallback`
        : cause === "auth-dead"
          ? `account ${owner ?? "?"} lost its Google sign-in (auth_required) and no free pool account can take over the compaction fallback`
          : `account ${owner ?? "?"} failed Google's Antigravity eligibility check and no free pool account can take over the compaction fallback`,
  );
}

// ---------------------------------------------------------------------------
// Outbound interception
// ---------------------------------------------------------------------------

/** interaction/request ids in flight: request id → thread + payload. */
const pendingInteractions = new Map<
  JsonRpcId,
  { threadId: string; payload: Record<string, unknown> }
>();

function resolveInteractions(threadId: string): void {
  noteTurnActivity(sessions.get(threadId));
  for (const [id, record] of [...pendingInteractions.entries()]) {
    if (record.threadId !== threadId) {
      continue;
    }
    pendingInteractions.delete(id);
    // The generic bridge kills the agent process and runs its own
    // cancelPendingPermissions — answering the agent is pointless. What IS
    // needed is the client's dialog: emit the lifecycle event that closes it.
    const payload = { ...record.payload };
    delete payload.availableDecisions;
    sendNotification("provider/raw", {
      threadId,
      raw: {
        jsonrpc: "2.0",
        method: "system/interaction/lifecycle",
        params: {
          threadId,
          interaction: {
            id: String(id),
            status: "cancelled",
            statusReason: "Session released",
            origin: {
              kind: "provider",
              providerId: "agy",
              providerRequestId: String(id),
            },
            payload,
            resolution: null,
          },
        },
      },
    });
    log(`thread ${threadId}: resolved hanging interaction ${String(id)}`);
  }
}

function errorMessageOf(error: unknown): string {
  if (typeof error === "object" && error !== null) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string") {
      return message;
    }
  }
  return typeof error === "string" ? error : (JSON.stringify(error) ?? "");
}

/** §13.8: both accounts, the cause and what happens to the turn. */
function rotationReason(session: WSession, cause: RotationCause): string {
  const { landed } = session.account;
  if (landed !== null) {
    return replacedReason(landed, { kind: "turn" });
  }
  // The session had no pool account to leave.
  return `${accountSwitchCause("the host's own sign-in", cause)}; the turn is being re-run on ${session.accountLabel ?? "a fresh session"}, so the conversation context does not carry over`;
}

function onThreadIdentity(params: Record<string, unknown>): void {
  const threadId = params.threadId;
  const providerThreadId = params.providerThreadId;
  if (typeof threadId !== "string") {
    return;
  }
  const session = sessions.get(threadId);
  if (session === undefined) {
    return;
  }
  session.deferredLaunch = null;
  // The new conversation declares its own; an empty list is never sent.
  session.innerSessionOptions = null;
  session.providerThreadId =
    typeof providerThreadId === "string" ? providerThreadId : null;
  rememberThreadRecord(threadId, session.cwd, session.providerThreadId);
  if (
    session.providerThreadId !== null &&
    session.accountLabel !== null &&
    dataDir !== ""
  ) {
    const ledger = loadLedger(dataDir);
    rememberConversation(
      ledger,
      session.providerThreadId,
      session.accountLabel,
    );
    saveLedger(dataDir, ledger);
  }
  landAccountSwitch(session);
  const { compact } = session;
  if (compact?.stage === "seed" && compact.replacedNoticeDue) {
    compact.replacedNoticeDue = false;
    sendNotification("session/replaced", {
      threadId: session.threadId,
      providerThreadId: session.providerThreadId,
      reason: withSwitchPrefix(
        session.account.landed,
        "agy could not compact this conversation; the thread continues on a fresh conversation that starts from the agent's own summary of the old one",
      ),
      contextLost: true,
    });
  }
  if (session.rotating && session.rotationCause !== null) {
    sendNotification("session/replaced", {
      threadId: session.threadId,
      providerThreadId: session.providerThreadId,
      reason: rotationReason(session, session.rotationCause),
      contextLost: true,
    });
    // The failed turn (or the daemon turn that triggered the rotation) is
    // replayed as the handoff.
    const consumed = session.pendingConsume;
    session.pendingConsume = null;
    queueHandoffTurn(session, consumed ?? undefined);
    // No drainQueue here: the generic session is still being registered
    // (we are inside its threadIdentity notification); the internal
    // thread/start response drains the queue.
  }
}

/**
 * §2.3 п.11: the swallowed "⚠ Verification Required" turn ends here —
 * park the owner and rotate to a sibling (or fail honestly) exactly like
 * a classified refusal. daemonTurnOpen stays set so failOut can still
 * close the client-visible turn with a failed boundary.
 */
function onValidationRefusalBoundary(session: WSession): void {
  session.bridgeTurnBusy = false;
  session.suppressOpenNext = false;
  session.suppressAcceptedNext = false;
  session.pendingAcceptedClientRequestId = null;
  session.settledInternal = null;
  session.waitingSameSession = false;
  log(
    `thread ${session.threadId}: agent text carried VALIDATION_REQUIRED on ${session.accountLabel ?? "?"}; parking and rotating`,
  );
  handleClassifiedError(
    session,
    "validation-required",
    `account ${session.accountLabel ?? "?"} needs Google account verification`,
  );
}

/**
 * §2.3 п.13: the swallowed "⚠ Individual quota reached…" turn ends here —
 * the account is cooled until the stated reset and the turn re-runs on a
 * sibling (or waits / fails honestly), exactly like a quota provider.error.
 */
function onQuotaRefusalBoundary(session: WSession, text: string): void {
  session.bridgeTurnBusy = false;
  session.suppressOpenNext = false;
  session.suppressAcceptedNext = false;
  session.pendingAcceptedClientRequestId = null;
  session.settledInternal = null;
  session.waitingSameSession = false;
  log(
    `thread ${session.threadId}: agent text carried a quota refusal on ${session.accountLabel ?? "?"}; cooling and rotating`,
  );
  handleClassifiedError(session, "quota", text);
}

/**
 * §2.3 п.13 (ревизия 35, PLUG-613): the swallowed
 * "⚠ You do not have a valid license of this product … (#3501)" turn ends
 * here — cool the account for 2h (ineligible), schedule the out-of-band
 * `agy models` probe, and rotate to a free sibling (or fail honestly).
 */
function onLicenseRefusalBoundary(session: WSession, text: string): void {
  session.bridgeTurnBusy = false;
  session.suppressOpenNext = false;
  session.suppressAcceptedNext = false;
  session.pendingAcceptedClientRequestId = null;
  session.settledInternal = null;
  session.waitingSameSession = false;
  log(
    `thread ${session.threadId}: agent text carried a license refusal on ${session.accountLabel ?? "?"}; cooling and rotating`,
  );
  handleClassifiedError(session, "ineligible", text);
}

function onProviderErrorDelta(
  session: WSession | undefined,
  delta: Record<string, unknown>,
): "pass" | "drop" {
  if (session === undefined) {
    return "pass";
  }
  const armed = session.armedError;
  const armedText =
    armed !== null && !armed.handled && Date.now() - armed.atMs < 60_000
      ? armed.message
      : null;
  const text =
    armedText ??
    (typeof delta.message === "string" ? delta.message : "") +
      (typeof delta.detail === "string" ? `\n${delta.detail}` : "");
  const category = classifyError(text);
  if (
    category !== "rate-limit" &&
    !isAccountIneligible(text) &&
    !isAuthDead(text) &&
    !isTosDisabled(text) &&
    !isModelRefusal(text) &&
    !isValidationRequired(text)
  ) {
    // Consumed once for classification: leaving it armed would let this old
    // error text shadow the classification of later boundaries for 60s.
    if (armed !== null) {
      armed.handled = true;
    }
    return "pass";
  }
  if (armed !== null) {
    armed.handled = true;
  }
  // The failed prompt is dead on the bridge side; without this the wrapper
  // would hold the queue forever waiting for a boundary that never comes.
  session.bridgeTurnBusy = false;
  session.suppressOpenNext = false;
  session.suppressAcceptedNext = false;
  session.pendingAcceptedClientRequestId = null;
  session.settledInternal = null;
  session.waitingSameSession = false;
  // Suppress the boundary error and run the automaton. When the plan is
  // "fail" the honest error still goes out — as failOut's own delta — so
  // this generic one is dropped either way, along with the trailing
  // `error` notification it travels with.
  session.suppressErrorNotify = true;
  if (
    !isTosDisabled(text) &&
    category !== "rate-limit" &&
    !isValidationRequired(text) &&
    !isLicenseRefusal(text) &&
    isAuthDead(text)
  ) {
    const netErr = sessionAuthRefreshNetworkError(session, text);
    if (netErr !== null) {
      const honestOffline = formatOfflineAuthMessage(netErr);
      const activePrompt =
        session.pendingConsume !== null
          ? promptText(
              session.pendingConsume.params.input as PromptItem[] | undefined,
            )
          : session.lastTurnPrompt;
      if (isKeepalivePrompt(activePrompt)) {
        skipKeepaliveOnOfflineAuth(session, honestOffline);
      } else {
        failOut(session, honestOffline);
      }
      return "drop";
    }
  }
  const cause: RotationCause = isTosDisabled(text)
    ? "tos-disabled"
    : isLicenseRefusal(text)
      ? isValidationRequired(text)
        ? "validation-required"
        : "ineligible"
      : category === "rate-limit"
        ? "quota"
        : isValidationRequired(text)
          ? "validation-required"
          : isAuthDead(text)
            ? "auth-dead"
            : isModelRefusal(text)
              ? "model"
              : "ineligible";
  if (
    cause === "model" &&
    dataDir !== "" &&
    session.accountLabel !== null &&
    session.model !== undefined
  ) {
    // The in-flight refusal marks the family on this account; the rotation
    // (and every later pick) now skips it for that model (§2.3).
    markAccountModelUnsupported(
      dataDir,
      session.accountLabel,
      session.model,
    );
  }
  handleClassifiedError(session, cause, text);
  return "drop";
}

function onTurnBoundary(
  session: WSession,
  delta: Record<string, unknown>,
  holdDaemonOpen = false,
): void {
  const status = typeof delta.status === "string" ? delta.status : "failed";
  // Also reached for the boundaries made out of a `provider.error`.
  trackBoundary(session, status);
  const turnStartedAtMs = session.turnStartedAtMs;
  session.turnStartedAtMs = null;
  session.bridgeTurnBusy = false;
  if (!holdDaemonOpen) {
    session.daemonTurnOpen = false;
  }
  if (status === "cancelled" || status === "interrupted") {
    session.queue = session.queue.filter(
      (q) => !(q.kind === "internal" && q.tag === "artifact-nudge"),
    );
    session.artifactNudgeQueued = false;
    session.artifactRetries = 0;
  } else if (!session.artifactNudgeQueued) {
    session.artifactRetries = 0;
  }
  const settled = session.settledInternal;
  session.settledInternal = null;
  if (status === "completed") {
    session.hasConversationHistory = true;
    session.autoRetryCount = 0;
    clearRateLimit(session);
    if (
      dataDir !== "" &&
      accountsEnabled(process.env) &&
      session.accountLabel !== null
    ) {
      const ledger = loadLedger(dataDir);
      if (
        clearAccountGroupQuotaCooldown(
          ledger,
          session.accountLabel,
          session.model ?? null,
          Date.now(),
          turnStartedAtMs ?? undefined,
        )
      ) {
        saveLedger(dataDir, ledger);
        log(
          `thread ${session.threadId}: account ${session.accountLabel} stale quota cooldown cleared after completed turn`,
        );
      }
    }
  }
  const wasCompactInFlight = session.compactInFlight;
  session.compactInFlight = false;
  // Post-boundary work runs on a microtask: the bridge emits this delta
  // BEFORE it releases activePromptKind (finishCompaction / runTurn
  // finally), so a turn injected in the same tick gets "already active".
  queueMicrotask(() => {
    if (sessions.get(session.threadId) !== session) {
      return;
    }
    if (status === "completed") {
      // The boundary itself left on the tick that queued this.
      publishAccountState(session);
    }
    if (settled !== null) {
      settled(session, status, delta);
      return;
    }
    if (
      wasCompactInFlight &&
      status === "failed" &&
      !session.rotating
    ) {
      const armed = session.armedError;
      const armedText =
        armed !== null && !armed.handled && Date.now() - armed.atMs < 60_000
          ? armed.message
          : "";
      if (armed !== null) {
        armed.handled = true;
      }
      const deltaMsg =
        typeof delta.error === "object" && delta.error !== null
          ? String((delta.error as { message?: unknown }).message ?? "")
          : "";
      const message =
        armedText !== "" && deltaMsg !== ""
          ? `${deltaMsg}\n${armedText}`
          : armedText || deltaMsg;
      const rotCause = classifyRotationCause(message, session);
      if (rotCause !== null && rotCause !== "model") {
        coolSessionAccount(session, rotCause, message);
      }
      const category = classifyError(message);
      // Billing and auth are not "Google cannot compact"; quota rides rotation.
      if (
        compactFallbackEnabled() &&
        rotCause === null &&
        category !== "billing" &&
        category !== "unauthorized" &&
        category !== "rate-limit"
      ) {
        startCompactFallback(session);
        return;
      }
    }
    drainQueue(session);
  });
}

function resolveInterruptedPending(
  session: WSession,
  continued: "yes" | "no" | "aborted",
): void {
  if (!session.interruptedPending) {
    return;
  }
  session.interruptedPending = false;
  log(
    `suppress interrupted stream: thread=${session.threadId} continued=${continued}`,
  );
}

function flushCandidateBuffer(
  session: WSession,
  out: Record<string, unknown>[],
): void {
  if (isAgentInterruptedMessage(session.agentMessageText)) {
    session.candidateBuffer = [];
    session.heldTextClose = null;
    session.agentMessageText = "";
    session.interruptedPending = true;
    return;
  }
  for (const b of session.candidateBuffer) {
    if (session.compact?.collecting && typeof b.text === "string") {
      session.compact.summaryBuf += b.text;
    }
    if (typeof b.text === "string") {
      session.recentAssistantText = (
        session.recentAssistantText + b.text
      ).slice(-HANDOFF_STREAMED_TEXT_CAP);
    }
    out.push(b);
    session.streamedAgentMessage = true;
  }
  session.candidateBuffer = [];
  if (session.heldTextClose !== null) {
    out.push(session.heldTextClose);
    session.heldTextClose = null;
    session.agentMessageText = "";
    session.streamedAgentMessage = false;
  }
}

function processDeltaLine(
  threadId: string,
  received: Record<string, unknown>[],
): Record<string, unknown>[] {
  const deltas = dropStaleDeltas(threadId, received);
  const session = sessions.get(threadId) ?? stoppingSessions.get(threadId);
  if (session === undefined || deltas.length === 0) {
    return deltas;
  }
  drainShimEvents();
  const out: Record<string, unknown>[] = [];
  for (const delta of deltas) {
    trackTurnDelta(session, delta);
    switch (delta.kind) {
      case "turn.open": {
        session.interruptedPending = false;
        session.bridgeTurnBusy = true;
        session.streamedAgentMessage = false;
        session.agentMessageText = "";
        session.quotaRefusalText = null;
        session.validationRefusal = false;
        session.candidateBuffer = [];
        session.heldTextClose = null;
        if (session.suppressOpenNext) {
          session.suppressOpenNext = false;
          continue;
        }
        session.daemonTurnOpen = true;
        out.push(delta);
        continue;
      }
      case "turn.boundary": {
        if (isAgentInterruptedMessage(session.agentMessageText)) {
          session.candidateBuffer = [];
          session.heldTextClose = null;
          session.agentMessageText = "";
          session.interruptedPending = true;
        }
        if (session.interruptedPending) {
          resolveInterruptedPending(session, "no");
        }
        // §2.3 п.11 & п.13 (ревизия 18, ревизия 35): if candidate buffer or
        // current text matched a full validation, quota, or license refusal,
        // the marker is confirmed at boundary
        // A turn the watchdog is stopping ends here whatever it said: a
        // rotation would race the replay that follows (§14.6).
        const text = session.orphanStop ? "" : session.agentMessageText;
        const isVal = isAgentValidationMessage(text);
        const isQuota = isAgentQuotaMessage(text);
        const isLicense = isAgentLicenseMessage(text);
        if (isVal) {
          session.candidateBuffer = [];
          session.heldTextClose = null;
          session.agentMessageText = "";
          onValidationRefusalBoundary(session);
          continue;
        }
        if (isQuota) {
          const refusal = session.agentMessageText.trim();
          session.candidateBuffer = [];
          session.heldTextClose = null;
          session.agentMessageText = "";
          onQuotaRefusalBoundary(session, refusal);
          continue;
        }
        if (isLicense) {
          const refusal = session.agentMessageText.trim();
          session.candidateBuffer = [];
          session.heldTextClose = null;
          session.agentMessageText = "";
          onLicenseRefusalBoundary(session, refusal);
          continue;
        }
        const boundaryStatus =
          typeof delta.status === "string" ? delta.status : "failed";
        const holdSameSessionFailure =
          session.waitingSameSession && boundaryStatus === "failed";
        session.streamedAgentMessage = false;
        if (session.stopped) {
          stoppingSessions.delete(session.threadId);
        }
        flushCandidateBuffer(session, out);
        session.agentMessageText = "";
        if (!holdSameSessionFailure) {
          out.push(delta);
        }
        onTurnBoundary(session, delta, holdSameSessionFailure);
        continue;
      }
      case "input.accepted": {
        // §14.5: the daemon never sent the reminder. Matched by the exact id:
        // the bridge may drop its queue, and a "swallow the next one" flag
        // would then eat the user's own acceptance.
        if (orphanNudgeIds.delete(String(delta.clientRequestId))) {
          continue;
        }
        if (session.suppressAcceptedNext) {
          session.suppressAcceptedNext = false;
          if (session.pendingAcceptedClientRequestId !== null) {
            const realCreqId = session.pendingAcceptedClientRequestId;
            session.pendingAcceptedClientRequestId = null;
            session.unacceptedClientRequestId = null;
            out.push({ kind: "input.accepted", clientRequestId: realCreqId });
          }
          continue;
        }
        out.push(delta);
        continue;
      }
      case "item.textDelta": {
        if (
          session.interruptedPending &&
          delta.channel !== "agentMessage" &&
          typeof delta.text === "string" &&
          /\S/.test(delta.text)
        ) {
          resolveInterruptedPending(session, "yes");
        }
        if (
          delta.channel === "agentMessage" &&
          typeof delta.text === "string"
        ) {
          if (session.heldTextClose !== null) {
            flushCandidateBuffer(session, out);
            session.agentMessageText = "";
          }
          const candidateText = session.agentMessageText + delta.text;
          if (isAgentMarkerCandidate(candidateText)) {
            session.agentMessageText = candidateText;
            session.candidateBuffer.push(delta);
            continue;
          }
          // Point 0: divergence (§2.3 п. 15, ревизия 19)
          const trimmedLeading = candidateText.trimStart();
          const firstNl = trimmedLeading.indexOf("\n");
          if (
            firstNl !== -1 &&
            isAgentInterruptedMessage(trimmedLeading.slice(0, firstNl))
          ) {
            session.candidateBuffer = [];
            session.heldTextClose = null;
            session.interruptedPending = true;
            const rest = trimmedLeading.slice(firstNl + 1);
            if (rest.length > 0) {
              if (isAgentMarkerCandidate(rest)) {
                session.agentMessageText = rest;
                session.candidateBuffer.push({ ...delta, text: rest });
                continue;
              }
              const restDelta = { ...delta, text: rest };
              session.agentMessageText = rest;
              out.push(restDelta);
              session.streamedAgentMessage = true;
              if (session.compact?.collecting) {
                session.compact.summaryBuf += rest;
              }
              session.recentAssistantText = (
                session.recentAssistantText + rest
              ).slice(-HANDOFF_STREAMED_TEXT_CAP);
              if (session.interruptedPending && /\S/.test(rest)) {
                resolveInterruptedPending(session, "yes");
              }
            } else {
              session.agentMessageText = "";
            }
            continue;
          } else if (isAgentInterruptedMessage(session.agentMessageText)) {
            session.candidateBuffer = [];
            session.heldTextClose = null;
            session.agentMessageText = "";
            session.interruptedPending = true;
            if (isAgentMarkerCandidate(delta.text)) {
              session.agentMessageText = delta.text;
              session.candidateBuffer.push(delta);
              continue;
            }
            session.agentMessageText = delta.text;
            session.streamedAgentMessage = true;
            if (session.compact?.collecting) {
              session.compact.summaryBuf += delta.text;
            }
            session.recentAssistantText = (
              session.recentAssistantText + delta.text
            ).slice(-HANDOFF_STREAMED_TEXT_CAP);
            out.push(delta);
            if (session.interruptedPending && /\S/.test(delta.text)) {
              resolveInterruptedPending(session, "yes");
            }
            continue;
          }
          // Default divergence: flush buffered candidate chunks and process normally
          flushCandidateBuffer(session, out);
          session.agentMessageText = candidateText;
          session.streamedAgentMessage = true;
          if (session.compact?.collecting) {
            session.compact.summaryBuf += delta.text;
          }
          session.recentAssistantText = (
            session.recentAssistantText + delta.text
          ).slice(-HANDOFF_STREAMED_TEXT_CAP);
          if (session.interruptedPending && /\S/.test(delta.text)) {
            resolveInterruptedPending(session, "yes");
          }
        }
        out.push(delta);
        continue;
      }
      case "item.open": {
        const item = optionsRecord(delta.item);
        if (item.type === "compaction") {
          session.compactInFlight = true;
        }
        if (isAgentInterruptedMessage(session.agentMessageText)) {
          session.candidateBuffer = [];
          session.heldTextClose = null;
          session.agentMessageText = "";
          session.interruptedPending = true;
        } else if (
          session.heldTextClose !== null ||
          session.candidateBuffer.length > 0
        ) {
          flushCandidateBuffer(session, out);
        }
        if (session.interruptedPending && item.type !== "agentMessage") {
          resolveInterruptedPending(session, "yes");
        }
        session.agentMessageText = "";
        out.push(delta);
        continue;
      }
      case "item.textClose": {
        if (delta.channel === "agentMessage") {
          if (session.stopped && !session.streamedAgentMessage) {
            session.heldTextClose = null;
            continue;
          }
          if (isAgentInterruptedMessage(session.agentMessageText)) {
            session.candidateBuffer = [];
            session.heldTextClose = null;
            session.agentMessageText = "";
            session.streamedAgentMessage = false;
            session.interruptedPending = true;
            out.push(delta);
            continue;
          }
          if (
            isAgentQuotaMessage(session.agentMessageText) ||
            isAgentValidationMessage(session.agentMessageText) ||
            isAgentLicenseMessage(session.agentMessageText)
          ) {
            session.heldTextClose = delta;
            continue;
          }
          flushCandidateBuffer(session, out);
          session.agentMessageText = "";
          session.streamedAgentMessage = false;
        }
        out.push(delta);
        continue;
      }
      case "item.close": {
        const item = optionsRecord(delta.item);
        if (item.type === "agentMessage") {
          if (session.stopped && !session.streamedAgentMessage) {
            session.heldTextClose = null;
            continue;
          }
          if (isAgentInterruptedMessage(session.agentMessageText)) {
            session.candidateBuffer = [];
            session.heldTextClose = null;
            session.agentMessageText = "";
            session.streamedAgentMessage = false;
            session.interruptedPending = true;
            out.push(delta);
            continue;
          }
          if (
            isAgentQuotaMessage(session.agentMessageText) ||
            isAgentValidationMessage(session.agentMessageText) ||
            isAgentLicenseMessage(session.agentMessageText)
          ) {
            session.heldTextClose = delta;
            continue;
          }
          flushCandidateBuffer(session, out);
          session.agentMessageText = "";
          session.streamedAgentMessage = false;
        } else {
          if (isAgentInterruptedMessage(session.agentMessageText)) {
            session.candidateBuffer = [];
            session.heldTextClose = null;
            session.agentMessageText = "";
            session.interruptedPending = true;
          } else if (
            session.heldTextClose !== null ||
            session.candidateBuffer.length > 0
          ) {
            flushCandidateBuffer(session, out);
          }
          if (session.interruptedPending && item.type !== "agentMessage") {
            resolveInterruptedPending(session, "yes");
          }
          session.agentMessageText = "";
        }
        out.push(delta);
        continue;
      }
      case "session.reset": {
        if (session.interruptedPending) {
          resolveInterruptedPending(session, "aborted");
        }
        session.candidateBuffer = [];
        session.heldTextClose = null;
        if (
          !session.rotating &&
          !session.waitingSameSession &&
          session.compact === null
        ) {
          session.recentAssistantText = "";
        }
        // When a daemon turn is already open (in-flight quota/eligibility
        // rotation, same-session preserve-context resume, or compaction
        // fallback), forwarding session.reset wipes the host-daemon delta
        // assembler's currentTurnId without settling the open turn on BB
        // Server — causing the replay's output to fall into noTurnFallback
        // (`provider/unhandled`) and leaving the turn stuck open forever.
        if (session.daemonTurnOpen) {
          continue;
        }
        out.push(delta);
        continue;
      }
      case "provider.error": {
        if (onProviderErrorDelta(session, delta) === "drop") {
          continue;
        }
        const errText =
          typeof delta.detail === "string" && delta.detail.length > 0
            ? delta.detail
            : typeof delta.message === "string"
              ? delta.message
              : "";
        const info = nativeErrorInfo(errText);
        const settlesFromSdk = delta.settlesTurn !== false;
        const enrichedError: Record<string, unknown> = {
          ...delta,
          ...(info !== undefined && delta.errorInfo === undefined
            ? { errorInfo: info, category: info.category }
            : {}),
          settlesTurn: false,
        };
        if (!settlesFromSdk) {
          if (info?.category === "rate-limit") {
            const effectiveResetsAtMs = computeEffectiveResetsAtMs(
              session,
              errText,
            );
            session.rateLimitsBlocked = true;
            session.blockedResetsAtMs = effectiveResetsAtMs;
            armRateLimitUnblockTimer(session);
            out.push(
              makeRateLimitsDelta("blocked", effectiveResetsAtMs, errText),
            );
          }
          out.push(enrichedError);
          continue;
        }
        // During same-session-replay, hold the failure so onSettled decides
        // whether to rotate or failOut once without duplicating provider.error.
        if (session.waitingSameSession) {
          const synthBoundary = {
            kind: "turn.boundary",
            status: "failed",
            error: { message: errText },
          };
          onTurnBoundary(session, synthBoundary, true);
          continue;
        }
        if (
          session.heldTextClose !== null ||
          session.candidateBuffer.length > 0
        ) {
          flushCandidateBuffer(session, out);
        }
        session.agentMessageText = "";
        if (info?.category === "rate-limit") {
          const effectiveResetsAtMs = computeEffectiveResetsAtMs(
            session,
            errText,
          );
          session.rateLimitsBlocked = true;
          session.blockedResetsAtMs = effectiveResetsAtMs;
          armRateLimitUnblockTimer(session);
          out.push(makeRateLimitsDelta("blocked", effectiveResetsAtMs, errText));
        }
        out.push(enrichedError);
        const synthBoundary = {
          kind: "turn.boundary",
          status: "failed",
          error: { message: errText },
        };
        const wasOpen = session.daemonTurnOpen;
        if (wasOpen) {
          out.push(synthBoundary);
        }
        if (info?.category === "rate-limit") {
          drainQueuedDaemonTurnsIntoQuotaPacket(
            session,
            errText ||
              "⚠ Rate limit reached (429): slow down and try again later.",
            out,
          );
        }
        if (
          wasOpen ||
          session.bridgeTurnBusy ||
          session.settledInternal !== null
        ) {
          onTurnBoundary(session, synthBoundary);
        }
        continue;
      }
      case "extension.state": {
        const payload = optionsRecord(delta.payload);
        if (
          delta.extensionKind === SESSION_OPTIONS_KIND &&
          session.accountLabel !== null &&
          Array.isArray(payload.options)
        ) {
          // Passed on as it is, it would wipe the account option (§13.11).
          session.innerSessionOptions = payload.options.filter(
            (option) => optionsRecord(option).id !== ACCOUNT_OPTION_ID,
          );
          session.innerSessionOptionsDue = true;
          continue;
        }
        out.push(delta);
        continue;
      }
      default: {
        if (delta.kind === "toolCall" || delta.kind === "commandExecution") {
          if (isAgentInterruptedMessage(session.agentMessageText)) {
            session.candidateBuffer = [];
            session.heldTextClose = null;
            session.agentMessageText = "";
            session.interruptedPending = true;
          } else if (
            session.heldTextClose !== null ||
            session.candidateBuffer.length > 0
          ) {
            flushCandidateBuffer(session, out);
          }
          if (session.interruptedPending) {
            resolveInterruptedPending(session, "yes");
          }
          session.agentMessageText = "";
        }
        out.push(delta);
        continue;
      }
    }
  }
  if (isNudgeDelivered(session) && out.some(isAgentReply)) {
    endOrphanEpisode(session);
  }
  return out;
}

function interceptOutbound(line: string): void {
  drainShimEvents();
  let msg: Record<string, unknown> | null = null;
  try {
    const parsed = JSON.parse(line) as unknown;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      msg = parsed as Record<string, unknown>;
    }
  } catch {
    // Not JSON: pass through untouched.
  }
  if (msg === null) {
    rawWrite(`${line}\n`);
    return;
  }
  // JSON-RPC response.
  if (
    msg.method === undefined &&
    msg.id !== undefined &&
    ("result" in msg || "error" in msg)
  ) {
    if (typeof msg.id === "number") {
      const waiter = internalWaiters.get(msg.id);
      if (waiter !== undefined) {
        internalWaiters.delete(msg.id);
        waiter("error" in msg ? false : true, msg.result, msg.error);
        return;
      }
    }
    const steer = findUnacceptedSteer(msg.id as JsonRpcId);
    if (steer !== null) {
      const { session, entry } = steer;
      switch (
        steerResponseAction(
          "error" in msg ? "error" : "result",
          session.orphanStop,
        )
      ) {
        case "confirm":
          entry.alreadyAcked = true;
          break;
        case "reject":
          session.unacceptedSteers.splice(
            session.unacceptedSteers.indexOf(entry),
            1,
          );
          break;
        case "suppress":
          return;
      }
      rawWrite(`${line}\n`);
      return;
    }
    const sink = internalAnswers.get(msg.id as JsonRpcId);
    const pendingTurn = pendingDaemonTurns.get(msg.id as JsonRpcId);
    if (pendingTurn !== undefined) {
      pendingDaemonTurns.delete(msg.id as JsonRpcId);
      if ("error" in msg) {
        handlePreOpenTurnError(
          pendingTurn.session,
          pendingTurn.turn,
          errorMessageOf(msg.error),
          line,
        );
        return;
      }
      rawWrite(`${line}\n`);
      return;
    }
    const pending = pendingDaemonSessions.get(msg.id as JsonRpcId);
    if (pending === undefined) {
      if (sink !== undefined) {
        internalAnswers.delete(msg.id as JsonRpcId);
        sink(!("error" in msg), msg.result, msg.error);
        return;
      }
      if (swallowedLateAnswers.delete(msg.id as JsonRpcId)) {
        log(
          `swallowed late bridge answer id=${String(msg.id)} — the request was already answered by the early-exit synthesis`,
        );
        return;
      }
      rawWrite(`${line}\n`);
      return;
    }
    pendingDaemonSessions.delete(msg.id as JsonRpcId);
    if (pending.synthesized === true) {
      // The early-exit error already reached the daemon; this is the
      // bridge's own answer for a request that no longer waits.
      log(
        `thread ${pending.session.threadId}: swallowed duplicate ${pending.kind} answer id=${String(msg.id)} after synthesized early-exit error`,
      );
      return;
    }
    const earlyExitMessage = pending.earlyExit?.message ?? null;
    if (pending.earlyExit !== undefined) {
      // Bridge answered inside the grace window — its real error drives
      // the refusal classification, not our synthesized text.
      clearTimeout(pending.earlyExit.timer);
      pending.earlyExit = undefined;
    }
    const errorText = "error" in msg ? errorMessageOf(msg.error) : null;
    // On macOS the shim's last stderr write can lose the race to
    // process.exit, so the bridge's exit error carries no refusal text.
    // The shim-shutdown event already captured the tail — classify the
    // answer glued with it, or the account slips past parking.
    const classifyText =
      errorText !== null && earlyExitMessage !== null
        ? `${errorText}\n${earlyExitMessage}`
        : errorText;
    if (
      classifyText !== null &&
      !isLicenseRefusal(classifyText) &&
      isModelRefusal(classifyText) &&
      pending.session.accountLabel !== null &&
      pending.session.model !== undefined &&
      dataDir !== ""
    ) {
      // The picked account's catalog claimed the family — the refusal
      // disproves it (§2.3). Mark and re-drive on the next suitable
      // sibling; the daemon sees only the final answer.
      retryDaemonSession(msg.id as JsonRpcId, pending, msg);
      return;
    }
    if (
      classifyText !== null &&
      !isLicenseRefusal(classifyText) &&
      isAuthDead(classifyText)
    ) {
      const netErr = sessionAuthRefreshNetworkError(
        pending.session,
        classifyText,
      );
      if (netErr !== null) {
        settleOfflineSessionInit(
          msg.id as JsonRpcId,
          pending,
          sink,
          netErr,
        );
        return;
      }
    }
    const parkedCause =
      classifyText !== null &&
      pending.session.accountLabel !== null &&
      dataDir !== ""
        ? internalRefusalCauseOf(classifyText, pending.session)
        : null;
    if (parkedCause !== null) {
      // §2.3 п.11 (ревизия 15) & §3: a parking/auth refusal
      // (VALIDATION_REQUIRED/ToS, eligibility, or genuine auth-dead) at
      // session build parks the account — the thread moves to a sibling or
      // fails honestly without leaking the shim argv.
      retryDaemonSessionParked(
        msg.id as JsonRpcId,
        pending,
        parkedCause,
        classifyText ?? undefined,
      );
      return;
    }
    if (
      classifyText !== null &&
      pending.session.accountLabel === null &&
      !isLicenseRefusal(classifyText) &&
      isAuthDead(classifyText)
    ) {
      const honestDirectAuth = formatHonestAuthDeadMessage(
        pending.session,
        null,
      );
      if (sink !== undefined) {
        internalAnswers.delete(msg.id as JsonRpcId);
        sink(false, undefined, { code: -32000, message: honestDirectAuth });
        return;
      }
      sendError(msg.id as JsonRpcId, -32000, honestDirectAuth);
      failQueuedDaemonTurns(pending.session, honestDirectAuth);
      return;
    }
    if (sink !== undefined) {
      internalAnswers.delete(msg.id as JsonRpcId);
      sink(errorText === null, msg.result, msg.error);
      if (errorText === null) {
        queueMicrotask(() => {
          if (
            sessions.get(pending.session.threadId) === pending.session &&
            !pending.session.stopped
          ) {
            drainQueue(pending.session);
          }
        });
      }
      return;
    }
    replayedInits.delete(msg.id as JsonRpcId);
    rawWrite(`${line}\n`);
    if (errorText === null) {
      queueMicrotask(() => {
        if (
          sessions.get(pending.session.threadId) === pending.session &&
          !pending.session.stopped
        ) {
          drainQueue(pending.session);
        }
      });
    } else {
      failQueuedDaemonTurns(pending.session, errorText);
    }
    return;
  }
  // Outbound requests (the bridge asks the daemon: interaction/request etc.).
  if (msg.method === "interaction/request" && msg.id !== undefined) {
    const params = optionsRecord(msg.params);
    if (typeof params.threadId === "string") {
      pendingInteractions.set(msg.id as JsonRpcId, {
        threadId: params.threadId,
        payload: optionsRecord(params.payload),
      });
      const asking = sessions.get(params.threadId);
      if (asking !== undefined) {
        endOrphanEpisode(asking);
        noteTurnActivity(asking);
      }
    }
    rawWrite(`${line}\n`);
    return;
  }
  switch (msg.method) {
    case "thread/delta": {
      const params = optionsRecord(msg.params);
      const threadId = params.threadId;
      if (typeof threadId !== "string" || !Array.isArray(params.deltas)) {
        rawWrite(`${line}\n`);
        return;
      }
      const filtered = processDeltaLine(
        threadId,
        params.deltas as Record<string, unknown>[],
      );
      if (filtered.length > 0) {
        writeOutbound({
          jsonrpc: "2.0",
          method: "thread/delta",
          params: { ...params, deltas: filtered },
        });
      }
      publishInnerSessionOptions(threadId);
      return;
    }
    case "thread/identity": {
      const identityParams = optionsRecord(msg.params);
      onThreadIdentity(identityParams);
      rawWrite(`${line}\n`);
      // Only now: the daemon must know the session before its state.
      const announced =
        typeof identityParams.threadId === "string"
          ? sessions.get(identityParams.threadId)
          : undefined;
      if (announced !== undefined) {
        publishAccountState(announced);
      }
      return;
    }
    case "session/replaced": {
      noteSessionReplaced(optionsRecord(msg.params).threadId);
      rawWrite(`${line}\n`);
      return;
    }
    case "error": {
      const params = optionsRecord(msg.params);
      const session =
        typeof params.threadId === "string"
          ? sessions.get(params.threadId)
          : undefined;
      if (session?.suppressErrorNotify) {
        session.suppressErrorNotify = false;
        return;
      }
      const message = typeof params.message === "string" ? params.message : "";
      const category = classifyError(message);
      if (
        session !== undefined &&
        (session.daemonTurnOpen ||
          session.bridgeTurnBusy ||
          session.compact !== null) &&
        (category === "rate-limit" ||
          isTosDisabled(message) ||
          isValidationRequired(message) ||
          isAuthDead(message) ||
          isAccountIneligible(message) ||
          isModelRefusal(message))
      ) {
        session.bridgeTurnBusy = false;
        session.settledInternal = null;
        session.waitingSameSession = false;
        if (
          !isTosDisabled(message) &&
          category !== "rate-limit" &&
          !isValidationRequired(message) &&
          !isLicenseRefusal(message) &&
          isAuthDead(message)
        ) {
          const netErr = sessionAuthRefreshNetworkError(session, message);
          if (netErr !== null) {
            const honestOffline = formatOfflineAuthMessage(netErr);
            const activePrompt =
              session.pendingConsume !== null
                ? promptText(
                    session.pendingConsume.params.input as
                      | PromptItem[]
                      | undefined,
                  )
                : session.lastTurnPrompt;
            if (isKeepalivePrompt(activePrompt)) {
              skipKeepaliveOnOfflineAuth(session, honestOffline);
            } else {
              failOut(session, honestOffline);
            }
            return;
          }
        }
        const cause: RotationCause = isTosDisabled(message)
          ? "tos-disabled"
          : isLicenseRefusal(message)
            ? isValidationRequired(message)
              ? "validation-required"
              : "ineligible"
            : category === "rate-limit"
              ? "quota"
              : isValidationRequired(message)
                ? "validation-required"
                : isAuthDead(message)
                  ? "auth-dead"
                  : isModelRefusal(message)
                    ? "model"
                    : "ineligible";
        if (
          cause === "model" &&
          dataDir !== "" &&
          session.accountLabel !== null &&
          session.model !== undefined
        ) {
          markAccountModelUnsupported(
            dataDir,
            session.accountLabel,
            session.model,
          );
        }
        handleClassifiedError(session, cause, message);
        return;
      }
      rawWrite(`${line}\n`);
      return;
    }
    default: {
      rawWrite(`${line}\n`);
      return;
    }
  }
}

// ---------------------------------------------------------------------------
// Inbound dispatch
// ---------------------------------------------------------------------------

/**
 * Daemon-bound thread/start|thread/resume requests we forwarded: when the
 * picked account refuses the model at session build (a stale catalog
 * record — set_config_option/set_model or session/load says
 * "Unknown model ID"), the wrapper marks the family unsupported and drives
 * the same request on the next suitable sibling. The daemon only ever sees
 * the final answer.
 */
interface PendingDaemonSession {
  session: WSession;
  kind: "start" | "resume";
  params: Record<string, unknown>;
  /** The early-shim-death path already answered this request: the bridge's
   * own response for the same id is a duplicate — swallow it. */
  synthesized?: boolean;
  /** Shim died while the bridge's own answer is still in flight: the grace
   * timer before synthesizing our own error, so the real response (which
   * carries the refusal text the parking/rotation classification needs)
   * wins when it arrives. */
  earlyExit?: { timer: NodeJS.Timeout; message: string };
}
const EARLY_EXIT_GRACE_MS = 4_000;
const pendingDaemonSessions = new Map<JsonRpcId, PendingDaemonSession>();

/**
 * Ids of requests we already answered by synthesis whose pending entry was
 * later torn down (discardSession clears the map wholesale). The bridge's
 * late response for such an id must still be swallowed — insertion-ordered
 * FIFO, capped so it cannot grow without bound.
 */
const swallowedLateAnswers = new Set<JsonRpcId>();
const SWALLOWED_LATE_ANSWERS_CAP = 128;

function rememberSwallowedLateAnswer(id: JsonRpcId): void {
  swallowedLateAnswers.add(id);
  if (swallowedLateAnswers.size > SWALLOWED_LATE_ANSWERS_CAP) {
    const oldest = swallowedLateAnswers.values().next().value;
    if (oldest !== undefined) {
      swallowedLateAnswers.delete(oldest);
    }
  }
}

function poolPickAccount(
  session: WSession,
): "picked" | "direct" | "unoffered" | "parked" {
  if (dataDir === "" || !accountsEnabled(process.env)) {
    session.accountLabel = null;
    return "direct";
  }
  // §13.10: the account picked for this thread, if it can take the model.
  const manual = preferredTarget(session);
  if (manual.refusal !== null) {
    log(
      `thread ${session.threadId}: picked account ${session.account.preferred.label} cannot take the thread (${manual.refusal}); back to auto`,
    );
    resetChoice(session.account);
  }
  const ledger = loadLedger(dataDir);
  const accounts = listAccounts(dataDir);
  const catalog = accountModelCatalog();
  const picked =
    manual.account ??
    pickAccount(ledger, accounts, null, {
      family: session.model ?? null,
      models: catalog,
      locallyAvailable: (label) => locallyAvailable(ledger, label),
    });
  session.accountLabel = picked?.label ?? null;
  if (picked === null) {
    // §2.3 п.7: with every pool account parked (any parkedReason), even a
    // model-less request must fail honestly — a silent direct-mode fall
    // onto the default HOME would hide the parked pool.
    const eligible = accounts.filter(
      (a) => accountPriority(ledger.accounts[a.label]) > 0,
    );
    if (
      eligible.length > 0 &&
      eligible.every(
        (a) => ledger.accounts[a.label]?.parkedReason !== undefined,
      )
    ) {
      return "parked";
    }
    // §2.3: when every eligible account's catalog says it cannot serve the
    // model, fail honestly instead of landing on an account without it.
    if (
      session.model !== undefined &&
      accounts.length > 0 &&
      !poolOffersModel(ledger, accounts, catalog, session.model)
    ) {
      return "unoffered";
    }
    return "direct";
  }
  markAccountUse(ledger, picked.label);
  saveLedger(dataDir, ledger);
  const pinnedInstall = installNameFor(picked.label);
  log(
    `thread ${session.threadId}: pinned to account ${picked.label} (model ${session.model ?? "default"}, proxy ${picked.proxy !== null ? "yes" : "no"}${pinnedInstall !== null ? `, install=${pinnedInstall}` : ""})`,
  );
  return "picked";
}

/**
 * The session's owner cannot serve the requested model: resume becomes a
 * fresh thread on a free sibling — the same transform the cooled-owner
 * path runs — with session/replaced naming both accounts and the reason.
 * `onManualFailure` hands the resume back to the untouched owner when the
 * hand-picked account does not start (§13.10).
 */
function resumeOnSibling(
  session: WSession,
  id: JsonRpcId,
  providerThreadId: string,
  account: AccountHome,
  reason: RotationCause | "install",
  onManualFailure?: () => void,
): void {
  session.needsHandoff = true;
  session.hasConversationHistory = false;
  session.providerThreadId = null;
  session.rotating = true; // hold daemon turns until the sibling is up
  const siblingInstall = installNameFor(account.label);
  log(
    `thread ${session.threadId}: move ${session.accountLabel ?? "none"} → ${account.label} (resume on sibling${siblingInstall !== null ? `, install=${siblingInstall}` : ""})`,
  );
  beginAccountSwitch(session, session.accountLabel, reason, account.label);
  session.accountLabel = account.label;
  session.envVars = filterEnvVars(
    session.baseOptions.envVars,
    session.accountLabel !== null,
  );
  const ledger = loadLedger(dataDir);
  markAccountUse(ledger, account.label);
  saveLedger(dataDir, ledger);
  const launchError = buildLaunch(session);
  if (launchError !== null) {
    // §5 п.2: the sibling's install cannot run here — no substitution.
    // Move on to the next free sibling; the failed one is out of
    // locallyAvailable, so the search cannot loop back to it.
    log(
      `thread ${session.threadId}: resume sibling ${account.label} cannot launch: ${launchError}`,
    );
    if (onManualFailure !== undefined) {
      onManualFailure();
      return;
    }
    const { account: next } = freeSibling(session, account.label);
    if (next === null) {
      session.rotating = false;
      session.needsHandoff = false;
      sendError(
        id,
        -32000,
        `agy could not start on the resume sibling: ${launchError}`,
      );
      return;
    }
    resumeOnSibling(session, id, providerThreadId, next, "install");
    return;
  }
  const startParams = {
    ...session.baseParams,
    threadId: session.threadId,
    cwd: session.cwd,
    options: rewriteOptions(session, { ...session.baseOptions }),
  };
  delete (startParams as { providerThreadId?: unknown }).providerThreadId;
  void internalRequest("thread/start", startParams).then(({ ok, error }) => {
    session.rotating = false;
    if (!ok) {
      session.needsHandoff = false;
      const errorText = errorMessageOf(error);
      if (onManualFailure !== undefined) {
        // Same marks as below, but the owner's conversation is still there.
        log(
          `thread ${session.threadId}: picked account ${account.label} did not start: ${errorText.slice(0, 300)}`,
        );
        const cause = internalRefusalCauseOf(errorText, session);
        if (
          session.model !== undefined &&
          !isLicenseRefusal(errorText) &&
          isModelRefusal(errorText)
        ) {
          markAccountModelUnsupported(dataDir, account.label, session.model);
        } else if (cause !== null) {
          coolSessionAccount(session, cause, errorText);
        } else if (classifyError(errorText) === "rate-limit") {
          coolSessionAccount(session, "quota", errorText);
        }
        onManualFailure();
        return;
      }
      // §2.3 п.10: the sibling's own model refusal means the fresh record
      // lied — mark it, probe it, and answer honestly; no third hop.
      if (
        dataDir !== "" &&
        session.model !== undefined &&
        !isLicenseRefusal(errorText) &&
        isModelRefusal(errorText)
      ) {
        markAccountModelUnsupported(dataDir, account.label, session.model);
        maybeProbeCatalog(account.label);
        const resetsAt = nearestCooldownEnd(session);
        const modelErr =
          resetsAt !== null
            ? `model ${session.model} is cooling on every pool account that offers it; earliest window reopens at ${new Date(resetsAt).toISOString()}`
            : `model ${session.model} is not offered by any pool account`;
        log(
          `thread ${session.threadId}: thread/resume refused (model ${session.model ?? "default"}): ${modelErr}`,
        );
        sendError(id, -32000, modelErr);
        return;
      }
      // §2.3 п.11 (ревизия 13.1): the sibling itself refuses with
      // VALIDATION_REQUIRED/ToS — park it permanently and try the next
      // free account instead of a bare error.
      const parkedCause = internalRefusalCauseOf(errorText, session);
      if (dataDir !== "" && parkedCause !== null) {
        const cooled = coolSessionAccount(session, parkedCause, errorText);
        if (cooled === "breaker") {
          const honest =
            parkedCause === "auth-dead"
              ? formatHonestAuthDeadMessage(session, account.label)
              : `account ${account.label} failed Google's Antigravity eligibility check`;
          log(
            `thread ${session.threadId}: thread/resume refused (model ${session.model ?? "default"}): ${honest} (breaker open)`,
          );
          sendError(id, -32000, honest);
          return;
        }
        const { account: next } = freeSibling(session, account.label);
        if (next === null) {
          const honest =
            parkedCause === "validation-required"
              ? `account ${account.label} needs Google account verification`
              : parkedCause === "tos-disabled"
                ? `account ${account.label} was disabled by Google (Terms of Service)`
                : parkedCause === "auth-dead"
                  ? formatHonestAuthDeadMessage(session, account.label)
                  : `account ${account.label} failed Google's Antigravity eligibility check`;
          // §2.3 п.12 (ревизия 14): journal the refusal — thread, model,
          // reason.
          log(
            `thread ${session.threadId}: thread/resume refused (model ${session.model ?? "default"}): ${honest}`,
          );
          sendError(id, -32000, honest);
          return;
        }
        resumeOnSibling(session, id, providerThreadId, next, parkedCause);
        return;
      }
      if (isAuthDead(errorText)) {
        const netErr = sessionAuthRefreshNetworkError(session, errorText);
        if (netErr !== null) {
          const honestOffline = formatOfflineAuthMessage(netErr);
          log(
            `thread ${session.threadId}: thread/resume sibling hit offline OAuth refresh: ${honestOffline}`,
          );
          sendError(id, -32000, honestOffline);
          return;
        }
      }
      // §2.3 п.12 (ревизия 14): journal the refusal — thread, model,
      // reason.
      log(
        `thread ${session.threadId}: thread/resume refused (model ${session.model ?? "default"}): agy could not start on the resume sibling: ${errorText.slice(0, 300)}`,
      );
      sendError(
        id,
        -32000,
        `agy could not start on the resume sibling: ${errorText.slice(0, 300)}`,
      );
      return;
    }
    const { landed } = session.account;
    sendNotification("session/replaced", {
      threadId: session.threadId,
      providerThreadId: session.providerThreadId,
      reason:
        landed !== null
          ? replacedReason(landed, { kind: "resume", id: providerThreadId })
          : `resumed conversation ${providerThreadId} continues on ${account.label}, so the conversation context does not carry over`,
      contextLost: true,
    });
    // The thread/start response doubles as the resume answer.
    sendResult(id, {
      providerThreadId: session.providerThreadId,
      sessionRestorable: true,
    });
    drainQueue(session);
  });
}

/**
 * The parking classes an error string can carry: VALIDATION_REQUIRED or
 * the eligibility "Verify your account to continue" (both permanent
 * validation parking) and a Terms-of-Service disable. One classifier for
 * every internal start path so none of them invents its own list.
 */
function parkedCauseOf(
  errorText: string,
): "validation-required" | "tos-disabled" | null {
  return isValidationRequired(errorText)
    ? "validation-required"
    : isTosDisabled(errorText)
      ? "tos-disabled"
      : null;
}

/**
 * The refusal cause an internal start/resume error can carry (§2.3 п.11,
 * ревизия 15): the strict parked causes, or the eligibility family — its
 * verify-request/link variant parks permanently inside coolSessionAccount
 * while the rest takes the 2h location cooldown, all under the same
 * breaker, exactly like the daemon-facing path.
 */
function internalRefusalCauseOf(
  errorText: string,
  session?: WSession,
): "validation-required" | "tos-disabled" | "ineligible" | "auth-dead" | null {
  const strict = parkedCauseOf(errorText);
  if (strict !== null) {
    return strict;
  }
  if (isLicenseRefusal(errorText)) {
    return "ineligible";
  }
  if (isAuthDead(errorText)) {
    if (sessionAuthRefreshNetworkError(session, errorText) !== null) {
      return null;
    }
    return "auth-dead";
  }
  return isAccountIneligible(errorText) ? "ineligible" : null;
}

function settleOfflineSessionInit(
  id: JsonRpcId,
  pending: PendingDaemonSession,
  sink: ((ok: boolean, result: unknown, error: unknown) => void) | undefined,
  netErr: string,
): void {
  const { session } = pending;
  const honestOffline = formatOfflineAuthMessage(netErr);
  log(
    `thread ${session.threadId}: ${pending.kind} on ${session.accountLabel ?? "direct"} hit offline OAuth refresh (${netErr.slice(0, 180)}); not parking or rotating`,
  );
  if (pending.kind === "resume" && sink === undefined) {
    const providerThreadId =
      typeof pending.params.providerThreadId === "string"
        ? pending.params.providerThreadId
        : (session.providerThreadId ?? "");
    session.offlineResumeError = honestOffline;
    sendResult(id, {
      providerThreadId,
      sessionRestorable: true,
    });
    queueMicrotask(() => {
      if (sessions.get(session.threadId) === session && !session.stopped) {
        drainQueue(session);
      }
    });
    return;
  }
  if (sink !== undefined) {
    internalAnswers.delete(id);
    sink(false, undefined, { code: -32000, message: honestOffline });
    return;
  }
  sendError(id, -32000, honestOffline);
  failQueuedDaemonTurns(session, honestOffline);
  discardSession(session);
}

/**
 * A delegated thread/start|resume failed with a model refusal: the
 * account's catalog record lied. Mark the family unsupported, then — for
 * a start — re-drive the request on the next suitable sibling until one
 * accepts or the pool runs out; for a resume the sibling transform opens
 * a fresh thread instead (the conversation cannot move).
 */
function retryDaemonSession(
  id: JsonRpcId,
  pending: PendingDaemonSession,
  refusalMessage: Record<string, unknown>,
): void {
  const { session } = pending;
  markAccountModelUnsupported(
    dataDir,
    session.accountLabel as string,
    session.model as string,
  );
  const family = session.model;
  const honestUnoffered = (): void => {
    if (session.accountLabel !== null) {
      maybeProbeCatalog(session.accountLabel);
    }
    const resetsAt = nearestCooldownEnd(session);
    const modelErr =
      resetsAt !== null
        ? `model ${family ?? "?"} is cooling on every pool account that offers it; earliest window reopens at ${new Date(resetsAt).toISOString()}`
        : `model ${family ?? "?"} is not offered by any pool account`;
    // §2.3 п.12 (ревизия 14): the no-carrier refusal is journaled —
    // thread, model, reason.
    log(
      `thread ${session.threadId}: ${pending.kind === "resume" ? "thread/resume" : "thread/start"} refused (model ${family ?? "default"}): ${modelErr}`,
    );
    sendError(id, -32000, modelErr);
  };
  // §2.3 п.10: the hop needs a FRESH-catalog supporter. A sibling whose
  // record merely went stale is not a "no" — freeSibling's catalog read
  // has just queued its `agy models` probe, so wait that round out once
  // (≤ MODEL_PICK_PROBE_WAIT_MS, request held like a cold start) and look
  // again before answering "not offered by any pool account".
  let probeWaitSpent = false;
  const withFreshSupporter = (
    then: (
      account: { label: string; home: string; proxy: string | null } | null,
    ) => void,
  ): void => {
    const { account } = freeSibling(session, session.accountLabel, {
      freshModelOnly: true,
    });
    if (account !== null || probeWaitSpent || family === undefined) {
      then(account);
      return;
    }
    const urgentCandidates = queueModelRefusalUrgentProbes(
      family,
      session.accountLabel,
    );
    if (
      urgentCandidates.length === 0 ||
      (!hasLocalUrgentWork() && !hasForeignInFlightOnDisk(urgentCandidates))
    ) {
      then(null);
      return;
    }
    probeWaitSpent = true;
    log(
      `thread ${session.threadId}: no fresh-catalog sibling offers ${family ?? "?"}; waiting on agy models probes before refusing`,
    );
    session.pendingInitId = id;
    void waitModelProbesBounded({
      watchLabels: urgentCandidates,
      demoteOnFinish: urgentCandidates,
      stopWhen: () =>
        freeSibling(session, session.accountLabel, { freshModelOnly: true })
          .account !== null,
    }).then(() => {
      if (sessions.get(session.threadId) !== session || session.stopped) {
        return;
      }
      session.pendingInitId = null;
      then(
        freeSibling(session, session.accountLabel, { freshModelOnly: true })
          .account,
      );
    });
  };
  if (pending.kind === "resume") {
    const providerThreadId =
      typeof pending.params.providerThreadId === "string"
        ? pending.params.providerThreadId
        : session.providerThreadId ?? "";
    // §2.3 п.10: the one allowed hop lands only on a fresh-catalog
    // supporter — no fresh supporter, no move.
    withFreshSupporter((account) => {
      if (account === null) {
        honestUnoffered();
        return;
      }
      if (family !== undefined) {
        session.modelRefusalMoved.add(family);
      }
      resumeOnSibling(session, id, providerThreadId, account, "model");
    });
    return;
  }
  const retry = (): void => {
    if (family !== undefined && session.modelRefusalMoved.has(family)) {
      // §2.3 п.10: the move was already spent — a second refusal for the
      // same family ends honestly, never chains to the next guess.
      honestUnoffered();
      return;
    }
    withFreshSupporter(moveTo);
  };
  const moveTo = (
    account: { label: string; home: string; proxy: string | null } | null,
  ): void => {
    if (account === null) {
      // No fresh-catalog supporter: the honest refusal stands.
      honestUnoffered();
      return;
    }
    if (family !== undefined) {
      session.modelRefusalMoved.add(family);
    }
    const movedFrom = session.accountLabel;
    session.accountLabel = account.label;
    const ledger = loadLedger(dataDir);
    markAccountUse(ledger, account.label);
    saveLedger(dataDir, ledger);
    const launchError = buildLaunch(session);
    const refusalInstall = installNameFor(account.label);
    log(
      `thread ${session.threadId}: move ${movedFrom ?? "none"} → ${account.label} (model refusal${refusalInstall !== null ? `, install=${refusalInstall}` : ""})`,
    );
    if (launchError !== null) {
      // §5 п.2: this sibling cannot launch — no substitute binary. The
      // spent-move marker belongs to a move that never ran, so release it
      // and let retry pick the next fresh supporter (the failed account
      // is already out of locallyAvailable).
      log(
        `thread ${session.threadId}: sibling ${account.label} cannot launch: ${launchError}`,
      );
      if (family !== undefined) {
        session.modelRefusalMoved.delete(family);
      }
      retry();
      return;
    }
    const params = {
      ...pending.params,
      options: rewriteOptions(session, { ...session.baseOptions }),
    };
    delete (params as { providerThreadId?: unknown }).providerThreadId;
    void internalRequest("thread/start", params).then(
      ({ ok, result, error }) => {
        if (ok) {
          sendResult(id, result);
          drainQueue(session);
          return;
        }
        const errorText = errorMessageOf(error);
        if (
          !isLicenseRefusal(errorText) &&
          isModelRefusal(errorText) &&
          session.model !== undefined
        ) {
          markAccountModelUnsupported(dataDir, account.label, session.model);
          maybeProbeCatalog(account.label);
          honestUnoffered();
          return;
        }
        // §2.3 п.11 (ревизия 15): the sibling refuses the internal start
        // with VALIDATION_REQUIRED/ToS or an eligibility refusal — park it
        // and keep driving on the next free account, exactly like the
        // other internal-start paths.
        const parkedCause = internalRefusalCauseOf(errorText, session);
        if (dataDir !== "" && parkedCause !== null) {
          retryDaemonSessionParked(id, pending, parkedCause, errorText);
          return;
        }
        if (isAuthDead(errorText)) {
          const netErr = sessionAuthRefreshNetworkError(session, errorText);
          if (netErr !== null) {
            sendError(id, -32000, formatOfflineAuthMessage(netErr));
            return;
          }
        }
        sendError(id, -32000, errorText);
      },
    );
  };
  retry();
}

/**
 * §2.3 п.11: a pending session that answered 403 VALIDATION_REQUIRED —
 * park the account (permanent, manual unpark only) and drive the request
 * on a sibling, or answer "account <label> needs Google account
 * verification" when none is free.
 */
function retryDaemonSessionParked(
  id: JsonRpcId,
  pending: PendingDaemonSession,
  cause:
    | "validation-required"
    | "tos-disabled"
    | "ineligible"
    | "auth-dead" = "validation-required",
  errorText?: string,
): void {
  const { session } = pending;
  const owner = session.accountLabel;
  const honest =
    cause === "validation-required"
      ? `account ${owner ?? "?"} needs Google account verification`
      : cause === "tos-disabled"
        ? `account ${owner ?? "?"} was disabled by Google (Terms of Service)`
        : cause === "auth-dead"
          ? formatHonestAuthDeadMessage(session, owner)
          : `account ${owner ?? "?"} failed Google's Antigravity eligibility check`;
  // The ledger mark wants the full refusal text (it feeds the verify-request
  // split, license-refusal probe trigger, and truncated lastError); the
  // caller-facing answer stays honest-only.
  const cooled = coolSessionAccount(session, cause, errorText ?? honest);
  if (cooled === "breaker") {
    log(
      `thread ${session.threadId}: ${pending.kind === "resume" ? "thread/resume" : "thread/start"} refused (model ${session.model ?? "default"}): ${honest} (breaker open)`,
    );
    sendError(id, -32000, honest);
    return;
  }
  let { account } = freeSibling(session, owner);
  if (account === null) {
    // §2.3 п.12 (ревизия 14): journal the refusal — thread, model, reason.
    log(
      `thread ${session.threadId}: ${pending.kind === "resume" ? "thread/resume" : "thread/start"} refused (model ${session.model ?? "default"}): ${honest}`,
    );
    sendError(id, -32000, honest);
    return;
  }
  if (pending.kind === "resume") {
    const providerThreadId =
      typeof pending.params.providerThreadId === "string"
        ? pending.params.providerThreadId
        : session.providerThreadId ?? "";
    resumeOnSibling(session, id, providerThreadId, account, cause);
    return;
  }
  const movedFrom = session.accountLabel;
  for (;;) {
    session.accountLabel = account.label;
    const ledger = loadLedger(dataDir);
    markAccountUse(ledger, account.label);
    saveLedger(dataDir, ledger);
    const launchError = buildLaunch(session);
    const parkedMoveInstall = installNameFor(account.label);
    log(
      `thread ${session.threadId}: move ${movedFrom ?? "none"} → ${account.label} (${cause}${parkedMoveInstall !== null ? `, install=${parkedMoveInstall}` : ""})`,
    );
    if (launchError === null) {
      break;
    }
    // §5 п.2: no substitute binary — keep driving on the next free
    // sibling; this one is already excluded by locallyAvailable, and
    // re-parking it would write a false parkedReason, so the search here
    // is inline rather than a recursion into the parking path.
    log(
      `thread ${session.threadId}: sibling ${account.label} cannot launch: ${launchError}`,
    );
    const { account: next } = freeSibling(session, account.label);
    if (next === null) {
      sendError(id, -32000, honest);
      return;
    }
    account = next;
  }
  const params = {
    ...pending.params,
    options: rewriteOptions(session, { ...session.baseOptions }),
  };
  delete (params as { providerThreadId?: unknown }).providerThreadId;
  void internalRequest("thread/start", params).then(({ ok, result, error }) => {
    if (ok) {
      sendResult(id, result);
      drainQueue(session);
      return;
    }
    // §2.3 п.11 (ревизия 15): the sibling refuses the internal start
    // the same way — park it too and drive the request on the next free
    // account; only a non-parking error reaches the caller verbatim.
    const errorText = errorMessageOf(error);
    if (
      !isLicenseRefusal(errorText) &&
      isModelRefusal(errorText) &&
      session.model !== undefined
    ) {
      retryDaemonSession(id, pending, {});
      return;
    }
    const parkedCause = internalRefusalCauseOf(errorText, session);
    if (dataDir !== "" && parkedCause !== null) {
      retryDaemonSessionParked(id, pending, parkedCause, errorText);
      return;
    }
    if (isAuthDead(errorText)) {
      const netErr = sessionAuthRefreshNetworkError(session, errorText);
      if (netErr !== null) {
        sendError(id, -32000, formatOfflineAuthMessage(netErr));
        return;
      }
    }
    sendError(id, -32000, errorText);
  });
}

function discardSession(session: WSession): void {
  session.stopped = true;
  resetOrphanTracking(session);
  session.unacceptedSteers = [];
  clearPreserveWait(session);
  if (session.unblockTimer !== null) {
    clearTimeout(session.unblockTimer);
    session.unblockTimer = null;
  }
  if (session.interruptedPending) {
    resolveInterruptedPending(session, "aborted");
  }
  session.candidateBuffer = [];
  session.heldTextClose = null;
  session.agentMessageText = "";
  session.quotaRefusalText = null;
  session.validationRefusal = false;
  session.quotaProbing = false;
  session.waitingSameSession = false;
  session.offlineResumeError = null;
  session.deferredLaunch = null;
  session.unacceptedClientRequestId = null;
  session.pendingAcceptedClientRequestId = null;
  session.turnStartedAtMs = null;
  if (session.pendingInitId !== null) {
    const initId = session.pendingInitId;
    session.pendingInitId = null;
    sendError(initId, -32000, "thread stopped");
  }
  if (session.pendingConsume !== null) {
    if (!session.pendingConsume.alreadyAcked) {
      sendError(session.pendingConsume.requestId, -32000, "thread stopped");
    }
    session.pendingConsume = null;
  }
  for (const queued of session.queue.splice(0)) {
    if (queued.kind === "daemon" && !queued.alreadyAcked) {
      sendError(queued.requestId, -32000, "thread stopped");
    }
  }
  for (const [reqId, pt] of pendingDaemonTurns) {
    if (pt.session === session) {
      pendingDaemonTurns.delete(reqId);
      if (!pt.turn.alreadyAcked) {
        sendError(reqId, -32000, "thread stopped");
      }
      rememberSwallowedLateAnswer(reqId);
    }
  }
  for (const [id, pending] of pendingDaemonSessions) {
    if (pending.session === session) {
      pendingDaemonSessions.delete(id);
      if (pending.earlyExit !== undefined) {
        clearTimeout(pending.earlyExit.timer);
        pending.earlyExit = undefined;
      }
      if (pending.synthesized === true) {
        // The bridge may still answer this id — keep swallowing it even
        // though the map entry is gone.
        rememberSwallowedLateAnswer(id);
      }
    }
  }
  resolveInteractions(session.threadId);
  sessions.delete(session.threadId);
  stoppingSessions.set(session.threadId, session);
  const timer = setTimeout(() => {
    if (stoppingSessions.get(session.threadId) === session) {
      stoppingSessions.delete(session.threadId);
    }
  }, 10000);
  timer.unref?.();
  // The thread record survives discard: it is the rebuild source for
  // unknown-session turns after a wrapper restart or a transient resume
  // failure. Only an explicit thread/discard forgets it.
}

function handleThreadStart(id: JsonRpcId, params: Record<string, unknown>): void {
  const threadId = params.threadId;
  const cwd = params.cwd;
  if (typeof threadId !== "string" || typeof cwd !== "string") {
    feedLine({ jsonrpc: "2.0", id, method: "thread/start", params });
    return;
  }
  stoppingSessions.delete(threadId);
  const existing = sessions.get(threadId);
  if (existing !== undefined) {
    discardSession(existing);
  }
  const session = newSession(threadId, cwd, { starting: true });
  sessions.set(threadId, session);
  rememberThreadRecord(threadId, cwd, null);
  session.baseParams = { ...params };
  delete session.baseParams.options;
  session.baseOptions = takeRequestPick(
    session,
    optionsRecord(params.options),
  ).options;
  session.envVars = filterEnvVars(session.baseOptions.envVars);
  // §2.3: the model is parsed BEFORE the account pick — the family decides
  // which accounts are candidates for this thread at all.
  const earlySelection = resolveModelSelection(
    typeof session.baseOptions.model === "string"
      ? session.baseOptions.model
      : undefined,
    typeof session.baseOptions.reasoningLevel === "string"
      ? session.baseOptions.reasoningLevel
      : undefined,
  );
  session.model = earlySelection.modelId ?? session.model;
  session.reasoningLevel =
    earlySelection.reasoningLevel ?? session.reasoningLevel;
  if (session.model !== undefined) {
    const cold = coldStartNeedsProbes(session.model);
    if (cold.needsWait) {
      // §2.3 п.9: catalogs first, pick second — the request waits on the
      // urgent probe round (≤30 s) instead of spraying sessions across guesses.
      log(
        `thread ${threadId}: cold start — no account catalog names ${session.model}; waiting on agy models probes`,
      );
      session.pendingInitId = id;
      void waitModelProbesBounded({
        watchLabels: cold.watchLabels,
        demoteOnFinish: cold.watchLabels,
      }).then(() => {
        if (sessions.get(threadId) !== session || session.stopped) {
          return;
        }
        session.pendingInitId = null;
        finishThreadStart(session, id, params);
      });
      return;
    }
  }
  finishThreadStart(session, id, params);
}

function quotaCooledStartCandidates(family: string | undefined): string[] {
  if (dataDir === "" || !accountsEnabled(process.env)) {
    return [];
  }
  const now = Date.now();
  const ledger = loadLedger(dataDir);
  const accounts = listAccounts(dataDir);
  const catalog = loadAccountModels(dataDir);
  let suitable = accounts.filter(
    (a) =>
      accountPriority(ledger.accounts[a.label]) > 0 &&
      ledger.accounts[a.label]?.parkedReason === undefined &&
      locallyAvailable(ledger, a.label) &&
      (family === undefined ||
        accountModelState(
          Object.hasOwn(catalog, a.label) ? catalog[a.label] : undefined,
          family,
          now,
        ) !== "unsupported"),
  );
  if (suitable.length === 0) {
    return [];
  }
  if (family !== undefined) {
    const knownSupport = suitable.filter(
      (a) =>
        accountModelState(
          Object.hasOwn(catalog, a.label) ? catalog[a.label] : undefined,
          family,
          now,
        ) === "supports",
    );
    if (knownSupport.length > 0) {
      suitable = knownSupport;
    }
  }
  if (
    suitable.some(
      (a) =>
        effectiveCooldownUntilMs(ledger.accounts[a.label], family ?? null) <=
        now,
    )
  ) {
    return [];
  }
  return suitable
    .filter((a) => canProbeQuotaUsage(a.label, now))
    .sort(
      (a, b) =>
        accountPriority(ledger.accounts[b.label]) -
          accountPriority(ledger.accounts[a.label]) ||
        effectiveCooldownUntilMs(ledger.accounts[a.label], family ?? null) -
          effectiveCooldownUntilMs(ledger.accounts[b.label], family ?? null) ||
        a.label.localeCompare(b.label),
    )
    .map((a) => a.label);
}

async function reconcileStartCandidatesIfAllCooling(
  family: string | undefined,
): Promise<void> {
  const labels = quotaCooledStartCandidates(family);
  for (const label of labels) {
    await reconcileCooledAccountViaUsage(label);
    const now = Date.now();
    const ledger = loadLedger(dataDir);
    if (effectiveCooldownUntilMs(ledger.accounts[label], family ?? null) <= now) {
      break;
    }
  }
}

function finishThreadStart(
  session: WSession,
  id: JsonRpcId,
  params: Record<string, unknown>,
): void {
  const probeTargets = quotaCooledStartCandidates(session.model);
  if (probeTargets.length > 0) {
    session.quotaProbing = true;
    session.pendingInitId = id;
    void reconcileStartCandidatesIfAllCooling(session.model).then(() => {
      session.quotaProbing = false;
      if (sessions.get(session.threadId) !== session || session.stopped) {
        return;
      }
      session.pendingInitId = null;
      finishThreadStartAfterReconcile(session, id, params);
    });
    return;
  }
  finishThreadStartAfterReconcile(session, id, params);
}

function finishThreadStartAfterReconcile(
  session: WSession,
  id: JsonRpcId,
  params: Record<string, unknown>,
): void {
  const poolPick = poolPickAccount(session);
  if (poolPick === "unoffered" || poolPick === "parked") {
    const reason =
      poolPick === "unoffered"
        ? `model ${session.model ?? "?"} is not offered by any pool account`
        : "every pool account is parked; clear a parkedReason in accounts-state.json and retry";
    // §2.3 п.12 (ревизия 14): a thread/start refused before any account
    // pick is journaled too — thread, model, reason.
    log(
      `thread ${session.threadId}: thread/start refused (model ${session.model ?? "default"}): ${reason}`,
    );
    sendError(id, -32000, reason);
    discardSession(session);
    return;
  }
  session.envVars = filterEnvVars(
    session.baseOptions.envVars,
    session.accountLabel !== null,
  );
  const declared =
    typeof session.baseOptions.permissionMode === "string"
      ? session.baseOptions.permissionMode
      : "full";
  session.declaredMode = declared;
  session.agyMode = mapPermissionMode(declared).agy;
  if (
    poolPick === "picked" &&
    session.accountLabel !== null &&
    dataDir !== ""
  ) {
    const { cooled, untilMs } = sessionAccountCooled(session);
    const entry = loadLedger(dataDir).accounts[session.accountLabel];
    const remCoolMs = untilMs - Date.now();
    if (
      cooled &&
      isQuotaCooldownOnly(entry) &&
      remCoolMs > sessionPreserveContextMaxWaitMs(session)
    ) {
      const tempId = `${DEFERRED_THREAD_ID_PREFIX}${randomUUID()}`;
      session.deferredLaunch = {
        kind: "start",
        accountLabel: session.accountLabel,
      };
      log(
        `thread ${session.threadId}: thread/start deferred; ${session.accountLabel} cools until ${new Date(untilMs).toISOString()}`,
      );
      sendNotification("thread/identity", {
        threadId: session.threadId,
        providerThreadId: tempId,
      });
      landAccountSwitch(session);
      sendResult(id, { providerThreadId: tempId, sessionRestorable: true });
      publishAccountState(session);
      return;
    }
  }
  const launchError = buildLaunch(session);
  if (launchError !== null) {
    // §5 п.2: an install that cannot run answers honestly — never a
    // silent substitute binary (a bound account, or a direct/relay
    // session whose default install is missing).
    sendError(id, -32000, `agy cannot launch: ${launchError}`);
    discardSession(session);
    return;
  }
  params.options = rewriteOptions(session, { ...session.baseOptions });
  pendingDaemonSessions.set(id, { session, kind: "start", params });
  feedLine({ jsonrpc: "2.0", id, method: "thread/start", params });
}

function handleThreadResume(id: JsonRpcId, params: Record<string, unknown>): void {
  const threadId = params.threadId;
  const cwd = params.cwd;
  const providerThreadId = params.providerThreadId;
  if (
    typeof threadId !== "string" ||
    typeof cwd !== "string" ||
    typeof providerThreadId !== "string"
  ) {
    feedLine({ jsonrpc: "2.0", id, method: "thread/resume", params });
    return;
  }
  if (providerThreadId.startsWith(DEFERRED_THREAD_ID_PREFIX)) {
    const startParams: Record<string, unknown> = { ...params };
    delete startParams.providerThreadId;
    log(
      `thread ${threadId}: thread/resume received temporary deferred id ${providerThreadId}; starting fresh instead`,
    );
    handleThreadStart(id, startParams);
    return;
  }
  stoppingSessions.delete(threadId);
  const existing = sessions.get(threadId);
  if (existing !== undefined) {
    discardSession(existing);
  }
  const session = newSession(threadId, cwd);
  session.providerThreadId = providerThreadId;
  sessions.set(threadId, session);
  rememberThreadRecord(threadId, cwd, providerThreadId);
  session.baseParams = { ...params };
  delete session.baseParams.options;
  session.baseOptions = takeRequestPick(
    session,
    optionsRecord(params.options),
  ).options;
  session.envVars = filterEnvVars(session.baseOptions.envVars);
  const resumeSelection = resolveModelSelection(
    typeof session.baseOptions.model === "string"
      ? session.baseOptions.model
      : undefined,
    typeof session.baseOptions.reasoningLevel === "string"
      ? session.baseOptions.reasoningLevel
      : undefined,
  );
  session.model = resumeSelection.modelId ?? session.model;
  session.reasoningLevel =
    resumeSelection.reasoningLevel ?? session.reasoningLevel;
  // Sticky owner: the conversation belongs to the account that made it.
  if (dataDir !== "" && accountsEnabled(process.env)) {
    session.accountLabel = conversationAccount(
      loadLedger(dataDir),
      providerThreadId,
    );
  }
  const declared =
    typeof session.baseOptions.permissionMode === "string"
      ? session.baseOptions.permissionMode
      : "full";
  session.declaredMode = declared;
  session.agyMode = mapPermissionMode(declared).agy;
  const initialCool = sessionAccountCooled(session);
  const initialCatalog = accountModelCatalog();
  const initialUnfit =
    session.model !== undefined &&
    session.accountLabel !== null &&
    accountModelState(
      Object.hasOwn(initialCatalog, session.accountLabel)
        ? initialCatalog[session.accountLabel]
        : undefined,
      session.model,
      Date.now(),
    ) === "unsupported";
  if (
    initialCool.cooled &&
    !initialUnfit &&
    session.accountLabel !== null &&
    canProbeQuotaUsage(session.accountLabel)
  ) {
    session.quotaProbing = true;
    session.pendingInitId = id;
    void reconcileCooledAccountViaUsage(session.accountLabel).then(() => {
      session.quotaProbing = false;
      if (sessions.get(threadId) !== session || session.stopped) {
        return;
      }
      session.pendingInitId = null;
      finishThreadResume(session, id, params, providerThreadId);
    });
    return;
  }
  finishThreadResume(session, id, params, providerThreadId);
}

function finishThreadResume(
  session: WSession,
  id: JsonRpcId,
  params: Record<string, unknown>,
  providerThreadId: string,
): void {
  const threadId = session.threadId;
  // §13.10: the pick goes first. An internal rebuild leaves it to the queued
  // turn, which carries the handoff itself.
  const manual = internalAnswers.has(id)
    ? null
    : preferredTarget(session).account;
  if (manual !== null) {
    const owner = session.accountLabel;
    log(
      `thread ${threadId}: resume moves from ${owner ?? "none"} to picked account ${manual.label}`,
    );
    resumeOnSibling(session, id, providerThreadId, manual, "manual", () => {
      session.accountLabel = owner;
      session.providerThreadId = providerThreadId;
      session.needsHandoff = false;
      session.rotating = false;
      session.account.pending = null;
      dropFailedPick(session, manual.label);
      finishThreadResume(session, id, params, providerThreadId);
    });
    return;
  }
  const { cooled, untilMs } = sessionAccountCooled(session);
  // §2.3: an owner whose catalog lacks the requested model is unfit for
  // this resume, exactly like a cooled one — the sibling transform below.
  const catalog = accountModelCatalog();
  const ownerUnfit =
    session.model !== undefined &&
    session.accountLabel !== null &&
    accountModelState(
      Object.hasOwn(catalog, session.accountLabel)
        ? catalog[session.accountLabel]
        : undefined,
      session.model,
      Date.now(),
    ) === "unsupported";
  const ledger = loadLedger(dataDir);
  // §2.3 п.7: a parked owner is out on parkedReason alone — an expired
  // cooldown must not resurrect a banned home.
  const ownerParkedReason =
    session.accountLabel !== null
      ? ledger.accounts[session.accountLabel]?.parkedReason
      : undefined;
  // §5 п.2: an owner bound to an install this host cannot run is equally
  // unfit — the sibling transform below, or an honest error naming the
  // install and its binary path when no sibling is free.
  const ownerInstallReason =
    session.accountLabel !== null && dataDir !== ""
      ? (() => {
          const r = resolveInstall(
            dataDir,
            ledger.accounts[session.accountLabel as string]?.install,
          );
          return r.kind === "unavailable" || r.kind === "broken"
            ? r.reason
            : null;
        })()
      : null;
  const remCoolMs = Math.max(untilMs - Date.now(), 1_000);
  const preserveShortQuotaOnResume =
    cooled &&
    !ownerUnfit &&
    ownerParkedReason === undefined &&
    ownerInstallReason === null &&
    session.accountLabel !== null &&
    isQuotaCooldownOnly(ledger.accounts[session.accountLabel]) &&
    (() => {
      const capMs = sessionPreserveContextMaxWaitMs(session);
      return (
        capMs > 0 &&
        remCoolMs <= capMs &&
        remCoolMs <= quotaRetryMaxWaitMs() &&
        quotaRetryMaxAttempts() > 0
      );
    })();
  if (
    ((!cooled || preserveShortQuotaOnResume) &&
      !ownerUnfit &&
      ownerParkedReason === undefined &&
      ownerInstallReason === null) ||
    dataDir === "" ||
    !accountsEnabled(process.env)
  ) {
    session.hasConversationHistory = true;
    session.envVars = filterEnvVars(
      session.baseOptions.envVars,
      session.accountLabel !== null,
    );
    const launchError = buildLaunch(session);
    if (launchError !== null) {
      sendError(id, -32000, `agy cannot launch: ${launchError}`);
      discardSession(session);
      return;
    }
    params.options = rewriteOptions(session, { ...session.baseOptions });
    const resumeInstall = installNameFor(session.accountLabel);
    log(
      `thread ${threadId}: resuming ${providerThreadId} on account ${session.accountLabel ?? "direct"}${resumeInstall !== null ? ` (install=${resumeInstall})` : ""}${preserveShortQuotaOnResume ? ` (preserving context across ${formatShortDuration(remCoolMs)} quota cooldown)` : ""}`,
    );
    pendingDaemonSessions.set(id, { session, kind: "resume", params });
    feedLine({ jsonrpc: "2.0", id, method: "thread/resume", params });
    return;
  }
  // The owner is cooling, parked, or cannot serve the model: the resume
  // becomes a fresh thread on a free sibling, and the first turn rides a
  // handoff prompt (spec §7 / §2.3).
  const account = rotationTarget(session, session.accountLabel);
  log(
    `thread ${threadId}: resume owner ${session.accountLabel} ${ownerParkedReason !== undefined ? `parked (${ownerParkedReason})` : ownerInstallReason !== null ? `install unavailable (${ownerInstallReason})` : ownerUnfit ? `does not offer ${session.model ?? "?"}` : `cools until ${new Date(untilMs).toISOString()}`}; sibling ${account?.label ?? "none"}`,
  );
  if (account === null) {
    // §5 п.2: an install-bound owner with no free sibling fails with the
    // install name and binary path — resuming it on another install's
    // binary is the substitution the contract forbids.
    if (ownerInstallReason !== null) {
      sendError(
        id,
        -32000,
        `account ${session.accountLabel} cannot run on this host: ${ownerInstallReason}`,
      );
      discardSession(session);
      return;
    }
    // §2.3 п.7: a parked owner is never touched — with no free sibling the
    // resume fails honestly instead of launching agy on the banned home.
    if (ownerParkedReason !== undefined) {
      const eligible = listAccounts(dataDir).filter(
        (a) => accountPriority(ledger.accounts[a.label]) > 0,
      );
      sendError(
        id,
        -32000,
        eligible.length > 0 &&
          eligible.every(
            (a) => ledger.accounts[a.label]?.parkedReason !== undefined,
          )
          ? "every pool account is parked; clear a parkedReason in accounts-state.json and retry"
          : `account ${session.accountLabel} is parked (${ownerParkedReason}); unpark it in accounts-state.json and retry`,
      );
      discardSession(session);
      return;
    }
    if (
      cooled &&
      !ownerUnfit &&
      !preserveShortQuotaOnResume &&
      session.accountLabel !== null &&
      isQuotaCooldownOnly(ledger.accounts[session.accountLabel])
    ) {
      session.hasConversationHistory = true;
      session.envVars = filterEnvVars(
        session.baseOptions.envVars,
        session.accountLabel !== null,
      );
      session.deferredLaunch = {
        kind: "resume",
        accountLabel: session.accountLabel,
      };
      log(
        `thread ${threadId}: thread/resume deferred; ${session.accountLabel} cools until ${new Date(untilMs).toISOString()}`,
      );
      sendResult(id, { providerThreadId, sessionRestorable: true });
      publishAccountState(session);
      return;
    }
    session.hasConversationHistory = true;
    session.envVars = filterEnvVars(
      session.baseOptions.envVars,
      session.accountLabel !== null,
    );
    const launchError = buildLaunch(session);
    if (launchError !== null) {
      sendError(id, -32000, `agy cannot launch: ${launchError}`);
      discardSession(session);
      return;
    }
    params.options = rewriteOptions(session, { ...session.baseOptions });
    pendingDaemonSessions.set(id, { session, kind: "resume", params });
    feedLine({ jsonrpc: "2.0", id, method: "thread/resume", params });
    return;
  }
  const ownerEntry =
    session.accountLabel !== null
      ? ledger.accounts[session.accountLabel]
      : undefined;
  resumeOnSibling(
    session,
    id,
    providerThreadId,
    account,
    ownerUnfit
      ? "model"
      : ownerParkedReason === "auth-dead" ||
          ownerParkedReason === "tos-disabled" ||
          ownerParkedReason === "validation-required"
        ? ownerParkedReason
        : ownerInstallReason !== null
          ? "install"
          : ownerParkedReason !== undefined ||
              isEligibilityCooled(ownerEntry)
            ? "ineligible"
            : "quota",
  );
}

/**
 * A turn arrived for a thread the wrapper does not know (typically a
 * wrapper restart: the daemon still owns the thread). Rebuild the session
 * through the NORMAL resume path — pool pin lookup, cooling checks,
 * buildLaunch, rewriteOptions, sibling transforms — by re-driving the
 * daemon's own thread/resume on an internal id whose terminal answer is
 * captured instead of reaching the wire. The original request waits in the
 * session queue and drains once the session is live; on failure the daemon
 * gets the resume's real error. Forwarding raw was the PLUG-310 bug: the
 * bridge either answered "No active ACP session" or launched the shim
 * without AGY_SHIM_* env.
 */
function restoreUnknownSession(
  id: JsonRpcId,
  method: "turn/start" | "turn/steer",
  params: Record<string, unknown>,
  alreadyAcked = false,
): void {
  const threadId = params.threadId as string;
  const record = threadRecord(threadId);
  const providerThreadId =
    typeof params.providerThreadId === "string" &&
    params.providerThreadId.length > 0
      ? params.providerThreadId
      : (record?.providerThreadId ?? null);
  const cwd =
    typeof params.cwd === "string" && params.cwd.length > 0
      ? params.cwd
      : (record?.cwd ?? null);
  if (cwd === null || providerThreadId === null) {
    failDaemonTurn(
      threadId,
      { requestId: id, alreadyAcked },
      `agy: no live session for thread ${threadId} and no recorded conversation to rebuild it from`,
    );
    return;
  }
  log(
    `thread ${threadId}: ${method} for an unknown session — rebuilding via thread/resume first`,
  );
  internalIdCounter -= 1;
  const rid = internalIdCounter;
  let session: WSession | undefined;
  const done = new Promise<{ ok: boolean; error: unknown }>((resolve) => {
    internalAnswers.set(rid, (ok, _result, error) => {
      // Right now, not in `done`: some refusals discard the session on their
      // next line, and that drops the turns the daemon was already answered
      // for without a word.
      if (
        !ok &&
        session !== undefined &&
        !session.stopped &&
        sessions.get(threadId) === session
      ) {
        failQueuedDaemonTurns(session, errorMessageOf(error).slice(0, 300));
      }
      resolve({ ok, error });
    });
    try {
      handleThreadResume(rid, {
        threadId,
        cwd,
        providerThreadId,
        options: optionsRecord(params.options),
        instructionMode: params.instructionMode ?? "append",
      });
    } catch (error) {
      // §12.6 (ревизия 14): a synchronous throw inside the internal resume
      // must not leak the waiter slot or reject the executor — the daemon's
      // request gets the honest -32000 from `done` below instead.
      internalAnswers.delete(rid);
      resolve({ ok: false, error });
    }
  });
  session = sessions.get(threadId);
  const queued = session !== undefined;
  if (session !== undefined) {
    session.restoring = true;
    // A steered input becomes a fresh turn on the rebuilt session — the
    // daemon's request is answered when the bridge accepts it (or never
    // runs and answers with the resume error).
    // The resume above has read its menu pick.
    params.options = withoutMenuPick(optionsRecord(params.options));
    enqueueDaemonTurn(session, id, params, alreadyAcked);
  }
  void done.then(({ ok, error }) => {
    // A racing restore or an explicit discard may have replaced our
    // session: touching the new one's restoring flag or queue would
    // corrupt its own rebuild, and our queued turn was already answered
    // with "thread stopped" when the old session went away.
    const s = sessions.get(threadId);
    if (s !== undefined && s !== session) {
      return;
    }
    if (ok && s !== undefined && !s.stopped) {
      s.restoring = false;
      drainQueue(s);
      return;
    }
    const errorText = ok
      ? `agy: rebuild for thread ${threadId} ended without a session`
      : errorMessageOf(error).slice(0, 300);
    if (s !== undefined) {
      // The real resume error beats discardSession's generic "thread
      // stopped" for whatever was queued since the refusal.
      failQueuedDaemonTurns(s, errorText);
      discardSession(s);
      return;
    }
    if (!queued) {
      // The resume never produced a session — the request was never
      // queued anywhere, so answer it directly.
      failDaemonTurn(threadId, { requestId: id, alreadyAcked }, errorText);
    }
  });
}

function handleTurnStart(
  id: JsonRpcId,
  params: Record<string, unknown>,
  /** A steer taken as a turn: it says nothing about the menu pick. */
  steered = false,
): void {
  const threadId = params.threadId;
  if (typeof threadId !== "string") {
    feedLine({ jsonrpc: "2.0", id, method: "turn/start", params });
    return;
  }
  const session = sessions.get(threadId);
  if (session === undefined || session.stopped) {
    restoreUnknownSession(id, "turn/start", params);
    return;
  }
  noteTurnActivity(session);
  drainShimEvents();
  if (session.offlineResumeError !== null) {
    const offlineReason = session.offlineResumeError;
    const turnPrompt = promptText(params.input as PromptItem[] | undefined);
    if (isKeepalivePrompt(turnPrompt)) {
      skipKeepaliveOnOfflineAuth(session, offlineReason, {
        kind: "daemon",
        requestId: id,
        params,
      });
      discardSession(session);
      return;
    }
    session.offlineResumeError = null;
    discardSession(session);
    restoreUnknownSession(id, "turn/start", params);
    return;
  }
  let picksAccount = false;
  if (!steered) {
    const taken = takeRequestPick(session, optionsRecord(params.options));
    params.options = taken.options;
    picksAccount = taken.picked;
  }
  if (session.rateLimitsBlocked) {
    if (session.accountLabel !== null) {
      const liveNearest = nearestCooldownEnd(session);
      const { cooled: ownerStillCooled } = sessionAccountCooled(session);
      if (
        !ownerStillCooled ||
        liveNearest === null ||
        Date.now() >= liveNearest
      ) {
        clearRateLimit(session);
        drainQueue(session);
      }
    } else {
      const resetsAt = session.blockedResetsAtMs;
      if (resetsAt === null || Date.now() >= resetsAt) {
        clearRateLimit(session);
        drainQueue(session);
      }
    }
  }
  if (session.rateLimitsBlocked && session.accountLabel === null) {
    // §2.3 п.13 & п.19: incoming turn in direct/relay mode before resetsAt
    // closes with the atomic quota refusal packet using the existing block
    // deadline (never extending it, never answering -32000); keepalive pings
    // skip cleanly in-place.
    const retryMsg =
      "⚠ Rate limit reached (429): slow down and try again later.";
    const turnPrompt = promptText(params.input as PromptItem[] | undefined);
    const incomingTurn: QueuedDaemonTurn = {
      kind: "daemon",
      requestId: id,
      params,
    };
    if (isKeepalivePrompt(turnPrompt)) {
      skipKeepaliveOnQuota(session, retryMsg, incomingTurn);
      return;
    }
    session.pendingConsume = incomingTurn;
    failOut(session, retryMsg, {
      blockedUntilMs:
        session.blockedResetsAtMs ?? Date.now() + DEFAULT_QUOTA_COOLDOWN_MS,
    });
    return;
  }
  const turnOptions = optionsRecord(params.options);
  const incoming = resolveModelSelection(
    typeof turnOptions.model === "string" ? turnOptions.model : undefined,
    typeof turnOptions.reasoningLevel === "string"
      ? turnOptions.reasoningLevel
      : undefined,
  );
  const sessionIdle =
    !session.bridgeTurnBusy &&
    !session.rotating &&
    !session.waitingSameSession &&
    !session.stopped &&
    !session.restoring &&
    !session.quotaProbing &&
    session.pendingInitId === null &&
    !hasPendingDaemonSession(session) &&
    session.compact === null &&
    session.queue.length === 0;
  if (
    sessionIdle &&
    incoming.modelId !== undefined &&
    incoming.modelId !== session.model
  ) {
    // The new model rides every later session build (rotation included)
    // via baseOptions — the generic bridge only applies it at session
    // construction. When busy, drainQueue updates session.model when this
    // queued turn reaches the head of the queue.
    session.model = incoming.modelId;
    session.baseOptions = { ...session.baseOptions, model: turnOptions.model };
  }
  if (
    sessionIdle &&
    session.rateLimitsBlocked &&
    session.accountLabel !== null &&
    !sessionAccountCooled(session).cooled
  ) {
    clearRateLimit(session);
  }
  if (sessionIdle) {
    const picked = manualTargetForTurn(session, params, session.model);
    if (picked !== null) {
      session.pendingConsume = { kind: "daemon", requestId: id, params };
      startRotation(session, "manual", pickGoneText(picked.label), {
        targetAccountLabel: picked.label,
      });
      return;
    }
  }
  if (picksAccount && accountStateSettled(session)) {
    // Nobody moves now — a ping, "/compact", a queued turn, a refused pick or
    // a repeated one: bb learns at once what became of it (§13.11).
    publishAccountState(session);
  }
  // §7: a turn on a cooled account rotates first, then replays as handoff;
  // §2.3: a turn whose options name a model the session's account does not
  // offer rotates the same way, with the "model" cause. A busy or restoring
  // session queues the turn and runs the same check in drainQueue.
  if (sessionIdle) {
    const { cooled } = sessionAccountCooled(session);
    // §2.3 п.7: parked counts on parkedReason alone — an expired cooldown
    // must not let a turn through to a banned home.
    const ownerEntry =
      dataDir !== "" && session.accountLabel !== null
        ? loadLedger(dataDir).accounts[session.accountLabel]
        : undefined;
    if (cooled || ownerEntry?.parkedReason !== undefined) {
      const cause: RotationCause =
        ownerEntry?.parkedReason === "auth-dead"
          ? "auth-dead"
          : ownerEntry?.parkedReason === "tos-disabled"
            ? "tos-disabled"
            : ownerEntry?.parkedReason === "validation-required"
              ? "validation-required"
              : isEligibilityCooled(ownerEntry)
                ? "ineligible"
                : "quota";
      if (
        cause === "quota" &&
        session.accountLabel !== null &&
        canProbeQuotaUsage(session.accountLabel)
      ) {
        session.quotaProbing = true;
        session.pendingConsume = { kind: "daemon", requestId: id, params };
        const probedLabel = session.accountLabel;
        void reconcileCooledAccountViaUsage(probedLabel).then(() => {
          if (sessions.get(threadId) !== session || session.stopped) {
            return;
          }
          session.quotaProbing = false;
          const held = session.pendingConsume;
          session.pendingConsume = null;
          if (held === null) {
            drainQueue(session);
            return;
          }
          const { cooled: stillCooled } = sessionAccountCooled(session);
          const refreshedEntry =
            dataDir !== "" && session.accountLabel !== null
              ? loadLedger(dataDir).accounts[session.accountLabel]
              : undefined;
          if (!stillCooled && refreshedEntry?.parkedReason === undefined) {
            clearRateLimit(session);
            if (session.needsHandoff) {
              session.needsHandoff = false;
              const incomingPrompt = promptText(
                held.params.input as PromptItem[] | undefined,
              );
              const goalPrompt = resolveHandoffGoalPrompt(
                session,
                incomingPrompt,
              );
              recordLastTurnPrompt(session, goalPrompt);
              const text = buildQuotaHandoffPrompt({
                prompt: goalPrompt,
                recentAssistantText: session.recentAssistantText,
                cwd: session.cwd,
                queuedFollowers: session.queue.length,
                threadId: session.threadId,
                ...handoffGoalLimit(session),
              });
              held.params.input = [{ type: "text", text }];
            }
            session.queue.unshift(held);
            drainQueue(session);
            return;
          }
          if (refreshedEntry?.parkedReason === undefined) {
            const heldPrompt = promptText(
              held.params.input as PromptItem[] | undefined,
            );
            const quotaReason =
              refreshedEntry?.lastError ?? "account in quota cooldown";
            if (isKeepalivePrompt(heldPrompt)) {
              skipKeepaliveOnQuota(session, quotaReason, held);
              return;
            }
            const { untilMs: coolUntil } = sessionAccountCooled(session);
            const remMs = Math.max(coolUntil - Date.now(), 1_000);
            if (canWaitToPreserveContext(session, remMs)) {
              session.autoRetryCount += 1;
              session.waitUntilMs = remMs;
              schedulePreserveContextWait(session, remMs, quotaReason, held);
              return;
            }
          }
          log(
            `thread ${threadId}: turn/start on ${refreshedEntry?.parkedReason !== undefined ? `parked account ${session.accountLabel} (${refreshedEntry.parkedReason})` : `cooled account ${session.accountLabel}`}; rotating first`,
          );
          session.pendingConsume = held;
          startRotation(
            session,
            refreshedEntry?.parkedReason === "auth-dead"
              ? "auth-dead"
              : refreshedEntry?.parkedReason === "tos-disabled"
                ? "tos-disabled"
                : refreshedEntry?.parkedReason === "validation-required"
                  ? "validation-required"
                  : "quota",
            refreshedEntry?.parkedReason !== undefined
              ? `account parked (${refreshedEntry.parkedReason})`
              : "account in quota cooldown",
          );
        });
        return;
      }
      const queued: QueuedDaemonTurn = { kind: "daemon", requestId: id, params };
      if (cause === "quota") {
        const turnPrompt = promptText(params.input as PromptItem[] | undefined);
        const quotaReason = ownerEntry?.lastError ?? "account in quota cooldown";
        if (isKeepalivePrompt(turnPrompt)) {
          skipKeepaliveOnQuota(session, quotaReason, queued);
          return;
        }
        const { untilMs: coolUntil } = sessionAccountCooled(session);
        const remMs = Math.max(coolUntil - Date.now(), 1_000);
        if (canWaitToPreserveContext(session, remMs)) {
          session.autoRetryCount += 1;
          session.waitUntilMs = remMs;
          schedulePreserveContextWait(session, remMs, quotaReason, queued);
          return;
        }
      }
      log(
        `thread ${threadId}: turn/start on ${ownerEntry?.parkedReason !== undefined ? `parked account ${session.accountLabel} (${ownerEntry.parkedReason})` : `cooled account ${session.accountLabel}`}; rotating first`,
      );
      session.pendingConsume = queued;
      startRotation(
        session,
        cause,
        cause === "auth-dead"
          ? "account lost its Google sign-in (auth_required)"
          : cause === "tos-disabled"
            ? "account disabled by Google (Terms of Service)"
            : cause === "validation-required"
              ? "account needs Google account verification"
              : cause === "ineligible"
                ? "account parked after eligibility refusal"
                : "account in quota cooldown",
      );
      return;
    }
    const catalog = accountModelCatalog();
    if (
      session.model !== undefined &&
      session.accountLabel !== null &&
      dataDir !== "" &&
      accountsEnabled(process.env) &&
      accountModelState(
        Object.hasOwn(catalog, session.accountLabel)
          ? catalog[session.accountLabel]
          : undefined,
        session.model,
        Date.now(),
      ) === "unsupported"
    ) {
      log(
        `thread ${threadId}: account ${session.accountLabel} does not offer ${session.model}; rotating first`,
      );
      const queued: QueuedDaemonTurn = { kind: "daemon", requestId: id, params };
      session.pendingConsume = queued;
      startRotation(
        session,
        "model",
        `model ${session.model} is not offered by account ${session.accountLabel}`,
      );
      return;
    }
  }
  if (session.needsHandoff) {
    session.needsHandoff = false;
    const incomingPrompt = promptText(params.input as PromptItem[] | undefined);
    const goalPrompt = resolveHandoffGoalPrompt(session, incomingPrompt);
    recordLastTurnPrompt(session, goalPrompt);
    const text = buildQuotaHandoffPrompt({
      prompt: goalPrompt,
      recentAssistantText: session.recentAssistantText,
      cwd: session.cwd,
      queuedFollowers: session.queue.length,
      threadId: session.threadId,
      ...handoffGoalLimit(session),
    });
    params.input = [{ type: "text", text }];
  }
  enqueueDaemonTurn(session, id, params);
  drainQueue(session);
}

/**
 * §2.3 п.13 (ревизия 18) & п.15 (ревизия 19): a steer — the user's or the
 * watchdog's — cancels the running prompt, so any unconfirmed candidate
 * buffer is flushed to the client at once and the detector state is reset to
 * pristine. A full interrupted message is absorbed without leaking.
 */
function resetCandidateForSteer(session: WSession): void {
  if (isAgentInterruptedMessage(session.agentMessageText)) {
    session.candidateBuffer = [];
    session.heldTextClose = null;
    session.agentMessageText = "";
    session.interruptedPending = true;
    resolveInterruptedPending(session, "aborted");
  } else if (session.candidateBuffer.length > 0) {
    for (const b of session.candidateBuffer) {
      if (session.compact?.collecting && typeof b.text === "string") {
        session.compact.summaryBuf += b.text;
      }
      if (typeof b.text === "string") {
        session.recentAssistantText = (
          session.recentAssistantText + b.text
        ).slice(-HANDOFF_STREAMED_TEXT_CAP);
      }
      emitDeltas(session.threadId, b);
      session.streamedAgentMessage = true;
    }
    session.candidateBuffer = [];
  }
  if (session.heldTextClose !== null) {
    emitDeltas(session.threadId, session.heldTextClose);
    session.heldTextClose = null;
  }
  if (session.interruptedPending) {
    resolveInterruptedPending(session, "aborted");
  }
  session.agentMessageText = "";
  session.quotaRefusalText = null;
  session.validationRefusal = false;
}

function handleTurnSteer(id: JsonRpcId, params: Record<string, unknown>): void {
  const threadId = params.threadId;
  // The turn is running already: the pick comes again with the next one.
  params.options = withoutMenuPick(optionsRecord(params.options));
  const session =
    typeof threadId === "string" ? sessions.get(threadId) : undefined;
  if (session === undefined || session.stopped) {
    if (typeof threadId === "string") {
      restoreUnknownSession(id, "turn/steer", params);
      return;
    }
    feedLine({ jsonrpc: "2.0", id, method: "turn/steer", params });
    return;
  }
  if (session.offlineResumeError !== null && typeof threadId === "string") {
    session.offlineResumeError = null;
    discardSession(session);
    restoreUnknownSession(id, "turn/steer", params);
    return;
  }
  noteTurnActivity(session);
  if (session.orphanNudge !== null) {
    // §14.3: the user speaking is no answer from the agent, but the agent
    // gets the full grace period to react to it.
    session.orphanNudge.graceFromMs = Date.now();
  }
  resetCandidateForSteer(session);
  if (
    session.restoring ||
    session.quotaProbing ||
    session.pendingInitId !== null ||
    hasPendingDaemonSession(session)
  ) {
    // The rebuild / init / quota probe lands the steered input as a fresh turn afterwards.
    enqueueDaemonTurn(session, id, params);
    drainQueue(session);
    return;
  }
  if (
    ((session.rotating || session.waitingSameSession) &&
      !session.bridgeTurnBusy) ||
    session.compact !== null
  ) {
    // Nothing for the steer to land on yet (or compaction is replacing the
    // session): it becomes a queued daemon turn held behind rotating/compact.
    // The request is answered now; the turn's own accepted arrives when injected.
    sendResult(id, { threadId });
    session.queue.push({
      kind: "daemon",
      requestId: id,
      params,
      alreadyAcked: true,
    });
    return;
  }
  if (session.deferredLaunch !== null) {
    handleTurnStart(id, params, true);
    return;
  }
  // PLUG-310: a raw steer rides queuedInputs into the bridge's reconcile
  // carrying the daemon's static launch spec (env:{}) — the rebuilt session
  // then spawns the shim WITHOUT AGY_SHIM_* and it exits 2.
  //
  // Remembered first: the bridge answers inside this very call.
  session.unacceptedSteers.push({
    requestId: id,
    params: { ...params },
    alreadyAcked: false,
  });
  params.options = rewriteOptions(session, optionsRecord(params.options));
  feedLine({ jsonrpc: "2.0", id, method: "turn/steer", params });
}

function handleThreadStop(id: JsonRpcId, params: Record<string, unknown>): void {
  const threadId = params.threadId;
  const session =
    typeof threadId === "string" ? sessions.get(threadId) : undefined;
  if (session !== undefined) {
    session.unacceptedClientRequestId = null;
    session.pendingAcceptedClientRequestId = null;
  }
  if (session !== undefined && session.offlineResumeError !== null) {
    discardSession(session);
    sendResult(id, {});
    return;
  }
  if (
    session !== undefined &&
    session.daemonTurnOpen &&
    !session.bridgeTurnBusy
  ) {
    session.daemonTurnOpen = false;
    emitDeltas(session.threadId, {
      kind: "turn.boundary",
      status: "interrupted",
    });
  }
  feedLine({ jsonrpc: "2.0", id, method: "thread/stop", params });
  if (session !== undefined) {
    discardSession(session);
  }
}

function handleLine(line: string): void {
  ensureStarted();
  let msg: Record<string, unknown> | null = null;
  try {
    const parsed = JSON.parse(line) as unknown;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      msg = parsed as Record<string, unknown>;
    }
  } catch {
    msg = null;
  }
  if (msg === null) {
    acpBridge.handleLine(line);
    return;
  }
  // A daemon JSON-RPC response (answers to runtime requests like
  // interaction/request) flows straight through.
  if (
    msg.method === undefined &&
    msg.id !== undefined &&
    ("result" in msg || "error" in msg)
  ) {
    const answered = pendingInteractions.get(msg.id as JsonRpcId);
    if (answered !== undefined) {
      pendingInteractions.delete(msg.id as JsonRpcId);
      noteTurnActivity(sessions.get(answered.threadId));
    }
    acpBridge.handleLine(line);
    return;
  }
  const params = optionsRecord(msg.params);
  // PLUG-373: journal the receipt BEFORE any handling — the empty-spawn
  // blind zone showed a request either never reaching handleLine or dying
  // before the handler's own first log line. One line per lifecycle
  // request is the boundary marker that tells the two apart.
  if (
    msg.method === "thread/start" ||
    msg.method === "thread/resume" ||
    msg.method === "turn/start" ||
    msg.method === "turn/steer"
  ) {
    const model = optionsRecord(params.options).model;
    log(
      `request ${msg.method} id=${String(msg.id)} thread=${String(params.threadId ?? "?")}` +
        `${typeof params.providerThreadId === "string" ? ` resume=${params.providerThreadId}` : ""}` +
        `${typeof model === "string" ? ` model=${model}` : ""}`,
    );
  }
  if (heldByOrphanStop(msg, params)) {
    return;
  }
  try {
    switch (msg.method) {
      case "model/list":
        handleModelList(msg.id as JsonRpcId);
        return;
      case "thread/start":
        handleThreadStart(msg.id as JsonRpcId, params);
        return;
      case "thread/resume":
        handleThreadResume(msg.id as JsonRpcId, params);
        return;
      case "turn/start":
        handleTurnStart(msg.id as JsonRpcId, params);
        return;
      case "turn/steer":
        handleTurnSteer(msg.id as JsonRpcId, params);
        return;
      case "thread/stop":
        handleThreadStop(msg.id as JsonRpcId, params);
        return;
      case "thread/fork": {
        // Not supported and not sent by bb (§13.10): only our key comes off.
        const options = optionsRecord(params.options);
        const own = withoutMenuPick(options);
        acpBridge.handleLine(
          own === options
            ? line
            : JSON.stringify({ ...msg, params: { ...params, options: own } }),
        );
        return;
      }
      case "thread/discard": {
        const session =
          typeof params.threadId === "string"
            ? (sessions.get(params.threadId) ?? stoppingSessions.get(params.threadId))
            : undefined;
        if (session !== undefined) {
          discardSession(session);
        }
        if (typeof params.threadId === "string") {
          stoppingSessions.delete(params.threadId);
          forgetThreadRecord(params.threadId);
          forgetThreadAccountRecord(dataDir, params.threadId);
        }
        acpBridge.handleLine(line);
        return;
      }
      default:
        acpBridge.handleLine(line);
        return;
    }
  } catch (error) {
    // PLUG-373: a synchronous throw after the receipt log is the other half
    // of the blind zone — the request would otherwise hang unanswered. The
    // lifecycle methods get an honest -32000; anything else is journal-only.
    refuseAfterHandlerFailure(msg.method, msg.id as JsonRpcId | undefined, error);
    return;
  }
}

function refuseAfterHandlerFailure(
  method: unknown,
  id: JsonRpcId | undefined,
  error: unknown,
): void {
  log(
    `request ${String(method)} id=${String(id)} handler failed: ${String(error)}`,
  );
  if (id !== undefined && isHoldableMethod(method)) {
    sendError(
      id,
      -32000,
      `agy wrapper failed while handling ${method}: ${errorMessageOf(error).slice(0, 300)}`,
    );
  }
}

// ---------------------------------------------------------------------------
// Orphaned-command watchdog (§14, ADR-0102): a background command the agent
// forgot keeps `session/prompt` open, and with it the thread. After a long
// silence the agent is reminded once; if it does not react, the turn is
// stopped and whatever the thread sent meanwhile is replayed.
// ---------------------------------------------------------------------------

let orphanThresholds: OrphanThresholds = { idleMs: 0, graceMs: 0 };
let orphanTimer: NodeJS.Timeout | null = null;

/** Reminders handed to the bridge whose `input.accepted` is still to come. */
const orphanNudgeIds = new Set<string>();
const ORPHAN_NUDGE_IDS_CAP = 128;

const HOLDABLE_METHODS = [
  "thread/start",
  "thread/resume",
  "turn/start",
  "turn/steer",
] as const;
type HoldableMethod = (typeof HOLDABLE_METHODS)[number];

function isHoldableMethod(method: unknown): method is HoldableMethod {
  return (HOLDABLE_METHODS as readonly unknown[]).includes(method);
}

interface HeldRequest {
  id: JsonRpcId;
  method: HoldableMethod;
  params: Record<string, unknown>;
}

/** Step 2 in flight, by thread; its session has `orphanStop` set. */
interface OrphanStop {
  session: WSession;
  held: HeldRequest[];
  timer: NodeJS.Timeout;
}
const orphanStops = new Map<string, OrphanStop>();

/**
 * Sessions given up on before the bridge closed their turn. Deltas name only
 * the thread, so without this mark the late boundary would close somebody
 * else's turn. `opened`: a later session has opened a turn since.
 */
const staleOrphanStops = new Map<
  string,
  { session: WSession; opened: boolean }
>();

/** Held thread/start|resume being replayed: request id → thread. */
const replayedInits = new Map<JsonRpcId, string>();

function startOrphanWatchdog(): void {
  stopOrphanWatchdog();
  orphanThresholds = readOrphanThresholds(process.env);
  if (orphanThresholds.idleMs === 0) {
    return;
  }
  orphanTimer = setInterval(() => {
    for (const session of [...sessions.values()]) {
      try {
        checkOrphanedTurn(session);
      } catch (error) {
        log(
          `orphan watchdog: check failed thread=${session.threadId}: ${String(error)}`,
        );
      }
    }
  }, orphanCheckPeriodMs(orphanThresholds));
  orphanTimer.unref?.();
}

function stopOrphanWatchdog(): void {
  if (orphanTimer !== null) {
    clearInterval(orphanTimer);
    orphanTimer = null;
  }
  for (const stop of orphanStops.values()) {
    clearTimeout(stop.timer);
  }
}

function noteTurnActivity(session: WSession | undefined): void {
  if (session !== undefined) {
    session.lastTurnActivityAtMs = Date.now();
  }
}

/** The turn is over or starts anew: nothing seen in it counts any more. */
function resetOrphanTracking(session: WSession): void {
  session.openCommandIds.clear();
  session.openToolCallIds.clear();
  session.suspectCommandIds.clear();
  session.orphanNudge = null;
  noteTurnActivity(session);
}

function noteSessionReplaced(threadId: unknown): void {
  const session =
    typeof threadId === "string" ? sessions.get(threadId) : undefined;
  if (session !== undefined) {
    resetOrphanTracking(session);
  }
}

/** The agent has the reminder; before that, text is the old prompt's tail. */
function isNudgeDelivered(session: WSession): boolean {
  return session.orphanNudge !== null && session.orphanNudge.acceptedAtMs !== null;
}

/** The agent answered the reminder. */
function endOrphanEpisode(session: WSession): void {
  if (session.orphanNudge !== null) {
    session.orphanNudge = null;
    log(`orphan watchdog: recovered thread=${session.threadId}`);
  }
}

function trackBoundary(session: WSession, status: unknown): void {
  if (status === "completed") {
    endOrphanEpisode(session);
  }
  resetOrphanTracking(session);
  if (!session.orphanStop) {
    session.unacceptedSteers = [];
  }
}

function hasVisibleText(delta: Record<string, unknown>): boolean {
  return typeof delta.text === "string" && /\S/.test(delta.text);
}

function isAgentReply(delta: Record<string, unknown>): boolean {
  return (
    delta.kind === "item.textDelta" &&
    delta.channel === "agentMessage" &&
    hasVisibleText(delta)
  );
}

/**
 * §14.2–§14.3 bookkeeping on one delta as the bridge sent it. The reminder
 * cancels the running prompt, and that alone yields a text tail, a service
 * banner, `usage` and items closed as `interrupted` — none of it is an answer.
 */
function trackTurnDelta(
  session: WSession,
  delta: Record<string, unknown>,
): void {
  const item = optionsRecord(delta.item);
  const itemId = optionsRecord(delta.key).providerItemId;
  switch (delta.kind) {
    case "turn.open":
    case "session.reset":
      resetOrphanTracking(session);
      return;
    case "turn.boundary":
      trackBoundary(session, delta.status);
      return;
    case "input.accepted": {
      const { clientRequestId } = delta;
      session.unacceptedSteers = session.unacceptedSteers.filter(
        (steer) => steer.params.clientRequestId !== clientRequestId,
      );
      const nudge = session.orphanNudge;
      if (nudge !== null && nudge.clientRequestId === clientRequestId) {
        nudge.acceptedAtMs = Date.now();
        nudge.graceFromMs = nudge.acceptedAtMs;
      }
      break;
    }
    case "item.open":
      if (typeof itemId === "string") {
        if (item.type === "command") {
          session.openCommandIds.add(itemId);
        } else if (item.type === "tool") {
          session.openToolCallIds.set(itemId, String(item.tool ?? ""));
        }
      }
      if (item.type === "command" || item.type === "tool") {
        endOrphanEpisode(session);
      }
      break;
    case "item.close":
      // By id, not by type: a call announced without its input opens as a
      // `tool` and closes as a `command`.
      if (typeof itemId === "string") {
        session.openCommandIds.delete(itemId);
        session.openToolCallIds.delete(itemId);
      }
      if (delta.status === "interrupted") {
        return;
      }
      if (item.type === "command" || item.type === "tool") {
        endOrphanEpisode(session);
      }
      break;
    case "item.textDelta":
      // Agent text is judged once it has passed the filters.
      if (
        isNudgeDelivered(session) &&
        delta.channel !== "agentMessage" &&
        hasVisibleText(delta)
      ) {
        endOrphanEpisode(session);
      }
      break;
    case "item.progress":
    case "item.outputDelta":
    case "command.outputSnapshot":
      endOrphanEpisode(session);
      break;
    case "usage":
    case "contextWindow":
      break;
    default:
      return;
  }
  noteTurnActivity(session);
}

function hasPendingInteraction(threadId: string): boolean {
  for (const pending of pendingInteractions.values()) {
    if (pending.threadId === threadId) {
      return true;
    }
  }
  return false;
}

/**
 * §14.4: some conversation in the account's `brain/` that belongs to no other
 * thread is still writing its journal — a native subagent at work. Once the
 * reminder is out the session's own journal does not count either: the
 * reminder itself is written there.
 */
function nativeSubagentActive(session: WSession, idleMs: number): boolean {
  if (session.geminiDir === null) {
    return false;
  }
  const known = new Set(
    Object.keys(loadLedger(dataDir, { readOnly: true }).conversations),
  );
  for (const { providerThreadId } of sessions.values()) {
    if (providerThreadId !== null) {
      known.add(providerThreadId);
    }
  }
  if (session.orphanNudge === null && session.providerThreadId !== null) {
    known.delete(session.providerThreadId);
  }
  try {
    return hasFreshTranscript(
      join(session.geminiDir, "antigravity-cli", "brain"),
      known,
      Date.now() - idleMs,
    );
  } catch (error) {
    if (!session.brainErrorLogged) {
      session.brainErrorLogged = true;
      log(
        `orphan watchdog: cannot read brain thread=${session.threadId}: ${String(error)}`,
      );
    }
    return true;
  }
}

function checkOrphanedTurn(session: WSession): void {
  if (
    session.stopped ||
    session.orphanStop ||
    !session.bridgeTurnBusy ||
    session.waitTimer !== null ||
    session.rotating ||
    session.waitingSameSession ||
    session.restoring ||
    session.quotaProbing ||
    session.compactInFlight ||
    session.compact !== null ||
    session.pendingInitId !== null ||
    hasPendingInteraction(session.threadId)
  ) {
    return;
  }
  const verdict = orphanVerdict(
    {
      openCommands: session.openCommandIds.size,
      suspectCommands: session.suspectCommandIds.size,
      openTools: session.openToolCallIds.values(),
      lastActivityAtMs: session.lastTurnActivityAtMs,
      nudge: session.orphanNudge,
    },
    orphanThresholds,
    Date.now(),
  );
  if (
    verdict === "wait" ||
    nativeSubagentActive(session, orphanThresholds.idleMs)
  ) {
    return;
  }
  if (verdict === "nudge") {
    nudgeOrphanedTurn(session);
  } else {
    stopOrphanedTurn(session);
  }
}

/** §14.5: ask the agent to look at the commands it left behind. */
function nudgeOrphanedTurn(session: WSession): void {
  const { threadId } = session;
  const nowMs = Date.now();
  const idleForMs = nowMs - session.lastTurnActivityAtMs;
  for (const id of session.openCommandIds) {
    session.suspectCommandIds.add(id);
  }
  const clientRequestId = `creq_${Array.from(randomBytes(10), (byte) => "23456789abcdefghijkmnpqrstuvwxyz"[byte % 32]).join("")}`;
  orphanNudgeIds.add(clientRequestId);
  if (orphanNudgeIds.size > ORPHAN_NUDGE_IDS_CAP) {
    // The bridge drops its queue without a word: such ids never come back.
    orphanNudgeIds.delete([...orphanNudgeIds][0] as string);
  }
  session.orphanNudge = {
    clientRequestId,
    sentAtMs: nowMs,
    acceptedAtMs: null,
    graceFromMs: nowMs,
  };
  const ids = listCommandIds(session.suspectCommandIds);
  log(
    `orphan watchdog: nudge thread=${threadId} idleMs=${idleForMs} commands=${session.suspectCommandIds.size}`,
  );
  emitDeltas(threadId, {
    kind: "provider.warning",
    ...nudgeWarning(formatShortDuration(idleForMs), ids),
    vouchedTurn: true,
  });
  resetCandidateForSteer(session);
  void internalRequest("turn/steer", {
    threadId,
    providerThreadId: session.providerThreadId ?? threadId,
    clientRequestId,
    expectedTurnId: "orphan-watchdog",
    input: [{ type: "text", text: nudgePrompt(ids) }],
    options: rewriteOptions(session, { ...session.baseOptions }),
  }).then(({ ok, error }) => {
    if (!ok) {
      log(
        `orphan watchdog: reminder rejected thread=${threadId}: ${errorMessageOf(error).slice(0, 300)}`,
      );
    }
  });
}

/** §14.6: the agent is deaf — close the turn and let the thread go on. */
function stopOrphanedTurn(session: WSession): void {
  const { threadId } = session;
  session.orphanStop = true;
  session.orphanNudge = null;
  const timer = setTimeout(() => {
    finishOrphanStop(stop, false);
  }, ORPHAN_STOP_TIMEOUT_MS);
  timer.unref?.();
  const stop: OrphanStop = { session, held: [], timer };
  orphanStops.set(threadId, stop);
  emitDeltas(threadId, {
    kind: "provider.warning",
    ...stopWarning(listCommandIds(session.suspectCommandIds)),
    vouchedTurn: true,
  });
  void internalRequest("thread/stop", {
    threadId,
    providerThreadId: session.providerThreadId ?? threadId,
    intent: "interrupt",
    activeTurnId: null,
  }).then(() => {
    // The bridge sends the boundary before this answer: nothing is late now.
    if (staleOrphanStops.get(threadId)?.session === session) {
      staleOrphanStops.delete(threadId);
    }
    finishOrphanStop(stop, true);
  });
}

/**
 * The barrier: the boundary leaves before the old process is down, and the
 * server may send the next request at once. True when the request was taken.
 */
function heldByOrphanStop(
  msg: Record<string, unknown>,
  params: Record<string, unknown>,
): boolean {
  const stop =
    typeof params.threadId === "string"
      ? orphanStops.get(params.threadId)
      : undefined;
  if (stop === undefined) {
    return false;
  }
  if (isHoldableMethod(msg.method)) {
    stop.held.push({ id: msg.id as JsonRpcId, method: msg.method, params });
    return true;
  }
  if (msg.method === "thread/stop" || msg.method === "thread/discard") {
    cancelOrphanStop(stop);
  }
  return false;
}

/** The user stops the thread themselves: nothing is to be replayed. */
function cancelOrphanStop(stop: OrphanStop): void {
  const { session, held, timer } = stop;
  orphanStops.delete(session.threadId);
  clearTimeout(timer);
  session.orphanStop = false;
  log(`orphan watchdog: stop thread=${session.threadId} replay=0`);
  for (const { requestId, alreadyAcked } of session.unacceptedSteers.splice(0)) {
    if (!alreadyAcked) {
      sendError(requestId, -32000, "thread stopped");
      rememberSwallowedLateAnswer(requestId);
    }
  }
  for (const { id } of held) {
    sendError(id, -32000, "thread stopped");
  }
}

function finishOrphanStop(stop: OrphanStop, answered: boolean): void {
  const { session, held, timer } = stop;
  const { threadId } = session;
  if (orphanStops.get(threadId) !== stop) {
    return;
  }
  orphanStops.delete(threadId);
  clearTimeout(timer);
  if (session.daemonTurnOpen) {
    if (!answered) {
      staleOrphanStops.set(threadId, { session, opened: false });
    }
    session.daemonTurnOpen = false;
    session.bridgeTurnBusy = false;
    emitDeltas(threadId, { kind: "turn.boundary", status: "interrupted" });
  }
  // Taken out first: discardSession would answer or drop them.
  const turns: QueuedDaemonTurn[] = session.unacceptedSteers
    .splice(0)
    .map((steer) => ({ kind: "daemon", ...steer }));
  for (const queued of session.queue.splice(0)) {
    if (queued.kind === "daemon") {
      turns.push(queued);
    }
  }
  discardSession(session);
  session.orphanStop = false;
  log(
    `orphan watchdog: stop thread=${threadId} replay=${turns.length + held.length}`,
  );
  replayAfterOrphanStop(threadId, turns, held);
}

/**
 * §14.6 п.5: the session first, the turns second — a held thread/resume
 * discards whatever session is live, together with the turns queued in it.
 */
function replayAfterOrphanStop(
  threadId: string,
  turns: QueuedDaemonTurn[],
  held: HeldRequest[],
): void {
  const isInit = ({ method }: HeldRequest): boolean =>
    method === "thread/start" || method === "thread/resume";
  for (const request of held.filter(isInit)) {
    replayedInits.set(request.id, threadId);
    replayHeldRequest(request);
  }
  for (const { requestId, params, alreadyAcked } of turns) {
    const session = sessions.get(threadId);
    if (session === undefined || session.stopped) {
      restoreUnknownSession(requestId, "turn/start", params, alreadyAcked);
    } else {
      enqueueDaemonTurn(session, requestId, params, alreadyAcked);
      drainQueue(session);
    }
  }
  for (const request of held) {
    if (!isInit(request)) {
      replayHeldRequest(request);
    }
  }
}

function replayHeldRequest({ id, method, params }: HeldRequest): void {
  try {
    switch (method) {
      case "thread/start":
        handleThreadStart(id, params);
        return;
      case "thread/resume":
        handleThreadResume(id, params);
        return;
      case "turn/start":
        handleTurnStart(id, params);
        return;
      case "turn/steer":
        handleTurnSteer(id, params);
        return;
    }
  } catch (error) {
    refuseAfterHandlerFailure(method, id, error);
  }
}

/** A replayed thread/start|resume was refused: so are the turns behind it. */
function failTurnsBehindReplayedInit(id: JsonRpcId, message: string): void {
  const threadId = replayedInits.get(id);
  if (threadId === undefined) {
    return;
  }
  replayedInits.delete(id);
  const session = sessions.get(threadId);
  if (session !== undefined && !session.stopped) {
    failQueuedDaemonTurns(session, message);
  }
}

function findUnacceptedSteer(
  requestId: JsonRpcId,
): { session: WSession; entry: UnacceptedSteer } | null {
  for (const session of sessions.values()) {
    const entry = session.unacceptedSteers.find(
      (steer) => steer.requestId === requestId,
    );
    if (entry !== undefined) {
      return { session, entry };
    }
  }
  return null;
}

/** §14.6 п.6: what a session given up on still says about its closed turn. */
function dropStaleDeltas(
  threadId: string,
  deltas: Record<string, unknown>[],
): Record<string, unknown>[] {
  const stale = staleOrphanStops.get(threadId);
  if (stale === undefined) {
    return deltas;
  }
  if (deltas.some((delta) => delta.kind === "turn.open")) {
    stale.opened = true;
  }
  const boundary = deltas.find((delta) => delta.kind === "turn.boundary");
  if (!stale.opened) {
    if (boundary === undefined) {
      return deltas.filter((delta) => !String(delta.kind).startsWith("item."));
    }
  } else {
    // The new session's own turn may end here too: only an `interrupted`
    // that nobody asked it for can be the late one.
    const current = sessions.get(threadId) ?? stoppingSessions.get(threadId);
    const beingStopped =
      current !== undefined &&
      current !== stale.session &&
      (current.stopped || current.orphanStop);
    if (boundary?.status !== "interrupted" || beingStopped) {
      return deltas;
    }
  }
  staleOrphanStops.delete(threadId);
  log(`orphan watchdog: dropped a late boundary thread=${threadId}`);
  return [];
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

let ensured = false;
function ensureStarted(): void {
  if (ensured) {
    return;
  }
  ensured = true;
  patchStdout();
}

export const experimental_providerBridge = {
  experimental_apiVersion: 1 as const,
  start(context: ProviderBridgeContext): void {
    dataDir = context.dataDir;
    bridgePluginId = context.pluginId || "provider-agy";
    logFile = join(context.dataDir, "acp-wrapper.log");
    ensureShimDir();
    // Events older than this wrapper instance belong to dead sessions and
    // would re-emit stale usage/errors into live threads — skip to EOF once,
    // before any session of this instance can produce events.
    try {
      if (eventsFd !== null) {
        try {
          closeSync(eventsFd);
        } catch {}
        eventsFd = null;
      }
      eventsTail = "";
      const file = eventsFilePath();
      if (existsSync(file)) {
        if (
          sessions.size === 0 &&
          stoppingSessions.size === 0 &&
          statSync(file).size > 16 * 1024 * 1024
        ) {
          writeFileSync(file, "");
        }
        eventsFd = openSync(file, "r");
        eventsOffset = fstatSync(eventsFd).size;
      } else {
        eventsOffset = 0;
      }
    } catch {}
    setAccountModelsWarnLogger(log);
    ensureStarted();
    loadModelDiskCache();
    log(`acp wrapper started (dataDir=${context.dataDir})`);
    // §9 п.1 (provider-agy-installs): registry registration at startup —
    // names and binary paths; version reporting waits on §13 п.1.
    log(registryLogLine(dataDir));
    // PLUG-373: drain the shim side channel on a timer too — a shim that
    // dies before session init produces no outbound traffic, and the
    // drain-on-outbound design would never see its shutdown event.
    eventsDrainTimer = setInterval(() => {
      try {
        drainShimEvents();
      } catch {}
    }, SHIM_EVENTS_DRAIN_MS);
    eventsDrainTimer.unref?.();
    startOrphanWatchdog();
    // Defense-in-depth sweep (spec §12.3): orphans of dead workers, stale
    // harness tmp roots, aged per-spawn stderr files. Best-effort — never
    // lets a scan failure break start.
    reapOrphanShims();
    sweepStaleStderrLogs();
    sweepStaleControlFiles();
  },
  handleLine,
  onClose: () => {
    if (eventsDrainTimer !== null) {
      clearInterval(eventsDrainTimer);
      eventsDrainTimer = null;
    }
    if (modelProbes.urgentTimer !== null) {
      clearTimeout(modelProbes.urgentTimer);
      modelProbes.urgentTimer = null;
    }
    if (modelProbes.bgTimer !== null) {
      clearTimeout(modelProbes.bgTimer);
      modelProbes.bgTimer = null;
    }
    stopOrphanWatchdog();
    for (const session of [...sessions.values(), ...stoppingSessions.values()]) {
      clearPreserveWait(session);
      if (session.unblockTimer !== null) {
        clearTimeout(session.unblockTimer);
      }
    }
    reapOrphanShims();
    sweepStaleStderrLogs();
    sweepStaleControlFiles();
    return acpBridge.onClose?.();
  },
  onSigterm: () => acpBridge.onSigterm?.(),
  onSigint: () => acpBridge.onSigint?.(),
};

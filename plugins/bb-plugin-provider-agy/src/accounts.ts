/**
 * The account pool: per-account agy homes, so every Google account runs as
 * its own native Antigravity CLI install — its own token, its own
 * installation id, optionally its own egress IP — with no shared state for
 * parallel threads to race on. agy rewrites its token file on refresh, which
 * is exactly why the pool is a directory of homes and not one swapped file.
 *
 * Layout under the plugin data dir:
 *
 *   accounts/<label>/.gemini/antigravity-cli/antigravity-oauth-token   the credential
 *   accounts/<label>/proxy                                             optional: one proxy URL line
 *
 * Selection is sticky per session (a conversation belongs to the account
 * that created it) with cooldowns on quota failures; the ledger survives
 * bridge restarts in accounts-state.json.
 */
import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fstatSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";

export type QuotaGroup = "gemini" | "3p";

/**
 * Antigravity `/usage` partitions limits into two independent bucket groups:
 * - `"3p"`: Claude and GPT models (`claude-*`, `gpt-*`)
 * - `"gemini"`: native Gemini & Orchestrator models (everything else)
 */
export function quotaGroupOf(
  modelFamily: string | null | undefined,
): QuotaGroup {
  if (
    modelFamily !== undefined &&
    modelFamily !== null &&
    /^(?:claude|gpt)-/iu.test(modelFamily)
  ) {
    return "3p";
  }
  return "gemini";
}

export interface AgyUsageQuotaSnapshot {
  /** 0 when all observed Gemini buckets have remaining_fraction > 0; otherwise reset epoch ms (> nowMs). */
  geminiResetAtMs: number;
  /** 0 when all observed 3P buckets have remaining_fraction > 0; otherwise reset epoch ms (> nowMs). */
  threePartyResetAtMs: number;
}

/**
 * Instance-local state (spec section 2.1, ADR-0025): accounts-state.json is
 * the SHARED pool file - an infra keeper one-way syncs it from the owner
 * instance and would erase anything a satellite wrote. State that belongs
 * to this instance lives in two sibling files the keeper never touches:
 *
 *   conversations-state.json   providerThreadId -> accountLabel pins
 *   accounts-overlay.json      shadow of marks this instance set, each with
 *                              its own writtenMs; applies while
 *                              writtenMs >= shared.lastUsedMs
 */
const SHARED_STATE_FILE = "accounts-state.json";
const CONVERSATIONS_STATE_FILE = "conversations-state.json";
const ACCOUNTS_OVERLAY_FILE = "accounts-overlay.json";

export interface AccountHome {
  label: string;
  home: string;
  /** One-line proxy URL from the account's `proxy` file, or null. */
  proxy: string | null;
}

export interface AccountLedgerEntry {
  cooldownUntilMs: number;
  lastUsedMs: number;
  lastError: string | null;
  /**
   * Optional per-bucket-group quota cooldowns (`"gemini"` vs `"3p"`). When
   * `cooldownUntilMs <= max(quotaCooldowns)`, cooldown checks scope to the
   * model's own quota group so exhausting Claude does not block Gemini (and
   * vice versa); whole-account cooldowns (`location`, `auth-dead`, `tos-disabled`,
   * or manual `cooldownUntilMs`) apply across all models.
   */
  quotaCooldowns?: Partial<Record<QuotaGroup, number>>;
  /** Last eligibility parking, persisted for the cross-session breaker. */
  ineligibleAtMs?: number;
  /** Last cooldown mutation timestamp, so fresh owner cooldowns override older satellite reconciliations. */
  cooldownUpdatedAtMs?: number;
  /** Why the account is parked, when the cause is finer than eligibility. */
  parkedReason?: "auth-dead" | string;
  /**
   * Numeric pool priority: integer >= 0, default 10.
   * 0 = disabled from rotation (never picked).
   * Shared-owned field: lives in accounts-state.json only, ignored by overlay.
   */
  priority?: number;
  /**
   * Install binding (provider-agy-installs §3): the name this account's
   * binary comes from, resolved through the instance-local
   * agy-installs.json. Shared-owned exactly like priority — disk wins on
   * save, absent means the registry's default install, and a value that
   * fails the install-name pattern counts as an unknown install (the
   * account is locally unavailable, never silently rebound to default).
   */
  install?: string;
}

export const DEFAULT_ACCOUNT_PRIORITY = 10;

/**
 * Returns account priority: integer >= 0, default 10 if missing, not an integer, or < 0.
 */
export function accountPriority(entry: AccountLedgerEntry | undefined): number {
  const p = entry?.priority;
  if (typeof p === "number" && Number.isInteger(p) && p >= 0) {
    return p;
  }
  return DEFAULT_ACCOUNT_PRIORITY;
}

export interface AccountsLedger {
  accounts: Record<string, AccountLedgerEntry>;
  /** Which account owns which agy conversation, so a resume lands home. */
  conversations: Record<string, string>;
  /**
   * Labels this instance mutated since load — never persisted. saveLedger
   * copies only these entries into accounts-overlay.json; without it a
   * merged load could not tell our own marks from shared ones.
   */
  dirtyLabels?: Set<string>;
  /**
   * Conversation ids this instance pinned since load — never persisted.
   * saveLedger re-writes only these keys over the on-disk map, so a stale
   * snapshot cannot resurrect a neighbour's re-pin; pin-only saves also
   * leave the overlay file (and its writtenMs stamps) untouched.
   */
  dirtyPins?: Set<string>;
  /**
   * Freshness baseline per label for saveLedger's disk merge —
   * never persisted. Seeded from the overlay record's writtenMs at load
   * and re-stamped to the written writtenMs on save, so a later save is
   * not shadowed by this instance's own write.
   */
  overlayStamps?: Map<string, number>;
  /**
   * Per-label timestamps when this ledger explicitly mutated string fields
   * (`parkedReason`/`lastError`) — never persisted. Lets saveLedger tell a
   * local string mutation apart from a numeric-only mark (`markAccountUse`).
   */
  dirtyStringStamps?: Map<string, number>;
  /**
   * Per-label timestamps when this ledger explicitly mutated or reconciled
   * cooldowns — never persisted.
   */
  dirtyCooldownStamps?: Map<string, number>;
  /**
   * Labels whose quota cooldown was authoritatively reconciled (e.g. lifted
   * by a live `agy -p /usage` check or a completed turn) — never persisted.
   * `saveLedger` writes their reconciled `cooldownUntilMs` instead of keeping
   * a stale higher value via `Math.max`.
   */
  reconciledCooldownLabels?: Set<string>;
}

/** Overlay record: one account mark plus when this instance wrote it. */
interface OverlayEntry extends AccountLedgerEntry {
  writtenMs: number;
  /** Set when this overlay record authoritatively reconciled/lifted a quota cooldown. */
  cooldownReconciledAtMs?: number;
}

interface OverlayFile {
  accounts: Record<string, OverlayEntry>;
}

export function accountsEnabled(env: NodeJS.ProcessEnv): boolean {
  return env.AGY_ACCOUNTS !== "0";
}

export function accountsDir(dataDir: string): string {
  return join(dataDir, "accounts");
}

/** Accounts with a live token file, label = directory name. */
export function listAccounts(dataDir: string): AccountHome[] {
  const dir = accountsDir(dataDir);
  let labels: string[];
  try {
    labels = readdirSync(dir).filter((l) =>
      existsSync(join(dir, l, ".gemini", "antigravity-cli", "antigravity-oauth-token")),
    );
  } catch {
    return [];
  }
  return labels.map((label) => {
    const home = join(dir, label);
    let proxy: string | null = null;
    try {
      const raw = readFileSync(join(home, "proxy"), "utf8").trim();
      proxy = raw.length > 0 ? raw : null;
    } catch {
      // No proxy file: the account egresses from the host, like direct mode.
    }
    return { label, home, proxy };
  });
}

function readJsonFile<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}

let atomicTmpSeq = 0;

function writeJsonAtomic(path: string, value: unknown): void {
  const tmp = `${path}.${process.pid}.${++atomicTmpSeq}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 1)}\n`, "utf8");
  renameSync(tmp, path);
}

/**
 * Set an own enumerable property on an object without invoking prototype
 * setters (e.g. `__proto__`). Standard dynamic assignment `obj[k] = v`
 * triggers Object.prototype.__proto__ setter, poisoning the prototype
 * instead of storing an own property.
 */
function setOwn<T extends object, K extends PropertyKey, V>(
  obj: T,
  key: K,
  val: V,
): void {
  Object.defineProperty(obj, key, {
    value: val,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

function finiteNonNeg(raw: unknown): number {
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? raw : 0;
}

function normalizeQuotaCooldowns(
  raw: unknown,
): Partial<Record<QuotaGroup, number>> | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const rec = raw as Record<string, unknown>;
  const gemini =
    typeof rec.gemini === "number" && Number.isFinite(rec.gemini) && rec.gemini > 0
      ? rec.gemini
      : 0;
  const threeParty =
    typeof rec["3p"] === "number" && Number.isFinite(rec["3p"]) && rec["3p"] > 0
      ? rec["3p"]
      : 0;
  if (gemini <= 0 && threeParty <= 0) {
    return undefined;
  }
  return {
    ...(gemini > 0 ? { gemini } : {}),
    ...(threeParty > 0 ? { "3p": threeParty } : {}),
  };
}

/**
 * Clamp per-group quota cooldowns to the entry's overall `cooldownUntilMs` cap
 * so manual edits/uncools (`cooldownUntilMs: 0` or a shortened window) never
 * leave an orphaned higher `quotaCooldowns` bucket blocking selection.
 */
function capQuotaCooldowns(
  raw: unknown,
  capMs: number,
): Partial<Record<QuotaGroup, number>> | undefined {
  const qc = normalizeQuotaCooldowns(raw);
  const cap = finiteNonNeg(capMs);
  if (qc === undefined || cap <= 0) {
    return undefined;
  }
  return normalizeQuotaCooldowns({
    gemini: qc.gemini !== undefined ? Math.min(qc.gemini, cap) : 0,
    "3p": qc["3p"] !== undefined ? Math.min(qc["3p"], cap) : 0,
  });
}

function mergeQuotaCooldowns(
  a: Partial<Record<QuotaGroup, number>> | undefined,
  b: Partial<Record<QuotaGroup, number>> | undefined,
): Partial<Record<QuotaGroup, number>> | undefined {
  const na = normalizeQuotaCooldowns(a);
  const nb = normalizeQuotaCooldowns(b);
  if (na === undefined && nb === undefined) {
    return undefined;
  }
  return normalizeQuotaCooldowns({
    gemini: Math.max(na?.gemini ?? 0, nb?.gemini ?? 0),
    "3p": Math.max(na?.["3p"] ?? 0, nb?.["3p"] ?? 0),
  });
}

function maxQuotaGroupCooldown(
  qc: Partial<Record<QuotaGroup, number>> | undefined,
): number {
  const norm = normalizeQuotaCooldowns(qc);
  if (norm === undefined) {
    return 0;
  }
  return Math.max(0, norm.gemini ?? 0, norm["3p"] ?? 0);
}

/**
 * Effective cooldown timestamp for an account when serving `family`.
 * When `quotaCooldowns` accounts for `cooldownUntilMs` (no higher whole-account
 * cooldown was stamped on top), only the requested model's quota group counts.
 */
export function effectiveCooldownUntilMs(
  entry: AccountLedgerEntry | undefined,
  family?: string | null,
): number {
  if (entry === undefined) {
    return 0;
  }
  const raw = finiteNonNeg(entry.cooldownUntilMs);
  if (raw <= 0) {
    return 0;
  }
  if (family !== undefined && family !== null && family.length > 0) {
    const qc = capQuotaCooldowns(entry.quotaCooldowns, raw);
    if (qc !== undefined && raw <= maxQuotaGroupCooldown(qc)) {
      return qc[quotaGroupOf(family)] ?? 0;
    }
  }
  return raw;
}

/**
 * When the account next serves ANY model: the earliest end over the quota
 * groups. A third-party ("3p") quota leaves Gemini families open, so a
 * long 3p cooldown alone must not make the account look closed — the
 * catalog probe keys its "cooling past the TTL" skip off this.
 */
export function soonestCooldownEndMs(
  entry: AccountLedgerEntry | undefined,
): number {
  return Math.min(
    effectiveCooldownUntilMs(entry, "gemini"),
    effectiveCooldownUntilMs(entry, "claude-"),
  );
}

/**
 * Effective view over shared + instance-local files:
 * - conversations = union(legacy shared field, conversations-state.json),
 *   local wins; legacy pins migrate eagerly so a first shared save cannot
 *   erase them before this instance ever wrote.
 * - accounts = merge(shared, overlay): cooldownUntilMs/lastUsedMs/
 *   ineligibleAtMs take the max of both sides (the mass-parking breaker
 *   must see the freshest stamp), parkedReason/lastError come from the
 *   fresher side — a null there is a value, not an absence; an overlay
 *   record applies while writtenMs >= shared.lastUsedMs (fresh shared
 *   activity lifts the whole shadow, which is how an owner-side unpark
 *   arrives).
 *
 * `readOnly` returns the same view without the eager pin migration: the
 * host RPC must not leave a single write behind (§13.5).
 */
export function loadLedger(
  dataDir: string,
  options: { readOnly?: boolean } = {},
): AccountsLedger {
  const shared =
    readJsonFile<Partial<AccountsLedger>>(
      join(dataDir, SHARED_STATE_FILE),
    ) ?? {};
  const sharedAccounts = shared.accounts ?? {};
  const legacyConversations = shared.conversations ?? {};

  const localPath = join(dataDir, CONVERSATIONS_STATE_FILE);
  let local = readJsonFile<{ conversations?: Record<string, string> }>(
    localPath,
  );
  const localConversations = local?.conversations ?? {};
  if (
    options.readOnly !== true &&
    Object.keys(legacyConversations).some(
      (key) => !Object.hasOwn(localConversations, key),
    )
  ) {
    // Eager migration: the next keeper sync would erase shared pins this
    // instance still needs; persist them locally on first sight. Fires on
    // a missing, broken or empty local file alike — anything that leaves
    // a legacy pin uncovered.
    const migrated = { ...legacyConversations, ...localConversations };
    try {
      writeJsonAtomic(localPath, { conversations: migrated });
      local = { conversations: migrated };
    } catch {
      // Read-only dir or a race on the temp name: the union below still
      // returns the pins; they persist on the next successful save.
    }
  }
  const conversations = {
    ...legacyConversations,
    ...(local?.conversations ?? {}),
  };

  const overlay =
    readJsonFile<Partial<OverlayFile>>(
      join(dataDir, ACCOUNTS_OVERLAY_FILE),
    )?.accounts ?? {};
  const accounts: Record<string, AccountLedgerEntry> = {};
  const overlayStamps = new Map<string, number>();
  for (const label of new Set([
    ...Object.keys(sharedAccounts),
    ...Object.keys(overlay),
  ])) {
    const s = Object.hasOwn(sharedAccounts, label)
      ? sharedAccounts[label]
      : undefined;
    const o = Object.hasOwn(overlay, label) ? overlay[label] : undefined;
    if (o !== undefined) {
      overlayStamps.set(label, finiteNonNeg(o.writtenMs));
    }
    if (
      o !== undefined &&
      finiteNonNeg(o.writtenMs) >= finiteNonNeg(s?.lastUsedMs)
    ) {
      const ineligibleAtMs = Math.max(
        finiteNonNeg(s?.ineligibleAtMs),
        finiteNonNeg(o.ineligibleAtMs),
      );
      const cooldownUpdatedAtMs = Math.max(
        finiteNonNeg(s?.cooldownUpdatedAtMs),
        finiteNonNeg(o.cooldownUpdatedAtMs),
      );
      // parkedReason falls back to the shared side: an applied shadow
      // that never carried the field should not hide the diagnostic the
      // shared file still has.
      const parkedReason = o.parkedReason ?? s?.parkedReason;
      const oReconciled =
        typeof o.cooldownReconciledAtMs === "number" &&
        o.cooldownReconciledAtMs >= finiteNonNeg(s?.lastUsedMs) &&
        o.cooldownReconciledAtMs >= finiteNonNeg(s?.ineligibleAtMs) &&
        o.cooldownReconciledAtMs >= finiteNonNeg(s?.cooldownUpdatedAtMs);
      const cooldownUntilMs = oReconciled
        ? finiteNonNeg(o.cooldownUntilMs)
        : Math.max(
            finiteNonNeg(s?.cooldownUntilMs),
            finiteNonNeg(o.cooldownUntilMs),
          );
      const quotaCooldowns = oReconciled
        ? capQuotaCooldowns(o.quotaCooldowns, cooldownUntilMs)
        : capQuotaCooldowns(
            mergeQuotaCooldowns(
              capQuotaCooldowns(
                s?.quotaCooldowns,
                finiteNonNeg(s?.cooldownUntilMs),
              ),
              capQuotaCooldowns(
                o.quotaCooldowns,
                finiteNonNeg(o.cooldownUntilMs),
              ),
            ),
            cooldownUntilMs,
          );
      setOwn(accounts, label, {
        cooldownUntilMs,
        lastUsedMs: Math.max(
          finiteNonNeg(s?.lastUsedMs),
          finiteNonNeg(o.lastUsedMs),
        ),
        lastError: typeof o.lastError === "string" ? o.lastError : null,
        ...(quotaCooldowns !== undefined ? { quotaCooldowns } : {}),
        ...(ineligibleAtMs > 0 ? { ineligibleAtMs } : {}),
        ...(cooldownUpdatedAtMs > 0 && cooldownUntilMs > 0
          ? { cooldownUpdatedAtMs }
          : {}),
        ...(parkedReason !== undefined ? { parkedReason } : {}),
        ...(s?.priority !== undefined ? { priority: s.priority } : {}),
        ...(s?.install !== undefined ? { install: s.install } : {}),
      });
    } else if (s !== undefined) {
      const cooldownUntilMs = finiteNonNeg(s.cooldownUntilMs);
      const lastUsedMs = finiteNonNeg(s.lastUsedMs);
      const lastError = typeof s.lastError === "string" ? s.lastError : null;
      const quotaCooldowns = capQuotaCooldowns(
        s.quotaCooldowns,
        cooldownUntilMs,
      );
      const {
        quotaCooldowns: _rawQc,
        cooldownUntilMs: _rawCd,
        lastUsedMs: _rawLu,
        lastError: _rawLe,
        ...restShared
      } = s;
      setOwn(accounts, label, {
        ...restShared,
        cooldownUntilMs,
        lastUsedMs,
        lastError,
        ...(quotaCooldowns !== undefined ? { quotaCooldowns } : {}),
      });
    }
  }
  return {
    accounts,
    conversations,
    dirtyLabels: new Set(),
    overlayStamps,
    dirtyStringStamps: new Map(),
    dirtyCooldownStamps: new Map(),
    reconciledCooldownLabels: new Set(),
  };
}

/**
 * Persist order is local files first, shared last: a crash between them
 * leaves the old shared file beside newer local data, and the read union
 * loses nothing. The shared file gets only `accounts` — the conversations
 * field leaves it on first save.
 */
export function saveLedger(dataDir: string, ledger: AccountsLedger): void {
  // Merge-on-save for pins, by dirty keys only: parallel wrappers of this
  // instance race load-modify-save, so re-read the file and overwrite just
  // the keys this ledger pinned — a stale snapshot must not resurrect a
  // neighbour's re-pin. Keys absent on disk (e.g. legacy pins whose eager
  // migration failed at load) cannot clobber anything, so they join too.
  const conversationsPath = join(dataDir, CONVERSATIONS_STATE_FILE);
  const diskConversations =
    readJsonFile<{ conversations?: Record<string, string> }>(
      conversationsPath,
    )?.conversations ?? {};
  const pinKeys = new Set(ledger.dirtyPins ?? []);
  for (const key of Object.keys(ledger.conversations)) {
    if (!Object.hasOwn(diskConversations, key)) {
      pinKeys.add(key);
    }
  }
  if (pinKeys.size > 0) {
    const mergedConversations = { ...diskConversations };
    for (const key of pinKeys) {
      const label = Object.hasOwn(ledger.conversations, key)
        ? ledger.conversations[key]
        : undefined;
      if (label !== undefined) {
        setOwn(mergedConversations, key, label);
      }
    }
    writeJsonAtomic(conversationsPath, {
      conversations: mergedConversations,
    });
  }

  // Ghost detection runs unconditionally, before ANY shared write: a
  // ghost is a label absent from both the on-disk shared accounts and
  // the accounts/ directory — a stale overlay shadow that must never
  // reach the shared file (it syncs onward from there). A pin-only save
  // would otherwise leak it, since a ghost still sits in ledger.accounts
  // once its overlay record applied on load. The check reads the shared
  // file on disk, not the merged view.
  const sharedPath = join(dataDir, SHARED_STATE_FILE);
  const diskSharedAccounts =
    readJsonFile<Partial<AccountsLedger>>(sharedPath)?.accounts ?? {};
  // Object.hasOwn, not `in`: the map is a JSON.parse result, so labels
  // like "constructor" or "toString" would otherwise pass as present via
  // the prototype chain and never be seen as ghosts. An empty label,
  // path separators or ".." can never be an account home — it is a ghost
  // outright, and probing the filesystem for it would read dataDir or
  // outside it. When the shared file itself is broken the map reads as
  // zero accounts: labels that exist only there (a removed account still on
  // cooldown) are then all judged ghosts and purged — the torn-write
  // class of failure, bounded in ADR-0025 "Границы".
  const isGhostLabel = (label: string): boolean =>
    !Object.hasOwn(diskSharedAccounts, label) &&
    (!label ||
      label === "." ||
      label === ".." ||
      label.includes("/") ||
      label.includes("\\") ||
      !existsSync(join(accountsDir(dataDir), label)));

  // Overlay is written only for labels this instance dirtied; a save done
  // purely for a conversation pin leaves the file (and its writtenMs)
  // untouched. The disk merge is per FIELD of the same label, not whole
  // record by writtenMs: a fresh stamp with stale contents would erase a
  // neighbour wrapper's cooldown. Numbers take the max of both sides —
  // marks only grow locally — parkedReason/lastError come from the fresher
  // side: the disk record when its writtenMs beats the stamp loadLedger
  // recorded (a neighbour wrote after our snapshot), our record otherwise.
  // Helpers re-stamp when they mutate strings, so our own fresh mark is
  // not shadowed by an older neighbour write; absent writtenMs counts as
  // 0, so a hand-edited overlay does not wedge updates. lastError always
  // serializes, a fresh-side null is a value, not an absence. The disk
  // record joins the merge only while its shadow still applies — a lifted
  // shadow (writtenMs behind the shared lastUsedMs re-read above) would
  // otherwise resurrect its cooldown, ineligible stamp and strings under
  // a fresh writtenMs. Dead shadows are purged before the merge so they
  // cannot linger and sync onward.
  if (ledger.dirtyLabels !== undefined && ledger.dirtyLabels.size > 0) {
    const overlayPath = join(dataDir, ACCOUNTS_OVERLAY_FILE);
    const onDisk =
      readJsonFile<Partial<OverlayFile>>(overlayPath)?.accounts ?? {};
    const merged: Record<string, OverlayEntry> = { ...onDisk };
    const now = Date.now();
    // A lifted shadow (writtenMs behind the shared lastUsedMs re-read
    // above) is purged before the merge: left in, it would resurrect its
    // cooldown, ineligible stamp and strings under a fresh writtenMs.
    for (const label of Object.keys(merged)) {
      const mergedEntry = Object.hasOwn(merged, label)
        ? merged[label]
        : undefined;
      const diskShared = Object.hasOwn(diskSharedAccounts, label)
        ? diskSharedAccounts[label]
        : undefined;
      if (
        (mergedEntry?.writtenMs ?? 0) <
        (diskShared?.lastUsedMs ?? 0)
      ) {
        delete merged[label];
      }
    }
    for (const label of ledger.dirtyLabels) {
      const entry = Object.hasOwn(ledger.accounts, label)
        ? ledger.accounts[label]
        : undefined;
      if (entry === undefined) {
        continue;
      }
      const disk = Object.hasOwn(merged, label) ? merged[label] : undefined;
      const diskWrittenMs = disk?.writtenMs ?? 0;
      // Same applicability rule loadLedger uses: the shadow lives while
      // writtenMs >= shared.lastUsedMs. A dead disk record contributes
      // nothing — not to max(), not to freshSide.
      const diskShared = Object.hasOwn(diskSharedAccounts, label)
        ? diskSharedAccounts[label]
        : undefined;
      const diskEntry =
        disk !== undefined &&
        diskWrittenMs >= (diskShared?.lastUsedMs ?? 0)
          ? disk
          : undefined;
      const loadStamp = ledger.overlayStamps?.get(label) ?? 0;
      const stringStamp = ledger.dirtyStringStamps?.get(label) ?? loadStamp;
      const cooldownStamp = ledger.dirtyCooldownStamps?.get(label) ?? loadStamp;
      const diskStringsFresher =
        diskEntry !== undefined && diskWrittenMs > stringStamp;
      const freshSide: AccountLedgerEntry = diskStringsFresher
        ? diskEntry
        : entry;
      const diskCooldownFresher =
        diskEntry !== undefined && diskWrittenMs > cooldownStamp;
      const weReconciled =
        (ledger.reconciledCooldownLabels?.has(label) ?? false) &&
        !diskCooldownFresher;
      const diskReconciledFresher =
        diskCooldownFresher &&
        typeof diskEntry.cooldownReconciledAtMs === "number" &&
        diskEntry.cooldownReconciledAtMs > loadStamp;
      const cooldownUntilMs = weReconciled
        ? finiteNonNeg(entry.cooldownUntilMs)
        : diskReconciledFresher
          ? finiteNonNeg(diskEntry.cooldownUntilMs)
          : Math.max(
              finiteNonNeg(entry.cooldownUntilMs),
              finiteNonNeg(diskEntry?.cooldownUntilMs),
            );
      const quotaCooldowns = weReconciled
        ? capQuotaCooldowns(entry.quotaCooldowns, cooldownUntilMs)
        : diskReconciledFresher
          ? capQuotaCooldowns(diskEntry.quotaCooldowns, cooldownUntilMs)
          : capQuotaCooldowns(
              mergeQuotaCooldowns(
                capQuotaCooldowns(
                  entry.quotaCooldowns,
                  finiteNonNeg(entry.cooldownUntilMs),
                ),
                capQuotaCooldowns(
                  diskEntry?.quotaCooldowns,
                  finiteNonNeg(diskEntry?.cooldownUntilMs),
                ),
              ),
              cooldownUntilMs,
            );
      if (diskReconciledFresher) {
        entry.cooldownUntilMs = cooldownUntilMs;
        if (quotaCooldowns !== undefined) {
          entry.quotaCooldowns = quotaCooldowns;
        } else {
          delete entry.quotaCooldowns;
        }
      }
      const ineligibleAtMs = Math.max(
        finiteNonNeg(entry.ineligibleAtMs),
        finiteNonNeg(diskEntry?.ineligibleAtMs),
      );
      const cooldownUpdatedAtMs = Math.max(
        finiteNonNeg(entry.cooldownUpdatedAtMs),
        finiteNonNeg(diskEntry?.cooldownUpdatedAtMs),
      );
      if (diskReconciledFresher) {
        if (cooldownUntilMs === 0) {
          delete entry.cooldownUpdatedAtMs;
        } else if (cooldownUpdatedAtMs > 0) {
          entry.cooldownUpdatedAtMs = cooldownUpdatedAtMs;
        }
      }
      const writtenMs = Math.max(now, finiteNonNeg(diskEntry?.writtenMs));
      const cooldownReconciledAtMs =
        weReconciled ||
        diskReconciledFresher ||
        (typeof diskEntry?.cooldownReconciledAtMs === "number" &&
          cooldownUntilMs <= finiteNonNeg(diskEntry.cooldownUntilMs) &&
          cooldownUpdatedAtMs <= diskEntry.cooldownReconciledAtMs)
          ? Math.max(writtenMs, weReconciled ? cooldownUpdatedAtMs : 0)
          : undefined;
      setOwn(merged, label, {
        cooldownUntilMs,
        lastUsedMs: Math.max(
          finiteNonNeg(entry.lastUsedMs),
          finiteNonNeg(diskEntry?.lastUsedMs),
        ),
        lastError: freshSide.lastError ?? null,
        ...(quotaCooldowns !== undefined ? { quotaCooldowns } : {}),
        ...(ineligibleAtMs > 0 ? { ineligibleAtMs } : {}),
        ...(cooldownUpdatedAtMs > 0 && cooldownUntilMs > 0
          ? { cooldownUpdatedAtMs }
          : {}),
        ...(freshSide.parkedReason !== undefined
          ? { parkedReason: freshSide.parkedReason }
          : {}),
        ...(cooldownReconciledAtMs !== undefined
          ? { cooldownReconciledAtMs }
          : {}),
        writtenMs,
      });
      (ledger.overlayStamps ??= new Map()).set(
        label,
        writtenMs,
      );
      if (ledger.dirtyStringStamps?.has(label)) {
        ledger.dirtyStringStamps.set(label, writtenMs);
      }
      if (ledger.dirtyCooldownStamps?.has(label)) {
        ledger.dirtyCooldownStamps.set(label, writtenMs);
      }
    }
    for (const label of Object.keys(merged)) {
      if (isGhostLabel(label)) {
        delete merged[label];
      }
    }
    writeJsonAtomic(overlayPath, { accounts: merged });
  }

  // §3 п.1 (provider-agy-installs): labels present on disk but absent from
  // this ledger's snapshot — an account added concurrently between
  // loadLedger and saveLedger — ride through verbatim: a stale memory
  // snapshot must not drop the record together with its install binding.
  const diskOnlyLabels = Object.entries(diskSharedAccounts).filter(
    ([label]) => !Object.hasOwn(ledger.accounts, label),
  );
  writeJsonAtomic(sharedPath, {
    accounts: Object.fromEntries([
      ...diskOnlyLabels,
      ...Object.entries(ledger.accounts)
        .filter(([label]) => !isGhostLabel(label))
        .map(([label, entry]) => {
          const hasDisk = Object.hasOwn(diskSharedAccounts, label);
          const diskShared = hasDisk ? diskSharedAccounts[label] : undefined;
          const isDirty = ledger.dirtyLabels?.has(label) ?? false;
          // Non-dirty labels where disk already has a strictly fresher
          // lastUsedMs (written by a sibling wrapper or operator after our
          // loadLedger) preserve the fresher on-disk record instead of
          // regressing shared state from our stale snapshot.
          if (
            !isDirty &&
            diskShared !== undefined &&
            finiteNonNeg(diskShared.lastUsedMs) > finiteNonNeg(entry.lastUsedMs)
          ) {
            const diskCd = finiteNonNeg(diskShared.cooldownUntilMs);
            const diskQc = capQuotaCooldowns(diskShared.quotaCooldowns, diskCd);
            const { quotaCooldowns: _dqc, ...diskRest } = diskShared;
            return [
              label,
              {
                ...diskRest,
                cooldownUntilMs: diskCd,
                lastUsedMs: finiteNonNeg(diskShared.lastUsedMs),
                lastError:
                  typeof diskShared.lastError === "string"
                    ? diskShared.lastError
                    : null,
                ...(diskQc !== undefined ? { quotaCooldowns: diskQc } : {}),
              },
            ];
          }
          const diskPriority = hasDisk
            ? diskSharedAccounts[label]?.priority
            : undefined;
          const diskInstall = hasDisk
            ? diskSharedAccounts[label]?.install
            : undefined;
          const priority = hasDisk ? diskPriority : entry.priority;
          const install = hasDisk ? diskInstall : entry.install;
          if (hasDisk) {
            if (diskPriority !== undefined) {
              entry.priority = diskPriority;
            } else {
              delete entry.priority;
            }
            if (diskInstall !== undefined) {
              entry.install = diskInstall;
            } else {
              delete entry.install;
            }
          }
          const {
            priority: _stalePriority,
            install: _staleInstall,
            quotaCooldowns: rawQuotaCooldowns,
            cooldownUpdatedAtMs: rawCooldownUpdatedAtMs,
            ...rest
          } = entry;
          const cleanCooldownUntilMs = finiteNonNeg(entry.cooldownUntilMs);
          const cleanCooldownUpdatedAtMs = finiteNonNeg(rawCooldownUpdatedAtMs);
          const cleanQuotaCooldowns = capQuotaCooldowns(
            rawQuotaCooldowns,
            cleanCooldownUntilMs,
          );
          return [
            label,
            {
              ...rest,
              cooldownUntilMs: cleanCooldownUntilMs,
              lastUsedMs: finiteNonNeg(entry.lastUsedMs),
              lastError:
                typeof entry.lastError === "string" ? entry.lastError : null,
              ...(cleanQuotaCooldowns !== undefined
                ? { quotaCooldowns: cleanQuotaCooldowns }
                : {}),
              ...(cleanCooldownUntilMs > 0 && cleanCooldownUpdatedAtMs > 0
                ? { cooldownUpdatedAtMs: cleanCooldownUpdatedAtMs }
                : {}),
              ...(priority !== undefined ? { priority } : {}),
              ...(install !== undefined ? { install } : {}),
            },
          ];
        }),
    ]),
  });
}

function ledgerEntry(
  ledger: AccountsLedger,
  label: string,
): AccountLedgerEntry {
  let entry = Object.hasOwn(ledger.accounts, label)
    ? ledger.accounts[label]
    : undefined;
  if (entry === undefined) {
    entry = {
      cooldownUntilMs: 0,
      lastUsedMs: 0,
      lastError: null,
    };
    setOwn(ledger.accounts, label, entry);
  }
  return entry;
}

function markDirty(ledger: AccountsLedger, label: string): void {
  (ledger.dirtyLabels ??= new Set()).add(label);
}

/**
 * Re-stamp a label after a helper writes its string fields: saveLedger
 * hands parkedReason/lastError to whichever side is fresher by
 * dirtyStringStamps/overlayStamps, so a neighbour's older overlay record
 * must not shadow the mark this instance just made. Helpers that touch only
 * numbers (markAccountUse) leave the stamp alone — a stale numeric-only save
 * then yields the strings to a fresher on-disk record.
 */
function stampStrings(
  ledger: AccountsLedger,
  label: string,
  nowMs = Date.now(),
): void {
  (ledger.dirtyStringStamps ??= new Map()).set(label, nowMs);
}

export function markAccountUse(
  ledger: AccountsLedger,
  label: string,
): void {
  ledgerEntry(ledger, label).lastUsedMs = Date.now();
  markDirty(ledger, label);
}

export function markAccountCooldown(
  ledger: AccountsLedger,
  label: string,
  untilMs: number,
  message: string,
): void {
  const now = Date.now();
  const entry = ledgerEntry(ledger, label);
  const prevCooldown = finiteNonNeg(entry.cooldownUntilMs);
  const targetUntil = finiteNonNeg(untilMs);
  const nextCooldown = Math.max(prevCooldown, targetUntil);
  entry.cooldownUntilMs = nextCooldown;
  const existingQc = capQuotaCooldowns(entry.quotaCooldowns, prevCooldown);
  if (existingQc === undefined || targetUntil >= maxQuotaGroupCooldown(existingQc)) {
    delete entry.quotaCooldowns;
  } else {
    const raised = capQuotaCooldowns(
      {
        gemini: Math.max(existingQc.gemini ?? 0, targetUntil),
        "3p": Math.max(existingQc["3p"] ?? 0, targetUntil),
      },
      nextCooldown,
    );
    if (raised !== undefined) {
      entry.quotaCooldowns = raised;
    } else {
      delete entry.quotaCooldowns;
    }
  }
  entry.cooldownUpdatedAtMs = now;
  entry.lastError = message;
  ledger.reconciledCooldownLabels?.delete(label);
  (ledger.dirtyCooldownStamps ??= new Map()).set(label, now);
  stampStrings(ledger, label, now);
  markDirty(ledger, label);
}

/**
 * Stamp a model-group-aware quota cooldown. When `family` is known, the
 * cooldown is attributed to that family's quota group (`"gemini"` vs `"3p"`)
 * while `cooldownUntilMs` continues to reflect the max window for external
 * readers (`usage-pro`).
 */
export function markAccountQuotaCooldown(
  ledger: AccountsLedger,
  label: string,
  untilMs: number,
  message: string,
  family?: string | null,
): void {
  if (family === undefined || family === null || family.length === 0) {
    markAccountCooldown(ledger, label, untilMs, message);
    return;
  }
  const now = Date.now();
  const entry = ledgerEntry(ledger, label);
  const prevCooldown = finiteNonNeg(entry.cooldownUntilMs);
  const group = quotaGroupOf(family);
  const existingQc = capQuotaCooldowns(entry.quotaCooldowns, prevCooldown);
  const wholeFloor =
    prevCooldown > now && prevCooldown > maxQuotaGroupCooldown(existingQc)
      ? prevCooldown
      : 0;
  const targetUntil = finiteNonNeg(untilMs);
  const nextQc = normalizeQuotaCooldowns({
    gemini: Math.max(
      existingQc?.gemini ?? 0,
      wholeFloor,
      group === "gemini" ? targetUntil : 0,
    ),
    "3p": Math.max(
      existingQc?.["3p"] ?? 0,
      wholeFloor,
      group === "3p" ? targetUntil : 0,
    ),
  });
  const nextCooldown = Math.max(prevCooldown, maxQuotaGroupCooldown(nextQc));
  entry.cooldownUntilMs = nextCooldown;
  const cappedQc = capQuotaCooldowns(nextQc, nextCooldown);
  if (cappedQc !== undefined) {
    entry.quotaCooldowns = cappedQc;
  } else {
    delete entry.quotaCooldowns;
  }
  entry.cooldownUpdatedAtMs = now;
  entry.lastError = message;
  ledger.reconciledCooldownLabels?.delete(label);
  (ledger.dirtyCooldownStamps ??= new Map()).set(label, now);
  stampStrings(ledger, label, now);
  markDirty(ledger, label);
}

/**
 * True when an account's cooldown (if any) is purely a quota cooldown — not a
 * permanent/auth parking and not an active eligibility refusal.
 */
export function isQuotaCooldownOnly(
  entry: AccountLedgerEntry | undefined,
  nowMs = Date.now(),
): boolean {
  if (entry === undefined) {
    return false;
  }
  if (entry.parkedReason !== undefined) {
    return false;
  }
  if (
    typeof entry.ineligibleAtMs === "number" &&
    finiteNonNeg(entry.cooldownUntilMs) > nowMs &&
    (isAccountIneligible(entry.lastError ?? "") ||
      nowMs - entry.ineligibleAtMs < ineligibleCooldownMs(true))
  ) {
    return false;
  }
  return true;
}

/**
 * Authoritatively reconcile an account's quota cooldowns against a live
 * `agy -p /usage` snapshot (e.g. after subscription upgrade/renewal or early
 * bucket reset). Never touches parked or eligibility-cooled accounts.
 */
export function reconcileAccountQuotaCooldown(
  ledger: AccountsLedger,
  label: string,
  snapshot: AgyUsageQuotaSnapshot,
  jitterMs = 0,
  nowMs = Date.now(),
): boolean {
  const entry = Object.hasOwn(ledger.accounts, label)
    ? ledger.accounts[label]
    : undefined;
  if (!isQuotaCooldownOnly(entry, nowMs)) {
    return false;
  }
  const target = ledgerEntry(ledger, label);
  const geminiUntil =
    snapshot.geminiResetAtMs > 0 ? snapshot.geminiResetAtMs + jitterMs : 0;
  const threePartyUntil =
    snapshot.threePartyResetAtMs > 0
      ? snapshot.threePartyResetAtMs + jitterMs
      : 0;
  const nextQc = normalizeQuotaCooldowns({
    gemini: geminiUntil > nowMs ? geminiUntil : 0,
    "3p": threePartyUntil > nowMs ? threePartyUntil : 0,
  });
  const nextCooldown = maxQuotaGroupCooldown(nextQc);
  const prevCooldown = finiteNonNeg(target.cooldownUntilMs);
  const prevQc = capQuotaCooldowns(target.quotaCooldowns, prevCooldown);
  const changed =
    prevCooldown !== nextCooldown ||
    (prevQc?.gemini ?? 0) !== (nextQc?.gemini ?? 0) ||
    (prevQc?.["3p"] ?? 0) !== (nextQc?.["3p"] ?? 0) ||
    (nextCooldown === 0 && target.lastError !== null);
  if (!changed) {
    return false;
  }
  const anyDecreased =
    nextCooldown < prevCooldown ||
    (nextQc?.gemini ?? 0) < (prevQc?.gemini ?? 0) ||
    (nextQc?.["3p"] ?? 0) < (prevQc?.["3p"] ?? 0);
  const anyIncreased =
    nextCooldown > prevCooldown ||
    (nextQc?.gemini ?? 0) > (prevQc?.gemini ?? 0) ||
    (nextQc?.["3p"] ?? 0) > (prevQc?.["3p"] ?? 0);
  target.cooldownUntilMs = nextCooldown;
  if (nextQc !== undefined) {
    target.quotaCooldowns = nextQc;
  } else {
    delete target.quotaCooldowns;
  }
  if (nextCooldown === 0) {
    target.lastError = null;
    delete target.cooldownUpdatedAtMs;
  } else if (anyIncreased) {
    target.cooldownUpdatedAtMs = nowMs;
  }
  if (anyDecreased) {
    target.lastUsedMs = Math.max(finiteNonNeg(target.lastUsedMs), nowMs);
  }
  (ledger.reconciledCooldownLabels ??= new Set()).add(label);
  (ledger.dirtyCooldownStamps ??= new Map()).set(label, nowMs);
  stampStrings(ledger, label, nowMs);
  markDirty(ledger, label);
  return true;
}

/**
 * Lift a stale quota cooldown after a turn actually completes on `label`.
 * Only a turn that started strictly AFTER `cooldownUpdatedAtMs` may clear it;
 * an older parallel turn finishing must never erase a fresher cooldown.
 */
export function clearAccountGroupQuotaCooldown(
  ledger: AccountsLedger,
  label: string,
  family?: string | null,
  nowMs = Date.now(),
  turnStartedAtMs?: number,
): boolean {
  const entry = Object.hasOwn(ledger.accounts, label)
    ? ledger.accounts[label]
    : undefined;
  if (!isQuotaCooldownOnly(entry, nowMs)) {
    return false;
  }
  if (effectiveCooldownUntilMs(entry, family) <= nowMs) {
    return false;
  }
  if (
    typeof turnStartedAtMs !== "number" ||
    !Number.isFinite(turnStartedAtMs) ||
    !(turnStartedAtMs > finiteNonNeg(entry?.cooldownUpdatedAtMs))
  ) {
    return false;
  }
  const target = ledgerEntry(ledger, label);
  const prevCooldown = finiteNonNeg(target.cooldownUntilMs);
  const qc = capQuotaCooldowns(target.quotaCooldowns, prevCooldown);
  if (
    family !== undefined &&
    family !== null &&
    family.length > 0 &&
    qc !== undefined &&
    prevCooldown <= maxQuotaGroupCooldown(qc)
  ) {
    const group = quotaGroupOf(family);
    const nextQc = normalizeQuotaCooldowns({ ...qc, [group]: 0 });
    const nextCooldown = maxQuotaGroupCooldown(nextQc);
    target.cooldownUntilMs = nextCooldown;
    if (nextQc !== undefined) {
      target.quotaCooldowns = nextQc;
    } else {
      delete target.quotaCooldowns;
    }
    if (nextCooldown === 0) {
      target.lastError = null;
      delete target.cooldownUpdatedAtMs;
    }
  } else {
    target.cooldownUntilMs = 0;
    delete target.quotaCooldowns;
    delete target.cooldownUpdatedAtMs;
    target.lastError = null;
  }
  target.lastUsedMs = Math.max(finiteNonNeg(target.lastUsedMs), nowMs);
  (ledger.reconciledCooldownLabels ??= new Set()).add(label);
  (ledger.dirtyCooldownStamps ??= new Map()).set(label, nowMs);
  stampStrings(ledger, label, nowMs);
  markDirty(ledger, label);
  return true;
}

/**
 * Park an account after an eligibility/auth refusal: stamps ineligibleAtMs
 * (the cross-session breaker counts it) and, when the cause is finer than
 * eligibility, parkedReason. Direct field writes are forbidden — without
 * this helper the mark never reaches accounts-overlay.json and the next
 * keeper sync erases it.
 */
export function markAccountIneligible(
  ledger: AccountsLedger,
  label: string,
  options: {
    parkedReason?: AccountLedgerEntry["parkedReason"];
    lastError?: string;
  } = {},
): void {
  const now = Date.now();
  const entry = ledgerEntry(ledger, label);
  entry.ineligibleAtMs = now;
  if (options.lastError !== undefined) {
    entry.lastError = options.lastError;
  }
  if (options.parkedReason !== undefined) {
    entry.parkedReason = options.parkedReason;
  }
  if (options.parkedReason !== undefined || options.lastError !== undefined) {
    stampStrings(ledger, label, now);
  }
  markDirty(ledger, label);
}

export function rememberConversation(
  ledger: AccountsLedger,
  providerThreadId: string,
  label: string,
): void {
  setOwn(ledger.conversations, providerThreadId, label);
  (ledger.dirtyPins ??= new Set()).add(providerThreadId);
}

export function conversationAccount(
  ledger: AccountsLedger,
  providerThreadId: string,
): string | null {
  return (
    (Object.hasOwn(ledger.conversations, providerThreadId)
      ? ledger.conversations[providerThreadId]
      : undefined) ?? null
  );
}

/**
 * Pick the account a session should run on (§2.2, model-aware per §2.3):
 * - Candidates: not excludeLabel, priority > 0 (priority 0 is never picked),
 *   never parked (any parkedReason), and suitable for `options.family`
 *   when one is given.
 * - Suitability: an account whose fresh catalog lacks the family — or whose
 *   unsupported mark for it is still fresh — is out. An account without a
 *   catalog record counts as suitable but is only picked while no AVAILABLE
 *   account has a catalog that names the family.
 * - Choose highest priority among available accounts (cooldownUntilMs <= now).
 * - Within that tier: LRU by lastUsedMs, tie-break label.
 * - When every candidate is cooling down: fallback to the account whose window
 *   opens first within the highest present tier (priority 0 not included).
 * - When all candidates have priority 0: returns null.
 */
export function pickAccount(
  ledger: AccountsLedger,
  accounts: AccountHome[],
  excludeLabel?: string | null,
  options?: {
    /** Model family the session needs, already effort-stripped. */
    family?: string | null;
    /** Fresh per-account catalogs from loadAccountModels. */
    models?: AccountModelCatalog;
    nowMs?: number;
    /**
     * Local availability gate (provider-agy-installs §5 п.2): the only
     * place the install binding matters — a label this predicate rejects
     * never becomes a candidate, exactly like a parked account.
     */
    locallyAvailable?: (label: string) => boolean;
  },
): AccountHome | null {
  const now = options?.nowMs ?? Date.now();
  const family = options?.family ?? null;
  const models = options?.models ?? {};
  const locallyAvailable = options?.locallyAvailable;
  const entryOf = (label: string): AccountLedgerEntry | undefined =>
    Object.hasOwn(ledger.accounts, label) ? ledger.accounts[label] : undefined;
  const priorityOf = (a: AccountHome): number =>
    accountPriority(entryOf(a.label));
  const cooldown = (a: AccountHome): number =>
    effectiveCooldownUntilMs(entryOf(a.label), family);
  const stateOf = (a: AccountHome): AccountModelState =>
    family === null
      ? "supports"
      : accountModelState(
          Object.hasOwn(models, a.label) ? models[a.label] : undefined,
          family,
          now,
        );

  let candidates = accounts.filter(
    (a) =>
      a.label !== excludeLabel &&
      priorityOf(a) > 0 &&
      entryOf(a.label)?.parkedReason === undefined &&
      (locallyAvailable === undefined || locallyAvailable(a.label)) &&
      stateOf(a) !== "unsupported",
  );
  if (candidates.length === 0) {
    return null;
  }
  if (family !== null) {
    // A catalog-less account counts as suitable only when no available
    // account carries the family in its own catalog (§2.3).
    const knownSupport = candidates.filter((a) => stateOf(a) === "supports");
    if (knownSupport.some((a) => cooldown(a) <= now)) {
      candidates = knownSupport;
    }
  }

  const available = candidates.filter((a) => cooldown(a) <= now);
  if (available.length > 0) {
    const maxPriority = Math.max(...available.map(priorityOf));
    const tier = available.filter((a) => priorityOf(a) === maxPriority);
    tier.sort(
      (a, b) =>
        (entryOf(a.label)?.lastUsedMs ?? 0) -
          (entryOf(b.label)?.lastUsedMs ?? 0) ||
        a.label.localeCompare(b.label),
    );
    return tier[0];
  }

  // All candidates are cooling down: fallback to the account whose window
  // opens first within the highest present tier.
  const maxPriority = Math.max(...candidates.map(priorityOf));
  const tier = candidates.filter((a) => priorityOf(a) === maxPriority);
  tier.sort(
    (a, b) =>
      cooldown(a) - cooldown(b) ||
      (entryOf(a.label)?.lastUsedMs ?? 0) -
        (entryOf(b.label)?.lastUsedMs ?? 0) ||
      a.label.localeCompare(b.label),
  );
  return tier[0];
}

export function accountByLabel(
  accounts: AccountHome[],
  label: string | null | undefined,
): AccountHome | null {
  if (!label) {
    return null;
  }
  return accounts.find((a) => a.label === label) ?? null;
}

// ---------------------------------------------------------------------------
// Eligibility parking. agy refuses accounts that fail Google's Antigravity
// eligibility check (region or verification); such an account is parked for a
// long cooldown, and a breaker stops mass-parking when the real cause is the
// egress, not the accounts.
// ---------------------------------------------------------------------------

/**
 * Signatures of Google's Antigravity license/subscription refusal
 * (`SUBSCRIPTION_REQUIRED`, `valid license of this product`, or `#3501` not
 * followed by another digit — e.g. not `#35012`). Classified as an eligibility
 * refusal without a verification request: 2h cooldown (`AGY_LOCATION_COOLDOWN_MS`),
 * counted by the mass-parking breaker, and followed by an out-of-band
 * `agy models` probe in the ACP wrapper (§2.3 п.11, ревизия 35, PLUG-613).
 */
const LICENSE_REFUSAL_PATTERN =
  /subscription_required|valid license of this product|#3501(?!\d)/iu;

export function isLicenseRefusal(message: string): boolean {
  return LICENSE_REFUSAL_PATTERN.test(message);
}

/** A network failure during the eligibility check alone is not an auth failure. */
export function isAccountIneligible(message: string): boolean {
  return (
    /not eligible for Antigravity|verify your account/iu.test(message) ||
    isLicenseRefusal(message)
  );
}

/**
 * An eligibility refusal that asks the owner to verify the account: a
 * "verify your account" request (with or without "to continue") or an
 * accounts.google.com link. Such a refusal needs a browser sign-in, so it
 * parks permanently like validation-required — never on a cooldown clock
 * (§2.3 п.11, решение владельца 19.11).
 */
const VERIFICATION_REQUEST_PATTERN =
  /verify your account|https:\/\/accounts\.google\.com\//iu;

export function hasVerificationRequest(message: string): boolean {
  return VERIFICATION_REQUEST_PATTERN.test(message);
}

/**
 * Signatures of a dead Google sign-in: the account's OAuth session was
 * revoked or expired and every session request fails auth_required (agy
 * logs "Silent sign-in failed" / "not logged into Antigravity" alongside).
 * Not quota, not eligibility — the account is parked until re-login.
 */
const AUTH_DEAD_PATTERN =
  /auth_required|authentication required|silent sign-in failed|not logged into antigravity|error getting token source/iu;

export function isAuthDead(message: string): boolean {
  return AUTH_DEAD_PATTERN.test(message);
}

/**
 * Signatures of an offline / DNS / transport failure while `agy` tries to
 * refresh an expired 1-hour OAuth access token (`browser.go:402` /
 * `keyring.go:71`: "token refresh failed due to network error",
 * "token validation failed due to network error (token may still be valid)"),
 * which `boot.go:103` surfaces on the ACP wire as `auth_required`.
 * Must NEVER park or rotate the account as `auth-dead`: the refresh token on
 * disk is still valid, only the host network/DNS is temporarily unreachable.
 */
const AUTH_REFRESH_NETWORK_PATTERN =
  /token (?:refresh|validation) failed due to network error|oauth2\.googleapis\.com[^\n]*(?:dial tcp|no such host|network is unreachable|connection refused|connection reset|i\/o timeout|tls handshake timeout|context deadline exceeded|temporary failure in name resolution|enotfound|econnrefused|etimedout|enetunreach|ehostunreach)/iu;

export function isAuthRefreshNetworkError(message: string): boolean {
  return AUTH_REFRESH_NETWORK_PATTERN.test(message);
}

const ACP_SERVER_LOG_TAIL_BYTES = 24 * 1024;
const ACP_SERVER_LOG_RECENT_WINDOW_MS = 30_000;

function readFileTailUtf8(filePath: string, maxBytes: number): string | null {
  let fd: number | null = null;
  try {
    fd = openSync(filePath, "r");
    const size = fstatSync(fd).size;
    if (size <= 0) {
      return "";
    }
    const readLen = Math.min(size, maxBytes);
    const buf = Buffer.alloc(readLen);
    const bytes = readSync(fd, buf, 0, readLen, size - readLen);
    return bytes > 0 ? buf.subarray(0, bytes).toString("utf8") : "";
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
}

function extractAuthRefreshNetworkLine(logTail: string): string | null {
  if (!isAuthRefreshNetworkError(logTail)) {
    return null;
  }
  const lines = logTail.split(/\r?\n/u);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]?.trim() ?? "";
    if (line.length > 0 && isAuthRefreshNetworkError(line)) {
      return line.slice(0, 300);
    }
  }
  return "token refresh failed due to network error";
}

/**
 * Inspect `<geminiDir>/antigravity-cli/log/acp-server-*.log` for a fresh
 * OAuth token-refresh network error written by the `agy acp` process that
 * just answered `auth_required`. When `childPid` matches an `acp-server-*-<pid>.log`
 * file on disk, only that exact child's log is checked so a sibling session's
 * earlier offline log cannot mask a real `invalid_grant` once network returns.
 */
export function recentAgyAuthNetworkError(
  geminiDir: string | null | undefined,
  options: {
    childPid?: number | null;
    nowMs?: number;
    maxAgeMs?: number;
  } = {},
): string | null {
  if (typeof geminiDir !== "string" || geminiDir.length === 0) {
    return null;
  }
  const logDir = join(geminiDir, "antigravity-cli", "log");
  let entries: string[];
  try {
    entries = readdirSync(logDir).filter(
      (name) => name.startsWith("acp-server-") && name.endsWith(".log"),
    );
  } catch {
    return null;
  }
  if (entries.length === 0) {
    return null;
  }
  const pid =
    typeof options.childPid === "number" &&
    Number.isInteger(options.childPid) &&
    options.childPid > 0
      ? options.childPid
      : null;
  if (pid !== null) {
    const suffix = `-${String(pid)}.log`;
    const pidMatches = entries.filter((name) => name.endsWith(suffix));
    if (pidMatches.length > 0) {
      for (const name of pidMatches) {
        const tail = readFileTailUtf8(
          join(logDir, name),
          ACP_SERVER_LOG_TAIL_BYTES,
        );
        if (tail !== null) {
          const hit = extractAuthRefreshNetworkLine(tail);
          if (hit !== null) {
            return hit;
          }
        }
      }
      return null;
    }
  }
  const nowMs = options.nowMs ?? Date.now();
  const maxAgeMs = options.maxAgeMs ?? ACP_SERVER_LOG_RECENT_WINDOW_MS;
  const recent: { path: string; mtimeMs: number }[] = [];
  for (const name of entries) {
    const full = join(logDir, name);
    try {
      const mtimeMs = statSync(full).mtimeMs;
      if (mtimeMs >= nowMs - maxAgeMs) {
        recent.push({ path: full, mtimeMs });
      }
    } catch {}
  }
  recent.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const item of recent.slice(0, 2)) {
    const tail = readFileTailUtf8(item.path, ACP_SERVER_LOG_TAIL_BYTES);
    if (tail !== null) {
      const hit = extractAuthRefreshNetworkLine(tail);
      if (hit !== null) {
        return hit;
      }
    }
  }
  return null;
}

/** Extract one eligibility diagnostic, excluding earlier quota/tool chatter. */
export function ineligibleStderrBlock(stderr: string): string | null {
  const lines = stderr.replace(/\u001b\[[0-9;]*m/gu, "")
    .split(/\r?\n/u).map((line) => line.trim());
  let start = -1;
  for (let index = 0; index < lines.length; index += 1) {
    if (/Eligibility check failed/iu.test(lines[index]) ||
        (start === -1 && isAccountIneligible(lines[index]))) {
      start = index;
    }
  }
  if (start === -1) return null;
  const tail = lines.slice(start);
  let end = tail.findIndex((line) => /https:\/\/accounts\.google\.com\//u.test(line));
  if (end === -1) {
    // Location has no URL. End at the last eligibility instruction, not at
    // unrelated shutdown chatter; preserve intermediate diagnostic lines.
    end = 0;
    tail.forEach((line, index) => {
      if (isAccountIneligible(line) || /^Alternatively,/iu.test(line)) end = index;
    });
  }
  const message = tail.slice(0, end + 1).join("\n");
  return isAccountIneligible(message) ? message : null;
}

/** Read per failure so operators can disable parking without a bridge restart. */
export function ineligibleCooldownMs(location: boolean): number {
  const variable = location ? "AGY_LOCATION_COOLDOWN_MS" : "AGY_INELIGIBLE_COOLDOWN_MS";
  const raw = Number(process.env[variable]);
  return Number.isFinite(raw) && raw >= 0 ? raw : (location ? 7_200_000 : 86_400_000);
}

export function ineligibleBreakerWindowMs(): number {
  const raw = Number(process.env.AGY_INELIGIBLE_BREAKER_WINDOW_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 600_000;
}

export function ineligibleBreakerMax(): number {
  const raw = Number(process.env.AGY_INELIGIBLE_BREAKER_MAX);
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : 3;
}


/**
 * Create one pool entry from a Google OAuth refresh grant (the shape the
 * opencode antigravity plugin and cliproxy auth files both carry). The
 * access token is left empty with a stale expiry: agy refreshes it from the
 * refresh token on first use.
 */
export function writeAccountHome(
  dataDir: string,
  label: string,
  refreshToken: string,
  accessToken = "",
): string {
  if (
    !/^[A-Za-z0-9._@+-]+$/u.test(label) ||
    label === "." ||
    label === ".."
  ) {
    throw new Error(`unsafe account label: ${label}`);
  }
  const home = join(accountsDir(dataDir), label);
  const cliDir = join(home, ".gemini", "antigravity-cli");
  mkdirSync(cliDir, { recursive: true });
  const token = {
    auth_method: "consumer",
    token: {
      access_token: accessToken,
      token_type: "Bearer",
      refresh_token: refreshToken,
      expiry: "2000-01-01T00:00:00Z",
    },
  };
  writeFileSync(join(cliDir, "antigravity-oauth-token"), `${JSON.stringify(token)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  return home;
}

/**
 * Probe parking cap (§2.3 п.11, ревизия 35, PLUG-613): `agy models` probes
 * may not create a new permanent mark (`validation-required` / `tos-disabled`)
 * once this many permanent marks already fall inside `PROBE_PARK_WINDOW_MS`
 * in the merged `loadLedger` view (regardless of whether they were stamped by
 * a probe or a hot turn). Hot turns are not subject to this limit.
 */
export const PROBE_PARK_LIMIT = 2;
export const PROBE_PARK_WINDOW_MS = 6 * 60 * 60 * 1000;

export function isProbeParkingLimitReached(
  ledger: AccountsLedger,
  nowMs = Date.now(),
): boolean {
  const recentPermanentCount = Object.values(ledger.accounts).filter(
    (entry) =>
      (entry.parkedReason === "validation-required" ||
        entry.parkedReason === "tos-disabled") &&
      typeof entry.ineligibleAtMs === "number" &&
      entry.ineligibleAtMs > nowMs - PROBE_PARK_WINDOW_MS &&
      entry.ineligibleAtMs <= nowMs,
  ).length;
  return recentPermanentCount >= PROBE_PARK_LIMIT;
}

/** True when too many accounts were parked inside the breaker window — the
 * egress looks guilty, not the accounts, so no more parking. tos-disabled
 * and validation-required parkings are the account's own ban/verification
 * (§2.3 пп. 7, 11): they neither feed the count nor are held back by an
 * open breaker. `excludeLabel` is passed solely by the failed `agy models`
 * probe handler so an account's own fresh `#3501` stamp cannot self-block
 * its out-of-band clarifying probe. */
export function checkIneligibleBreaker(
  ledger: AccountsLedger,
  nowMs = Date.now(),
  excludeLabel?: string,
): boolean {
  const windowMs = ineligibleBreakerWindowMs();
  const parkedCount = Object.entries(ledger.accounts).filter(
    ([label, entry]) =>
      (excludeLabel === undefined || label !== excludeLabel) &&
      entry.parkedReason !== "tos-disabled" &&
      entry.parkedReason !== "validation-required" &&
      typeof entry.ineligibleAtMs === "number" &&
      entry.ineligibleAtMs > nowMs - windowMs &&
      entry.ineligibleAtMs <= nowMs,
  ).length;
  return parkedCount >= ineligibleBreakerMax();
}

// ---------------------------------------------------------------------------
// Terms-of-Service parking (spec §2.3). Distinct from eligibility/auth-dead:
// Google disabled the account itself, so there is no automatic retry and no
// cooldown clock — the account is excluded from selection until an operator
// manually clears the mark.
// ---------------------------------------------------------------------------

/**
 * Signature of a Google ToS account disable
 * ("This service has been disabled in this account for violation of Terms
 * of Service"). Kept here with the other failure signatures so the
 * stream-json and ACP paths classify it identically.
 */
const TOS_DISABLED_PATTERN =
  /disabled in this account for violation of terms of service/iu;

export function isTosDisabled(message: string): boolean {
  return TOS_DISABLED_PATTERN.test(message);
}

/**
 * Signature of Google's 403 PERMISSION_DENIED / VALIDATION_REQUIRED
 * ("Verify your account to continue"): the account itself needs a manual
 * verification in a browser — not quota, not ToS, not auth-dead, and not
 * plain eligibility (it parks permanently like tos-disabled, §2.3 п.11).
 * agy reports it two ways: the 403 reason in its log and the literal
 * "⚠ Verification Required" inside the agent message text.
 */
const VALIDATION_REQUIRED_PATTERN =
  /validation_required|verify your account to continue|⚠\uFE0F?\s*verification required/iu;

export function isValidationRequired(message: string): boolean {
  return VALIDATION_REQUIRED_PATTERN.test(message);
}

/**
 * §2.3 п.11 (ревизия 13.1): inside streamed agent output only the exact
 * agy form counts — a message whose trimmed content IS the
 * "⚠ Verification Required" marker and nothing substantial after it.
 * Ordinary prose mentioning these words (a quote, a discussion of the
 * error itself) never triggers parking; the wide VALIDATION_REQUIRED
 * pattern above stays reserved for real error strings.
 */
const AGENT_VALIDATION_MESSAGE_PATTERN =
  /^⚠\uFE0F?\s*Verification Required\.?\s*$/iu;

export function isAgentValidationMessage(text: string): boolean {
  return AGENT_VALIDATION_MESSAGE_PATTERN.test(text.trim());
}

/**
 * §2.3 п.13: agy also reports an exhausted quota window as ordinary agent
 * text — the whole message is one line, "⚠ Individual quota reached. Please
 * upgrade your subscription to increase your limits. Resets in 127h43m16s."
 * — and closes the turn cleanly, so no provider.error ever reaches the
 * rotation. Only that exact shape of the CURRENT message counts: it starts
 * with the marker and stays a single short line. Prose that merely mentions
 * the words must reach the user.
 */
// §2.3 п.13 (ревизия 38 — PLUG-622): exact single-line agy quota refusal
// forms, including third-party windowed usage-limit text such as
// "⚠ 5-hour third-party usage limit reached. Switch to Gemini models or wait
// for your limit to reset. Resets in 4h31m15s."
export const AGENT_QUOTA_MAX_LEN = 300;
const AGENT_QUOTA_MESSAGE_PATTERN =
  /^⚠\uFE0F?[ \t]*(?:(?:\d{1,3}(?:-|[ \t]+)(?:hour|day|week|month)|hourly|daily|weekly|monthly)[ \t]+)?(?:individual|third-party)[ \t]+(?:quota|usage[ \t]+limit)[ \t]+reached\b[^\r\n]*$/iu;

const AGENT_QUOTA_SCOPES = ["individual", "third-party"] as const;
const AGENT_QUOTA_KINDS = ["quota", "usage limit"] as const;
const AGENT_QUOTA_NUMERIC_UNITS = ["hour", "day", "week", "month"] as const;
const AGENT_QUOTA_NAMED_WINDOWS = [
  "hourly",
  "daily",
  "weekly",
  "monthly",
] as const;

const AGENT_QUOTA_NUMERIC_TAILS: readonly string[] = (() => {
  const out: string[] = [];
  for (const unit of AGENT_QUOTA_NUMERIC_UNITS) {
    for (const scope of AGENT_QUOTA_SCOPES) {
      for (const kind of AGENT_QUOTA_KINDS) {
        out.push(`${unit} ${scope} ${kind} reached`);
      }
    }
  }
  return out;
})();

const AGENT_QUOTA_PLAIN_AND_NAMED_HEADS: readonly string[] = (() => {
  const out: string[] = [];
  for (const scope of AGENT_QUOTA_SCOPES) {
    for (const kind of AGENT_QUOTA_KINDS) {
      out.push(`${scope} ${kind} reached`);
    }
  }
  for (const win of AGENT_QUOTA_NAMED_WINDOWS) {
    for (const scope of AGENT_QUOTA_SCOPES) {
      for (const kind of AGENT_QUOTA_KINDS) {
        out.push(`${win} ${scope} ${kind} reached`);
      }
    }
  }
  return out;
})();

export function isAgentQuotaMessage(text: string): boolean {
  const trimmed = text.trim();
  return (
    trimmed.length <= AGENT_QUOTA_MAX_LEN &&
    AGENT_QUOTA_MESSAGE_PATTERN.test(trimmed)
  );
}

/**
 * §2.3 п.13 (ревизия 38 — PLUG-622): returns true iff `text` can be extended
 * into a valid single-line agy quota refusal marker (within AGENT_QUOTA_MAX_LEN).
 * Trailing spaces/tabs on chunk boundaries are preserved and collapsed to a
 * single space for prefix matching so chunk splits never leak `⚠`.
 */
export function isAgentQuotaCandidate(text: string): boolean {
  const trimmedLeading = text.replace(/^[ \t\r\n]+/u, "");
  if (trimmedLeading === "") {
    return true;
  }
  if (trimmedLeading.trimEnd().length > AGENT_QUOTA_MAX_LEN) {
    return false;
  }
  if (
    trimmedLeading.includes("\n") ||
    trimmedLeading.includes("\r") ||
    trimmedLeading.length > AGENT_QUOTA_MAX_LEN
  ) {
    return isAgentQuotaMessage(trimmedLeading);
  }
  if (isAgentQuotaMessage(trimmedLeading)) {
    return true;
  }
  const m = /^⚠\uFE0F?[ \t]*(.*)$/u.exec(trimmedLeading);
  if (m === null) {
    return false;
  }
  if (m[1] === "") {
    return true;
  }
  const rest = m[1].toLowerCase().replace(/[ \t]+/gu, " ");
  if (/^\d/u.test(rest)) {
    const numMatch = /^(\d{1,3})(.*)$/u.exec(rest);
    if (numMatch === null) {
      return false;
    }
    const afterDigits = numMatch[2];
    if (afterDigits === "") {
      return true;
    }
    if (afterDigits[0] !== "-" && afterDigits[0] !== " ") {
      return false;
    }
    const afterSep = afterDigits.slice(1);
    return AGENT_QUOTA_NUMERIC_TAILS.some((head) => head.startsWith(afterSep));
  }
  return AGENT_QUOTA_PLAIN_AND_NAMED_HEADS.some((head) =>
    head.startsWith(rest),
  );
}

/**
 * §2.3 п.13 (ревизия 35 — PLUG-613): agy also reports license refusal `#3501`
 * as ordinary agent text with a clean turn boundary. Only the exact agy form
 * counts: after trimming whitespace, a single line <= 600 chars starting with
 * `⚠ You do not have a valid license of this product` and ending with
 * `(#3501)`. Prose quoting or discussing the error never matches.
 */
const AGENT_LICENSE_HEAD = "you do not have a valid license of this product";
export const AGENT_LICENSE_MAX_LEN = 600;
const AGENT_LICENSE_MESSAGE_PATTERN =
  /^⚠\uFE0F?\s*You do not have a valid license of this product\b[^\r\n]*\(#3501\)$/iu;

export function isAgentLicenseMessage(text: string): boolean {
  const trimmed = text.trim();
  return (
    trimmed.length <= AGENT_LICENSE_MAX_LEN &&
    AGENT_LICENSE_MESSAGE_PATTERN.test(trimmed)
  );
}

function isAgentLicenseCandidate(text: string): boolean {
  const trimmedLeading = text.replace(/^[ \t\r\n]+/u, "");
  if (trimmedLeading === "") {
    return true;
  }
  if (trimmedLeading.trimEnd().length > AGENT_LICENSE_MAX_LEN) {
    return false;
  }
  if (
    trimmedLeading.includes("\n") ||
    trimmedLeading.includes("\r") ||
    trimmedLeading.length > AGENT_LICENSE_MAX_LEN
  ) {
    return isAgentLicenseMessage(trimmedLeading);
  }
  const m = /^⚠\uFE0F?\s*(.*)$/u.exec(trimmedLeading);
  if (m === null) {
    return false;
  }
  const rawAfter = m[1].toLowerCase().replace(/[ \t]+/gu, " ");
  if (rawAfter.length < AGENT_LICENSE_HEAD.length) {
    return AGENT_LICENSE_HEAD.startsWith(rawAfter);
  }
  return (
    rawAfter.startsWith(AGENT_LICENSE_HEAD) &&
    (rawAfter.length === AGENT_LICENSE_HEAD.length ||
      !/[a-z0-9_]/u.test(rawAfter[AGENT_LICENSE_HEAD.length]))
  );
}

/**
 * §2.3 п.15 (ревизия 19 — PLUG-354): agy interrupted stream service message.
 * Emitted by agy on turn/steer when active stream was interrupted.
 * Only the exact single-line form counts.
 */
export const AGENT_INTERRUPTED_MESSAGE_PATTERN =
  /^\s*⚠\uFE0F?\s*The stream was interrupted\.\s*Please continue the task you were working on\.?\s*$/iu;

export function isAgentInterruptedMessage(text: string): boolean {
  return AGENT_INTERRUPTED_MESSAGE_PATTERN.test(text.trim());
}

/**
 * §2.3 п.13 (ревизия 18) & п.15 (ревизия 19): prefix patterns for quota, validation,
 * and stream interrupted markers.
 * Matched strictly character-by-character to hold candidate chunks before
 * they leak to the client stream.
 */
export const AGENT_QUOTA_PREFIX_PATTERN =
  /^\s*⚠\uFE0F?\s*(?:i(?:n(?:d(?:i(?:v(?:i(?:d(?:u(?:a(?:l(?:\s+(?:q(?:u(?:o(?:t(?:a(?:\s+(?:r(?:e(?:a(?:c(?:h(?:e(?:d)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?|t(?:h(?:i(?:r(?:d(?:-(?:p(?:a(?:r(?:t(?:y(?:\s+(?:q(?:u(?:o(?:t(?:a(?:\s+(?:r(?:e(?:a(?:c(?:h(?:e(?:d)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?$/iu;

export const AGENT_VALIDATION_PREFIX_PATTERN =
  /^\s*⚠\uFE0F?\s*(?:v(?:e(?:r(?:i(?:f(?:i(?:c(?:a(?:t(?:i(?:o(?:n(?:\s+(?:r(?:e(?:q(?:u(?:i(?:r(?:e(?:d)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?$/iu;

export const AGENT_INTERRUPTED_PREFIX_PATTERN =
  /^\s*⚠\uFE0F?\s*(?:t(?:h(?:e(?:\s+(?:s(?:t(?:r(?:e(?:a(?:m(?:\s+(?:w(?:a(?:s(?:\s+(?:i(?:n(?:t(?:e(?:r(?:r(?:u(?:p(?:t(?:e(?:d(?:\.(?:\s*(?:p(?:l(?:e(?:a(?:s(?:e(?:\s+(?:c(?:o(?:n(?:t(?:i(?:n(?:u(?:e(?:\s+(?:t(?:h(?:e(?:\s+(?:t(?:a(?:s(?:k(?:\s+(?:y(?:o(?:u(?:\s+(?:w(?:e(?:r(?:e(?:\s+(?:w(?:o(?:r(?:k(?:i(?:n(?:g(?:\s+(?:o(?:n(?:\.?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?$/iu;

/**
 * §2.3 п.13 (ревизия 18) & п.15 (ревизия 19): checks whether text accumulated so far in the current
 * text segment is a valid candidate for an agy refusal marker or stream interrupted message.
 * Chunks are buffered while:
 * 1) text after trimStart() is empty (leading whitespace/newlines), OR
 * 2) text matches quota, validation, or interrupted prefix pattern, OR
 * 3) text matches full quota, validation, or interrupted message and stays <= 300 chars.
 * Any newline followed by a non-whitespace character is a divergence.
 */
export function isAgentMarkerCandidate(text: string): boolean {
  const trimmedLeading = text.trimStart();
  if (trimmedLeading === "") {
    return true;
  }
  if (/\n\S/.test(trimmedLeading)) {
    return false;
  }
  if (
    isAgentQuotaCandidate(text) ||
    AGENT_VALIDATION_PREFIX_PATTERN.test(text) ||
    AGENT_INTERRUPTED_PREFIX_PATTERN.test(text) ||
    isAgentLicenseCandidate(text)
  ) {
    return true;
  }
  if (
    (isAgentQuotaMessage(text) ||
      isAgentValidationMessage(text) ||
      isAgentInterruptedMessage(text)) &&
    trimmedLeading.length <= 300
  ) {
    return true;
  }
  return false;
}

/**
 * The far-future stamp a tos-disabled parking puts on cooldownUntilMs:
 * effectively permanent, but still readable by every "is this account in
 * cooldown" check that predates the mark.
 */
export const TOS_DISABLED_COOLDOWN_UNTIL_MS = 8_640_000_000_000_000;

/**
 * The account refused the requested model — "Unknown model ID" on
 * session/set_config_option|set_model or on session/prompt, and the
 * "not available for the current authentication method" variant. Not
 * quota: the refusal marks the family unsupported for that account in
 * accounts-models.json instead of cooling the whole account.
 */
const MODEL_REFUSAL_PATTERN =
  /unknown model id|not available for the current authentication method/iu;

export function isModelRefusal(message: string): boolean {
  return MODEL_REFUSAL_PATTERN.test(message);
}

// ---------------------------------------------------------------------------
// Per-account model catalog (spec §2.3, ADR-0030). accounts-models.json is
// instance-local (the keeper syncs accounts-state.json only): each record
// is what `agy --gemini-dir <home>/.gemini models` answered for that
// account, plus negative knowledge from in-flight refusals.
// ---------------------------------------------------------------------------

const ACCOUNTS_MODELS_FILE = "accounts-models.json";
const ACCOUNTS_MODELS_LOCK_FILE = "accounts-models.json.lock";

/** Same lifetime as the merged provider model cache: six hours. */
export const ACCOUNT_MODELS_TTL_MS = 6 * 60 * 60 * 1000;

/**
 * Shared probe claim, backoff, and spacing constants (§2.3 п.21, ревизия 43,
 * PLUG-663).
 */
export const MODEL_PROBE_BACKOFF_BASE_MS = 30 * 60 * 1000;
export const MODEL_PROBE_BACKOFF_MAX_MS = ACCOUNT_MODELS_TTL_MS;
export const MODEL_PROBE_IN_FLIGHT_TTL_MS = 60_000;
export const LICENSE_PROBE_MIN_INTERVAL_MS = 5 * 60 * 1000;
export const COOLDOWN_LIFT_PROBE_MIN_INTERVAL_MS = 60_000;
export const GLOBAL_PROBE_SPACING_MS = 60_000;
export const COLD_PROBE_SPACING_MS = 1_500;
export const ACCOUNT_MODELS_LOCK_TIMEOUT_MS = 500;
export const ACCOUNT_MODELS_LOCK_STALE_MS = 15_000;

/**
 * Consecutive unrecognized `agy models` probe failure thresholds
 * (§2.3 п.1, ревизия 35, PLUG-613): alert once per 24h when at least 3
 * consecutive failures span at least 30 minutes — never parks the account.
 */
export const PROBE_FAILURE_ALERT_COUNT = 3;
export const PROBE_FAILURE_ALERT_MIN_MS = 30 * 60 * 1000;
export const PROBE_FAILURE_ALERT_INTERVAL_MS = 24 * 60 * 60 * 1000;

export interface AccountProbeFailure {
  count: number;
  sinceMs: number;
  loggedAtMs?: number;
}

export type AccountProbeOutcome =
  | "in-flight"
  | "ok"
  | "validation-required"
  | "tos-disabled"
  | "unrecognized";

export interface AccountProbeState {
  lastAttemptAtMs: number;
  lastLicenseAttemptAtMs?: number;
  consecutiveFailures: number;
  nextEligibleAtMs: number;
  lastOutcome?: AccountProbeOutcome;
  observedParked?: boolean;
}

export interface AccountModelRecord {
  /** What `agy models` printed for this account. */
  raw: { id: string; displayName: string }[];
  /** Model families (effort suffix stripped) the account offers. */
  families: string[];
  /** family -> atMs of the latest in-flight refusal; fresh marks exclude. */
  unsupported: Record<string, number>;
  /** When the record was last (re)written. */
  atMs: number;
  /** Consecutive unrecognized `agy models` probe failure streak (§2.3 п.1). */
  probeFailure?: AccountProbeFailure;
  /** Cross-process `agy models` probe claim/backoff state (§2.3 п.21). */
  probeState?: AccountProbeState;
}

export type ProbeClaimKind = "normal" | "license" | "cooldown-lift";

export interface ProbeClaimOptions {
  kind?: ProbeClaimKind;
  urgent?: boolean;
  spacingMs?: number;
  nowMs?: number;
}

export interface ProbeClaimSnapshot {
  hadRecord: boolean;
  previousProbeState: AccountProbeState | undefined;
  previousLastGlobalProbeAtMs: number | undefined;
  claimedAtMs: number;
}

export type ProbeClaimResult =
  | { claimed: true; snapshot: ProbeClaimSnapshot }
  | {
      claimed: false;
      reason:
        | "lock-busy"
        | "in-flight"
        | "fresh"
        | "backoff"
        | "throttle"
        | "spacing";
      retryAfterMs?: number;
    };

const VALID_PROBE_OUTCOMES = new Set<AccountProbeOutcome>([
  "in-flight",
  "ok",
  "validation-required",
  "tos-disabled",
  "unrecognized",
]);

function parseProbeFailure(raw: unknown): AccountProbeFailure | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const rec = raw as Record<string, unknown>;
  if (
    typeof rec.count !== "number" ||
    !Number.isInteger(rec.count) ||
    rec.count < 1 ||
    typeof rec.sinceMs !== "number" ||
    !Number.isFinite(rec.sinceMs) ||
    rec.sinceMs <= 0
  ) {
    return undefined;
  }
  if (rec.loggedAtMs !== undefined) {
    if (
      typeof rec.loggedAtMs !== "number" ||
      !Number.isFinite(rec.loggedAtMs) ||
      rec.loggedAtMs <= 0
    ) {
      return undefined;
    }
    return { count: rec.count, sinceMs: rec.sinceMs, loggedAtMs: rec.loggedAtMs };
  }
  return { count: rec.count, sinceMs: rec.sinceMs };
}

function parseProbeState(raw: unknown): AccountProbeState | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const rec = raw as Record<string, unknown>;
  if (
    typeof rec.lastAttemptAtMs !== "number" ||
    !Number.isFinite(rec.lastAttemptAtMs) ||
    rec.lastAttemptAtMs < 0 ||
    typeof rec.consecutiveFailures !== "number" ||
    !Number.isInteger(rec.consecutiveFailures) ||
    rec.consecutiveFailures < 0 ||
    typeof rec.nextEligibleAtMs !== "number" ||
    !Number.isFinite(rec.nextEligibleAtMs) ||
    rec.nextEligibleAtMs < 0
  ) {
    return undefined;
  }
  let lastLicenseAttemptAtMs: number | undefined;
  if (rec.lastLicenseAttemptAtMs !== undefined) {
    if (
      typeof rec.lastLicenseAttemptAtMs !== "number" ||
      !Number.isFinite(rec.lastLicenseAttemptAtMs) ||
      rec.lastLicenseAttemptAtMs < 0
    ) {
      return undefined;
    }
    lastLicenseAttemptAtMs = rec.lastLicenseAttemptAtMs;
  }
  let lastOutcome: AccountProbeOutcome | undefined;
  if (rec.lastOutcome !== undefined) {
    if (
      typeof rec.lastOutcome !== "string" ||
      !VALID_PROBE_OUTCOMES.has(rec.lastOutcome as AccountProbeOutcome)
    ) {
      return undefined;
    }
    lastOutcome = rec.lastOutcome as AccountProbeOutcome;
  }
  let observedParked: boolean | undefined;
  if (rec.observedParked !== undefined) {
    if (typeof rec.observedParked !== "boolean") {
      return undefined;
    }
    observedParked = rec.observedParked;
  }
  return {
    lastAttemptAtMs: rec.lastAttemptAtMs,
    ...(lastLicenseAttemptAtMs !== undefined ? { lastLicenseAttemptAtMs } : {}),
    consecutiveFailures: rec.consecutiveFailures,
    nextEligibleAtMs: rec.nextEligibleAtMs,
    ...(lastOutcome !== undefined ? { lastOutcome } : {}),
    ...(observedParked !== undefined ? { observedParked } : {}),
  };
}

function parseLastGlobalProbeAtMs(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) {
    return raw;
  }
  return undefined;
}

/** Clock-skew guard (§2.3 п.21): future `lastAttemptAtMs` does not act. */
function effectiveLastAttemptAtMs(
  ps: AccountProbeState | undefined,
  nowMs: number,
): number {
  if (
    ps !== undefined &&
    ps.lastAttemptAtMs > 0 &&
    ps.lastAttemptAtMs <= nowMs
  ) {
    return ps.lastAttemptAtMs;
  }
  return 0;
}

/** Clock-skew guard (§2.3 п.21): future `lastLicenseAttemptAtMs` does not act. */
function effectiveLastLicenseAttemptAtMs(
  ps: AccountProbeState | undefined,
  nowMs: number,
): number {
  if (
    ps?.lastLicenseAttemptAtMs !== undefined &&
    ps.lastLicenseAttemptAtMs > 0 &&
    ps.lastLicenseAttemptAtMs <= nowMs
  ) {
    return ps.lastLicenseAttemptAtMs;
  }
  return 0;
}

/** Clock-skew guard (§2.3 п.21): `nextEligibleAtMs > now + 6h` does not act. */
function effectiveNextEligibleAtMs(
  ps: AccountProbeState | undefined,
  nowMs: number,
): number | undefined {
  if (ps === undefined) {
    return undefined;
  }
  if (ps.nextEligibleAtMs > nowMs + ACCOUNT_MODELS_TTL_MS) {
    return undefined;
  }
  return ps.nextEligibleAtMs;
}

export function isProbeStateInFlight(
  ps: AccountProbeState | undefined,
  nowMs = Date.now(),
): boolean {
  if (ps?.lastOutcome !== "in-flight") {
    return false;
  }
  const attempt = effectiveLastAttemptAtMs(ps, nowMs);
  return attempt > 0 && nowMs - attempt < MODEL_PROBE_IN_FLIGHT_TTL_MS;
}

export function isProbeStateBackedOff(
  ps: AccountProbeState | undefined,
  nowMs = Date.now(),
): boolean {
  const next = effectiveNextEligibleAtMs(ps, nowMs);
  return next !== undefined && next > 0 && nowMs < next;
}

export type AccountModelCatalog = Record<string, AccountModelRecord>;

export type AccountModelState = "supports" | "unsupported" | "unknown";

const MODEL_EFFORT_SUFFIX =
  /-(none|low|medium|high|xhigh|ultra|ultracode|max)$/u;

/** The family a model id belongs to: the id minus an effort suffix (§8). */
export function modelFamilyOf(model: string): string {
  const base = model.replace(MODEL_EFFORT_SUFFIX, "");
  return base.length > 0 ? base : model;
}

// ---------------------------------------------------------------------------
// Inter-process lock for accounts-models.json (§2.3 п.21, ревизия 43).
// ---------------------------------------------------------------------------

let accountModelsWarnLogger: ((msg: string) => void) | null = null;

export function setAccountModelsWarnLogger(
  logger: ((msg: string) => void) | null,
): void {
  accountModelsWarnLogger = logger;
}

const modelsLockWaitCell = new Int32Array(new SharedArrayBuffer(4));

interface LockFilePayload {
  pid?: unknown;
  atMs?: unknown;
  token?: unknown;
}

function readLockPayload(path: string): LockFilePayload | null {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as LockFilePayload;
    }
  } catch {
    // Empty, half-written, or corrupt lock file.
  }
  return null;
}

function isLockPayloadFresh(
  payload: LockFilePayload | null,
  mtimeMs: number,
  nowMs: number,
): boolean {
  if (
    payload !== null &&
    typeof payload.atMs === "number" &&
    Number.isFinite(payload.atMs) &&
    payload.atMs > 0
  ) {
    if (payload.atMs > nowMs) {
      return true;
    }
    return nowMs - payload.atMs <= ACCOUNT_MODELS_LOCK_STALE_MS;
  }
  return nowMs - mtimeMs <= ACCOUNT_MODELS_LOCK_STALE_MS;
}

function lockOwnedBy(lockPath: string, token: string): boolean {
  const payload = readLockPayload(lockPath);
  return payload !== null && payload.token === token;
}

function releaseAccountModelsLock(lockPath: string, token: string): void {
  const relPath = `${lockPath}.rel.${process.pid}.${randomBytes(8).toString("hex")}`;
  try {
    renameSync(lockPath, relPath);
  } catch {
    return;
  }
  const payload = readLockPayload(relPath);
  if (payload !== null && payload.token === token) {
    try {
      unlinkSync(relPath);
    } catch {}
    return;
  }
  // Not our lock — restore it before removing the temporary name.
  try {
    linkSync(relPath, lockPath);
  } catch {}
  try {
    unlinkSync(relPath);
  } catch {}
}

function acquireAccountModelsLock(
  lockPath: string,
): { acquired: true; token: string } | { acquired: false } {
  const deadline = Date.now() + ACCOUNT_MODELS_LOCK_TIMEOUT_MS;
  for (;;) {
    const token = randomBytes(16).toString("hex");
    let fd: number | null = null;
    try {
      fd = openSync(lockPath, "wx", 0o600);
      const body = `${JSON.stringify({ pid: process.pid, atMs: Date.now(), token })}\n`;
      writeSync(fd, body, undefined, "utf8");
      closeSync(fd);
      fd = null;
      return { acquired: true, token };
    } catch (error) {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {}
        releaseAccountModelsLock(lockPath, token);
      }
      const code =
        error !== null && typeof error === "object" && "code" in error
          ? (error as { code?: unknown }).code
          : undefined;
      if (code !== "EEXIST") {
        return { acquired: false };
      }
    }

    // Lock exists — check whether it is stale (> 15s) and safely steal it.
    let stoleStale = false;
    try {
      const stat = statSync(lockPath);
      const payload = readLockPayload(lockPath);
      const now = Date.now();
      if (!isLockPayloadFresh(payload, stat.mtimeMs, now)) {
        const observedToken =
          payload !== null &&
          typeof payload.token === "string" &&
          payload.token.length > 0
            ? payload.token
            : null;
        const stolenPath = `${lockPath}.stale.${process.pid}.${randomBytes(8).toString("hex")}`;
        try {
          renameSync(lockPath, stolenPath);
          let isTarget = false;
          try {
            const stolenStat = statSync(stolenPath);
            const stolenPayload = readLockPayload(stolenPath);
            if (observedToken !== null) {
              isTarget =
                stolenPayload !== null && stolenPayload.token === observedToken;
            } else {
              isTarget = !isLockPayloadFresh(
                stolenPayload,
                stolenStat.mtimeMs,
                Date.now(),
              );
            }
          } catch {
            isTarget = false;
          }
          if (isTarget) {
            try {
              unlinkSync(stolenPath);
            } catch {}
            stoleStale = true;
          } else {
            // Another process replaced the stale lock with a live one — restore it.
            try {
              linkSync(stolenPath, lockPath);
            } catch {}
            try {
              unlinkSync(stolenPath);
            } catch {}
          }
        } catch {
          // ENOENT: another process already stole or released it.
          stoleStale = true;
        }
      }
    } catch {
      // Lock vanished between EEXIST and stat — retry immediately.
      stoleStale = true;
    }

    if (stoleStale) {
      if (Date.now() <= deadline) {
        continue;
      }
      return { acquired: false };
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return { acquired: false };
    }
    const waitMs = Math.min(remaining, 10 + Math.floor(Math.random() * 31));
    Atomics.wait(modelsLockWaitCell, 0, 0, waitMs);
  }
}

interface RawAccountModelsDoc {
  accounts: Record<string, Record<string, unknown>>;
  lastGlobalProbeAtMs?: number;
}

function readRawAccountModelsDoc(path: string): RawAccountModelsDoc {
  const parsed = readJsonFile<Record<string, unknown>>(path);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { accounts: {} };
  }
  const accounts: Record<string, Record<string, unknown>> = {};
  const rawAccounts = parsed.accounts;
  if (
    rawAccounts !== null &&
    typeof rawAccounts === "object" &&
    !Array.isArray(rawAccounts)
  ) {
    for (const [label, rec] of Object.entries(
      rawAccounts as Record<string, unknown>,
    )) {
      if (rec !== null && typeof rec === "object" && !Array.isArray(rec)) {
        setOwn(accounts, label, { ...(rec as Record<string, unknown>) });
      }
    }
  }
  const lastGlobalProbeAtMs = parseLastGlobalProbeAtMs(
    parsed.lastGlobalProbeAtMs,
  );
  return {
    accounts,
    ...(lastGlobalProbeAtMs !== undefined ? { lastGlobalProbeAtMs } : {}),
  };
}

function serializeAccountModelsDoc(
  doc: RawAccountModelsDoc,
): Record<string, unknown> {
  return {
    accounts: doc.accounts,
    ...(doc.lastGlobalProbeAtMs !== undefined
      ? { lastGlobalProbeAtMs: doc.lastGlobalProbeAtMs }
      : {}),
  };
}

function withAccountModelsWrite<T>(
  dataDir: string,
  options: { requireLock: boolean; onWarn?: (msg: string) => void },
  mutate: (doc: RawAccountModelsDoc) => { write: boolean; result: T },
): { ok: true; result: T } | { ok: false } {
  const modelsPath = join(dataDir, ACCOUNTS_MODELS_FILE);
  const lockPath = join(dataDir, ACCOUNTS_MODELS_LOCK_FILE);

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const lock = acquireAccountModelsLock(lockPath);
    if (!lock.acquired) {
      if (options.requireLock) {
        return { ok: false };
      }
      const warn = options.onWarn ?? accountModelsWarnLogger;
      warn?.(
        `accounts-models.json lock busy after ${ACCOUNT_MODELS_LOCK_TIMEOUT_MS}ms; writing without lock`,
      );
      const doc = readRawAccountModelsDoc(modelsPath);
      const { write, result } = mutate(doc);
      if (write) {
        try {
          writeJsonAtomic(modelsPath, serializeAccountModelsDoc(doc));
        } catch {
          // Instance-local file: a write failure must never take the bridge down.
        }
      }
      return { ok: true, result };
    }

    let retry = false;
    try {
      const doc = readRawAccountModelsDoc(modelsPath);
      const { write, result } = mutate(doc);
      if (!write) {
        return { ok: true, result };
      }
      // §2.3 п.21: verify we still own the lock right before writing.
      if (!lockOwnedBy(lockPath, lock.token)) {
        retry = true;
      } else {
        try {
          writeJsonAtomic(modelsPath, serializeAccountModelsDoc(doc));
        } catch {
          if (options.requireLock) {
            return { ok: false };
          }
        }
        return { ok: true, result };
      }
    } finally {
      releaseAccountModelsLock(lockPath, lock.token);
    }
    if (!retry) {
      break;
    }
  }
  if (!options.requireLock) {
    const warn = options.onWarn ?? accountModelsWarnLogger;
    warn?.(
      `accounts-models.json lock lost before write; writing without lock`,
    );
    const doc = readRawAccountModelsDoc(modelsPath);
    const { write, result } = mutate(doc);
    if (write) {
      try {
        writeJsonAtomic(modelsPath, serializeAccountModelsDoc(doc));
      } catch {}
    }
    return { ok: true, result };
  }
  return { ok: false };
}

function baseModelRecord(
  previous: Record<string, unknown> | undefined,
): {
  raw: { id: string; displayName: string }[];
  families: string[];
  unsupported: Record<string, number>;
  atMs: number;
  probeFailure?: AccountProbeFailure;
  probeState?: AccountProbeState;
} {
  const raw = Array.isArray(previous?.raw)
    ? (previous.raw as unknown[])
        .filter(
          (e): e is { id: string; displayName?: unknown } =>
            typeof e === "object" &&
            e !== null &&
            typeof (e as { id?: unknown }).id === "string",
        )
        .map((e) => ({
          id: e.id,
          displayName:
            typeof e.displayName === "string" ? e.displayName : e.id,
        }))
    : [];
  const families = Array.isArray(previous?.families)
    ? (previous.families as unknown[]).filter(
        (f): f is string => typeof f === "string",
      )
    : [];
  const unsupported: Record<string, number> = {};
  if (
    previous?.unsupported !== null &&
    typeof previous?.unsupported === "object" &&
    !Array.isArray(previous?.unsupported)
  ) {
    for (const [k, v] of Object.entries(
      previous.unsupported as Record<string, unknown>,
    )) {
      if (typeof v === "number" && Number.isFinite(v)) {
        setOwn(unsupported, k, v);
      }
    }
  }
  const atMs =
    typeof previous?.atMs === "number" && Number.isFinite(previous.atMs)
      ? previous.atMs
      : 0;
  const probeFailure = parseProbeFailure(previous?.probeFailure);
  const probeState = parseProbeState(previous?.probeState);
  return {
    raw,
    families,
    unsupported,
    atMs,
    ...(probeFailure !== undefined ? { probeFailure } : {}),
    ...(probeState !== undefined ? { probeState } : {}),
  };
}

/**
 * Effective `lastGlobalProbeAtMs` from `accounts-models.json` (§2.3 п.21).
 * Absent, malformed, or future timestamps return 0 (do not act).
 */
export function getLastGlobalProbeAtMs(
  dataDir: string,
  nowMs = Date.now(),
): number {
  const parsed = readJsonFile<Record<string, unknown>>(
    join(dataDir, ACCOUNTS_MODELS_FILE),
  );
  const raw = parseLastGlobalProbeAtMs(parsed?.lastGlobalProbeAtMs);
  if (raw !== undefined && raw > 0 && raw <= nowMs) {
    return raw;
  }
  return 0;
}

/**
 * Per-account model records keyed by label. A record older than the
 * six-hour TTL is STILL returned (§2.3 п.1): it stays valid for selection
 * until a successful poll replaces it — callers that schedule refreshes
 * compare `atMs` themselves. Unsupported marks past the TTL are pruned;
 * each mark has its own lifetime (see accountModelState).
 */
export function loadAccountModels(dataDir: string): AccountModelCatalog {
  const parsed =
    readJsonFile<{ accounts?: Record<string, Record<string, unknown>> }>(
      join(dataDir, ACCOUNTS_MODELS_FILE),
    )?.accounts ?? {};
  const now = Date.now();
  const out: AccountModelCatalog = {};
  for (const [label, rec] of Object.entries(parsed)) {
    if (
      rec === null ||
      typeof rec !== "object" ||
      !Array.isArray(rec.raw) ||
      !Array.isArray(rec.families) ||
      typeof rec.atMs !== "number"
    ) {
      continue;
    }
    const unsupported: Record<string, number> = {};
    for (const [family, atMs] of Object.entries(
      (rec.unsupported as Record<string, unknown>) ?? {},
    )) {
      if (typeof atMs === "number" && now - atMs <= ACCOUNT_MODELS_TTL_MS) {
        setOwn(unsupported, family, atMs);
      }
    }
    const probeFailure = parseProbeFailure(rec.probeFailure);
    const probeState = parseProbeState(rec.probeState);
    setOwn(out, label, {
      raw: (rec.raw as unknown[])
        .filter(
          (e): e is { id: string; displayName?: unknown } =>
            typeof e === "object" &&
            e !== null &&
            typeof (e as { id?: unknown }).id === "string",
        )
        .map((e) => ({
          id: e.id,
          displayName:
            typeof e.displayName === "string" ? e.displayName : e.id,
        })),
      families: (rec.families as unknown[]).filter(
        (f): f is string => typeof f === "string",
      ),
      unsupported,
      atMs: rec.atMs,
      ...(probeFailure !== undefined ? { probeFailure } : {}),
      ...(probeState !== undefined ? { probeState } : {}),
    });
  }
  return out;
}

/**
 * Atomically claim an `agy models` probe for `label` BEFORE `spawn` under
 * `accounts-models.json.lock` (§2.3 п.21, ревизия 43). Fail-closed: if the
 * lock cannot be acquired or a filesystem error occurs, returns
 * `{ claimed: false, reason: "lock-busy" }` and `agy models` must not run.
 */
export function tryClaimAccountModelProbe(
  dataDir: string,
  label: string,
  options: ProbeClaimOptions = {},
): ProbeClaimResult {
  const now = options.nowMs ?? Date.now();
  const kind: ProbeClaimKind = options.kind ?? "normal";
  const urgent =
    options.urgent === true || kind === "license" || kind === "cooldown-lift";
  const spacingMs =
    options.spacingMs !== undefined
      ? options.spacingMs
      : urgent
        ? COLD_PROBE_SPACING_MS
        : GLOBAL_PROBE_SPACING_MS;

  const outcome = withAccountModelsWrite<ProbeClaimResult>(
    dataDir,
    { requireLock: true },
    (doc) => {
      const prevRaw = Object.hasOwn(doc.accounts, label)
        ? doc.accounts[label]
        : undefined;
      const base = baseModelRecord(prevRaw);
      const ps = base.probeState;

      // 1. In-flight check (all kinds): refuse if another probe is active < 60s.
      const lastAttempt = effectiveLastAttemptAtMs(ps, now);
      if (
        ps?.lastOutcome === "in-flight" &&
        lastAttempt > 0 &&
        now - lastAttempt < MODEL_PROBE_IN_FLIGHT_TTL_MS
      ) {
        return {
          write: false,
          result: {
            claimed: false,
            reason: "in-flight",
            retryAfterMs: MODEL_PROBE_IN_FLIGHT_TTL_MS - (now - lastAttempt),
          },
        };
      }

      // 2. Fresh catalog check.
      const explicitReset = ps !== undefined && ps.nextEligibleAtMs === 0;
      const hasRaw = base.raw.length > 0 && base.atMs > 0;
      if (kind === "normal") {
        if (
          hasRaw &&
          now - base.atMs <= ACCOUNT_MODELS_TTL_MS &&
          !explicitReset
        ) {
          return {
            write: false,
            result: { claimed: false, reason: "fresh" },
          };
        }
      } else if (kind === "cooldown-lift") {
        if (
          hasRaw &&
          now - base.atMs < COOLDOWN_LIFT_PROBE_MIN_INTERVAL_MS
        ) {
          return {
            write: false,
            result: { claimed: false, reason: "fresh" },
          };
        }
      }

      // 3. Backoff check (`now < nextEligibleAtMs`).
      const nextEligible = effectiveNextEligibleAtMs(ps, now);
      if (kind === "normal") {
        if (nextEligible !== undefined && nextEligible > 0 && now < nextEligible) {
          return {
            write: false,
            result: {
              claimed: false,
              reason: "backoff",
              retryAfterMs: nextEligible - now,
            },
          };
        }
      } else {
        // license & cooldown-lift: refuse only when held on validation-required / tos-disabled.
        if (
          (ps?.lastOutcome === "validation-required" ||
            ps?.lastOutcome === "tos-disabled") &&
          nextEligible !== undefined &&
          nextEligible > 0 &&
          now < nextEligible
        ) {
          return {
            write: false,
            result: {
              claimed: false,
              reason: "backoff",
              retryAfterMs: nextEligible - now,
            },
          };
        }
      }

      // 4. Kind-specific own throttle.
      if (kind === "license") {
        const lastLicense = effectiveLastLicenseAttemptAtMs(ps, now);
        if (
          lastLicense > 0 &&
          now - lastLicense < LICENSE_PROBE_MIN_INTERVAL_MS
        ) {
          return {
            write: false,
            result: {
              claimed: false,
              reason: "throttle",
              retryAfterMs: LICENSE_PROBE_MIN_INTERVAL_MS - (now - lastLicense),
            },
          };
        }
      } else if (kind === "cooldown-lift") {
        if (
          lastAttempt > 0 &&
          now - lastAttempt < COOLDOWN_LIFT_PROBE_MIN_INTERVAL_MS
        ) {
          return {
            write: false,
            result: {
              claimed: false,
              reason: "throttle",
              retryAfterMs:
                COOLDOWN_LIFT_PROBE_MIN_INTERVAL_MS - (now - lastAttempt),
            },
          };
        }
      }

      // 5. Global spacing from `lastGlobalProbeAtMs`.
      const lastGlobal =
        doc.lastGlobalProbeAtMs !== undefined &&
        doc.lastGlobalProbeAtMs > 0 &&
        doc.lastGlobalProbeAtMs <= now
          ? doc.lastGlobalProbeAtMs
          : 0;
      if (spacingMs > 0 && lastGlobal > 0 && now - lastGlobal < spacingMs) {
        return {
          write: false,
          result: {
            claimed: false,
            reason: "spacing",
            retryAfterMs: spacingMs - (now - lastGlobal),
          },
        };
      }

      // Claim granted: persist in-flight state BEFORE spawn.
      const snapshot: ProbeClaimSnapshot = {
        hadRecord: prevRaw !== undefined,
        previousProbeState: ps !== undefined ? { ...ps } : undefined,
        previousLastGlobalProbeAtMs: doc.lastGlobalProbeAtMs,
        claimedAtMs: now,
      };
      const prevNext =
        nextEligible !== undefined && nextEligible > 0 ? nextEligible : 0;
      const nextProbeState: AccountProbeState = {
        lastAttemptAtMs: now,
        ...(kind === "license"
          ? { lastLicenseAttemptAtMs: now }
          : ps?.lastLicenseAttemptAtMs !== undefined
            ? { lastLicenseAttemptAtMs: ps.lastLicenseAttemptAtMs }
            : {}),
        consecutiveFailures: ps?.consecutiveFailures ?? 0,
        nextEligibleAtMs: Math.max(prevNext, now + MODEL_PROBE_BACKOFF_BASE_MS),
        lastOutcome: "in-flight",
        ...(ps?.observedParked !== undefined
          ? { observedParked: ps.observedParked }
          : {}),
      };
      setOwn(doc.accounts, label, {
        ...base,
        probeState: nextProbeState,
      });
      doc.lastGlobalProbeAtMs = now;
      return {
        write: true,
        result: { claimed: true, snapshot },
      };
    },
  );

  if (!outcome.ok) {
    return { claimed: false, reason: "lock-busy" };
  }
  return outcome.result;
}

/**
 * Roll back an `in-flight` claim when `resolveInstall` turns out unavailable
 * or broken before `spawn` (§2.3 п.21). Only touches the file when the
 * recorded `in-flight` claim still matches `snapshot.claimedAtMs`.
 */
export function rollbackAccountModelProbeClaim(
  dataDir: string,
  label: string,
  snapshot: ProbeClaimSnapshot,
  onWarn?: (msg: string) => void,
): void {
  withAccountModelsWrite<void>(
    dataDir,
    { requireLock: false, onWarn },
    (doc) => {
      const prevRaw = Object.hasOwn(doc.accounts, label)
        ? doc.accounts[label]
        : undefined;
      if (prevRaw === undefined) {
        return { write: false, result: undefined };
      }
      const base = baseModelRecord(prevRaw);
      const curPs = base.probeState;
      if (
        curPs?.lastOutcome !== "in-flight" ||
        curPs.lastAttemptAtMs !== snapshot.claimedAtMs
      ) {
        return { write: false, result: undefined };
      }
      if (snapshot.previousProbeState !== undefined) {
        setOwn(doc.accounts, label, {
          ...base,
          probeState: { ...snapshot.previousProbeState },
        });
      } else if (
        !snapshot.hadRecord &&
        base.raw.length === 0 &&
        base.families.length === 0 &&
        Object.keys(base.unsupported).length === 0 &&
        base.atMs === 0 &&
        base.probeFailure === undefined
      ) {
        delete doc.accounts[label];
      } else {
        const { probeState: _removed, ...rest } = base;
        setOwn(doc.accounts, label, rest);
      }
      if (doc.lastGlobalProbeAtMs === snapshot.claimedAtMs) {
        if (snapshot.previousLastGlobalProbeAtMs !== undefined) {
          doc.lastGlobalProbeAtMs = snapshot.previousLastGlobalProbeAtMs;
        } else {
          delete doc.lastGlobalProbeAtMs;
        }
      }
      return { write: true, result: undefined };
    },
  );
}

/**
 * Atomically record a successful `agy models` probe outcome (§2.3 п.21):
 * updates `raw`/`families`/`atMs`, unions `unsupported`, clears `probeFailure`,
 * resets `consecutiveFailures` to 0, sets `lastOutcome: "ok"`, and sets
 * `nextEligibleAtMs = now + 6h`.
 */
export function recordAccountModelProbeSuccess(
  dataDir: string,
  label: string,
  raw: { id: string; displayName: string }[],
  nowMs = Date.now(),
  onWarn?: (msg: string) => void,
): void {
  withAccountModelsWrite<void>(
    dataDir,
    { requireLock: false, onWarn },
    (doc) => {
      const prevRaw = Object.hasOwn(doc.accounts, label)
        ? doc.accounts[label]
        : undefined;
      const base = baseModelRecord(prevRaw);
      const prevPs = base.probeState;
      const nextProbeState: AccountProbeState = {
        lastAttemptAtMs:
          prevPs !== undefined && prevPs.lastAttemptAtMs > 0
            ? prevPs.lastAttemptAtMs
            : nowMs,
        ...(prevPs?.lastLicenseAttemptAtMs !== undefined
          ? { lastLicenseAttemptAtMs: prevPs.lastLicenseAttemptAtMs }
          : {}),
        consecutiveFailures: 0,
        nextEligibleAtMs: nowMs + ACCOUNT_MODELS_TTL_MS,
        lastOutcome: "ok",
        ...(prevPs?.observedParked !== undefined
          ? { observedParked: prevPs.observedParked }
          : {}),
      };
      setOwn(doc.accounts, label, {
        raw,
        families: [...new Set(raw.map((e) => modelFamilyOf(e.id)))],
        unsupported: { ...base.unsupported },
        atMs: nowMs,
        probeState: nextProbeState,
      });
      return { write: true, result: undefined };
    },
  );
}

/**
 * Atomically record an unrecognized `agy models` probe failure (§2.3 пп. 1, 21):
 * increments `probeState.consecutiveFailures`, sets exponential backoff
 * (`30m → 1h → 2h → 4h → 6h`), and updates the `probeFailure` alert streak
 * in ONE locked write.
 */
export function recordAccountModelProbeUnrecognizedFailure(
  dataDir: string,
  label: string,
  nowMs = Date.now(),
  onWarn?: (msg: string) => void,
): { failure: AccountProbeFailure; shouldAlert: boolean } {
  const outcome = withAccountModelsWrite<{
    failure: AccountProbeFailure;
    shouldAlert: boolean;
  }>(dataDir, { requireLock: false, onWarn }, (doc) => {
    const prevRaw = Object.hasOwn(doc.accounts, label)
      ? doc.accounts[label]
      : undefined;
    const base = baseModelRecord(prevRaw);
    const prevPs = base.probeState;
    const nextConsecutive = (prevPs?.consecutiveFailures ?? 0) + 1;
    const backoffMs = Math.min(
      MODEL_PROBE_BACKOFF_MAX_MS,
      MODEL_PROBE_BACKOFF_BASE_MS * Math.pow(2, nextConsecutive - 1),
    );
    const nextProbeState: AccountProbeState = {
      lastAttemptAtMs:
        prevPs !== undefined && prevPs.lastAttemptAtMs > 0
          ? prevPs.lastAttemptAtMs
          : nowMs,
      ...(prevPs?.lastLicenseAttemptAtMs !== undefined
        ? { lastLicenseAttemptAtMs: prevPs.lastLicenseAttemptAtMs }
        : {}),
      consecutiveFailures: nextConsecutive,
      nextEligibleAtMs: nowMs + backoffMs,
      lastOutcome: "unrecognized",
      ...(prevPs?.observedParked !== undefined
        ? { observedParked: prevPs.observedParked }
        : {}),
    };

    const prevFailure = base.probeFailure;
    const count = (prevFailure?.count ?? 0) + 1;
    const sinceMs = prevFailure?.sinceMs ?? nowMs;
    let loggedAtMs = prevFailure?.loggedAtMs;
    const shouldAlert =
      count >= PROBE_FAILURE_ALERT_COUNT &&
      nowMs - sinceMs >= PROBE_FAILURE_ALERT_MIN_MS &&
      (loggedAtMs === undefined ||
        nowMs - loggedAtMs >= PROBE_FAILURE_ALERT_INTERVAL_MS);
    if (shouldAlert) {
      loggedAtMs = nowMs;
    }
    const nextFailure: AccountProbeFailure = {
      count,
      sinceMs,
      ...(loggedAtMs !== undefined ? { loggedAtMs } : {}),
    };
    setOwn(doc.accounts, label, {
      raw: base.raw,
      families: base.families,
      unsupported: { ...base.unsupported },
      atMs: base.atMs,
      probeFailure: nextFailure,
      probeState: nextProbeState,
    });
    return {
      write: true,
      result: { failure: nextFailure, shouldAlert },
    };
  });
  return outcome.ok
    ? outcome.result
    : { failure: { count: 1, sinceMs: nowMs }, shouldAlert: false };
}

/**
 * Atomically record an explicit refusal (`validation-required` / `tos-disabled`)
 * whose parking was held back by `PROBE_PARK_LIMIT` or `checkIneligibleBreaker`
 * (§2.3 п.21): immediately sets `nextEligibleAtMs = now + 6h`, increments
 * `consecutiveFailures`, sets `lastOutcome = cause`, leaves `probeFailure`
 * unchanged.
 */
export function recordAccountModelProbeHeldRefusal(
  dataDir: string,
  label: string,
  cause: "validation-required" | "tos-disabled",
  nowMs = Date.now(),
  onWarn?: (msg: string) => void,
): void {
  withAccountModelsWrite<void>(
    dataDir,
    { requireLock: false, onWarn },
    (doc) => {
      const prevRaw = Object.hasOwn(doc.accounts, label)
        ? doc.accounts[label]
        : undefined;
      const base = baseModelRecord(prevRaw);
      const prevPs = base.probeState;
      const nextProbeState: AccountProbeState = {
        lastAttemptAtMs:
          prevPs !== undefined && prevPs.lastAttemptAtMs > 0
            ? prevPs.lastAttemptAtMs
            : nowMs,
        ...(prevPs?.lastLicenseAttemptAtMs !== undefined
          ? { lastLicenseAttemptAtMs: prevPs.lastLicenseAttemptAtMs }
          : {}),
        consecutiveFailures: (prevPs?.consecutiveFailures ?? 0) + 1,
        nextEligibleAtMs: nowMs + ACCOUNT_MODELS_TTL_MS,
        lastOutcome: cause,
        ...(prevPs?.observedParked !== undefined
          ? { observedParked: prevPs.observedParked }
          : {}),
      };
      setOwn(doc.accounts, label, {
        ...base,
        probeState: nextProbeState,
      });
      return { write: true, result: undefined };
    },
  );
}

/**
 * Atomically record a refusal (`validation-required` / `tos-disabled`) where
 * the account was parked now or already parked (§2.3 п.21): resets
 * `consecutiveFailures` to 0, keeps `nextEligibleAtMs`, sets `lastOutcome`
 * and `observedParked: true`, removes `probeFailure`.
 */
export function recordAccountModelProbeParked(
  dataDir: string,
  label: string,
  cause: "validation-required" | "tos-disabled",
  nowMs = Date.now(),
  onWarn?: (msg: string) => void,
): void {
  withAccountModelsWrite<void>(
    dataDir,
    { requireLock: false, onWarn },
    (doc) => {
      const prevRaw = Object.hasOwn(doc.accounts, label)
        ? doc.accounts[label]
        : undefined;
      const base = baseModelRecord(prevRaw);
      const prevPs = base.probeState;
      const nextEligibleAtMs =
        prevPs !== undefined
          ? prevPs.nextEligibleAtMs
          : base.raw.length > 0 && base.atMs > 0
            ? base.atMs + ACCOUNT_MODELS_TTL_MS
            : 1;
      const nextProbeState: AccountProbeState = {
        lastAttemptAtMs:
          prevPs !== undefined && prevPs.lastAttemptAtMs > 0
            ? prevPs.lastAttemptAtMs
            : nowMs,
        ...(prevPs?.lastLicenseAttemptAtMs !== undefined
          ? { lastLicenseAttemptAtMs: prevPs.lastLicenseAttemptAtMs }
          : {}),
        consecutiveFailures: 0,
        nextEligibleAtMs,
        lastOutcome: cause,
        observedParked: true,
      };
      const { probeFailure: _removed, ...rest } = base;
      setOwn(doc.accounts, label, {
        ...rest,
        probeState: nextProbeState,
      });
      return { write: true, result: undefined };
    },
  );
}

/**
 * Stamp `probeState.observedParked = true` immediately on permanent parking
 * (§2.3 п.21). No-op if already stamped.
 */
export function markAccountObservedParked(
  dataDir: string,
  label: string,
  onWarn?: (msg: string) => void,
): void {
  const existing = loadAccountModels(dataDir);
  if (existing[label]?.probeState?.observedParked === true) {
    return;
  }
  withAccountModelsWrite<void>(
    dataDir,
    { requireLock: false, onWarn },
    (doc) => {
      const prevRaw = Object.hasOwn(doc.accounts, label)
        ? doc.accounts[label]
        : undefined;
      const base = baseModelRecord(prevRaw);
      const prevPs = base.probeState;
      if (prevPs?.observedParked === true) {
        return { write: false, result: undefined };
      }
      const nextProbeState: AccountProbeState =
        prevPs !== undefined
          ? { ...prevPs, observedParked: true }
          : {
              lastAttemptAtMs: 0,
              consecutiveFailures: 0,
              nextEligibleAtMs:
                base.raw.length > 0 && base.atMs > 0
                  ? base.atMs + ACCOUNT_MODELS_TTL_MS
                  : 1,
              observedParked: true,
            };
      setOwn(doc.accounts, label, {
        ...base,
        probeState: nextProbeState,
      });
      return { write: true, result: undefined };
    },
  );
}

/**
 * Reconcile `parkedReason` in the ledger against `probeState.observedParked`
 * (§2.3 п.21):
 * - parked without `observedParked` -> stamp `observedParked: true` once;
 * - `observedParked: true` with `parkedReason` cleared -> remove
 *   `observedParked`, reset `nextEligibleAtMs = 0` and `consecutiveFailures = 0`,
 *   and return the label so the caller can invalidate cache and queue a probe.
 * Does zero disk writes and takes no lock when nothing needs to change.
 */
export function syncObservedParkedAccounts(
  dataDir: string,
  ledger: AccountsLedger,
  accounts: AccountHome[],
  onWarn?: (msg: string) => void,
): { unparked: string[] } {
  const catalog = loadAccountModels(dataDir);
  const toMarkParked: string[] = [];
  const toUnpark: string[] = [];
  for (const account of accounts) {
    const label = account.label;
    const isParked = ledger.accounts[label]?.parkedReason !== undefined;
    const observed = catalog[label]?.probeState?.observedParked === true;
    if (isParked && !observed) {
      toMarkParked.push(label);
    } else if (!isParked && observed) {
      toUnpark.push(label);
    }
  }
  if (toMarkParked.length === 0 && toUnpark.length === 0) {
    return { unparked: [] };
  }
  const outcome = withAccountModelsWrite<string[]>(
    dataDir,
    { requireLock: false, onWarn },
    (doc) => {
      let mutated = false;
      const actuallyUnparked: string[] = [];
      for (const label of toMarkParked) {
        const prevRaw = Object.hasOwn(doc.accounts, label)
          ? doc.accounts[label]
          : undefined;
        const base = baseModelRecord(prevRaw);
        const prevPs = base.probeState;
        if (prevPs?.observedParked === true) {
          continue;
        }
        const nextProbeState: AccountProbeState =
          prevPs !== undefined
            ? { ...prevPs, observedParked: true }
            : {
                lastAttemptAtMs: 0,
                consecutiveFailures: 0,
                nextEligibleAtMs:
                  base.raw.length > 0 && base.atMs > 0
                    ? base.atMs + ACCOUNT_MODELS_TTL_MS
                    : 1,
                observedParked: true,
              };
        setOwn(doc.accounts, label, {
          ...base,
          probeState: nextProbeState,
        });
        mutated = true;
      }
      for (const label of toUnpark) {
        const prevRaw = Object.hasOwn(doc.accounts, label)
          ? doc.accounts[label]
          : undefined;
        const base = baseModelRecord(prevRaw);
        const prevPs = base.probeState;
        if (prevPs?.observedParked !== true) {
          continue;
        }
        const { observedParked: _removedParked, lastOutcome, ...restPs } =
          prevPs;
        const keepOutcome =
          lastOutcome === "in-flight" ||
          lastOutcome === "ok" ||
          lastOutcome === "unrecognized"
            ? lastOutcome
            : undefined;
        const nextProbeState: AccountProbeState = {
          ...restPs,
          consecutiveFailures: 0,
          nextEligibleAtMs: 0,
          ...(keepOutcome !== undefined ? { lastOutcome: keepOutcome } : {}),
        };
        setOwn(doc.accounts, label, {
          ...base,
          probeState: nextProbeState,
        });
        actuallyUnparked.push(label);
        mutated = true;
      }
      return { write: mutated, result: actuallyUnparked };
    },
  );
  return { unparked: outcome.ok ? outcome.result : [] };
}

/**
 * Merge-on-save a fresh poll for one account: raw/families/atMs are
 * authoritative for the label, while unsupported marks, probeFailure,
 * probeState, root lastGlobalProbeAtMs, and neighbor records survive (§2.3 п.21).
 */
export function saveAccountModelRecord(
  dataDir: string,
  label: string,
  raw: { id: string; displayName: string }[],
): void {
  withAccountModelsWrite<void>(dataDir, { requireLock: false }, (doc) => {
    const prevRaw = Object.hasOwn(doc.accounts, label)
      ? doc.accounts[label]
      : undefined;
    const base = baseModelRecord(prevRaw);
    setOwn(doc.accounts, label, {
      ...base,
      raw,
      families: [...new Set(raw.map((e) => modelFamilyOf(e.id)))],
      unsupported: { ...base.unsupported },
      atMs: Date.now(),
    });
    return { write: true, result: undefined };
  });
}

/**
 * An in-flight refusal says this account does not serve the family —
 * persist it so the next pick (this rotation included) skips the account
 * for that family. The mark survives later poll writes
 * (saveAccountModelRecord unions it), and a never-polled account gets a
 * raw-empty record that still reads as "unknown" for every other family.
 * Preserves probeFailure, probeState, lastGlobalProbeAtMs, and neighbor records.
 */
export function markAccountModelUnsupported(
  dataDir: string,
  label: string,
  family: string,
): void {
  withAccountModelsWrite<void>(dataDir, { requireLock: false }, (doc) => {
    const prevRaw = Object.hasOwn(doc.accounts, label)
      ? doc.accounts[label]
      : undefined;
    const base = baseModelRecord(prevRaw);
    const unsupported = { ...base.unsupported };
    setOwn(unsupported, family, Date.now());
    setOwn(doc.accounts, label, {
      ...base,
      unsupported,
      // A refusal is negative knowledge, not a fresh poll: re-stamping
      // Date.now() would validate a stale record for another TTL and
      // silence the refresh queue. A never-polled account gets atMs 0 —
      // stale on arrival, so the lazy probe still runs (§2.3 п.1).
      atMs: base.atMs,
    });
    return { write: true, result: undefined };
  });
}

/**
 * Record one unrecognized `agy models` probe failure in the instance-local
 * `accounts-models.json` (§2.3 п.1, ревизия 35, PLUG-613). Never parks the
 * account. Preserves probeState, lastGlobalProbeAtMs, and neighbor records.
 */
export function recordAccountProbeFailure(
  dataDir: string,
  label: string,
  nowMs = Date.now(),
): { failure: AccountProbeFailure; shouldAlert: boolean } {
  const outcome = withAccountModelsWrite<{
    failure: AccountProbeFailure;
    shouldAlert: boolean;
  }>(dataDir, { requireLock: false }, (doc) => {
    const prevRaw = Object.hasOwn(doc.accounts, label)
      ? doc.accounts[label]
      : undefined;
    const base = baseModelRecord(prevRaw);
    const prevFailure = base.probeFailure;
    const count = (prevFailure?.count ?? 0) + 1;
    const sinceMs = prevFailure?.sinceMs ?? nowMs;
    let loggedAtMs = prevFailure?.loggedAtMs;
    const shouldAlert =
      count >= PROBE_FAILURE_ALERT_COUNT &&
      nowMs - sinceMs >= PROBE_FAILURE_ALERT_MIN_MS &&
      (loggedAtMs === undefined ||
        nowMs - loggedAtMs >= PROBE_FAILURE_ALERT_INTERVAL_MS);
    if (shouldAlert) {
      loggedAtMs = nowMs;
    }
    const nextFailure: AccountProbeFailure = {
      count,
      sinceMs,
      ...(loggedAtMs !== undefined ? { loggedAtMs } : {}),
    };
    setOwn(doc.accounts, label, {
      ...base,
      probeFailure: nextFailure,
    });
    return { write: true, result: { failure: nextFailure, shouldAlert } };
  });
  return outcome.ok
    ? outcome.result
    : { failure: { count: 1, sinceMs: nowMs }, shouldAlert: false };
}

/**
 * Clear any recorded `probeFailure` streak for `label` (after a successful
 * probe or a probe-driven permanent parking). Preserves catalog entries,
 * probeState, lastGlobalProbeAtMs, and neighbor records.
 */
export function clearAccountProbeFailure(
  dataDir: string,
  label: string,
): void {
  const path = join(dataDir, ACCOUNTS_MODELS_FILE);
  const existing = readJsonFile<{ accounts?: Record<string, Record<string, unknown>> }>(path)?.accounts;
  const prev = existing && Object.hasOwn(existing, label) ? existing[label] : undefined;
  if (prev === undefined || !Object.hasOwn(prev, "probeFailure")) {
    return;
  }
  withAccountModelsWrite<void>(dataDir, { requireLock: false }, (doc) => {
    const prevRaw = Object.hasOwn(doc.accounts, label)
      ? doc.accounts[label]
      : undefined;
    if (prevRaw === undefined || !Object.hasOwn(prevRaw, "probeFailure")) {
      return { write: false, result: undefined };
    }
    const { probeFailure: _removed, ...rest } = prevRaw;
    setOwn(doc.accounts, label, rest);
    return { write: true, result: undefined };
  });
}

/**
 * An account's standing for a model family:
 * - "supports": a live catalog names the family and no fresh refusal mark
 *   contradicts it;
 * - "unsupported": a fresh unsupported mark, or the family is absent from
 *   a catalog that did answer (`raw` non-empty);
 * - "unknown": never polled, or the record carries refusal marks only.
 */
export function accountModelState(
  record: AccountModelRecord | undefined,
  family: string,
  nowMs: number,
): AccountModelState {
  if (record === undefined) {
    return "unknown";
  }
  const marked = Object.hasOwn(record.unsupported, family)
    ? record.unsupported[family]
    : undefined;
  if (typeof marked === "number" && nowMs - marked <= ACCOUNT_MODELS_TTL_MS) {
    return "unsupported";
  }
  if (record.families.includes(family)) {
    return "supports";
  }
  return record.raw.length > 0 ? "unsupported" : "unknown";
}

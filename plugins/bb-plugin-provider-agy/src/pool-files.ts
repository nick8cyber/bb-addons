import { randomUUID } from "node:crypto";
import {
  closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync,
  realpathSync, renameSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

export const SHARED_STATE_FILE = "accounts-state.json";
export const CONVERSATIONS_STATE_FILE = "conversations-state.json";
export const ACCOUNTS_OVERLAY_FILE = "accounts-overlay.json";
export const ACCOUNTS_USAGE_FILE = "accounts-usage.json";
export const ACCOUNTS_USAGE_META_FILE = "accounts-usage-meta.json";
export const ACCOUNTS_ROUTING_FILE = "accounts-routing.json";

type StateErrorCode = "BUSY" | "IO_ERROR" | "INVALID_STATE" | "INVALID_ARGUMENT" |
  "READ_ONLY" | "STALE_REVISION" | "ACCOUNT_NOT_FOUND" | "AGY_ACCOUNT_DISABLED";

/** Why a READ_ONLY refusal happened, so callers do not parse the message. */
export type ReadOnlyReason = "satellite" | "satellite-local-account";

export class PoolStateError extends Error {
  readonly code: StateErrorCode;
  readonly readOnlyReason?: ReadOnlyReason;

  constructor(code: StateErrorCode, message: string, cause?: unknown, readOnlyReason?: ReadOnlyReason) {
    super(message, { cause });
    this.code = code;
    if (readOnlyReason !== undefined) this.readOnlyReason = readOnlyReason;
  }
}

export function validAccountLabel(label: unknown): label is string {
  return typeof label === "string" && label.length > 0 &&
    label !== "." && label !== ".." && !/[\x00/\\]/u.test(label);
}

export function isPoolSatellite(dataDir: string): boolean {
  return existsSync(join(dataDir, "pool-satellite"));
}

export function canonicalDataDir(dataDir: string): string {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  return realpathSync(dataDir);
}

/**
 * Minimum Node for the account pool: `node:sqlite` and type stripping (the
 * operator scripts import `src/*.ts`) both without a flag. Kept in step with
 * `engines.node`, `scripts/node-version.mjs` and the ACP shim.
 */
export const POOL_MIN_NODE = ">= 22.18.0 (22.x) or >= 23.6.0";

/** The error text for a runtime below {@link POOL_MIN_NODE}. */
export function poolNodeVersionMessage(version: string = process.version): string {
  return `account pool requires Node ${POOL_MIN_NODE} (node:sqlite and type stripping without a flag); running ${version}`;
}

/**
 * Load `node:sqlite` for the pool lock. A runtime without the module (an
 * older Node, or the module still behind `--experimental-sqlite`) fails the
 * pool operation with the minimum version: there is no unlocked fallback.
 * Errors opening the lock file stay IO_ERROR.
 */
function loadSqliteModule(): typeof import("node:sqlite") {
  let sqlite: typeof import("node:sqlite") | undefined;
  let cause: unknown;
  try {
    // Missing on Node < 22.3; returns undefined for a builtin behind a flag.
    const getBuiltinModule = (process as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
    if (typeof getBuiltinModule === "function") {
      sqlite = getBuiltinModule.call(process, "node:sqlite") as typeof import("node:sqlite") | undefined;
    }
  } catch (error) {
    // ERR_UNKNOWN_BUILTIN_MODULE and similar load failures of the module itself.
    cause = error;
  }
  if (sqlite !== undefined && sqlite !== null && typeof sqlite.DatabaseSync === "function") return sqlite;
  throw new PoolStateError(
    "IO_ERROR",
    poolNodeVersionMessage(),
    cause,
  );
}

/** The callback must finish synchronously. SQLite only owns the lock. */
export function withAccountsLock<T>(dataDir: string, run: (canonicalDir: string) => T): T {
  return withSqliteTransaction(dataDir, (canonicalDir) => run(canonicalDir), false);
}

/** Run a synchronous callback inside BEGIN IMMEDIATE with explicit COMMIT when `commit` is true. */
export function withSqliteTransaction<T>(
  dataDir: string,
  run: (canonicalDir: string, db: import("node:sqlite").DatabaseSync) => T,
  commit = true,
): T {
  let canonicalDir: string;
  let db: import("node:sqlite").DatabaseSync;
  try {
    canonicalDir = canonicalDataDir(dataDir);
  } catch (error) {
    throw new PoolStateError("IO_ERROR", "Could not open the account pool lock", error);
  }
  const sqlite = loadSqliteModule();
  try {
    db = new sqlite.DatabaseSync(join(canonicalDir, "accounts-state.lock.sqlite"));
  } catch (error) {
    throw new PoolStateError("IO_ERROR", "Could not open the account pool lock", error);
  }
  try {
    try {
      db.exec("PRAGMA busy_timeout = 2000");
      db.exec("BEGIN IMMEDIATE");
    } catch (error) {
      // SQLite extended result codes retain the primary code in the low byte.
      const { errcode, code } = error as { errcode?: number; code?: string };
      if (code === "ERR_SQLITE_ERROR" && errcode !== undefined &&
          ((errcode & 255) === 5 || (errcode & 255) === 6)) {
        throw new PoolStateError("BUSY", "Account pool is busy", error);
      }
      throw new PoolStateError("IO_ERROR", "Could not lock the account pool", error);
    }
    const result = run(canonicalDir, db);
    if (commit) {
      db.exec("COMMIT");
    }
    return result;
  } catch (error) {
    if (commit) {
      try { db.exec("ROLLBACK"); } catch {}
    }
    throw error;
  } finally {
    // Closing an uncommitted transaction releases the lock, including on exceptions.
    db.close();
  }
}

export function readPoolJson(path: string): unknown {
  let bytes: string;
  try {
    bytes = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new PoolStateError("IO_ERROR", "Could not read account pool state", error);
  }
  try {
    return JSON.parse(bytes);
  } catch (error) {
    throw new PoolStateError("INVALID_STATE", "Account pool state contains invalid JSON", error);
  }
}

export function writePoolJson(path: string, value: unknown): void {
  const temp = join(dirname(path), `.account-state-${randomUUID()}.tmp`);
  let created = false;
  try {
    const fd = openSync(temp, "wx", 0o600);
    created = true;
    try {
      writeFileSync(fd, `${JSON.stringify(value, null, 1)}\n`, "utf8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, path);
    created = false;
    try {
      const dir = openSync(dirname(path), "r");
      try {
        fsyncSync(dir);
      } finally {
        closeSync(dir);
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EINVAL" && code !== "ENOTSUP" && code !== "EISDIR" &&
          !(process.platform === "win32" && (code === "EPERM" || code === "EACCES"))) throw error;
    }
  } catch (error) {
    throw new PoolStateError("IO_ERROR", "Could not write account pool state", error);
  } finally {
    if (created) {
      try { unlinkSync(temp); } catch { /* Preserve the original write error. */ }
    }
  }
}

export interface UsageMetaBinding {
  install: string | null;
  homeFp: string;
}

export function readHomeFingerprint(dataDir: string, label: string): string | null {
  if (!validAccountLabel(label)) return null;
  try {
    const s = statSync(join(dataDir, "accounts", label));
    if (!s.isDirectory()) return null;
    return `${s.dev}:${s.ino}:${Math.trunc(s.birthtimeMs)}`;
  } catch {
    return null;
  }
}

export function readUsageMetaBindings(dataDir: string): Record<string, UsageMetaBinding> {
  if (!dataDir) return Object.create(null);
  try {
    const raw = readPoolJson(join(dataDir, ACCOUNTS_USAGE_META_FILE));
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      return Object.create(null);
    }
    const doc = raw as Record<string, unknown>;
    if (doc.schemaVersion !== 1 || typeof doc.bindings !== "object" || doc.bindings === null || Array.isArray(doc.bindings)) {
      return Object.create(null);
    }
    const out: Record<string, UsageMetaBinding> = Object.create(null);
    for (const [label, val] of Object.entries(doc.bindings as Record<string, unknown>)) {
      if (!validAccountLabel(label) || typeof val !== "object" || val === null || Array.isArray(val)) continue;
      const rec = val as Record<string, unknown>;
      if (typeof rec.homeFp !== "string") continue;
      const install = typeof rec.install === "string" ? rec.install : null;
      out[label] = { install, homeFp: rec.homeFp };
    }
    return out;
  } catch {
    return Object.create(null);
  }
}

export function isUsageBindingValid(
  dataDir: string,
  label: string,
  install: string | undefined,
  bindings: Record<string, UsageMetaBinding>,
): boolean {
  if (!Object.hasOwn(bindings, label)) {
    return true;
  }
  const binding = bindings[label];
  if (binding.install !== (install ?? null)) {
    return false;
  }
  const currentFp = readHomeFingerprint(dataDir, label);
  return currentFp !== null && currentFp === binding.homeFp;
}

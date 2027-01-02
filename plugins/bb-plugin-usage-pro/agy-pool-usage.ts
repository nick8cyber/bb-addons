import fs from "node:fs";
import path from "node:path";
import { STALE_USAGE_WARNING } from "./collector-adapter";

export const AGY_POOL_PROBE_SPACING_MS = 60_000;
export const AGY_POOL_IDLE_TTL_MS = 60 * 60_000;
export const AGY_POOL_ACTIVE_MIN_INTERVAL_MS = 3 * 60_000;
export const AGY_POOL_FORCE_MIN_SPACING_MS = 15_000;
export const AGY_POOL_FAILURE_BACKOFF_MS = 10 * 60_000;
export const AGY_POOL_DISK_CACHE_MAX_AGE_MS = 24 * 60 * 60_000;
export const AGY_POOL_PROCESS_TIMEOUT_MS = 15_000;

const DISK_CACHE_VERSION = 1;
const DEFAULT_ACCOUNT_PRIORITY = 10;

export type AgyUsageWindow = {
  label: string;
  usedPercent: number;
  resetsAt: string | null;
  cost: null;
};

export type AgyOkUsage = {
  status: "ok";
  accountEmail: string;
  planLabel: string;
  windows: AgyUsageWindow[];
  install?: string | null;
};

export type AgyInstallInfo = {
  name: string | null;
  bin: string | null;
  env: Record<string, string>;
  unavailable: string | null;
};

export type AgyPoolAccountView = {
  label: string;
  usage: AgyOkUsage | null;
  warning: string | null;
};

export type AgyPoolCacheEntry = {
  loadedAt: number;
  usage: AgyOkUsage | null;
  dirty: boolean;
  failureBackoffUntilMs: number;
  warning: string | null;
};

export type AgyPoolMarkDirtyEvent = {
  thread?: {
    id?: unknown;
    providerId?: unknown;
  } | null;
} | null | undefined;

export type AgyPoolSpawn = (
  command: string,
  args: string[],
  options?: Record<string, unknown>,
) => any;

export type AgyPoolUsageOptions = {
  userHome: () => string;
  now?: () => number;
  spawn: AgyPoolSpawn;
  agyPath?: () => string;
  getInstalls?: (baseDir: string) => Map<string, AgyInstallInfo>;
  toolPath?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  probeSpacingMs?: number;
  idleTtlMs?: number;
  activeMinIntervalMs?: number;
  forceMinSpacingMs?: number;
  failureBackoffMs?: number;
  diskCacheMaxAgeMs?: number;
  processTimeoutMs?: number;
};

type AccountStateRecord = {
  priority?: unknown;
  parkedReason?: unknown;
  lastUsedMs?: unknown;
  cooldownUpdatedAtMs?: unknown;
  cooldownUntilMs?: unknown;
  install?: unknown;
};

type AccountsStateFile = {
  accounts?: Record<string, AccountStateRecord>;
};

type QueueEntry = {
  label: string;
  forced: boolean;
};

type ProbeOutcome =
  | { kind: "ok"; groups: unknown[] }
  | { kind: "fallback" }
  | { kind: "error"; error: string };

const AGY_INSTALL_NAME_RE = /^[a-z0-9-]{1,32}$/u;
const AGY_FORBIDDEN_ENV_EXACT = new Set([
  "HOME",
  "ELECTRON_RUN_AS_NODE",
  "GEMINI_API_KEY",
  "GOOGLE_GEMINI_BASE_URL",
]);
const AGY_FORBIDDEN_ENV_PROXY = new Set([
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
]);

function forbiddenEnvKey(key: string): boolean {
  return (
    AGY_FORBIDDEN_ENV_EXACT.has(key) ||
    AGY_FORBIDDEN_ENV_PROXY.has(key.toUpperCase()) ||
    key.startsWith("AGY_")
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function agyPoolAccountLabels(baseDir: string): string[] {
  try {
    if (!fs.existsSync(baseDir)) return [];
    return fs
      .readdirSync(baseDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .filter((label) =>
        fs.existsSync(
          path.join(baseDir, label, ".gemini", "antigravity-cli", "antigravity-oauth-token"),
        ),
      )
      .sort(compareStrings);
  } catch {
    return [];
  }
}

export function parseAgyUsageGroups(groups: unknown[]): AgyUsageWindow[] {
  const windows: AgyUsageWindow[] = [];
  for (const group of groups) {
    if (!isPlainObject(group)) continue;
    const groupName = typeof group.name === "string" ? group.name : "";
    const isGemini = groupName.includes("Gemini");
    const is3p = groupName.includes("Claude") || groupName.includes("GPT");
    const buckets = Array.isArray(group.buckets) ? group.buckets : [];
    for (const bucket of buckets) {
      if (!isPlainObject(bucket)) continue;
      let labelText = typeof bucket.name === "string" ? bucket.name : "";
      if (isGemini) {
        labelText = bucket.window === "5h" ? "Gemini 5h" : "Gemini Weekly";
      } else if (is3p) {
        labelText = bucket.window === "5h" ? "Claude 5h" : "Claude Weekly";
      }
      const remaining =
        typeof bucket.remaining_fraction === "number" && Number.isFinite(bucket.remaining_fraction)
          ? bucket.remaining_fraction
          : 1;
      const usedPct = Math.max(0, Math.min(100, Math.round((1 - remaining) * 100)));
      windows.push({
        label: labelText,
        usedPercent: usedPct,
        resetsAt: typeof bucket.reset_time === "string" && bucket.reset_time.length > 0
          ? bucket.reset_time
          : null,
        cost: null,
      });
    }
  }
  const windowOrder: Record<string, number> = {
    "Gemini 5h": 0,
    "Claude 5h": 1,
    "Gemini Weekly": 2,
    "Claude Weekly": 3,
  };
  windows.sort((a, b) => (windowOrder[a.label] ?? 99) - (windowOrder[b.label] ?? 99));
  return windows;
}

function readAccountsState(statePath: string): Record<string, AccountStateRecord> {
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, "utf8")) as AccountsStateFile | null;
    if (isPlainObject(parsed) && isPlainObject(parsed.accounts)) {
      return parsed.accounts as Record<string, AccountStateRecord>;
    }
  } catch {}
  return {};
}

function accountPriority(accounts: Record<string, AccountStateRecord>, label: string): number {
  const raw = accounts[label]?.priority;
  return typeof raw === "number" && Number.isFinite(raw) ? raw : DEFAULT_ACCOUNT_PRIORITY;
}

function accountParkedReason(
  accounts: Record<string, AccountStateRecord>,
  label: string,
): string | null {
  const raw = accounts[label]?.parkedReason;
  return typeof raw === "string" && raw.length > 0 ? raw : null;
}

function accountLastActivityMs(accounts: Record<string, AccountStateRecord>, label: string): number {
  const rec = accounts[label];
  const lastUsed =
    typeof rec?.lastUsedMs === "number" && Number.isFinite(rec.lastUsedMs) ? rec.lastUsedMs : 0;
  const cooldownUpdated =
    typeof rec?.cooldownUpdatedAtMs === "number" && Number.isFinite(rec.cooldownUpdatedAtMs)
      ? rec.cooldownUpdatedAtMs
      : 0;
  return Math.max(lastUsed, cooldownUpdated);
}

function accountCooldownUntilMs(accounts: Record<string, AccountStateRecord>, label: string): number {
  const raw = accounts[label]?.cooldownUntilMs;
  return typeof raw === "number" && Number.isFinite(raw) ? raw : 0;
}

function defaultInstallsFor(baseDir: string): Map<string, AgyInstallInfo> {
  const file = path.join(baseDir, "..", "agy-installs.json");
  let registry:
    | { state: "absent" }
    | { state: "broken"; reason: string }
    | { state: "ok"; installs: Record<string, { bin: string; env: Record<string, string> }>; default: string };

  if (!fs.existsSync(file)) {
    registry = { state: "absent" };
  } else {
    registry = (() => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      } catch (e: any) {
        return { state: "broken" as const, reason: `${file}: not parseable JSON (${e?.message ?? e})` };
      }
      if (!isPlainObject(parsed)) {
        return { state: "broken" as const, reason: `${file}: registry is not a JSON object` };
      }
      const installsRaw = parsed.installs;
      if (!isPlainObject(installsRaw)) {
        return { state: "broken" as const, reason: `${file}: "installs" is not an object` };
      }
      const installs: Record<string, { bin: string; env: Record<string, string> }> = {};
      for (const [name, raw] of Object.entries(installsRaw)) {
        if (!AGY_INSTALL_NAME_RE.test(name)) {
          return { state: "broken" as const, reason: `${file}: install name ${JSON.stringify(name)} is invalid` };
        }
        if (!isPlainObject(raw)) {
          return { state: "broken" as const, reason: `${file}: install ${name} is not an object` };
        }
        if (typeof raw.bin !== "string" || !raw.bin.startsWith("/")) {
          return { state: "broken" as const, reason: `${file}: install ${name} "bin" is not an absolute path` };
        }
        const env: Record<string, string> = {};
        if (raw.env !== undefined) {
          if (!isPlainObject(raw.env)) {
            return { state: "broken" as const, reason: `${file}: install ${name} "env" is not an object` };
          }
          for (const [key, value] of Object.entries(raw.env)) {
            if (forbiddenEnvKey(key)) {
              return {
                state: "broken" as const,
                reason: `${file}: install ${name} env key ${key} is managed by the plugin and cannot be overridden`,
              };
            }
            if (typeof value !== "string") {
              return { state: "broken" as const, reason: `${file}: install ${name} env ${key} is not a string` };
            }
            env[key] = value;
          }
        }
        installs[name] = { bin: raw.bin, env };
      }
      if (typeof parsed.default !== "string" || !Object.hasOwn(installs, parsed.default)) {
        return { state: "broken" as const, reason: `${file}: "default" does not name an entry in "installs"` };
      }
      return { state: "ok" as const, installs, default: parsed.default };
    })();
  }

  const accounts = readAccountsState(path.join(baseDir, "..", "accounts-state.json"));
  const executable = (bin: string): boolean => {
    try {
      fs.accessSync(bin, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  const resolveOne = (raw: unknown): AgyInstallInfo => {
    if (raw !== undefined) {
      if (typeof raw !== "string" || !AGY_INSTALL_NAME_RE.test(raw)) {
        return {
          name: typeof raw === "string" ? raw : "?",
          bin: null,
          env: {},
          unavailable: `install ${JSON.stringify(raw)} is not a valid install name`,
        };
      }
      if (registry.state === "absent") {
        return { name: raw, bin: null, env: {}, unavailable: `install ${raw}: no agy-installs.json on this host` };
      }
      if (registry.state === "broken") {
        return { name: raw, bin: null, env: {}, unavailable: registry.reason };
      }
      const record = registry.installs[raw];
      if (record === undefined) {
        return { name: raw, bin: null, env: {}, unavailable: `install ${raw} is not declared in agy-installs.json` };
      }
      if (!executable(record.bin)) {
        return {
          name: raw,
          bin: null,
          env: {},
          unavailable: `install ${raw} binary ${record.bin} is missing or not executable`,
        };
      }
      return { name: raw, bin: record.bin, env: record.env, unavailable: null };
    }
    if (registry.state === "broken") {
      return { name: null, bin: null, env: {}, unavailable: registry.reason };
    }
    if (registry.state === "absent") {
      return { name: null, bin: null, env: {}, unavailable: null };
    }
    const record = registry.installs[registry.default];
    if (!executable(record.bin)) {
      return {
        name: registry.default,
        bin: null,
        env: {},
        unavailable: `default install ${registry.default} binary ${record.bin} is missing or not executable`,
      };
    }
    return { name: registry.default, bin: record.bin, env: record.env, unavailable: null };
  };

  const out = new Map<string, AgyInstallInfo>();
  const labels = new Set([...Object.keys(accounts), ...agyPoolAccountLabels(baseDir)]);
  for (const label of labels) {
    out.set(label, resolveOne(accounts[label]?.install));
  }
  return out;
}

function hasExpiredUsedWindow(usage: AgyOkUsage, now: number): boolean {
  for (const w of usage.windows) {
    if (w.usedPercent > 0 && typeof w.resetsAt === "string") {
      const resetMs = Date.parse(w.resetsAt);
      if (Number.isFinite(resetMs) && resetMs > 0 && resetMs <= now) {
        return true;
      }
    }
  }
  return false;
}

function agyUnpolledUsage(label: string): AgyOkUsage {
  return {
    status: "ok",
    accountEmail: label,
    planLabel: "Out of rotation",
    windows: [],
  };
}

function validateDiskUsage(raw: unknown): AgyOkUsage | null {
  if (!isPlainObject(raw)) return null;
  if (raw.status !== "ok") return null;
  if (typeof raw.accountEmail !== "string") return null;
  if (typeof raw.planLabel !== "string") return null;
  if (!Array.isArray(raw.windows)) return null;
  const windows: AgyUsageWindow[] = [];
  for (const w of raw.windows) {
    if (!isPlainObject(w)) return null;
    if (typeof w.label !== "string") return null;
    if (typeof w.usedPercent !== "number" || !Number.isFinite(w.usedPercent)) return null;
    if (w.resetsAt !== null && typeof w.resetsAt !== "string") return null;
    if (w.cost !== null && w.cost !== undefined) return null;
    windows.push({
      label: w.label,
      usedPercent: w.usedPercent,
      resetsAt: w.resetsAt ?? null,
      cost: null,
    });
  }
  return {
    status: "ok",
    accountEmail: raw.accountEmail,
    planLabel: raw.planLabel,
    windows,
  };
}

let tmpWriteCounter = 0;

export function createAgyPoolUsage(options: AgyPoolUsageOptions) {
  const getUserHome = options.userHome;
  const getNow = options.now ?? (() => Date.now());
  const runSpawn = options.spawn;
  const getAgyPath = options.agyPath ?? (() => "agy");
  const resolveInstalls = options.getInstalls ?? defaultInstallsFor;
  const platform = options.platform ?? process.platform;
  const getEnv = () => options.env ?? process.env;
  const probeSpacingMs = options.probeSpacingMs ?? AGY_POOL_PROBE_SPACING_MS;
  const idleTtlMsDefault = options.idleTtlMs ?? AGY_POOL_IDLE_TTL_MS;
  const activeMinIntervalMs = options.activeMinIntervalMs ?? AGY_POOL_ACTIVE_MIN_INTERVAL_MS;
  const forceMinSpacingMs = options.forceMinSpacingMs ?? AGY_POOL_FORCE_MIN_SPACING_MS;
  const failureBackoffMs = options.failureBackoffMs ?? AGY_POOL_FAILURE_BACKOFF_MS;
  const diskCacheMaxAgeMs = options.diskCacheMaxAgeMs ?? AGY_POOL_DISK_CACHE_MAX_AGE_MS;
  const processTimeoutMs = options.processTimeoutMs ?? AGY_POOL_PROCESS_TIMEOUT_MS;

  const cache = new Map<string, AgyPoolCacheEntry>();
  const pendingQueue: QueueEntry[] = [];
  let inFlight: Promise<void> | null = null;
  let inFlightLabel: string | null = null;
  let queueTimer: ReturnType<typeof setTimeout> | null = null;
  let lastPoolProbeAtMs = 0;
  let lastForceProbeAtMs = 0;
  let disposed = false;

  const getPaths = () => {
    const home = getUserHome();
    const bridgeDataDir = path.join(home, ".bb", "plugins", "provider-agy", "bridge-data");
    return {
      home,
      bridgeDataDir,
      baseDir: path.join(bridgeDataDir, "accounts"),
      statePath: path.join(bridgeDataDir, "accounts-state.json"),
      threadStatePath: path.join(bridgeDataDir, "thread-accounts-state.json"),
      diskCachePath: path.join(home, ".bb", "plugins", "usage-pro", "agy-pool-usage-cache.json"),
    };
  };

  function hydrateFromDisk(): void {
    try {
      const { diskCachePath } = getPaths();
      if (!fs.existsSync(diskCachePath)) return;
      const parsed = JSON.parse(fs.readFileSync(diskCachePath, "utf8")) as unknown;
      if (!isPlainObject(parsed)) return;
      if (parsed.version !== DISK_CACHE_VERSION) return;

      const now = getNow();
      if (
        typeof parsed.lastPoolProbeAtMs === "number" &&
        Number.isFinite(parsed.lastPoolProbeAtMs) &&
        parsed.lastPoolProbeAtMs > 0 &&
        parsed.lastPoolProbeAtMs <= now
      ) {
        lastPoolProbeAtMs = parsed.lastPoolProbeAtMs;
      }

      if (!isPlainObject(parsed.accounts)) return;
      for (const [label, rawEntry] of Object.entries(parsed.accounts)) {
        if (label.length === 0 || !isPlainObject(rawEntry)) continue;
        const loadedAt = rawEntry.loadedAt;
        if (
          typeof loadedAt !== "number" ||
          !Number.isFinite(loadedAt) ||
          loadedAt <= 0 ||
          loadedAt > now ||
          now - loadedAt > diskCacheMaxAgeMs
        ) {
          continue;
        }
        const usage = validateDiskUsage(rawEntry.usage);
        if (!usage) continue;
        cache.set(label, {
          loadedAt,
          usage,
          dirty: false,
          failureBackoffUntilMs: 0,
          warning: null,
        });
      }
    } catch {
      // Fail-open on corrupt or unreadable disk cache.
    }
  }

  function saveDiskCache(): void {
    try {
      const { diskCachePath } = getPaths();
      const accounts: Record<string, { loadedAt: number; usage: AgyOkUsage }> = {};
      for (const [label, entry] of cache.entries()) {
        if (!entry.usage || entry.usage.status !== "ok" || entry.loadedAt <= 0) continue;
        accounts[label] = {
          loadedAt: entry.loadedAt,
          usage: {
            status: "ok",
            accountEmail: entry.usage.accountEmail,
            planLabel: entry.usage.planLabel,
            windows: entry.usage.windows.map((w) => ({
              label: w.label,
              usedPercent: w.usedPercent,
              resetsAt: w.resetsAt,
              cost: null,
            })),
          },
        };
      }
      const payload = JSON.stringify(
        {
          version: DISK_CACHE_VERSION,
          lastPoolProbeAtMs,
          accounts,
        },
        null,
        2,
      );
      const dir = path.dirname(diskCachePath);
      fs.mkdirSync(dir, { recursive: true });
      const tmpPath = `${diskCachePath}.${process.pid}.${++tmpWriteCounter}.tmp`;
      try {
        fs.writeFileSync(tmpPath, payload, "utf8");
        fs.renameSync(tmpPath, diskCachePath);
      } catch {
        try {
          fs.unlinkSync(tmpPath);
        } catch {}
      }
    } catch {
      // Fail-open on filesystem errors.
    }
  }

  function buildUsageFor(
    label: string,
    accounts: Record<string, AccountStateRecord>,
    installs: Map<string, AgyInstallInfo>,
  ): AgyPoolAccountView {
    const cached = cache.get(label);
    const usage = cached?.usage ?? null;
    const warning = cached?.warning ?? null;
    const info = installs.get(label);
    const installTag = info?.name != null ? { install: info.name } : {};
    const parkedReason = accountParkedReason(accounts, label);
    if (parkedReason !== null) {
      return {
        label,
        usage: {
          ...(usage ?? agyUnpolledUsage(label)),
          planLabel: `Parked: ${parkedReason}`,
          ...installTag,
        },
        warning,
      };
    }
    if (info?.unavailable) {
      return {
        label,
        usage: {
          ...(usage ?? agyUnpolledUsage(label)),
          planLabel: `Install unavailable: ${info.name ?? "?"}`,
          ...installTag,
        },
        warning,
      };
    }
    if (accountPriority(accounts, label) === 0) {
      return {
        label,
        usage: {
          ...(usage ?? agyUnpolledUsage(label)),
          planLabel: "Out of rotation",
          ...installTag,
        },
        warning,
      };
    }
    return {
      label,
      usage: usage === null ? null : { ...usage, ...installTag },
      warning,
    };
  }

  function buildViews(
    labels: string[],
    accounts: Record<string, AccountStateRecord>,
    installs: Map<string, AgyInstallInfo>,
  ): AgyPoolAccountView[] {
    return labels.map((label) => buildUsageFor(label, accounts, installs));
  }

  function selectCandidates(
    labels: string[],
    accounts: Record<string, AccountStateRecord>,
    installs: Map<string, AgyInstallInfo>,
    force: boolean,
    maxAgeMs: number,
    now: number,
  ): string[] {
    const idleTtlMs = Math.max(maxAgeMs || 0, idleTtlMsDefault);

    type CandidateMeta = {
      label: string;
      priority: number;
      loadedAt: number;
    };

    const echelon1: CandidateMeta[] = [];
    const echelon2: CandidateMeta[] = [];
    const echelon3: CandidateMeta[] = [];

    for (const label of labels) {
      if (accountParkedReason(accounts, label) !== null) continue;
      if (installs.get(label)?.unavailable != null) continue;

      const priority = accountPriority(accounts, label);
      if (priority === 0 && !force) continue;

      const cached = cache.get(label);
      if (!force && cached && cached.failureBackoffUntilMs > now) continue;

      if (!cached || cached.usage === null) {
        echelon1.push({ label, priority, loadedAt: 0 });
        continue;
      }

      const isActiveOrChanged =
        cached.dirty ||
        accountLastActivityMs(accounts, label) > cached.loadedAt ||
        hasExpiredUsedWindow(cached.usage, now);

      if (isActiveOrChanged) {
        if (force || now - cached.loadedAt >= activeMinIntervalMs) {
          echelon2.push({ label, priority, loadedAt: cached.loadedAt });
        }
        continue;
      }

      if (force) {
        echelon3.push({ label, priority, loadedAt: cached.loadedAt });
      } else if (priority > 0 && now - cached.loadedAt >= idleTtlMs) {
        echelon3.push({ label, priority, loadedAt: cached.loadedAt });
      }
    }

    echelon1.sort((a, b) => {
      const aRot = a.priority > 0 ? 0 : 1;
      const bRot = b.priority > 0 ? 0 : 1;
      if (aRot !== bRot) return aRot - bRot;
      if (a.priority !== b.priority) return b.priority - a.priority;
      return compareStrings(a.label, b.label);
    });

    const sortCached = (a: CandidateMeta, b: CandidateMeta) => {
      if (a.loadedAt !== b.loadedAt) return a.loadedAt - b.loadedAt;
      if (a.priority !== b.priority) return b.priority - a.priority;
      return compareStrings(a.label, b.label);
    };
    echelon2.sort(sortCached);
    echelon3.sort(sortCached);

    return [
      ...echelon1.map((c) => c.label),
      ...echelon2.map((c) => c.label),
      ...echelon3.map((c) => c.label),
    ];
  }

  function removeFromQueue(label: string): void {
    const idx = pendingQueue.findIndex((item) => item.label === label);
    if (idx >= 0) pendingQueue.splice(idx, 1);
  }

  function enqueueCandidates(labels: string[], force: boolean): void {
    for (const label of labels) {
      if (label === inFlightLabel) continue;
      const existing = pendingQueue.find((item) => item.label === label);
      if (existing) {
        if (force) existing.forced = true;
      } else {
        pendingQueue.push({ label, forced: force });
      }
    }
  }

  function clearQueueTimer(): void {
    if (queueTimer !== null) {
      clearTimeout(queueTimer);
      queueTimer = null;
    }
  }

  function scheduleQueueTimer(): void {
    if (disposed || pendingQueue.length === 0 || inFlight !== null) {
      if (disposed || pendingQueue.length === 0) clearQueueTimer();
      return;
    }
    if (queueTimer !== null) return;
    const now = getNow();
    const delay =
      lastPoolProbeAtMs > 0
        ? Math.max(0, lastPoolProbeAtMs + probeSpacingMs - now)
        : probeSpacingMs;
    const timer = setTimeout(() => {
      queueTimer = null;
      void processNextQueued();
    }, delay);
    timer.unref?.();
    queueTimer = timer;
  }

  async function runSingleProbe(
    label: string,
    baseDir: string,
    statePath: string,
    installs: Map<string, AgyInstallInfo>,
  ): Promise<void> {
    const accDir = path.join(baseDir, label);
    const agyBin = installs.get(label)?.bin ?? getAgyPath();
    const installEnv = installs.get(label)?.env ?? {};

    let proxyUrl: string | null = null;
    let proxySummary: string | null = null;
    try {
      const proxyRaw = fs.readFileSync(path.join(accDir, "proxy"), "utf8").trim();
      if (proxyRaw.length > 0) {
        proxyUrl = proxyRaw;
        proxySummary = proxyRaw.replace(/^[a-zA-Z0-9]+:\/\//, "").replace(/^.*@/, "");
      }
    } catch {}

    const accounts = readAccountsState(statePath);
    const isPosix = platform !== "win32";
    const procEnv = getEnv();
    const fileTokenEnv =
      procEnv?.AGY_KEYRING === "1"
        ? {}
        : {
            SSH_CONNECTION: procEnv?.SSH_CONNECTION || "127.0.0.1 0 127.0.0.1 0",
            AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
          };
    const env: Record<string, string | undefined> = {
      ...(procEnv || {}),
      ...installEnv,
      ...fileTokenEnv,
      HOME: accDir,
      ...(isPosix && options.toolPath ? { PATH: options.toolPath } : {}),
      ...(proxyUrl ? { HTTPS_PROXY: proxyUrl, HTTP_PROXY: proxyUrl } : {}),
    };

    const outcome = await new Promise<ProbeOutcome>((resolve) => {
      let settled = false;
      let killTimer: ReturnType<typeof setTimeout> | null = null;
      const finish = (value: ProbeOutcome) => {
        if (settled) return;
        settled = true;
        if (killTimer !== null) {
          clearTimeout(killTimer);
          killTimer = null;
        }
        resolve(value);
      };

      let proc: any;
      try {
        proc = runSpawn(agyBin, ["--output-format", "json", "-p", "/usage"], {
          env,
          stdio: ["ignore", "pipe", "pipe"],
          ...(isPosix ? { detached: true } : {}),
        });
      } catch (err: any) {
        finish({ kind: "error", error: err?.message || "Spawn error" });
        return;
      }

      killTimer = setTimeout(() => {
        try {
          if (isPosix && typeof proc?.pid === "number" && proc.pid > 0) {
            process.kill(-proc.pid, "SIGKILL");
          } else {
            proc?.kill?.("SIGKILL");
          }
        } catch {
          try {
            proc?.kill?.("SIGKILL");
          } catch {}
        }
        finish({ kind: "error", error: "Timed out fetching agy usage" });
      }, processTimeoutMs);
      killTimer.unref?.();

      let stdout = "";
      let stderr = "";
      proc?.stdout?.on("data", (d: Buffer | string) => {
        stdout += d.toString();
      });
      proc?.stderr?.on("data", (d: Buffer | string) => {
        stderr += d.toString();
      });
      proc?.on("error", (err: any) => {
        finish({ kind: "error", error: err?.message || "Spawn error" });
      });
      proc?.on("close", (code: number | null) => {
        if (code !== 0) {
          finish({ kind: "error", error: stderr.trim() || `Exit code ${code}` });
          return;
        }
        try {
          const parsed = JSON.parse(stdout) as any;
          if (Array.isArray(parsed?.command?.data?.groups)) {
            finish({ kind: "ok", groups: parsed.command.data.groups });
            return;
          }
        } catch {
          // code === 0 without parseable JSON falls back to legacy Quota window.
        }
        finish({ kind: "fallback" });
      });
    });

    const doneNow = getNow();
    lastPoolProbeAtMs = doneNow;

    if (outcome.kind === "ok") {
      const windows = parseAgyUsageGroups(outcome.groups);
      cache.set(label, {
        loadedAt: doneNow,
        usage: {
          status: "ok",
          accountEmail: label,
          planLabel: proxySummary ? `Proxy: ${proxySummary}` : "Direct",
          windows,
        },
        dirty: false,
        failureBackoffUntilMs: 0,
        warning: null,
      });
      saveDiskCache();
      return;
    }

    if (outcome.kind === "fallback") {
      const cdUntil = accountCooldownUntilMs(accounts, label);
      const isCooling = cdUntil > doneNow;
      cache.set(label, {
        loadedAt: doneNow,
        usage: {
          status: "ok",
          accountEmail: label,
          planLabel: isCooling
            ? "Cooldown"
            : proxySummary
              ? `Proxy: ${proxySummary}`
              : "Direct",
          windows: [
            {
              label: "Quota",
              usedPercent: isCooling ? 100 : 0,
              resetsAt: isCooling ? new Date(cdUntil).toISOString() : null,
              cost: null,
            },
          ],
        },
        dirty: false,
        failureBackoffUntilMs: 0,
        warning: null,
      });
      saveDiskCache();
      return;
    }

    // Error / code !== 0 / timeout: apply 10 min backoff, keep previous ok windows with warning.
    const backoffUntil = doneNow + failureBackoffMs;
    const prev = cache.get(label);
    if (prev?.usage?.status === "ok") {
      cache.set(label, {
        loadedAt: prev.loadedAt,
        usage: prev.usage,
        dirty: prev.dirty,
        failureBackoffUntilMs: backoffUntil,
        warning: STALE_USAGE_WARNING,
      });
    } else {
      cache.set(label, {
        loadedAt: 0,
        usage: null,
        dirty: false,
        failureBackoffUntilMs: backoffUntil,
        warning: null,
      });
    }
  }

  function startProbe(
    label: string,
    baseDir: string,
    statePath: string,
    installs: Map<string, AgyInstallInfo>,
  ): Promise<void> {
    clearQueueTimer();
    inFlightLabel = label;
    const promise = runSingleProbe(label, baseDir, statePath, installs)
      .catch((err) => {
        console.error(`[usage-pro] agy single fetch error for ${label}:`, err);
      })
      .finally(() => {
        if (inFlight === promise) {
          inFlight = null;
          inFlightLabel = null;
        }
        if (!disposed && pendingQueue.length > 0) {
          scheduleQueueTimer();
        }
      });
    inFlight = promise;
    return promise;
  }

  async function processNextQueued(): Promise<void> {
    if (disposed || pendingQueue.length === 0 || inFlight !== null) return;
    const now = getNow();
    if (lastPoolProbeAtMs > 0 && now - lastPoolProbeAtMs < probeSpacingMs) {
      scheduleQueueTimer();
      return;
    }

    const { baseDir, statePath } = getPaths();
    const accounts = readAccountsState(statePath);
    const installs = resolveInstalls(baseDir);

    while (pendingQueue.length > 0) {
      const entry = pendingQueue.shift()!;
      const accDir = path.join(baseDir, entry.label);
      const tokenPath = path.join(accDir, ".gemini", "antigravity-cli", "antigravity-oauth-token");
      if (!fs.existsSync(accDir) || !fs.existsSync(tokenPath)) continue;
      if (accountParkedReason(accounts, entry.label) !== null) continue;
      if (installs.get(entry.label)?.unavailable != null) continue;
      if (!entry.forced && accountPriority(accounts, entry.label) === 0) continue;
      const cached = cache.get(entry.label);
      if (!entry.forced && cached && cached.failureBackoffUntilMs > now) continue;

      lastPoolProbeAtMs = now;
      await startProbe(entry.label, baseDir, statePath, installs);
      return;
    }

    // Queue exhausted without any valid account: stop timer completely.
    clearQueueTimer();
  }

  async function fetchAccounts(force: boolean, maxAgeMs: number): Promise<AgyPoolAccountView[]> {
    try {
      const { baseDir, statePath } = getPaths();
      const labels = agyPoolAccountLabels(baseDir);
      if (labels.length === 0) return [];

      const accounts = readAccountsState(statePath);
      const installs = resolveInstalls(baseDir);
      const now = getNow();

      const candidates = selectCandidates(labels, accounts, installs, force, maxAgeMs, now);
      if (candidates.length === 0) {
        return buildViews(labels, accounts, installs);
      }

      const spacingOpen = force
        ? lastForceProbeAtMs === 0 || now - lastForceProbeAtMs >= forceMinSpacingMs
        : lastPoolProbeAtMs === 0 || now - lastPoolProbeAtMs >= probeSpacingMs;

      if (!disposed && inFlight === null && spacingOpen) {
        const topLabel = candidates[0];
        // Remove topLabel from pendingQueue if already queued so background timer
        // does not re-probe the just-refreshed account 60s later.
        removeFromQueue(topLabel);
        enqueueCandidates(candidates.slice(1), force);
        lastPoolProbeAtMs = now;
        if (force) lastForceProbeAtMs = now;
        await startProbe(topLabel, baseDir, statePath, installs);
      } else {
        enqueueCandidates(candidates, force);
        if (!disposed && inFlight === null && pendingQueue.length > 0) {
          scheduleQueueTimer();
        }
      }

      const freshAccounts = readAccountsState(statePath);
      const freshInstalls = resolveInstalls(baseDir);
      return buildViews(labels, freshAccounts, freshInstalls);
    } catch (err) {
      console.error("[usage-pro] agy pool fetch error:", err);
      return [];
    }
  }

  function getCachedAccounts(): AgyPoolAccountView[] {
    try {
      const { baseDir, statePath } = getPaths();
      const labels = agyPoolAccountLabels(baseDir);
      if (labels.length === 0) return [];
      const accounts = readAccountsState(statePath);
      const installs = resolveInstalls(baseDir);
      return buildViews(labels, accounts, installs);
    } catch {
      return [];
    }
  }

  function markDirty(event?: AgyPoolMarkDirtyEvent): void {
    const providerId = event?.thread?.providerId;
    if (typeof providerId === "string" && providerId !== "agy") {
      return;
    }

    const { baseDir, statePath, threadStatePath } = getPaths();
    const labels = agyPoolAccountLabels(baseDir);
    if (labels.length === 0) return;

    const labelSet = new Set(labels);
    const accounts = readAccountsState(statePath);

    const isRotatingEligible = (label: string): boolean =>
      labelSet.has(label) &&
      accountParkedReason(accounts, label) === null &&
      accountPriority(accounts, label) > 0;

    const setLabelDirty = (label: string): void => {
      if (!isRotatingEligible(label)) return;
      const cached = cache.get(label);
      if (cached && cached.usage !== null) {
        cached.dirty = true;
      }
    };

    const thread = event?.thread;
    const threadId =
      typeof thread?.id === "string" && thread.id.trim().length > 0 ? thread.id : null;

    // 1. Targeted lookup via thread-accounts-state.json for agy threads.
    if (providerId === "agy" && threadId !== null) {
      try {
        const parsed = JSON.parse(fs.readFileSync(threadStatePath, "utf8")) as unknown;
        const threads = isPlainObject(parsed) && isPlainObject(parsed.threads) ? parsed.threads : null;
        const entry = threads && isPlainObject(threads[threadId]) ? threads[threadId] : null;
        const accountLabel =
          entry && typeof entry.accountLabel === "string" && entry.accountLabel.trim().length > 0
            ? entry.accountLabel
            : null;
        if (accountLabel !== null) {
          setLabelDirty(accountLabel);
          const prevLabel =
            entry &&
            typeof entry.previousAccountLabel === "string" &&
            entry.previousAccountLabel.trim().length > 0
              ? entry.previousAccountLabel
              : null;
          if (prevLabel !== null && prevLabel !== accountLabel) {
            const switchedAtMs =
              typeof entry?.switchedAtMs === "number" && Number.isFinite(entry.switchedAtMs)
                ? entry.switchedAtMs
                : 0;
            const cachedPrev = cache.get(prevLabel);
            if (switchedAtMs > (cachedPrev?.loadedAt ?? 0)) {
              setLabelDirty(prevLabel);
            }
          }
          return;
        }
      } catch {
        // Fail-open to accounts-state.json fallback.
      }
    }

    // 2. Fallback via accounts-state.json timestamps when thread object is present.
    if (thread) {
      const activeByStamp: string[] = [];
      for (const label of labels) {
        if (!isRotatingEligible(label)) continue;
        const cached = cache.get(label);
        if (accountLastActivityMs(accounts, label) > (cached?.loadedAt ?? 0)) {
          activeByStamp.push(label);
        }
      }
      if (activeByStamp.length > 0) {
        for (const label of activeByStamp) setLabelDirty(label);
        return;
      }
    }

    // 3. Final fallback: mark rotating non-parked accounts dirty (respecting 3m/60s barriers).
    for (const label of labels) {
      setLabelDirty(label);
    }
  }

  function dispose(): void {
    disposed = true;
    clearQueueTimer();
    pendingQueue.length = 0;
  }

  function getLoadedAt(label: string): number | undefined {
    return cache.get(label)?.loadedAt;
  }

  function getLoadedAtMap(): Map<string, number> {
    const out = new Map<string, number>();
    for (const [k, v] of cache.entries()) {
      out.set(k, v.loadedAt);
    }
    return out;
  }

  function getDebugState() {
    return {
      cache: new Map(cache),
      pendingQueue: pendingQueue.map((item) => ({ ...item })),
      hasTimer: queueTimer !== null,
      inFlightLabel,
      lastPoolProbeAtMs,
      lastForceProbeAtMs,
      disposed,
    };
  }

  hydrateFromDisk();

  return {
    fetchAccounts,
    getCachedAccounts,
    markDirty,
    dispose,
    getLoadedAt,
    getLoadedAtMap,
    getDebugState,
  };
}

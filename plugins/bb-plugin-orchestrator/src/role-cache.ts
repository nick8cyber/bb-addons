/**
 * orchestrator §65.2 (PLUG-658): client-side LRU role cache (`Map` + `localStorage`)
 * for `RoleApprovalMenu` in `app.tsx`. Pure browser-safe module: no Node or React imports.
 */

export const ROLE_CACHE_STORAGE_KEY = "bb.orchestrator.roleCache.v1";
export const ROLE_CACHE_MAX_ENTRIES = 500;

export type CachedPackView = {
  rev: number | null;
  active: boolean | null;
  name: string | null;
};

export type CachedRoleEntry = {
  role: string;
  base: string;
  packView: CachedPackView;
  lockedLabel: string | null;
  mode: "auto" | "manual" | null;
  taskKey: string | null;
  serverWorkGraph: "off" | "shadow" | "strict" | null;
  resolvedProjectId: string | null;
  updatedAt: number;
};

export type CachedRoleEntryInput = Omit<CachedRoleEntry, "updatedAt"> & {
  updatedAt?: number;
};

export type CachedRoleEntryPatch = Partial<Omit<CachedRoleEntry, "updatedAt">> & {
  updatedAt?: number;
};

export interface RoleCacheStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

export interface RoleCacheScope {
  kind?: string;
  threadId?: string | null;
  projectId?: string | null;
}

export interface RoleCacheOptions {
  storage?: RoleCacheStorage | null;
  getStorage?: () => RoleCacheStorage | null | undefined;
  storageKey?: string;
  maxEntries?: number;
  now?: () => number;
}

export interface RoleCache {
  read(key: string | null | undefined): CachedRoleEntry | null;
  write(key: string | null | undefined, entry: CachedRoleEntryInput): CachedRoleEntry | null;
  patch(key: string | null | undefined, patch: CachedRoleEntryPatch): CachedRoleEntry | null;
  clear(opts?: { keepStorage?: boolean }): void;
  size(): number;
  keys(): string[];
}

export function roleCacheKey(scope: RoleCacheScope | null | undefined): string | null {
  if (!scope) return null;
  if (scope.kind === "thread") {
    return typeof scope.threadId === "string" && scope.threadId.length > 0
      ? scope.threadId
      : null;
  }
  if (scope.kind === "new-thread") {
    const pid =
      typeof scope.projectId === "string" && scope.projectId.length > 0
        ? scope.projectId
        : "*";
    return `new:${pid}`;
  }
  return null;
}

function cloneEntry(entry: CachedRoleEntry): CachedRoleEntry {
  return {
    role: entry.role,
    base: entry.base,
    packView: {
      rev: entry.packView.rev,
      active: entry.packView.active,
      name: entry.packView.name,
    },
    lockedLabel: entry.lockedLabel,
    mode: entry.mode,
    taskKey: entry.taskKey,
    serverWorkGraph: entry.serverWorkGraph,
    resolvedProjectId: entry.resolvedProjectId,
    updatedAt: entry.updatedAt,
  };
}

function parseCachedRoleEntry(raw: unknown): CachedRoleEntry | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.role !== "string" || obj.role.length === 0) return null;
  if (typeof obj.base !== "string" || obj.base.length === 0) return null;

  const pv = obj.packView;
  if (!pv || typeof pv !== "object" || Array.isArray(pv)) return null;
  const pvObj = pv as Record<string, unknown>;
  const rev =
    pvObj.rev === null
      ? null
      : typeof pvObj.rev === "number" && Number.isFinite(pvObj.rev)
        ? pvObj.rev
        : undefined;
  const active =
    pvObj.active === null
      ? null
      : typeof pvObj.active === "boolean"
        ? pvObj.active
        : undefined;
  const name =
    pvObj.name === null
      ? null
      : typeof pvObj.name === "string"
        ? pvObj.name
        : undefined;
  if (rev === undefined || active === undefined || name === undefined) return null;

  const lockedLabel =
    obj.lockedLabel === null
      ? null
      : typeof obj.lockedLabel === "string"
        ? obj.lockedLabel
        : undefined;
  if (lockedLabel === undefined) return null;

  const mode =
    obj.mode === null || obj.mode === "auto" || obj.mode === "manual"
      ? obj.mode
      : undefined;
  if (mode === undefined) return null;

  const taskKey =
    obj.taskKey === null
      ? null
      : typeof obj.taskKey === "string"
        ? obj.taskKey
        : undefined;
  if (taskKey === undefined) return null;

  const serverWorkGraph =
    obj.serverWorkGraph === null ||
    obj.serverWorkGraph === "off" ||
    obj.serverWorkGraph === "shadow" ||
    obj.serverWorkGraph === "strict"
      ? obj.serverWorkGraph
      : undefined;
  if (serverWorkGraph === undefined) return null;

  const resolvedProjectId =
    obj.resolvedProjectId === null
      ? null
      : typeof obj.resolvedProjectId === "string"
        ? obj.resolvedProjectId
        : undefined;
  if (resolvedProjectId === undefined) return null;

  if (typeof obj.updatedAt !== "number" || !Number.isFinite(obj.updatedAt)) return null;

  return {
    role: obj.role,
    base: obj.base,
    packView: { rev, active, name },
    lockedLabel,
    mode,
    taskKey,
    serverWorkGraph,
    resolvedProjectId,
    updatedAt: obj.updatedAt,
  };
}

function defaultGetStorage(): RoleCacheStorage | null {
  try {
    const ls = (globalThis as { localStorage?: RoleCacheStorage }).localStorage;
    return ls ?? null;
  } catch {
    return null;
  }
}

export function createRoleCache(opts?: RoleCacheOptions): RoleCache {
  const storageKey = opts?.storageKey ?? ROLE_CACHE_STORAGE_KEY;
  const maxEntries =
    typeof opts?.maxEntries === "number" && Number.isFinite(opts.maxEntries) && opts.maxEntries > 0
      ? Math.floor(opts.maxEntries)
      : ROLE_CACHE_MAX_ENTRIES;
  const now = opts?.now ?? (() => Date.now());
  const hasExplicitStorage = opts !== undefined && "storage" in opts;

  const map = new Map<string, CachedRoleEntry>();
  let hydrated = false;

  const resolveStorage = (): RoleCacheStorage | null => {
    if (hasExplicitStorage) return opts?.storage ?? null;
    if (opts?.getStorage) {
      try {
        return opts.getStorage() ?? null;
      } catch {
        return null;
      }
    }
    return defaultGetStorage();
  };

  const evictOverflow = () => {
    while (map.size > maxEntries) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  };

  const ensureHydrated = () => {
    if (hydrated) return;
    hydrated = true;
    const storage = resolveStorage();
    if (!storage) return;
    let raw: string | null = null;
    try {
      raw = storage.getItem(storageKey);
    } catch {
      return;
    }
    if (!raw) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (!Array.isArray(item) || item.length < 2) continue;
        const [key, val] = item;
        if (typeof key !== "string" || key.length === 0) continue;
        const entry = parseCachedRoleEntry(val);
        if (!entry) continue;
        map.delete(key);
        map.set(key, entry);
      }
    } else if (parsed && typeof parsed === "object") {
      for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
        if (key.length === 0) continue;
        const entry = parseCachedRoleEntry(val);
        if (!entry) continue;
        map.delete(key);
        map.set(key, entry);
      }
    }
    evictOverflow();
  };

  const persist = () => {
    const storage = resolveStorage();
    if (!storage) return;
    try {
      storage.setItem(storageKey, JSON.stringify(Array.from(map.entries())));
    } catch {
      // Ignore SecurityError / QuotaExceededError and keep in-memory Map working.
    }
  };

  return {
    read(key: string | null | undefined): CachedRoleEntry | null {
      if (!key) return null;
      ensureHydrated();
      const entry = map.get(key);
      if (!entry) return null;
      // Move to tail as most-recently-used.
      map.delete(key);
      map.set(key, entry);
      return cloneEntry(entry);
    },

    write(
      key: string | null | undefined,
      entry: CachedRoleEntryInput,
    ): CachedRoleEntry | null {
      if (!key) return null;
      ensureHydrated();
      const normalized = parseCachedRoleEntry({
        ...entry,
        updatedAt: entry.updatedAt ?? now(),
      });
      if (!normalized) return null;
      map.delete(key);
      map.set(key, normalized);
      evictOverflow();
      persist();
      return cloneEntry(normalized);
    },

    patch(
      key: string | null | undefined,
      patch: CachedRoleEntryPatch,
    ): CachedRoleEntry | null {
      if (!key) return null;
      ensureHydrated();
      const prev = map.get(key);
      if (!prev) return null;
      const merged = parseCachedRoleEntry({
        role: patch.role !== undefined ? patch.role : prev.role,
        base: patch.base !== undefined ? patch.base : prev.base,
        packView: patch.packView !== undefined ? patch.packView : prev.packView,
        lockedLabel: patch.lockedLabel !== undefined ? patch.lockedLabel : prev.lockedLabel,
        mode: patch.mode !== undefined ? patch.mode : prev.mode,
        taskKey: patch.taskKey !== undefined ? patch.taskKey : prev.taskKey,
        serverWorkGraph:
          patch.serverWorkGraph !== undefined ? patch.serverWorkGraph : prev.serverWorkGraph,
        resolvedProjectId:
          patch.resolvedProjectId !== undefined
            ? patch.resolvedProjectId
            : prev.resolvedProjectId,
        updatedAt: patch.updatedAt ?? now(),
      });
      if (!merged) return null;
      map.delete(key);
      map.set(key, merged);
      evictOverflow();
      persist();
      return cloneEntry(merged);
    },

    clear(clearOpts?: { keepStorage?: boolean }): void {
      map.clear();
      hydrated = false;
      if (!clearOpts?.keepStorage) {
        const storage = resolveStorage();
        if (storage) {
          try {
            if (typeof storage.removeItem === "function") {
              storage.removeItem(storageKey);
            } else {
              storage.setItem(storageKey, "[]");
            }
          } catch {
            // Ignore storage errors.
          }
        }
      }
    },

    size(): number {
      ensureHydrated();
      return map.size;
    },

    keys(): string[] {
      ensureHydrated();
      return Array.from(map.keys());
    },
  };
}

const defaultCache = createRoleCache();

export function readRoleCache(key: string | null | undefined): CachedRoleEntry | null {
  return defaultCache.read(key);
}

export function writeRoleCache(
  key: string | null | undefined,
  entry: CachedRoleEntryInput,
): CachedRoleEntry | null {
  return defaultCache.write(key, entry);
}

export function patchRoleCache(
  key: string | null | undefined,
  patch: CachedRoleEntryPatch,
): CachedRoleEntry | null {
  return defaultCache.patch(key, patch);
}

export function clearRoleCache(opts?: { keepStorage?: boolean }): void {
  defaultCache.clear(opts);
}

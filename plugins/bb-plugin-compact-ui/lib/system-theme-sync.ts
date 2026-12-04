const THEME_KEY = "bb.theme";
const SYSTEM_THEME_QUERY = "(prefers-color-scheme: dark)";
const RESYNC_INTERVAL_MS = 45_000;

type AllowedThemeValue = null | "" | "system";

interface ThemeStorageRead {
  value: AllowedThemeValue;
  storage: Storage;
}

function readSystemThemeStorage(): ThemeStorageRead | undefined {
  try {
    const storage = window.localStorage;
    const value = storage.getItem(THEME_KEY);
    if (value !== null && value !== "" && value !== "system") return undefined;
    return { value, storage };
  } catch {
    return undefined;
  }
}

function readSystemDark(): boolean | undefined {
  try {
    if (typeof window.matchMedia !== "function") return undefined;
    return window.matchMedia(SYSTEM_THEME_QUERY).matches;
  } catch {
    return undefined;
  }
}

function themeStorageEvent(oldValue: string | null, newValue: string, storageArea: Storage): StorageEvent {
  return new StorageEvent("storage", {
    key: THEME_KEY,
    oldValue,
    newValue,
    url: window.location.href,
    storageArea,
  });
}

function syncThemeColor(): void {
  try {
    const body = document.body;
    if (!body) return;
    const color = window.getComputedStyle(body).backgroundColor;
    if (!color || color === "transparent" || color === "rgba(0, 0, 0, 0)") return;
    let meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    if (!meta) {
      meta = document.createElement("meta");
      meta.setAttribute("name", "theme-color");
      document.head?.appendChild(meta);
    }
    if (meta.getAttribute("content") !== color) {
      meta.setAttribute("content", color);
    }
  } catch {
    return;
  }
}

function applyFallbackIfNeeded(wantDark: boolean): void {
  const root = document.documentElement;
  if (root.classList.contains("dark") === wantDark) return;
  root.classList.toggle("dark", wantDark);
  syncThemeColor();
}

export function mountSystemThemeSync(signal: AbortSignal): void {
  if (signal.aborted) return;

  const sync = () => {
    const theme = readSystemThemeStorage();
    if (!theme) return;
    const wantDark = readSystemDark();
    if (wantDark === undefined) return;
    if (document.documentElement.classList.contains("dark") === wantDark) return;

    const concreteTheme = wantDark ? "dark" : "light";
    try {
      window.dispatchEvent(themeStorageEvent(theme.value, concreteTheme, theme.storage));
      window.dispatchEvent(themeStorageEvent(concreteTheme, "system", theme.storage));
    } catch {
    }

    applyFallbackIfNeeded(wantDark);
    queueMicrotask(() => {
      if (signal.aborted) return;
      if (!readSystemThemeStorage()) return;
      applyFallbackIfNeeded(wantDark);
    });
  };

  const syncWhenVisible = () => {
    if (document.visibilityState === "visible") sync();
  };

  window.addEventListener("focus", sync);
  window.addEventListener("pageshow", sync);
  document.addEventListener("visibilitychange", syncWhenVisible);
  const timer = window.setInterval(syncWhenVisible, RESYNC_INTERVAL_MS);

  const cleanup = () => {
    window.clearInterval(timer);
    window.removeEventListener("focus", sync);
    window.removeEventListener("pageshow", sync);
    document.removeEventListener("visibilitychange", syncWhenVisible);
    signal.removeEventListener("abort", cleanup);
  };
  signal.addEventListener("abort", cleanup, { once: true });

  sync();
}

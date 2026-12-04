// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { mountSystemThemeSync } from "./system-theme-sync";

const THEME_KEY = "bb.theme";
const DARK_QUERY = "(prefers-color-scheme: dark)";

const controllers: AbortController[] = [];
const cleanups: Array<() => void> = [];

function mockSystemTheme(initialDark: boolean) {
  let currentDark = initialDark;
  const mock = vi.fn((query: string) => ({
    matches: currentDark,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }) as unknown as MediaQueryList);
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: mock,
  });
  return {
    mock,
    setDark(value: boolean) {
      currentDark = value;
    },
  };
}

function clearMatchMedia() {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: undefined,
  });
}

function mountSync() {
  const controller = new AbortController();
  controllers.push(controller);
  mountSystemThemeSync(controller.signal);
  return controller;
}

function captureStorageEvents() {
  const events: StorageEvent[] = [];
  const listener = (event: Event) => {
    events.push(event as StorageEvent);
  };
  window.addEventListener("storage", listener);
  cleanups.push(() => window.removeEventListener("storage", listener));
  return events;
}

function onStorage(listener: (event: StorageEvent) => void) {
  const wrapped = (event: Event) => listener(event as StorageEvent);
  window.addEventListener("storage", wrapped);
  cleanups.push(() => window.removeEventListener("storage", wrapped));
}

function setVisibilityState(state: DocumentVisibilityState) {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: state,
  });
  Object.defineProperty(document, "hidden", {
    configurable: true,
    value: state !== "visible",
  });
}

function resetDom() {
  document.documentElement.classList.remove("dark");
  document.head.querySelectorAll('meta[name="theme-color"]').forEach((meta) => meta.remove());
  document.body.removeAttribute("style");
  document.body.replaceChildren();
  setVisibilityState("visible");
}

async function flushMicrotasks() {
  await Promise.resolve();
  await Promise.resolve();
}

function expectStoragePair(events: StorageEvent[], initialValue: string | null, concreteTheme: string) {
  expect(events).toHaveLength(2);
  for (const event of events) {
    expect(event.type).toBe("storage");
    expect(event.key).toBe(THEME_KEY);
    expect(event.url).toBe(window.location.href);
    expect(event.storageArea).toBe(window.localStorage);
  }
  expect(events[0].oldValue).toBe(initialValue);
  expect(events[0].newValue).toBe(concreteTheme);
  expect(events[1].oldValue).toBe(concreteTheme);
  expect(events[1].newValue).toBe("system");
}

function prepareNoopTransition(mediaDark = false) {
  const media = mockSystemTheme(mediaDark);
  document.documentElement.classList.toggle("dark", mediaDark);
  const events = captureStorageEvents();
  mountSync();
  expect(events).toHaveLength(0);
  return { media, events };
}

afterEach(() => {
  controllers.splice(0).forEach((controller) => {
    if (!controller.signal.aborted) controller.abort();
  });
  cleanups.splice(0).reverse().forEach((cleanup) => cleanup());
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.localStorage.clear();
  resetDom();
  clearMatchMedia();
});

describe("system theme reconciliation", () => {
  it.each([
    { stored: null, systemDark: true, concreteTheme: "dark" },
    { stored: null, systemDark: false, concreteTheme: "light" },
    { stored: "", systemDark: true, concreteTheme: "dark" },
    { stored: "", systemDark: false, concreteTheme: "light" },
    { stored: "system", systemDark: true, concreteTheme: "dark" },
    { stored: "system", systemDark: false, concreteTheme: "light" },
  ])("synchronizes at mount with bb.theme=$stored toward $concreteTheme without mutating localStorage", ({ stored, systemDark, concreteTheme }) => {
    if (stored === null) window.localStorage.removeItem(THEME_KEY);
    else window.localStorage.setItem(THEME_KEY, stored);
    document.documentElement.classList.toggle("dark", !systemDark);
    const media = mockSystemTheme(systemDark);
    const storageLength = window.localStorage.length;
    const storageWrites = [
      vi.spyOn(Storage.prototype, "setItem"),
      vi.spyOn(Storage.prototype, "removeItem"),
      vi.spyOn(Storage.prototype, "clear"),
    ];
    const events = captureStorageEvents();

    mountSync();

    expect(media.mock).toHaveBeenCalledWith(DARK_QUERY);
    expectStoragePair(events, stored, concreteTheme);
    expect(document.documentElement.classList.contains("dark")).toBe(systemDark);
    expect(window.localStorage.length).toBe(storageLength);
    expect(window.localStorage.getItem(THEME_KEY)).toBe(stored);
    for (const write of storageWrites) expect(write).not.toHaveBeenCalled();
  });

  it.each([
    { systemDark: false },
    { systemDark: true },
  ])("is a complete no-op when media and .dark already match ($systemDark)", async ({ systemDark }) => {
    const media = mockSystemTheme(systemDark);
    document.documentElement.classList.toggle("dark", systemDark);
    const events = captureStorageEvents();
    const mutations: MutationRecord[] = [];
    const observer = new MutationObserver((records) => mutations.push(...records));
    observer.observe(document.documentElement, { attributes: true, childList: true, subtree: true });

    mountSync();
    await flushMicrotasks();
    observer.disconnect();

    expect(media.mock).toHaveBeenCalledTimes(1);
    expect(events).toHaveLength(0);
    expect(mutations).toEqual([]);
    expect(document.documentElement.classList.contains("dark")).toBe(systemDark);
    expect(document.head.querySelector('meta[name="theme-color"]')).toBeNull();
    expect(window.localStorage.getItem(THEME_KEY)).toBeNull();
  });

  it.each(["light", "dark"])("manual bb.theme=%s is a complete no-op", async (manualTheme) => {
    window.localStorage.setItem(THEME_KEY, manualTheme);
    document.documentElement.classList.remove("dark");
    const media = mockSystemTheme(true);
    const events = captureStorageEvents();
    const mutations: MutationRecord[] = [];
    const observer = new MutationObserver((records) => mutations.push(...records));
    observer.observe(document.documentElement, { attributes: true, childList: true, subtree: true });

    mountSync();
    await flushMicrotasks();
    observer.disconnect();

    expect(media.mock).not.toHaveBeenCalled();
    expect(events).toHaveLength(0);
    expect(mutations).toEqual([]);
    expect(document.documentElement.classList.contains("dark")).toBe(false);
    expect(document.head.querySelector('meta[name="theme-color"]')).toBeNull();
    expect(window.localStorage.getItem(THEME_KEY)).toBe(manualTheme);
  });

  it("fails closed when bb.theme cannot be read", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("storage denied");
    });
    document.documentElement.classList.remove("dark");
    const media = mockSystemTheme(true);
    const events = captureStorageEvents();

    mountSync();

    expect(media.mock).not.toHaveBeenCalled();
    expect(events).toHaveLength(0);
    expect(document.documentElement.classList.contains("dark")).toBe(false);
  });

  it("is a no-op when matchMedia is missing", () => {
    clearMatchMedia();
    document.documentElement.classList.remove("dark");
    const events = captureStorageEvents();

    mountSync();

    expect(events).toHaveLength(0);
    expect(document.documentElement.classList.contains("dark")).toBe(false);
  });

  it("is a no-op when matchMedia throws", () => {
    const media = mockSystemTheme(true);
    media.mock.mockImplementation(() => {
      throw new Error("media query failed");
    });
    document.documentElement.classList.remove("dark");
    const events = captureStorageEvents();

    mountSync();

    expect(events).toHaveLength(0);
    expect(document.documentElement.classList.contains("dark")).toBe(false);
  });
});

describe("sync triggers", () => {
  it("syncs on window focus using a fresh matchMedia read", () => {
    const { media, events } = prepareNoopTransition(false);
    media.setDark(true);

    window.dispatchEvent(new Event("focus"));

    expect(media.mock).toHaveBeenCalledTimes(2);
    expectStoragePair(events, null, "dark");
    expect(document.documentElement.classList.contains("dark")).toBe(true);
  });

  it("syncs on visibilitychange only when the document is visible", () => {
    const { media, events } = prepareNoopTransition(false);
    media.setDark(true);

    document.dispatchEvent(new Event("visibilitychange"));

    expectStoragePair(events, null, "dark");
    expect(document.documentElement.classList.contains("dark")).toBe(true);
  });

  it("does not sync on visibilitychange while hidden", () => {
    const { media, events } = prepareNoopTransition(false);
    media.setDark(true);
    setVisibilityState("hidden");
    media.mock.mockClear();

    document.dispatchEvent(new Event("visibilitychange"));

    expect(media.mock).not.toHaveBeenCalled();
    expect(events).toHaveLength(0);
    expect(document.documentElement.classList.contains("dark")).toBe(false);
  });

  it("syncs on pageshow", () => {
    const { media, events } = prepareNoopTransition(true);
    media.setDark(false);

    window.dispatchEvent(new Event("pageshow"));

    expectStoragePair(events, null, "light");
    expect(document.documentElement.classList.contains("dark")).toBe(false);
  });

  it("syncs on the 45 second interval while visible", () => {
    vi.useFakeTimers();
    const { media, events } = prepareNoopTransition(false);
    media.setDark(true);

    vi.advanceTimersByTime(44_999);
    expect(events).toHaveLength(0);
    vi.advanceTimersByTime(1);

    expectStoragePair(events, null, "dark");
    expect(document.documentElement.classList.contains("dark")).toBe(true);
  });

  it("skips interval ticks while hidden", () => {
    vi.useFakeTimers();
    const { media, events } = prepareNoopTransition(false);
    media.setDark(true);
    setVisibilityState("hidden");
    media.mock.mockClear();

    vi.advanceTimersByTime(90_000);

    expect(media.mock).not.toHaveBeenCalled();
    expect(events).toHaveLength(0);
    expect(document.documentElement.classList.contains("dark")).toBe(false);
  });
});

describe("fallback behavior", () => {
  it("applies the fallback when host storage listeners stay silent", () => {
    mockSystemTheme(true);
    document.documentElement.classList.remove("dark");
    captureStorageEvents();

    mountSync();

    expect(document.documentElement.classList.contains("dark")).toBe(true);
  });

  it("reapplies the class immediately when the second storage event rolls it back", () => {
    mockSystemTheme(true);
    document.documentElement.classList.remove("dark");
    onStorage((event) => {
      if (event.newValue === "dark") document.documentElement.classList.add("dark");
      if (event.newValue === "system") document.documentElement.classList.remove("dark");
    });

    mountSync();

    expect(document.documentElement.classList.contains("dark")).toBe(true);
  });

  it("reapplies the class in a microtask when the host rolls it back asynchronously", async () => {
    mockSystemTheme(true);
    document.documentElement.classList.remove("dark");
    onStorage((event) => {
      if (event.newValue !== "system") return;
      document.documentElement.classList.add("dark");
      queueMicrotask(() => document.documentElement.classList.remove("dark"));
    });

    mountSync();
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    await flushMicrotasks();

    expect(document.documentElement.classList.contains("dark")).toBe(true);
  });

  it("applies the fallback when the StorageEvent constructor throws", () => {
    mockSystemTheme(true);
    document.documentElement.classList.remove("dark");
    const events = captureStorageEvents();
    vi.stubGlobal("StorageEvent", class {
      constructor() {
        throw new Error("StorageEvent unavailable");
      }
    });

    mountSync();

    expect(events).toHaveLength(0);
    expect(document.documentElement.classList.contains("dark")).toBe(true);
  });

  it("applies the fallback when dispatching a storage event throws", () => {
    mockSystemTheme(true);
    document.documentElement.classList.remove("dark");
    const events = captureStorageEvents();
    vi.spyOn(window, "dispatchEvent").mockImplementation(() => {
      throw new Error("dispatch failed");
    });

    mountSync();

    expect(events).toHaveLength(0);
    expect(document.documentElement.classList.contains("dark")).toBe(true);
  });

  it("creates meta theme-color from the opaque computed body background", () => {
    document.body.style.backgroundColor = "rgb(18, 18, 18)";
    const expected = window.getComputedStyle(document.body).backgroundColor;
    mockSystemTheme(true);
    document.documentElement.classList.remove("dark");

    mountSync();

    const meta = document.head.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    expect(expected).not.toBe("rgba(0, 0, 0, 0)");
    expect(meta).not.toBeNull();
    expect(meta?.getAttribute("content")).toBe(expected);
  });

  it("updates an existing meta theme-color instead of duplicating it", () => {
    document.body.style.backgroundColor = "rgb(18, 18, 18)";
    const expected = window.getComputedStyle(document.body).backgroundColor;
    const meta = document.createElement("meta");
    meta.setAttribute("name", "theme-color");
    meta.setAttribute("content", "stale");
    document.head.appendChild(meta);
    mockSystemTheme(true);
    document.documentElement.classList.remove("dark");

    mountSync();

    expect(document.head.querySelectorAll('meta[name="theme-color"]')).toHaveLength(1);
    expect(meta.getAttribute("content")).toBe(expected);
  });

  it("does not overwrite meta theme-color with a transparent background", () => {
    const meta = document.createElement("meta");
    meta.setAttribute("name", "theme-color");
    meta.setAttribute("content", "unchanged");
    document.head.appendChild(meta);
    mockSystemTheme(true);
    document.documentElement.classList.remove("dark");

    mountSync();

    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(document.head.querySelectorAll('meta[name="theme-color"]')).toHaveLength(1);
    expect(meta.getAttribute("content")).toBe("unchanged");
  });
});

describe("cleanup and abort safety", () => {
  it("removes listeners and clears the interval on abort", () => {
    vi.useFakeTimers();
    const { media, events } = prepareNoopTransition(false);
    const controller = controllers[controllers.length - 1];
    media.setDark(true);
    media.mock.mockClear();

    controller.abort();
    window.dispatchEvent(new Event("focus"));
    window.dispatchEvent(new Event("pageshow"));
    document.dispatchEvent(new Event("visibilitychange"));
    vi.advanceTimersByTime(180_000);

    expect(media.mock).not.toHaveBeenCalled();
    expect(events).toHaveLength(0);
    expect(document.documentElement.classList.contains("dark")).toBe(false);
  });

  it("remounts independently after abort without duplicating storage events", () => {
    const { media, events } = prepareNoopTransition(false);
    const first = controllers[controllers.length - 1];
    first.abort();
    media.setDark(true);
    media.mock.mockClear();

    mountSync();
    window.dispatchEvent(new Event("focus"));

    expect(media.mock).toHaveBeenCalledTimes(2);
    expect(events).toHaveLength(2);
    expect(document.documentElement.classList.contains("dark")).toBe(true);
  });

  it("does nothing when mounted with an already aborted signal", () => {
    const media = mockSystemTheme(true);
    document.documentElement.classList.remove("dark");
    const events = captureStorageEvents();
    const controller = new AbortController();
    controller.abort();

    mountSystemThemeSync(controller.signal);

    expect(media.mock).not.toHaveBeenCalled();
    expect(events).toHaveLength(0);
    expect(document.documentElement.classList.contains("dark")).toBe(false);
  });

  it("does not apply the microtask fallback after abort", async () => {
    mockSystemTheme(true);
    document.documentElement.classList.remove("dark");
    onStorage((event) => {
      if (event.newValue === "system") document.documentElement.classList.add("dark");
    });
    const controller = mountSync();
    expect(document.documentElement.classList.contains("dark")).toBe(true);

    controller.abort();
    document.documentElement.classList.remove("dark");
    await flushMicrotasks();

    expect(document.documentElement.classList.contains("dark")).toBe(false);
  });

  it("does not apply the microtask fallback after the user selects a manual theme", async () => {
    mockSystemTheme(true);
    document.documentElement.classList.remove("dark");
    onStorage((event) => {
      if (event.newValue === "system") document.documentElement.classList.add("dark");
    });
    mountSync();
    expect(document.documentElement.classList.contains("dark")).toBe(true);

    window.localStorage.setItem(THEME_KEY, "dark");
    document.documentElement.classList.remove("dark");
    await flushMicrotasks();

    expect(document.documentElement.classList.contains("dark")).toBe(false);
  });
});

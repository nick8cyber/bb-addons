import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as z from "zod";

const pluginDir = path.dirname(new URL(import.meta.url).pathname);
const bundle = fs.readFileSync(path.join(pluginDir, "app.bundle.js"), "utf8");

function extractFunctionSource(src: string, name: string): string {
  const marker = `function ${name}(`;
  const start = src.indexOf(marker);
  if (start < 0) throw new Error(`cannot locate ${marker} in app.bundle.js`);
  let parenDepth = 0;
  let argsEnd = -1;
  for (let i = start + marker.length - 1; i < src.length; i += 1) {
    if (src[i] === "(") parenDepth++;
    else if (src[i] === ")") {
      parenDepth--;
      if (parenDepth === 0) {
        argsEnd = i;
        break;
      }
    }
  }
  const braceStart = src.indexOf("{", argsEnd);
  let depth = 0;
  let end = -1;
  let quote = "";
  let escaped = false;
  for (let i = braceStart; i < src.length; i += 1) {
    const c = src[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === quote) quote = "";
      continue;
    }
    if (c === '"' || c === "'" || c === "`") quote = c;
    else if (c === "{") depth += 1;
    else if (c === "}") {
      depth -= 1;
      if (depth === 0) {
        end = i + 1;
        break;
      }
    }
  }
  if (end < 0) throw new Error(`unterminated function ${name}`);
  return src.slice(start, end);
}

function extractClientSchemas(): { zm: z.ZodType; Um: z.ZodType } {
  const decl = /(?:var |,)([A-Za-z_$][\w$]*)=([A-Za-z_$][\w$]*)\.discriminatedUnion\("status"/.exec(bundle);
  if (!decl) throw new Error("cannot locate schema var statement");
  const zodAlias = decl[2]!;
  const varStart = bundle.lastIndexOf("var ", decl.index);
  let depth = 0;
  let end = -1;
  let quote = "";
  let escaped = false;
  for (let i = varStart; i < bundle.length; i += 1) {
    const c = bundle[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === quote) quote = "";
      continue;
    }
    if (c === '"' || c === "'" || c === "`") quote = c;
    else if (c === "(" || c === "[" || c === "{") depth += 1;
    else if (c === ")" || c === "]" || c === "}") depth -= 1;
    else if (c === ";" && depth === 0) {
      end = i;
      break;
    }
  }
  const statement = bundle.slice(varStart, end);
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  return new Function(zodAlias, `${statement}; return { zm, Um };`)(z) as {
    zm: z.ZodType;
    Um: z.ZodType;
  };
}

function extractRefreshUsageMount(): string {
  const marker = 'e.contentScripts.register({id:"refresh-usage",';
  const start = bundle.indexOf(marker);
  if (start < 0) throw new Error("cannot locate refresh-usage contentScript");
  const mountStart = bundle.indexOf("mount({signal:t}){", start);
  const braceStart = bundle.indexOf("{", mountStart + "mount({signal:t})".length);
  let depth = 0;
  let end = -1;
  let quote = "";
  let escaped = false;
  for (let i = braceStart; i < bundle.length; i += 1) {
    const c = bundle[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === quote) quote = "";
      continue;
    }
    if (c === '"' || c === "'" || c === "`") quote = c;
    else if (c === "{") depth += 1;
    else if (c === "}") {
      depth -= 1;
      if (depth === 0) {
        end = i + 1;
        break;
      }
    }
  }
  return `function mountRefreshUsage({signal:t})${bundle.slice(braceStart, end)}`;
}

function makeSampleSnapshot(usedPercent = 25, machineId = "main") {
  return {
    machines: [
      {
        id: machineId,
        displayName: "Main",
        status: "connected",
        server: true,
        error: null,
        updatedAtMs: 1_700_000_000_000,
        providers: [
          {
            id: "codex:1",
            providerId: "codex",
            accountLabel: null,
            displayName: "Codex",
            logoUrl: null,
            icon: null,
            strings: { iconTint: null },
            signInHint: "Sign in",
            expiredHint: "Expired",
            usage: {
              status: "ok",
              accountEmail: null,
              planLabel: "Plus",
              install: null,
              windows: [{ label: "Weekly limit", usedPercent, resetsAt: null, cost: null }],
            },
            warning: null,
            accountKey: null,
            observedAt: 1_700_000_000_000,
          },
        ],
      },
    ],
  };
}

function createFakeEventTarget() {
  const listeners = new Map<string, Set<(...args: any[]) => void>>();
  return {
    listeners,
    addEventListener(type: string, fn: (...args: any[]) => void) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener(type: string, fn: (...args: any[]) => void) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(type: string, event?: any) {
      for (const fn of [...(listeners.get(type) ?? [])]) {
        fn(event ?? { type });
      }
    },
    count(type: string) {
      return listeners.get(type)?.size ?? 0;
    },
  };
}

function createClientRuntimeHarness(options: {
  initialStorage?: Record<string, string>;
  throwingStorage?: boolean;
  visibilityState?: "visible" | "hidden";
  fetchImpl?: (...args: any[]) => Promise<any>;
} = {}) {
  const { zm, Um } = extractClientSchemas();
  const storageMap = new Map<string, string>(Object.entries(options.initialStorage ?? {}));
  const localStorageMock = options.throwingStorage
    ? {
        getItem: () => {
          throw new Error("SecurityError");
        },
        setItem: () => {
          throw new Error("QuotaExceededError");
        },
      }
    : {
        getItem: vi.fn((k: string) => storageMap.get(k) ?? null),
        setItem: vi.fn((k: string, v: string) => {
          storageMap.set(k, v);
        }),
      };

  const docEvents = createFakeEventTarget();
  const winEvents = createFakeEventTarget();
  const mockDoc = {
    visibilityState: options.visibilityState ?? "visible",
    addEventListener: docEvents.addEventListener,
    removeEventListener: docEvents.removeEventListener,
  };
  const mockWin = {
    setTimeout: (...args: Parameters<typeof setTimeout>) => setTimeout(...args),
    clearTimeout: (...args: Parameters<typeof clearTimeout>) => clearTimeout(...args),
    setInterval: (...args: Parameters<typeof setInterval>) => setInterval(...args),
    clearInterval: (...args: Parameters<typeof clearInterval>) => clearInterval(...args),
    addEventListener: winEvents.addEventListener,
    removeEventListener: winEvents.removeEventListener,
  };
  const mockFetch = vi.fn(
    options.fetchImpl ??
      (async () => ({
        ok: true,
        status: 200,
        json: async () => ({ ok: true, result: makeSampleSnapshot() }),
      })),
  );
  const mockConsole = { warn: vi.fn() };

  const fns = [
    "readCachedUsageSnapshot",
    "writeCachedUsageSnapshot",
    "p0ScopeKey",
    "waitRetryDelay",
    "ue",
    "Wm",
    "St",
    "Km",
    "p0",
  ]
    .map((n) => extractFunctionSource(bundle, n))
    .join("\n");
  const mountRefreshSrc = extractRefreshUsageMount();

  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  const factory = new Function(
    "zm",
    "Um",
    "localStorage",
    "document",
    "window",
    "fetch",
    "console",
    `
    var USAGE_SNAPSHOT_KEY="bb_usage_pro_snapshot_v1",USAGE_SNAPSHOT_TTL_MS=216e5,USAGE_RETRY_DELAYS_MS=[1200,3000],USAGE_WAKE_DEBOUNCE_MS=400;
    var Ft=2*6e4,wt=5*6e4,Je=30*6e4,m0=new Set;
    ${fns}
    var Cu={data:readCachedUsageSnapshot(),error:null,isRefreshing:!1},Qu=0,kt=null,It=new Map,selectedTabId="codex",needsWakeRefresh=!1,p0InFlight=new Map;
    ${mountRefreshSrc}
    return {
      readCachedUsageSnapshot,
      writeCachedUsageSnapshot,
      p0ScopeKey,
      p0,
      St,
      Wm,
      ue,
      mountRefreshUsage,
      getNeedsWakeRefresh: () => needsWakeRefresh,
      setNeedsWakeRefresh: (v) => { needsWakeRefresh = v; },
      getInFlightSize: () => p0InFlight.size,
      getQu: () => Qu,
      setCu: (next) => { Cu = next; },
    };
    `,
  );

  const api = factory(zm, Um, localStorageMock, mockDoc, mockWin, mockFetch, mockConsole);
  return {
    api,
    storageMap,
    localStorageMock,
    docEvents,
    winEvents,
    mockDoc,
    mockWin,
    mockFetch,
    mockConsole,
  };
}

function findNodes(node: any, predicate: (n: any) => boolean): any[] {
  const hits: any[] = [];
  const walk = (n: any) => {
    if (!n || typeof n !== "object") return;
    if (Array.isArray(n)) {
      n.forEach(walk);
      return;
    }
    if (predicate(n)) hits.push(n);
    if (n.props && n.props.children) walk(n.props.children);
  };
  walk(node);
  return hits;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("PLUG-668 client mobile/PWA resilience", () => {
  it("AC-9 & AC-10: hydrates Cu.data from valid localStorage cache, writes on non-empty p0, and fails open on corrupt/expired/throwing storage", async () => {
    const validSnap = makeSampleSnapshot(33);
    const key = "bb_usage_pro_snapshot_v1";

    // 1. Valid cached snapshot hydrates Cu.data at module startup
    const hValid = createClientRuntimeHarness({
      initialStorage: {
        [key]: JSON.stringify({ savedAtMs: Date.now() - 60_000, data: validSnap }),
      },
    });
    expect(hValid.api.St().data).toEqual(validSnap);

    // 2. Successful p0 (both full and partial with machines.length > 0) updates localStorage
    const freshSnap = makeSampleSnapshot(77);
    hValid.mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, result: freshSnap }),
    });
    await hValid.api.p0({
      force: false,
      machineIds: ["main"],
      providerId: "codex",
      maxAgeMs: 120_000,
    });
    const stored = JSON.parse(hValid.storageMap.get(key)!);
    expect(stored.data).toEqual(freshSnap);

    // 3. Expired (> 6h), corrupt JSON, schema-invalid, empty machines, throwing localStorage all fail-open -> data: null
    for (const bad of [
      "{corrupt-json",
      JSON.stringify({ savedAtMs: Date.now() - 21_600_001, data: validSnap }),
      JSON.stringify({ savedAtMs: Date.now(), data: { machines: [{ broken: true }] } }),
      JSON.stringify({ savedAtMs: Date.now(), data: { machines: [] } }),
    ]) {
      const hBad = createClientRuntimeHarness({ initialStorage: { [key]: bad } });
      expect(hBad.api.St().data).toBeNull();
    }

    const hThrow = createClientRuntimeHarness({ throwingStorage: true });
    expect(hThrow.api.St().data).toBeNull();
    await expect(
      hThrow.api.p0({ force: false, machineIds: null, providerId: null, maxAgeMs: 120_000 }),
    ).resolves.toBeUndefined();
    expect(hThrow.api.St().data).toEqual(makeSampleSnapshot());
  });

  it("AC-10: Vm hydrates initial machines from cache without cancelling background getUsage and persists non-empty response", async () => {
    const srcVm = extractFunctionSource(bundle, "Vm");
    const srcConfigured = extractFunctionSource(bundle, "configuredMachines");
    const srcAllSel = extractFunctionSource(bundle, "allMachinesSelected");
    const cachedSnap = makeSampleSnapshot(19);
    const freshSnap = makeSampleSnapshot(64);
    const written: any[] = [];
    const calls: any[] = [];
    let initialStateSeen: any = null;

    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    const runVm = new Function(
      "cachedSnap",
      "freshSnap",
      "written",
      "calls",
      "onInit",
      `
      let effectCb = null;
      let machinesState = null;
      const window = { setInterval: () => 1, clearInterval: () => {} };
      const document = { visibilityState: "visible" };
      const Cl = () => ({
        call: async (method, args) => {
          calls.push({ method, args });
          return freshSnap;
        }
      });
      const G = (init) => {
        if (Array.isArray(init)) {
          if (machinesState === null) {
            machinesState = init;
            onInit(init);
          }
          return [machinesState, (next) => { machinesState = typeof next === "function" ? next(machinesState) : next; }];
        }
        let v = init;
        return [v, (next) => { v = typeof next === "function" ? next(v) : next; }];
      };
      const tu = (init) => ({ current: init });
      const pu = (cb) => { effectCb = cb; };
      const p = (type, props) => ({ type, props });
      const Jm = (props) => ({ type: "Jm", props });
      const ALL_MACHINES_ID = "all";
      const Cu = { data: null };
      const tt = (ms, id) => ms.find(m => m.id === id);
      const readCachedUsageSnapshot = () => cachedSnap;
      const writeCachedUsageSnapshot = (d) => written.push(d);
      ${srcConfigured}
      ${srcAllSel}
      ${srcVm}
      Vm();
      return { effectCb, getMachines: () => machinesState };
      `,
    );

    const out = runVm(cachedSnap, freshSnap, written, calls, (init: any) => {
      initialStateSeen = init;
    });
    expect(initialStateSeen).toEqual(cachedSnap.machines);
    await out.effectCb();
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe("getUsage");
    expect(out.getMachines()).toEqual(freshSnap.machines);
    expect(written).toEqual([freshSnap]);
  });

  it("AC-11, AC-17, AC-18: Ym recovers on open when data/scope is null or error!=null, renders Retry button and ClaudeKeyToggle at g===null", () => {
    const srcYm = extractFunctionSource(bundle, "Ym");
    const helpers = [
      "PiUltraSection",
      "formatWindowLabel",
      "sortUsageWindows",
      "logicalMachines",
      "machineProviderAccounts",
      "normalizeLogicalAccountKey",
      "machineSpecificPlanLabel",
      "nonMachinePlanLabel",
      "logicalWindowsForRow",
      "logicalEntryUsable",
      "compareLogicalObservations",
      "logicalQuotaPlanLabel",
      "completeLogicalQuota",
      "buildLogicalQuotas",
      "machinesNeedingStatusRows",
      "accountRotationWindows",
      "machineWorstPct",
      "freestMachine",
      "configuredMachines",
      "allMachinesSelected",
      "providerTabsFor",
      "failedSourceMachines",
      "offlineMachineText",
      "logicalProviderTabTone",
      "Nm",
    ]
      .map((n) => extractFunctionSource(bundle, n))
      .join("\n");

    const mountYm = (opts: {
      snapshot: { data: any; error: string | null; isRefreshing: boolean };
      refreshEnabled?: boolean;
      selectedTab?: string | null;
      machineSelection?: string | null;
    }) => {
      const p0Calls: any[] = [];
      const effects: Array<{ cb: () => any; deps: any[] }> = [];
      const winEvents = createFakeEventTarget();
      const intervals: Array<{ cb: () => void; ms: number; cleared: boolean }> = [];
      const mockWin = {
        setInterval: (cb: () => void, ms: number) => {
          const entry = { cb, ms, cleared: false };
          intervals.push(entry);
          return entry;
        },
        clearInterval: (entry: any) => {
          if (entry) entry.cleared = true;
        },
        addEventListener: winEvents.addEventListener,
        removeEventListener: winEvents.removeEventListener,
      };
      const mockDoc = { visibilityState: "visible" };

      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const fn = new Function(
        "opts",
        "p0Calls",
        "effects",
        "window",
        "document",
        `
        let selectedTabId = opts.selectedTab ?? "codex";
        let kt = opts.machineSelection ?? null;
        const ALL_MACHINES_ID = "all";
        const W = { refreshFailed: "refreshFailed", loadFailed: "loadFailed", loading: "Loading usage…", noSources: "No usage sources available." };
        const Ft = 120000;
        const c0 = (arr) => Array.isArray(arr) && arr.length > 0;
        const T4 = () => "disc";
        const P4 = () => "noprov";
        const Nu = () => "id";
        const p0 = (args) => { p0Calls.push(args); };
        const J = (f) => f;
        const G = (init) => [init, () => {}];
        const pu = (cb, deps) => { effects.push({ cb, deps }); };
        const Ou = (f) => f();
        const useHideClaude = () => [false, () => {}];
        const tt = (ms, id) => ms?.find(m => m.id === id) ?? ms?.[0] ?? null;
        const w = (...a) => a.filter(Boolean).join(" ");
        const getHideClaude = () => false;
        const Nt = (pr) => ({ type: "Nt", props: pr });
        const Hm = (pr) => ({ type: "Hm", props: pr });
        const K = (pr) => ({ type: "Icon", props: pr });
        const M4 = (pr) => ({ type: "M4", props: pr });
        const MachineSectionAll = (pr) => ({ type: "MachineSectionAll", props: pr });
        const MachineStatusRow = (pr) => ({ type: "MachineStatusRow", props: pr });
        const LogicalQuotaCard = (pr) => ({ type: "LogicalQuotaCard", props: pr });
        const MachineSectionHeader = (pr) => ({ type: "MachineSectionHeader", props: pr });
        const UsageAccountCard = (pr) => ({ type: "UsageAccountCard", props: pr });
        const ClaudeKeyToggle = (pr) => ({ type: "ClaudeKeyToggle", props: pr });
        const jt = "Fragment";
        const p = (type, props, key) => typeof type === "function" ? type({ ...props, key }) : ({ type, props: { ...props, key } });
        const A = (type, props, key) => typeof type === "function" ? type({ ...props, key }) : ({ type, props: { ...props, key } });
        ${helpers}
        ${srcYm}
        return Ym({ dismiss: () => {}, snapshot: opts.snapshot, threadMachineId: "main", refreshEnabled: opts.refreshEnabled ?? true });
        `,
      );

      const tree = fn(opts, p0Calls, effects, mockWin, mockDoc);
      return { tree, p0Calls, effects, winEvents, intervals };
    };

    // 1. Cold error state (data: null, error: "Couldn't refresh usage.", isRefreshing: false)
    const coldErr = mountYm({
      snapshot: { data: null, error: "Couldn’t refresh usage.", isRefreshing: false },
      refreshEnabled: true,
    });
    // Effect #1 is the refresh effect (effect #0 is the 60s clock tick)
    const refreshEff = coldErr.effects[1]!;
    // t.error must NOT be in deps!
    expect(refreshEff.deps).not.toContain("Couldn’t refresh usage.");
    const cleanup = refreshEff.cb();
    expect(coldErr.p0Calls).toEqual([
      { force: false, machineIds: null, providerId: null, maxAgeMs: 120_000 },
    ]);
    coldErr.winEvents.dispatch("focus");
    coldErr.winEvents.dispatch("online");
    expect(coldErr.p0Calls).toHaveLength(3);
    cleanup();
    expect(coldErr.winEvents.count("focus")).toBe(0);
    expect(coldErr.winEvents.count("online")).toBe(0);
    expect(coldErr.intervals.every((it) => it.cleared)).toBe(true);

    // AC-17: Retry button inside [role="tabpanel"]
    const tabPanel = (coldErr.tree.props.children as any[]).find(
      (c) => c?.props?.role === "tabpanel",
    );
    const retryButtons = findNodes(
      tabPanel,
      (n) => n.type === "button" && n.props?.["data-usage-pro-retry"] === "",
    );
    expect(retryButtons).toHaveLength(1);
    expect(retryButtons[0].props.children).toBe("Повторить");
    expect(retryButtons[0].props.className).toContain("min-h-9");
    coldErr.p0Calls.length = 0;
    retryButtons[0].props.onClick();
    expect(coldErr.p0Calls).toEqual([
      { force: true, machineIds: null, providerId: null, maxAgeMs: 0 },
    ]);

    // AC-18: ClaudeKeyToggle mounted in bottom slot of root (outside tabpanel) when g === null
    const rootToggles = (coldErr.tree.props.children as any[]).filter(
      (c) => c?.type === "ClaudeKeyToggle",
    );
    expect(rootToggles).toHaveLength(1);
    expect(findNodes(tabPanel, (n) => n.type === "ClaudeKeyToggle")).toHaveLength(0);

    // AC-12 & AC-17: When isRefreshing === true and data === null -> shows Loading usage…, hides Retry button
    const coldLoading = mountYm({
      snapshot: { data: null, error: null, isRefreshing: true },
      refreshEnabled: false,
    });
    const loadingM4 = findNodes(coldLoading.tree, (n) => n.type === "M4");
    expect(loadingM4[0].props.message).toBe("Loading usage…");
    expect(loadingM4[0].props.loading).toBe(true);
    expect(
      findNodes(coldLoading.tree, (n) => n.props?.["data-usage-pro-retry"] === ""),
    ).toHaveLength(0);

    // AC-11: refreshEnabled: false exits without calling p0
    coldLoading.effects[1]!.cb();
    expect(coldLoading.p0Calls).toHaveLength(0);

    // AC-11 & AC-17 & AC-18: With data + error (codex tab) -> runs p0 on mount, hides Retry button, hides ClaudeKeyToggle
    const warmErr = mountYm({
      snapshot: { data: makeSampleSnapshot(30), error: "stale", isRefreshing: false },
      refreshEnabled: true,
      selectedTab: "codex",
    });
    const warmCleanup = warmErr.effects[1]!.cb();
    expect(warmErr.p0Calls).toEqual([
      { force: false, machineIds: ["main"], providerId: "codex", maxAgeMs: 120_000 },
    ]);
    expect(warmErr.effects[1]!.deps).not.toContain("stale");
    warmCleanup();
    expect(
      findNodes(warmErr.tree, (n) => n.props?.["data-usage-pro-retry"] === ""),
    ).toHaveLength(0);
    expect(findNodes(warmErr.tree, (n) => n.type === "ClaudeKeyToggle")).toHaveLength(0);
  });

  it("AC-12 & AC-13: p0 sets isRefreshing=true on cold force:false and deduplicates parallel force:false requests", async () => {
    let resolveFetch!: (val: any) => void;
    const h = createClientRuntimeHarness({
      fetchImpl: () =>
        new Promise((res) => {
          resolveFetch = res;
        }),
    });

    const p1 = h.api.p0({
      force: false,
      machineIds: null,
      providerId: null,
      maxAgeMs: 120_000,
    });
    // AC-12: cold start sets isRefreshing = true even when force: false
    expect(h.api.St().isRefreshing).toBe(true);

    // AC-13: parallel narrow force:false while full [null,null] is in-flight shares the same promise
    const p2 = h.api.p0({
      force: false,
      machineIds: ["main"],
      providerId: "codex",
      maxAgeMs: 120_000,
    });
    expect(p2).toBe(p1);
    expect(h.mockFetch).toHaveBeenCalledTimes(1);

    resolveFetch({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, result: makeSampleSnapshot(55) }),
    });
    await Promise.all([p1, p2]);
    expect(h.api.St().isRefreshing).toBe(false);
    expect(h.api.getInFlightSize()).toBe(0);

    // Parallel narrow calls with unsorted machineIds dedupe, while force:true always runs separately
    const resolves: Array<(v: any) => void> = [];
    h.mockFetch.mockImplementation(
      () =>
        new Promise((res) => {
          resolves.push(res);
        }),
    );

    const n1 = h.api.p0({ force: false, machineIds: ["b", "a"], providerId: "codex", maxAgeMs: 120_000 });
    const n2 = h.api.p0({ force: false, machineIds: ["a", "b"], providerId: "codex", maxAgeMs: 120_000 });
    expect(n2).toBe(n1);
    expect(h.mockFetch).toHaveBeenCalledTimes(2); // 1 from earlier + 1 for n1

    const f1 = h.api.p0({ force: true, machineIds: ["a", "b"], providerId: "codex", maxAgeMs: 0 });
    expect(f1).not.toBe(n1);
    expect(h.mockFetch).toHaveBeenCalledTimes(3);

    for (const r of resolves) {
      r({ ok: true, status: 200, json: async () => ({ ok: true, result: makeSampleSnapshot(60) }) });
    }
    await Promise.all([n1, f1]);
    expect(h.api.St().isRefreshing).toBe(false);
    expect(h.api.getInFlightSize()).toBe(0);
  });

  it("AC-14 & AC-15: retries network/502/503/504 up to 2 times (1200ms, 3000ms), cancels on abort/hidden, skips retry on 400/404, and suppresses errors when hidden", async () => {
    vi.useFakeTimers();

    // 1. Network Load failed -> 503 -> success on 3rd attempt (delays 1200ms, 3000ms)
    const hRetry = createClientRuntimeHarness();
    hRetry.mockFetch
      .mockRejectedValueOnce(new TypeError("Load failed"))
      .mockResolvedValueOnce({ ok: false, status: 503, json: async () => ({}) })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ ok: true, result: makeSampleSnapshot(44) }),
      });

    const pRecover = hRetry.api.p0({
      force: false,
      machineIds: null,
      providerId: null,
      maxAgeMs: 120_000,
    });
    await Promise.resolve();
    expect(hRetry.mockFetch).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1_200);
    expect(hRetry.mockFetch).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(3_000);
    await pRecover;
    expect(hRetry.mockFetch).toHaveBeenCalledTimes(3);
    expect(hRetry.api.St().data).toEqual(makeSampleSnapshot(44));
    expect(hRetry.api.St().error).toBeNull();
    expect(hRetry.api.getNeedsWakeRefresh()).toBe(false);

    // 2. Abort during retry pause cancels timer immediately without writing Cu.error
    const hAbort = createClientRuntimeHarness();
    hAbort.mockFetch.mockRejectedValueOnce(new TypeError("Load failed"));
    const ac = new AbortController();
    const pAbort = hAbort.api.p0({
      force: false,
      machineIds: null,
      providerId: null,
      maxAgeMs: 120_000,
      signal: ac.signal,
    });
    await Promise.resolve();
    ac.abort();
    await pAbort;
    expect(hAbort.mockFetch).toHaveBeenCalledTimes(1);
    expect(hAbort.api.St().error).toBeNull();
    expect(vi.getTimerCount()).toBe(0);

    // 3. Transition to hidden during retry pause cancels retry, sets needsWakeRefresh=true, writes no Cu.error
    const hHidePause = createClientRuntimeHarness();
    hHidePause.mockFetch.mockResolvedValueOnce({ ok: false, status: 502, json: async () => ({}) });
    const pHidePause = hHidePause.api.p0({
      force: false,
      machineIds: null,
      providerId: null,
      maxAgeMs: 120_000,
    });
    await Promise.resolve();
    await Promise.resolve();
    hHidePause.mockDoc.visibilityState = "hidden";
    hHidePause.docEvents.dispatch("visibilitychange");
    await pHidePause;
    expect(hHidePause.mockFetch).toHaveBeenCalledTimes(1);
    expect(hHidePause.api.St().error).toBeNull();
    expect(hHidePause.api.getNeedsWakeRefresh()).toBe(true);

    // 4. HTTP 400 and 404 do NOT retry
    for (const status of [400, 404]) {
      const hNoRetry = createClientRuntimeHarness();
      hNoRetry.mockFetch.mockResolvedValueOnce({ ok: false, status, json: async () => ({}) });
      await hNoRetry.api.p0({
        force: false,
        machineIds: null,
        providerId: null,
        maxAgeMs: 120_000,
      });
      expect(hNoRetry.mockFetch).toHaveBeenCalledTimes(1);
      expect(hNoRetry.api.St().error).toBe("Couldn’t refresh usage.");
    }

    // 5. AC-15: Failure while document.visibilityState === "hidden" preserves Cu.data, writes no Cu.error, sets needsWakeRefresh=true
    const cachedSnap = makeSampleSnapshot(22);
    const hHidden = createClientRuntimeHarness({ visibilityState: "hidden" });
    hHidden.api.setCu({ data: cachedSnap, error: null, isRefreshing: false });
    hHidden.mockFetch.mockRejectedValueOnce(new TypeError("Load failed"));
    await hHidden.api.p0({
      force: false,
      machineIds: null,
      providerId: null,
      maxAgeMs: 120_000,
    });
    expect(hHidden.api.St().data).toEqual(cachedSnap);
    expect(hHidden.api.St().error).toBeNull();
    expect(hHidden.api.getNeedsWakeRefresh()).toBe(true);

    // Subsequent success resets needsWakeRefresh=false
    hHidden.mockDoc.visibilityState = "visible";
    hHidden.mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, result: makeSampleSnapshot(28) }),
    });
    await hHidden.api.p0({
      force: false,
      machineIds: null,
      providerId: null,
      maxAgeMs: 120_000,
    });
    expect(hHidden.api.getNeedsWakeRefresh()).toBe(false);
  });

  it("AC-16: refresh-usage handles hidden mount, collapses wake burst via 400ms debounce, cancels on re-hide, and cleans up all listeners", async () => {
    vi.useFakeTimers();

    // 1. Mount in already-hidden tab -> sets needsWakeRefresh=true without immediate fetch
    const h = createClientRuntimeHarness({ visibilityState: "hidden" });
    const ac = new AbortController();
    const unmount = h.api.mountRefreshUsage({ signal: ac.signal });

    expect(h.mockFetch).toHaveBeenCalledTimes(0);
    expect(h.api.getNeedsWakeRefresh()).toBe(true);

    // Wake burst: visibilitychange -> visible + focus + online within 100ms collapses into 1 p0 after 400ms
    h.mockDoc.visibilityState = "visible";
    h.docEvents.dispatch("visibilitychange");
    await vi.advanceTimersByTimeAsync(100);
    h.winEvents.dispatch("focus");
    await vi.advanceTimersByTimeAsync(100);
    h.winEvents.dispatch("online");
    expect(h.mockFetch).toHaveBeenCalledTimes(0);

    await vi.advanceTimersByTimeAsync(399);
    expect(h.mockFetch).toHaveBeenCalledTimes(0);

    await vi.advanceTimersByTimeAsync(1);
    await Promise.resolve();
    await Promise.resolve();
    expect(h.mockFetch).toHaveBeenCalledTimes(1);
    expect(h.api.getNeedsWakeRefresh()).toBe(false);

    // 2. Short hide (< 5 min) with healthy data & no error & no needsWakeRefresh -> NO fetch on wake
    h.mockDoc.visibilityState = "hidden";
    h.docEvents.dispatch("visibilitychange");
    await vi.advanceTimersByTimeAsync(60_000);
    h.mockDoc.visibilityState = "visible";
    h.docEvents.dispatch("visibilitychange");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.mockFetch).toHaveBeenCalledTimes(1);

    // 3. Re-hiding before 400ms debounce fires cancels timer and preserves needsWakeRefresh
    h.api.setCu({ ...h.api.St(), error: "stale error" });
    h.winEvents.dispatch("focus");
    await vi.advanceTimersByTimeAsync(200);
    h.mockDoc.visibilityState = "hidden";
    h.docEvents.dispatch("visibilitychange");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.mockFetch).toHaveBeenCalledTimes(1);
    expect(h.api.getNeedsWakeRefresh()).toBe(true);

    // Next wake fires the preserved needsWakeRefresh after 400ms
    h.mockDoc.visibilityState = "visible";
    h.docEvents.dispatch("visibilitychange");
    await vi.advanceTimersByTimeAsync(400);
    await Promise.resolve();
    await Promise.resolve();
    expect(h.mockFetch).toHaveBeenCalledTimes(2);

    // 4. Unmount cleans up all 4 listeners and pending timers
    unmount();
    expect(h.docEvents.count("visibilitychange")).toBe(0);
    expect(h.winEvents.count("blur")).toBe(0);
    expect(h.winEvents.count("focus")).toBe(0);
    expect(h.winEvents.count("online")).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});

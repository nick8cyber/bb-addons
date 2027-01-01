import { describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";

const pluginDir = path.dirname(new URL(import.meta.url).pathname);
const bundle = fs.readFileSync(path.join(pluginDir, "app.bundle.js"), "utf8");
const sourceCss = fs.readFileSync(path.join(pluginDir, "app.css"), "utf8");
const distCss = fs.readFileSync(path.join(pluginDir, "dist/app.css"), "utf8");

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
  if (end < 0) throw new Error(`function ${name} body is not terminated in app.bundle.js`);
  return src.slice(start, end);
}

type VNode = { type: any; props?: Record<string, any> };

function walkNodes(node: any, predicate: (n: VNode) => boolean): VNode[] {
  if (!node || typeof node !== "object") return [];
  if (Array.isArray(node)) return node.flatMap((item) => walkNodes(item, predicate));
  const self = predicate(node) ? [node] : [];
  return [...self, ...walkNodes(node.props?.children, predicate)];
}

function textOf(node: any): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (typeof node === "object" && node.props) return textOf(node.props.children);
  return "";
}

type FakeEl = {
  tag: string;
  props: Record<string, any>;
  isConnected: boolean;
  focusCalls: Array<any>;
  focus: (opts?: any) => void;
  contains: (other: any) => boolean;
  querySelectorAll: (sel: string) => FakeEl[];
};

function createToggleHarness(options?: {
  rpc?: (method: string, body?: any) => Promise<any>;
  visibilityState?: string;
}) {
  const srcToggle = extractFunctionSource(bundle, "ClaudeKeyToggle");
  const srcNotify = extractFunctionSource(bundle, "notifyClaudeKeyEnabled");
  const rpcCalls: Array<{ method: string; body?: any }> = [];
  const defaultRpc = async (method: string, body?: any) => {
    if (method === "claudeKey.status") return { available: true, enabled: false, settingsReadable: true };
    if (method === "claudeKey.set") return { enabled: Boolean(body?.enabled), settingsReadable: true };
    throw new Error(`unexpected RPC ${method}`);
  };
  const rpcImpl = options?.rpc ?? defaultRpc;

  const keydownListeners: Array<{ fn: (e: any) => void; capture: boolean }> = [];
  const intervals: Array<{ id: number; cb: () => void; ms: number; cleared: boolean }> = [];
  let nextIntervalId = 1;
  const mockBody = { tag: "body" };
  const mockDoc: any = {
    visibilityState: options?.visibilityState ?? "visible",
    body: mockBody,
    activeElement: null as FakeEl | null,
  };
  const mockWindow: any = {
    setInterval: (cb: () => void, ms: number) => {
      const entry = { id: nextIntervalId++, cb, ms, cleared: false };
      intervals.push(entry);
      return entry.id;
    },
    clearInterval: (id: number) => {
      const hit = intervals.find((x) => x.id === id);
      if (hit) hit.cleared = true;
    },
    addEventListener: (type: string, fn: (e: any) => void, capture?: boolean) => {
      if (type === "keydown") keydownListeners.push({ fn, capture: Boolean(capture) });
    },
    removeEventListener: (type: string, fn: (e: any) => void, capture?: boolean) => {
      if (type === "keydown") {
        const idx = keydownListeners.findIndex((x) => x.fn === fn && x.capture === Boolean(capture));
        if (idx >= 0) keydownListeners.splice(idx, 1);
      }
    },
  };

  // Shared module-level Set across all instances mounted inside this harness
  const claudeKeyListeners = new Set<(v: boolean) => void>();

  function mountInstance(props?: { variant?: "popover" | "settings" }) {
    const states: any[] = [];
    const refs: Array<{ current: any }> = [];
    const callbacks: Array<{ fn: any; deps: any[] }> = [];
    const effects: Array<{ cb: () => void | (() => void); deps: any[]; cleanup?: () => void }> = [];
    let stateIdx = 0;
    let refIdx = 0;
    let cbIdx = 0;
    let effectIdx = 0;
    let mounted = true;
    let tree: any = null;
    let portals: Array<{ element: any; container: any }> = [];
    let currentEls: FakeEl[] = [];
    let switchEl: FakeEl | null = null;
    let dialogEl: FakeEl | null = null;
    let cancelEl: FakeEl | null = null;
    let confirmEl: FakeEl | null = null;

    const idToken = `ck-${Math.random().toString(36).slice(2, 7)}`;

    const makeEl = (tag: string, elProps: Record<string, any>): FakeEl => {
      const el: FakeEl = {
        tag,
        props: elProps,
        isConnected: true,
        focusCalls: [],
        focus(opts?: any) {
          this.focusCalls.push(opts);
          mockDoc.activeElement = this;
        },
        contains(other: any) {
          if (other === this) return true;
          if (this === dialogEl) {
            return other === cancelEl || other === confirmEl;
          }
          return false;
        },
        querySelectorAll(_sel: string) {
          if (this !== dialogEl) return [];
          const out: FakeEl[] = [];
          if (cancelEl && !cancelEl.props.disabled) out.push(cancelEl);
          if (confirmEl && !confirmEl.props.disabled) out.push(confirmEl);
          return out;
        },
      };
      return el;
    };

    const G = (init: any) => {
      const idx = stateIdx++;
      if (!(idx in states)) states[idx] = typeof init === "function" ? init() : init;
      const setState = (next: any) => {
        const prev = states[idx];
        const val = typeof next === "function" ? next(prev) : next;
        if (val === prev) return;
        states[idx] = val;
        if (mounted) render();
      };
      return [states[idx], setState];
    };
    const tu = (init: any) => {
      const idx = refIdx++;
      if (!(idx in refs)) refs[idx] = { current: init };
      return refs[idx];
    };
    const Nu = () => idToken;
    const J = (fn: any, deps: any[]) => {
      const idx = cbIdx++;
      const prev = callbacks[idx];
      if (!prev || !deps || deps.some((d, i) => !Object.is(d, prev.deps[i]))) {
        callbacks[idx] = { fn, deps };
      }
      return callbacks[idx].fn;
    };
    const pendingEffects: Array<() => void> = [];
    const pu = (cb: () => void | (() => void), deps?: any[]) => {
      const idx = effectIdx++;
      const prev = effects[idx];
      const changed = !prev || !deps || deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps[i]));
      if (changed) {
        pendingEffects.push(() => {
          if (prev?.cleanup) prev.cleanup();
          const cleanup = cb();
          effects[idx] = { cb, deps: deps ? [...deps] : [], cleanup: typeof cleanup === "function" ? cleanup : undefined };
        });
      }
    };

    const Kl = (element: any, container: any) => {
      portals.push({ element, container });
      return { type: "__PORTAL__", props: { container, children: element } };
    };
    const jt = "__FRAGMENT__";
    const p = (type: any, elProps: any) => ({ type, props: elProps });
    const A = (type: any, elProps: any) => ({ type, props: elProps });
    const K = (elProps: any) => ({ type: "Icon", props: elProps });
    const w = (...args: any[]) => args.filter(Boolean).join(" ");
    const claudeKeyRpc = async (method: string, body?: any) => {
      rpcCalls.push({ method, body });
      return rpcImpl(method, body);
    };

    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    const factory = new Function(
      "G", "tu", "Nu", "J", "pu", "Kl", "jt", "p", "A", "K", "w",
      "window", "document", "CLAUDE_KEY_HINT", "CLAUDE_KEY_POLL_MS",
      "claudeKeyListeners", "claudeKeyRpc",
      `${srcNotify}\n${srcToggle}\nreturn ClaudeKeyToggle;`,
    );
    const ClaudeKeyToggle = factory(
      G, tu, Nu, J, pu, Kl, jt, p, A, K, w,
      mockWindow, mockDoc, "hint-text", 30000,
      claudeKeyListeners, claudeKeyRpc,
    );

    const attachRefs = (node: any) => {
      // Mark previous elements disconnected unless preserved
      for (const el of currentEls) el.isConnected = false;
      currentEls = [];
      let nextSwitch: FakeEl | null = null;
      let nextDialog: FakeEl | null = null;
      let nextCancel: FakeEl | null = null;
      let nextConfirm: FakeEl | null = null;

      const nodes = walkNodes(node, () => true);
      for (const n of nodes) {
        if (!n.props || !n.props.ref) continue;
        if (n.props.role === "switch") {
          nextSwitch = switchEl ?? makeEl("button", n.props);
          nextSwitch.props = n.props;
          nextSwitch.isConnected = true;
          n.props.ref.current = nextSwitch;
          currentEls.push(nextSwitch);
        } else if (n.props.role === "dialog") {
          nextDialog = dialogEl ?? makeEl("div", n.props);
          nextDialog.props = n.props;
          nextDialog.isConnected = true;
          n.props.ref.current = nextDialog;
          currentEls.push(nextDialog);
        } else if (n.type === "button" && n.props.children === "Отмена") {
          nextCancel = cancelEl ?? makeEl("button", n.props);
          nextCancel.props = n.props;
          nextCancel.isConnected = true;
          n.props.ref.current = nextCancel;
          currentEls.push(nextCancel);
        } else if (n.type === "button" && (n.props.children === "Переключить" || n.props.children === "Переключение…")) {
          nextConfirm = confirmEl ?? makeEl("button", n.props);
          nextConfirm.props = n.props;
          nextConfirm.isConnected = true;
          n.props.ref.current = nextConfirm;
          currentEls.push(nextConfirm);
        }
      }
      // Clear detached refs just like React
      if (!nextSwitch && switchEl) { switchEl.isConnected = false; }
      if (!nextDialog && dialogEl) { dialogEl.isConnected = false; }
      if (!nextCancel && cancelEl) { cancelEl.isConnected = false; }
      if (!nextConfirm && confirmEl) { confirmEl.isConnected = false; }
      switchEl = nextSwitch;
      dialogEl = nextDialog;
      cancelEl = nextCancel;
      confirmEl = nextConfirm;
      for (const r of refs) {
        if (r.current && typeof r.current === "object" && "isConnected" in r.current && !r.current.isConnected) {
          r.current = null;
        }
      }
    };

    const render = () => {
      if (!mounted) return tree;
      stateIdx = 0;
      refIdx = 0;
      cbIdx = 0;
      effectIdx = 0;
      portals = [];
      pendingEffects.length = 0;
      tree = ClaudeKeyToggle(props);
      attachRefs(tree);
      const toRun = pendingEffects.splice(0, pendingEffects.length);
      for (const run of toRun) run();
      return tree;
    };

    const unmount = () => {
      mounted = false;
      for (const e of effects) {
        if (e?.cleanup) e.cleanup();
      }
      for (const el of currentEls) el.isConnected = false;
    };

    render();

    return {
      getTree: () => tree,
      getPortals: () => portals,
      getSwitchEl: () => switchEl,
      getDialogEl: () => dialogEl,
      getCancelEl: () => cancelEl,
      getConfirmEl: () => confirmEl,
      getSwitchNode: () => walkNodes(tree, (n) => n.props?.role === "switch")[0] ?? null,
      getTitleButton: () =>
        walkNodes(tree, (n) => n.type === "button" && textOf(n).includes("Использовать API токены"))[0] ?? null,
      getBackdrop: () => walkNodes(tree, (n) => n.props?.["data-usage-pro-confirm-overlay"] === "")[0] ?? null,
      getDialog: () => walkNodes(tree, (n) => n.props?.role === "dialog")[0] ?? null,
      getAlert: () => walkNodes(tree, (n) => n.props?.role === "alert")[0] ?? null,
      getCancelBtn: () => walkNodes(tree, (n) => n.type === "button" && n.props?.children === "Отмена")[0] ?? null,
      getConfirmBtn: () =>
        walkNodes(
          tree,
          (n) => n.type === "button" && (n.props?.children === "Переключить" || n.props?.children === "Переключение…"),
        )[0] ?? null,
      unmount,
    };
  }

  const dispatchKeyDown = (key: string, extra?: { shiftKey?: boolean }) => {
    let defaultPrevented = false;
    let propagationStopped = false;
    const ev = {
      key,
      shiftKey: Boolean(extra?.shiftKey),
      preventDefault: () => { defaultPrevented = true; },
      stopPropagation: () => { propagationStopped = true; },
    };
    for (const entry of [...keydownListeners]) {
      entry.fn(ev);
    }
    return { defaultPrevented, propagationStopped };
  };

  const triggerPoll = () => {
    for (const item of intervals) {
      if (!item.cleared) item.cb();
    }
  };

  const flush = async () => {
    for (let i = 0; i < 12; i++) await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  };

  return {
    mountInstance,
    rpcCalls,
    keydownListeners,
    intervals,
    mockDoc,
    mockBody,
    claudeKeyListeners,
    dispatchKeyDown,
    triggerPoll,
    flush,
  };
}

describe("PLUG-661 AC-1 & AC-2: mounting points (popover bottom slot & Settings card)", () => {
  it("AC-1: Ym renders exactly one ClaudeKeyToggle outside [role=tabpanel] on claude-code even with empty cards, and omits it on other tabs", () => {
    const srcYm = extractFunctionSource(bundle, "Ym");
    const helpers = [
      "PiUltraSection", "formatWindowLabel", "sortUsageWindows", "logicalMachines",
      "machineProviderAccounts", "normalizeLogicalAccountKey", "machineSpecificPlanLabel",
      "nonMachinePlanLabel", "logicalWindowsForRow", "logicalEntryUsable",
      "compareLogicalObservations", "logicalQuotaPlanLabel", "completeLogicalQuota",
      "buildLogicalQuotas", "machinesNeedingStatusRows", "accountRotationWindows",
      "machineWorstPct", "freestMachine", "configuredMachines", "allMachinesSelected",
      "providerTabsFor", "failedSourceMachines", "offlineMachineText",
      "logicalProviderTabTone", "Nm",
    ].map((n) => extractFunctionSource(bundle, n)).join("\n");

    const renderYm = (machines: any[], selectedTab: string, selection: string) => {
      // eslint-disable-next-line @typescript-eslint/no-implied-eval
      const fn = new Function("machines", "selectedTab", "selection", `
        let selectedTabId = selectedTab ?? null;
        let kt = selection;
        const ALL_MACHINES_ID = "all";
        const W = { refreshFailed: "rf", loadFailed: "lf", loading: "ld", noSources: "ns" };
        const Ft = 120000;
        const c0 = (arr) => Array.isArray(arr) && arr.length > 0;
        const T4 = () => "disc";
        const P4 = () => "noprov";
        const Nu = () => "id";
        const p0 = () => {};
        const J = (f) => f;
        const G = (init) => [init, () => {}];
        const pu = () => {};
        const Ou = (f) => f();
        const useHideClaude = () => [false, () => {}];
        const tt = (ms, id) => ms?.find(m => m.id === id);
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
        return Ym({ dismiss: () => {}, snapshot: { data: { machines }, isRefreshing: false, error: null }, threadMachineId: "main", refreshEnabled: false });
      `);
      return fn(machines, selectedTab, selection);
    };

    const claudeAccount = {
      id: "claude:1",
      providerId: "claude-code",
      usage: { status: "ok", accountEmail: null, planLabel: "Max", windows: [{ label: "Weekly limit", usedPercent: 10 }] },
      accountKey: "anthropic:account:1",
      observedAt: 1000,
    };
    const codexAccount = {
      id: "codex:1",
      providerId: "codex",
      usage: { status: "ok", accountEmail: null, planLabel: "Team", windows: [{ label: "Weekly limit", usedPercent: 10 }] },
    };
    const machines = [
      { id: "server", displayName: "Server", status: "connected", server: true, error: null, updatedAtMs: 1000, providers: [codexAccount] },
      { id: "worker", displayName: "Worker", status: "connected", server: false, error: null, updatedAtMs: 1000, providers: [claudeAccount] },
    ];

    for (const sel of ["all", "worker"]) {
      const out = renderYm(machines, "claude-code", sel);
      const topToggles = (out.props.children as any[]).filter((c) => c?.type === "ClaudeKeyToggle");
      expect(topToggles).toHaveLength(1);
      const tabPanel = (out.props.children as any[]).find((c) => c?.props?.role === "tabpanel");
      expect(walkNodes(tabPanel, (n) => n.type === "ClaudeKeyToggle")).toHaveLength(0);
    }

    // Active claude-code tab with temporarily empty cards (usage: null) still keeps bottom slot
    const emptyClaudeMachines = [
      {
        id: "server",
        displayName: "Server",
        status: "connected",
        server: true,
        error: null,
        updatedAtMs: 1000,
        providers: [{ id: "claude:empty", providerId: "claude-code", usage: null }],
      },
      { id: "worker", displayName: "Worker", status: "connected", server: false, error: null, updatedAtMs: 1000, providers: [] },
    ];
    const emptyCards = renderYm(emptyClaudeMachines, "claude-code", "all");
    expect((emptyCards.props.children as any[]).filter((c) => c?.type === "ClaudeKeyToggle")).toHaveLength(1);

    // Other provider tab: no ClaudeKeyToggle
    const codexTab = renderYm(machines, "codex", "all");
    expect(walkNodes(codexTab, (n) => n.type === "ClaudeKeyToggle")).toHaveLength(0);
  });

  it("AC-2: Jm mounts ClaudeKeyToggle(variant=settings) immediately after hide-claude card with matching card styling", async () => {
    const srcJm = extractFunctionSource(bundle, "Jm");
    const srcConfigured = extractFunctionSource(bundle, "configuredMachines");
    const srcAllSel = extractFunctionSource(bundle, "allMachinesSelected");
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    const renderJm = new Function(`
      const ALL_MACHINES_ID = "all";
      const W = { refreshFailed: "rf", loadFailed: "lf", loading: "ld", noSources: "ns" };
      const useHideClaude = () => [false, () => {}];
      const tt = (ms, id) => ms?.find(m => m.id === id) ?? null;
      const c0 = (arr) => Array.isArray(arr) && arr.length > 0;
      const T4 = () => "disc";
      const P4 = () => "noprov";
      const w = (...a) => a.filter(Boolean).join(" ");
      const Mm = (pr) => ({ type: "Mm", props: pr });
      const xe = (pr) => ({ type: "xe", props: pr });
      const K = (pr) => ({ type: "Icon", props: pr });
      const M4 = (pr) => ({ type: "M4", props: pr });
      const Rm = (pr) => ({ type: "Rm", props: pr });
      const SettingsAllMachineProviders = (pr) => ({ type: "SettingsAllMachineProviders", props: pr });
      const ClaudeKeyToggle = (pr) => ({ type: "ClaudeKeyToggle", props: pr });
      const p = (type, props, key) => ({ type, props: { ...props, key } });
      const A = (type, props, key) => ({ type, props: { ...props, key } });
      ${srcConfigured}
      ${srcAllSel}
      ${srcJm}
      return Jm({ machines: [], selectedId: null, loading: false, error: false, onSelect: () => {}, onRefresh: () => {} });
    `);

    const section = renderJm();
    const children = section.props.children as VNode[];
    const hideIdx = children.findIndex((c) => textOf(c).includes("Скрывать Claude-модели в статистике"));
    expect(hideIdx).toBeGreaterThanOrEqual(0);
    const nextNode = children[hideIdx + 1];
    expect(nextNode.type).toBeTypeOf("function");
    expect(nextNode.props?.variant).toBe("settings");
    expect(children.filter((c) => c.props?.variant === "settings")).toHaveLength(1);

    // Check rendered settings card classes
    const h = createToggleHarness();
    const inst = h.mountInstance({ variant: "settings" });
    await h.flush();
    const card = walkNodes(inst.getTree(), (n) => typeof n.props?.className === "string" && n.props.className.includes("rounded-lg border border-border bg-card px-4 py-3"))[0];
    expect(card).toBeDefined();
    inst.unmount();
  });
});

describe("PLUG-661 AC-3..AC-17: confirmation modal behavior, focus, keyboard, sync, and error handling", () => {
  it("AC-3: returns null before first response, on available: false, and on status error in both variants", async () => {
    let resolveStatus!: (v: any) => void;
    let rejectNext = false;
    let nextAvailable = false;
    const h = createToggleHarness({
      rpc: (method) => {
        if (method === "claudeKey.status") {
          if (rejectNext) return Promise.reject(new Error("down"));
          return new Promise((res) => { resolveStatus = res; });
        }
        throw new Error("unexpected");
      },
    });
    for (const variant of ["popover", "settings"] as const) {
      const inst = h.mountInstance({ variant });
      // Before first response
      expect(inst.getTree()).toBeNull();
      // available: false
      resolveStatus({ available: nextAvailable, enabled: false, settingsReadable: true });
      await h.flush();
      expect(inst.getTree()).toBeNull();
      // status error
      rejectNext = true;
      h.triggerPoll();
      await h.flush();
      expect(inst.getTree()).toBeNull();
      rejectNext = false;
      inst.unmount();
    }
  });

  it("AC-4, AC-5, AC-9, AC-17: clicking title or switch opens portal modal in both directions with exact copy, ARIA, and 4 portal attributes without calling set", async () => {
    for (const initialEnabled of [false, true]) {
      for (const variant of ["popover", "settings"] as const) {
        for (const trigger of ["switch", "title"] as const) {
          const h = createToggleHarness({
            rpc: async (method) => {
              if (method === "claudeKey.status") return { available: true, enabled: initialEnabled, settingsReadable: true };
              throw new Error("set must not be called");
            },
          });
          const inst = h.mountInstance({ variant });
          await h.flush();

          const btn = trigger === "switch" ? inst.getSwitchNode() : inst.getTitleButton();
          expect(btn).not.toBeNull();
          btn!.props.onClick();

          // No set call, aria-checked unchanged
          expect(h.rpcCalls.filter((c) => c.method === "claudeKey.set")).toHaveLength(0);
          expect(inst.getSwitchNode()!.props["aria-checked"]).toBe(initialEnabled);

          // AC-17: portal into document.body with 4 required attributes
          const portals = inst.getPortals();
          expect(portals).toHaveLength(1);
          expect(portals[0].container).toBe(h.mockBody);
          const backdrop = inst.getBackdrop()!;
          expect(backdrop.props["data-bb-portaled-overlay"]).toBe("");
          expect(backdrop.props["data-bb-plugin-root"]).toBe("");
          expect(backdrop.props["data-bb-plugin"]).toBe("usage-pro");
          expect(backdrop.props["data-usage-pro-confirm-overlay"]).toBe("");

          // AC-9: dialog ARIA attributes
          const dlg = inst.getDialog()!;
          expect(dlg.props.role).toBe("dialog");
          expect(dlg.props["aria-modal"]).toBe("true");
          const h3 = walkNodes(dlg, (n) => n.type === "h3")[0];
          const warn = walkNodes(dlg, (n) => n.props?.className === "usage-pro-confirm-warn")[0];
          const desc = walkNodes(dlg, (n) => n.props?.className === "usage-pro-confirm-desc")[0];
          expect(dlg.props["aria-labelledby"]).toBe(h3.props.id);
          expect(dlg.props["aria-describedby"]).toBe(warn.props.id);

          // AC-5: exact verbatim copy
          const toApi = !initialEnabled;
          expect(h3.props.children).toBe(
            toApi ? "Переключить Claude Code на API-токены?" : "Вернуть Claude Code на подписку?",
          );
          expect(warn.props.children).toBe(
            "Горячий кэш всех открытых сессий Claude Code сбросится и пересоберётся заново на следующем ходе во всех активных чатах.",
          );
          expect(desc.props.children).toBe(
            toApi
              ? "Со следующего хода запросы пойдут по API-ключу со списанием из кредитов организации (время жизни кэша — 1 час)."
              : "Со следующего хода запросы снова пойдут по подписке без расхода кредитов организации.",
          );

          const cancelBtn = inst.getCancelBtn()!;
          const confirmBtn = inst.getConfirmBtn()!;
          expect(cancelBtn.props.children).toBe("Отмена");
          expect(confirmBtn.props.children).toBe("Переключить");
          expect(confirmBtn.props.className).toContain(
            toApi ? "usage-pro-confirm-btn-amber" : "usage-pro-confirm-btn-primary",
          );

          inst.unmount();
        }
      }
    }
  });

  it("AC-6, AC-7, AC-8: Cancel, Escape, and backdrop click close only modal, return focus to switch, keep Tab trapped, and ignore drag-release from dialog", async () => {
    const h = createToggleHarness();
    const inst = h.mountInstance({ variant: "popover" });
    await h.flush();

    // Open -> initial focus on Cancel with preventScroll: true
    inst.getSwitchNode()!.props.onClick();
    expect(h.mockDoc.activeElement).toBe(inst.getCancelEl());
    expect(inst.getCancelEl()!.focusCalls[0]).toEqual({ preventScroll: true });

    // AC-8: Shift+Tab on first button wraps to confirmBtn
    const shiftTab = h.dispatchKeyDown("Tab", { shiftKey: true });
    expect(shiftTab.defaultPrevented).toBe(true);
    expect(h.mockDoc.activeElement).toBe(inst.getConfirmEl());

    // AC-8: Tab on last button wraps to cancelBtn
    const tab = h.dispatchKeyDown("Tab");
    expect(tab.defaultPrevented).toBe(true);
    expect(h.mockDoc.activeElement).toBe(inst.getCancelEl());

    // Close via Cancel button -> focus returns to switch
    inst.getCancelBtn()!.props.onClick();
    expect(inst.getDialog()).toBeNull();
    expect(h.mockDoc.activeElement).toBe(inst.getSwitchEl());
    expect(h.rpcCalls.filter((c) => c.method === "claudeKey.set")).toHaveLength(0);
    // Capture keydown listener cleaned up
    expect(h.keydownListeners).toHaveLength(0);

    // Re-open and close via Escape (capture: true, preventDefault + stopPropagation)
    inst.getSwitchNode()!.props.onClick();
    expect(h.keydownListeners).toHaveLength(1);
    expect(h.keydownListeners[0].capture).toBe(true);
    const esc = h.dispatchKeyDown("Escape");
    expect(esc.defaultPrevented).toBe(true);
    expect(esc.propagationStopped).toBe(true);
    expect(inst.getDialog()).toBeNull();
    expect(h.mockDoc.activeElement).toBe(inst.getSwitchEl());

    // Re-open: pointerdown inside dialog + click on backdrop must NOT close
    inst.getSwitchNode()!.props.onClick();
    const bd = inst.getBackdrop()!;
    const backdropTarget = { id: "bd" };
    const dialogTarget = { id: "dlg" };
    bd.props.onPointerDown({ target: dialogTarget, currentTarget: backdropTarget });
    bd.props.onClick({ target: backdropTarget, currentTarget: backdropTarget });
    expect(inst.getDialog()).not.toBeNull();

    // Pointerdown on backdrop + click on backdrop closes modal and returns focus to switch
    bd.props.onPointerDown({ target: backdropTarget, currentTarget: backdropTarget });
    bd.props.onClick({ target: backdropTarget, currentTarget: backdropTarget });
    expect(inst.getDialog()).toBeNull();
    expect(h.mockDoc.activeElement).toBe(inst.getSwitchEl());
    expect(h.rpcCalls.filter((c) => c.method === "claudeKey.set")).toHaveLength(0);

    inst.unmount();
  });

  it("AC-10, AC-11, AC-12: double click fires set once; busy locks controls, Escape, backdrop, and focus in dialog; success closes and refreshes", async () => {
    let resolveSet!: (v: any) => void;
    let currentEnabled = false;
    const h = createToggleHarness({
      rpc: (method, body) => {
        if (method === "claudeKey.status") return Promise.resolve({ available: true, enabled: currentEnabled, settingsReadable: true });
        if (method === "claudeKey.set") {
          return new Promise((res) => {
            resolveSet = (val) => {
              currentEnabled = val.enabled;
              res(val);
            };
          });
        }
        throw new Error("unexpected");
      },
    });
    const inst = h.mountInstance();
    await h.flush();

    inst.getSwitchNode()!.props.onClick();
    const confirmBtnBefore = inst.getConfirmBtn()!;
    // Synchronous double click before re-render
    confirmBtnBefore.props.onClick();
    confirmBtnBefore.props.onClick();
    expect(h.rpcCalls.filter((c) => c.method === "claudeKey.set")).toHaveLength(1);
    expect(h.rpcCalls.filter((c) => c.method === "claudeKey.set")[0].body).toEqual({ enabled: true });

    // AC-11: busy UI state
    const busyConfirm = inst.getConfirmBtn()!;
    const busyCancel = inst.getCancelBtn()!;
    expect(busyConfirm.props.children).toBe("Переключение…");
    expect(busyConfirm.props.disabled).toBe(true);
    expect(busyConfirm.props["aria-busy"]).toBe("true");
    expect(busyCancel.props.disabled).toBe(true);

    // AC-8: focus stays in dialog when both buttons disabled
    expect(h.mockDoc.activeElement).toBe(inst.getDialogEl());
    const tabWhileBusy = h.dispatchKeyDown("Tab");
    expect(tabWhileBusy.defaultPrevented).toBe(true);
    expect(h.mockDoc.activeElement).toBe(inst.getDialogEl());

    // AC-11: Cancel, backdrop, and Escape cannot close modal or leak Escape to parent panel
    busyCancel.props.onClick();
    const bd = inst.getBackdrop()!;
    const target = { id: "bd" };
    bd.props.onPointerDown({ target, currentTarget: target });
    bd.props.onClick({ target, currentTarget: target });
    const esc = h.dispatchKeyDown("Escape");
    expect(esc.defaultPrevented).toBe(true);
    expect(esc.propagationStopped).toBe(true);
    expect(inst.getDialog()).not.toBeNull();

    // AC-12: resolve set -> updates from r.enabled, closes modal, returns focus, calls refresh
    const statusCountBefore = h.rpcCalls.filter((c) => c.method === "claudeKey.status").length;
    resolveSet({ enabled: true, settingsReadable: true });
    await h.flush();
    expect(inst.getDialog()).toBeNull();
    expect(inst.getSwitchNode()!.props["aria-checked"]).toBe(true);
    expect(h.mockDoc.activeElement).toBe(inst.getSwitchEl());
    expect(h.rpcCalls.filter((c) => c.method === "claudeKey.status").length).toBeGreaterThan(statusCountBefore);

    inst.unmount();
  });

  it("AC-13: sibling instances synchronize immediately (even if caller unmounts mid-request) and remove listener on unmount", async () => {
    let resolveSet!: (v: any) => void;
    let enabled = false;
    const h = createToggleHarness({
      rpc: (method) => {
        if (method === "claudeKey.status") return Promise.resolve({ available: true, enabled, settingsReadable: true });
        if (method === "claudeKey.set") {
          return new Promise((res) => {
            resolveSet = (val) => {
              enabled = val.enabled;
              res(val);
            };
          });
        }
        throw new Error("unexpected");
      },
    });
    const popover = h.mountInstance({ variant: "popover" });
    const settings = h.mountInstance({ variant: "settings" });
    await h.flush();

    expect(h.claudeKeyListeners.size).toBe(2);
    expect(popover.getSwitchNode()!.props["aria-checked"]).toBe(false);
    expect(settings.getSwitchNode()!.props["aria-checked"]).toBe(false);

    // Confirm in popover -> both sync immediately with only 1 set call
    popover.getSwitchNode()!.props.onClick();
    popover.getConfirmBtn()!.props.onClick();
    resolveSet({ enabled: true, settingsReadable: true });
    await h.flush();
    expect(h.rpcCalls.filter((c) => c.method === "claudeKey.set")).toHaveLength(1);
    expect(popover.getSwitchNode()!.props["aria-checked"]).toBe(true);
    expect(settings.getSwitchNode()!.props["aria-checked"]).toBe(true);

    // Trigger in popover, unmount popover BEFORE set resolves -> settings still receives sync!
    popover.getSwitchNode()!.props.onClick();
    popover.getConfirmBtn()!.props.onClick();
    popover.unmount();
    expect(h.claudeKeyListeners.size).toBe(1);

    resolveSet({ enabled: false, settingsReadable: true });
    await h.flush();
    expect(settings.getSwitchNode()!.props["aria-checked"]).toBe(false);

    settings.unmount();
    expect(h.claudeKeyListeners.size).toBe(0);
  });

  it("AC-14: RPC set error with healthy status keeps modal open with alert after refresh, allows retry, and leaves row hint after cancel", async () => {
    let failSet = true;
    let enabled = false;
    const h = createToggleHarness({
      rpc: async (method, body) => {
        if (method === "claudeKey.status") return { available: true, enabled, settingsReadable: true };
        if (method === "claudeKey.set") {
          if (failSet) throw new Error("network down");
          enabled = Boolean(body.enabled);
          return { enabled, settingsReadable: true };
        }
        throw new Error("unexpected");
      },
    });
    const inst = h.mountInstance();
    await h.flush();

    inst.getSwitchNode()!.props.onClick();
    inst.getConfirmBtn()!.props.onClick();
    await h.flush();

    // Modal stays open, error alert persists even after refresh() resolved, focus back on Cancel
    expect(inst.getDialog()).not.toBeNull();
    expect(inst.getConfirmBtn()!.props.disabled).toBe(false);
    expect(inst.getAlert()!.props.children).toBe(
      "Не удалось переключить режим. Проверьте доступность сервера и попробуйте снова.",
    );
    expect(h.mockDoc.activeElement).toBe(inst.getCancelEl());

    // Cancel leaves short indicator on the row
    inst.getCancelBtn()!.props.onClick();
    expect(inst.getDialog()).toBeNull();
    expect(textOf(inst.getTree())).toContain("Не удалось переключить");

    // Re-opening clears failed
    inst.getSwitchNode()!.props.onClick();
    expect(inst.getAlert()).toBeNull();

    // Fail once more, then retry successfully without closing modal
    inst.getConfirmBtn()!.props.onClick();
    await h.flush();
    expect(inst.getAlert()).not.toBeNull();

    failSet = false;
    inst.getConfirmBtn()!.props.onClick();
    await h.flush();
    expect(inst.getDialog()).toBeNull();
    expect(inst.getSwitchNode()!.props["aria-checked"]).toBe(true);
    expect(textOf(inst.getTree())).not.toContain("Не удалось переключить");

    inst.unmount();
  });

  it("AC-15: when both set and status fail, modal with error stays open while row hides; after cancel component returns null until status recovers", async () => {
    let statusHealthy = true;
    const h = createToggleHarness({
      rpc: async (method) => {
        if (method === "claudeKey.status") {
          if (!statusHealthy) throw new Error("server offline");
          return { available: true, enabled: false, settingsReadable: true };
        }
        if (method === "claudeKey.set") {
          statusHealthy = false;
          throw new Error("set failed");
        }
        throw new Error("unexpected");
      },
    });
    const inst = h.mountInstance();
    await h.flush();

    inst.getSwitchNode()!.props.onClick();
    inst.getConfirmBtn()!.props.onClick();
    await h.flush();

    // Row is hidden (available became false), modal stays open with alert
    expect(inst.getSwitchNode()).toBeNull();
    expect(inst.getDialog()).not.toBeNull();
    expect(inst.getAlert()!.props.children).toBe(
      "Не удалось переключить режим. Проверьте доступность сервера и попробуйте снова.",
    );

    // Close modal -> returns null until status succeeds again
    inst.getCancelBtn()!.props.onClick();
    expect(inst.getTree()).toBeNull();

    statusHealthy = true;
    h.triggerPoll();
    await h.flush();
    expect(inst.getSwitchNode()).not.toBeNull();

    inst.unmount();
  });

  it("AC-16: background status poll while modal is open does not change pendingEnabled or dialog texts", async () => {
    let serverEnabled = false;
    const h = createToggleHarness({
      rpc: async (method) => {
        if (method === "claudeKey.status") return { available: true, enabled: serverEnabled, settingsReadable: true };
        throw new Error("unexpected");
      },
    });
    const inst = h.mountInstance();
    await h.flush();

    // Open in OFF -> ON direction
    inst.getSwitchNode()!.props.onClick();
    const titleBefore = walkNodes(inst.getDialog(), (n) => n.type === "h3")[0].props.children;
    expect(titleBefore).toBe("Переключить Claude Code на API-токены?");

    // Server flips externally and poll arrives
    serverEnabled = true;
    h.triggerPoll();
    await h.flush();

    // Dialog heading & direction stay locked to original pendingEnabled
    const titleAfter = walkNodes(inst.getDialog(), (n) => n.type === "h3")[0].props.children;
    expect(titleAfter).toBe("Переключить Claude Code на API-токены?");

    inst.unmount();
  });
});

describe("PLUG-661 AC-18, AC-19, AC-21, AC-22: CSS regression, pointerdown filter, and responsive/theme tokens", () => {
  it("AC-18: all 20rem / 17.5rem / container overflow:hidden rules in app.css and dist/app.css are scoped inside section[data-testid*=usage-pro] with :not([data-bb-portaled-overlay])", () => {
    for (const [label, rawCss] of [["app.css", sourceCss], ["dist/app.css", distCss]] as const) {
      const css = rawCss.replace(/\/\*[\s\S]*?\*\//g, "");
      // No bare [data-bb-plugin="usage-pro"] rule with 20rem
      expect(css, label).not.toMatch(/(?:^|[},;\s])\[data-bb-plugin=["']?usage-pro["']?\]\s*\{[^}]*20rem/);
      // No bare div:has(> [data-bb-plugin="usage-pro"]) without section[data-testid*=usage-pro]
      expect(css, label).not.toMatch(/(?:^|[},])[\s]*div:has\(\s*>\s*\[data-bb-plugin=["']?usage-pro["']?\]/);

      // Check every rule block that sets height/min-height/max-height to 20rem, calc(20rem - 2.5rem), or 17.5rem
      const rules = [...css.matchAll(/([^{}@]+)\{([^{}]*)\}/g)];
      const heightRules = rules.filter(([, , body]) =>
        /(?:^|;|\s)(?:min-|max-)?height:\s*(?:20rem|calc\(\s*20rem\s*-\s*2\.5rem\s*\)|17\.5rem)/.test(body),
      );
      expect(heightRules.length, `${label} should retain popover 20rem rules`).toBeGreaterThanOrEqual(4);

      for (const [, rawSelector] of heightRules) {
        const selectors = rawSelector.split(",").map((s) => s.trim()).filter(Boolean);
        for (const sel of selectors) {
          expect(sel, `${label} selector "${sel}" must be scoped to section[data-testid*=usage-pro]`).toMatch(
            /^section\[data-testid\*=["']?usage-pro["']?\]/,
          );
          if (sel.includes("data-bb-plugin")) {
            expect(sel, `${label} container selector "${sel}" must exclude portaled overlays`).toContain(
              ":not([data-bb-portaled-overlay])",
            );
          }
        }
      }

      // Also verify container overflow:hidden rules for usage-pro wrapper / tabpanel stay inside section[data-testid*=usage-pro]
      const containerOverflowRules = rules.filter(
        ([sel, , body]) =>
          /overflow(?:-x)?:\s*hidden/.test(body) &&
          !sel.includes(":where(") &&
          !sel.includes(".usage-pro-") &&
          (sel.includes("data-bb-plugin") || sel.includes("tabpanel") || sel.includes("usage-pro")),
      );
      expect(containerOverflowRules.length, `${label} should keep scoped container overflow rules`).toBeGreaterThanOrEqual(1);
      for (const [, rawSelector] of containerOverflowRules) {
        const selectors = rawSelector.split(",").map((s) => s.trim()).filter(Boolean);
        for (const sel of selectors) {
          expect(sel, `${label} overflow selector "${sel}" must be scoped to section[data-testid*=usage-pro]`).toMatch(
            /^section\[data-testid\*=["']?usage-pro["']?\]/,
          );
        }
      }
    }
  });

  it("AC-19: Qm pointerdown capture filter includes overlay selectors while still closing on clicks outside", () => {
    const srcQm = extractFunctionSource(bundle, "Qm");
    expect(srcQm).toContain("[data-usage-pro-confirm-overlay],[data-bb-portaled-overlay]");

    // Extract exact selector string from Qm
    const match = srcQm.match(/x\.closest\('([^']+)'\)/);
    expect(match).not.toBeNull();
    const selectorList = match![1].split(",");
    expect(selectorList).toContain("[data-usage-pro-confirm-overlay]");
    expect(selectorList).toContain("[data-bb-portaled-overlay]");

    // Run real Qm capture listener logic
    let closeCalls = 0;
    const listeners: Array<{ fn: (ev: any) => void; capture: boolean }> = [];
    const fakeDoc = {
      addEventListener: (_t: string, fn: (ev: any) => void, cap: boolean) => listeners.push({ fn, capture: cap }),
      removeEventListener: vi.fn(),
    };
    class FakeElement {
      isConnected = true;
      matched: string | null;
      constructor(matched: string | null) { this.matched = matched; }
      closest(sel: string) {
        return this.matched && sel.includes(this.matched) ? this : null;
      }
    }

    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    const runQm = new Function(
      "Element", "document", "usageDisclosureCtl",
      `
        const v0 = () => ({ data: null });
        const Wm = () => {};
        const St = () => null;
        const hl = () => ({ threadId: null });
        const Dl = () => ({ threads: [] });
        const Ou = (f) => f();
        const setUsagePopoverOpen = () => {};
        const pu = (cb) => { cb(); };
        const p = (t, pr) => ({ type: t, props: pr });
        const Ym = () => null;
        ${srcQm}
        Qm({});
      `,
    );
    runQm(FakeElement, fakeDoc, { close: () => { closeCalls++; } });
    expect(listeners).toHaveLength(1);
    expect(listeners[0].capture).toBe(true);

    // Click on confirm overlay or portaled overlay -> does NOT close
    listeners[0].fn({ target: new FakeElement("[data-usage-pro-confirm-overlay]") });
    listeners[0].fn({ target: new FakeElement("[data-bb-portaled-overlay]") });
    expect(closeCalls).toBe(0);

    // Click outside -> DOES close
    listeners[0].fn({ target: new FakeElement(null) });
    expect(closeCalls).toBe(1);
  });

  it("AC-21 & AC-22: app.css and dist/app.css include responsive layout, 44px button height, mobile column-reverse, and host theme tokens", () => {
    for (const [label, css] of [["app.css", sourceCss], ["dist/app.css", distCss]] as const) {
      expect(css, label).toContain(".usage-pro-confirm-backdrop");
      expect(css, label).toContain(".usage-pro-confirm-dialog");
      expect(css, label).toContain("min-height:2.75rem".replace(":", label === "app.css" ? ": " : ":"));
      expect(css, label).toContain("touch-action");
      expect(css, label).toContain("column-reverse");
      expect(css, label).toContain("25rem");
      expect(css, label).toContain("100dvh");
      expect(css, label).toContain("overflow-wrap");
      expect(css, label).toContain("var(--popover");
      expect(css, label).toContain("var(--popover-foreground");
      expect(css, label).toContain("var(--border)");
      expect(css, label).toContain("var(--muted)");
      expect(css, label).toContain("var(--muted-foreground)");
      expect(css, label).toContain("var(--destructive)");
      expect(css, label).toContain("var(--primary)");
      expect(css, label).toContain("var(--primary-foreground)");
      // Amber confirm button must use high-contrast dark text (#111827 on #f59e0b = 8.26:1)
      expect(css, label).toContain("#f59e0b");
      expect(css, label).toContain("#111827");
    }
  });
});

/**
 * Runs `app.tsx` components without a DOM. The plugin's test stack has neither
 * jsdom nor @testing-library/react, which `renderSlot` from
 * `@get-bb/plugin-sdk/testing/app` needs. The real source is transpiled and
 * rendered with the real JSX runtime; only React state/effects and the BB app
 * runtime are replaced with minimal doubles.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import ts from "typescript";
import * as i18n from "../../src/i18n/index.js";
import * as roleCache from "../../src/role-cache.js";
import * as settingCard from "../../src/setting-card.js";
import * as workgraphMode from "../../src/workgraph-mode.js";

const nodeRequire = createRequire(import.meta.url);

type Props = Record<string, unknown>;
type Component = (props: Props) => unknown;
interface ElementNode { type: unknown; props: Props }
type RpcCall = (method: string, input: Record<string, unknown>) => Promise<unknown>;

interface EffectCell {
  deps: unknown[] | undefined;
  ran: boolean;
  cleanup?: () => void;
}
interface PendingEffect {
  cell: EffectCell;
  run: () => void | (() => void);
  deps: unknown[] | undefined;
}
interface Instance { hooks: unknown[]; index: number }

interface MountContext {
  rpc: { call: RpcCall };
  settings: Record<string, unknown>;
  composer: Record<string, unknown>;
  rendering: boolean;
  renderPhaseUpdated: boolean;
  flushingEffects: boolean;
  needsRerender: boolean;
  pendingEffects: PendingEffect[];
  activeEffects: Set<EffectCell>;
  scheduleRender: () => void;
}

let current: Instance | null = null;
let activeCtx: MountContext | null = null;

function hook<S>(create: () => S): S {
  if (!current) throw new Error("hook called outside render");
  const i = current.index++;
  if (i >= current.hooks.length) current.hooks.push(create());
  return current.hooks[i] as S;
}

const react = {
  useState<V>(initial: V | (() => V)) {
    const ownerCtx = activeCtx!;
    const cell = hook(() => {
      const c = {
        value: typeof initial === "function" ? (initial as () => V)() : initial,
        set: (next: V | ((prev: V) => V)) => {
          const prev = c.value;
          const resolved = typeof next === "function" ? (next as (prev: V) => V)(prev) : next;
          if (Object.is(prev, resolved)) return;
          c.value = resolved;
          if (ownerCtx.rendering) {
            ownerCtx.renderPhaseUpdated = true;
          } else if (ownerCtx.flushingEffects) {
            ownerCtx.needsRerender = true;
          } else {
            ownerCtx.scheduleRender();
          }
        },
      };
      return c;
    });
    return [cell.value, cell.set] as const;
  },
  useRef: <V>(value: V) => hook(() => ({ current: value })),
  useMemo<V>(create: () => V, deps?: unknown[]): V {
    const cell = hook(() => ({
      value: undefined as V,
      deps: undefined as unknown[] | undefined,
      computed: false,
    }));
    if (
      !cell.computed ||
      !deps ||
      !cell.deps ||
      deps.length !== cell.deps.length ||
      !cell.deps.every((d, i) => Object.is(d, deps[i]))
    ) {
      cell.value = create();
      cell.deps = deps;
      cell.computed = true;
    }
    return cell.value;
  },
  useEffect(run: () => void | (() => void), deps?: unknown[]) {
    const ownerCtx = activeCtx!;
    const cell = hook<EffectCell>(() => ({ deps: undefined, ran: false }));
    const unchanged =
      cell.ran &&
      deps !== undefined &&
      cell.deps !== undefined &&
      deps.length === cell.deps.length &&
      cell.deps.every((d, i) => Object.is(d, deps[i]));
    if (!unchanged) {
      ownerCtx.pendingEffects.push({ cell, run, deps });
    }
  },
};

const dropdownMenuStub = {
  Root: ({ children }: Props) => children ?? null,
  Trigger: ({ children }: Props) => children ?? null,
  Portal: ({ children }: Props) => children ?? null,
  Content: ({ children, ...rest }: Props) => ({
    type: "dropdown-content",
    props: { ...rest, children },
  }),
  Label: ({ children, ...rest }: Props) => ({
    type: "dropdown-label",
    props: { ...rest, children },
  }),
  Item: ({ children, ...rest }: Props) => ({
    type: "dropdown-item",
    props: { ...rest, children },
  }),
  Separator: (props: Props) => ({
    type: "dropdown-separator",
    props: { ...props, children: null },
  }),
};

interface LoadedApp {
  slots: Map<string, Component>;
  composerActions: Map<string, Component>;
}

function loadApp(): LoadedApp {
  const source = readFileSync(new URL("../../app.tsx", import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    fileName: "app.tsx",
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
  });
  const modules: Record<string, unknown> = {
    react,
    "./app.css": {},
    "./src/i18n/index.js": i18n,
    "./src/role-cache.js": roleCache,
    "./src/setting-card.js": settingCard,
    "./src/workgraph-mode.js": workgraphMode,
    "@radix-ui/react-dropdown-menu": dropdownMenuStub,
    "@get-bb/plugin-sdk/app": {
      definePluginApp: (setup: unknown) => setup,
      useRpc: () => activeCtx!.rpc,
      useSettings: () => ({ values: activeCtx!.settings }),
      useComposer: () => activeCtx!.composer,
    },
  };
  const mod = { exports: {} as { default?: (app: unknown) => void } };
  new Function("require", "module", "exports", outputText)(
    (id: string) => (id in modules ? modules[id] : nodeRequire(id)),
    mod,
    mod.exports,
  );
  const slots = new Map<string, Component>();
  const composerActions = new Map<string, Component>();
  const register = (slot: { id: string; component: Component }) => {
    slots.set(slot.id, slot.component);
  };
  mod.exports.default!({
    composer: {
      customize(cfg: { actions?: Array<{ id: string; component: Component }> }) {
        for (const action of cfg?.actions ?? []) {
          composerActions.set(action.id, action.component);
        }
      },
    },
    slots: { pendingInteraction: register, settingsSection: register },
  });
  return { slots, composerActions };
}

let cachedApp: LoadedApp | undefined;

/** Reloads `app.tsx` on next mount (used if tests need a fresh compile). */
export function resetLoadedApp(): void {
  cachedApp = undefined;
}

export interface MountOptions {
  rpc: RpcCall;
  settings?: Record<string, unknown>;
  composer?: Record<string, unknown>;
  onCommit?: (frame: {
    text: string;
    triggerText: string;
    triggerTitle: string;
  }) => void;
}

function mountComponent(component: Component, props: Props, opts: MountOptions) {
  const instances = new Map<string, Instance>();
  let tree: unknown[] = [];
  let unmounted = false;

  const ctx: MountContext = {
    rpc: { call: opts.rpc },
    settings: opts.settings ?? { language: "ru" },
    composer: opts.composer ?? {},
    rendering: false,
    renderPhaseUpdated: false,
    flushingEffects: false,
    needsRerender: false,
    pendingEffects: [],
    activeEffects: new Set<EffectCell>(),
    scheduleRender: () => {
      if (!unmounted) render();
    },
  };

  const expand = (node: unknown, path: string): unknown[] => {
    if (Array.isArray(node)) return node.flatMap((child, i) => expand(child, `${path}.${i}`));
    if (node === null || node === undefined || typeof node === "boolean") return [];
    if (typeof node !== "object") return [String(node)];
    const { type, props: p } = node as ElementNode;
    if (typeof type === "function") {
      const instance = instances.get(path) ?? { hooks: [], index: 0 };
      instances.set(path, instance);
      const outer = current;
      instance.index = 0;
      current = instance;
      const output = (type as Component)(p);
      current = outer;
      return expand(output, `${path}>`);
    }
    const children = expand(p.children, `${path}/`);
    return typeof type === "symbol" ? children : [{ type, props: { ...p, children } }];
  };

  const elements = (nodes: unknown[] = tree): ElementNode[] =>
    nodes.flatMap((node) =>
      typeof node === "object"
        ? [node as ElementNode, ...elements((node as ElementNode).props.children as unknown[])]
        : [],
    );
  const textOf = (nodes: unknown[]): string =>
    nodes
      .map((node) =>
        typeof node === "object"
          ? textOf((node as ElementNode).props.children as unknown[])
          : String(node),
      )
      .join("");
  const buttons = () =>
    elements()
      .filter((el) => el.type === "button")
      .map((el) => ({
        text: textOf(el.props.children as unknown[]),
        title: String(el.props.title ?? ""),
        className: String(el.props.className ?? ""),
        disabled: el.props.disabled === true,
        click: el.props.onClick as () => void,
      }));
  const menuItems = () =>
    elements()
      .filter((el) => el.type === "dropdown-item")
      .map((el) => ({
        text: textOf(el.props.children as unknown[]),
        title: String(el.props.title ?? ""),
        disabled: el.props.disabled === true,
        select: () => (el.props.onSelect as (() => void) | undefined)?.(),
      }));
  const menuLabels = () =>
    elements()
      .filter((el) => el.type === "dropdown-label")
      .map((el) => textOf(el.props.children as unknown[]));
  const hasSeparator = () => elements().some((el) => el.type === "dropdown-separator");

  const render = () => {
    if (unmounted) return;
    const prevCtx = activeCtx;
    activeCtx = ctx;
    try {
      let attempts = 0;
      let nextTree: unknown[] = [];
      let committedEffects: PendingEffect[] = [];
      do {
        attempts++;
        if (attempts > 25) {
          throw new Error("Too many re-renders during render phase");
        }
        ctx.rendering = true;
        ctx.renderPhaseUpdated = false;
        ctx.pendingEffects = [];
        try {
          nextTree = expand({ type: component, props }, "root");
        } finally {
          ctx.rendering = false;
        }
        committedEffects = ctx.pendingEffects;
      } while (ctx.renderPhaseUpdated);

      tree = nextTree;
      if (opts.onCommit) {
        const trigger = buttons()[0];
        opts.onCommit({
          text: textOf(tree),
          triggerText: trigger?.text ?? "",
          triggerTitle: trigger?.title ?? "",
        });
      }

      ctx.flushingEffects = true;
      ctx.needsRerender = false;
      try {
        for (const pending of committedEffects) {
          if (pending.cell.cleanup) {
            const oldCleanup = pending.cell.cleanup;
            pending.cell.cleanup = undefined;
            oldCleanup();
          }
          pending.cell.ran = true;
          pending.cell.deps = pending.deps;
          const cleanup = pending.run();
          if (typeof cleanup === "function") {
            pending.cell.cleanup = cleanup;
          }
          ctx.activeEffects.add(pending.cell);
        }
      } finally {
        ctx.flushingEffects = false;
      }
      if (ctx.needsRerender && !unmounted) {
        ctx.needsRerender = false;
        render();
      }
    } finally {
      activeCtx = prevCtx;
    }
  };

  render();

  return {
    text: () => textOf(tree),
    buttons,
    menuItems,
    menuLabels,
    hasSeparator,
    click(text: string) {
      const button = buttons().find((b) => b.text === text);
      if (!button) throw new Error(`no button "${text}"`);
      if (button.disabled) throw new Error(`button "${text}" is disabled`);
      button.click();
    },
    selectMenuItem(matcher: string | RegExp) {
      const item = menuItems().find((it) =>
        typeof matcher === "string" ? it.text.includes(matcher) : matcher.test(it.text),
      );
      if (!item) throw new Error(`no menu item matching ${String(matcher)}`);
      if (item.disabled) throw new Error(`menu item "${item.text}" is disabled`);
      item.select();
    },
    setComposer(nextComposer: Record<string, unknown>) {
      ctx.composer = nextComposer;
      render();
    },
    setSettings(nextSettings: Record<string, unknown>) {
      ctx.settings = nextSettings;
      render();
    },
    unmount() {
      if (unmounted) return;
      unmounted = true;
      for (const cell of ctx.activeEffects) {
        if (cell.cleanup) {
          const fn = cell.cleanup;
          cell.cleanup = undefined;
          fn();
        }
      }
      ctx.activeEffects.clear();
    },
  };
}

/** Mounts one registered slot and returns text/button access to it. */
export function mountSlot(id: string, props: Props, opts: MountOptions) {
  cachedApp ??= loadApp();
  const component = cachedApp.slots.get(id);
  if (!component) throw new Error(`slot "${id}" is not registered`);
  return mountComponent(component, props, opts);
}

/** Mounts one registered composer action (e.g. `"role-menu"`). */
export function mountComposerAction(id: string, opts: MountOptions) {
  cachedApp ??= loadApp();
  const component = cachedApp.composerActions.get(id);
  if (!component) throw new Error(`composer action "${id}" is not registered`);
  return mountComponent(component, {}, opts);
}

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
import * as settingCard from "../../src/setting-card.js";
import * as workgraphMode from "../../src/workgraph-mode.js";

const nodeRequire = createRequire(import.meta.url);

type Props = Record<string, unknown>;
type Component = (props: Props) => unknown;
interface ElementNode { type: unknown; props: Props }
type RpcCall = (method: string, input: Record<string, unknown>) => Promise<unknown>;

interface Instance { hooks: unknown[]; index: number }
let current: Instance | null = null;
let rerender: () => void = () => {};
let effects: Array<() => void> = [];
let runtime: { rpc: { call: RpcCall }; settings: Record<string, unknown> } | null = null;

function hook<S>(create: () => S): S {
  if (!current) throw new Error("hook called outside render");
  const i = current.index++;
  if (i >= current.hooks.length) current.hooks.push(create());
  return current.hooks[i] as S;
}

const react = {
  useState<V>(initial: V) {
    const cell = hook(() => {
      const c = {
        value: initial,
        set: (next: V | ((prev: V) => V)) => {
          c.value = typeof next === "function" ? (next as (prev: V) => V)(c.value) : next;
          rerender();
        },
      };
      return c;
    });
    return [cell.value, cell.set] as const;
  },
  useRef: <V>(value: V) => hook(() => ({ current: value })),
  useMemo: <V>(create: () => V) => create(),
  useEffect(run: () => void | (() => void), deps?: unknown[]) {
    const cell = hook(() => ({ deps: undefined as unknown[] | undefined, ran: false }));
    if (cell.ran && deps && cell.deps?.every((d, i) => Object.is(d, deps[i]))) return;
    cell.ran = true;
    cell.deps = deps;
    effects.push(run);
  },
};

function loadSlots(): Map<string, Component> {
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
    "./src/setting-card.js": settingCard,
    "./src/workgraph-mode.js": workgraphMode,
    "@radix-ui/react-dropdown-menu": {},
    "@get-bb/plugin-sdk/app": {
      definePluginApp: (setup: unknown) => setup,
      useRpc: () => runtime!.rpc,
      useSettings: () => ({ values: runtime!.settings }),
      useComposer: () => ({}),
    },
  };
  const mod = { exports: {} as { default?: (app: unknown) => void } };
  new Function("require", "module", "exports", outputText)(
    (id: string) => id in modules ? modules[id] : nodeRequire(id), mod, mod.exports,
  );
  const slots = new Map<string, Component>();
  const register = (slot: { id: string; component: Component }) => { slots.set(slot.id, slot.component); };
  mod.exports.default!({
    composer: { customize() {} },
    slots: { pendingInteraction: register, settingsSection: register },
  });
  return slots;
}

let slots: Map<string, Component> | undefined;

/** Mounts one registered slot and returns text/button access to it. */
export function mountSlot(id: string, props: Props, opts: { rpc: RpcCall; settings?: Record<string, unknown> }) {
  slots ??= loadSlots();
  const component = slots.get(id);
  if (!component) throw new Error(`slot "${id}" is not registered`);
  const instances = new Map<string, Instance>();
  let tree: unknown[] = [];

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
  const render = () => {
    runtime = { rpc: { call: opts.rpc }, settings: opts.settings ?? { language: "ru" } };
    tree = expand({ type: component, props }, "root");
    const run = effects;
    effects = [];
    for (const effect of run) effect();
  };
  rerender = render;
  render();

  const elements = (nodes: unknown[] = tree): ElementNode[] => nodes.flatMap((node) =>
    typeof node === "object" ? [node as ElementNode, ...elements((node as ElementNode).props.children as unknown[])] : []);
  const textOf = (nodes: unknown[]): string => nodes.map((node) =>
    typeof node === "object" ? textOf((node as ElementNode).props.children as unknown[]) : node).join("");
  const buttons = () => elements().filter((el) => el.type === "button").map((el) => ({
    text: textOf(el.props.children as unknown[]),
    className: String(el.props.className ?? ""),
    disabled: el.props.disabled === true,
    click: el.props.onClick as () => void,
  }));
  return {
    text: () => textOf(tree),
    buttons,
    click(text: string) {
      const button = buttons().find((b) => b.text === text);
      if (!button) throw new Error(`no button "${text}"`);
      if (button.disabled) throw new Error(`button "${text}" is disabled`);
      button.click();
    },
  };
}

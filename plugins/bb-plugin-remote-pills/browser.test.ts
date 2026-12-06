import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  BRIDGE_ATTR,
  LABEL_ATTR,
  MODE_ATTR,
  mountRemotePills,
  setBridgeAnchor,
} from "./browser.ts";

class MockText {
  nodeType = 3;
  parentNode: MockElement | null = null;
  #data: string;

  constructor(data: string) {
    this.#data = data;
  }

  get data(): string {
    return this.#data;
  }

  set data(value: string) {
    this.#data = value;
    notifyObservers("characterData", this.parentNode);
  }

  get textContent(): string {
    return this.#data;
  }

  set textContent(value: string) {
    this.data = value;
  }
}

class MockClassList {
  #classes = new Set<string>();

  add(...tokens: string[]) {
    for (const token of tokens) this.#classes.add(token);
  }

  contains(token: string): boolean {
    return this.#classes.has(token);
  }
}

class MockElement {
  nodeType = 1;
  tagName: string;
  parentNode: MockElement | null = null;
  childNodes: Array<MockElement | MockText> = [];
  classList = new MockClassList();
  #attrs = new Map<string, string>();
  #listeners = new Map<string, Set<(e: unknown) => void>>();

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase();
  }

  get isConnected(): boolean {
    let cur: MockElement | null = this;
    while (cur) {
      if (cur === mockDoc.body || cur === mockDoc.documentElement) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  get childElementCount(): number {
    let count = 0;
    for (const child of this.childNodes) {
      if (child instanceof MockElement) count++;
    }
    return count;
  }

  get textContent(): string {
    return this.childNodes.map((n) => n.textContent).join("");
  }

  set textContent(value: string) {
    this.childNodes = value ? [new MockText(value)] : [];
    for (const child of this.childNodes) child.parentNode = this;
    notifyObservers("childList", this);
  }

  appendChild<T extends MockElement | MockText>(node: T): T {
    if (node.parentNode) {
      const idx = node.parentNode.childNodes.indexOf(node);
      if (idx >= 0) node.parentNode.childNodes.splice(idx, 1);
    }
    node.parentNode = this;
    this.childNodes.push(node);
    notifyObservers("childList", this);
    return node;
  }

  removeChild<T extends MockElement | MockText>(node: T): T {
    const idx = this.childNodes.indexOf(node);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      node.parentNode = null;
      notifyObservers("childList", this);
    }
    return node;
  }

  getAttribute(name: string): string | null {
    return this.#attrs.get(name) ?? null;
  }

  hasAttribute(name: string): boolean {
    return this.#attrs.has(name);
  }

  setAttribute(name: string, value: string): void {
    this.#attrs.set(name, String(value));
    if (name === "class") {
      this.classList = new MockClassList();
      for (const cls of String(value).split(/\s+/)) {
        if (cls) this.classList.add(cls);
      }
    }
    notifyObservers("attributes", this, name);
  }

  removeAttribute(name: string): void {
    this.#attrs.delete(name);
    notifyObservers("attributes", this, name);
  }

  matchesSingle(sel: string): boolean {
    const trimmed = sel.trim();
    if (trimmed === "code") return this.tagName === "CODE";
    if (trimmed === "pre") return this.tagName === "PRE";
    if (trimmed === "a") return this.tagName === "A";
    if (trimmed === "nav") return this.tagName === "NAV";
    if (trimmed === "header") return this.tagName === "HEADER";
    if (trimmed === "button") return this.tagName === "BUTTON";
    if (trimmed === ".prompt-mention-pill") return this.classList.contains("prompt-mention-pill");
    if (trimmed === 'a[href*="/threads/thr_"]') {
      const href = this.getAttribute("href") ?? "";
      return this.tagName === "A" && href.includes("/threads/thr_");
    }
    if (trimmed === `code[${MODE_ATTR}="mention"]`) {
      return this.tagName === "CODE" && this.getAttribute(MODE_ATTR) === "mention";
    }
    const attrEq = /^\[([a-zA-Z0-9_-]+)=['"]([^'"]+)['"]\]$/.exec(trimmed);
    if (attrEq) {
      return this.getAttribute(attrEq[1]) === attrEq[2];
    }
    const attrHas = /^\[([a-zA-Z0-9_-]+)\]$/.exec(trimmed);
    if (attrHas) {
      return this.hasAttribute(attrHas[1]);
    }
    return false;
  }

  matches(selector: string): boolean {
    return selector.split(",").some((part) => this.matchesSingle(part));
  }

  closest(selector: string): MockElement | null {
    let cur: MockElement | null = this;
    while (cur) {
      if (cur.matches(selector)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }

  querySelectorAll(selector: string): MockElement[] {
    const result: MockElement[] = [];
    const walk = (node: MockElement) => {
      for (const child of node.childNodes) {
        if (child instanceof MockElement) {
          if (child.matches(selector)) result.push(child);
          walk(child);
        }
      }
    };
    walk(this);
    return result;
  }

  addEventListener(type: string, listener: (e: unknown) => void): void {
    let set = this.#listeners.get(type);
    if (!set) {
      set = new Set();
      this.#listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: (e: unknown) => void): void {
    this.#listeners.get(type)?.delete(listener);
  }

  dispatchEvent(event: MockEvent): boolean {
    event.target ??= this;
    let cur: MockElement | MockDocument | null = this;
    while (cur) {
      event.currentTarget = cur;
      const set =
        cur instanceof MockElement
          ? cur.#listeners.get(event.type)
          : cur.getListeners(event.type);
      if (set) {
        for (const fn of Array.from(set)) fn(event);
      }
      if (!event.bubbles || event.propagationStopped) break;
      cur = cur instanceof MockElement ? (cur.parentNode ?? mockDoc) : null;
    }
    return !event.defaultPrevented;
  }
}

class MockEvent {
  type: string;
  bubbles: boolean;
  cancelable: boolean;
  button: number;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  key: string;
  target: unknown = null;
  currentTarget: unknown = null;
  defaultPrevented = false;
  propagationStopped = false;

  constructor(
    type: string,
    init: {
      bubbles?: boolean;
      cancelable?: boolean;
      button?: number;
      metaKey?: boolean;
      ctrlKey?: boolean;
      altKey?: boolean;
      shiftKey?: boolean;
      key?: string;
    } = {},
  ) {
    this.type = type;
    this.bubbles = init.bubbles ?? false;
    this.cancelable = init.cancelable ?? false;
    this.button = init.button ?? 0;
    this.metaKey = init.metaKey ?? false;
    this.ctrlKey = init.ctrlKey ?? false;
    this.altKey = init.altKey ?? false;
    this.shiftKey = init.shiftKey ?? false;
    this.key = init.key ?? "";
  }

  preventDefault() {
    if (this.cancelable) this.defaultPrevented = true;
  }

  stopPropagation() {
    this.propagationStopped = true;
  }
}

class MockDocument {
  documentElement = new MockElement("html");
  body = new MockElement("body");
  #listeners = new Map<string, Set<(e: unknown) => void>>();

  constructor() {
    this.documentElement.appendChild(this.body);
  }

  createElement(tagName: string): MockElement {
    return new MockElement(tagName);
  }

  querySelectorAll(selector: string): MockElement[] {
    return this.body.querySelectorAll(selector);
  }

  addEventListener(type: string, listener: (e: unknown) => void): void {
    let set = this.#listeners.get(type);
    if (!set) {
      set = new Set();
      this.#listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: (e: unknown) => void): void {
    this.#listeners.get(type)?.delete(listener);
  }

  getListeners(type: string): Set<(e: unknown) => void> | undefined {
    return this.#listeners.get(type);
  }

  listenerCount(type: string): number {
    return this.#listeners.get(type)?.size ?? 0;
  }
}

interface ObservedEntry {
  target: MockElement;
  options: MutationObserverInit;
}

const activeObservers = new Set<MockMutationObserver>();

class MockMutationObserver {
  #callback: () => void;
  observed: ObservedEntry[] = [];

  constructor(callback: () => void) {
    this.#callback = callback;
  }

  observe(target: MockElement, options: MutationObserverInit): void {
    this.observed.push({ target, options });
    activeObservers.add(this);
  }

  disconnect(): void {
    this.observed = [];
    activeObservers.delete(this);
  }

  trigger(): void {
    this.#callback();
  }
}

function notifyObservers(
  kind: "childList" | "characterData" | "attributes",
  node: MockElement | null,
  attrName?: string,
) {
  if (!node) return;
  for (const obs of Array.from(activeObservers)) {
    for (const entry of obs.observed) {
      if (!entry.target.isConnected) continue;
      if (kind === "childList" && entry.options.childList) {
        obs.trigger();
        break;
      }
      if (kind === "characterData" && entry.options.characterData) {
        obs.trigger();
        break;
      }
      if (
        kind === "attributes" &&
        entry.options.attributes &&
        (!entry.options.attributeFilter ||
          (attrName !== undefined && entry.options.attributeFilter.includes(attrName)))
      ) {
        obs.trigger();
        break;
      }
    }
  }
}

let mockDoc: MockDocument;
let selectionCollapsed = true;
let pushStateCalls = 0;
let windowDispatchedEvents: unknown[] = [];

const originalGlobals = {
  document: globalThis.document,
  window: globalThis.window,
  MutationObserver: globalThis.MutationObserver,
  MouseEvent: globalThis.MouseEvent,
  KeyboardEvent: globalThis.KeyboardEvent,
  fetch: globalThis.fetch,
};

function setupDom() {
  mockDoc = new MockDocument();
  selectionCollapsed = true;
  pushStateCalls = 0;
  windowDispatchedEvents = [];
  activeObservers.clear();

  const mockWindow = {
    location: { origin: "https://local.getbb.app" },
    getSelection: () => ({ isCollapsed: selectionCollapsed }),
    history: {
      pushState: () => {
        pushStateCalls++;
      },
    },
    dispatchEvent: (ev: unknown) => {
      windowDispatchedEvents.push(ev);
      return true;
    },
  };

  Object.assign(globalThis, {
    document: mockDoc,
    window: mockWindow,
    MutationObserver: MockMutationObserver,
    MouseEvent: MockEvent,
    KeyboardEvent: MockEvent,
  });
}

function restoreDom() {
  setBridgeAnchor(null);
  activeObservers.clear();
  Object.assign(globalThis, originalGlobals);
}

async function flushMicrotasks(rounds = 4) {
  for (let i = 0; i < rounds; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function makeSurface(attr: "data-timeline-row-id" | "data-markdown-preview", value = "row_1") {
  const el = mockDoc.createElement("div");
  el.setAttribute(attr, value);
  mockDoc.body.appendChild(el);
  return el;
}

function makeCode(text: string, parent: MockElement): MockElement {
  const code = mockDoc.createElement("code");
  code.textContent = text;
  parent.appendChild(code);
  return code;
}

describe("browser inline thread mention pills", () => {
  beforeEach(() => {
    setupDom();
  });

  afterEach(() => {
    restoreDom();
  });

  it("decorates inline <code> mentions in timeline and markdown preview while ignoring exclusions and invalid IDs", async () => {
    const timeline = makeSurface("data-timeline-row-id", "msg_1");
    const preview = makeSurface("data-markdown-preview", "");

    const validTimeline = makeCode("@thread:thr_23456789ab", timeline);
    const validTextNode = validTimeline.childNodes[0];
    const validWithMsg = makeCode("  @thread:thr_abcdefghjk#msg=42 ", preview);

    // Excluded contexts & non-matching text
    const pre = mockDoc.createElement("pre");
    timeline.appendChild(pre);
    const inPre = makeCode("@thread:thr_23456789ab", pre);

    const anchor = mockDoc.createElement("a");
    anchor.setAttribute("href", "/projects/proj_wrong/threads/thr_23456789ab");
    timeline.appendChild(anchor);
    const inAnchor = makeCode("@thread:thr_23456789ab", anchor);

    const composer = mockDoc.createElement("div");
    composer.setAttribute("data-app-composer", "");
    timeline.appendChild(composer);
    const inComposer = makeCode("@thread:thr_23456789ab", composer);

    const nativePill = mockDoc.createElement("a");
    nativePill.setAttribute("class", "prompt-mention-pill");
    timeline.appendChild(nativePill);
    const inNativePill = makeCode("@thread:thr_23456789ab", nativePill);

    const withChildEl = mockDoc.createElement("code");
    const innerSpan = mockDoc.createElement("span");
    innerSpan.textContent = "@thread:thr_23456789ab";
    withChildEl.appendChild(innerSpan);
    timeline.appendChild(withChildEl);

    const partial = makeCode("see @thread:thr_23456789ab", timeline);
    const invalidSchema = makeCode("@thread:thr_demo01", timeline);

    const fetchCalls: Array<{ url: string; body: { threadIds: string[] } }> = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { threadIds: string[] };
      fetchCalls.push({ url: String(input), body });
      assert.equal(init?.method, "POST");
      assert.equal(init?.credentials, "same-origin");
      return new Response(
        JSON.stringify([
          { threadId: "thr_23456789ab", projectId: "proj_demo01", label: "Project Thread" },
          { threadId: "thr_abcdefghjk", projectId: "proj_personal", label: "Personal Thread" },
        ]),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    const ac = new AbortController();
    mountRemotePills({ signal: ac.signal }, { inlineMentionsEnabled: true });
    await flushMicrotasks();

    // Only the two schema-valid IDs are requested (never thr_demo01 and never proj_wrong from DOM anchor)
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].url, "/api/v1/threads/resolve-mentions");
    assert.deepEqual(fetchCalls[0].body.threadIds, ["thr_23456789ab", "thr_abcdefghjk"]);

    assert.equal(validTimeline.getAttribute(MODE_ATTR), "mention");
    assert.equal(validTimeline.getAttribute(LABEL_ATTR), "Project Thread");
    assert.equal(validTimeline.getAttribute("title"), "Thread: Project Thread");
    assert.equal(validTimeline.getAttribute("role"), "link");
    assert.equal(validTimeline.getAttribute("tabindex"), "0");
    assert.equal(validTimeline.childNodes[0], validTextNode);

    assert.equal(validWithMsg.getAttribute(MODE_ATTR), "mention");
    assert.equal(validWithMsg.getAttribute(LABEL_ATTR), "Personal Thread · #42");
    assert.equal(validWithMsg.getAttribute("title"), "Thread: Personal Thread · #42");

    for (const untouched of [inPre, inAnchor, inComposer, inNativePill, withChildEl, partial, invalidSchema]) {
      assert.equal(untouched.getAttribute(MODE_ATTR), null);
      assert.equal(untouched.getAttribute("role"), null);
    }

    ac.abort();
  });

  it("batches resolve-mentions requests into chunks of at most 32 IDs", async () => {
    const timeline = makeSurface("data-timeline-row-id");
    const alphabet = "23456789abcdefghijkmnpqrstuvwxyz";
    const ids: string[] = [];
    for (let i = 0; i < 35; i++) {
      const ch = alphabet[i % alphabet.length];
      const ch2 = alphabet[Math.floor(i / alphabet.length)];
      const id = `thr_${ch2}${ch.repeat(9)}`;
      ids.push(id);
      makeCode(`@thread:${id}`, timeline);
    }

    const batchSizes: number[] = [];
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { threadIds: string[] };
      batchSizes.push(body.threadIds.length);
      return new Response(JSON.stringify([]), { status: 200 });
    }) as typeof fetch;

    const ac = new AbortController();
    mountRemotePills({ signal: ac.signal }, { inlineMentionsEnabled: true });
    await flushMicrotasks();

    assert.deepEqual(batchSizes, [32, 3]);
    ac.abort();
  });

  it("reacts to MutationObserver childList and characterData streaming updates and cleans up on abort", async () => {
    const timeline = makeSurface("data-timeline-row-id");
    const existing = makeCode("@thread:thr_23456789ab", timeline);
    existing.setAttribute("title", "Original Title");
    existing.setAttribute("role", "note");
    existing.setAttribute("tabindex", "-1");

    const streaming = makeCode("@thread:thr_", timeline);

    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify([
          { threadId: "thr_23456789ab", projectId: "proj_demo01", label: "Demo" },
          { threadId: "thr_abcdefghjk", projectId: "proj_demo01", label: "Streamed" },
        ]),
        { status: 200 },
      )) as typeof fetch;

    const ac = new AbortController();
    mountRemotePills({ signal: ac.signal }, { inlineMentionsEnabled: true });
    await flushMicrotasks();

    assert.equal(activeObservers.size, 1);
    const [obs] = Array.from(activeObservers);
    assert.equal(obs.observed[0]?.options.characterData, true);

    assert.equal(existing.getAttribute(MODE_ATTR), "mention");
    assert.equal(streaming.getAttribute(MODE_ATTR), null);

    // Stream text completion via characterData mutation
    (streaming.childNodes[0] as MockText).data = "@thread:thr_abcdefghjk";
    await flushMicrotasks();
    assert.equal(streaming.getAttribute(MODE_ATTR), "mention");
    assert.equal(streaming.getAttribute(LABEL_ATTR), "Streamed");

    // Mutate text so it's no longer an exact match -> immediately undecorated
    (streaming.childNodes[0] as MockText).data = "@thread:thr_abcdefghjk extra";
    await flushMicrotasks();
    assert.equal(streaming.getAttribute(MODE_ATTR), null);
    assert.equal(streaming.getAttribute("role"), null);

    // Add a new row dynamically
    const row2 = makeSurface("data-timeline-row-id", "msg_2");
    const added = makeCode("@thread:thr_23456789ab#msg=9", row2);
    await flushMicrotasks();
    assert.equal(added.getAttribute(MODE_ATTR), "mention");
    assert.equal(added.getAttribute(LABEL_ATTR), "Demo · #9");

    // Externally override title on added element to verify abort doesn't clobber non-owned values
    added.setAttribute("title", "Custom External Title");

    ac.abort();

    assert.equal(activeObservers.size, 0);
    assert.equal(mockDoc.listenerCount("click"), 0);
    assert.equal(mockDoc.listenerCount("keydown"), 0);

    // Restores original attributes on `existing`
    assert.equal(existing.getAttribute(MODE_ATTR), null);
    assert.equal(existing.getAttribute(LABEL_ATTR), null);
    assert.equal(existing.getAttribute("title"), "Original Title");
    assert.equal(existing.getAttribute("role"), "note");
    assert.equal(existing.getAttribute("tabindex"), "-1");

    // Preserves externally modified title on `added`, clears owned role/tabindex/data-*
    assert.equal(added.getAttribute(MODE_ATTR), null);
    assert.equal(added.getAttribute("title"), "Custom External Title");
    assert.equal(added.getAttribute("role"), null);
    assert.equal(added.getAttribute("tabindex"), null);
  });

  it("deduplicates concurrent scans for the same threadId via inFlight", async () => {
    const timeline = makeSurface("data-timeline-row-id");
    const first = makeCode("@thread:thr_23456789ab", timeline);

    let fetchCount = 0;
    let resolveFetch!: (res: Response) => void;
    globalThis.fetch = (() => {
      fetchCount++;
      return new Promise<Response>((res) => {
        resolveFetch = res;
      });
    }) as typeof fetch;

    const ac = new AbortController();
    mountRemotePills({ signal: ac.signal }, { inlineMentionsEnabled: true });
    assert.equal(fetchCount, 1);

    // Second element with the same ID arrives while first fetch is still in-flight
    const second = makeCode("@thread:thr_23456789ab#msg=5", timeline);
    await flushMicrotasks();
    assert.equal(fetchCount, 1);

    resolveFetch(
      new Response(
        JSON.stringify([
          { threadId: "thr_23456789ab", projectId: "proj_demo01", label: "Shared" },
        ]),
        { status: 200 },
      ),
    );
    await flushMicrotasks();

    assert.equal(first.getAttribute(MODE_ATTR), "mention");
    assert.equal(first.getAttribute(LABEL_ATTR), "Shared");
    assert.equal(second.getAttribute(MODE_ATTR), "mention");
    assert.equal(second.getAttribute(LABEL_ATTR), "Shared · #5");

    ac.abort();
  });

  it("uses 30s negative cache only on HTTP 200 responses", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const timeline = makeSurface("data-timeline-row-id");
    const code = makeCode("@thread:thr_23456789ab", timeline);

    let fetchCount = 0;
    let returnHit = false;
    globalThis.fetch = (async () => {
      fetchCount++;
      return new Response(
        JSON.stringify(
          returnHit
            ? [{ threadId: "thr_23456789ab", projectId: "proj_demo01", label: "Now Visible" }]
            : [],
        ),
        { status: 200 },
      );
    }) as typeof fetch;

    const ac = new AbortController();
    mountRemotePills({ signal: ac.signal }, { inlineMentionsEnabled: true });
    await flushMicrotasks();
    assert.equal(fetchCount, 1);
    assert.equal(code.getAttribute(MODE_ATTR), null);

    // Before 30s, DOM mutation does not re-fetch negative-cached ID
    t.mock.timers.tick(29_000);
    makeCode("other", timeline);
    await flushMicrotasks();
    assert.equal(fetchCount, 1);

    // After 30s TTL expires, next scan re-fetches and decorates
    returnHit = true;
    t.mock.timers.tick(1_500);
    makeCode("other2", timeline);
    await flushMicrotasks();
    assert.equal(fetchCount, 2);
    assert.equal(code.getAttribute(MODE_ATTR), "mention");
    assert.equal(code.getAttribute(LABEL_ATTR), "Now Visible");

    ac.abort();
  });

  it("applies exponential backoff with a single coalesced retryTimer and cancels timer on abort", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const timeline = makeSurface("data-timeline-row-id");
    const code = makeCode("@thread:thr_23456789ab", timeline);

    let fetchCount = 0;
    let mode: "fail" | "ok" = "fail";
    globalThis.fetch = (async () => {
      fetchCount++;
      if (mode === "fail") {
        return new Response("Server Error", { status: 500 });
      }
      return new Response(
        JSON.stringify([
          { threadId: "thr_23456789ab", projectId: "proj_demo01", label: "Recovered" },
        ]),
        { status: 200 },
      );
    }) as typeof fetch;

    const ac = new AbortController();
    mountRemotePills({ signal: ac.signal }, { inlineMentionsEnabled: true });
    await flushMicrotasks();
    assert.equal(fetchCount, 1);
    assert.equal(code.getAttribute(MODE_ATTR), null);

    // DOM mutation inside 2s backoff window does NOT fire fetch (and does not set negativeCache)
    t.mock.timers.tick(1_000);
    makeCode("unrelated", timeline);
    await flushMicrotasks();
    assert.equal(fetchCount, 1);

    // At t = 2000ms (with NO further DOM mutations), retryTimer fires scan() -> attempt 2
    t.mock.timers.tick(1_000);
    await flushMicrotasks();
    assert.equal(fetchCount, 2);

    // Second failure sets backoff to 4000ms: at +3999ms still no 3rd fetch
    t.mock.timers.tick(3_999);
    await flushMicrotasks();
    assert.equal(fetchCount, 2);

    // Recover network, then tick remaining 1ms -> retryTimer fires and decorates already-rendered <code>
    mode = "ok";
    t.mock.timers.tick(1);
    await flushMicrotasks();
    assert.equal(fetchCount, 3);
    assert.equal(code.getAttribute(MODE_ATTR), "mention");
    assert.equal(code.getAttribute(LABEL_ATTR), "Recovered");

    ac.abort();

    // Also verify retryTimer is cancelled on abort
    const ac2 = new AbortController();
    mode = "fail";
    fetchCount = 0;
    makeCode("@thread:thr_abcdefghjk", timeline);
    mountRemotePills({ signal: ac2.signal }, { inlineMentionsEnabled: true });
    await flushMicrotasks();
    assert.equal(fetchCount, 1);
    ac2.abort();

    t.mock.timers.tick(30_000);
    await flushMicrotasks();
    assert.equal(fetchCount, 1);
  });

  it("coalesces multiple failing IDs into a single setTimeout targeting the earliest nextRetryAt", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const timeline = makeSurface("data-timeline-row-id");
    const first = makeCode("@thread:thr_23456789ab", timeline);

    let activeTimerCount = 0;
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    globalThis.setTimeout = ((fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
      activeTimerCount++;
      return origSetTimeout(() => {
        activeTimerCount--;
        fn(...args);
      }, delay);
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout> | undefined) => {
      if (id !== undefined) activeTimerCount = Math.max(0, activeTimerCount - 1);
      return origClearTimeout(id);
    }) as typeof clearTimeout;

    const requestedIds: string[][] = [];
    let succeedAll = false;
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { threadIds: string[] };
      requestedIds.push(body.threadIds);
      if (!succeedAll) {
        return new Response("Unavailable", { status: 503 });
      }
      return new Response(
        JSON.stringify(
          body.threadIds.map((id) => ({
            threadId: id,
            projectId: "proj_demo01",
            label: `Thread ${id}`,
          })),
        ),
        { status: 200 },
      );
    }) as typeof fetch;

    const ac = new AbortController();
    try {
      mountRemotePills({ signal: ac.signal }, { inlineMentionsEnabled: true });
      await flushMicrotasks();
      assert.equal(activeTimerCount, 1);

      // At t = 1000ms, second ID arrives and fails (nextRetryAt = 3000ms > existing 2000ms): still 1 timer
      t.mock.timers.tick(1_000);
      const second = makeCode("@thread:thr_abcdefghjk", timeline);
      await flushMicrotasks();
      assert.equal(activeTimerCount, 1);

      // At t = 2000ms, first timer fires: first ID retries and fails (nextRetryAt = 6000ms),
      // while second ID keeps earliest timer at t = 3000ms (still 1 timer)
      t.mock.timers.tick(1_000);
      await flushMicrotasks();
      assert.equal(activeTimerCount, 1);
      assert.deepEqual(requestedIds, [
        ["thr_23456789ab"],
        ["thr_abcdefghjk"],
        ["thr_23456789ab"],
      ]);

      // At t = 3000ms, network recovers -> second ID resolves and decorates; first ID waits until 6000ms
      succeedAll = true;
      t.mock.timers.tick(1_000);
      await flushMicrotasks();
      assert.equal(second.getAttribute(MODE_ATTR), "mention");
      assert.equal(first.getAttribute(MODE_ATTR), null);
      assert.equal(activeTimerCount, 1);

      // At t = 6000ms, first ID retries and decorates; no further timers remain
      t.mock.timers.tick(3_000);
      await flushMicrotasks();
      assert.equal(first.getAttribute(MODE_ATTR), "mention");
      assert.equal(activeTimerCount, 0);
    } finally {
      ac.abort();
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    }
  });

  it("disables inline mentions completely when inlineMentionsEnabled is false while keeping remote <a> pills", async () => {
    const timeline = makeSurface("data-timeline-row-id");
    const code = makeCode("@thread:thr_23456789ab", timeline);
    const remoteLink = mockDoc.createElement("a");
    remoteLink.setAttribute("href", "https://work.getbb.app/projects/proj_demo01/threads/thr_demo01");
    remoteLink.textContent = "work · thr_demo01";
    timeline.appendChild(remoteLink);

    let fetchCount = 0;
    globalThis.fetch = (async () => {
      fetchCount++;
      return new Response("[]", { status: 200 });
    }) as typeof fetch;

    const ac = new AbortController();
    mountRemotePills({ signal: ac.signal }, { inlineMentionsEnabled: false });
    await flushMicrotasks();

    assert.equal(fetchCount, 0);
    assert.equal(code.getAttribute(MODE_ATTR), null);
    assert.equal(remoteLink.getAttribute(MODE_ATTR), "inline");
    assert.equal(mockDoc.listenerCount("click"), 0);
    assert.equal(mockDoc.listenerCount("keydown"), 0);

    // Click does not queue pending navigation when disabled
    code.dispatchEvent(new MockEvent("click", { bubbles: true, cancelable: true, button: 0 }));

    const bridge = mockDoc.createElement("a");
    bridge.setAttribute(BRIDGE_ATTR, "");
    mockDoc.body.appendChild(bridge);
    let bridgeClicks = 0;
    bridge.addEventListener("click", () => {
      bridgeClicks++;
    });
    setBridgeAnchor(bridge as unknown as HTMLAnchorElement);
    assert.equal(bridgeClicks, 0);

    ac.abort();
  });

  it("navigates via the bridge anchor without history.pushState/popstate and handles pending navigation + abort", async () => {
    const timeline = makeSurface("data-timeline-row-id");
    const personalCode = makeCode("@thread:thr_23456789ab", timeline);
    const projectCode = makeCode("@thread:thr_abcdefghjk#msg=42", timeline);

    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify([
          { threadId: "thr_23456789ab", projectId: "proj_personal", label: "Personal" },
          { threadId: "thr_abcdefghjk", projectId: "proj_demo01", label: "Project" },
        ]),
        { status: 200 },
      )) as typeof fetch;

    // Foreign hidden anchor without BRIDGE_ATTR must be ignored
    const foreignAnchor = mockDoc.createElement("a");
    foreignAnchor.setAttribute("hidden", "");
    mockDoc.body.appendChild(foreignAnchor);
    let foreignClicks = 0;
    foreignAnchor.addEventListener("click", () => {
      foreignClicks++;
    });
    setBridgeAnchor(foreignAnchor as unknown as HTMLAnchorElement);

    const ac = new AbortController();
    mountRemotePills({ signal: ac.signal }, { inlineMentionsEnabled: true });
    await flushMicrotasks();

    // Click before own bridge mounts -> queues at most ONE pendingNavigation (second overwrites first)
    personalCode.dispatchEvent(new MockEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    projectCode.dispatchEvent(
      new MockEvent("click", { bubbles: true, cancelable: true, button: 0, metaKey: true }),
    );
    assert.equal(foreignClicks, 0);
    assert.equal(pushStateCalls, 0);
    assert.equal(windowDispatchedEvents.length, 0);

    // Mount own bridge anchor -> executes pending navigation exactly once
    const bridge = mockDoc.createElement("a");
    bridge.setAttribute(BRIDGE_ATTR, "");
    mockDoc.body.appendChild(bridge);
    const bridgeEvents: Array<{ href: string | null; metaKey: boolean; ctrlKey: boolean }> = [];
    bridge.addEventListener("click", (e) => {
      const ev = e as MockEvent;
      bridgeEvents.push({
        href: bridge.getAttribute("href"),
        metaKey: ev.metaKey,
        ctrlKey: ev.ctrlKey,
      });
    });

    setBridgeAnchor(bridge as unknown as HTMLAnchorElement);
    assert.deepEqual(bridgeEvents, [
      {
        href: "/projects/proj_demo01/threads/thr_abcdefghjk#msg=42",
        metaKey: true,
        ctrlKey: false,
      },
    ]);

    // Re-calling setBridgeAnchor does not replay
    setBridgeAnchor(bridge as unknown as HTMLAnchorElement);
    assert.equal(bridgeEvents.length, 1);

    // Direct click and keyboard Enter/Space on decorated codes
    personalCode.dispatchEvent(new MockEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    projectCode.dispatchEvent(
      new MockEvent("keydown", { bubbles: true, cancelable: true, key: "Enter", ctrlKey: true }),
    );
    personalCode.dispatchEvent(new MockEvent("keydown", { bubbles: true, cancelable: true, key: " " }));

    assert.equal(bridgeEvents.length, 4);
    assert.equal(bridgeEvents[1].href, "/threads/thr_23456789ab");
    assert.equal(bridgeEvents[2].href, "/projects/proj_demo01/threads/thr_abcdefghjk#msg=42");
    assert.equal(bridgeEvents[2].ctrlKey, true);
    assert.equal(bridgeEvents[3].href, "/threads/thr_23456789ab");

    // Ignored clicks: non-primary button, altKey, shiftKey, non-collapsed selection
    personalCode.dispatchEvent(new MockEvent("click", { bubbles: true, cancelable: true, button: 2 }));
    personalCode.dispatchEvent(
      new MockEvent("click", { bubbles: true, cancelable: true, button: 0, altKey: true }),
    );
    personalCode.dispatchEvent(
      new MockEvent("click", { bubbles: true, cancelable: true, button: 0, shiftKey: true }),
    );
    selectionCollapsed = false;
    personalCode.dispatchEvent(new MockEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    selectionCollapsed = true;
    assert.equal(bridgeEvents.length, 4);

    // Unmount bridge, queue pending navigation, then abort -> pending navigation must be cleared
    setBridgeAnchor(null);
    personalCode.dispatchEvent(new MockEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    ac.abort();
    setBridgeAnchor(bridge as unknown as HTMLAnchorElement);
    assert.equal(bridgeEvents.length, 4);
    assert.equal(pushStateCalls, 0);
    assert.equal(windowDispatchedEvents.length, 0);
  });
});

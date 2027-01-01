// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { enforce, mountComposerCap } from "./composer-cap";

/** jsdom has no layout — stub geometry per element via props. */
function box(el: Element, top: number, height: number) {
  Object.defineProperty(el, "getBoundingClientRect", {
    value: () => ({ top, bottom: top + height, height, width: 390, left: 0, right: 390, x: 0, y: top, toJSON: () => ({}) }),
    configurable: true,
  });
}

function buildDom(opts: { rows: number; rowH?: number; queueH?: number }) {
  const { rows, rowH = 60, queueH } = opts;
  const card = document.createElement("div");
  card.setAttribute("data-app-composer", "");
  const editor = document.createElement("div");
  editor.className = "overflow-y-auto";
  const pm = document.createElement("div");
  pm.className = "ProseMirror";
  editor.appendChild(pm);
  const frame = document.createElement("div");
  frame.setAttribute("data-queued-messages-scroll-frame", "");
  const scroll = document.createElement("div");
  scroll.setAttribute("data-queued-messages-scroll", "");
  scroll.style.paddingTop = "4px";
  scroll.style.paddingBottom = "12px";
  const ul = document.createElement("ul");
  ul.style.paddingTop = "4px";
  const lis: HTMLElement[] = [];
  let top = 0;
  for (let i = 0; i < rows; i++) {
    const li = document.createElement("li");
    box(li, top, rowH);
    top += rowH;
    ul.appendChild(li);
    lis.push(li);
  }
  scroll.appendChild(ul);
  frame.appendChild(scroll);
  card.appendChild(frame);
  card.appendChild(editor);
  document.body.appendChild(card);
  Object.defineProperty(ul, "scrollHeight", { value: rows * rowH + 4, configurable: true });
  const realQH = queueH ?? rows * rowH + 16 + 4;
  box(scroll, 0, realQH);
  box(frame, 0, realQH);
  box(editor, 0, 200);
  box(card, 400, 420); // card content = editor 200 + queue 220
  Object.defineProperty(editor, "scrollHeight", { value: 200, configurable: true });
  return { card, editor, scroll, frame, lis };
}

const win = { innerHeight: 932 } as Window; // cap = floor((932-96)/3) = 278

/* jsdom keeps appended cards in document.body across tests — a stale card's
   mocked queue heights leak into parent-scope candidate picks otherwise. */
afterEach(() => {
  vi.useRealTimers();
  document.body.replaceChildren();
  document.documentElement.removeAttribute("data-cap-debug");
  document.documentElement.removeAttribute("data-cap-mounted");
});

describe("enforce: expanded queue shows exactly min(N,3) items", () => {
  it("2 items → height of both + paddings", () => {
    const { card, scroll, frame } = buildDom({ rows: 2 });
    enforce(card, win);
    // 2*60 rows + scroll padY 16 + ul padY 4 = 140
    expect(scroll.style.maxHeight).toBe("140px");
    expect(frame.style.maxHeight).toBe("140px");
  });
  it("5 items → height of first 3 + paddings", () => {
    const { card, scroll } = buildDom({ rows: 5 });
    enforce(card, win);
    expect(scroll.style.maxHeight).toBe("200px"); // 3*60+16+4
  });
  it("1 item → single row", () => {
    const { card, scroll } = buildDom({ rows: 1 });
    enforce(card, win);
    expect(scroll.style.maxHeight).toBe("80px"); // 60+16+4
  });
  it("collapsed queue (0 height) → no clamp, nothing resurrected", () => {
    const { card, scroll, frame } = buildDom({ rows: 2, queueH: 0 });
    enforce(card, win);
    expect(scroll.style.maxHeight).toBe("");
    expect(frame.style.maxHeight).toBe("");
  });
  it("editor clamps when natural card height exceeds cap", () => {
    const { card, editor } = buildDom({ rows: 1 });
    enforce(card, win);
    // card 420 > cap 278 → desired = max(104, 200-(420-278)) = 104
    expect(editor.style.maxHeight).toBe("104px");
  });
  it("clears clamps when card fits under cap", () => {
    const { card, editor, scroll } = buildDom({ rows: 1 });
    box(card, 0, 100); // small card
    enforce(card, win);
    expect(editor.style.maxHeight).toBe("");
    // queue clamp is unconditional: 1 row still bounded
    expect(scroll.style.maxHeight).toBe("80px");
  });
  it("grows only the queue's own section, slack from in-section siblings", () => {
    const { card, scroll, frame } = buildDom({ rows: 2 });
    box(scroll, 0, 103);
    box(frame, 0, 103);
    // Real host shape: section > [header 30 + frame]; the grid/card above
    // must never get a min-height — it stretch-inflates sibling tracks.
    const section = document.createElement("section");
    const header = document.createElement("div");
    box(header, 0, 30);
    card.removeChild(frame);
    section.appendChild(header);
    section.appendChild(frame);
    card.insertBefore(section, card.firstChild);
    box(section, 0, 140);
    enforce(card, win);
    // needed frame 140 + header slack 30 = 170 > 140 → grown on the section
    expect(section.style.minHeight).toBe("170px");
    expect(card.style.minHeight).toBe("");
    // Header collapses (idle state) → slack 0 → want 140 ≤ h → released
    box(header, 0, 0);
    enforce(card, win);
    expect(section.style.minHeight).toBe("140px");
    // queue collapse → everything cleared
    box(scroll, 0, 0);
    enforce(card, win);
    expect(section.style.minHeight).toBe("");
    expect(scroll.style.maxHeight).toBe("");
  });
  it("editor cap skips ProseMirror/scroll inside the queue (inline edit)", () => {
    const { card, scroll, frame, editor } = buildDom({ rows: 2 });
    // Inline edit open: the row holds an overflow-auto wrapper with .ProseMirror
    const qWrap = document.createElement("div");
    qWrap.className = "overflow-y-auto";
    const qPm = document.createElement("div");
    qPm.className = "ProseMirror";
    qWrap.appendChild(qPm);
    scroll.appendChild(qWrap);
    box(card, 400, 420); // over cap → editor must be clamped, queue scroll not
    enforce(card, win);
    expect(scroll.style.maxHeight).toBe("140px"); // queue clamp intact
    expect(editor.style.maxHeight).toBe("104px"); // cap hit the REAL editor
    expect(qWrap.style.maxHeight).toBe("");       // queue's own scroll untouched
  });
  it("dividers (h-0, marked) are not counted as items", () => {
    const { card, scroll, lis } = buildDom({ rows: 3 });
    lis[1].setAttribute("data-queued-message-group-divider", "");
    enforce(card, win);
    // 2 реальных сообщения — 1-е и 3-е li; высота до низа 3-го = 180 + pads 20
    expect(scroll.style.maxHeight).toBe("200px");
  });
  it("removes all queue and section grants while an inline editor is mounted", () => {
    const { card, scroll, frame, lis } = buildDom({ rows: 2 });
    const section = document.createElement("section");
    card.removeChild(frame);
    section.appendChild(frame);
    card.insertBefore(section, card.firstChild);
    box(scroll, 0, 103);
    box(frame, 0, 103);
    box(section, 0, 103);

    enforce(card, win);
    expect(scroll.style.maxHeight).toBe("140px");
    expect(frame.style.maxHeight).toBe("140px");
    expect(section.style.minHeight).toBe("140px");

    lis[0].setAttribute("data-queued-message-inline-editor", "");
    // The host pins the section/frame to an explicit pixel height
    // (expand transition + stored resize) — stale dead space while editing.
    // Cleared only when it exceeds natural content (+8): a correct pin stays.
    Object.defineProperty(scroll, "scrollHeight", { value: 140, configurable: true });
    section.style.height = "585px";
    frame.style.height = "300px";
    enforce(card, win);
    expect(scroll.style.maxHeight).toBe("");
    expect(frame.style.maxHeight).toBe("");
    expect(section.style.minHeight).toBe("");
    expect(section.style.height).toBe("");
    expect(frame.style.height).toBe("");

    // A correct host pin (<= natural + 8) survives — no oscillation.
    // buildDom gives the scroll the host padding pt-1 pb-3 = 16px, so the
    // threshold here exercises padY(queue) being included in natural height.
    section.style.height = "140px";
    enforce(card, win);
    expect(section.style.height).toBe("140px");

    // Pin-stretched scroll: its own scrollHeight reports the inflated
    // clientHeight, so the stale pin would confirm itself — the natural
    // height must be read from the <ul> content instead. scrollHeight is
    // set equal to the pin (clientHeight): an implementation reading the
    // scroll's own scrollHeight would wrongly keep the pin.
    Object.defineProperty(scroll, "scrollHeight", { value: 585, configurable: true });
    box(scroll, 0, 585);
    Object.defineProperty(scroll.firstElementChild, "scrollHeight", { value: 140, configurable: true });
    section.style.height = "585px";
    enforce(card, win);
    expect(section.style.height).toBe("");

    // If the <ul> itself stretches under the pin (host reserve lives in
    // content), natural height inflates equally — the pin is kept
    // (fail-safe: never clear what is not provably stale).
    Object.defineProperty(scroll.firstElementChild, "scrollHeight", { value: 585, configurable: true });
    section.style.height = "585px";
    enforce(card, win);
    expect(section.style.height).toBe("585px");
    Object.defineProperty(scroll.firstElementChild, "scrollHeight", { value: 124, configurable: true });
    Object.defineProperty(scroll, "scrollHeight", { value: 140, configurable: true });

    // Collapsed queue keeps its pin even with the editor mounted —
    // clearing it would expand the panel.
    box(scroll, 0, 0);
    section.style.height = "44px";
    enforce(card, win);
    expect(section.style.height).toBe("44px");
    box(scroll, 0, 103);

    lis[0].removeAttribute("data-queued-message-inline-editor");
    enforce(card, win);
    expect(scroll.style.maxHeight).toBe("140px");
    expect(frame.style.maxHeight).toBe("140px");
    expect(section.style.minHeight).toBe("140px");
  });
  it("clears only px-format pins and only beyond natural+8 — boundary on scroll, frame, section", () => {
    const { card, scroll, frame, lis } = buildDom({ rows: 2 });
    const section = document.createElement("section");
    card.removeChild(frame);
    section.appendChild(frame);
    card.insertBefore(section, card.firstChild);
    box(scroll, 0, 140);
    box(frame, 0, 140);
    box(section, 0, 140);
    lis[0].setAttribute("data-queued-message-inline-editor", "");
    // natural heights here: qContent = ul 124 + padY(queue) 16 = 140;
    // jsdom padY(frame)=padY(section)=0, no siblings → naturalFrame = naturalSec = 140.

    // Non-px values are host-owned (resize/percent layout) — never touched.
    // Values above the natural+8 threshold so a naive parseFloat would evict them.
    scroll.style.height = "200%";
    frame.style.height = "200%";
    section.style.height = "200%";
    enforce(card, win);
    expect(scroll.style.height).toBe("200%");
    expect(frame.style.height).toBe("200%");
    expect(section.style.height).toBe("200%");

    // Boundary: pin == natural + 8 survives, pin == natural + 9 is cleared.
    scroll.style.height = "148px";
    frame.style.height = "148px";
    section.style.height = "148px";
    enforce(card, win);
    expect(scroll.style.height).toBe("148px");
    expect(frame.style.height).toBe("148px");
    expect(section.style.height).toBe("148px");
    scroll.style.height = "149px";
    frame.style.height = "149px";
    section.style.height = "149px";
    enforce(card, win);
    expect(scroll.style.height).toBe("");
    expect(frame.style.height).toBe("");
    expect(section.style.height).toBe("");
  });
  it("without a frame wrapper the scroll padY is counted once, not twice", () => {
    const { card, scroll, frame, lis } = buildDom({ rows: 2 });
    card.removeChild(frame);
    const section = document.createElement("section");
    section.appendChild(scroll);
    card.insertBefore(section, card.firstChild);
    box(scroll, 0, 140);
    box(section, 0, 140);
    lis[0].setAttribute("data-queued-message-inline-editor", "");
    // natural = qContent 140 + padY(section 0) + 0 siblings = 140.
    // A double padY(queue) would raise the threshold to 164 and keep 149.
    section.style.height = "149px";
    enforce(card, win);
    expect(section.style.height).toBe("");
  });
  it("reconciles grown section grant down to want after large row/editor closes (delta ~ 0)", () => {
    const { card, scroll, frame, lis } = buildDom({ rows: 2 });
    const section = document.createElement("section");
    card.removeChild(frame);
    section.appendChild(frame);
    card.insertBefore(section, card.firstChild);

    // Initial state: row 0 was large (300px), requiring a large grant (380px)
    box(lis[0], 0, 300);
    box(lis[1], 300, 60);
    box(scroll, 0, 103);
    box(frame, 0, 103);
    box(section, 0, 103);
    enforce(card, win);
    expect(section.style.minHeight).toBe("380px");

    // Editor closes / row shrinks back to 60px.
    // scroll reports 140px (roomBefore = 140, queueMax = 140 -> delta = 0).
    // Section still holds 380px from previous grant.
    box(lis[0], 0, 60);
    box(lis[1], 60, 60);
    box(scroll, 0, 140);
    box(frame, 0, 140);
    box(section, 0, 380);

    enforce(card, win);
    // Overinflated grant must be reconciled down to actual want (140px)
    expect(section.style.minHeight).toBe("140px");
  });
});

function spyMaxHeight(el: HTMLElement) {
  const writes: string[] = [];
  const style = el.style;
  Object.defineProperty(style, "maxHeight", {
    configurable: true,
    get() {
      return style.getPropertyValue("max-height");
    },
    set(val: string) {
      writes.push(val);
      if (val === "") style.removeProperty("max-height");
      else style.setProperty("max-height", val);
    },
  });
  return writes;
}

function buildSectionDom(opts: {
  rows: number;
  sectionHeight?: string;
  sectionRectH?: number;
  headerH?: number;
  chevronH?: number;
  borderYEach?: number;
  external?: boolean;
}) {
  const {
    rows,
    sectionHeight = "360px",
    sectionRectH = 360,
    headerH = 30,
    chevronH = 24,
    borderYEach = 0,
    external = false,
  } = opts;
  const dom = buildDom({ rows });
  const { card, frame } = dom;
  const section = document.createElement("section");
  section.style.height = sectionHeight;
  if (borderYEach > 0) {
    section.style.borderTopWidth = `${borderYEach}px`;
    section.style.borderBottomWidth = `${borderYEach}px`;
    section.style.borderTopStyle = "solid";
    section.style.borderBottomStyle = "solid";
  }
  const header = document.createElement("div");
  box(header, 0, headerH);
  const chevron = document.createElement("button");
  box(chevron, 0, chevronH);
  card.removeChild(frame);
  section.appendChild(header);
  section.appendChild(frame);
  section.appendChild(chevron);
  const wrapper = document.createElement("div");
  document.body.removeChild(card);
  if (external) {
    wrapper.appendChild(section);
    wrapper.appendChild(card);
  } else {
    const grid = document.createElement("div");
    grid.appendChild(section);
    card.insertBefore(grid, card.firstChild);
    wrapper.appendChild(card);
  }
  document.body.appendChild(wrapper);
  box(section, 0, sectionRectH);
  return { ...dom, section, header, chevron, wrapper };
}

describe("PLUG-662 A: queue measurement without lifting maxHeight and scrollTop preservation", () => {
  it("A1: never writes maxHeight='none' to scroll or frame on N=2 and N=5 across two passes", () => {
    for (const rows of [2, 5]) {
      document.body.replaceChildren();
      const { card, scroll, frame } = buildDom({ rows });
      const scrollWrites = spyMaxHeight(scroll);
      const frameWrites = spyMaxHeight(frame);

      enforce(card, win);
      enforce(card, win);

      expect(scrollWrites).not.toContain("none");
      expect(frameWrites).not.toContain("none");
      expect(scroll.style.maxHeight).toBe(rows === 2 ? "140px" : "200px");
      expect(frame.style.maxHeight).toBe(rows === 2 ? "140px" : "200px");
    }
  });

  it("A2: preserves scrollTop=120 when writing maxHeight resets scrollTop to 0", () => {
    const { card, scroll } = buildDom({ rows: 8 });
    let st = 120;
    Object.defineProperty(scroll, "scrollTop", {
      configurable: true,
      get: () => st,
      set: (v: number) => { st = v; },
    });
    const style = scroll.style;
    Object.defineProperty(style, "maxHeight", {
      configurable: true,
      get: () => style.getPropertyValue("max-height"),
      set: (val: string) => {
        if (val === "") style.removeProperty("max-height");
        else style.setProperty("max-height", val);
        st = 0; // simulate browser scrollTop clamp
      },
    });

    enforce(card, win);
    expect(scroll.scrollTop).toBe(120);
  });

  it("A3: does not call scrollTop setter when scrollTop=0", () => {
    const { card, scroll } = buildDom({ rows: 8 });
    const setScrollTop = vi.fn();
    Object.defineProperty(scroll, "scrollTop", {
      configurable: true,
      get: () => 0,
      set: setScrollTop,
    });

    enforce(card, win);
    expect(setScrollTop).not.toHaveBeenCalled();
  });

  it("A4: N=2 sums direct children (1px sentinel + 124px ul + 1px sentinel) + padY, ignoring queue.scrollHeight=297", () => {
    const { card, scroll } = buildDom({ rows: 2 });
    const topSentinel = document.createElement("div");
    const bottomSentinel = document.createElement("div");
    Object.defineProperty(topSentinel, "scrollHeight", { value: 1, configurable: true });
    Object.defineProperty(bottomSentinel, "scrollHeight", { value: 1, configurable: true });
    scroll.insertBefore(topSentinel, scroll.firstChild);
    scroll.appendChild(bottomSentinel);
    Object.defineProperty(scroll, "scrollHeight", { value: 297, configurable: true });

    enforce(card, win);
    // 1 + 124 + 1 + padY(16) = 142
    expect(scroll.style.maxHeight).toBe("142px");
  });

  it("A5: excludes position:fixed and position:absolute direct children from short-queue intrinsic height", () => {
    const { card, scroll } = buildDom({ rows: 2 });
    const topSentinel = document.createElement("div");
    const bottomSentinel = document.createElement("div");
    const fixedLive = document.createElement("div");
    const absOverlay = document.createElement("div");
    fixedLive.style.position = "fixed";
    absOverlay.style.position = "absolute";
    Object.defineProperty(topSentinel, "scrollHeight", { value: 1, configurable: true });
    Object.defineProperty(bottomSentinel, "scrollHeight", { value: 1, configurable: true });
    Object.defineProperty(fixedLive, "scrollHeight", { value: 20, configurable: true });
    Object.defineProperty(absOverlay, "scrollHeight", { value: 30, configurable: true });
    scroll.insertBefore(topSentinel, scroll.firstChild);
    scroll.appendChild(bottomSentinel);
    scroll.appendChild(fixedLive);
    scroll.appendChild(absOverlay);
    Object.defineProperty(scroll, "scrollHeight", { value: 297, configurable: true });

    enforce(card, win);
    expect(scroll.style.maxHeight).toBe("142px");
  });

  it("A6: 1px hysteresis keeps cap stable across +0.5px, +0.5px, and -1px shifts at same row count", () => {
    const { card, scroll, lis } = buildDom({ rows: 5 });
    const writes = spyMaxHeight(scroll);

    enforce(card, win);
    expect(scroll.style.maxHeight).toBe("200px");
    writes.length = 0;

    // +0.5px (bottom 180 -> 180.5 => ceil 201, delta 1)
    box(lis[2], 120, 60.5);
    enforce(card, win);
    expect(scroll.style.maxHeight).toBe("200px");
    expect(writes).toHaveLength(0);

    // another +0.5px (+1px from original: bottom 181 => ceil 201, delta 1)
    box(lis[2], 120, 61);
    enforce(card, win);
    expect(scroll.style.maxHeight).toBe("200px");
    expect(writes).toHaveLength(0);

    // -1px from original (bottom 179 => ceil 199, delta 1)
    box(lis[2], 120, 59);
    enforce(card, win);
    expect(scroll.style.maxHeight).toBe("200px");
    expect(writes).toHaveLength(0);
  });

  it("A7: updates maxHeight on 2px change or 1px change accompanied by row count change", () => {
    // Part 1: 2px change at same row count
    const dom1 = buildDom({ rows: 5 });
    enforce(dom1.card, win);
    expect(dom1.scroll.style.maxHeight).toBe("200px");
    box(dom1.lis[2], 120, 62); // +2px
    enforce(dom1.card, win);
    expect(dom1.scroll.style.maxHeight).toBe("202px");

    // Part 2: 1px change together with row count change (5 -> 6)
    document.body.replaceChildren();
    const dom2 = buildDom({ rows: 5 });
    enforce(dom2.card, win);
    expect(dom2.scroll.style.maxHeight).toBe("200px");
    box(dom2.lis[2], 120, 61); // +1px
    const extraLi = document.createElement("li");
    box(extraLi, 300, 60);
    dom2.scroll.querySelector("ul")!.appendChild(extraLi);
    enforce(dom2.card, win);
    expect(dom2.scroll.style.maxHeight).toBe("201px");
  });
});

describe("PLUG-662 B: section upper bound, full cleanup, dispose and inline-editor sentinels", () => {
  it("B1: sets section.style.maxHeight = 254px (200 + 30 + 24) and keeps host style.height = 360px", () => {
    const { card, section } = buildSectionDom({ rows: 8, headerH: 30, chevronH: 24, borderYEach: 0 });
    enforce(card, win);
    expect(section.style.maxHeight).toBe("254px");
    expect(section.style.height).toBe("360px");
  });

  it("B2: includes top and bottom section borders (1px each -> 256px)", () => {
    const { card, section } = buildSectionDom({ rows: 8, headerH: 30, chevronH: 24, borderYEach: 1 });
    enforce(card, win);
    expect(section.style.maxHeight).toBe("256px");
    expect(section.style.height).toBe("360px");
  });

  it("B3: clears section maxHeight/minHeight and scroll/frame maxHeight on collapse, empty, inline editor, and dispose", () => {
    // Case 1: scroll height 0
    {
      const { card, scroll, frame, section } = buildSectionDom({ rows: 8, sectionRectH: 150 });
      enforce(card, win);
      expect(section.style.maxHeight).toBe("254px");
      expect(section.style.minHeight).toBe("254px");
      box(scroll, 0, 0);
      enforce(card, win);
      expect(section.style.maxHeight).toBe("");
      expect(section.style.minHeight).toBe("");
      expect(scroll.style.maxHeight).toBe("");
      expect(frame.style.maxHeight).toBe("");
    }
    // Case 2: N = 0
    {
      document.body.replaceChildren();
      const { card, scroll, frame, section } = buildSectionDom({ rows: 8, sectionRectH: 150 });
      enforce(card, win);
      expect(section.style.maxHeight).toBe("254px");
      scroll.querySelector("ul")!.replaceChildren();
      enforce(card, win);
      expect(section.style.maxHeight).toBe("");
      expect(section.style.minHeight).toBe("");
      expect(scroll.style.maxHeight).toBe("");
      expect(frame.style.maxHeight).toBe("");
    }
    // Case 3: inline editor mounted
    {
      document.body.replaceChildren();
      const { card, scroll, frame, section, lis } = buildSectionDom({ rows: 8, sectionRectH: 150 });
      enforce(card, win);
      expect(section.style.maxHeight).toBe("254px");
      lis[0].setAttribute("data-queued-message-inline-editor", "");
      enforce(card, win);
      expect(section.style.maxHeight).toBe("");
      expect(section.style.minHeight).toBe("");
      expect(scroll.style.maxHeight).toBe("");
      expect(frame.style.maxHeight).toBe("");
    }
    // Case 4: dispose()
    {
      document.body.replaceChildren();
      const { scroll, frame, section } = buildSectionDom({ rows: 8, sectionRectH: 150 });
      const dispose = mountComposerCap(undefined, document, window);
      expect(section.style.maxHeight).toBe("254px");
      expect(section.style.minHeight).toBe("254px");
      expect(scroll.style.maxHeight).toBe("200px");
      expect(frame.style.maxHeight).toBe("200px");
      dispose();
      expect(section.style.maxHeight).toBe("");
      expect(section.style.minHeight).toBe("");
      expect(scroll.style.maxHeight).toBe("");
      expect(frame.style.maxHeight).toBe("");
    }
  });

  it("B4: dispose() cancels pending 300ms retry and MutationObserver debounce so styles stay cleared", async () => {
    vi.useFakeTimers();
    const { scroll, frame, section } = buildSectionDom({ rows: 8, sectionRectH: 150 });
    const dispose = mountComposerCap(undefined, document, window);
    expect(section.style.maxHeight).toBe("254px");
    // Trigger a relevant mutation so MO schedules its 0ms debounce timer while 300ms retry is also pending
    const extraLi = document.createElement("li");
    box(extraLi, 480, 60);
    scroll.querySelector("ul")!.appendChild(extraLi);
    await Promise.resolve(); // flush MO microtask -> schedules 0ms debounce

    dispose();
    expect(section.style.maxHeight).toBe("");
    expect(section.style.minHeight).toBe("");
    expect(scroll.style.maxHeight).toBe("");
    expect(frame.style.maxHeight).toBe("");

    vi.advanceTimersByTime(1000);
    expect(section.style.maxHeight).toBe("");
    expect(section.style.minHeight).toBe("");
    expect(scroll.style.maxHeight).toBe("");
    expect(frame.style.maxHeight).toBe("");
  });

  it("B5: inline editor reads <ul> height past 1px sentinel and fails open when <ul> scrollHeight is 0", () => {
    const { card, scroll, frame, lis } = buildDom({ rows: 2 });
    const section = document.createElement("section");
    card.removeChild(frame);
    section.appendChild(frame);
    card.insertBefore(section, card.firstChild);
    box(scroll, 0, 140);
    box(frame, 0, 140);
    box(section, 0, 140);
    const sentinel = document.createElement("div");
    Object.defineProperty(sentinel, "scrollHeight", { value: 1, configurable: true });
    scroll.insertBefore(sentinel, scroll.firstChild);
    const ul = scroll.querySelector("ul")!;
    lis[0].setAttribute("data-queued-message-inline-editor", "");

    // Case 1: <ul> scrollHeight = 124 -> qContent = 124 + 16 = 140
    Object.defineProperty(ul, "scrollHeight", { value: 124, configurable: true });
    section.style.height = "140px";
    enforce(card, win);
    expect(section.style.height).toBe("140px");

    section.style.height = "585px";
    enforce(card, win);
    expect(section.style.height).toBe("");

    // Case 2: <ul> exists with scrollHeight = 0 -> must NOT fall back to 1px sentinel; pins preserved (fail-open)
    Object.defineProperty(ul, "scrollHeight", { value: 0, configurable: true });
    section.style.height = "301px";
    enforce(card, win);
    expect(section.style.height).toBe("301px");

    section.style.height = "585px";
    enforce(card, win);
    expect(section.style.height).toBe("585px");
  });

  it("B6: section ancestors never receive maxHeight or minHeight", () => {
    const { card, section, wrapper } = buildSectionDom({ rows: 8, headerH: 30, chevronH: 24 });
    enforce(card, win);
    expect(section.style.maxHeight).toBe("254px");
    for (let p = section.parentElement; p && p !== document.documentElement; p = p.parentElement) {
      expect(p.style.maxHeight).toBe("");
      expect(p.style.minHeight).toBe("");
    }
    expect(wrapper.style.maxHeight).toBe("");
    expect(wrapper.style.minHeight).toBe("");
  });
});

describe("PLUG-662 C: MutationObserver filtering, debug write dedup, and v7 marker", () => {
  async function flushMo() {
    await Promise.resolve();
    vi.advanceTimersByTime(50);
  }

  it("C1: ignores scroll shadow mount and unmount on [data-queued-messages-scroll-frame]", async () => {
    vi.useFakeTimers();
    const { scroll, frame } = buildSectionDom({ rows: 5 });
    const dispose = mountComposerCap(undefined, document, window);
    vi.advanceTimersByTime(400); // drain initial 300ms retry

    const rectSpy = vi.spyOn(scroll, "getBoundingClientRect");
    const shadow = document.createElement("div");
    shadow.setAttribute("placement", "above");
    frame.appendChild(shadow);
    await flushMo();
    expect(rectSpy).not.toHaveBeenCalled();

    frame.removeChild(shadow);
    await flushMo();
    expect(rectSpy).not.toHaveBeenCalled();
    dispose();
  });

  it("C2: ignores portals in document.body and chat feed mutations outside card", async () => {
    vi.useFakeTimers();
    const { scroll } = buildSectionDom({ rows: 5 });
    const chatFeed = document.createElement("div");
    chatFeed.className = "chat-feed";
    document.body.appendChild(chatFeed);
    const dispose = mountComposerCap(undefined, document, window);
    vi.advanceTimersByTime(400);

    const rectSpy = vi.spyOn(scroll, "getBoundingClientRect");
    const portal = document.createElement("div");
    portal.setAttribute("data-radix-popper-content-wrapper", "");
    document.body.appendChild(portal);
    await flushMo();
    expect(rectSpy).not.toHaveBeenCalled();

    const msg = document.createElement("div");
    msg.textContent = "streaming chunk";
    chatFeed.appendChild(msg);
    await flushMo();
    expect(rectSpy).not.toHaveBeenCalled();
    dispose();
  });

  it("C3: runs enforce when row is added to <ul> or node with [data-queued-message-row] is added to frame", async () => {
    vi.useFakeTimers();
    const { scroll, frame } = buildSectionDom({ rows: 5 });
    const dispose = mountComposerCap(undefined, document, window);
    vi.advanceTimersByTime(400);

    const rectSpy = vi.spyOn(scroll, "getBoundingClientRect");
    const li = document.createElement("li");
    box(li, 300, 60);
    scroll.querySelector("ul")!.appendChild(li);
    await flushMo();
    expect(rectSpy).toHaveBeenCalled();

    vi.advanceTimersByTime(400);
    rectSpy.mockClear();

    const rowWrap = document.createElement("div");
    const innerRow = document.createElement("div");
    innerRow.setAttribute("data-queued-message-row", "");
    rowWrap.appendChild(innerRow);
    frame.appendChild(rowWrap);
    await flushMo();
    expect(rectSpy).toHaveBeenCalled();
    dispose();
  });

  it("C4: runs enforce when class changes on an ancestor of the composer card", async () => {
    vi.useFakeTimers();
    const { scroll, wrapper } = buildSectionDom({ rows: 5 });
    const dispose = mountComposerCap(undefined, document, window);
    vi.advanceTimersByTime(400);

    const rectSpy = vi.spyOn(scroll, "getBoundingClientRect");
    wrapper.classList.add("active-turn");
    await flushMo();
    expect(rectSpy).toHaveBeenCalled();
    dispose();
  });

  it("C5: picks up a new [data-app-composer] added inside a wrapper element", async () => {
    vi.useFakeTimers();
    const dispose = mountComposerCap(undefined, document, window);

    const container = document.createElement("div");
    const { card, scroll } = buildDom({ rows: 2 });
    document.body.removeChild(card);
    container.appendChild(card);
    document.body.appendChild(container);
    await flushMo();

    expect(scroll.style.maxHeight).toBe("140px");
    dispose();
  });

  it("C6: runs enforce when queue lives in form.parentElement outside card and a row is added", async () => {
    vi.useFakeTimers();
    const { scroll } = buildSectionDom({ rows: 5, external: true });
    const dispose = mountComposerCap(undefined, document, window);
    vi.advanceTimersByTime(400);

    const rectSpy = vi.spyOn(scroll, "getBoundingClientRect");
    const li = document.createElement("li");
    box(li, 300, 60);
    scroll.querySelector("ul")!.appendChild(li);
    await flushMo();
    expect(rectSpy).toHaveBeenCalled();
    dispose();
  });

  it("C7: runs enforce when a single mutation batch contains both a shadow and a new row", async () => {
    vi.useFakeTimers();
    const { scroll, frame } = buildSectionDom({ rows: 5 });
    const dispose = mountComposerCap(undefined, document, window);
    vi.advanceTimersByTime(400);

    const rectSpy = vi.spyOn(scroll, "getBoundingClientRect");
    const shadow = document.createElement("div");
    shadow.setAttribute("placement", "below");
    const li = document.createElement("li");
    box(li, 300, 60);
    frame.appendChild(shadow);
    scroll.querySelector("ul")!.appendChild(li);
    await flushMo();
    expect(rectSpy).toHaveBeenCalled();
    dispose();
  });

  it("C8: writes data-cap-debug on first pass, skips identical pass, writes on rows change, and writes again if attribute removed", async () => {
    const { card, scroll } = buildDom({ rows: 2 });
    document.documentElement.removeAttribute("data-cap-debug");

    const writes: string[] = [];
    const mo = new MutationObserver((records) => {
      for (const r of records) {
        if (r.attributeName === "data-cap-debug" && document.documentElement.hasAttribute("data-cap-debug")) {
          writes.push(document.documentElement.getAttribute("data-cap-debug")!);
        }
      }
    });
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-cap-debug"] });

    // Pass 1: attribute absent -> must write
    enforce(card, win);
    await Promise.resolve();
    expect(writes).toHaveLength(1);
    expect(document.documentElement.hasAttribute("data-cap-debug")).toBe(true);
    const firstVal = document.documentElement.dataset.capDebug;

    // Pass 2: unchanged { editor, queueH, rows } -> must NOT write
    enforce(card, win);
    await Promise.resolve();
    expect(writes).toHaveLength(1);
    expect(document.documentElement.dataset.capDebug).toBe(firstVal);

    // Pass 3: rows changed -> must write
    const li = document.createElement("li");
    box(li, 120, 60);
    scroll.querySelector("ul")!.appendChild(li);
    enforce(card, win);
    await Promise.resolve();
    expect(writes).toHaveLength(2);
    expect(JSON.parse(document.documentElement.dataset.capDebug!).rows).toBe(3);

    // Pass 4: attribute removed externally, snapshot unchanged -> must write again
    document.documentElement.removeAttribute("data-cap-debug");
    await Promise.resolve();
    enforce(card, win);
    await Promise.resolve();
    expect(writes).toHaveLength(3);
    expect(document.documentElement.hasAttribute("data-cap-debug")).toBe(true);

    mo.disconnect();
  });

  it("C9: sets data-cap-mounted='v7' on mount", () => {
    const dispose = mountComposerCap(undefined, document, window);
    expect(document.documentElement.dataset.capMounted).toBe("v7");
    expect(document.documentElement.getAttribute("data-cap-mounted")).toBe("v7");
    dispose();
  });
});

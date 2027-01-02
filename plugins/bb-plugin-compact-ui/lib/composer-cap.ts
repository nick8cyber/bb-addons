/**
 * Composer height cap: the whole promptbox (text + attachments + toolbar) stays
 * under 1/3 of the working area. The editor scroll region absorbs the overflow,
 * so the toolbar and attachment row are never clipped. The card is anchored on
 * [data-app-composer] — the 0.49 composer is a div, not a <form>. The expanded queued-
 * messages panel shows exactly min(count, MAX_QUEUE_ROWS) rows and scrolls
 * beyond that — one row at a time is unreadable, an unbounded list eats the
 * conversation.
 */
export const COMPOSER_CAP_STYLE_ID = "bb-plugin-compact-ui-composer-cap";

const PROMPTBOX = "[data-app-composer]";
const EDITOR_SCROLL = "div.overflow-y-auto:has(.ProseMirror)";
/** Queued-messages panel's own scroll region (host marks it). */
const QUEUE_SCROLL = "[data-queued-messages-scroll]";
const QUEUE_FRAME = "[data-queued-messages-scroll-frame]";
/** Inline editor inside queued messages (message editing mode). */
const INLINE_EDITOR = "[data-queued-message-inline-editor]";
/** Every visible queue item is an <li> inside ul.group/queue — message rows,
     inline editors, notices; only the zero-height group dividers are skipped. */
const QUEUE_ITEM = "ul > li:not([data-queued-message-group-divider])";
/** App chrome outside the conversation working area: page header + status bar. */
const OUTER_CHROME_PX = 96;
/** BB's own composer ceiling when content is short. */
const BB_EDITOR_CEILING_PX = 312;
/** BB sets inline min-height ~103px on the scroll area; do not fight below it. */
const MIN_EDITOR_PX = 104;
/** Expanded queue shows at most this many rows; the rest scroll. */
const MAX_QUEUE_ROWS = 3;

function padY(el: Element): number {
  const cs = getComputedStyle(el);
  return (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
}

function borderY(el: Element): number {
  const cs = getComputedStyle(el);
  const top =
    cs.borderTopStyle === "none" || cs.borderTopStyle === "hidden"
      ? 0
      : parseFloat(cs.borderTopWidth) || 0;
  const bottom =
    cs.borderBottomStyle === "none" || cs.borderBottomStyle === "hidden"
      ? 0
      : parseFloat(cs.borderBottomWidth) || 0;
  return top + bottom;
}

function capPx(win: Window): number {
  return Math.max(120, Math.floor((win.innerHeight - OUTER_CHROME_PX) / 3));
}

const QUEUE_NON_SHADOW_SELF = `${QUEUE_SCROLL}, ul, li, [data-queued-message-row], ${INLINE_EDITOR}`;
const QUEUE_NON_SHADOW_DESC = `${QUEUE_SCROLL}, [data-queued-message-row], ${INLINE_EDITOR}`;

function isScrollShadowNode(node: Node): boolean {
  if (node.nodeType !== 1) return true;
  const el = node as Element;
  if (el.matches(QUEUE_NON_SHADOW_SELF)) return false;
  if (el.querySelector(QUEUE_NON_SHADOW_DESC)) return false;
  return true;
}

function isFrameShadowOnlyMutation(rec: MutationRecord): boolean {
  if (rec.type !== "childList") return false;
  const target = rec.target;
  if (target.nodeType !== 1 || !(target as Element).matches(QUEUE_FRAME)) return false;
  const nodes = [...Array.from(rec.addedNodes), ...Array.from(rec.removedNodes)];
  return nodes.length > 0 && nodes.every(isScrollShadowNode);
}

function isOrContainsCardOrQueuePanel(node: Node): boolean {
  if (node.nodeType !== 1) return false;
  const el = node as Element;
  if (el.matches(`${PROMPTBOX}, ${QUEUE_SCROLL}, ${QUEUE_FRAME}`)) return true;
  if (el.querySelector(`${PROMPTBOX}, ${QUEUE_SCROLL}, ${QUEUE_FRAME}`)) return true;
  return false;
}

function collectExternalQueuePanelRoots(cards: Element[]): Element[] {
  const roots: Element[] = [];
  const seen = new Set<Element>();
  for (const card of cards) {
    const parent = card.parentElement;
    if (!parent) continue;
    for (const q of Array.from(parent.querySelectorAll(QUEUE_SCROLL))) {
      if (card.contains(q)) continue;
      const frame = q.closest(QUEUE_FRAME);
      const sec = (frame ?? q).closest("section");
      const root =
        sec && sec !== parent && parent.contains(sec) && !sec.contains(card)
          ? sec
          : frame && parent.contains(frame) && !frame.contains(card)
            ? frame
            : q;
      if (!seen.has(root)) {
        seen.add(root);
        roots.push(root);
      }
    }
  }
  return roots;
}

function shouldRescanForMutations(records: MutationRecord[], doc: Document): boolean {
  const cards = Array.from(doc.querySelectorAll(PROMPTBOX));
  const ancestors = new Set<Node>();
  for (const card of cards) {
    for (let p = card.parentNode; p; p = p.parentNode) {
      ancestors.add(p);
    }
  }
  const panelRoots = collectExternalQueuePanelRoots(cards);

  for (const rec of records) {
    if (isFrameShadowOnlyMutation(rec)) continue;
    const target = rec.target;
    if (cards.some((c) => c.contains(target))) return true;
    if (panelRoots.some((r) => r.contains(target))) return true;
    if (ancestors.has(target)) {
      if (rec.type === "attributes") return true;
      if (rec.type === "childList") {
        for (const n of Array.from(rec.addedNodes)) {
          if (isOrContainsCardOrQueuePanel(n)) return true;
        }
        for (const n of Array.from(rec.removedNodes)) {
          if (isOrContainsCardOrQueuePanel(n)) return true;
        }
      }
    }
  }
  return false;
}

interface DebugSnapshot {
  editor: string | null;
  queueH: number | undefined;
  rows: number | undefined;
}
interface DebugState {
  runs: number;
  queueSeen: number;
  snap: DebugSnapshot | null;
}

let queueObserver: ((queue: Element) => void) | undefined;
const retryTimers = new Map<Element, ReturnType<typeof setTimeout>>();
/* Ancestors we grew, with the value last applied — writes are idempotent:
   unchanged wants are not rewritten, so our own style mutations never
   retrigger enforce into a clear→set mutation loop. */
const grownAncestors = new Map<HTMLElement, number>();
/* Last applied queue cap + row count for 1px hysteresis (per scroll element). */
const lastQueueCap = new WeakMap<HTMLElement, { max: number; rows: number }>();
/* All queues we wrote styles to, so dispose() can clear every cap cleanly. */
const styledQueues = new Map<HTMLElement, { frame: HTMLElement | null; section: HTMLElement | null }>();
const debugStates = new WeakMap<Element, DebugState>();

export function enforce(form: Element, win: Window, retry = true): void {
  const dbgEl = form.ownerDocument.documentElement;
  let dbgState = debugStates.get(dbgEl);
  if (!dbgState) {
    dbgState = { runs: 0, queueSeen: 0, snap: null };
    debugStates.set(dbgEl, dbgState);
  }
  dbgState.runs += 1;
  /* BB 0.49 no longer wraps the editor in div.overflow-y-auto — fall back to
     the ProseMirror's own scrollable ancestor, then the element itself. */
  /* The queued-message inline editor is a ProseMirror too and lives inside
     the queue's own overflow-y-auto scroll — exclude everything under the
     queue frame or the editor cap clamps the queue viewport to 104px and
     the open edit renders as a sliver with dead space below. */
  const inQueue = (el: Element | null | undefined) =>
    !!el?.closest?.("[data-queued-messages-scroll-frame],[data-queued-messages-scroll]");
  const pm = (Array.from(form.querySelectorAll(".ProseMirror")) as HTMLElement[])
    .find((el) => !inQueue(el)) ?? form.querySelector(".ProseMirror") as HTMLElement | null;
  /* BB 0.49 dropped the div.overflow-y-auto editor wrapper — find the real
     scrollable ancestor of the ProseMirror by computed overflow instead. */
  let pmScroll: HTMLElement | null = null;
  for (let el = pm?.parentElement; el && el !== form; el = el.parentElement) {
    if (inQueue(el)) continue;
    const ov = getComputedStyle(el).overflowY;
    if (ov === "auto" || ov === "scroll") { pmScroll = el as HTMLElement; break; }
  }
  const scroll = (Array.from(form.querySelectorAll(EDITOR_SCROLL))
    .find((el) => !inQueue(el)) ?? pmScroll ?? pm) as HTMLElement | null;
  const editorDbg = scroll
    ? scroll.tagName + "." + (scroll.className?.toString?.().split(" ")[0] ?? "")
    : null;
  const cap = capPx(win);
  /* The queue panel may sit outside the form element itself; look just past it.
     bb keeps detached/hidden composer copies mounted — a collapsed stale queue
     sorts first in document order and measures zero; prefer a visible one. */
  const pick = (list: Element[]) => {
    const live = list.filter((q) => q.isConnected) as HTMLElement[];
    return live.find((q) => q.getBoundingClientRect().height > 0) ?? live[0];
  };
  const queue =
    pick(Array.from(form.querySelectorAll(QUEUE_SCROLL))) ??
    pick(Array.from(form.parentElement?.querySelectorAll(QUEUE_SCROLL) ?? [])) ??
    null;

  const queueRectH = queue ? queue.getBoundingClientRect().height : 0;
  const rows = queue ? Array.from(queue.querySelectorAll(QUEUE_ITEM)) : [];
  if (queue) dbgState.queueSeen += 1;

  const snap: DebugSnapshot = {
    editor: editorDbg,
    queueH: queue ? Math.round(queueRectH) : undefined,
    rows: queue ? rows.length : undefined,
  };
  const hasDbgAttr = dbgEl.hasAttribute("data-cap-debug");
  const prevSnap = dbgState.snap;
  const snapChanged =
    !prevSnap ||
    prevSnap.editor !== snap.editor ||
    prevSnap.queueH !== snap.queueH ||
    prevSnap.rows !== snap.rows;
  if (!hasDbgAttr || snapChanged) {
    const payload: Record<string, unknown> = {
      runs: dbgState.runs,
      ts: Date.now(),
      editor: snap.editor,
    };
    if (queue) {
      payload.queueSeen = dbgState.queueSeen;
      payload.queueH = snap.queueH;
      payload.rows = snap.rows;
    }
    dbgEl.dataset.capDebug = JSON.stringify(payload);
    dbgState.snap = snap;
  }

  if (queue) {
    const savedScrollTop = queue.scrollTop;
    queueObserver?.(queue);
    /* Row text (markdown/async content) grows after mount; watching each row
       and re-measuring once on a timer keeps the clamp from freezing small. */
    rows.forEach((r) => queueObserver?.(r));
    for (const el of [...grownAncestors.keys()]) {
      if (!el.isConnected) grownAncestors.delete(el);
    }
    for (const q of [...styledQueues.keys()]) {
      if (!q.isConnected) styledQueues.delete(q);
    }
    const frame = queue.closest(QUEUE_FRAME) as HTMLElement | null;
    const section = (frame ?? queue).closest("section") as HTMLElement | null;
    const targetSection = section && section !== form ? section : null;
    const hasInlineEditor =
      !!queue.querySelector(INLINE_EDITOR) ||
      !!frame?.querySelector(INLINE_EDITOR) ||
      !!targetSection?.querySelector(INLINE_EDITOR) ||
      !!queue.closest(INLINE_EDITOR);
    /* A collapsed panel stays mounted with a zero-height viewport — clamping it
       would resurrect it; an empty one has nothing to bound. An inline editor
       has all queue caps and section grants removed so the host can reserve space. */
    if (queueRectH === 0 || rows.length === 0 || hasInlineEditor) {
      const prevStyled = styledQueues.get(queue);
      if (prevStyled?.section && prevStyled.section !== targetSection) {
        if (prevStyled.section.style.minHeight) prevStyled.section.style.minHeight = "";
        if (prevStyled.section.style.maxHeight) prevStyled.section.style.maxHeight = "";
      }
      if (prevStyled?.frame && prevStyled.frame !== frame) {
        if (prevStyled.frame.style.maxHeight) prevStyled.frame.style.maxHeight = "";
      }
      for (const el of grownAncestors.keys()) el.style.minHeight = "";
      grownAncestors.clear();
      if (targetSection?.style.minHeight) targetSection.style.minHeight = "";
      if (targetSection?.style.maxHeight) targetSection.style.maxHeight = "";
      if (queue.style.maxHeight) queue.style.maxHeight = "";
      if (frame?.style.maxHeight) frame.style.maxHeight = "";
      lastQueueCap.delete(queue);
      styledQueues.delete(queue);
      if (hasInlineEditor && queueRectH > 0) {
        /* The host pins the queue section to an explicit pixel height
           (expand/collapse transition + stored resize). While an inline
           editor is mounted a stale pin is dead space the host keeps
           re-measuring upward (live: 344px → 585px in seconds). Clear the
           pin only when it exceeds natural content height by a margin —
           a correct host pin survives, so host and plugin cannot
           oscillate; the host re-pins a measured value when it next
           updates. Expanded queue only: a collapsed panel's ~44px pin is
           its correct height and clearing it would expand the panel. */
        /* Natural content must come from the <ul> — the first child of the
           host scroll container is a 1px sentinel, so firstElementChild is
           only a fallback when <ul> is absent (null). If <ul> exists with
           scrollHeight === 0, fail-open and leave host pins untouched. */
        const ulH =
          ((queue.querySelector("ul") ?? queue.firstElementChild) as HTMLElement | null)
            ?.scrollHeight || 0;
        if (ulH > 0) {
          /* px pins only — parseFloat("100%") reads as 100 and would evict a
             legitimate percentage/auto height the host set on purpose. */
          const pinPx = (el: HTMLElement | null | undefined): number => {
            const v = el?.style.height?.trim() ?? "";
            return /^\d+(\.\d+)?px$/.test(v) ? parseFloat(v) : -1;
          };
          const qContent = ulH + Math.ceil(padY(queue));
          /* No frame wrapper: the scroll sits in the section directly, so its
             own padY is already inside qContent — adding padY(queue) again
             would silently double it and widen the threshold by 16px. */
          const naturalFrame = frame
            ? qContent + Math.ceil(padY(frame))
              + Array.from(frame.children)
                  .filter((c) => c !== queue)
                  .reduce((s, c) => s + Math.ceil(c.getBoundingClientRect().height), 0)
            : qContent;
          if (pinPx(frame) > naturalFrame + 8) frame!.style.height = "";
          if (pinPx(queue) > qContent + 8) queue.style.height = "";
          if (targetSection && pinPx(targetSection) > 0) {
            let naturalSec = naturalFrame + Math.ceil(padY(targetSection));
            const self = frame ?? queue;
            for (const sib of Array.from(targetSection.children)) {
              if (sib !== self) naturalSec += Math.ceil(sib.getBoundingClientRect().height);
            }
            if (pinPx(targetSection) > naturalSec + 8) targetSection.style.height = "";
          }
        }
      }
    } else {
      /* Exact height of the first min(N,3) rows including inter-row gaps —
         measured without lifting max-height (lifting it changes clientHeight,
         clamps scrollTop, flips scroll shadows and creates a scroll loop). */
      const k = Math.min(rows.length, MAX_QUEUE_ROWS);
      const rowSpan =
        rows[k - 1].getBoundingClientRect().bottom -
        rows[0].getBoundingClientRect().top +
        padY(queue) +
        padY(rows[0].parentElement ?? queue);
      let measured: number;
      if (rows.length <= MAX_QUEUE_ROWS) {
        /* Short queue: sum scrollHeight of direct in-flow children (<ul> + 1px
           sentinels; skip fixed/absolute dnd-kit live regions) + padY(queue),
           keeping rowSpan as a floor. Never read queue.scrollHeight — on a
           host-stretched scroll container it equals clientHeight. */
        let childrenIntrinsic = padY(queue);
        for (const child of Array.from(queue.children)) {
          const pos = getComputedStyle(child).position;
          if (pos === "fixed" || pos === "absolute") continue;
          childrenIntrinsic += (child as HTMLElement).scrollHeight || 0;
        }
        measured = Math.ceil(Math.max(childrenIntrinsic, rowSpan));
      } else {
        measured = Math.ceil(rowSpan);
      }

      /* 1px hysteresis against stored cap at the same row count to dampen
         sub-pixel rounding without accumulating drift. */
      const prevCap = lastQueueCap.get(queue);
      let queueMax = measured;
      if (
        queue.style.maxHeight &&
        prevCap &&
        prevCap.rows === rows.length &&
        Math.abs(measured - prevCap.max) <= 1
      ) {
        queueMax = prevCap.max;
      } else {
        lastQueueCap.set(queue, { max: queueMax, rows: rows.length });
      }

      const roomBefore = queueRectH;
      const neededFrame = queueMax + (frame ? Math.ceil(padY(frame)) : 0);
      const qMax = `${queueMax}px`;
      if (queue.style.maxHeight !== qMax) queue.style.maxHeight = qMax;
      const fMax = `${neededFrame}px`;
      if (frame && frame.style.maxHeight !== fMax) frame.style.maxHeight = fMax;

      /* The frame is flex-1 inside the queue panel: when the panel's own
         height is host-budgeted, extra max-height on the scroll just clips.
         Grow the queue's own <section> by the missing delta and bound it from
         above (wantBorderBox) so host style.height (240–360px) does not leave
         a dead band below the collapse chevron. */
      const delta = queueMax - roomBefore;
      /* Reconcile instead of clear→set: drop ancestors no longer needed,
         rewrite only those whose target changed — no self-mutation churn. */
      const wanted = new Map<HTMLElement, number>();
      /* Grow ONLY the queue's own section — never the grid ancestor. The
         host grid stretches free space across ALL auto tracks
         (align-content: normal → stretch): a grid min-height let the
         collapsed banner row absorb the surplus, inflating it with dead
         space and leaving a gap above/below the queue in idle. A section
         min-height sizes its own track exactly — no surplus anywhere. */
      if (targetSection) {
        /* Slack = padding + REAL heights of the frame's siblings inside
           the section (header row, bottom chevron) — measured, so a
           vanished sibling can't freeze a stale floor. */
        let slack = padY(targetSection);
        for (const sib of Array.from(targetSection.children)) {
          if (sib !== (frame ?? queue)) {
            slack += (sib as HTMLElement).getBoundingClientRect().height;
          }
        }
        const sectionRectH = targetSection.getBoundingClientRect().height;
        const want = Math.ceil(neededFrame + slack);
        const wantBorderBox = Math.ceil(neededFrame + slack + borderY(targetSection));
        const sMax = `${wantBorderBox}px`;
        if (targetSection.style.maxHeight !== sMax) targetSection.style.maxHeight = sMax;
        if (sectionRectH < want - 1 || grownAncestors.has(targetSection)) {
          wanted.set(targetSection, want);
        }
      }
      for (const [el, v] of wanted) {
        if (grownAncestors.get(el) !== v) {
          el.style.minHeight = `${v}px`;
          grownAncestors.set(el, v);
        }
      }
      /* Release only on real overshoot (or the collapse branch above):
         near the target, delta flutters around zero during the expand
         transition — stripping min-heights there collapsed the panel, RO
         re-fired, re-grew it — a visible flap every frame. */
      if (delta < -8) {
        for (const el of [...grownAncestors.keys()]) {
          if (!wanted.has(el)) {
            el.style.minHeight = "";
            grownAncestors.delete(el);
          }
        }
      }
      styledQueues.set(queue, { frame, section: targetSection });
      if (retry && !retryTimers.has(form)) {
        const timerId = setTimeout(() => {
          retryTimers.delete(form);
          if (form.isConnected) enforce(form, win, false);
        }, 300);
        retryTimers.set(form, timerId);
      }
    }
    if (savedScrollTop > 0 && queue.scrollTop !== savedScrollTop) {
      queue.scrollTop = savedScrollTop;
    }
  }
  if (!scroll) return;
  const formH = form.getBoundingClientRect().height;
  const cur = scroll.getBoundingClientRect().height;
  /* Height the form would have if the editor were at its natural (BB-capped) size.
     scrollHeight reports content height even while clamped, so this stays stable
     and converges instead of oscillating between capped/uncapped states. */
  const natural = formH - cur + Math.min(scroll.scrollHeight, BB_EDITOR_CEILING_PX);
  const eMax = natural > cap
    ? `${Math.max(MIN_EDITOR_PX, Math.floor(cur - (formH - cap)))}px`
    : "";
  if (scroll.style.maxHeight !== eMax) scroll.style.maxHeight = eMax;
}

export function mountComposerCap(
  signal?: AbortSignal,
  doc: Document = document,
  win: Window = window,
): () => void {
  if (signal?.aborted) return () => {};
  doc.documentElement.dataset.capMounted = "v7";
  let disposed = false;
  const forms = new Set<Element>();
  const track = (form: Element) => {
    if (disposed) return;
    if (!forms.has(form)) {
      forms.add(form);
      ro?.observe(form);
    }
    enforce(form, win);
  };
  const rescan = () => {
    if (disposed) return;
    doc.querySelectorAll(PROMPTBOX).forEach(track);
  };
  const ro = typeof ResizeObserver === "function"
    ? new ResizeObserver((entries) => {
        if (disposed) return;
        for (const entry of entries) {
          /* An observed queue scroll resizes on expand/collapse — enforce the
             card it lives in (or the first tracked card when it sits outside). */
          const t = entry.target as Element;
          const card = t.matches(PROMPTBOX)
            ? t
            : t.closest(PROMPTBOX) ?? forms.values().next().value;
          if (card) enforce(card, win);
        }
      })
    : null;
  queueObserver = (queue) => ro?.observe(queue);
  /* Host state flips (idle↔active turn) ride on class changes — childList
     and aria-hidden never report them, so a stale grown ancestor held dead
     space. `style` is deliberately NOT watched: the host mutates inline
     styles constantly (virtualization, transitions), each record meant a
     forced layout — that milled the page to a freeze. */
  let moTimer: ReturnType<typeof win.setTimeout> | null = null;
  const mo = new MutationObserver((records) => {
    if (disposed || moTimer !== null) return;
    if (!shouldRescanForMutations(records, doc)) return;
    moTimer = win.setTimeout(() => {
      moTimer = null;
      if (!disposed) rescan();
    }, 0);
  });
  mo.observe(doc.documentElement, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ["aria-hidden", "inert", "class"],
  });
  win.addEventListener("resize", rescan);
  rescan();
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    queueObserver = undefined;
    if (moTimer !== null) {
      win.clearTimeout(moTimer);
      moTimer = null;
    }
    for (const [form, timerId] of [...retryTimers.entries()]) {
      if (form.ownerDocument === doc) {
        clearTimeout(timerId);
        retryTimers.delete(form);
      }
    }
    mo.disconnect();
    ro?.disconnect();
    win.removeEventListener("resize", rescan);
    signal?.removeEventListener("abort", dispose);
    for (const [queue, refs] of [...styledQueues.entries()]) {
      if (queue.ownerDocument !== doc) continue;
      if (queue.style.maxHeight) queue.style.maxHeight = "";
      if (refs.frame?.style.maxHeight) refs.frame.style.maxHeight = "";
      if (refs.section?.style.minHeight) refs.section.style.minHeight = "";
      if (refs.section?.style.maxHeight) refs.section.style.maxHeight = "";
      lastQueueCap.delete(queue);
      styledQueues.delete(queue);
    }
    for (const el of [...grownAncestors.keys()]) {
      if (el.ownerDocument !== doc) continue;
      if (el.style.minHeight) el.style.minHeight = "";
      grownAncestors.delete(el);
    }
  };
  signal?.addEventListener("abort", dispose, { once: true });
  return dispose;
}

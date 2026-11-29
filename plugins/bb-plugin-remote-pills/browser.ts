import { isRawUrlLabel, parseRemoteThreadUrl } from "./pills.js";

export const MODE_ATTR = "data-bb-remote-pill";
export const LABEL_ATTR = "data-bb-remote-pill-label";

interface DecoratedRecord {
  previousTitle: string | null;
  ownedTitle: string;
}

const EXCLUDED_ANCESTOR =
  "[data-app-composer], nav, header, button, [role='button'], [role='menuitem'], [data-slot='button']";
const INCLUDED_SURFACE = "[data-markdown-preview], [data-timeline-row-id]";

export function mountRemotePills({ signal }: { signal: AbortSignal }): () => void {
  const decorated = new Map<HTMLAnchorElement, DecoratedRecord>();
  let stopped = false;
  let scheduled = false;

  const undecorate = (anchor: HTMLAnchorElement) => {
    const prev = decorated.get(anchor);
    anchor.removeAttribute(MODE_ATTR);
    anchor.removeAttribute(LABEL_ATTR);
    if (prev && anchor.getAttribute("title") === prev.ownedTitle) {
      if (prev.previousTitle === null) anchor.removeAttribute("title");
      else anchor.setAttribute("title", prev.previousTitle);
    }
    decorated.delete(anchor);
  };

  const scan = () => {
    if (stopped || signal.aborted) return;
    const origin = window.location.origin;
    const anchors = document.querySelectorAll<HTMLAnchorElement>(
      'a[href*="/threads/thr_"]',
    );
    const keep = new Set<HTMLAnchorElement>();

    for (const anchor of anchors) {
      if (
        anchor.classList.contains("prompt-mention-pill") ||
        anchor.closest(INCLUDED_SURFACE) === null ||
        anchor.closest(EXCLUDED_ANCESTOR) !== null
      ) {
        continue;
      }
      const rawHref = anchor.getAttribute("href") ?? "";
      const parsed = parseRemoteThreadUrl(rawHref, origin);
      if (!parsed) continue;

      keep.add(anchor);
      const rawText = anchor.textContent ?? "";
      const compact = isRawUrlLabel(rawText);
      const mode = compact ? "compact" : "inline";
      const title = `Thread (${parsed.hostLabel}): ${parsed.href}`;

      const existing = decorated.get(anchor);
      if (!existing) {
        decorated.set(anchor, {
          previousTitle: anchor.getAttribute("title"),
          ownedTitle: title,
        });
      } else {
        existing.ownedTitle = title;
      }

      if (anchor.getAttribute(MODE_ATTR) !== mode) {
        anchor.setAttribute(MODE_ATTR, mode);
      }
      if (compact) {
        if (anchor.getAttribute(LABEL_ATTR) !== parsed.compactLabel) {
          anchor.setAttribute(LABEL_ATTR, parsed.compactLabel);
        }
      } else if (anchor.hasAttribute(LABEL_ATTR)) {
        anchor.removeAttribute(LABEL_ATTR);
      }
      if (anchor.getAttribute("title") !== title) {
        anchor.setAttribute("title", title);
      }
    }

    for (const anchor of decorated.keys()) {
      if (!keep.has(anchor)) undecorate(anchor);
    }
  };

  const schedule = () => {
    if (stopped || scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      scan();
    });
  };

  const observer = new MutationObserver(schedule);
  observer.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["href"],
  });

  const cleanup = () => {
    if (stopped) return;
    stopped = true;
    observer.disconnect();
    signal.removeEventListener("abort", cleanup);
    for (const anchor of decorated.keys()) undecorate(anchor);
  };

  signal.addEventListener("abort", cleanup, { once: true });
  if (signal.aborted) cleanup();
  else scan();

  return cleanup;
}

import {
  buildThreadPath,
  formatThreadMentionLabel,
  isRawUrlLabel,
  isResolvableThreadId,
  parseInlineThreadMention,
  parseRemoteThreadUrl,
} from "./pills.ts";

export const MODE_ATTR = "data-bb-remote-pill";
export const LABEL_ATTR = "data-bb-remote-pill-label";
export const BRIDGE_ATTR = "data-bb-remote-pills-bridge";

export interface MountRemotePillsOptions {
  inlineMentionsEnabled?: boolean;
}

interface DecoratedAnchorRecord {
  previousTitle: string | null;
  ownedTitle: string;
}

interface DecoratedCodeRecord {
  targetPath: string;
  previousTitle: string | null;
  ownedTitle: string;
  previousRole: string | null;
  previousTabIndex: string | null;
}

interface ResolvedThreadMeta {
  projectId: string;
  label: string;
}

interface BackoffEntry {
  attempts: number;
  nextRetryAt: number;
}

interface PendingNavigation {
  targetPath: string;
  metaKey: boolean;
  ctrlKey: boolean;
}

const EXCLUDED_ANCESTOR =
  "[data-app-composer], nav, header, button, [role='button'], [role='menuitem'], [data-slot='button']";
const INCLUDED_SURFACE = "[data-markdown-preview], [data-timeline-row-id]";
const RESOLVE_ENDPOINT = "/api/v1/threads/resolve-mentions";
const MAX_RESOLVE_BATCH = 32;
const NEGATIVE_CACHE_TTL_MS = 30_000;
const BACKOFF_BASE_MS = 2_000;
const BACKOFF_MAX_MS = 30_000;

let bridgeAnchor: HTMLAnchorElement | null = null;
let pendingNavigation: PendingNavigation | null = null;
let activeInlineMountToken: symbol | null = null;

function navigateViaBridge(anchor: HTMLAnchorElement, nav: PendingNavigation): void {
  anchor.setAttribute("href", nav.targetPath);
  anchor.dispatchEvent(
    new MouseEvent("click", {
      bubbles: true,
      cancelable: true,
      button: 0,
      metaKey: nav.metaKey,
      ctrlKey: nav.ctrlKey,
    }),
  );
}

export function setBridgeAnchor(el: HTMLAnchorElement | null): void {
  if (el === null) {
    bridgeAnchor = null;
    return;
  }
  if (!el.hasAttribute(BRIDGE_ATTR)) {
    return;
  }
  bridgeAnchor = el;
  if (
    el.isConnected &&
    activeInlineMountToken !== null &&
    pendingNavigation !== null
  ) {
    const nav = pendingNavigation;
    pendingNavigation = null;
    navigateViaBridge(el, nav);
  }
}

export function mountRemotePills(
  { signal }: { signal: AbortSignal },
  options: MountRemotePillsOptions = {},
): () => void {
  const inlineMentionsEnabled = options.inlineMentionsEnabled === true;
  const mountToken = Symbol("remote-pills-mount");

  const decoratedAnchors = new Map<HTMLAnchorElement, DecoratedAnchorRecord>();
  const decoratedCodes = new Map<HTMLElement, DecoratedCodeRecord>();
  const resolvedCache = new Map<string, ResolvedThreadMeta>();
  const negativeCache = new Map<string, number>();
  const inFlight = new Map<string, Promise<ResolvedThreadMeta | null>>();
  const backoffMap = new Map<string, BackoffEntry>();
  const activeFetchControllers = new Set<AbortController>();

  let stopped = false;
  let scheduled = false;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let retryTimerAt = Infinity;

  if (inlineMentionsEnabled && !signal.aborted) {
    activeInlineMountToken = mountToken;
  }

  const undecorateAnchor = (anchor: HTMLAnchorElement) => {
    const prev = decoratedAnchors.get(anchor);
    anchor.removeAttribute(MODE_ATTR);
    anchor.removeAttribute(LABEL_ATTR);
    if (prev && anchor.getAttribute("title") === prev.ownedTitle) {
      if (prev.previousTitle === null) anchor.removeAttribute("title");
      else anchor.setAttribute("title", prev.previousTitle);
    }
    decoratedAnchors.delete(anchor);
  };

  const undecorateCode = (code: HTMLElement) => {
    const prev = decoratedCodes.get(code);
    code.removeAttribute(MODE_ATTR);
    code.removeAttribute(LABEL_ATTR);
    if (prev) {
      if (code.getAttribute("title") === prev.ownedTitle) {
        if (prev.previousTitle === null) code.removeAttribute("title");
        else code.setAttribute("title", prev.previousTitle);
      }
      if (code.getAttribute("role") === "link") {
        if (prev.previousRole === null) code.removeAttribute("role");
        else code.setAttribute("role", prev.previousRole);
      }
      if (code.getAttribute("tabindex") === "0") {
        if (prev.previousTabIndex === null) code.removeAttribute("tabindex");
        else code.setAttribute("tabindex", prev.previousTabIndex);
      }
    }
    decoratedCodes.delete(code);
  };

  const decorateCode = (code: HTMLElement, targetPath: string, label: string) => {
    const title = `Thread: ${label}`;
    const existing = decoratedCodes.get(code);
    if (!existing) {
      decoratedCodes.set(code, {
        targetPath,
        previousTitle: code.getAttribute("title"),
        ownedTitle: title,
        previousRole: code.getAttribute("role"),
        previousTabIndex: code.getAttribute("tabindex"),
      });
    } else {
      existing.targetPath = targetPath;
      existing.ownedTitle = title;
    }

    if (code.getAttribute(MODE_ATTR) !== "mention") {
      code.setAttribute(MODE_ATTR, "mention");
    }
    if (code.getAttribute(LABEL_ATTR) !== label) {
      code.setAttribute(LABEL_ATTR, label);
    }
    if (code.getAttribute("title") !== title) {
      code.setAttribute("title", title);
    }
    if (code.getAttribute("role") !== "link") {
      code.setAttribute("role", "link");
    }
    if (code.getAttribute("tabindex") !== "0") {
      code.setAttribute("tabindex", "0");
    }
  };

  const scheduleRetryAt = (targetAt: number) => {
    if (stopped || signal.aborted || !Number.isFinite(targetAt)) return;
    if (retryTimer !== null && retryTimerAt <= targetAt) {
      return;
    }
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    retryTimerAt = targetAt;
    const delay = Math.max(0, targetAt - Date.now());
    retryTimer = setTimeout(() => {
      retryTimer = null;
      retryTimerAt = Infinity;
      if (!stopped && !signal.aborted) {
        scan();
      }
    }, delay);
  };

  const resolveBatch = (batch: string[]) => {
    const controller = new AbortController();
    activeFetchControllers.add(controller);

    let settleBatch!: (map: Map<string, ResolvedThreadMeta> | null) => void;
    const batchPromise = new Promise<Map<string, ResolvedThreadMeta> | null>((resolve) => {
      settleBatch = resolve;
    });

    for (const id of batch) {
      inFlight.set(
        id,
        batchPromise.then((map) => (map ? map.get(id) ?? null : null)),
      );
    }

    void (async () => {
      let resolvedAny = false;
      try {
        const response = await fetch(RESOLVE_ENDPOINT, {
          method: "POST",
          credentials: "same-origin",
          headers: {
            "content-type": "application/json",
          },
          body: JSON.stringify({ threadIds: batch }),
          signal: controller.signal,
        });

        if (stopped || signal.aborted || controller.signal.aborted) {
          settleBatch(null);
          return;
        }
        if (!response.ok) {
          throw new Error(`resolve-mentions failed with HTTP ${response.status}`);
        }

        const payload: unknown = await response.json();
        if (!Array.isArray(payload)) {
          throw new Error("resolve-mentions returned non-array payload");
        }
        if (stopped || signal.aborted || controller.signal.aborted) {
          settleBatch(null);
          return;
        }

        const resultMap = new Map<string, ResolvedThreadMeta>();
        for (const item of payload) {
          if (
            item &&
            typeof item === "object" &&
            typeof (item as { threadId?: unknown }).threadId === "string" &&
            typeof (item as { projectId?: unknown }).projectId === "string" &&
            typeof (item as { label?: unknown }).label === "string"
          ) {
            const rec = item as { threadId: string; projectId: string; label: string };
            if (rec.projectId.length > 0) {
              resultMap.set(rec.threadId, {
                projectId: rec.projectId,
                label: rec.label.length > 0 ? rec.label : rec.threadId,
              });
            }
          }
        }

        const settledAt = Date.now();
        for (const id of batch) {
          backoffMap.delete(id);
          const meta = resultMap.get(id);
          if (meta) {
            negativeCache.delete(id);
            resolvedCache.set(id, meta);
            resolvedAny = true;
          } else {
            negativeCache.set(id, settledAt + NEGATIVE_CACHE_TTL_MS);
          }
        }

        settleBatch(resultMap);
      } catch (err) {
        if (
          stopped ||
          signal.aborted ||
          controller.signal.aborted ||
          (err instanceof Error && err.name === "AbortError")
        ) {
          settleBatch(null);
          return;
        }

        const failedAt = Date.now();
        let minNextRetryAt = Infinity;
        for (const id of batch) {
          const prev = backoffMap.get(id);
          const attempts = (prev?.attempts ?? 0) + 1;
          const delayMs = Math.min(BACKOFF_BASE_MS * 2 ** (attempts - 1), BACKOFF_MAX_MS);
          const nextRetryAt = failedAt + delayMs;
          backoffMap.set(id, { attempts, nextRetryAt });
          if (nextRetryAt < minNextRetryAt) {
            minNextRetryAt = nextRetryAt;
          }
        }

        settleBatch(null);
        scheduleRetryAt(minNextRetryAt);
      } finally {
        activeFetchControllers.delete(controller);
        for (const id of batch) {
          inFlight.delete(id);
        }
        if (resolvedAny && !stopped && !signal.aborted) {
          schedule();
        }
      }
    })();
  };

  const scanAnchors = () => {
    const origin = window.location.origin;
    const anchors = document.querySelectorAll<HTMLAnchorElement>(
      'a[href*="/threads/thr_"]',
    );
    const keepAnchors = new Set<HTMLAnchorElement>();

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

      keepAnchors.add(anchor);
      const rawText = anchor.textContent ?? "";
      const compact = isRawUrlLabel(rawText);
      const mode = compact ? "compact" : "inline";
      const title = `Thread (${parsed.hostLabel}): ${parsed.href}`;

      const existing = decoratedAnchors.get(anchor);
      if (!existing) {
        decoratedAnchors.set(anchor, {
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

    for (const anchor of decoratedAnchors.keys()) {
      if (!keepAnchors.has(anchor)) undecorateAnchor(anchor);
    }
  };

  const scanInlineCodes = () => {
    if (!inlineMentionsEnabled) return;

    const now = Date.now();
    const codes = document.querySelectorAll<HTMLElement>("code");
    const keepCodes = new Set<HTMLElement>();
    const toFetch = new Set<string>();
    let earliestBackoffRetryAt = Infinity;

    for (const code of codes) {
      if (
        code.closest("pre") !== null ||
        code.closest("a") !== null ||
        code.closest(INCLUDED_SURFACE) === null ||
        code.closest(EXCLUDED_ANCESTOR) !== null ||
        code.closest(".prompt-mention-pill") !== null ||
        code.childElementCount > 0
      ) {
        continue;
      }

      const mention = parseInlineThreadMention(code.textContent ?? "");
      if (!mention || !isResolvableThreadId(mention.threadId)) {
        continue;
      }

      const resolved = resolvedCache.get(mention.threadId);
      if (resolved) {
        keepCodes.add(code);
        decorateCode(
          code,
          buildThreadPath(resolved.projectId, mention.threadId, mention.messageSeq),
          formatThreadMentionLabel(resolved.label, mention.messageSeq),
        );
        continue;
      }

      const negExpiresAt = negativeCache.get(mention.threadId);
      if (negExpiresAt !== undefined) {
        if (now < negExpiresAt) {
          continue;
        }
        negativeCache.delete(mention.threadId);
      }

      if (inFlight.has(mention.threadId)) {
        continue;
      }

      const backoff = backoffMap.get(mention.threadId);
      if (backoff !== undefined && now < backoff.nextRetryAt) {
        if (backoff.nextRetryAt < earliestBackoffRetryAt) {
          earliestBackoffRetryAt = backoff.nextRetryAt;
        }
        continue;
      }

      toFetch.add(mention.threadId);
    }

    for (const code of decoratedCodes.keys()) {
      if (!keepCodes.has(code)) undecorateCode(code);
    }

    if (earliestBackoffRetryAt < Infinity) {
      scheduleRetryAt(earliestBackoffRetryAt);
    }

    if (toFetch.size > 0) {
      const ids = Array.from(toFetch);
      for (let i = 0; i < ids.length; i += MAX_RESOLVE_BATCH) {
        resolveBatch(ids.slice(i, i + MAX_RESOLVE_BATCH));
      }
    }
  };

  const scan = () => {
    if (stopped || signal.aborted) return;
    scanAnchors();
    scanInlineCodes();
  };

  const schedule = () => {
    if (stopped || scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      scan();
    });
  };

  const triggerNavigation = (nav: PendingNavigation) => {
    if (!inlineMentionsEnabled || stopped || signal.aborted) return;
    if (
      bridgeAnchor !== null &&
      bridgeAnchor.isConnected &&
      bridgeAnchor.hasAttribute(BRIDGE_ATTR)
    ) {
      pendingNavigation = null;
      navigateViaBridge(bridgeAnchor, nav);
    } else {
      pendingNavigation = nav;
    }
  };

  const findDecoratedCode = (target: EventTarget | null): HTMLElement | null => {
    if (!target || typeof (target as Element).closest !== "function") return null;
    const code = (target as Element).closest(
      `code[${MODE_ATTR}="mention"]`,
    ) as HTMLElement | null;
    if (!code || !decoratedCodes.has(code)) return null;
    return code;
  };

  const handleClick = (e: MouseEvent) => {
    if (!inlineMentionsEnabled || stopped || signal.aborted) return;
    if (e.button !== 0 || e.altKey || e.shiftKey) return;
    const selection = window.getSelection?.();
    if (selection && !selection.isCollapsed) return;

    const code = findDecoratedCode(e.target);
    if (!code) return;
    const record = decoratedCodes.get(code);
    if (!record) return;

    e.preventDefault();
    e.stopPropagation();
    triggerNavigation({
      targetPath: record.targetPath,
      metaKey: e.metaKey,
      ctrlKey: e.ctrlKey,
    });
  };

  const handleKeyDown = (e: KeyboardEvent) => {
    if (!inlineMentionsEnabled || stopped || signal.aborted) return;
    if (e.key !== "Enter" && e.key !== " ") return;
    if (e.altKey || e.shiftKey) return;

    const code = findDecoratedCode(e.target);
    if (!code) return;
    const record = decoratedCodes.get(code);
    if (!record) return;

    e.preventDefault();
    e.stopPropagation();
    triggerNavigation({
      targetPath: record.targetPath,
      metaKey: e.metaKey,
      ctrlKey: e.ctrlKey,
    });
  };

  if (inlineMentionsEnabled) {
    document.addEventListener("click", handleClick);
    document.addEventListener("keydown", handleKeyDown);
  }

  const observer = new MutationObserver(schedule);
  observer.observe(document.body, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ["href"],
  });

  const cleanup = () => {
    if (stopped) return;
    stopped = true;
    observer.disconnect();
    signal.removeEventListener("abort", cleanup);
    if (inlineMentionsEnabled) {
      document.removeEventListener("click", handleClick);
      document.removeEventListener("keydown", handleKeyDown);
      pendingNavigation = null;
      if (activeInlineMountToken === mountToken) {
        activeInlineMountToken = null;
      }
    }
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
      retryTimerAt = Infinity;
    }
    for (const controller of activeFetchControllers) {
      controller.abort();
    }
    activeFetchControllers.clear();
    inFlight.clear();
    for (const anchor of decoratedAnchors.keys()) undecorateAnchor(anchor);
    for (const code of decoratedCodes.keys()) undecorateCode(code);
  };

  signal.addEventListener("abort", cleanup, { once: true });
  if (signal.aborted) cleanup();
  else scan();

  return cleanup;
}

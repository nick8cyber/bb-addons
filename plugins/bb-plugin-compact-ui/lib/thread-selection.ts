import {
  createContext,
  createElement,
  useContext,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import type {
  PluginSidebarThread,
  PluginThreadActionTarget,
} from "@get-bb/plugin-sdk/app";

export interface SelectionClickModifiers {
  readonly shiftKey: boolean;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
}

export const SELECTION_KEEP_SELECTOR =
  '[data-sidebar-thread-id], [data-radix-popper-content-wrapper], [role="menu"], [data-bb-portaled-overlay], [data-testid="bb-thread-actions-context-menu"]';

const EMPTY_IDS: readonly string[] = Object.freeze([]);
const EMPTY_THREADS: readonly never[] = Object.freeze([]);

export class ThreadSelection<T extends { readonly id: string } = PluginSidebarThread> {
  private selectedIds: readonly string[] = EMPTY_IDS;
  private selectedSet = new Set<string>();
  private selectedThreads: readonly T[] = EMPTY_THREADS;
  private anchor: string | null = null;
  private activeThreadId: string | null = null;
  private visibleById = new Map<string, T>();
  private visibleOrder: readonly string[] = EMPTY_IDS;
  private visibleIndex = new Map<string, number>();
  private listeners = new Set<() => void>();
  private pendingFocusRestore = false;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  readonly getSelectedIds = (): readonly string[] => this.selectedIds;

  readonly getSelectedThreads = (): readonly T[] => this.selectedThreads;

  readonly getAnchor = (): string | null => this.anchor;

  readonly getActiveThreadId = (): string | null => this.activeThreadId;

  readonly hasSelection = (): boolean => this.selectedIds.length > 0;

  isSelected(threadId: string): boolean {
    return this.selectedSet.has(threadId);
  }

  setActiveThreadId(threadId: string | null): void {
    this.activeThreadId = threadId;
  }

  setListedThreads(
    visibleById: ReadonlyMap<string, T>,
    visibleOrder: readonly string[],
  ): void {
    this.visibleById = new Map(visibleById);
    this.visibleOrder = visibleOrder;
    this.visibleIndex = new Map(
      visibleOrder.map((id, index) => [id, index]),
    );

    if (this.anchor !== null && !this.visibleIndex.has(this.anchor)) {
      this.anchor = null;
    }

    if (this.selectedIds.length === 0) {
      return;
    }

    const nextIds: string[] = [];
    const nextThreads: T[] = [];
    for (const id of visibleOrder) {
      if (!this.selectedSet.has(id)) continue;
      const thread = this.visibleById.get(id);
      if (thread === undefined) continue;
      nextIds.push(id);
      nextThreads.push(thread);
    }

    const idsChanged =
      nextIds.length !== this.selectedIds.length ||
      nextIds.some((id, index) => id !== this.selectedIds[index]);

    const threadsChanged =
      idsChanged ||
      nextThreads.length !== this.selectedThreads.length ||
      nextThreads.some((thread, index) => thread !== this.selectedThreads[index]);

    if (idsChanged) {
      this.selectedIds = nextIds.length === 0 ? EMPTY_IDS : nextIds;
      this.selectedSet = new Set(this.selectedIds);
    }

    if (threadsChanged) {
      this.selectedThreads =
        nextThreads.length === 0 ? EMPTY_THREADS : nextThreads;
      this.emit();
    }
  }

  handleClick(threadId: string, event: SelectionClickModifiers): boolean {
    if (!event.shiftKey) {
      this.anchor = threadId;
      if (this.selectedIds.length > 0) {
        this.replaceSelection(EMPTY_IDS);
      }
      return false;
    }

    if (event.metaKey || event.ctrlKey) {
      const next = new Set(this.selectedSet);
      if (
        next.size === 0 &&
        this.activeThreadId !== null &&
        this.visibleIndex.has(this.activeThreadId)
      ) {
        next.add(this.activeThreadId);
      }
      if (next.has(threadId)) {
        next.delete(threadId);
      } else if (this.visibleIndex.has(threadId)) {
        next.add(threadId);
      }
      this.anchor = threadId;
      const ordered = this.visibleOrder.filter((id) => next.has(id));
      this.replaceSelection(ordered);
      return true;
    }

    const fallbackActive =
      this.activeThreadId !== null && this.visibleIndex.has(this.activeThreadId)
        ? this.activeThreadId
        : null;
    const effectiveAnchor = this.anchor ?? fallbackActive ?? threadId;
    const anchorIdx = this.visibleIndex.get(effectiveAnchor);
    const targetIdx = this.visibleIndex.get(threadId);

    if (anchorIdx !== undefined && targetIdx !== undefined) {
      const start = Math.min(anchorIdx, targetIdx);
      const end = Math.max(anchorIdx, targetIdx);
      this.anchor = effectiveAnchor;
      this.replaceSelection(this.visibleOrder.slice(start, end + 1));
      return true;
    }

    this.anchor = threadId;
    this.replaceSelection(this.visibleById.has(threadId) ? [threadId] : EMPTY_IDS);
    return true;
  }

  clear(): void {
    this.anchor = null;
    if (this.selectedIds.length === 0) {
      return;
    }
    this.replaceSelection(EMPTY_IDS);
  }

  restoreActiveThreadFocus(): void {
    this.pendingFocusRestore = true;
    this.focusActiveThreadRow();
  }

  flushPendingFocusRestore(): void {
    if (!this.pendingFocusRestore) return;
    this.pendingFocusRestore = false;
    this.focusActiveThreadRow();
  }

  private focusActiveThreadRow(): void {
    if (typeof document === "undefined" || this.activeThreadId === null) {
      return;
    }
    const rows = Array.from(
      document.querySelectorAll<HTMLAnchorElement>("a[data-sidebar-thread-id]"),
    );
    for (const row of rows) {
      if (row.dataset.sidebarThreadId === this.activeThreadId) {
        row.focus({ preventScroll: true });
        return;
      }
    }
  }

  private replaceSelection(nextIds: readonly string[]): void {
    const normalizedIds = nextIds.length === 0 ? EMPTY_IDS : nextIds;
    const nextThreads: T[] = [];
    for (const id of normalizedIds) {
      const thread = this.visibleById.get(id);
      if (thread !== undefined) {
        nextThreads.push(thread);
      }
    }
    const normalizedThreads =
      nextThreads.length === 0 ? EMPTY_THREADS : nextThreads;

    const idsChanged =
      normalizedIds.length !== this.selectedIds.length ||
      normalizedIds.some((id, index) => id !== this.selectedIds[index]);
    const threadsChanged =
      idsChanged ||
      normalizedThreads.length !== this.selectedThreads.length ||
      normalizedThreads.some(
        (thread, index) => thread !== this.selectedThreads[index],
      );

    if (!threadsChanged) {
      return;
    }

    if (idsChanged) {
      if (normalizedIds.length > 0) {
        this.pendingFocusRestore = false;
      }
      this.selectedIds = normalizedIds;
      this.selectedSet = new Set(normalizedIds);
    }
    this.selectedThreads = normalizedThreads;
    this.emit();
  }

  private emit(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }
}

export function toThreadActionTarget(
  thread: PluginSidebarThread,
): PluginThreadActionTarget {
  const env = thread.environment;
  const environment =
    env !== null &&
    env !== undefined &&
    typeof env.id === "string" &&
    env.id !== ""
      ? { id: env.id, path: env.path ?? null }
      : null;

  return {
    id: thread.id,
    projectId: thread.projectId,
    parentThreadId: thread.parentThreadId ?? null,
    parentNotifications: thread.parentNotifications ?? "auto",
    archivedAt: thread.archivedAt ?? (thread.isArchived ? thread.updatedAt : null),
    pinnedAt: thread.pinnedAt ?? (thread.isPinned ? thread.updatedAt : null),
    sectionId: thread.sectionId ?? null,
    isUnread: thread.isUnread,
    status: thread.status ?? "idle",
    environment,
  };
}

const DEFAULT_SELECTION = new ThreadSelection<PluginSidebarThread>();

const ThreadSelectionContext =
  createContext<ThreadSelection<PluginSidebarThread>>(DEFAULT_SELECTION);

export function ThreadSelectionProvider({
  selection,
  children,
}: {
  selection: ThreadSelection<PluginSidebarThread>;
  children: ReactNode;
}) {
  return createElement(
    ThreadSelectionContext.Provider,
    { value: selection },
    children,
  );
}

export function useThreadSelection(): ThreadSelection<PluginSidebarThread> {
  return useContext(ThreadSelectionContext);
}

export function useThreadSelectionIds(): readonly string[] {
  const selection = useThreadSelection();
  return useSyncExternalStore(
    selection.subscribe,
    selection.getSelectedIds,
    selection.getSelectedIds,
  );
}

export function useThreadSelectedThreads(): readonly PluginSidebarThread[] {
  const selection = useThreadSelection();
  return useSyncExternalStore(
    selection.subscribe,
    selection.getSelectedThreads,
    selection.getSelectedThreads,
  );
}

export function useIsThreadSelected(threadId: string): boolean {
  const selection = useThreadSelection();
  return useSyncExternalStore(
    selection.subscribe,
    () => selection.isSelected(threadId),
    () => selection.isSelected(threadId),
  );
}

export function useHasThreadSelection(): boolean {
  const selection = useThreadSelection();
  return useSyncExternalStore(
    selection.subscribe,
    selection.hasSelection,
    selection.hasSelection,
  );
}

export function useBulkDragThreadIds(
  threadId: string,
): readonly string[] | undefined {
  const selection = useThreadSelection();
  return useSyncExternalStore(
    selection.subscribe,
    () => {
      const ids = selection.getSelectedIds();
      return ids.length > 1 && selection.isSelected(threadId) ? ids : undefined;
    },
    () => {
      const ids = selection.getSelectedIds();
      return ids.length > 1 && selection.isSelected(threadId) ? ids : undefined;
    },
  );
}

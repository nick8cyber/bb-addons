import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentType } from "react";
import {
  definePluginApp,
  experimental_ProviderIcon,
  experimental_ThreadActionsContextMenu,
  experimental_copyToClipboard,
  experimental_promptMentionClipboardAttributes,
  experimental_useProviders,
  experimental_useSidebarThreads,
  experimental_useSidebarThreadSplit,
  experimental_useThreadActions,
  useBbNavigate,
  useRealtime,
  useRpc,
  useSdk,
  useSettings,
} from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "./server";
import type {
  PluginAppBuilder,
  PluginSidebarProject,
  PluginSidebarThread,
  PluginThreadActionsInlineItem,
  PluginThreadListProps,
} from "@get-bb/plugin-sdk/app";
import type { PluginProvidersState } from "@get-bb/plugin-sdk/app";
type ProviderInfo = PluginProvidersState["providers"][number];
import { toast } from "sonner";
import { Button } from "./components/ui/button";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "./components/ui/context-menu";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "./components/ui/dropdown-menu";
import { Icon } from "./components/ui/icon";
import type { IconName } from "./components/ui/icon";
import { Input } from "./components/ui/input";
import { cn } from "./lib/utils";
const ProviderIcon = experimental_ProviderIcon;
const ThreadActionsContextMenu = experimental_ThreadActionsContextMenu;
import { createPageState, pageSteps, reconcilePages, setPageBudget } from "./lib/pagination";
import { clearNavigationRailBridge, mountNavigationRail, setNavigationRailBridgeValue } from "./lib/navigation-rail";
import { mountSidebarControls } from "./lib/sidebar-controls";
import { bindGitHeader, type GitHeaderSnapshot } from "./lib/git-header";
import { bindActivityHeader, mountCompactQueue, type ActivitySnapshot } from "./lib/chat-compact";
import { mountComposerCap } from "./lib/composer-cap";
import { mountNavTopRow } from "./lib/nav-top-row";
import { mountSystemThemeSync } from "./lib/system-theme-sync";
import { useSidebarRowActions, registerHeaderControl, type SidebarRowActions } from "./lib/host-compat";
import {
  groupSidebarThreads,
  threadDisplayTitle,
  type GroupingGroup,
  type GroupingRow,
} from "./lib/thread-groups";
import {
  SELECTION_KEEP_SELECTOR,
  ThreadSelection,
  ThreadSelectionProvider,
  toThreadActionTarget,
  useBulkDragThreadIds,
  useHasThreadSelection,
  useIsThreadSelected,
  useThreadSelectedThreads,
  useThreadSelection,
} from "./lib/thread-selection";

const KNOWN_INDICATORS = new Set([
  "background-agent",
  "background-command",
  "draft",
  "goal",
  "plan-mode",
  "runtime",
  "unread-error",
  "unread-success",
  "waiting-for-input",
  "workflow",
  "working-draft",
]);

function IndicatorDot({
  indicator,
  label,
}: {
  indicator: string;
  label: string | null;
}) {
  if (indicator === "none" || !KNOWN_INDICATORS.has(indicator)) {
    return null;
  }
  return (
    <span
      role={label === null ? undefined : "img"}
      aria-label={label ?? undefined}
      className={cn(
        "size-2 shrink-0 rounded-full",
        indicator === "unread-error"
          ? "bg-destructive"
          : indicator === "waiting-for-input"
            ? "bg-sidebar-primary"
            : indicator === "unread-success"
              ? "bg-success"
              : "bg-muted-foreground/60",
      )}
    />
  );
}

function InlineRenameInput({
  initialValue,
  onSave,
  onCancel,
}: {
  initialValue: string;
  onSave: (value: string) => void;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(initialValue);
  const inputRef = useRef<HTMLInputElement>(null);
  const finishedRef = useRef(false);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  const finish = (save: boolean) => {
    if (finishedRef.current) return;
    finishedRef.current = true;
    if (save) {
      const trimmed = value.trim();
      if (trimmed !== "") {
        onSave(trimmed);
        return;
      }
    }
    onCancel();
  };

  return (
    <Input
      ref={inputRef}
      value={value}
      onChange={(e) => setValue(e.target.value)}
      className="h-6 min-w-0 flex-1 px-1.5 py-0 text-xs"
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
      }}
      onPointerDown={(e) => {
        e.stopPropagation();
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          e.stopPropagation();
          finish(true);
        } else if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          finish(false);
        }
      }}
      onBlur={() => {
        finish(false);
      }}
    />
  );
}

/** Same shape as bb's native "Copy thread link": the personal project
 *  hosts its threads at `/threads/<id>`, every other project nests them. */
function threadLinkHref(
  thread: PluginSidebarThread,
  projects: readonly PluginSidebarProject[],
): string {
  const isPersonal = projects.some(
    (p) => p.id === thread.projectId && p.isPersonal,
  );
  const path = isPersonal
    ? `/threads/${thread.id}`
    : `/projects/${thread.projectId}/threads/${thread.id}`;
  return new URL(path, window.location.origin).toString();
}

async function copyThreadLink(thread: PluginSidebarThread, projects: readonly PluginSidebarProject[]) {
  try {
    await navigator.clipboard.writeText(threadLinkHref(thread, projects));
    toast.success("Thread link copied");
  } catch {
    toast.error("Failed to copy thread link");
  }
}

async function copyThreadLinks(
  threads: readonly PluginSidebarThread[],
  projects: readonly PluginSidebarProject[],
) {
  try {
    const text = threads.map((t) => threadLinkHref(t, projects)).join("\n");
    await navigator.clipboard.writeText(text);
    toast.success(`Copied ${threads.length} thread links`);
  } catch {
    toast.error("Failed to copy thread links");
  }
}

function buildThreadMentionClipboard(threads: readonly PluginSidebarThread[]): {
  text: string;
  html: string;
} {
  const textParts: string[] = [];
  const htmlParts: string[] = [];
  for (const thread of threads) {
    const label = threadDisplayTitle(thread, "New thread");
    const mentionText = `@thread:${thread.id}`;
    textParts.push(mentionText);
    const attrs = experimental_promptMentionClipboardAttributes(
      {
        kind: "thread",
        threadId: thread.id,
        projectId: thread.projectId,
        label,
      },
      mentionText,
    );
    const span = document.createElement("span");
    for (const [key, value] of Object.entries(attrs)) {
      span.setAttribute(key, value);
    }
    span.textContent = `@${label}`;
    htmlParts.push(span.outerHTML);
  }
  return {
    text: textParts.join(" "),
    html: htmlParts.join(" "),
  };
}

async function copyThreadMentions(threads: readonly PluginSidebarThread[]) {
  if (threads.length === 0) return;
  const payload = buildThreadMentionClipboard(threads);
  let copied = false;
  try {
    copied = (await experimental_copyToClipboard(payload)) === true;
  } catch {
    copied = false;
  }
  if (!copied) {
    try {
      await navigator.clipboard.writeText(payload.text);
      copied = true;
    } catch {
      copied = false;
    }
  }
  if (copied) {
    toast.success(
      threads.length === 1
        ? "Copied 1 thread mention"
        : `Copied ${threads.length} thread mentions`,
    );
  } else {
    toast.error("Failed to copy thread mentions");
  }
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  return (
    target.closest(
      'input, textarea, [contenteditable=""], [contenteditable="true"]',
    ) !== null
  );
}

const CASCADE_CHUNK_SIZE = 200;

interface BulkCascadePlan {
  readonly action: "archive" | "delete";
  readonly selectedCount: number;
  readonly rootIds: readonly string[];
  readonly externalChildCount: number;
  readonly cascades: ReadonlyMap<string, readonly string[]>;
}

function BulkThreadMenuItems({
  threads,
  projects,
  actions,
  onBulkCascadeAction,
  onClearSelection,
}: {
  threads: readonly PluginSidebarThread[];
  projects: readonly PluginSidebarProject[];
  actions: SidebarRowActions;
  onBulkCascadeAction: (
    action: "archive" | "delete",
    threads: readonly PluginSidebarThread[],
  ) => void;
  onClearSelection: () => void;
}) {
  const count = threads.length;
  const unpinned = threads.filter((t) => !t.isPinned);
  const unread = threads.filter((t) => t.isUnread);
  const shouldPin = unpinned.length > 0;
  const shouldMarkRead = unread.length > 0;

  const items: Array<{
    key: string;
    label: string;
    icon: IconName;
    destructive?: boolean;
    onSelect: () => void;
  }> = [
    {
      key: "copy-links",
      label: `Copy ${count} thread links`,
      icon: "Copy",
      onSelect: () => {
        void copyThreadLinks(threads, projects);
      },
    },
    {
      key: "copy-mentions",
      label: `Copy ${count} @thread mentions`,
      icon: "Copy",
      onSelect: () => {
        void copyThreadMentions(threads);
      },
    },
    {
      key: "pin",
      label: shouldPin ? `Pin ${count} threads` : `Unpin ${count} threads`,
      icon: shouldPin ? "Pin" : "PinOff",
      onSelect: () => {
        const snapshot = shouldPin ? [...unpinned].reverse() : [...threads];
        void (async () => {
          for (const target of snapshot) {
            try {
              await actions.setPinned(target.id, shouldPin);
            } catch {
              // continue with remaining threads
            }
          }
        })();
      },
    },
    {
      key: "read",
      label: shouldMarkRead
        ? `Mark ${count} as read`
        : `Mark ${count} as unread`,
      icon: shouldMarkRead ? "MailOpen" : "Mail",
      onSelect: () => {
        const snapshot = shouldMarkRead ? [...unread] : [...threads];
        void (async () => {
          for (const target of snapshot) {
            try {
              await actions.setRead(target.id, shouldMarkRead);
            } catch {
              // continue with remaining threads
            }
          }
        })();
      },
    },
    {
      key: "archive",
      label: `Archive ${count} threads`,
      icon: "Archive",
      onSelect: () => {
        onBulkCascadeAction("archive", [...threads]);
      },
    },
    {
      key: "delete",
      label: `Delete ${count} threads`,
      icon: "Trash2",
      destructive: true,
      onSelect: () => {
        onBulkCascadeAction("delete", [...threads]);
      },
    },
    {
      key: "clear-selection",
      label: "Clear selection",
      icon: "X",
      onSelect: onClearSelection,
    },
  ];

  return (
    <>
      {items.map((item) => (
        <DropdownMenuItem
          key={item.key}
          onSelect={item.onSelect}
          variant={item.destructive ? "destructive" : "default"}
        >
          <Icon name={item.icon} className="size-4" />
          <span>{item.label}</span>
        </DropdownMenuItem>
      ))}
    </>
  );
}

function ThreadMenuItems({
  menuType,
  thread,
  projects,
  isAvailable,
  actions,
  onRename,
}: {
  menuType: "context" | "dropdown";
  thread: PluginSidebarThread;
  projects: readonly PluginSidebarProject[];
  isAvailable: boolean;
  actions: SidebarRowActions;
  onRename: () => void;
}) {
  const items: Array<{
    key: string;
    label: string;
    icon: IconName;
    destructive?: boolean;
    onSelect: () => void;
  }> = [
    ...(isAvailable
      ? [
          {
            key: "split",
            label: "Open in split",
            icon: "Columns2" as const,
            onSelect: () => actions.open(thread.id, { split: true }),
          },
        ]
      : []),
    {
      key: "copy-link",
      label: "Copy thread link",
      icon: "Copy" as const,
      onSelect: () => {
        void copyThreadLink(thread, projects);
      },
    },
    {
      key: "pin",
      label: thread.isPinned ? "Unpin" : "Pin",
      icon: thread.isPinned ? "PinOff" : "Pin",
      onSelect: () => {
        void actions.setPinned(thread.id, !thread.isPinned);
      },
    },
    {
      key: "read",
      label: thread.isUnread ? "Mark as read" : "Mark as unread",
      icon: thread.isUnread ? "MailOpen" : "Mail",
      onSelect: () => {
        void actions.setRead(thread.id, thread.isUnread);
      },
    },
    {
      key: "rename",
      label: "Rename",
      icon: "Edit",
      onSelect: onRename,
    },
    {
      key: "archive",
      label: "Archive",
      icon: "Archive",
      onSelect: () => {
        actions.archive(thread.id);
      },
    },
    {
      key: "delete",
      label: "Delete",
      icon: "Trash2",
      destructive: true,
      onSelect: () => {
        actions.requestDelete(thread.id);
      },
    },
  ];

  return (
    <>
      {items.map((item) => {
        if (menuType === "context") {
          return (
            <ContextMenuItem
              key={item.key}
              onSelect={item.onSelect}
              className={
                item.destructive
                  ? "text-destructive focus:bg-destructive/15 focus:text-destructive"
                  : undefined
              }
            >
              <Icon name={item.icon} className="size-4" />
              <span>{item.label}</span>
            </ContextMenuItem>
          );
        }
        return (
          <DropdownMenuItem
            key={item.key}
            onSelect={item.onSelect}
            variant={item.destructive ? "destructive" : "default"}
          >
            <Icon name={item.icon} className="size-4" />
            <span>{item.label}</span>
          </DropdownMenuItem>
        );
      })}
    </>
  );
}

/** Keep quick controls discoverable, including desktop-like PWA viewports. */
function rowActionClassName(isCompactViewport: boolean): string {
  return cn(
    "flex shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-sidebar-ring",
    isCompactViewport ? "size-7" : "size-6",
  );
}

function ThreadRow({
  row,
  projects,
  activeThreadId,
  isCompactViewport,
  showBranchName,
  onNavigate,
  actions,
  renamingThreadId,
  setRenamingThreadId,
  onBulkCascadeAction,
  provider,
}: {
  row: GroupingRow<PluginSidebarThread>;
  projects: readonly PluginSidebarProject[];
  provider?: ProviderInfo;
  activeThreadId: string | null;
  isCompactViewport: boolean;
  showBranchName: boolean;
  onNavigate: () => void;
  actions: SidebarRowActions;
  renamingThreadId: string | null;
  setRenamingThreadId: (id: string | null) => void;
  onBulkCascadeAction: (
    action: "archive" | "delete",
    threads: readonly PluginSidebarThread[],
  ) => void;
}) {
  const { thread, depth } = row;
  const selection = useThreadSelection();
  const isSelected = useIsThreadSelected(thread.id);
  const hasSelection = useHasThreadSelection();
  const selectedThreads = useThreadSelectedThreads();
  const bulkDragThreadIds = useBulkDragThreadIds(thread.id);
  const splitOptions = useMemo(
    () => (bulkDragThreadIds ? { dragThreadIds: bulkDragThreadIds } : undefined),
    [bulkDragThreadIds],
  );
  const { splitProps, isAvailable } = experimental_useSidebarThreadSplit(
    thread.id,
    splitOptions,
  );
  const isRenaming = renamingThreadId === thread.id;
  const isActive = thread.id === activeThreadId;
  const isBulkRow = isSelected && selectedThreads.length >= 2;

  const actionTarget = useMemo(() => toThreadActionTarget(thread), [thread]);
  const bulkActionTargets = useMemo(
    () => (isBulkRow ? selectedThreads.map(toThreadActionTarget) : undefined),
    [isBulkRow, selectedThreads],
  );

  const pendingRenameRef = useRef(false);
  const pendingEscapeClearRef = useRef(false);
  const requestNativeRename = useCallback(() => {
    if (isCompactViewport) {
      setRenamingThreadId(thread.id);
    } else {
      pendingRenameRef.current = true;
    }
  }, [isCompactViewport, setRenamingThreadId, thread.id]);

  const hostActions = experimental_useThreadActions(actionTarget, {
    requestRename: requestNativeRename,
  });
  const useNativeContextMenu =
    bulkActionTargets !== undefined || hostActions.length > 0;

  const handleNativeEscapeKeyDown = useCallback(() => {
    if (isBulkRow) {
      pendingEscapeClearRef.current = true;
    }
  }, [isBulkRow]);

  const handleNativeCloseAutoFocus = useCallback(
    (event: Event) => {
      if (pendingRenameRef.current) {
        pendingRenameRef.current = false;
        event.preventDefault();
        setRenamingThreadId(thread.id);
        return;
      }
      if (pendingEscapeClearRef.current) {
        pendingEscapeClearRef.current = false;
        event.preventDefault();
        selection.clear();
        selection.restoreActiveThreadFocus();
      }
    },
    [selection, setRenamingThreadId, thread.id],
  );

  const bulkInline = useMemo<
    readonly PluginThreadActionsInlineItem[] | undefined
  >(
    () =>
      bulkActionTargets !== undefined
        ? [
            {
              key: "clear-selection",
              group: "5_selection",
              action: {
                label: "Clear selection",
                icon: "X",
                run: () => {
                  selection.clear();
                },
              },
            },
          ]
        : undefined,
    [bulkActionTargets, selection],
  );

  const handleClick = (e: React.MouseEvent<HTMLAnchorElement>) => {
    // React portals bubble menu clicks through the row despite living outside its DOM.
    if (isRenaming || !e.currentTarget.contains(e.target as Node)) return;
    if (selection.handleClick(thread.id, e)) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    const isSplit = (e.metaKey || e.ctrlKey) && isAvailable;
    if (isSplit) {
      e.preventDefault();
      actions.open(thread.id, { split: true });
    } else {
      e.preventDefault();
      actions.open(thread.id);
      onNavigate();
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLAnchorElement>) => {
    // Enter on a nested action belongs to that button, not to opening the row.
    if (e.target !== e.currentTarget || isRenaming) return;
    if (e.key === "Enter") {
      if (selection.handleClick(thread.id, e)) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      const isSplit = (e.metaKey || e.ctrlKey) && isAvailable;
      if (isSplit) {
        e.preventDefault();
        actions.open(thread.id, { split: true });
      } else {
        e.preventDefault();
        actions.open(thread.id);
        onNavigate();
      }
    }
  };

  const displayTitle = threadDisplayTitle(thread, "New thread");

  const rowAnchor = (
    <a
      data-sidebar-thread-shortcut-target=""
      data-sidebar-thread-id={thread.id}
      data-selected={isSelected ? "true" : undefined}
      aria-selected={isSelected ? true : undefined}
      tabIndex={0}
      aria-current={isActive ? "page" : undefined}
      style={{ paddingLeft: `${depth * 12 + 8}px` }}
      className={cn(
        "group/row relative flex h-7 items-center gap-1.5 rounded-md pr-1.5 text-sm select-none cursor-pointer outline-none focus-visible:ring-1 focus-visible:ring-sidebar-ring",
        isSelected
          ? "bg-sidebar-accent text-sidebar-accent-foreground font-medium ring-1 ring-inset ring-sidebar-ring/40"
          : !hasSelection && isActive
            ? "bg-sidebar-accent text-sidebar-accent-foreground font-medium"
            : isActive
              ? "text-sidebar-foreground font-medium hover:bg-sidebar-accent/60"
              : "text-sidebar-foreground hover:bg-sidebar-accent/60",
      )}
      onClick={handleClick}
      onKeyDown={handleKeyDown}
      {...splitProps}
    >
      <IndicatorDot
        indicator={thread.indicator}
        label={thread.indicatorLabel}
      />

      {!isRenaming ? (
        <ProviderIcon
          providerKind="agent"
          provider={provider ?? { id: thread.providerId }}
          className="size-3.5 shrink-0 text-muted-foreground"
          aria-hidden
        />
      ) : null}

      {isRenaming ? (
        <InlineRenameInput
          initialValue={displayTitle}
          onSave={(newTitle) => {
            void actions.rename(thread.id, newTitle);
            setRenamingThreadId(null);
          }}
          onCancel={() => {
            setRenamingThreadId(null);
          }}
        />
      ) : (
        <span
          className={cn(
            "min-w-0 flex-1 truncate text-left",
            thread.isUnread
              ? "font-semibold text-sidebar-foreground"
              : undefined,
          )}
          onDoubleClick={(e) => {
            if (e.shiftKey || e.metaKey || e.ctrlKey) return;
            e.preventDefault();
            e.stopPropagation();
            setRenamingThreadId(thread.id);
          }}
        >
          {displayTitle}
        </span>
      )}

      {showBranchName && !isRenaming && thread.environment?.branchName ? (
        <span className="flex max-w-[100px] shrink-0 items-center gap-0.5 truncate text-[11px] text-muted-foreground">
          <Icon name="GitBranch" className="size-3 shrink-0" />
          <span className="truncate">{thread.environment.branchName}</span>
        </span>
      ) : null}

      {!isRenaming && thread.isPinned ? (
        <Icon
          name="Pin"
          className="size-3.5 shrink-0 text-muted-foreground"
        />
      ) : null}

      {!isRenaming ? (
        <button
          type="button"
          data-bb-sidebar-row-action="copy"
          aria-label={
            isBulkRow
              ? `Copy ${selectedThreads.length} thread links`
              : `Скопировать ссылку — ${displayTitle}`
          }
          title={
            isBulkRow
              ? `Copy ${selectedThreads.length} thread links`
              : "Скопировать ссылку"
          }
          className={rowActionClassName(isCompactViewport)}
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            if (isBulkRow) {
              void copyThreadLinks(selectedThreads, projects);
            } else {
              void copyThreadLink(thread, projects);
            }
          }}
          onPointerDown={(e) => e.stopPropagation()}
        >
          <Icon name="Copy" className="size-3.5" />
        </button>
      ) : null}

      {!isRenaming ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              data-bb-sidebar-row-action="menu"
              aria-label="Thread actions"
              className={rowActionClassName(isCompactViewport)}
              onClick={(e) => {
                // MobileTrigger opens on click only while default is not prevented.
                e.stopPropagation();
              }}
              onPointerDown={(e) => {
                e.stopPropagation();
              }}
            >
              <Icon name="MoreHorizontal" className="size-3.5" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {isBulkRow ? (
              <BulkThreadMenuItems
                threads={selectedThreads}
                projects={projects}
                actions={actions}
                onBulkCascadeAction={onBulkCascadeAction}
                onClearSelection={() => selection.clear()}
              />
            ) : (
              <ThreadMenuItems
                menuType="dropdown"
                thread={thread}
                projects={projects}
                isAvailable={isAvailable}
                actions={actions}
                onRename={() => setRenamingThreadId(thread.id)}
              />
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
    </a>
  );

  if (useNativeContextMenu) {
    return (
      <ThreadActionsContextMenu
        thread={actionTarget}
        experimental_bulkThreads={bulkActionTargets}
        inline={bulkInline}
        requestRename={requestNativeRename}
        disabled={isRenaming}
        onEscapeKeyDown={isBulkRow ? handleNativeEscapeKeyDown : undefined}
        onCloseAutoFocus={handleNativeCloseAutoFocus}
      >
        {rowAnchor}
      </ThreadActionsContextMenu>
    );
  }

  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{rowAnchor}</ContextMenuTrigger>
      <ContextMenuContent>
        <ThreadMenuItems
          menuType="context"
          thread={thread}
          projects={projects}
          isAvailable={isAvailable}
          actions={actions}
          onRename={() => setRenamingThreadId(thread.id)}
        />
      </ContextMenuContent>
    </ContextMenu>
  );
}

function PaginationControls({
  group, base, onBudget, focusFold,
}: {
  group: GroupingGroup<PluginSidebarThread>;
  base: number;
  onBudget: (budget: number) => void;
  focusFold: () => void;
}) {
  const moreRef = useRef<HTMLButtonElement>(null);
  const lessRef = useRef<HTMLButtonElement>(null);
  const pressedRef = useRef<HTMLButtonElement | null>(null);
  const steps = pageSteps(base, group.budget, group.ordinaryCount);
  useLayoutEffect(() => {
    const pressed = pressedRef.current;
    pressedRef.current = null;
    if (pressed && !pressed.isConnected) {
      const target = moreRef.current ?? lessRef.current;
      if (target) target.focus({ preventScroll: true });
      else focusFold();
    }
  });
  const change = (button: HTMLButtonElement, budget: number) => {
    pressedRef.current = document.activeElement === button ? button : null;
    onBudget(budget);
  };
  if (base === 0 || (steps.more === 0 && !steps.canLess)) return null;
  const buttonClass = "flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-md px-1 text-[11px] text-sidebar-foreground/65 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-sidebar-ring";
  return (
    <div data-sidebar-pagination={group.projectId} className="flex min-w-0 items-center justify-between gap-1 pl-1">
      {steps.more > 0 ? (
        <button key="more" ref={moreRef} type="button" aria-expanded={group.isExpanded}
          aria-label={`Ещё ${steps.more} — ${group.projectName}`}
          onClick={event => change(event.currentTarget, steps.next)} className={buttonClass}>
          <Icon name="Plus" aria-hidden className="size-3" />
          <span>Ещё {steps.more}</span>
        </button>
      ) : <span key="more-placeholder" />}
      <span data-pagination-count className="min-w-0 whitespace-nowrap text-[10px] tabular-nums text-sidebar-foreground/50">
        {group.shownCount} из {group.rootCount}
      </span>
      {steps.canLess ? (
        <button key="less" ref={lessRef} type="button" aria-expanded={group.isExpanded}
          aria-label={`Меньше — ${group.projectName}`}
          onClick={event => change(event.currentTarget, steps.previous)} className={buttonClass}>
          <Icon name="Minus" aria-hidden className="size-3" />
          <span>Меньше</span>
        </button>
      ) : <span key="less-placeholder" />}
    </div>
  );
}

/**
 * Необязательная интеграция с плагином звонка live-call (его контракт §15.1).
 * Плагин звонка публикует в window `bb-live-call:projects { projects: [{ projectId }] }`
 * и слушает `bb-live-call:start-project { projectId }`. Нет плагина звонка — нет событий и нет иконки.
 */
const LIVE_CALL_PROJECTS_EVENT = "bb-live-call:projects";
const LIVE_CALL_PROJECTS_REQUEST_EVENT = "bb-live-call:projects-request";
const LIVE_CALL_START_EVENT = "bb-live-call:start-project";

export function useLiveCallProjects(): ReadonlySet<string> {
  const [ids, setIds] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onProjects = (event: Event) => {
      const list = (event as CustomEvent<{ projects?: Array<{ projectId?: unknown }> }>).detail?.projects;
      setIds(new Set(Array.isArray(list) ? list.map(p => String(p?.projectId ?? "")).filter(Boolean) : []));
    };
    window.addEventListener(LIVE_CALL_PROJECTS_EVENT, onProjects);
    // плагин звонка мог опубликовать список раньше, чем смонтировался сайдбар
    window.dispatchEvent(new CustomEvent(LIVE_CALL_PROJECTS_REQUEST_EVENT));
    return () => window.removeEventListener(LIVE_CALL_PROJECTS_EVENT, onProjects);
  }, []);
  return ids;
}

function PhoneGlyph() {
  return (
    <svg aria-hidden viewBox="0 0 24 24" className="size-3.5" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
      <path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z" />
    </svg>
  );
}

function CollapsedThreadList({
  activeThreadId,
  isCompactViewport,
  onNavigate,
  Original,
}: PluginThreadListProps & { Original?: ComponentType }) {
  const { status, threads, projects } = experimental_useSidebarThreads();
  const providersState = experimental_useProviders();
  const providerById = useMemo(
    () => new Map(providersState.providers.map(provider => [provider.id, provider])),
    [providersState.providers],
  );
  const liveCallProjects = useLiveCallProjects();
  const actions = useSidebarRowActions();
  const navigate = useBbNavigate();
  const sdk = useSdk();
  const { values } = useSettings();
  const [selection] = useState(
    () => new ThreadSelection<PluginSidebarThread>(),
  );
  const [bulkConfirm, setBulkConfirm] = useState<BulkCascadePlan | null>(null);
  const activeThreadIdRef = useRef(activeThreadId);
  activeThreadIdRef.current = activeThreadId;

  const raw = values?.visibleThreads;
  const limit =
    typeof raw === "number" && Number.isFinite(raw) && raw >= 0
      ? Math.floor(raw)
      : 5;
  const keepAttention = values?.keepAttention !== false;
  const unreadFirst = values?.unreadFirst === true;
  const showBranchName = values?.showBranchName === true;
  const showThreadCount = values?.showThreadCount === true;

  const [pageState, setPageState] = useState(() => createPageState(limit));
  const pages = reconcilePages(pageState, limit, projects.map(project => project.id), status === "ready");
  if (pages !== pageState) setPageState(pages);
  const foldButtons = useRef(new Map<string, HTMLButtonElement>());
  const [foldedProjectIds, setFoldedProjectIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [renamingThreadId, setRenamingThreadId] = useState<string | null>(null);
  // Project drag-and-drop: the frontend sidebar API has no reorder action, so
  // the move goes to this plugin's backend, which owns `bb.sdk.projects`.
  const rpc = useRpc<typeof rpcContract>();
  // Fold state persists server-side (kv + realtime), so it survives reloads
  // and syncs across devices. `foldDirty` keeps a pending local toggle from
  // being clobbered by the initial hydration; `origin` skips our own echo.
  const foldClientId = useRef(`ui-${Math.random().toString(36).slice(2)}`);
  const foldDirty = useRef(false);
  useEffect(() => {
    void rpc
      .call("collapsed_projects_get", {})
      .then(({ ids }) => {
        if (!foldDirty.current) setFoldedProjectIds(new Set(ids));
      })
      .catch(() => {});
  }, [rpc]);
  useRealtime("collapsed-projects", (payload) => {
    const next = payload as { ids?: unknown; origin?: unknown } | null;
    if (!next || next.origin === foldClientId.current || !Array.isArray(next.ids)) return;
    setFoldedProjectIds(new Set(next.ids.filter((id): id is string => typeof id === "string")));
  });
  const fallback = () => typeof Original === "function" ? <Original /> : (
    <div role="status" className="space-y-2 px-3 py-2 text-xs text-muted-foreground">
      <p>Штатный список BB выбирается отдельно от списка плагина.</p>
      <button type="button" className="cursor-pointer underline" onClick={() => {
        void rpc.call("show_native_list", {}).catch(() => toast.error("Не удалось переключить список BB. Попробуйте ещё раз."));
      }}>Показать штатный список BB</button>
    </div>
  );
  const [draggingProjectId, setDraggingProjectId] = useState<string | null>(
    null,
  );
  const [dropTarget, setDropTarget] = useState<{
    projectId: string;
    edge: "after" | "before";
  } | null>(null);

  const moveProject = (
    movedProjectId: string,
    targetProjectId: string,
    edge: "after" | "before",
  ) => {
    const rest = projects.filter((p) => p.id !== movedProjectId);
    const at = rest.findIndex((p) => p.id === targetProjectId);
    if (at === -1) {
      return;
    }
    const insertAt = edge === "before" ? at : at + 1;
    const previous = rest[insertAt - 1] ?? null;
    const next = rest[insertAt] ?? null;
    void rpc.call("reorder_project", {
      projectId: movedProjectId,
      previousProjectId: previous === null ? null : previous.id,
      nextProjectId: next === null ? null : next.id,
    });
  };

  const groups: readonly GroupingGroup<PluginSidebarThread>[] = useMemo(
    () =>
      groupSidebarThreads<PluginSidebarThread>({
        threads,
        projects,
        activeThreadId,
        limit,
        keepAttention,
        unreadFirst,
        groupBudgets: pages.budgets,
        foldedProjectIds,
      }),
    [
      threads,
      projects,
      activeThreadId,
      limit,
      keepAttention,
      unreadFirst,
      pages.budgets,
      foldedProjectIds,
    ],
  );

  const { visibleById, visibleOrder } = useMemo(() => {
    const byId = new Map<string, PluginSidebarThread>();
    const order: string[] = [];
    for (const group of groups) {
      if (group.isFolded) continue;
      for (const row of group.rows) {
        if (!byId.has(row.thread.id)) {
          byId.set(row.thread.id, row.thread);
          order.push(row.thread.id);
        }
      }
    }
    return { visibleById: byId, visibleOrder: order };
  }, [groups]);

  useLayoutEffect(() => {
    selection.setActiveThreadId(activeThreadId);
  }, [selection, activeThreadId]);

  useLayoutEffect(() => {
    if (status !== "ready") return;
    selection.setListedThreads(visibleById, visibleOrder);
  }, [selection, status, visibleById, visibleOrder]);

  const hasSelection = useSyncExternalStore(
    selection.subscribe,
    selection.hasSelection,
    selection.hasSelection,
  );
  useLayoutEffect(() => {
    if (!hasSelection) {
      selection.flushPendingFocusRestore();
    }
  }, [hasSelection, selection]);
  const renamingRef = useRef(renamingThreadId);
  renamingRef.current = renamingThreadId;
  const bulkConfirmOpenRef = useRef(false);
  bulkConfirmOpenRef.current = bulkConfirm !== null;
  const dialogEscapeHandledRef = useRef(false);

  useEffect(() => {
    if (!hasSelection) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (event.defaultPrevented) return;
      if (renamingRef.current !== null) return;
      if (bulkConfirmOpenRef.current || dialogEscapeHandledRef.current) return;
      if (
        document.querySelector(
          '[role="menu"], [role="dialog"], [role="alertdialog"]',
        ) !== null
      ) {
        return;
      }
      selection.clear();
      selection.restoreActiveThreadFocus();
    };
    const onPointerDown = (event: PointerEvent) => {
      if (
        event.target instanceof Element &&
        event.target.closest(SELECTION_KEEP_SELECTOR) !== null
      ) {
        return;
      }
      selection.clear();
    };
    window.addEventListener("keydown", onKeyDown);
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [hasSelection, selection]);

  const executeBulkCascade = useCallback(
    async (plan: BulkCascadePlan) => {
      let failed = 0;
      let activeRemoved = false;
      const currentActive = activeThreadIdRef.current;

      for (const rootId of plan.rootIds) {
        try {
          if (plan.action === "archive") {
            await sdk.threads.archiveAll({ threadId: rootId });
          } else {
            await sdk.threads.delete({
              threadId: rootId,
              childThreadsConfirmed: true,
            });
          }
          if (
            currentActive !== null &&
            (rootId === currentActive ||
              (plan.cascades.get(rootId)?.includes(currentActive) ?? false))
          ) {
            activeRemoved = true;
          }
        } catch {
          failed++;
        }
      }

      if (activeRemoved) {
        navigate.toCompose();
      }
      if (failed > 0) {
        toast.error(
          plan.action === "archive"
            ? "Failed to archive some threads"
            : "Failed to delete some threads",
        );
      } else {
        toast.success(
          plan.action === "archive"
            ? `Archived ${plan.selectedCount} threads`
            : `Deleted ${plan.selectedCount} threads`,
        );
      }
    },
    [navigate, sdk],
  );

  const handleBulkCascadeAction = useCallback(
    (
      action: "archive" | "delete",
      snapshotThreads: readonly PluginSidebarThread[],
    ) => {
      const threadIds = snapshotThreads.map((t) => t.id);
      if (threadIds.length === 0) return;

      void (async () => {
        const cascades = new Map<string, readonly string[]>();
        try {
          for (let i = 0; i < threadIds.length; i += CASCADE_CHUNK_SIZE) {
            const chunk = threadIds.slice(i, i + CASCADE_CHUNK_SIZE);
            const result = await sdk.threads.experimental_listCascade({
              threadIds: chunk,
              action,
            });
            for (const entry of result.threads) {
              cascades.set(entry.threadId, entry.cascadeThreadIds);
            }
          }
        } catch {
          toast.error(
            action === "archive"
              ? "Failed to archive threads"
              : "Failed to delete threads",
          );
          return;
        }

        const selectedIdSet = new Set(threadIds);
        const coveredByCascade = new Set<string>();
        const externalChildren = new Set<string>();
        for (const [, cascadeIds] of cascades) {
          for (const id of cascadeIds) {
            coveredByCascade.add(id);
            if (!selectedIdSet.has(id)) {
              externalChildren.add(id);
            }
          }
        }
        const rootIds = threadIds.filter((id) => !coveredByCascade.has(id));
        const plan: BulkCascadePlan = {
          action,
          selectedCount: threadIds.length,
          rootIds,
          externalChildCount: externalChildren.size,
          cascades,
        };

        if (action === "delete" || plan.externalChildCount > 0) {
          setBulkConfirm(plan);
        } else {
          await executeBulkCascade(plan);
        }
      })();
    },
    [executeBulkCascade, sdk],
  );

  const handleListKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (!(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey) {
        return;
      }
      if (event.code !== "KeyC" && event.key.toLowerCase() !== "c") {
        return;
      }
      if (isEditableTarget(event.target)) {
        return;
      }
      const domSelection = window.getSelection();
      if (domSelection !== null && domSelection.toString().length > 0) {
        return;
      }
      const selected = selection.getSelectedThreads();
      if (selected.length === 0) {
        return;
      }
      event.preventDefault();
      void copyThreadMentions(selected);
    },
    [selection],
  );

  const toggleFold = (projectId: string) => {
    setFoldedProjectIds((prev) => {
      const next = new Set(prev);
      if (next.has(projectId)) {
        next.delete(projectId);
      } else {
        next.add(projectId);
      }
      foldDirty.current = true;
      void rpc
        .call("collapsed_projects_set", {
          ids: Array.from(next),
          origin: foldClientId.current,
        })
        .catch(() => {});
      return next;
    });
  };

  if (values?.useCollapsedList === false) {
    return fallback();
  }

  if (status === "loading") {
    return (
      <div role="status" className="px-3 py-2 text-xs text-muted-foreground">
        Loading threads…
      </div>
    );
  }

  if (status === "error") {
    return fallback();
  }

  if (groups.length === 0) {
    return (
      <div className="px-3 py-2 text-xs text-muted-foreground">
        No threads yet.
      </div>
    );
  }

  return (
    <ThreadSelectionProvider selection={selection}>
      <div
        className="flex flex-col gap-3 p-1"
        onKeyDown={handleListKeyDown}
      >
      {groups.map((group: GroupingGroup<PluginSidebarThread>) => (
        <div key={group.key} data-sidebar-project={group.projectId} className="flex flex-col gap-0.5">
          <div
            draggable
            onDragStart={(e) => {
              e.dataTransfer.effectAllowed = "move";
              e.dataTransfer.setData("text/plain", group.projectId);
              setDraggingProjectId(group.projectId);
            }}
            onDragEnd={() => {
              setDraggingProjectId(null);
              setDropTarget(null);
            }}
            onDragOver={(e) => {
              if (
                draggingProjectId === null ||
                draggingProjectId === group.projectId
              ) {
                return;
              }
              e.preventDefault();
              e.dataTransfer.dropEffect = "move";
              const box = e.currentTarget.getBoundingClientRect();
              setDropTarget({
                projectId: group.projectId,
                edge:
                  e.clientY - box.top > box.height / 2 ? "after" : "before",
              });
            }}
            onDragLeave={() => {
              setDropTarget((prev) =>
                prev?.projectId === group.projectId ? null : prev,
              );
            }}
            onDrop={(e) => {
              e.preventDefault();
              const moved = draggingProjectId;
              const target = dropTarget;
              setDraggingProjectId(null);
              setDropTarget(null);
              if (moved === null || target === null || moved === group.projectId) {
                return;
              }
              moveProject(moved, target.projectId, target.edge);
            }}
            onClick={() => toggleFold(group.projectId)}
            className={cn(
              "group/header flex h-6 cursor-grab items-center gap-1 rounded-md px-1 text-xs font-medium text-sidebar-foreground/75",
              draggingProjectId === group.projectId && "opacity-50",
              dropTarget?.projectId === group.projectId &&
                (dropTarget.edge === "before"
                  ? "border-t border-sidebar-primary"
                  : "border-b border-sidebar-primary"),
            )}
          >
            <button
              type="button"
              aria-expanded={!group.isFolded}
              ref={button => {
                if (button) foldButtons.current.set(group.key, button);
                else foldButtons.current.delete(group.key);
              }}
              aria-label={
                group.isFolded
                  ? `Expand ${group.projectName}`
                  : `Collapse ${group.projectName}`
              }
              onClick={(e) => {
                e.stopPropagation();
                toggleFold(group.projectId);
              }}
              className="flex size-5 shrink-0 cursor-pointer items-center justify-center rounded hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
            >
              <Icon
                name={group.isFolded ? "ChevronRight" : "ChevronDown"}
                className="size-3.5 shrink-0"
              />
            </button>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                toggleFold(group.projectId);
              }}
              className="min-w-0 flex-1 cursor-pointer truncate text-left hover:text-foreground"
            >
              {group.projectName}
            </button>
            {showThreadCount ? (
              <span className="shrink-0 text-[11px] text-muted-foreground/70">
                {group.rootCount}
              </span>
            ) : null}
            {liveCallProjects.has(group.projectId) ? (
              <button
                type="button"
                aria-label={`Call in ${group.projectName}`}
                title={`Call in ${group.projectName}`}
                data-sidebar-live-call={group.projectId}
                onClick={(e) => {
                  e.stopPropagation();
                  window.dispatchEvent(new CustomEvent(LIVE_CALL_START_EVENT, { detail: { projectId: group.projectId } }));
                }}
                className="flex size-5 shrink-0 cursor-pointer items-center justify-center rounded hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
              >
                <PhoneGlyph />
              </button>
            ) : null}
            <button
              type="button"
              aria-label={`New thread in ${group.projectName}`}
              title={`New thread in ${group.projectName}`}
              onClick={(e) => {
                e.stopPropagation();
                actions.openNewThread({
                  projectId: group.projectId,
                  focusPrompt: true,
                });
                onNavigate();
              }}
              className="flex size-5 shrink-0 cursor-pointer items-center justify-center rounded hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
            >
              <Icon name="Plus" className="size-3.5" />
            </button>
          </div>

          {!group.isFolded && (
            <div className="flex flex-col gap-0.5">
              {group.rows.map((row: GroupingRow<PluginSidebarThread>) => (
                <ThreadRow
                  key={row.thread.id}
                  row={row}
                  projects={projects}
                  provider={providerById.get(row.thread.providerId)}
                  activeThreadId={activeThreadId}
                  isCompactViewport={isCompactViewport}
                  showBranchName={showBranchName}
                  onNavigate={onNavigate}
                  actions={actions}
                  renamingThreadId={renamingThreadId}
                  setRenamingThreadId={setRenamingThreadId}
                  onBulkCascadeAction={handleBulkCascadeAction}
                />
              ))}

              <PaginationControls group={group} base={limit}
                onBudget={budget => setPageState(previous => setPageBudget(previous, group.key, budget))}
                focusFold={() => foldButtons.current.get(group.key)?.focus({ preventScroll: true })} />
            </div>
          )}
        </div>
      ))}
      </div>

      <Dialog
        open={bulkConfirm !== null}
        onOpenChange={(open) => {
          if (!open) setBulkConfirm(null);
        }}
      >
        <DialogContent
          onEscapeKeyDown={() => {
            dialogEscapeHandledRef.current = true;
            queueMicrotask(() => {
              dialogEscapeHandledRef.current = false;
            });
          }}
        >
          {bulkConfirm ? (
            <>
              <DialogHeader>
                <DialogTitle>
                  {bulkConfirm.action === "delete"
                    ? `Delete ${bulkConfirm.selectedCount} threads?`
                    : `Archive ${bulkConfirm.selectedCount} threads?`}
                </DialogTitle>
                <DialogDescription>
                  {bulkConfirm.action === "delete"
                    ? bulkConfirm.externalChildCount > 0
                      ? `This will permanently delete ${bulkConfirm.selectedCount} selected threads and ${bulkConfirm.externalChildCount} child ${bulkConfirm.externalChildCount === 1 ? "thread" : "threads"}.`
                      : `This will permanently delete ${bulkConfirm.selectedCount} selected threads.`
                    : `This will archive ${bulkConfirm.selectedCount} selected threads and ${bulkConfirm.externalChildCount} child ${bulkConfirm.externalChildCount === 1 ? "thread" : "threads"}.`}
                </DialogDescription>
              </DialogHeader>
              <DialogFooter>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setBulkConfirm(null)}
                >
                  Cancel
                </Button>
                <Button
                  type="button"
                  variant={
                    bulkConfirm.action === "delete" ? "destructive" : "default"
                  }
                  onClick={() => {
                    const current = bulkConfirm;
                    setBulkConfirm(null);
                    void executeBulkCascade(current);
                  }}
                >
                  {bulkConfirm.action === "delete"
                    ? `Delete ${bulkConfirm.selectedCount} threads`
                    : `Archive ${bulkConfirm.selectedCount} threads`}
                </Button>
              </DialogFooter>
            </>
          ) : null}
        </DialogContent>
      </Dialog>
    </ThreadSelectionProvider>
  );
}

/**
 * App-wide setting bridge; independent from the selected thread-list provider.
 */
function NavigationRailBridge() {
  const { values } = useSettings();
  const hidden = values?.hideNavigationRail === true;
  useEffect(() => { setNavigationRailBridgeValue(hidden); }, [hidden]);
  useEffect(() => () => clearNavigationRailBridge(), []);
  return null;
}

export function registerNavigationRail(app: PluginAppBuilder): void {
  if (typeof app.slots.experimental_appOverlay !== "function") return;
  app.contentScripts.register({
    id: "navigation-rail",
    mount: ({ signal }) => mountNavigationRail(signal),
  });
  app.slots.experimental_appOverlay({
    id: "navigation-rail", component: NavigationRailBridge,
  });
}

/** Forwards the nav-top-row content script's live DOM diagnostics
 *  (window.__bbNavTopDiag) to the plugin backend so it lands in a file —
 *  verification without a headless browser. Also executes one-shot
 *  self-test commands (e.g. "test_more": click the cloned "More" button
 *  and report where the menu actually rendered). */
function NavDiagBridge() {
  const rpc = useRpc<typeof rpcContract>();
  const { values } = useSettings();
  const enabled = values?.navDiag === true;
  useEffect(() => {
    if (!enabled) return;
    let last = "";
    const win = window as unknown as Record<string, unknown>;
        const dumpQueue = (cmdName: string) => {
        const box = (el: Element | null | undefined) => {
          if (!el) return null;
          const h = el as HTMLElement;
          const r = h.getBoundingClientRect();
          return { h: Math.round(r.height), y: Math.round(r.top),
            maxH: h.style?.maxHeight || "", cls: h.className?.toString?.().slice(0, 60) };
        };
        const q = document.querySelector("[data-queued-messages-scroll]");
        const section = q?.closest("section");
        win.__bbNavTopTest = {
          cmd: cmdName, ts: Date.now(), innerH: window.innerHeight, appBuild: "v6",
          sectionBox: box(section),
          sectionButtons: section ? Array.from(section.querySelectorAll("button")).slice(0, 8).map((b) => ({
            ...box(b), label: b.getAttribute("aria-label") || (b.textContent || "").trim().slice(0, 30) })) : [],
          card: box(document.querySelector("[data-app-composer]")),
          cardCount: document.querySelectorAll("[data-app-composer]").length,
          timeOrigin: Math.round(performance.timeOrigin),
          reloaded: (() => { try { return sessionStorage.getItem("__bbNavReload"); } catch { return null; } })(),
          capMounted: document.documentElement.dataset.capMounted ?? null,
          capDebug: document.documentElement.dataset.capDebug ? JSON.parse(document.documentElement.dataset.capDebug) : null,
          editorInCard: !!document.querySelector("[data-app-composer] div.overflow-y-auto:has(.ProseMirror)"),
          pmInCard: !!document.querySelector("[data-app-composer] .ProseMirror"),
          queues: Array.from(document.querySelectorAll("[data-queued-messages-scroll]")).map((el) => ({ ...box(el), inCard: !!el.closest("[data-app-composer]") })),
          frame: box(q?.closest("[data-queued-messages-scroll-frame]")),
          scroll: q ? { ...box(q), scrollH: q.scrollHeight } : null,
          editor: box(document.querySelector("div.overflow-y-auto:has(.ProseMirror)")),
          rows: q ? Array.from(q.querySelectorAll("ul > li")).map((li) => ({
            h: Math.round(li.getBoundingClientRect().height),
            kind: Object.keys((li as HTMLElement).dataset)[0] || "",
          })) : [],
          gridChildren: (() => {
            const g = document.querySelector("[data-app-composer] > div");
            return g ? Array.from(g.children).map((el) => ({ ...box(el), tag: el.tagName,
              cls: (el as HTMLElement).className?.toString?.().slice(0, 80),
              data: Object.keys((el as HTMLElement).dataset).slice(0,3).join(","),
              kids: el.children.length, disp: getComputedStyle(el).display })) : [];
          })(),
          cardChildren: (() => {
            const c = document.querySelector("[data-app-composer]");
            return c ? Array.from(c.children).map((el) => ({ ...box(el), tag: el.tagName,
              data: Object.keys((el as HTMLElement).dataset).slice(0,3).join(","),
              minH: (el as HTMLElement).style?.minHeight || "" })) : [];
          })(),
          ancestors: (() => {
            const out = [];
            let el = q?.parentElement;
            for (let i = 0; i < 5 && el; i++, el = el.parentElement) {
              const r = el.getBoundingClientRect(), cs = getComputedStyle(el);
              out.push({ tag: el.tagName, cls: el.className?.toString?.().slice(0, 70),
                h: Math.round(r.height), disp: cs.display, ov: cs.overflowY,
                data: Object.keys((el as HTMLElement).dataset).slice(0, 3).join(",") });
            }
            return out;
          })(),
        };
      };
    try {
      if (sessionStorage.getItem("__bbArm") === "1") {
        sessionStorage.removeItem("__bbArm");
        let tries = 0;
        const boot = setInterval(() => {
          const qEl = document.querySelector("[data-queued-messages-scroll]") as HTMLElement | null;
          const sec = qEl?.closest("section");
          const btn = sec?.querySelector("button") as HTMLElement | null;
          if (btn && qEl && qEl.getBoundingClientRect().height < 10) { btn.click(); clearInterval(boot); }
          else if (btn || ++tries > 30) clearInterval(boot);
        }, 500);
        setTimeout(() => {
          let n = 0;
          const arm = setInterval(() => { dumpQueue("armed_idle"); if (++n >= 400) clearInterval(arm); }, 3000);
        }, 3000);
      }
    } catch {}
    const timer = setInterval(() => {
      const diag = win.__bbNavTopDiag;
      const test = win.__bbNavTopTest;
      const report = JSON.stringify({ diag, test });
      if (report !== last) {
        last = report;
        void rpc.call("nav_top_row_diag", { report }).catch(() => {});
      }
      void rpc.call("nav_top_row_poll", {}).then(({ command }) => {
        if (command === "test_more") runMoreSelfTest(win);
        const probe = command?.match(/^probe\s+(\d+)\s+(\d+)$/);
        const textProbe = command?.match(/^dump_text\s+(.+)$/);
        if (textProbe) {
          const needle = textProbe[1].trim().toLowerCase();
          const hits = Array.from(document.querySelectorAll("button, a, [role='button'], div, span"))
            .filter((el) => el.children.length === 0 || el.tagName === "BUTTON" || el.tagName === "A")
            .filter((el) => (el.textContent || "").trim().toLowerCase().includes(needle))
            .slice(0, 6)
            .map((el) => {
              const h = el as HTMLElement, r = h.getBoundingClientRect(), p = h.parentElement;
              return { text: (el.textContent || "").trim().slice(0, 40), tag: el.tagName,
                cls: h.className?.toString?.().slice(0, 80), x: Math.round(r.x), y: Math.round(r.y),
                w: Math.round(r.width), h: Math.round(r.height),
                parentCls: p?.className?.toString?.().slice(0, 80) || "",
                parentDisp: p ? getComputedStyle(p).display + "/" + getComputedStyle(p).flexWrap : "",
                cardCls: h.closest("[class*='card'],[class*='Card'],[data-card]")?.className?.toString?.().slice(0, 80) || "" };
            });
          win.__bbNavTopTest = { cmd: command, ts: Date.now(), hits };
        }
        if (command === "arm_after_reload") {
          win.__bbNavTopTest = { cmd: command, ts: Date.now() };
          try { sessionStorage.setItem("__bbArm", "1"); } catch {}
          setTimeout(() => location.reload(), 400);
          return;
        }
        if (command === "reload_page") {
          win.__bbNavTopTest = { cmd: command, ts: Date.now() };
          try { sessionStorage.setItem("__bbNavReload", "1"); } catch {}
          setTimeout(() => location.reload(), 400);
          return;
        }

        if (command === "dump_queue") dumpQueue(command);
        if (command === "dump_arm") {
          win.__bbNavTopTest = { cmd: "dump_arm", ts: Date.now() };
          let n = 0;
          const arm = setInterval(() => {
            dumpQueue("armed_idle");
            if (++n >= 200) clearInterval(arm);
          }, 3000);
        }
        if (command === "queue_expand") {
          const qEl = document.querySelector("[data-queued-messages-scroll]");
          const sec = qEl?.closest("section");
          const cardEl = document.querySelector("[data-app-composer]");
          const secBtns = sec ? Array.from(sec.querySelectorAll("button")) : [];
          const target = (secBtns.find((b) => {
            const r = b.getBoundingClientRect(), sr = sec!.getBoundingClientRect();
            return r.top - sr.top < 60;
          }) || secBtns[secBtns.length - 1] || cardEl?.querySelector("button")) as HTMLElement | undefined;
          win.__bbNavTopTest = { cmd: "queue_expand", ts: Date.now(),
            clicked: target ? { tag: target.tagName, cls: target.className?.toString?.().slice(0, 70),
              label: target.getAttribute("aria-label") || (target.textContent || "").trim().slice(0, 30) } : null,
            btnCount: secBtns.length };
          target?.click();
          setTimeout(() => dumpQueue("queue_expand+dump"), 700);
        }
        if (probe) {
          win.__bbNavTopTest = {
            cmd: command, ts: Date.now(),
            stack: Array.from(document.elementsFromPoint(Number(probe[1]), Number(probe[2]))).slice(0, 8).map((e) => {
              const el = e as HTMLElement; const r = el.getBoundingClientRect();
              return { tag: e.tagName, cls: (el.className?.toString?.() || "").slice(0, 80),
                label: el.getAttribute?.("aria-label") || "", testid: el.getAttribute?.("data-testid") || "",
                w: Math.round(r.width), h: Math.round(r.height), plugin: el.closest?.("[data-bb-plugin]")?.getAttribute("data-bb-plugin") || "" };
            }),
          };
        }
      }).catch(() => {});
    }, 2000);
    return () => clearInterval(timer);
  }, [rpc, enabled]);
  return null;
}

function runMoreSelfTest(win: Record<string, unknown>): void {
  const host = document.querySelector(".bb-nav-top-icons");
  const buttons = host ? Array.from(host.querySelectorAll("button")) : [];
  const clone = buttons.find((b) => /more|ещё|ещe/i.test(b.getAttribute("aria-label") || "")) || buttons[buttons.length - 1];
  const result: Record<string, unknown> = { cmd: "test_more", ts: Date.now(), cloneFound: !!clone };
  if (!clone) { win.__bbNavTopTest = result; return; }
  const region = document.querySelector('[data-testid="sidebar-navigation-region"]');
  clone.click();
  setTimeout(() => {
    const menus = Array.from(document.querySelectorAll(
      '[role="menu"], [role="listbox"], [data-radix-popper-content-wrapper], [data-radix-menu-content], [data-state="open"]',
    ));
    result.menusFound = menus.length;
    result.menus = menus.slice(0, 5).map((m) => ({
      tag: m.tagName, role: m.getAttribute("role"),
      insideRegion: region?.contains(m) ?? false,
      visibility: getComputedStyle(m).visibility,
      rect: (() => { const r = m.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width) }; })(),
    }));
    win.__bbNavTopTest = result;
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  }, 400);
}

function GitHeader({ threadId }: { threadId: string }) {
  const anchor = useRef<HTMLSpanElement>(null);
  const controller = useRef<ReturnType<typeof bindGitHeader> | null>(null);
  const [snapshot, setSnapshot] = useState<GitHeaderSnapshot | null>(null);
  useEffect(() => {
    if (!anchor.current) return;
    const binding = bindGitHeader(anchor.current, setSnapshot);
    controller.current = binding;
    return () => { controller.current = null; binding.dispose(); };
  }, [threadId]);
  return <span ref={anchor} data-bb-git-header="">
    {snapshot ? <button type="button" aria-label={snapshot.label} title={snapshot.label}
      aria-expanded={snapshot.expanded} aria-controls="thread-prompt-banner-git-body"
      disabled={snapshot.disabled} onClick={() => controller.current?.toggle()}>
      <Icon name="FileDiff" className="size-3.5 shrink-0" />
      <span data-bb-git-header-summary="" className="truncate">{snapshot.summary}</span>
      <span data-bb-git-header-count="">{snapshot.count}</span>
    </button> : null}
  </span>;
}

function ActivityHeader({ threadId }: { threadId: string }) {
  const anchor = useRef<HTMLSpanElement>(null);
  const controller = useRef<ReturnType<typeof bindActivityHeader> | null>(null);
  const [snapshot, setSnapshot] = useState<ActivitySnapshot | null>(null);
  useEffect(() => {
    if (!anchor.current) return;
    const binding = bindActivityHeader(anchor.current, setSnapshot);
    controller.current = binding;
    return () => { controller.current = null; binding.dispose(); };
  }, [threadId]);
  return <span ref={anchor} data-bb-activity-header="">
    {snapshot ? <button type="button" aria-label={snapshot.label} title={snapshot.label}
      aria-expanded={snapshot.expanded} aria-controls={snapshot.controlsId}
      onClick={() => controller.current?.toggle()}>
      <Icon name="Terminal" className="size-3.5 shrink-0" />
      <span data-bb-activity-label="">Фон</span>
      <span aria-hidden="true" className="size-1.5 rounded-full bg-success" />
    </button> : null}
  </span>;
}

export default definePluginApp((app) => {
  app.contentScripts.register({ id: "sidebar-controls", mount: ({signal}) => mountSidebarControls(signal) });
  app.contentScripts.register({ id: "compact-queue", mount: ({signal}) => mountCompactQueue(signal) });
  app.contentScripts.register({ id: "composer-cap", mount: ({signal}) => mountComposerCap(signal) });
  app.contentScripts.register({ id: "nav-top-row", mount: ({signal}) => mountNavTopRow(signal) });
  app.contentScripts.register({ id: "system-theme-sync", mount: ({ signal }) => mountSystemThemeSync(signal) });
  if (typeof app.slots.experimental_appOverlay === "function") {
    app.slots.experimental_appOverlay({ id: "nav-diag", component: NavDiagBridge });
  }
  registerHeaderControl(app, { id: "changed-files", title: "Изменённые файлы", component: GitHeader });
  registerHeaderControl(app, { id: "background-activity", title: "Фоновая активность", component: ActivityHeader });
  app.slots.experimental_threadList({
    id: "collapsed",
    title: "Collapsed thread list",
    description:
      "Показывает первые N чатов проекта, раскрывает и сворачивает порциями по 10.",
    component: CollapsedThreadList,
  });
  app.slots.sidebarFooterAction({
    id: "compact-ui-settings",
    title: "Настройки Compact UI",
    icon: "ChevronsUp",
    run: ({ openSettings }) => openSettings(),
  });
  registerNavigationRail(app);
});

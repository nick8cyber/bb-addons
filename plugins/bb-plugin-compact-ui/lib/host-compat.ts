import * as sdk from "@get-bb/plugin-sdk/app";
import type { ComponentType } from "react";
import type { PluginAppBuilder } from "@get-bb/plugin-sdk/app";

/**
 * BB 0.48 still supports these public runtime hooks for existing plugins, while
 * SDK 0.6.104 omits their retired TypeScript declarations. Keep the narrow
 * compatibility boundary here: native confirmations/navigation remain host-owned.
 */
export interface SidebarRowActions {
  open(threadId: string, options?: { split?: boolean }): void;
  openNewThread(options?: { projectId?: string; focusPrompt?: boolean }): void;
  setPinned(threadId: string, pinned: boolean): Promise<void>;
  setRead(threadId: string, read: boolean): Promise<void>;
  rename(threadId: string, title: string): Promise<void>;
  archive(threadId: string): void;
  requestDelete(threadId: string): void;
}
export function useSidebarRowActions(): SidebarRowActions {
  const runtime = sdk as typeof sdk & { experimental_useSidebarThreadActions(): SidebarRowActions };
  return runtime.experimental_useSidebarThreadActions();
}
export function registerHeaderControl(app: PluginAppBuilder, registration: {
  id: string; title: string; component: ComponentType<{ threadId: string }>;
}): void {
  const slots = app.slots as typeof app.slots & {
    experimental_threadHeaderAction(value: typeof registration): void;
  };
  slots.experimental_threadHeaderAction(registration);
}

export const SIDEBAR_SDK_EXPORT_PATTERN =
  /(SidebarThread|ThreadRow|ThreadList|ThreadActions|ThreadStatus|promptMentionClipboard)/;

export type SidebarSdkExportStatus = "used" | "optional-not-used";

export interface SidebarSdkExportAuditEntry {
  readonly status: SidebarSdkExportStatus;
  readonly reason: string;
}

/**
 * Audited sidebar-related exports of `@get-bb/plugin-sdk/app` (plus host-only
 * runtime symbols used by builtin `thread-list`). Keep Node 22 strip-types
 * compatible (no enums or parameter properties) because
 * `scripts/check-upstream-thread-list.mjs` imports this file directly.
 */
export const AUDITED_SIDEBAR_SDK_EXPORTS: Readonly<Record<string, SidebarSdkExportAuditEntry>> = {
  experimental_useSidebarThreads: {
    status: "used",
    reason: "Reads sidebar threads and projects for CollapsedThreadList.",
  },
  experimental_useSidebarThreadActions: {
    status: "used",
    reason: "Invoked via useSidebarRowActions; present in runtime, omitted from SDK 0.6.104 types.",
  },
  experimental_useSidebarThreadSplit: {
    status: "used",
    reason: "Split-open drag handling and multi-thread dragThreadIds (§3.6.6).",
  },
  experimental_useThreadActions: {
    status: "used",
    reason: "Detects host thread actions availability for context menu selection (§3.6.4).",
  },
  experimental_ThreadActionsContextMenu: {
    status: "used",
    reason: "Native right-click and bulk selection context menu (§3.6.4).",
  },
  experimental_promptMentionClipboardAttributes: {
    status: "used",
    reason: "Builds clipboard HTML attributes for @thread mentions (§3.6.3).",
  },
  experimental_ThreadActionsMenu: {
    status: "optional-not-used",
    reason: "Does not accept bulkThreads; the overflow button renders its own single/bulk menu (§3.6.5).",
  },
  experimental_ThreadRowMetadata: {
    status: "optional-not-used",
    reason: "Compact UI rows remain single-line without extra metadata slots.",
  },
  experimental_ThreadStatusGlyph: {
    status: "optional-not-used",
    reason: "Compact UI renders its own IndicatorDot (§3.7).",
  },
  useSidebarThreadDraft: {
    status: "optional-not-used",
    reason: "Draft state is already represented through thread.indicator.",
  },
  useSidebarThreadDraftIds: {
    status: "optional-not-used",
    reason: "Draft state is already represented through thread.indicator.",
  },
  useSidebarThreadRowStatus: {
    status: "optional-not-used",
    reason: "Row status badges from third-party plugins are not rendered in compact rows.",
  },
  useSidebarThreadRowStatuses: {
    status: "optional-not-used",
    reason: "Row status badges from third-party plugins are not rendered in compact rows.",
  },
  useSidebarThreadShortcut: {
    status: "optional-not-used",
    reason: "Per-row keyboard shortcut hints are not rendered in compact rows.",
  },
  experimental_resolveThreadStatus: {
    status: "optional-not-used",
    reason: "Absent from SDK 0.6.104; used by builtin thread-list.",
  },
  experimental_useSidebarThreadPullRequest: {
    status: "optional-not-used",
    reason: "Absent from SDK 0.6.104; pull request badges are out of scope.",
  },
};

export function findUnauditedSidebarExports(names: Iterable<string>): string[] {
  const unaudited = new Set<string>();
  for (const name of names) {
    if (
      SIDEBAR_SDK_EXPORT_PATTERN.test(name) &&
      !Object.prototype.hasOwnProperty.call(AUDITED_SIDEBAR_SDK_EXPORTS, name)
    ) {
      unaudited.add(name);
    }
  }
  return Array.from(unaudited).sort();
}

import type { ThreadEventReader } from "../thread-events.js";

export interface GiantThreadDeps {
  sdkThreads: {
    get(args: { threadId: string }): Promise<Record<string, unknown>>;
    childSummary?(args: { threadId: string }): Promise<unknown>;
    experimental_listDescendants?(args: { threadIds: string[]; includeArchived?: boolean; includeHidden?: boolean }): Promise<unknown>;
  };
  eventReader?: ThreadEventReader;
}

export interface GiantThreadSummaryResult {
  threadId: string;
  title?: string;
  projectId?: string;
  status: string;
  eventCount: number;
  createdAt?: string;
  updatedAt?: string;
  descendantsCount: number;
  summaryMarkdown: string;
}

export async function generateGiantThreadSummary(
  threadId: string,
  deps: GiantThreadDeps,
): Promise<GiantThreadSummaryResult> {
  const thread = await deps.sdkThreads.get({ threadId });
  const title = (thread.title as string) || "Untitled Thread";
  const projectId = (thread.projectId as string) || "unknown";
  const status = (thread.status as string) || "unknown";
  if (!deps.eventReader) {
    throw new Error("Thread event count reader is unavailable (fail-closed)");
  }
  const eventCount = await deps.eventReader.getEventCount(threadId);
  const createdAt = thread.createdAt ? String(thread.createdAt) : undefined;
  const updatedAt = thread.updatedAt ? String(thread.updatedAt) : undefined;

  let descendantsCount = 0;
  try {
    if (deps.sdkThreads.experimental_listDescendants) {
      const descMap = await deps.sdkThreads.experimental_listDescendants({
        threadIds: [threadId],
        includeArchived: true,
        includeHidden: true,
      });
      if (descMap && typeof descMap === "object" && !Array.isArray(descMap)) {
        const obj = descMap as Record<string, unknown>;
        if (Array.isArray(obj.threads)) {
          const row = obj.threads.find(
            (item) => item && typeof item === "object" && (item as Record<string, unknown>).threadId === threadId,
          ) as Record<string, unknown> | undefined;
          descendantsCount = Array.isArray(row?.descendantIds) ? row.descendantIds.length : 0;
        } else if (Array.isArray(obj[threadId])) {
          descendantsCount = (obj[threadId] as unknown[]).length;
        }
      }
    }
  } catch {}

  const summaryMarkdown = `# Giant Thread Handoff Summary: ${title} (${threadId})

> [!IMPORTANT]
> **Safety Invariant**: This live coordinator thread has ${eventCount} events. Housekeeping is strictly forbidden from automatically archiving or deleting it. This summary is prepared for manual handoff by the owner.

## Thread Metadata
- **Thread ID**: \`${threadId}\`
- **Project**: \`${projectId}\`
- **Status**: \`${status}\`
- **Total Events**: ${eventCount}
- **Descendant Threads**: ${descendantsCount}
- **Created At**: ${createdAt || "N/A"}
- **Last Updated**: ${updatedAt || "N/A"}

## Context & Hand-off Instructions
This thread has accumulated over 25,000 events, causing noticeable event loop pressure on FTS and context lookups. To retire this thread safely:
1. Verify any in-progress tasks or delegations in this thread are completed.
2. Spawn a clean continuation thread using the command below.
3. Once the new thread is active, manually archive this thread: \`bb thread archive ${threadId}\`.

## Recommended Continuation Command
\`\`\`bash
bb thread spawn --project ${projectId} --title "Continuation of ${title.replace(/"/g, '\\"')}" --prompt "Continuing coordination from giant thread @thread:${threadId}. Previous state was saved; review HANDOFF.md and proceed."
\`\`\`
`;

  return {
    threadId,
    title,
    projectId,
    status,
    eventCount,
    createdAt,
    updatedAt,
    descendantsCount,
    summaryMarkdown,
  };
}

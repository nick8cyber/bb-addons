export interface SdkThreadsListArgs {
  archived?: boolean;
  includeHidden?: boolean;
  limit?: number;
  offset?: number;
  threadIds?: string[];
  parentThreadId?: string;
}

export interface SdkThreadsApiLike {
  list(args?: SdkThreadsListArgs): Promise<Array<Record<string, unknown>>>;
  get?(args: { threadId: string }): Promise<Record<string, unknown>>;
  delete?(args: { threadId: string; childThreadsConfirmed?: boolean }): Promise<unknown>;
  archive?(args: { threadId: string }): Promise<unknown>;
  experimental_listDescendants?(args: {
    threadIds: string[];
    includeArchived?: boolean;
    includeHidden?: boolean;
  }): Promise<unknown>;
}

export function yieldEventLoop(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

export function asThreadArray(value: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(value)) {
    return value.filter((v): v is Record<string, unknown> => Boolean(v) && typeof v === "object");
  }
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    for (const key of ["threads", "items", "data", "results"]) {
      if (Array.isArray(obj[key])) {
        return (obj[key] as unknown[]).filter(
          (v): v is Record<string, unknown> => Boolean(v) && typeof v === "object",
        );
      }
    }
  }
  return [];
}

export function threadIdOf(thread: Record<string, unknown>): string {
  return String(thread.id ?? thread.threadId ?? "");
}

/**
 * List all threads using offset-based pagination and yielding to the event loop
 * between pages, ensuring we do not miss old threads on large databases (>5000 threads).
 */
export async function listAllThreads(
  sdkThreads: SdkThreadsApiLike,
  options: {
    archived?: boolean;
    includeHidden?: boolean;
    pageSize?: number;
    parentThreadId?: string;
    maxThreads?: number;
  } = {},
): Promise<Array<Record<string, unknown>>> {
  const pageSize = options.pageSize ?? 500;
  const includeHidden = options.includeHidden ?? true;
  const results: Array<Record<string, unknown>> = [];
  let offset = 0;
  const MAX_PAGES = 1000;

  for (let pageIdx = 0; pageIdx < MAX_PAGES; pageIdx++) {
    const pageRaw = await sdkThreads.list({
      archived: options.archived,
      includeHidden,
      limit: pageSize,
      offset,
      parentThreadId: options.parentThreadId,
    });
    const page = asThreadArray(pageRaw);
    if (page.length === 0) break;

    // Guard against mock/server implementations that do not support offset
    // and would otherwise return the exact same items repeatedly.
    if (offset > 0 && results.length > 0) {
      const prevFirstId = threadIdOf(results[0]);
      const currentFirstId = threadIdOf(page[0]);
      if (prevFirstId && currentFirstId && prevFirstId === currentFirstId) {
        break;
      }
    }

    results.push(...page);
    if (options.maxThreads && results.length >= options.maxThreads) {
      break;
    }
    if (page.length < pageSize) {
      break;
    }

    offset += page.length;
    await yieldEventLoop();
  }

  return results;
}

export function parseDescendantsResponse(raw: unknown): Map<string, string[]> {
  const result = new Map<string, string[]>();

  // Current SDK shape: { threads: [{ threadId, descendantIds }] }.
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    if (Array.isArray(obj.threads)) {
      for (const item of obj.threads) {
        if (!item || typeof item !== "object") throw new Error("Malformed descendants response item");
        const row = item as Record<string, unknown>;
        if (
          typeof row.threadId !== "string" ||
          !Array.isArray(row.descendantIds) ||
          row.descendantIds.some((id) => typeof id !== "string")
        ) {
          throw new Error("Malformed descendants response row");
        }
        result.set(row.threadId, row.descendantIds as string[]);
      }
      return result;
    }

    // Older/test shape: Record<rootId, descendantIds[]>.
    const values = Object.values(obj);
    if (values.every((v) => Array.isArray(v) && v.every((id) => typeof id === "string"))) {
      for (const [key, value] of Object.entries(obj)) result.set(key, value as string[]);
      return result;
    }
  }

  throw new Error("Malformed descendants response");
}

export async function listThreadsByIds(
  sdkThreads: SdkThreadsApiLike,
  ids: string[],
): Promise<Map<string, Record<string, unknown>>> {
  const found = new Map<string, Record<string, unknown>>();
  for (let start = 0; start < ids.length; start += 200) {
    const chunk = ids.slice(start, start + 200);
    // `archived` is a filter, not an inclusion flag. Query both sides so live
    // descendants are visible instead of silently omitted.
    for (const archived of [true, false]) {
      const rows = asThreadArray(
        await sdkThreads.list({ threadIds: chunk, archived, includeHidden: true, limit: 200 }),
      );
      for (const row of rows) {
        const id = threadIdOf(row);
        if (id) found.set(id, row);
      }
    }
    await yieldEventLoop();
  }
  return found;
}


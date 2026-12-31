/**
 * §55.2 / §55.8 (PLUG-623, PLUG-640): rejected-start tail parsing shared by
 * the delegation watchdog (`src/watchdog.ts`) and the helper watchdog
 * (`src/helper.ts`), so both classify a rejected turn start after a clean
 * `turn/completed` the same way. `rejectedStart` (§52.4 п.5 / §59.2 п.3) is
 * shared by the quota probe and the coordinator failover.
 */

export interface TurnTailEvent {
  type: string;
  createdAt: number;
  data?: Record<string, unknown> | null;
}

export type RejectedStartVerdict =
  | { kind: "in-flight" }
  | { kind: "error"; text: string; at: number; category?: string; status?: number }
  | null;

export function eventCategory(event: TurnTailEvent): string | undefined {
  const data = event.data as {
    errorInfo?: { category?: unknown };
    error?: { errorInfo?: { category?: unknown } };
  } | null | undefined;
  const category = data?.errorInfo?.category ?? data?.error?.errorInfo?.category;
  return typeof category === "string" && category.length > 0 ? category : undefined;
}

export function eventHttpStatus(event: TurnTailEvent): number | undefined {
  const data = event.data as {
    errorInfo?: { httpStatusCode?: unknown };
    error?: { errorInfo?: { httpStatusCode?: unknown }; httpStatusCode?: unknown; status?: unknown };
    httpStatusCode?: unknown;
    statusCode?: unknown;
  } | null | undefined;
  for (const candidate of [
    data?.errorInfo?.httpStatusCode,
    data?.error?.errorInfo?.httpStatusCode,
    data?.httpStatusCode,
    data?.error?.httpStatusCode,
    data?.statusCode,
    data?.error?.status,
  ]) {
    if (typeof candidate === "number" && Number.isInteger(candidate) && candidate >= 100 && candidate <= 599) {
      return candidate;
    }
  }
  return undefined;
}

export const isThreadCommandFailed = (event: TurnTailEvent): boolean =>
  event.type === "system/error" &&
  (event.data as { code?: unknown } | null | undefined)?.code === "thread_command_failed";

export const requestIdOf = (event: TurnTailEvent): string => {
  const id = (event.data as { requestId?: unknown } | null | undefined)?.requestId;
  return typeof id === "string" ? id : "";
};

/**
 * §55.2 пп. 3–4: inspect events newer than the latest `turn/completed` (`POST`),
 * ordered newest first (`order: "desc"`).
 */
export function rejectedStartVerdict(
  post: readonly TurnTailEvent[],
): RejectedStartVerdict {
  const rejectedIdx = post.findIndex(
    (ev, idx) =>
      ev.type === "client/turn/rejected" &&
      post.slice(0, idx).some(isThreadCommandFailed),
  );
  if (rejectedIdx === -1) return null;
  const rejected = post[rejectedIdx]!;
  const newerPost = post.slice(0, rejectedIdx);
  const rejRequestId = requestIdOf(rejected);
  const inFlight = newerPost.some((ev, idx) => {
    if (ev.type !== "client/turn/requested") return false;
    const reqId = requestIdOf(ev);
    if (reqId === rejRequestId) return false;
    const rejectedAfter = newerPost.slice(0, idx).some(
      (newer) =>
        newer.type === "client/turn/rejected" &&
        (reqId.length === 0 || requestIdOf(newer) === reqId),
    );
    return !rejectedAfter;
  });
  if (inFlight) return { kind: "in-flight" };
  const pairedError = newerPost.find(isThreadCommandFailed)!;
  const rejData = (rejected.data ?? {}) as Record<string, unknown>;
  const errData = (pairedError.data ?? {}) as Record<string, unknown>;
  const rejMsg =
    typeof rejData.message === "string" && rejData.message.length > 0
      ? rejData.message
      : "";
  const sysDetail =
    typeof errData.detail === "string" && errData.detail.length > 0
      ? errData.detail
      : "";
  const text =
    rejMsg && sysDetail && sysDetail !== rejMsg
      ? `${rejMsg}: ${sysDetail}`
      : rejMsg || sysDetail || "client/turn/rejected";
  let category: string | undefined;
  let status: number | undefined;
  for (const ev of post) {
    if (ev.type !== "provider/error") continue;
    const evCategory = eventCategory(ev);
    if (evCategory && !category) category = evCategory;
    const evStatus = eventHttpStatus(ev);
    if (evStatus !== undefined && status === undefined) status = evStatus;
    if (category && status !== undefined) break;
  }
  if (status === undefined) status = eventHttpStatus(rejected);
  if (
    !category &&
    (rejData.reason === "rate_limited" || rejData.reason === "rate-limit")
  ) {
    category = "rate-limit";
  }
  return {
    kind: "error",
    text,
    at: rejected.createdAt,
    ...(category ? { category } : {}),
    ...(status !== undefined ? { status } : {}),
  };
}

/** §52.4 п.5 / §59.2 п.3: a rejected start is not a turn, `turnTailVerdict`
 * skips it. */
export function rejectedStart(
  events: readonly TurnTailEvent[],
): { text: string; at: number; category?: string; status?: number } | null {
  for (const ev of events) {
    if (ev.type === "turn/started") return null;
    if (ev.type !== "client/turn/rejected") continue;
    const data = (ev.data ?? {}) as Record<string, unknown>;
    const category = (data.errorInfo as { category?: unknown } | undefined)?.category;
    const status = eventHttpStatus(ev);
    return {
      text: [data.message, data.reason]
        .filter((s): s is string => typeof s === "string" && s.length > 0)
        .join(": ") || "client/turn/rejected",
      at: ev.createdAt,
      ...(typeof category === "string" ? { category } : {}),
      ...(status !== undefined ? { status } : {}),
    };
  }
  return null;
}

import { listAllThreads, threadIdOf, yieldEventLoop, type SdkThreadsApiLike } from "./thread-utils.js";

export const BLOCKED_BY_RETAINED_DEPENDENT = "Blocked by retained dependent thread";
export const DEPENDENCY_CYCLE_REASON = "Dependency cycle";

export const UPSTREAM_REFERENCE_FIELDS = [
  "parentThreadId",
  "sourceThreadId",
  "lifecycleOwnerThreadId",
] as const;

export function isDeletedThreadRow(thread: Record<string, unknown>): boolean {
  return thread.deletedAt != null && thread.deletedAt !== "" && thread.deletedAt !== false;
}

export function isArchivedThreadRow(thread: Record<string, unknown>): boolean {
  return thread.archivedAt != null && thread.archivedAt !== "" && thread.archivedAt !== false;
}

/**
 * Extracts distinct non-empty upstream thread references (`parentThreadId`,
 * `sourceThreadId`, `lifecycleOwnerThreadId`), excluding self-references (§6.1).
 */
export function getUpstreamRefIds(thread: Record<string, unknown>): string[] {
  const selfId = threadIdOf(thread);
  const refs = new Set<string>();
  for (const field of UPSTREAM_REFERENCE_FIELDS) {
    const value = thread[field];
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed.length > 0 && trimmed !== selfId) {
        refs.add(trimmed);
      }
    }
  }
  return Array.from(refs);
}

/**
 * Parses `archivedAt` into a numeric millisecond timestamp for deterministic
 * bottom-up ordering (`archivedAt` ascending, tie-break by `id` ascending).
 * Missing or invalid timestamps sort after valid ones.
 */
export function archivedAtSortKey(thread: Record<string, unknown>): number {
  const raw = thread.archivedAt;
  if (typeof raw === "number") {
    return Number.isFinite(raw) ? raw : Number.POSITIVE_INFINITY;
  }
  if (typeof raw === "string" && raw.length > 0) {
    const ms = new Date(raw).getTime();
    return Number.isFinite(ms) ? ms : Number.POSITIVE_INFINITY;
  }
  return Number.POSITIVE_INFINITY;
}

/**
 * Lists all non-deleted threads (both archived and live, including hidden)
 * with full pagination, deduplicated by thread ID.
 */
export async function listAllNonDeletedThreads(
  sdkThreads: SdkThreadsApiLike,
): Promise<Array<Record<string, unknown>>> {
  const archivedRows = await listAllThreads(sdkThreads, { archived: true, includeHidden: true });
  await yieldEventLoop();
  const liveRows = await listAllThreads(sdkThreads, { archived: false, includeHidden: true });

  const byId = new Map<string, Record<string, unknown>>();
  for (const row of archivedRows) {
    const id = threadIdOf(row);
    if (!id || isDeletedThreadRow(row)) continue;
    byId.set(id, row);
  }
  for (const row of liveRows) {
    const id = threadIdOf(row);
    if (!id || isDeletedThreadRow(row)) continue;
    if (!byId.has(id)) {
      byId.set(id, row);
    }
  }
  return Array.from(byId.values());
}

/**
 * Identifies candidate roots among archived threads (§6.1):
 * an archived thread is an internal node iff at least one of its upstream
 * references (`parentThreadId`, `sourceThreadId`, `lifecycleOwnerThreadId`)
 * points into `archivedIdSet`. Otherwise it is an independent candidate root
 * (including archived threads whose `lifecycleOwnerThreadId` is a live thread).
 */
export function findCandidateRoots(
  archivedThreads: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  const archivedIdSet = new Set<string>();
  for (const thread of archivedThreads) {
    const id = threadIdOf(thread);
    if (id && !isDeletedThreadRow(thread) && isArchivedThreadRow(thread)) {
      archivedIdSet.add(id);
    }
  }

  const seen = new Set<string>();
  const roots: Array<Record<string, unknown>> = [];
  for (const thread of archivedThreads) {
    const id = threadIdOf(thread);
    if (!id || seen.has(id) || !archivedIdSet.has(id)) continue;
    seen.add(id);

    const refs = getUpstreamRefIds(thread);
    const hasArchivedUpstream = refs.some((refId) => archivedIdSet.has(refId));
    if (!hasArchivedUpstream) {
      roots.push(thread);
    }
  }
  return roots;
}

export interface ThreadDependencyGraph {
  /** All non-deleted archived threads keyed by threadId. */
  archivedNodes: Map<string, Record<string, unknown>>;
  /** All non-deleted live threads keyed by threadId. */
  liveNodes: Map<string, Record<string, unknown>>;
  /** Candidate root IDs returned by `findCandidateRoots`. */
  rootIds: Set<string>;
  /** For archived U: archived threads V referencing U (V -> U). */
  archivedDependents: Map<string, Set<string>>;
  /** For archived V: archived threads U referenced by V (V -> U). */
  archivedUpstream: Map<string, Set<string>>;
  /** For archived U: live (non-archived) threads V referencing U (V -> U). */
  liveDependents: Map<string, Set<string>>;
  /** Archived threads belonging to a directed cycle (SCC size >= 2). */
  inCycle: Set<string>;
  /**
   * Archived threads not themselves in a cycle, but referenced (directly or
   * transitively) by a cycle in `inCycle`.
   */
  blockedByCycle: Set<string>;
}

/**
 * Iterative Tarjan strongly connected components algorithm over the archived
 * dependency subgraph (`V -> U`). Since self-loops are excluded, any SCC with
 * size >= 2 consists exclusively of cycle nodes.
 */
function findCycleNodeIds(
  archivedIds: string[],
  archivedUpstream: Map<string, Set<string>>,
): Set<string> {
  const indexMap = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const tarjanStack: string[] = [];
  const inCycle = new Set<string>();
  let currentIndex = 0;

  interface Frame {
    node: string;
    neighbors: string[];
    nextIdx: number;
  }

  for (const startId of archivedIds) {
    if (indexMap.has(startId)) continue;

    const callStack: Frame[] = [
      {
        node: startId,
        neighbors: Array.from(archivedUpstream.get(startId) ?? []),
        nextIdx: 0,
      },
    ];
    indexMap.set(startId, currentIndex);
    lowlink.set(startId, currentIndex);
    currentIndex++;
    tarjanStack.push(startId);
    onStack.add(startId);

    while (callStack.length > 0) {
      const frame = callStack[callStack.length - 1];
      if (frame.nextIdx < frame.neighbors.length) {
        const next = frame.neighbors[frame.nextIdx++];
        if (!indexMap.has(next)) {
          indexMap.set(next, currentIndex);
          lowlink.set(next, currentIndex);
          currentIndex++;
          tarjanStack.push(next);
          onStack.add(next);
          callStack.push({
            node: next,
            neighbors: Array.from(archivedUpstream.get(next) ?? []),
            nextIdx: 0,
          });
        } else if (onStack.has(next)) {
          lowlink.set(frame.node, Math.min(lowlink.get(frame.node)!, indexMap.get(next)!));
        }
      } else {
        callStack.pop();
        const node = frame.node;
        if (callStack.length > 0) {
          const parent = callStack[callStack.length - 1].node;
          lowlink.set(parent, Math.min(lowlink.get(parent)!, lowlink.get(node)!));
        }
        if (lowlink.get(node) === indexMap.get(node)) {
          const scc: string[] = [];
          while (true) {
            const member = tarjanStack.pop()!;
            onStack.delete(member);
            scc.push(member);
            if (member === node) break;
          }
          if (scc.length >= 2) {
            for (const member of scc) inCycle.add(member);
          }
        }
      }
    }
  }

  return inCycle;
}

/**
 * Builds the unified dependency graph across all non-deleted threads (live and
 * archived) using `parentThreadId`, `sourceThreadId`, and `lifecycleOwnerThreadId`.
 */
export function buildThreadGraph(
  allThreads: Array<Record<string, unknown>>,
): ThreadDependencyGraph {
  const archivedNodes = new Map<string, Record<string, unknown>>();
  const liveNodes = new Map<string, Record<string, unknown>>();

  for (const thread of allThreads) {
    const id = threadIdOf(thread);
    if (!id || isDeletedThreadRow(thread)) continue;
    if (isArchivedThreadRow(thread)) {
      if (!archivedNodes.has(id)) archivedNodes.set(id, thread);
    } else {
      if (!liveNodes.has(id) && !archivedNodes.has(id)) liveNodes.set(id, thread);
    }
  }

  const archivedList = Array.from(archivedNodes.values());
  const rootIds = new Set(findCandidateRoots(archivedList).map(threadIdOf).filter(Boolean));

  const archivedDependents = new Map<string, Set<string>>();
  const archivedUpstream = new Map<string, Set<string>>();
  const liveDependents = new Map<string, Set<string>>();

  for (const id of archivedNodes.keys()) {
    archivedDependents.set(id, new Set());
    archivedUpstream.set(id, new Set());
    liveDependents.set(id, new Set());
  }

  // Edges V -> U for archived V
  for (const [vId, vThread] of archivedNodes) {
    for (const uId of getUpstreamRefIds(vThread)) {
      if (archivedNodes.has(uId)) {
        archivedUpstream.get(vId)!.add(uId);
        archivedDependents.get(uId)!.add(vId);
      }
    }
  }

  // Edges V -> U for live V referencing archived U
  for (const [vId, vThread] of liveNodes) {
    for (const uId of getUpstreamRefIds(vThread)) {
      if (archivedNodes.has(uId)) {
        liveDependents.get(uId)!.add(vId);
      }
    }
  }

  const archivedIds = Array.from(archivedNodes.keys());
  const inCycle = findCycleNodeIds(archivedIds, archivedUpstream);

  // Any non-cycle archived node reachable upstream from a cycle node is blocked by that cycle.
  const blockedByCycle = new Set<string>();
  const queue = Array.from(inCycle);
  const visited = new Set<string>(inCycle);
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const up of archivedUpstream.get(cur) ?? []) {
      if (visited.has(up)) continue;
      visited.add(up);
      if (!inCycle.has(up)) {
        blockedByCycle.add(up);
      }
      queue.push(up);
    }
  }

  return {
    archivedNodes,
    liveNodes,
    rootIds,
    archivedDependents,
    archivedUpstream,
    liveDependents,
    inCycle,
    blockedByCycle,
  };
}

interface HeapItem {
  id: string;
  sortKey: number;
}

function compareHeapItems(a: HeapItem, b: HeapItem): number {
  if (a.sortKey !== b.sortKey) return a.sortKey - b.sortKey;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

class ReadyMinHeap {
  private items: HeapItem[] = [];

  public get size(): number {
    return this.items.length;
  }

  public push(item: HeapItem): void {
    this.items.push(item);
    let idx = this.items.length - 1;
    while (idx > 0) {
      const parent = (idx - 1) >> 1;
      if (compareHeapItems(this.items[idx], this.items[parent]) >= 0) break;
      [this.items[idx], this.items[parent]] = [this.items[parent], this.items[idx]];
      idx = parent;
    }
  }

  public pop(): HeapItem | undefined {
    if (this.items.length === 0) return undefined;
    const top = this.items[0];
    const last = this.items.pop()!;
    if (this.items.length > 0) {
      this.items[0] = last;
      let idx = 0;
      const len = this.items.length;
      while (true) {
        const left = idx * 2 + 1;
        const right = left + 1;
        let smallest = idx;
        if (left < len && compareHeapItems(this.items[left], this.items[smallest]) < 0) {
          smallest = left;
        }
        if (right < len && compareHeapItems(this.items[right], this.items[smallest]) < 0) {
          smallest = right;
        }
        if (smallest === idx) break;
        [this.items[idx], this.items[smallest]] = [this.items[smallest], this.items[idx]];
        idx = smallest;
      }
    }
    return top;
  }
}

export interface BottomUpVisitContext {
  threadId: string;
  thread: Record<string, unknown>;
  inCycle: boolean;
  hasRetainedDependent: boolean;
  excludedNonRoot: boolean;
}

export type BottomUpVisitOutcome = "removed" | "retained" | "stop";

/**
 * Traverses all archived nodes strictly bottom-up (from leaves to roots).
 * A node becomes ready once every archived thread depending on it has been
 * resolved. Ready nodes are ordered by `archivedAt` ascending, tie-breaking by
 * `threadId` ascending (§6.1).
 *
 * Cycle nodes (`inCycle`) and nodes referenced by cycles (`blockedByCycle`) are
 * never eligible for removal and are visited after the acyclic frontier in
 * deterministic `(archivedAt, id)` order.
 */
export async function traverseArchivedGraphBottomUp(
  graph: ThreadDependencyGraph,
  visit: (ctx: BottomUpVisitContext) => Promise<BottomUpVisitOutcome> | BottomUpVisitOutcome,
): Promise<void> {
  const remainingDependents = new Map<string, number>();
  const retainedArchivedDependent = new Set<string>();
  const ready = new ReadyMinHeap();
  const visited = new Set<string>();

  for (const [id, thread] of graph.archivedNodes) {
    const depCount = graph.archivedDependents.get(id)?.size ?? 0;
    remainingDependents.set(id, depCount);
    if (depCount === 0) {
      ready.push({ id, sortKey: archivedAtSortKey(thread) });
    }
  }

  while (ready.size > 0) {
    const item = ready.pop()!;
    const id = item.id;
    const thread = graph.archivedNodes.get(id)!;
    visited.add(id);

    const hasLiveDep = (graph.liveDependents.get(id)?.size ?? 0) > 0;
    const hasRetainedArchivedDep = retainedArchivedDependent.has(id);
    const hasArchivedUp = (graph.archivedUpstream.get(id)?.size ?? 0) > 0;
    const excludedNonRoot = !hasArchivedUp && !graph.rootIds.has(id);

    const outcome = await visit({
      threadId: id,
      thread,
      inCycle: false,
      hasRetainedDependent: hasLiveDep || hasRetainedArchivedDep,
      excludedNonRoot,
    });

    if (outcome === "stop") {
      return;
    }

    for (const upId of graph.archivedUpstream.get(id) ?? []) {
      if (outcome === "retained") {
        retainedArchivedDependent.add(upId);
      }
      const nextCount = (remainingDependents.get(upId) ?? 0) - 1;
      remainingDependents.set(upId, nextCount);
      if (nextCount === 0) {
        ready.push({ id: upId, sortKey: archivedAtSortKey(graph.archivedNodes.get(upId)!) });
      }
    }
  }

  // Remaining unvisited nodes are either in a cycle or upstream of a cycle.
  const remaining: HeapItem[] = [];
  for (const [id, thread] of graph.archivedNodes) {
    if (!visited.has(id)) {
      remaining.push({ id, sortKey: archivedAtSortKey(thread) });
    }
  }
  remaining.sort(compareHeapItems);

  for (const item of remaining) {
    const id = item.id;
    const thread = graph.archivedNodes.get(id)!;
    const isCycleNode = graph.inCycle.has(id);
    const outcome = await visit({
      threadId: id,
      thread,
      inCycle: isCycleNode,
      hasRetainedDependent: !isCycleNode,
      excludedNonRoot: false,
    });
    if (outcome === "stop") {
      return;
    }
  }
}

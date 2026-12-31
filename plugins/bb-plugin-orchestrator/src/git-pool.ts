/**
 * §62.6 (PLUG-554, ADR-0108): bounded concurrency pool for read-only git
 * commands and order-preserving parallel mapping.
 *
 * Slots are acquired only around a single leaf command; outer tasks that
 * coordinate or await other work never hold a pool slot, so nested tasks
 * cannot deadlock.
 */

export interface GitPool {
  readonly limit: number;
  run<T>(fn: () => Promise<T>): Promise<T>;
  active(): number;
  pending(): number;
}

export function createGitPool(limit: number): GitPool {
  const max = Math.max(1, Math.floor(limit));
  let running = 0;
  const waiters: Array<() => void> = [];

  const acquire = (): Promise<void> => {
    if (running < max) {
      running += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      waiters.push(() => {
        running += 1;
        resolve();
      });
    });
  };

  const release = (): void => {
    running -= 1;
    const next = waiters.shift();
    if (next) next();
  };

  return {
    limit: max,
    async run<T>(fn: () => Promise<T>): Promise<T> {
      await acquire();
      try {
        return await fn();
      } finally {
        release();
      }
    },
    active: () => running,
    pending: () => waiters.length,
  };
}

/**
 * §62.6 п.5: evaluate `items` with at most `concurrency` workers in flight
 * and return results in the original input order. On error, no new items are
 * started, every already-started task settles to completion, and the error
 * with the smallest input index is thrown.
 */
export async function mapOrdered<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.floor(concurrency));
  const results = new Array<R>(items.length);
  const errors = new Map<number, unknown>();
  let nextIndex = 0;
  let stopped = false;

  const worker = async (): Promise<void> => {
    while (!stopped) {
      const idx = nextIndex++;
      if (idx >= items.length) return;
      try {
        results[idx] = await fn(items[idx]!, idx);
      } catch (err) {
        stopped = true;
        errors.set(idx, err);
        return;
      }
    }
  };

  const workerCount = Math.min(limit, items.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  if (errors.size > 0) {
    let firstIdx = Infinity;
    for (const idx of errors.keys()) {
      if (idx < firstIdx) firstIdx = idx;
    }
    throw errors.get(firstIdx);
  }
  return results;
}

/**
 * orchestrator §60.9 (r34.92, PLUG-565): while `takeover` moves a
 * coordinator's work, nothing the plugin sends may wake the old thread —
 * otherwise the withdrawn agent runs next to its successor.
 *
 * Every `threads.send`, `threads.compact` and `bb thread tell` of the plugin
 * goes through one instance of this module: it counts the sends already on
 * their way and refuses new ones to a held thread. The state lives in memory
 * and disappears with the process.
 */
import type { BbCli } from "./bb-cli.js";

export const DELIVERY_HELD_CODE = "delivery-held";

/** The thread is held; nothing was sent. Never a sign that it is gone. */
export class DeliveryHeldError extends Error {
  readonly code = DELIVERY_HELD_CODE;
  readonly threadId: string;

  constructor(threadId: string) {
    super(`delivery held: ${threadId} is being taken over`);
    this.name = "DeliveryHeldError";
    this.threadId = threadId;
  }
}

export interface CoordinatorHold {
  /** Refuse new sends from now on; `false` — already held by somebody else. */
  holdDeliveries(threadId: string): boolean;
  releaseDeliveries(threadId: string): void;
  deliveriesHeld(threadId: string): boolean;
  /** Runs one send: refused while held, counted while on its way. */
  trackSend<R>(threadId: string, send: () => Promise<R>): Promise<R>;
  /** Sends to the thread that have started and not finished. */
  inFlight(threadId: string): number;
  /** Resolves once no send to the thread is on its way. */
  settled(threadId: string): Promise<void>;
}

export function createCoordinatorHold(
  log?: () => { info?(msg: string): void } | undefined,
): CoordinatorHold {
  const held = new Set<string>();
  const sends = new Map<string, number>();
  const waiters = new Map<string, Array<() => void>>();

  const finish = (threadId: string): void => {
    const left = (sends.get(threadId) ?? 1) - 1;
    if (left > 0) {
      sends.set(threadId, left);
      return;
    }
    sends.delete(threadId);
    const waiting = waiters.get(threadId) ?? [];
    waiters.delete(threadId);
    for (const wake of waiting) wake();
  };

  return {
    holdDeliveries(threadId) {
      if (held.has(threadId)) return false;
      held.add(threadId);
      return true;
    },
    releaseDeliveries: (threadId) => void held.delete(threadId),
    deliveriesHeld: (threadId) => held.has(threadId),
    async trackSend(threadId, send) {
      if (held.has(threadId)) {
        log?.()?.info?.(`orchestrator: delivery held: ${threadId}`);
        throw new DeliveryHeldError(threadId);
      }
      sends.set(threadId, (sends.get(threadId) ?? 0) + 1);
      try {
        return await send();
      } finally {
        finish(threadId);
      }
    },
    inFlight: (threadId) => sends.get(threadId) ?? 0,
    settled: (threadId) =>
      sends.has(threadId)
        ? new Promise((resolve) => {
            waiters.set(threadId, [...(waiters.get(threadId) ?? []), resolve]);
          })
        : Promise.resolve(),
  };
}

/** §60.9 п.1: `bb thread tell <id> …` obeys the hold with a non-zero code. */
export function holdBbCli(cli: BbCli, hold: CoordinatorHold): BbCli {
  return {
    run: async (args, opts) => {
      const target = args[0] === "thread" && args[1] === "tell" ? args[2] : undefined;
      if (!target) return cli.run(args, opts);
      try {
        return await hold.trackSend(target, () => cli.run(args, opts));
      } catch (e) {
        if (!(e instanceof DeliveryHeldError)) throw e;
        return { exitCode: 1, stdout: "", stderr: e.message };
      }
    },
  };
}

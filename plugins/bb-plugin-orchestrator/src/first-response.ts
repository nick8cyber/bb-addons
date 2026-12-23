/**
 * §5.1 / §19.1 (PLUG-552): the first-response window shared by the
 * delegation watchdog (`src/watchdog.ts`) and the helper watchdog
 * (`src/helper.ts`) — one list of response events and one threshold
 * cascade, so the two never drift apart again.
 */

import { findRoute, type Policy } from "./policy.js";

/** §5.1: the window when neither the route nor the policy sets one. */
export const DEFAULT_FIRST_RESPONSE_SECONDS = 90;

/**
 * §5.1 response events: `item/started` (except `userMessage`),
 * `item/completed`, text and reasoning deltas, `item/toolCall/progress`,
 * `item/commandExecution/outputDelta` — plus the sibling output deltas that
 * prove the executor is producing output. `item/started`/`item/completed`
 * are handled separately (`isResponseEvent`) to drop `userMessage` items.
 */
export const RESPONSE_EVENT_TYPES: ReadonlySet<string> = new Set([
  "item/agentMessage/delta",
  "item/plan/delta",
  "item/reasoning/textDelta",
  "item/reasoning/summaryTextDelta",
  "item/toolCall/progress",
  "item/mcpToolCall/progress",
  "item/commandExecution/outputDelta",
  "item/fileChange/outputDelta",
  "item/backgroundTask/progress",
  "item/backgroundTask/completed",
  "item/delegation/progress",
  "item/delegation/completed",
]);

/** §5.1: does this journal event prove the agent answered? */
export function isResponseEvent(ev: { type: string; data?: unknown }): boolean {
  if (ev.type === "item/started" || ev.type === "item/completed") {
    const data = (ev.data ?? {}) as { item?: { type?: unknown } };
    return data.item?.type !== "userMessage";
  }
  return RESPONSE_EVENT_TYPES.has(ev.type);
}

/**
 * §2 rule 4 / §17.2 / §19.1: the first-response window in seconds.
 *
 * 1. the route's own `firstResponseSeconds`;
 * 2. with `providerCascade` — the window of ANY policy route on the same
 *    provider that sets one, then `firstResponseSecondsByProvider[provider]`;
 * 3. the policy's `firstResponseSeconds`;
 * 4. `DEFAULT_FIRST_RESPONSE_SECONDS`.
 *
 * The delegation watchdog enables the provider cascade only for a
 * `--preset` one-off route (`preset:*`, absent from `policy.routes`); the
 * helper watchdog enables it for every helper whose route is still present
 * in the policy (§19.1, PLUG-552). When a helper's route is no longer in
 * the policy (so its provider cannot be resolved from the policy), the
 * cascade falls back to `policy.firstResponseSeconds`, then 90 s.
 */
export function firstResponseWindowSeconds(
  policy: Policy | null,
  target: {
    route: string | null | undefined;
    provider?: string | null;
    providerCascade: boolean;
  },
): number {
  const matched = target.route ? findRoute(policy, target.route) : undefined;
  if (matched?.firstResponseSeconds !== undefined) {
    return matched.firstResponseSeconds;
  }
  const provider = target.provider ?? matched?.provider ?? undefined;
  if (policy && target.providerCascade && provider) {
    const routeWindow = Object.values(policy.routes).find(
      (r) => r.provider === provider && r.firstResponseSeconds !== undefined,
    )?.firstResponseSeconds;
    if (routeWindow !== undefined) return routeWindow;
    const byProvider = policy.firstResponseSecondsByProvider?.[provider];
    if (byProvider !== undefined) return byProvider;
  }
  return policy?.firstResponseSeconds ?? DEFAULT_FIRST_RESPONSE_SECONDS;
}

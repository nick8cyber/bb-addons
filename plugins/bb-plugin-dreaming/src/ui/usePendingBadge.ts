import { experimental_useRpcQuery, type ExperimentalBadge } from "@get-bb/plugin-sdk/app";
import { dreamingRpc } from "../rpc.js";
import { buildBadgeFromPendingCount } from "./helpers.js";

/**
 * Navigation panel badge hook (§14.1 p.1):
 * reads `pendingCount` via `experimental_useRpcQuery` (tag `dreaming:proposals`)
 * and returns a badge strictly when `pending > 0` (`auto_applied` never counts).
 */
export function usePendingBadge(): ExperimentalBadge | null {
  const { data } = experimental_useRpcQuery({
    contract: dreamingRpc,
    method: "pendingCount",
    input: null,
  });
  return buildBadgeFromPendingCount(data);
}

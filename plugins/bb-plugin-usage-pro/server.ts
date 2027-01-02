import type { BbPluginApi } from "@get-bb/plugin-sdk";
import providerUsagePlugin from "./dist/provider-usage-base.js";
import { registerCreditRetry } from "./credit-retry";
import { registerClaudeKey } from "./claude-key";
import {
  wrapGetUsageWithFastCache,
  type GetUsageHandler,
} from "./usage-fast-cache";

export { providerUsageRpcContract } from "./dist/provider-usage-base.js";
export { claudeKeyContract } from "./claude-key";

export function createUsageFastCacheProxy(bb: BbPluginApi): BbPluginApi {
  let proxiedRpc: BbPluginApi["rpc"] | undefined;
  return new Proxy(bb, {
    get(target, prop) {
      if (prop === "rpc") {
        if (!proxiedRpc) {
          const baseRpc = target.rpc;
          proxiedRpc = new Proxy(baseRpc, {
            get(rpcTarget, rpcProp) {
              if (rpcProp === "register") {
                return ((contract: unknown, handlers: unknown, ...rest: unknown[]) => {
                  let nextHandlers = handlers;
                  if (
                    handlers !== null &&
                    typeof handlers === "object" &&
                    "getUsage" in handlers &&
                    typeof (handlers as Record<string, unknown>).getUsage === "function"
                  ) {
                    const baseGetUsage = (handlers as Record<string, unknown>)
                      .getUsage as GetUsageHandler;
                    nextHandlers = {
                      ...(handlers as Record<string, unknown>),
                      getUsage: wrapGetUsageWithFastCache(baseGetUsage, {
                        storageKv: target.storage?.kv,
                        log: target.log,
                      }),
                    };
                  }
                  return Reflect.apply(
                    rpcTarget.register as (...args: unknown[]) => unknown,
                    rpcTarget,
                    [contract, nextHandlers, ...rest],
                  );
                }) as BbPluginApi["rpc"]["register"];
              }
              const value = Reflect.get(rpcTarget, rpcProp, rpcTarget);
              return typeof value === "function" ? value.bind(rpcTarget) : value;
            },
          });
        }
        return proxiedRpc;
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

export default async function plugin(bb: BbPluginApi) {
  await providerUsagePlugin(createUsageFastCacheProxy(bb));
  registerCreditRetry(bb);
  registerClaudeKey(bb);
}

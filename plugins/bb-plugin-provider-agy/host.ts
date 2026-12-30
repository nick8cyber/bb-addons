/**
 * The plugin's single `bb.host` artifact. It exports the provider bridge the
 * daemon's bridge bootstrap imports and drives in its own process, the
 * default export with the host RPC (provider-agy-acp §13.5, §13.10) that a
 * separate worker process serves, plus the two static context-recovery prompt
 * templates re-exported for test harnesses (`contextRecoveryHint`,
 * `HANDOFF_FILES_HINT`). Each process takes its own export; they share only
 * the files in `bridge-data`.
 *
 * Transport switch: the ACP wrapper (generic `agy acp` bridge + proprietary
 * pool/recovery layer) is the default; `AGY_TRANSPORT=stream-json` pins the
 * previous stream-json bridge for one release as a no-deploy rollback.
 */
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { agyHostContract } from "./src/account-status-contract.js";
import {
  readHostAccountStatus,
  resolveBridgeDataDir,
  selectAccount,
  skipPreserveWait,
} from "./src/account-status-host.js";
import { experimental_providerBridge as acpBridge } from "./src/acp-wrapper.js";
import { experimental_providerBridge as streamJsonBridge } from "./src/provider-bridge.js";

export const experimental_providerBridge =
  process.env.AGY_TRANSPORT === "stream-json" ? streamJsonBridge : acpBridge;

export { contextRecoveryHint, HANDOFF_FILES_HINT } from "./src/recovery.js";

export default experimental_defineHostEntry({
  contract: agyHostContract,
  handlers: {
    // Reads only: no ledger write, no probe, no child process.
    accountStatus: (input, context) =>
      readHostAccountStatus({
        bridgeDataDir: resolveBridgeDataDir(
          context.experimental_paths.dataDir,
          process.env,
        ),
        ...input,
      }),
    // The two writers touch thread-accounts-state.json and nothing else.
    selectAccount: (input, context) =>
      selectAccount({
        bridgeDataDir: resolveBridgeDataDir(
          context.experimental_paths.dataDir,
          process.env,
        ),
        ...input,
      }),
    skipPreserveWait: (input, context) =>
      skipPreserveWait({
        bridgeDataDir: resolveBridgeDataDir(
          context.experimental_paths.dataDir,
          process.env,
        ),
        ...input,
      }),
  },
});

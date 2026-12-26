/**
 * Minimum Node for the operator scripts and the account pool: `node:sqlite`
 * and type stripping without a flag (install-lib.mjs imports `src/*.ts`).
 * Plain .mjs with no `.ts` imports, so it loads on any Node and answers with
 * the minimum version instead of ERR_UNKNOWN_FILE_EXTENSION. Kept in step
 * with `engines.node`, POOL_MIN_NODE in src/pool-files.ts and the ACP shim.
 */
import { basename } from "node:path";

export const POOL_MIN_NODE = ">= 22.18.0 (22.x) or >= 23.6.0";

export function poolNodeVersionMessage(version = process.version) {
  return `account pool requires Node ${POOL_MIN_NODE} (node:sqlite and type stripping without a flag); running ${version}`;
}

/** `version` is `process.versions.node` ("22.18.0"). */
export function poolNodeSupported(version = process.versions.node) {
  const [major, minor] = String(version).split(".").map((part) => Number.parseInt(part, 10));
  if (!Number.isInteger(major) || !Number.isInteger(minor)) return false;
  if (major === 22) return minor >= 18;
  if (major === 23) return minor >= 6;
  return major > 23;
}

/** Exit 1 with the minimum version when this Node cannot run the scripts. */
export function requirePoolNode() {
  if (poolNodeSupported()) return;
  const script = basename(process.argv[1] ?? "script", ".mjs");
  console.error(`${script}: ${poolNodeVersionMessage()}`);
  process.exit(1);
}

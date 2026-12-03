import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import type { T } from "./i18n/index.js";
import { EMPTY_TREE_SHA } from "./scan.js";
import type { DelegationRow, DelegationStore } from "./store.js";
import { attachReleaseRepoBinding, type RouteTrustLevel } from "./zero-leak-gate.js";

/** Rebuild the neutral prompt from the same durable input at every launch. */
export function readReleaseAuditInput(
  store: DelegationStore,
  row: DelegationRow,
  t: T,
  trust?: RouteTrustLevel,
) {
  const release = store.auditingReleaseByAuditRoot(store.reissueChainRootId(row));
  const packet = release?.audit_packet_path;
  const sha = release?.audit_head_sha ?? release?.head_sha;
  if (!packet || !sha) return null;
  const binding = attachReleaseRepoBinding(row.attach);
  if (binding && binding.release_id !== release?.id) return null;
  if (trust === "public" && !binding?.audit_packet_sha256) return null;
  let body: string;
  try {
    const stat = statSync(packet);
    if (!stat.isFile() || stat.size <= 0) return null;
    const bytes = readFileSync(packet);
    body = bytes.toString("utf8");
    if (!body.trim()) return null;
    if (
      binding?.audit_packet_sha256 &&
      createHash("sha256").update(bytes).digest("hex") !== binding.audit_packet_sha256
    ) {
      return null;
    }
  } catch {
    return null;
  }
  const base = binding?.audit_base_sha ?? release?.remote_base_sha ?? EMPTY_TREE_SHA;
  return {
    prompt: trust === "public"
      ? t("rel.auditInstrPublic", { base, sha }) + "\n\n" + body
      : t("rel.auditInstr", { packet, base, sha }) + "\n",
    title: `release-audit · ${sha.slice(0, 7)}`,
  };
}

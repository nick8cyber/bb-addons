/**
 * §33.0 (PLUG-449): temporary zero-leak admission gate.
 *
 * The real sandbox arrives with PLUG-460. Until then a route whose
 * effective trust is `public` may receive only a project with no
 * confidentiality reasons. Every launch path re-evaluates this module;
 * no caller implements a trust rule of its own.
 */
import { OrchestratorError } from "./errors.js";
import { T_RU, type T } from "./i18n/index.js";
import type { Policy, PolicyRoute } from "./policy.js";

/** §33.0 п.8: there is intentionally no setting or policy key that
 * flips this constant. PLUG-460 changes it together with the sandbox. */
export const ZERO_LEAK_SANDBOX_AVAILABLE = false;

export type RouteTrustLevel = "trusted-local" | "trusted-cloud" | "public";
export type RouteTrustSource = "explicit" | "provider-default";
export type ConfidentialReason =
  | "private-project"
  | "confidential-paths"
  | "privacy-strict"
  | "untrusted-operator-metadata";
export type ZeroLeakPrivacy = "normal" | "strict";

/** §33.0 п.1/п.10: providers with a trusted-cloud default. Every other
 * provider — including acp-opencode, acp-web-gemini, agy and unknown
 * values — is public unless the owner explicitly elevates the route. */
export const PROVIDER_DEFAULT_TRUST: Readonly<Record<string, RouteTrustLevel>> = {
  "claude-code": "trusted-cloud",
  codex: "trusted-cloud",
  "acp-devin": "trusted-cloud",
};

export interface EffectiveRouteTrust {
  trust: RouteTrustLevel;
  trustSource: RouteTrustSource;
}

export function effectiveRouteTrust(
  route: Pick<PolicyRoute, "provider" | "trust">,
): EffectiveRouteTrust {
  if (route.trust !== undefined) {
    return { trust: route.trust, trustSource: "explicit" };
  }
  return {
    trust: Object.hasOwn(PROVIDER_DEFAULT_TRUST, route.provider)
      ? PROVIDER_DEFAULT_TRUST[route.provider]!
      : "public",
    trustSource: "provider-default",
  };
}

export type ZeroLeakPolicyLike = Pick<
  Policy,
  "publicProjects" | "confidentialPaths"
>;

/** §33.0 п.3: the list of confidentiality reasons; empty means public.
 * Network visibility of the repository is deliberately not probed. */
export function isConfidentialProject(
  projectId: string | null | undefined,
  policy: ZeroLeakPolicyLike | null | undefined,
  privacy?: ZeroLeakPrivacy,
): ConfidentialReason[] {
  const reasons: ConfidentialReason[] = [];
  const publicProjects = policy?.publicProjects ?? [];
  if (!projectId || !publicProjects.includes(projectId)) {
    reasons.push("private-project");
  }
  if ((policy?.confidentialPaths ?? []).length > 0) {
    reasons.push("confidential-paths");
  }
  if (privacy === "strict") reasons.push("privacy-strict");
  return reasons;
}

export interface ZeroLeakGateInput {
  route: Pick<PolicyRoute, "provider" | "trust">;
  routeName: string;
  projectId: string | null | undefined;
  policy: ZeroLeakPolicyLike | null | undefined;
  privacy?: ZeroLeakPrivacy;
  hasUntrustedOperatorMetadata?: boolean;
  unconfirmedRepository?: boolean;
}

export interface ZeroLeakGateDetails extends Record<string, unknown> {
  route: string;
  trust: RouteTrustLevel;
  trustSource: RouteTrustSource;
  projectId: string;
  reasons: ConfidentialReason[];
  skippedRoutes?: string[];
}

export type ZeroLeakGateResult =
  | {
      allowed: true;
      trust: RouteTrustLevel;
      trustSource: RouteTrustSource;
      reasons: ConfidentialReason[];
    }
  | {
      allowed: false;
      trust: RouteTrustLevel;
      trustSource: RouteTrustSource;
      reasons: ConfidentialReason[];
      details: ZeroLeakGateDetails;
      error: OrchestratorError;
    };

/** §33.0 п.4–5: admit a trusted route, or a public route only when the
 * project has no confidentiality reason. While the sandbox constant is
 * false a public route with any reason is a deterministic refusal. */
export function zeroLeakGate(
  input: ZeroLeakGateInput,
  t: T = T_RU,
): ZeroLeakGateResult {
  const { trust, trustSource } = effectiveRouteTrust(input.route);
  const reasons = isConfidentialProject(
    input.unconfirmedRepository ? "" : input.projectId,
    input.policy,
    input.privacy,
  );
  if (input.hasUntrustedOperatorMetadata === true) {
    reasons.push("untrusted-operator-metadata");
  }
  const projectId = input.projectId ?? "";
  if (
    trust === "trusted-local" ||
    trust === "trusted-cloud" ||
    reasons.length === 0 ||
    ZERO_LEAK_SANDBOX_AVAILABLE
  ) {
    return { allowed: true, trust, trustSource, reasons };
  }
  const details: ZeroLeakGateDetails = {
    route: input.routeName,
    trust,
    trustSource,
    projectId,
    reasons,
  };
  const error = new OrchestratorError(
    "sandbox-not-implemented",
    t("zl.sandboxMessage", {
      route: input.routeName,
      trust,
      projectId,
      reasons: reasons.join(", "),
    }),
    t("zl.sandboxHint"),
    details,
  );
  return { allowed: false, trust, trustSource, reasons, details, error };
}

/** Boolean façade required by §33.0 п.4 for the launch checkpoints. */
export function isUntrustedRouteForProject(
  input: ZeroLeakGateInput,
  t: T = T_RU,
): boolean {
  return !zeroLeakGate(input, t).allowed;
}

/** §33.0 п.1/§7: the verified preset data admitted for one launch.
 * `model` is the policy spelling of BB's `modelId` field. */
export interface PresetSnapshot {
  name: string;
  providerId: string;
  model: string | null;
  reasoningLevel: string | null;
  serviceTier: string | null;
  permissionMode: string;
  environmentKind: string;
  baseBranch: string | null;
  machineId: string | null;
  instructions: string | null;
}

export interface PresetSnapshotSource {
  providerId?: string | null;
  modelId?: string | null;
  reasoningLevel?: string | null;
  serviceTier?: string | null;
  permissionMode?: string | null;
  environmentKind?: string | null;
  baseBranch?: string | null;
  machineId?: string | null;
  instructions?: string | null;
}

const nullable = (v: string | null | undefined): string | null =>
  typeof v === "string" && v.length > 0 ? v : null;

/** Build the canonical snapshot. Missing provider/environment/permission
 * data is a caller-side `needs-configuration`, so this helper returns
 * null rather than inventing a trusted default. */
export function presetSnapshotFrom(
  name: string,
  preset: PresetSnapshotSource | null | undefined,
): PresetSnapshot | null {
  if (!preset?.providerId || !preset.permissionMode || !preset.environmentKind) {
    return null;
  }
  return {
    name,
    providerId: preset.providerId,
    model: nullable(preset.modelId),
    reasoningLevel: nullable(preset.reasoningLevel),
    serviceTier: nullable(preset.serviceTier),
    permissionMode: preset.permissionMode,
    environmentKind: preset.environmentKind,
    baseBranch: nullable(preset.baseBranch),
    machineId: nullable(preset.machineId),
    instructions: nullable(preset.instructions),
  };
}

/** Exact canonical comparison — every launch-affecting field, including
 * the preset instructions, participates; undefined and null are already
 * normalized by `presetSnapshotFrom`. */
export function samePresetSnapshot(
  a: PresetSnapshot | null | undefined,
  b: PresetSnapshot | null | undefined,
): boolean {
  if (!a || !b) return false;
  return (
    a.name === b.name &&
    a.providerId === b.providerId &&
    a.model === b.model &&
    a.reasoningLevel === b.reasoningLevel &&
    a.serviceTier === b.serviceTier &&
    a.permissionMode === b.permissionMode &&
    a.environmentKind === b.environmentKind &&
    a.baseBranch === b.baseBranch &&
    a.machineId === b.machineId &&
    a.instructions === b.instructions
  );
}

/** §7/§33.0: immutable release-audit repository binding stored in
 * `delegations.attach` and inherited across `reissue_of`/`updateRoute`. */
export interface ZeroLeakReleaseRepoBinding {
  project_id: string;
  origin: string;
  git_common_dir: string;
  has_untrusted_operator_metadata: boolean;
  /** Older bindings lack proof that the packet's docsMap entries were verified. */
  has_unconfirmed_docs_map?: boolean;
  release_id: number;
  audit_base_sha?: string;
  audit_packet_sha256?: string;
}

export type DelegateAttachObject = Record<string, unknown>;

export function parseDelegateAttach(
  attach: string | null | undefined,
): DelegateAttachObject {
  if (!attach) return {};
  try {
    const parsed: unknown = JSON.parse(attach);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed)
    ) {
      return { ...(parsed as DelegateAttachObject) };
    }
  } catch {
    // A malformed legacy attach is treated as absent metadata.
  }
  return {};
}

export function serializeDelegateAttach(
  obj: DelegateAttachObject,
): string | null {
  return Object.keys(obj).length ? JSON.stringify(obj) : null;
}

export function attachPresetSnapshot(
  attach: string | null | undefined,
): PresetSnapshot | null {
  const raw = parseDelegateAttach(attach).preset_snapshot;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const s = raw as Partial<PresetSnapshot>;
  if (
    typeof s.name !== "string" ||
    typeof s.providerId !== "string" ||
    typeof s.permissionMode !== "string" ||
    typeof s.environmentKind !== "string"
  ) {
    return null;
  }
  return {
    name: s.name,
    providerId: s.providerId,
    model: typeof s.model === "string" ? s.model : null,
    reasoningLevel: typeof s.reasoningLevel === "string" ? s.reasoningLevel : null,
    serviceTier: typeof s.serviceTier === "string" ? s.serviceTier : null,
    permissionMode: s.permissionMode,
    environmentKind: s.environmentKind,
    baseBranch: typeof s.baseBranch === "string" ? s.baseBranch : null,
    machineId: typeof s.machineId === "string" ? s.machineId : null,
    instructions: typeof s.instructions === "string" ? s.instructions : null,
  };
}

export function withPresetSnapshot(
  attach: string | null | undefined,
  snapshot: PresetSnapshot,
  source?: "policy" | "one-off",
): string | null {
  const obj = parseDelegateAttach(attach);
  obj.preset_snapshot = snapshot;
  if (source) obj.preset_source = source;
  return serializeDelegateAttach(obj);
}

/** §7 isolation rule: a route change must not inherit the previous
 * route's verified preset. Every other attach key is preserved. */
export function withoutPresetSnapshot(
  attach: string | null | undefined,
): string | null {
  const obj = parseDelegateAttach(attach);
  delete obj.preset_snapshot;
  delete obj.preset_source;
  return serializeDelegateAttach(obj);
}

export function attachReleaseRepoBinding(
  attach: string | null | undefined,
): ZeroLeakReleaseRepoBinding | null {
  const raw = parseDelegateAttach(attach).release_repo_binding;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const b = raw as Partial<ZeroLeakReleaseRepoBinding>;
  if (
    typeof b.project_id !== "string" ||
    typeof b.origin !== "string" ||
    typeof b.git_common_dir !== "string" ||
    typeof b.release_id !== "number" ||
    typeof b.has_untrusted_operator_metadata !== "boolean"
  ) {
    return null;
  }
  const origin = normalizeGitOrigin(b.origin);
  if (!origin) return null;
  return {
    project_id: b.project_id,
    origin,
    git_common_dir: b.git_common_dir,
    has_untrusted_operator_metadata:
      b.has_untrusted_operator_metadata === true,
    has_unconfirmed_docs_map: b.has_unconfirmed_docs_map,
    release_id: b.release_id,
    audit_base_sha: b.audit_base_sha,
    audit_packet_sha256:
      typeof b.audit_packet_sha256 === "string" ? b.audit_packet_sha256 : undefined,
  };
}

export function withReleaseRepoBinding(
  attach: string | null | undefined,
  binding: ZeroLeakReleaseRepoBinding,
): string | null {
  const obj = parseDelegateAttach(attach);
  const origin = normalizeGitOrigin(binding.origin);
  if (origin) {
    obj.release_repo_binding = { ...binding, origin };
  } else {
    delete obj.release_repo_binding;
  }
  return serializeDelegateAttach(obj);
}

const GIT_URL_TRANSPORTS = new Set(["http", "https", "ssh", "git", "ftp", "ftps"]);
const GIT_REMOTE_HELPER = /^([a-z][a-z0-9+.-]*)::(.*)$/i;

/** Normalize the remote identity and discard credentials before persistence. */
export function normalizeGitOrigin(origin: string): string {
  let target = origin.trim();
  if (/[\x00-\x1f\x7f]/.test(target)) return "";
  let helper = GIT_REMOTE_HELPER.exec(target);
  const wrapped = helper !== null;
  while (helper) {
    if (!GIT_URL_TRANSPORTS.has(helper[1]!.toLowerCase())) return "";
    target = helper[2]!;
    helper = GIT_REMOTE_HELPER.exec(target);
  }
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(target)?.[1]?.toLowerCase();
  if (scheme) {
    if (!GIT_URL_TRANSPORTS.has(scheme) && (wrapped || scheme !== "file")) return "";
    if (/[\\\s]/.test(target)) return "";
    if (scheme !== "file" && !/^[^/?#]/.test(target.slice(scheme.length + 3))) return "";
  } else {
    const scp = /^(?:[^/@\s]+?@)?(\[[^\]\s]+\]|[^:/@\\\s]+):([^@]+)$/.exec(target);
    if (scp && !target.includes("://") && !/^[a-z]:[\\/]/i.test(target)) {
      target = `ssh://${scp[1]}/${scp[2]}`;
    } else {
      if (wrapped || /::|:\/\/|@/.test(target)) return "";
      return target.replace(/\/+$/, "").replace(/\.git$/i, "").toLowerCase();
    }
  }
  try {
    const u = new URL(target);
    if (u.protocol !== "file:" && !u.hostname) return "";
    u.username = "";
    u.password = "";
    u.search = "";
    u.hash = "";
    u.hostname = u.hostname.toLowerCase();
    u.pathname = u.pathname.replace(/\/+$/, "").replace(/\.git$/i, "");
    return u.toString().replace(/\/+$/, "");
  } catch {
    return "";
  }
}

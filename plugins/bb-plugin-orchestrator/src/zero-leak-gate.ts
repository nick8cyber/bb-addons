/**
 * §33.0 (PLUG-449 → PLUG-460): zero-leak admission gate.
 *
 * Every launch path re-evaluates this module; no caller implements a
 * trust rule of its own. Trusted routes run on the standard worktree.
 * After the Snapshot Sandbox activation (PLUG-460) a `public` route runs
 * only in `executionMode: "snapshot-sandbox"` — or is refused fail-closed.
 */
import { OrchestratorError } from "./errors.js";
import { T_RU, type T } from "./i18n/index.js";
import type { Policy, PolicyRoute } from "./policy.js";
import { matchesConfidentialPath, normalizeGlob } from "./zero-leak-glob.js";

/** §33.0 п.8: there is intentionally no setting or policy key that
 * flips this constant. PLUG-460 ships the Snapshot Sandbox runtime
 * (`src/zero-leak-sandbox.ts`, Б1–Б8) but keeps the constant `false`
 * until the BB core and the providers carry the `snapshot-sandbox`
 * transport (agent file/shell operations inside `bwrap`). */
export const ZERO_LEAK_SANDBOX_AVAILABLE: boolean = false;

let testSandboxImplemented: boolean | undefined;

/** Test seam (§33.0 п.9): run the end-to-end launch paths in both states
 * of the activation constant. Honoured only under `NODE_ENV === "test"`
 * — no setting, policy key, CLI flag or production caller reaches it. */
export function setSandboxImplementedOverrideForTests(value: boolean | undefined): void {
  testSandboxImplemented = value;
}

/** The effective activation state: the constant, or the test override. */
export function zeroLeakSandboxImplemented(): boolean {
  if (testSandboxImplemented !== undefined && process.env.NODE_ENV === "test") {
    return testSandboxImplemented;
  }
  return ZERO_LEAK_SANDBOX_AVAILABLE;
}

/** §33.0 п.4: how an admitted route runs. `public` never gets
 * `standard` once the sandbox is active (`true`); before that only an
 * owner-listed public project runs `standard`. */
export type ZeroLeakExecutionMode = "standard" | "snapshot-sandbox";

/** Fail-closed refusal codes of the gate (§33.0 п.4–5, Zero-Leak §5.2, §64.4). */
export type ZeroLeakRefusalCode =
  | "sandbox-not-implemented"
  | "sandbox-unavailable"
  | "route-unavailable"
  | "public-egress-blocked"
  | "needs-configuration";

export type RouteTrustLevel = "trusted-local" | "trusted-cloud" | "public";
export type RouteTrustSource = "explicit" | "provider-default";
export type ConfidentialReason =
  | "private-project"
  | "confidential-paths"
  | "privacy-strict"
  | "untrusted-operator-metadata";
export type ZeroLeakPrivacy = "normal" | "strict";

/** §33.0 п.1/п.10: providers with a trusted-cloud default. Every other
 * provider — including acp-opencode, acp-web-gemini,
 * acp-web-gemini-aistudio, acp-cline and unknown values — is public
 * unless the owner explicitly elevates the route. */
export const PROVIDER_DEFAULT_TRUST: Readonly<Record<string, RouteTrustLevel>> = {
  "claude-code": "trusted-cloud",
  codex: "trusted-cloud",
  "acp-devin": "trusted-cloud",
  agy: "trusted-cloud",
  "acp-antigravity": "trusted-cloud",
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
  "publicProjects" | "confidentialPaths" | "publicEgress"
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

/** Dialect §18.5 (shared with the sandbox exclusions): does any task
 * path (or one of its ancestor directories) match a confidential glob? */
export function matchesConfidentialPaths(
  paths: readonly string[],
  confidentialPaths: readonly string[] | null | undefined,
): boolean {
  const patterns = (confidentialPaths ?? []).filter(
    (p) => typeof p === "string" && normalizeGlob(p).length > 0,
  );
  if (!patterns.length) return false;
  return paths.some((raw) => {
    const rel = normalizeGlob(String(raw ?? "").replace(/\\/g, "/"));
    return rel.length > 0 && matchesConfidentialPath(rel, patterns);
  });
}

export interface ZeroLeakGateInput {
  route: Pick<PolicyRoute, "provider" | "trust">;
  routeName: string;
  projectId: string | null | undefined;
  policy: ZeroLeakPolicyLike | null | undefined;
  privacy?: ZeroLeakPrivacy;
  hasUntrustedOperatorMetadata?: boolean;
  unconfirmedRepository?: boolean;
  /** Task files (`--attach`, diff, target paths) hit `confidentialPaths`. */
  touchesConfidentialPaths?: boolean;
  /** Live preflight result and no `sandbox-unavailable:` hold (fail-closed). */
  sandboxAvailable?: boolean;
  /** Test seam for §33.0 п.9: both states of the activation constant.
   * Defaults to `zeroLeakSandboxImplemented()` (the constant outside
   * tests); no setting reaches it. */
  sandboxImplementedOverride?: boolean;
  /** §64.4: route runs behind the local egress guard (`pi` `<gw>-guard/<model>`). */
  guarded?: boolean;
  /** §64.2 пп. 3–5, 7: config violation on a guarded route or direct untrusted gateway. */
  guardedConfigViolation?: string | null;
  /** §64.3: packet assessment verdict for a guarded route. */
  egressVerdict?: {
    verdict: "clean" | "redacted" | "blocked";
    reasons?: readonly string[];
  } | null;
  /** §64.5 п.8: delegation chain carries `attach.public_egress.denied = true`. */
  publicEgressDenied?: boolean;
  /** §64.4 row 7: local guard listening, gateway key readable, extension intact. */
  egressGuardReady?: boolean;
}

export interface ZeroLeakGateDetails extends Record<string, unknown> {
  route: string;
  trust: RouteTrustLevel;
  trustSource: RouteTrustSource;
  projectId: string;
  reasons: string[];
  /** Marks a gate refusal (a plain `route-unavailable` has no marker). */
  zeroLeak?: true;
  /** §64.4 п.1: refusal closes ALL `public` routes for this delegation. */
  closesAllPublic?: true;
  skippedRoutes?: string[];
}

export type ZeroLeakGateResult =
  | {
      allowed: true;
      trust: RouteTrustLevel;
      trustSource: RouteTrustSource;
      reasons: ConfidentialReason[];
      executionMode: ZeroLeakExecutionMode;
    }
  | {
      allowed: false;
      trust: RouteTrustLevel;
      trustSource: RouteTrustSource;
      reasons: ConfidentialReason[];
      details: ZeroLeakGateDetails;
      error: OrchestratorError;
    };

/** A fail-closed refusal of the gate — `route-unavailable` only when it
 * carries the gate marker, so an ordinary «no route» stays distinct. */
export function isZeroLeakRefusal(error: unknown): boolean {
  const e = error as { code?: unknown; details?: { zeroLeak?: unknown } } | null;
  if (!e || typeof e.code !== "string") return false;
  if (
    e.code === "sandbox-not-implemented" ||
    e.code === "sandbox-unavailable" ||
    e.code === "public-egress-blocked"
  ) {
    return true;
  }
  return e.code === "route-unavailable" && e.details?.zeroLeak === true;
}

/** The execution mode an admitted route of this trust gets. */
export function executionModeForTrust(
  trust: RouteTrustLevel,
  sandboxImplemented: boolean = zeroLeakSandboxImplemented(),
): ZeroLeakExecutionMode {
  return trust === "public" && sandboxImplemented ? "snapshot-sandbox" : "standard";
}

/** §33.0 п.4–5: the decision table for both states of the activation
 * constant. Trusted routes always run `standard`. A public route:
 * - before activation: refused `sandbox-not-implemented` on any
 *   confidentiality reason, else `standard`;
 * - after activation: strict/confidential touch → `route-unavailable`;
 *   untrusted metadata / unconfirmed repository → `sandbox-not-implemented`;
 *   otherwise `sandbox-unavailable` without a live sandbox, else strictly
 *   `snapshot-sandbox` (for any project, `publicProjects` included). */
export function zeroLeakGate(
  input: ZeroLeakGateInput,
  t: T = T_RU,
): ZeroLeakGateResult {
  const { trust, trustSource } = effectiveRouteTrust(input.route);
  const projectId = input.projectId?.trim() ?? "";
  // §49.3 п.3 (r34.73, PLUG-596): an empty projectId is treated as an
  // unconfirmed repository under both states of ZERO_LEAK_SANDBOX_AVAILABLE,
  // so an unconfirmed task never enters a public route even once the sandbox
  // is enabled.
  const unconfirmed = input.unconfirmedRepository === true || !projectId;
  const reasons = isConfidentialProject(
    unconfirmed ? "" : projectId,
    input.policy,
    input.privacy,
  );
  if (input.hasUntrustedOperatorMetadata === true) {
    reasons.push("untrusted-operator-metadata");
  }
  const implemented = input.sandboxImplementedOverride ?? zeroLeakSandboxImplemented();
  const refuse = (
    code: ZeroLeakRefusalCode,
    refusalReasons: string[],
    messageKey: string,
    hintKey: string,
    closesAllPublic?: boolean,
  ): ZeroLeakGateResult => {
    const details: ZeroLeakGateDetails = {
      route: input.routeName,
      trust,
      trustSource,
      projectId,
      reasons: refusalReasons,
      zeroLeak: true,
      ...(closesAllPublic ? { closesAllPublic: true } : {}),
    };
    const error = new OrchestratorError(
      code,
      t(messageKey, {
        route: input.routeName,
        trust,
        projectId,
        reasons: refusalReasons.join(", "),
      }),
      t(hintKey),
      details,
    );
    return {
      allowed: false,
      trust,
      trustSource,
      reasons: refusalReasons as ConfidentialReason[],
      details,
      error,
    };
  };

  // §64.4 row 1 / §64.2 пп. 3–5, 7: config violations apply even if trust was elevated.
  if (input.guardedConfigViolation) {
    return refuse(
      "needs-configuration",
      [input.guardedConfigViolation],
      "zl.guardedNeedsConfig",
      "zl.guardedNeedsConfigHint",
    );
  }

  if (trust === "trusted-local" || trust === "trusted-cloud") {
    return { allowed: true, trust, trustSource, reasons, executionMode: "standard" };
  }

  // §64.4 п.1: a delegation-level public-egress denial or blocked packet verdict
  // closes ALL `public` routes (guarded or not, even on `publicProjects`).
  if (input.guarded !== true) {
    if (input.publicEgressDenied === true) {
      return refuse(
        "public-egress-blocked",
        ["denied"],
        "zl.publicEgressBlockedMessage",
        "zl.publicEgressBlockedHint",
        true,
      );
    }
    if (input.egressVerdict?.verdict === "blocked") {
      const blockedReasons = input.egressVerdict.reasons?.length
        ? [...input.egressVerdict.reasons]
        : ["blocked"];
      return refuse(
        "public-egress-blocked",
        blockedReasons,
        "zl.publicEgressBlockedMessage",
        "zl.publicEgressBlockedHint",
        true,
      );
    }
  }

  // §64.4: 8-row decision table for routes running behind the egress guard.
  if (input.guarded === true) {
    // Row 2: privacy === "strict" or touchesConfidentialPaths → route-unavailable (closes all public).
    if (input.privacy === "strict" || input.touchesConfidentialPaths === true) {
      const strictReasons: ConfidentialReason[] = [];
      if (input.privacy === "strict") strictReasons.push("privacy-strict");
      if (input.touchesConfidentialPaths === true) strictReasons.push("confidential-paths");
      return refuse("route-unavailable", strictReasons, "zl.strictMessage", "zl.strictHint", true);
    }
    // Row 3: operator metadata, unconfirmed repository, or unknown project → sandbox-not-implemented.
    if (input.hasUntrustedOperatorMetadata === true || unconfirmed) {
      const untrusted: ConfidentialReason[] = [];
      if (input.hasUntrustedOperatorMetadata === true) untrusted.push("untrusted-operator-metadata");
      if (unconfirmed) untrusted.push("private-project");
      return refuse("sandbox-not-implemented", untrusted, "zl.untrustedMessage", "zl.untrustedHint");
    }
    // Row 4: project in neither publicProjects nor publicEgress.projects → route-unavailable (private-project).
    const inPublicProjects = (input.policy?.publicProjects ?? []).includes(projectId);
    const inEgressProjects = (input.policy?.publicEgress?.projects ?? []).includes(projectId);
    if (!inPublicProjects && !inEgressProjects) {
      return refuse("route-unavailable", ["private-project"], "zl.strictMessage", "zl.strictHint");
    }
    // Row 5: delegation chain carries `denied` → public-egress-blocked (closes all public).
    if (input.publicEgressDenied === true) {
      return refuse(
        "public-egress-blocked",
        ["denied"],
        "zl.publicEgressBlockedMessage",
        "zl.publicEgressBlockedHint",
        true,
      );
    }
    // Row 6: verdict is `blocked` or absent → public-egress-blocked (closes all public).
    if (!input.egressVerdict || input.egressVerdict.verdict === "blocked") {
      const blockedReasons = input.egressVerdict?.reasons?.length
        ? [...input.egressVerdict.reasons]
        : ["assessment-missing"];
      return refuse(
        "public-egress-blocked",
        blockedReasons,
        "zl.publicEgressBlockedMessage",
        "zl.publicEgressBlockedHint",
        true,
      );
    }
    // Row 7: bwrap probe failed, sandbox hold, guard not listening, key unreadable, or extension missing.
    if (input.sandboxAvailable !== true || input.egressGuardReady === false) {
      return refuse("sandbox-unavailable", reasons, "zl.unavailableMessage", "zl.unavailableHint");
    }
    // Row 8: admitted strictly in `snapshot-sandbox` mode (even while ZERO_LEAK_SANDBOX_AVAILABLE === false).
    return { allowed: true, trust, trustSource, reasons, executionMode: "snapshot-sandbox" };
  }
  if (!implemented) {
    // §33.0 п.4 (false): every confidentiality reason — a confidential
    // touch included — refuses; `standard` is the transitional mode of an
    // owner-listed public project only.
    if (input.touchesConfidentialPaths === true && !reasons.includes("confidential-paths")) {
      reasons.push("confidential-paths");
    }
    if (reasons.length === 0) {
      return { allowed: true, trust, trustSource, reasons, executionMode: "standard" };
    }
    return refuse("sandbox-not-implemented", reasons, "zl.sandboxMessage", "zl.sandboxHint");
  }
  if (input.privacy === "strict" || input.touchesConfidentialPaths === true) {
    const strictReasons: ConfidentialReason[] = [];
    if (input.privacy === "strict") strictReasons.push("privacy-strict");
    if (input.touchesConfidentialPaths === true) strictReasons.push("confidential-paths");
    return refuse("route-unavailable", strictReasons, "zl.strictMessage", "zl.strictHint");
  }
  if (input.hasUntrustedOperatorMetadata === true || unconfirmed) {
    const untrusted: ConfidentialReason[] = [];
    if (input.hasUntrustedOperatorMetadata === true) untrusted.push("untrusted-operator-metadata");
    if (unconfirmed) untrusted.push("private-project");
    return refuse("sandbox-not-implemented", untrusted, "zl.untrustedMessage", "zl.untrustedHint");
  }
  if (input.sandboxAvailable !== true) {
    return refuse("sandbox-unavailable", reasons, "zl.unavailableMessage", "zl.unavailableHint");
  }
  return { allowed: true, trust, trustSource, reasons, executionMode: "snapshot-sandbox" };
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

/** §33.0 п.3 / Zero-Leak §5.2: launch inputs that survive reissues,
 * route changes and the deferred queue (`delegations.attach.zero_leak`). */
export interface ZeroLeakLaunchAttach {
  privacy: ZeroLeakPrivacy;
  touchesConfidentialPaths: boolean;
  /** The mode the last admitted launch ran in (`snapshot-sandbox` only). */
  executionMode: ZeroLeakExecutionMode;
}

export function attachZeroLeakLaunch(
  attach: string | null | undefined,
): ZeroLeakLaunchAttach {
  const obj = parseDelegateAttach(attach);
  const raw = obj.zero_leak;
  const zl = typeof raw === "object" && raw !== null && !Array.isArray(raw)
    ? raw as Record<string, unknown>
    : {};
  return {
    privacy: zl.privacy === "strict" ? "strict" : "normal",
    touchesConfidentialPaths: zl.touches_confidential_paths === true,
    executionMode: obj.execution_mode === "snapshot-sandbox" ? "snapshot-sandbox" : "standard",
  };
}

/** Persist the launch inputs; normal privacy without a confidential
 * touch adds no key, so ordinary rows keep their attach unchanged. */
export function withZeroLeakLaunch(
  attach: string | null | undefined,
  launch: { privacy?: ZeroLeakPrivacy; touchesConfidentialPaths?: boolean },
): string | null {
  const obj = parseDelegateAttach(attach);
  if (launch.privacy === "strict" || launch.touchesConfidentialPaths === true) {
    obj.zero_leak = {
      privacy: launch.privacy === "strict" ? "strict" : "normal",
      touches_confidential_paths: launch.touchesConfidentialPaths === true,
    };
  } else {
    delete obj.zero_leak;
  }
  return serializeDelegateAttach(obj);
}

/** Record the admitted execution mode; `standard` is the implicit default. */
export function withExecutionMode(
  attach: string | null | undefined,
  mode: ZeroLeakExecutionMode,
): string | null {
  const obj = parseDelegateAttach(attach);
  if (mode === "snapshot-sandbox") obj.execution_mode = mode;
  else delete obj.execution_mode;
  return serializeDelegateAttach(obj);
}

/** §5.4 (r34.75, PLUG-594): persisted call instructions (plus any
 * `design_check_packet`) stored in `delegations.attach.dispatch_instructions`. */
export function attachDispatchInstructions(
  attach: string | null | undefined,
): string | undefined {
  const raw = parseDelegateAttach(attach).dispatch_instructions;
  if (typeof raw !== "string" || raw.trim().length === 0) return undefined;
  return raw;
}

/** §5.4 (r34.75, PLUG-594): write `dispatch_instructions` into `attach`;
 * empty or whitespace-only text creates no key. */
export function withDispatchInstructions(
  attach: string | null | undefined,
  instructions: string | null | undefined,
): string | null {
  const obj = parseDelegateAttach(attach);
  if (typeof instructions === "string" && instructions.trim().length > 0) {
    obj.dispatch_instructions = instructions;
  } else {
    delete obj.dispatch_instructions;
  }
  return serializeDelegateAttach(obj);
}

/** §50.1 (r34.78, PLUG-608): the full SHA of the round's base, pinned at
 * dispatch in `delegations.attach.continue_base_sha`. */
export function attachContinueBase(
  attach: string | null | undefined,
): string | null {
  const raw = parseDelegateAttach(attach).continue_base_sha;
  return typeof raw === "string" && /^[0-9a-f]{40}$/.test(raw) ? raw : null;
}

/** §50.1: write `continue_base_sha`; anything but a full SHA creates no key. */
export function withContinueBase(
  attach: string | null | undefined,
  sha: string | null | undefined,
): string | null {
  const obj = parseDelegateAttach(attach);
  if (sha && /^[0-9a-f]{40}$/.test(sha)) obj.continue_base_sha = sha;
  else delete obj.continue_base_sha;
  return serializeDelegateAttach(obj);
}

/** `--privacy` values (§33.0 п.3, Zero-Leak §3.2 п.3). */
export const ZERO_LEAK_PRIVACY_VALUES: readonly ZeroLeakPrivacy[] = ["normal", "strict"];

/** Validate a raw `--privacy` value: absent → `normal`, anything but
 * `normal|strict` is an `invalid-arguments` refusal before any write. */
export function parseZeroLeakPrivacy(raw: unknown): ZeroLeakPrivacy {
  if (raw === undefined || raw === null) return "normal";
  if (raw === "normal" || raw === "strict") return raw;
  throw new OrchestratorError(
    "invalid-arguments",
    `privacy-invalid: --privacy must be normal or strict, got ${JSON.stringify(String(raw)).slice(0, 80)}`,
    "--privacy <normal|strict>",
  );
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

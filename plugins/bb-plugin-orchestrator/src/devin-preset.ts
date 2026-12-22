/**
 * orchestrator §2.3 (r34.15–r34.18 PLUG-438, r34.48 PLUG-524): the
 * Devin-subagent preset contract. The orchestrator is the calling side that
 * guarantees, for its own launches, the provider-devin §11.1 whitelist: a
 * preset with `providerId: acp-devin` must carry either `modelId`
 * `swe-2-1-medium` with `reasoningLevel` `max`, `swe-2-flash-medium` with
 * `medium` (the free tier, ADR-0088), or `modelId`
 * `claude-opus-5-5-medium` with `reasoningLevel` `high`, `xhigh`, or `max`
 * (exact string equality, no suffix normalisation; a missing field is a
 * violation too). Presets of other providers are untouched.
 *
 * Checked right after `bb tasks preset show` and before `threads.spawn`
 * — in `dispatchViaSpawn` step (а) and in `runHelper`. The policy load
 * is NOT checked: the preset body belongs to BB state and may change.
 */
import { OrchestratorError } from "./errors.js";
import type { T } from "./i18n/index.js";

export const DEVIN_PRESET_CONTRACT = "devin-preset-contract";
export const DEVIN_PROVIDER_ID = "acp-devin";
export const DEVIN_SUBAGENT_MODEL_ID = "swe-2-1-medium";
export const DEVIN_SUBAGENT_REASONING = "max";
export const DEVIN_FLASH_MODEL_ID = "swe-2-flash-medium";
export const DEVIN_FLASH_REASONING = "medium";
export const DEVIN_OPUS_5_5_MODEL_ID = "claude-opus-5-5-medium";
export const DEVIN_OPUS_5_5_REASONING_LEVELS = ["high", "xhigh", "max"] as const;

export interface DevinPresetFields {
  providerId?: string | null;
  modelId?: string | null;
  reasoningLevel?: string | null;
}

/** `null` — the preset satisfies the contract (or is not an `acp-devin`
 * preset); otherwise the refusal text (`—` for a missing value). */
export function devinPresetViolation(
  presetName: string,
  preset: DevinPresetFields | undefined | null,
  t: T,
): string | null {
  if (preset?.providerId !== DEVIN_PROVIDER_ID) return null;
  if (
    preset.modelId === DEVIN_SUBAGENT_MODEL_ID &&
    preset.reasoningLevel === DEVIN_SUBAGENT_REASONING
  ) {
    return null;
  }
  if (
    preset.modelId === DEVIN_FLASH_MODEL_ID &&
    preset.reasoningLevel === DEVIN_FLASH_REASONING
  ) {
    return null;
  }
  if (
    preset.modelId === DEVIN_OPUS_5_5_MODEL_ID &&
    typeof preset.reasoningLevel === "string" &&
    (DEVIN_OPUS_5_5_REASONING_LEVELS as readonly string[]).includes(
      preset.reasoningLevel,
    )
  ) {
    return null;
  }
  const shown = (v: string | null | undefined) =>
    typeof v === "string" && v !== "" ? v : "—";
  return t("devin.presetContract", {
    preset: presetName,
    modelId: shown(preset.modelId),
    reasoningLevel: shown(preset.reasoningLevel),
  });
}

/** Throws `devin-preset-contract` for an `acp-devin` preset outside the
 * allowed `(modelId, reasoningLevel)` whitelist (`swe-2-1-medium` + `max`,
 * `swe-2-flash-medium` + `medium` or `claude-opus-5-5-medium` + `high` | `xhigh` | `max`). */
export function assertDevinPreset(
  presetName: string,
  preset: DevinPresetFields | undefined | null,
  t: T,
): void {
  const violation = devinPresetViolation(presetName, preset, t);
  if (violation !== null) {
    throw new OrchestratorError(DEVIN_PRESET_CONTRACT, violation);
  }
}

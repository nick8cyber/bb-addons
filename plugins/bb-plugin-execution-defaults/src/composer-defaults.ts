import type {
  ComposerSelection,
  PluginComposerApi,
  PluginComposerScope,
} from "@get-bb/plugin-sdk/app";
import {
  adaptToProviderCapabilities,
  parseAndValidateRules,
  resolveExecutionRule,
  type AdaptedExecutionSelection,
  type ExecutionDefaultsSettings,
  type PermissionMode,
  type ProviderInfoLike,
  type UpgradeExistingAutoMode,
} from "./policy.js";

export const PROMPTBOX_PERMISSION_MODE_STORAGE_KEY =
  "bb.promptbox.permission-mode";

export const MAX_APPLIED_REVISION_ENTRIES = 500;

export interface NewThreadStampEntry {
  stampKey: string;
  settingsRevision: string;
}

export interface ComposerDefaultsRuntimeState {
  newThreadActiveStampByComposer: Map<string, NewThreadStampEntry>;
  appliedRevisionMap: Map<string, string>;
  inFlightStamps: Set<string>;
}

export function createComposerDefaultsRuntimeState(): ComposerDefaultsRuntimeState {
  return {
    newThreadActiveStampByComposer: new Map(),
    appliedRevisionMap: new Map(),
    inFlightStamps: new Set(),
  };
}

export function computeSettingsRevision(
  settings: ExecutionDefaultsSettings,
): string {
  return JSON.stringify([
    settings.enabled,
    settings.defaultPermissionMode,
    settings.defaultReasoningLevel,
    settings.defaultServiceTier,
    settings.upgradeExistingAuto,
    settings.rules,
  ]);
}

export function resolveTargetGlobalPermissionMode(
  settings: ExecutionDefaultsSettings,
): PermissionMode | null {
  if (!settings.enabled || settings.defaultPermissionMode === "inherit") {
    return null;
  }
  return settings.defaultPermissionMode;
}

export function syncGlobalPermissionModeToStorage(
  targetGlobalMode: PermissionMode | null,
  lastSyncedGlobalMode: PermissionMode | null,
  win: Pick<Window, "localStorage" | "dispatchEvent"> | null =
    typeof window !== "undefined" ? window : null,
): PermissionMode | null {
  if (targetGlobalMode === null) {
    return null;
  }
  if (targetGlobalMode === lastSyncedGlobalMode) {
    return lastSyncedGlobalMode;
  }
  if (!win) {
    return targetGlobalMode;
  }

  try {
    const oldValue = win.localStorage.getItem(
      PROMPTBOX_PERMISSION_MODE_STORAGE_KEY,
    );
    win.localStorage.setItem(
      PROMPTBOX_PERMISSION_MODE_STORAGE_KEY,
      targetGlobalMode,
    );
    if (typeof StorageEvent === "function") {
      win.dispatchEvent(
        new StorageEvent("storage", {
          key: PROMPTBOX_PERMISSION_MODE_STORAGE_KEY,
          oldValue,
          newValue: targetGlobalMode,
          storageArea: win.localStorage,
        }),
      );
    }
  } catch {
    // Ignore storage/security errors in restricted browser contexts
  }

  return targetGlobalMode;
}

export function buildStampKey(
  composerKey: string,
  projectId: string | null,
  providerId: string,
): string {
  return `${composerKey}::${projectId ?? ""}::${providerId}`;
}

export type ComposerHandleLike = Pick<
  PluginComposerApi,
  "key" | "scope" | "selection" | "setSelection" | "onSubmitted"
>;

export function resolveComposerProjectId(
  composer: Pick<ComposerHandleLike, "scope" | "selection">,
  sidebarThreadsById: ReadonlyMap<string, { projectId: string }>,
): string | null {
  if (composer.selection?.projectId) {
    return composer.selection.projectId;
  }
  const scope: PluginComposerScope = composer.scope;
  if (scope.kind === "new-thread") {
    return scope.projectId ?? null;
  }
  if (scope.kind === "thread") {
    return sidebarThreadsById.get(scope.threadId)?.projectId ?? null;
  }
  return null;
}

export interface ComputeComposerPatchArgs {
  scopeKind: "new-thread" | "thread";
  currentSelection: ComposerSelection;
  adapted: AdaptedExecutionSelection;
  upgradeExistingAuto: UpgradeExistingAutoMode;
}

export interface ComputeComposerPatchResult {
  shouldStamp: boolean;
  patch: AdaptedExecutionSelection;
}

export function computeComposerSelectionPatch(
  args: ComputeComposerPatchArgs,
): ComputeComposerPatchResult {
  const { scopeKind, currentSelection, adapted, upgradeExistingAuto } = args;

  if (scopeKind === "thread" && upgradeExistingAuto === "off") {
    return { shouldStamp: false, patch: {} };
  }

  if (scopeKind === "thread" && upgradeExistingAuto === "from-auto") {
    if (
      currentSelection.permissionMode === "auto" &&
      adapted.permissionMode !== undefined &&
      adapted.permissionMode !== "auto"
    ) {
      return {
        shouldStamp: true,
        patch: { permissionMode: adapted.permissionMode },
      };
    }
    return { shouldStamp: true, patch: {} };
  }

  const patch: AdaptedExecutionSelection = {};
  if (
    adapted.permissionMode !== undefined &&
    currentSelection.permissionMode !== adapted.permissionMode
  ) {
    patch.permissionMode = adapted.permissionMode;
  }
  if (
    adapted.reasoningLevel !== undefined &&
    currentSelection.reasoningLevel !== adapted.reasoningLevel
  ) {
    patch.reasoningLevel = adapted.reasoningLevel;
  }
  if (
    adapted.serviceTier !== undefined &&
    currentSelection.serviceTier !== adapted.serviceTier
  ) {
    patch.serviceTier = adapted.serviceTier;
  }
  if (
    adapted.model !== undefined &&
    currentSelection.model !== adapted.model
  ) {
    patch.model = adapted.model;
  }

  return { shouldStamp: true, patch };
}

export function pruneAppliedRevisionMap(
  appliedRevisionMap: Map<string, string>,
  activeComposerKeys: ReadonlySet<string>,
  maxSize = MAX_APPLIED_REVISION_ENTRIES,
): void {
  if (appliedRevisionMap.size <= maxSize) {
    return;
  }

  for (const stampKey of appliedRevisionMap.keys()) {
    if (appliedRevisionMap.size <= maxSize) {
      return;
    }
    const separatorIndex = stampKey.indexOf("::");
    const composerKey =
      separatorIndex === -1 ? stampKey : stampKey.slice(0, separatorIndex);
    if (!activeComposerKeys.has(composerKey)) {
      appliedRevisionMap.delete(stampKey);
    }
  }

  for (const stampKey of appliedRevisionMap.keys()) {
    if (appliedRevisionMap.size <= maxSize) {
      return;
    }
    appliedRevisionMap.delete(stampKey);
  }
}

export interface ReconcileComposersArgs {
  composers: readonly ComposerHandleLike[];
  settings: ExecutionDefaultsSettings;
  providersById: ReadonlyMap<string, ProviderInfoLike>;
  sidebarThreadsById: ReadonlyMap<string, { projectId: string }>;
  state: ComposerDefaultsRuntimeState;
  onWarn?: (message: string) => void;
}

export function reconcileComposers(args: ReconcileComposersArgs): void {
  const {
    composers,
    settings,
    providersById,
    sidebarThreadsById,
    state,
    onWarn,
  } = args;

  if (!settings.enabled) {
    return;
  }

  const settingsRevision = computeSettingsRevision(settings);
  const parsedRules = parseAndValidateRules(settings.rules).document;
  const activeComposerKeys = new Set<string>(
    composers.map((composer) => composer.key),
  );
  pruneAppliedRevisionMap(state.appliedRevisionMap, activeComposerKeys);

  for (const composer of composers) {
    if (composer.selection === null) {
      continue;
    }
    if (
      composer.scope.kind !== "new-thread" &&
      composer.scope.kind !== "thread"
    ) {
      continue;
    }

    const providerId = composer.selection.providerId;
    if (typeof providerId !== "string" || providerId.trim().length === 0) {
      continue;
    }
    const providerInfo = providersById.get(providerId);
    if (!providerInfo) {
      continue;
    }

    const projectId = resolveComposerProjectId(composer, sidebarThreadsById);
    const stampKey = buildStampKey(composer.key, projectId, providerId);

    if (composer.scope.kind === "new-thread") {
      const currentStamp = state.newThreadActiveStampByComposer.get(
        composer.key,
      );
      if (
        currentStamp &&
        currentStamp.stampKey === stampKey &&
        currentStamp.settingsRevision === settingsRevision
      ) {
        continue;
      }
    } else {
      if (settings.upgradeExistingAuto === "off") {
        continue;
      }
      if (state.appliedRevisionMap.get(stampKey) === settingsRevision) {
        continue;
      }
    }

    if (state.inFlightStamps.has(stampKey)) {
      continue;
    }

    const resolved = resolveExecutionRule(
      settings,
      { providerId, projectId },
      parsedRules,
    );
    const adapted = adaptToProviderCapabilities(resolved, providerInfo);
    const { shouldStamp, patch } = computeComposerSelectionPatch({
      scopeKind: composer.scope.kind,
      currentSelection: composer.selection,
      adapted,
      upgradeExistingAuto: settings.upgradeExistingAuto,
    });

    if (!shouldStamp) {
      continue;
    }

    if (composer.scope.kind === "new-thread") {
      state.newThreadActiveStampByComposer.set(composer.key, {
        stampKey,
        settingsRevision,
      });
    } else {
      state.appliedRevisionMap.set(stampKey, settingsRevision);
    }

    if (Object.keys(patch).length === 0) {
      continue;
    }

    state.inFlightStamps.add(stampKey);
    const selectionPatch: ComposerSelection = {};
    if (patch.permissionMode !== undefined) {
      selectionPatch.permissionMode = patch.permissionMode;
    }
    if (patch.reasoningLevel !== undefined) {
      selectionPatch.reasoningLevel = patch.reasoningLevel;
    }
    if (patch.serviceTier !== undefined) {
      selectionPatch.serviceTier = patch.serviceTier;
    }
    if (patch.model !== undefined) {
      selectionPatch.model = patch.model;
    }

    Promise.resolve(composer.setSelection(selectionPatch))
      .catch((err) => {
        const warn = onWarn ?? ((msg: string) => console.warn(msg));
        warn(
          `execution-defaults: setSelection failed for ${stampKey}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      })
      .finally(() => {
        state.inFlightStamps.delete(stampKey);
      });
  }
}

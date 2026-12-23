import { useEffect, useMemo, useRef } from "react";
import {
  definePluginApp,
  experimental_useProviders,
  experimental_useSidebarThreads,
  useComposers,
  useSettings,
} from "@get-bb/plugin-sdk/app";
import {
  createComposerDefaultsRuntimeState,
  reconcileComposers,
  resolveTargetGlobalPermissionMode,
  syncGlobalPermissionModeToStorage,
} from "./src/composer-defaults.js";
import { ExecutionDefaultsSettings } from "./src/components/ExecutionDefaultsSettings.js";
import { normalizeSettings, type PermissionMode } from "./src/policy.js";

export function ComposerDefaultsOverlay() {
  const composers = useComposers();
  const providersState = experimental_useProviders();
  const settingsState = useSettings();
  const sidebarThreadsState = experimental_useSidebarThreads();

  const runtimeStateRef = useRef(createComposerDefaultsRuntimeState());
  const lastSyncedGlobalModeRef = useRef<PermissionMode | null>(null);
  const submittedUnsubByComposerRef = useRef<Map<string, () => void>>(
    new Map(),
  );

  const normalizedSettings = useMemo(
    () => normalizeSettings(settingsState.values),
    [settingsState.values],
  );

  const providersById = useMemo(() => {
    const map = new Map(
      providersState.providers.map((provider) => [provider.id, provider]),
    );
    return map;
  }, [providersState.providers]);

  const sidebarThreadsById = useMemo(() => {
    const map = new Map(
      sidebarThreadsState.threads.map((thread) => [
        thread.id,
        { projectId: thread.projectId },
      ]),
    );
    return map;
  }, [sidebarThreadsState.threads]);

  // Sync global permission mode to localStorage once per setting change
  useEffect(() => {
    if (settingsState.isLoading || !settingsState.values) {
      return;
    }
    const targetGlobalMode =
      resolveTargetGlobalPermissionMode(normalizedSettings);
    lastSyncedGlobalModeRef.current = syncGlobalPermissionModeToStorage(
      targetGlobalMode,
      lastSyncedGlobalModeRef.current,
    );
  }, [settingsState.isLoading, settingsState.values, normalizedSettings]);

  // Subscribe to composer.onSubmitted for active new-thread composers
  useEffect(() => {
    const activeNewThreadKeys = new Set<string>();
    const unsubs = submittedUnsubByComposerRef.current;

    for (const composer of composers) {
      if (composer.scope.kind !== "new-thread") {
        continue;
      }
      activeNewThreadKeys.add(composer.key);
      if (!unsubs.has(composer.key)) {
        const composerKey = composer.key;
        const unsubscribe = composer.onSubmitted(() => {
          runtimeStateRef.current.newThreadActiveStampByComposer.delete(
            composerKey,
          );
        });
        unsubs.set(composerKey, unsubscribe);
      }
    }

    for (const [key, unsubscribe] of [...unsubs.entries()]) {
      if (!activeNewThreadKeys.has(key)) {
        unsubscribe();
        unsubs.delete(key);
      }
    }
  }, [composers]);

  // Clean up all onSubmitted listeners on unmount
  useEffect(() => {
    const unsubs = submittedUnsubByComposerRef.current;
    return () => {
      for (const unsubscribe of unsubs.values()) {
        unsubscribe();
      }
      unsubs.clear();
    };
  }, []);

  // Reconcile composer pickers when settings, providers, or composers change
  useEffect(() => {
    if (
      settingsState.isLoading ||
      !settingsState.values ||
      !normalizedSettings.enabled
    ) {
      return;
    }
    if (providersState.status !== "ready") {
      return;
    }

    reconcileComposers({
      composers,
      settings: normalizedSettings,
      providersById,
      sidebarThreadsById,
      state: runtimeStateRef.current,
    });
  }, [
    composers,
    normalizedSettings,
    providersById,
    providersState.status,
    settingsState.isLoading,
    settingsState.values,
    sidebarThreadsById,
  ]);

  return null;
}

export default definePluginApp((app) => {
  app.slots.experimental_appOverlay({
    id: "composer-defaults",
    component: ComposerDefaultsOverlay,
  });

  app.slots.settingsSection({
    id: "execution-defaults",
    title: "Execution Defaults — Rules & Providers",
    description:
      "Configure per-provider, wildcard (acp-*), per-project overrides and safe env variables.",
    component: ExecutionDefaultsSettings,
  });
});

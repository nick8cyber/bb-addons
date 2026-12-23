// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, waitFor } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type {
  ComposerSelection,
  PluginComposerScope,
  experimental_useProviders,
} from "@get-bb/plugin-sdk/app";

type ProviderInfo = ReturnType<typeof experimental_useProviders>["providers"][number];
import {
  PROMPTBOX_PERMISSION_MODE_STORAGE_KEY,
  createComposerDefaultsRuntimeState,
  reconcileComposers,
  syncGlobalPermissionModeToStorage,
  type ComposerHandleLike,
} from "../src/composer-defaults.js";
import {
  DEFAULT_EXECUTION_SETTINGS,
  type ExecutionDefaultsSettings,
} from "../src/policy.js";

function makeProvider(
  id: string,
  displayName: string,
  modes: readonly ("accept-edits" | "auto" | "full")[],
  reasoningLevels?: readonly { id: string; label: string }[],
  supportsServiceTier = false,
): ProviderInfo {
  return {
    id,
    pluginId: `provider-${id}`,
    displayName,
    family: id,
    icon: "Terminal",
    logoUrl: null,
    available: true,
    capabilities: {
      modelCatalogScope: "host",
      supportsServiceTier,
      supportsNativeUserQuestion: false,
      fork: "none",
      supportsManualCompaction: false,
      supportsThreadArchive: false,
      supportsThreadRename: false,
      permissionModes: [...modes],
      reasoningLevels: (reasoningLevels ?? []).map((r) => r.id),
    },
    maintenance: {
      health: false,
      usage: false,
      installation: false,
    },
    composerActions: [],
    extensionKinds: [],
    strings: {
      signInHint: "",
      expiredHint: "",
      installUrl: "https://example.com",
    },
    reasoningLevels: reasoningLevels ? [...reasoningLevels] : undefined,
    serviceTiers: supportsServiceTier
      ? [
          { id: "default", label: "Default" },
          { id: "fast", label: "Fast" },
        ]
      : undefined,
  } as unknown as ProviderInfo;
}

interface MockComposerController {
  handle: ComposerHandleLike;
  setSelectionSpy: ReturnType<typeof vi.fn>;
  setSelectionState: (next: ComposerSelection | null) => void;
  setScope: (next: PluginComposerScope) => void;
  triggerSubmitted: () => void;
}

function createMockComposer(
  key: string,
  scope: PluginComposerScope,
  initialSelection: ComposerSelection | null,
  onSetSelectionImpl?: (patch: ComposerSelection) => Promise<ComposerSelection>,
): MockComposerController {
  let currentSelection = initialSelection ? { ...initialSelection } : null;
  let currentScope = scope;
  const submittedListeners = new Set<() => void>();

  const setSelectionSpy = vi.fn(async (patch: ComposerSelection) => {
    if (onSetSelectionImpl) {
      return onSetSelectionImpl(patch);
    }
    currentSelection = { ...(currentSelection ?? {}), ...patch };
    return currentSelection;
  });

  const handle: ComposerHandleLike = {
    key,
    get scope() {
      return currentScope;
    },
    get selection() {
      return currentSelection;
    },
    setSelection: setSelectionSpy as unknown as ComposerHandleLike["setSelection"],
    onSubmitted(listener: () => void) {
      submittedListeners.add(listener);
      return () => {
        submittedListeners.delete(listener);
      };
    },
  };

  return {
    handle,
    setSelectionSpy,
    setSelectionState(next) {
      currentSelection = next ? { ...next } : null;
    },
    setScope(next) {
      currentScope = next;
    },
    triggerSubmitted() {
      for (const listener of [...submittedListeners]) {
        listener();
      }
    },
  };
}

describe("ED4: UI composer defaults overlay, manual override preservation, and settings section", () => {
  const providerClaude = makeProvider(
    "claude-code",
    "Claude Code",
    ["accept-edits", "auto", "full"],
    [
      { id: "medium", label: "Medium" },
      { id: "high", label: "High" },
    ],
    true,
  );
  const providerLimited = makeProvider(
    "demo-limited",
    "Demo Limited",
    ["accept-edits"],
    [{ id: "low", label: "Low" }],
    false,
  );
  const providerA = makeProvider(
    "providerA",
    "Provider A",
    ["accept-edits", "auto", "full"],
    [{ id: "high", label: "High" }],
    true,
  );
  const providerB = makeProvider(
    "providerB",
    "Provider B",
    ["accept-edits", "auto", "full"],
    [{ id: "medium", label: "Medium" }],
    false,
  );

  const providersById = new Map<string, ProviderInfo>([
    [providerClaude.id, providerClaude],
    [providerLimited.id, providerLimited],
    [providerA.id, providerA],
    [providerB.id, providerB],
  ]);

  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    window.localStorage.clear();
    vi.restoreAllMocks();
  });

  it("ED4(a): applies full default in new-thread overlay, writes localStorage, and dispatches StorageEvent", async () => {
    const app = await loadPluginApp(() => import("../app.js"));
    expect(app.appOverlays).toHaveLength(1);
    expect(app.appOverlays[0]?.id).toBe("composer-defaults");

    window.localStorage.setItem(PROMPTBOX_PERMISSION_MODE_STORAGE_KEY, "auto");
    const storageEvents: StorageEvent[] = [];
    const listener = (event: StorageEvent) => {
      storageEvents.push(event);
    };
    window.addEventListener("storage", listener);

    const slot = renderSlot(
      app.appOverlays[0]!,
      {},
      {
        settings: {
          enabled: true,
          defaultPermissionMode: "full",
          defaultReasoningLevel: "high",
          defaultServiceTier: "fast",
          upgradeExistingAuto: "off",
          rules: "{}",
        },
        providers: {
          status: "ready",
          providers: [providerClaude, providerLimited],
        },
        composer: {
          scope: { kind: "new-thread", projectId: "proj_demo" },
          selection: {
            providerId: "claude-code",
            projectId: "proj_demo",
            permissionMode: "auto",
          },
        },
      },
    );

    try {
      await waitFor(() => {
        expect(
          window.localStorage.getItem(PROMPTBOX_PERMISSION_MODE_STORAGE_KEY),
        ).toBe("full");
      });

      expect(storageEvents).toHaveLength(1);
      expect(storageEvents[0]?.key).toBe(PROMPTBOX_PERMISSION_MODE_STORAGE_KEY);
      expect(storageEvents[0]?.oldValue).toBe("auto");
      expect(storageEvents[0]?.newValue).toBe("full");
      expect(storageEvents[0]?.storageArea).toBe(window.localStorage);

      // Verify composer selection was updated via setSelection
      await waitFor(() => {
        expect(slot.inspection.composer.selection?.permissionMode).toBe("full");
      });
    } finally {
      window.removeEventListener("storage", listener);
      slot.lifecycle.unmount();
    }
  });

  it("ED4(b)-(d): respects manual override in new-thread, re-applies on providerA -> providerB -> providerA, and resets on onSubmitted", async () => {
    const settings: ExecutionDefaultsSettings = {
      ...DEFAULT_EXECUTION_SETTINGS,
      defaultPermissionMode: "full",
      rules: JSON.stringify({
        providers: {
          providerA: { permissionMode: "full", reasoningLevel: "high" },
          providerB: { permissionMode: "accept-edits", reasoningLevel: "medium" },
        },
        projects: {
          proj_alt: { permissionMode: "auto" },
        },
      }),
    };

    const state = createComposerDefaultsRuntimeState();
    const sidebarThreadsById = new Map<string, { projectId: string }>();

    // Sync localStorage once; repeated sync with same global mode must not overwrite manual localStorage edits
    let lastSynced = syncGlobalPermissionModeToStorage("full", null);
    expect(
      window.localStorage.getItem(PROMPTBOX_PERMISSION_MODE_STORAGE_KEY),
    ).toBe("full");
    window.localStorage.setItem(
      PROMPTBOX_PERMISSION_MODE_STORAGE_KEY,
      "accept-edits",
    );
    lastSynced = syncGlobalPermissionModeToStorage("full", lastSynced);
    expect(
      window.localStorage.getItem(PROMPTBOX_PERMISSION_MODE_STORAGE_KEY),
    ).toBe("accept-edits");

    const composer = createMockComposer(
      "new-thread-1",
      { kind: "new-thread", projectId: "proj_demo" },
      { providerId: "providerA", projectId: "proj_demo", permissionMode: "auto" },
    );
    const unsub = composer.handle.onSubmitted(() => {
      state.newThreadActiveStampByComposer.delete(composer.handle.key);
    });

    // Initial mount on providerA -> applies full + high
    reconcileComposers({
      composers: [composer.handle],
      settings,
      providersById,
      sidebarThreadsById,
      state,
    });
    await Promise.resolve();
    expect(composer.setSelectionSpy).toHaveBeenCalledTimes(1);
    expect(composer.setSelectionSpy).toHaveBeenLastCalledWith({
      permissionMode: "full",
      reasoningLevel: "high",
    });

    // ED4(c): User manually switches to "accept-edits"; rerender with same settingsRevision does NOT call setSelection
    composer.setSelectionState({
      providerId: "providerA",
      projectId: "proj_demo",
      permissionMode: "accept-edits",
      reasoningLevel: "high",
    });
    reconcileComposers({
      composers: [composer.handle],
      settings,
      providersById,
      sidebarThreadsById,
      state,
    });
    await Promise.resolve();
    expect(composer.setSelectionSpy).toHaveBeenCalledTimes(1);
    expect(composer.handle.selection?.permissionMode).toBe("accept-edits");

    // ED4(b): Switch providerA -> providerB
    composer.setSelectionState({
      providerId: "providerB",
      projectId: "proj_demo",
      permissionMode: "auto",
    });
    reconcileComposers({
      composers: [composer.handle],
      settings,
      providersById,
      sidebarThreadsById,
      state,
    });
    await Promise.resolve();
    expect(composer.setSelectionSpy).toHaveBeenCalledTimes(2);
    expect(composer.setSelectionSpy).toHaveBeenLastCalledWith({
      permissionMode: "accept-edits",
      reasoningLevel: "medium",
    });

    // ED4(b): Switch back providerB -> providerA -> re-applies providerA's effective rule!
    composer.setSelectionState({
      providerId: "providerA",
      projectId: "proj_demo",
      permissionMode: "accept-edits",
      reasoningLevel: "medium",
    });
    reconcileComposers({
      composers: [composer.handle],
      settings,
      providersById,
      sidebarThreadsById,
      state,
    });
    await Promise.resolve();
    expect(composer.setSelectionSpy).toHaveBeenCalledTimes(3);
    expect(composer.setSelectionSpy).toHaveBeenLastCalledWith({
      permissionMode: "full",
      reasoningLevel: "high",
    });

    // Switch projectId in new-thread -> applies proj_alt rule ("auto")
    composer.setScope({ kind: "new-thread", projectId: "proj_alt" });
    composer.setSelectionState({
      providerId: "providerA",
      projectId: "proj_alt",
      permissionMode: "full",
      reasoningLevel: "high",
    });
    reconcileComposers({
      composers: [composer.handle],
      settings,
      providersById,
      sidebarThreadsById,
      state,
    });
    await Promise.resolve();
    expect(composer.setSelectionSpy).toHaveBeenCalledTimes(4);
    expect(composer.setSelectionSpy).toHaveBeenLastCalledWith({
      permissionMode: "auto",
    });

    // ED4(d): User overrides manually, then submits -> stamp clears, next new thread applies defaults again
    composer.setScope({ kind: "new-thread", projectId: "proj_demo" });
    composer.setSelectionState({
      providerId: "providerA",
      projectId: "proj_demo",
      permissionMode: "full",
      reasoningLevel: "high",
    });
    reconcileComposers({
      composers: [composer.handle],
      settings,
      providersById,
      sidebarThreadsById,
      state,
    });
    // Manual override to accept-edits
    composer.setSelectionState({
      providerId: "providerA",
      projectId: "proj_demo",
      permissionMode: "accept-edits",
      reasoningLevel: "high",
    });
    reconcileComposers({
      composers: [composer.handle],
      settings,
      providersById,
      sidebarThreadsById,
      state,
    });
    expect(composer.setSelectionSpy).toHaveBeenCalledTimes(4);

    // Submission fires -> clears active new-thread stamp
    composer.triggerSubmitted();
    reconcileComposers({
      composers: [composer.handle],
      settings,
      providersById,
      sidebarThreadsById,
      state,
    });
    await Promise.resolve();
    expect(composer.setSelectionSpy).toHaveBeenCalledTimes(5);
    expect(composer.setSelectionSpy).toHaveBeenLastCalledWith({
      permissionMode: "full",
    });

    unsub();
  });

  it("ED4(e): enforces upgradeExistingAuto modes (off, from-auto, always) for thread composers without passing providerId", async () => {
    const sidebarThreadsById = new Map<string, { projectId: string }>([
      ["thr_demo1", { projectId: "proj_demo" }],
      ["thr_demo2", { projectId: "proj_demo" }],
    ]);

    const baseSettings: ExecutionDefaultsSettings = {
      ...DEFAULT_EXECUTION_SETTINGS,
      defaultPermissionMode: "full",
      defaultReasoningLevel: "high",
      defaultServiceTier: "fast",
      rules: JSON.stringify({
        providers: {
          "claude-code": { model: "claude-sonnet-demo" },
        },
      }),
    };

    // 1. upgradeExistingAuto = "off" -> never calls setSelection
    const stateOff = createComposerDefaultsRuntimeState();
    const threadOff = createMockComposer(
      "thread:thr_demo1",
      { kind: "thread", threadId: "thr_demo1" },
      { providerId: "claude-code", permissionMode: "auto" },
    );
    reconcileComposers({
      composers: [threadOff.handle],
      settings: { ...baseSettings, upgradeExistingAuto: "off" },
      providersById,
      sidebarThreadsById,
      state: stateOff,
    });
    await Promise.resolve();
    expect(threadOff.setSelectionSpy).not.toHaveBeenCalled();

    // 2. upgradeExistingAuto = "from-auto" -> upgrades "auto" -> "full" (only permissionMode), leaves "accept-edits" untouched
    const stateFromAuto = createComposerDefaultsRuntimeState();
    const threadInAuto = createMockComposer(
      "thread:thr_demo1",
      { kind: "thread", threadId: "thr_demo1" },
      {
        providerId: "claude-code",
        permissionMode: "auto",
        reasoningLevel: "medium",
      },
    );
    const threadInAcceptEdits = createMockComposer(
      "thread:thr_demo2",
      { kind: "thread", threadId: "thr_demo2" },
      {
        providerId: "claude-code",
        permissionMode: "accept-edits",
        reasoningLevel: "medium",
      },
    );
    const queuedComposer = createMockComposer(
      "queued:q1",
      { kind: "queued-message", threadId: "thr_demo1", queuedMessageId: "q1" },
      { providerId: "claude-code", permissionMode: "auto" },
    );

    reconcileComposers({
      composers: [
        threadInAuto.handle,
        threadInAcceptEdits.handle,
        queuedComposer.handle,
      ],
      settings: { ...baseSettings, upgradeExistingAuto: "from-auto" },
      providersById,
      sidebarThreadsById,
      state: stateFromAuto,
    });
    await Promise.resolve();

    expect(threadInAuto.setSelectionSpy).toHaveBeenCalledTimes(1);
    expect(threadInAuto.setSelectionSpy).toHaveBeenCalledWith({
      permissionMode: "full",
    });
    expect(threadInAcceptEdits.setSelectionSpy).not.toHaveBeenCalled();
    expect(queuedComposer.setSelectionSpy).not.toHaveBeenCalled();

    // Even if user later manually switches threadInAcceptEdits to "auto", stamp prevents reverting it
    threadInAcceptEdits.setSelectionState({
      providerId: "claude-code",
      permissionMode: "auto",
      reasoningLevel: "medium",
    });
    reconcileComposers({
      composers: [threadInAuto.handle, threadInAcceptEdits.handle],
      settings: { ...baseSettings, upgradeExistingAuto: "from-auto" },
      providersById,
      sidebarThreadsById,
      state: stateFromAuto,
    });
    await Promise.resolve();
    expect(threadInAuto.setSelectionSpy).toHaveBeenCalledTimes(1);
    expect(threadInAcceptEdits.setSelectionSpy).not.toHaveBeenCalled();

    // 3. upgradeExistingAuto = "always" -> syncs differing fields once, never includes providerId
    const stateAlways = createComposerDefaultsRuntimeState();
    const threadAlways = createMockComposer(
      "thread:thr_demo1",
      { kind: "thread", threadId: "thr_demo1" },
      {
        providerId: "claude-code",
        permissionMode: "accept-edits",
        reasoningLevel: "medium",
        serviceTier: "default",
      },
    );
    reconcileComposers({
      composers: [threadAlways.handle],
      settings: { ...baseSettings, upgradeExistingAuto: "always" },
      providersById,
      sidebarThreadsById,
      state: stateAlways,
    });
    await Promise.resolve();
    expect(threadAlways.setSelectionSpy).toHaveBeenCalledTimes(1);
    const patch = threadAlways.setSelectionSpy.mock.calls[0]?.[0] as Record<
      string,
      unknown
    >;
    expect(patch).toEqual({
      permissionMode: "full",
      reasoningLevel: "high",
      serviceTier: "fast",
      model: "claude-sonnet-demo",
    });
    expect("providerId" in patch).toBe(false);
    expect("projectId" in patch).toBe(false);
    expect("environment" in patch).toBe(false);

    // Rerender does not re-apply
    reconcileComposers({
      composers: [threadAlways.handle],
      settings: { ...baseSettings, upgradeExistingAuto: "always" },
      providersById,
      sidebarThreadsById,
      state: stateAlways,
    });
    expect(threadAlways.setSelectionSpy).toHaveBeenCalledTimes(1);

    // 4. setSelection rejection is caught cleanly without crashing and clears inFlightStamps
    const warnings: string[] = [];
    const stateErr = createComposerDefaultsRuntimeState();
    const failingComposer = createMockComposer(
      "new-thread-failing",
      { kind: "new-thread", projectId: "proj_demo" },
      { providerId: "claude-code", projectId: "proj_demo", permissionMode: "auto" },
      async () => {
        throw new Error("This composer is no longer available");
      },
    );
    reconcileComposers({
      composers: [failingComposer.handle],
      settings: baseSettings,
      providersById,
      sidebarThreadsById,
      state: stateErr,
      onWarn: (msg) => warnings.push(msg),
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("This composer is no longer available");
    expect(stateErr.inFlightStamps.size).toBe(0);
  });

  it("ED4(f): ExecutionDefaultsSettings renders live providers, projects from sdk.projects.list, and saves rules via updateRules RPC", async () => {
    const app = await loadPluginApp(() => import("../app.js"));
    expect(app.settingsSections).toHaveLength(1);
    expect(app.settingsSections[0]?.id).toBe("execution-defaults");

    const slot = renderSlot(
      app.settingsSections[0]!,
      {},
      {
        settings: {
          enabled: true,
          defaultPermissionMode: "full",
          defaultReasoningLevel: "",
          defaultServiceTier: "inherit",
          upgradeExistingAuto: "off",
          rules: "{}",
        },
        providers: {
          status: "ready",
          providers: [providerClaude, providerLimited],
        },
        sdk: {
          projects: {
            list: async () =>
              [
                { id: "proj_demo", name: "Demo Project" },
                { id: "proj_alt", name: "Example Project" },
              ] as never,
          },
        },
        rpc: {
          updateRules: async (input: unknown) => ({
            ok: true,
            rules: (input as { rules: string }).rules,
            errors: [],
            registeredProviders: ["claude-code", "demo-limited"],
          }),
          syncProviders: async () => ({
            registeredProviders: ["claude-code", "demo-limited"],
            newlyRegistered: ["demo-limited"],
            total: 2,
          }),
          getEffectivePreview: async () => ({
            enabled: true,
            providerId: "claude-code",
            projectId: null,
            providerKnown: true,
            resolved: { enabled: true, env: {}, sources: { env: {} } },
            adapted: {},
            sources: { env: {} },
            validationErrors: [],
            registeredProviders: ["claude-code"],
          }),
        },
      },
    );

    try {
      // Live providers from experimental_useProviders()
      expect(await slot.findByText("Claude Code")).toBeTruthy();
      expect(await slot.findByText("Demo Limited")).toBeTruthy();

      // Projects loaded from sdk.projects.list()
      await waitFor(() => {
        expect(slot.getByText("Demo Project (proj_demo)")).toBeTruthy();
      });

      // Configure permission mode override for claude-code
      const claudeModeSelect = slot.getByLabelText(
        "claude-code permission mode",
      );
      await act(async () => {
        fireEvent.change(claudeModeSelect, { target: { value: "accept-edits" } });
      });

      // Save rules via RPC updateRules
      const saveButton = slot.getByRole("button", { name: "Save rules" });
      await act(async () => {
        fireEvent.click(saveButton);
      });

      await waitFor(() => {
        expect(slot.getByText("Rules saved.")).toBeTruthy();
      });

      const updateCall = slot.inspection.rpcCalls.find(
        (call) => call.method === "updateRules",
      );
      expect(updateCall).toBeDefined();
      const sentRules = JSON.parse(
        (updateCall?.input as { rules: string }).rules,
      );
      expect(sentRules.providers["claude-code"].permissionMode).toBe(
        "accept-edits",
      );

      // Sync providers via RPC syncProviders
      const syncButton = slot.getByRole("button", { name: "Sync providers" });
      await act(async () => {
        fireEvent.click(syncButton);
      });
      await waitFor(() => {
        expect(slot.getByText(/Synced 2 provider\(s\)/)).toBeTruthy();
      });
    } finally {
      slot.lifecycle.unmount();
    }
  });
});

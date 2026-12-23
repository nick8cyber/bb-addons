import { useEffect, useMemo, useState } from "react";
import {
  experimental_useProviders,
  useRpc,
  useSdk,
  useSettings,
} from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "../../server.js";
import {
  adaptToProviderCapabilities,
  isValidProviderPattern,
  normalizeSettings,
  parseAndValidateRules,
  resolveExecutionRule,
  validateEnvMap,
  type EnvPatchMap,
  type PermissionMode,
  type PolicyValidationError,
  type ProjectRule,
  type ProviderRule,
  type RulesDocument,
} from "../policy.js";
import {
  SETTINGS_INLINE_SELECT_CLASS,
  SettingsList,
  SettingsListAction,
  SettingsListItem,
  SettingsListMessage,
} from "./settings-section.js";

interface ProjectSummary {
  id: string;
  name: string;
}

function cleanProviderRule(rule: ProviderRule): ProviderRule | undefined {
  const cleaned: ProviderRule = {};
  if (rule.permissionMode !== undefined) {
    cleaned.permissionMode = rule.permissionMode;
  }
  if (rule.reasoningLevel && rule.reasoningLevel.trim().length > 0) {
    cleaned.reasoningLevel = rule.reasoningLevel.trim();
  }
  if (rule.serviceTier && rule.serviceTier.trim().length > 0) {
    cleaned.serviceTier = rule.serviceTier.trim();
  }
  if (rule.model && rule.model.trim().length > 0) {
    cleaned.model = rule.model.trim();
  }
  if (rule.env && Object.keys(rule.env).length > 0) {
    cleaned.env = { ...rule.env };
  }
  return Object.keys(cleaned).length > 0 ? cleaned : undefined;
}

function cleanProjectRule(rule: ProjectRule): ProjectRule | undefined {
  const base = cleanProviderRule(rule) ?? {};
  const cleaned: ProjectRule = { ...base };
  if (rule.providers) {
    const nextProviders: Record<string, ProviderRule> = {};
    for (const [key, value] of Object.entries(rule.providers)) {
      const cleanedChild = cleanProviderRule(value);
      if (cleanedChild) {
        nextProviders[key] = cleanedChild;
      }
    }
    if (Object.keys(nextProviders).length > 0) {
      cleaned.providers = nextProviders;
    }
  }
  return Object.keys(cleaned).length > 0 ? cleaned : undefined;
}

function serializeRulesDoc(doc: RulesDocument): string {
  const normalized: RulesDocument = {};
  if (doc.env && Object.keys(doc.env).length > 0) {
    normalized.env = doc.env;
  }
  if (doc.providers && Object.keys(doc.providers).length > 0) {
    normalized.providers = doc.providers;
  }
  if (doc.projects && Object.keys(doc.projects).length > 0) {
    normalized.projects = doc.projects;
  }
  return JSON.stringify(normalized, null, 2);
}

interface EnvEditorProps {
  env: EnvPatchMap | undefined;
  allowUnset: boolean;
  pathPrefix: string;
  onChange: (nextEnv: EnvPatchMap | undefined) => void;
}

function EnvEditor({
  env,
  allowUnset,
  pathPrefix,
  onChange,
}: EnvEditorProps) {
  const [newKey, setNewKey] = useState("");
  const [newValue, setNewValue] = useState("");
  const [unsetMode, setUnsetMode] = useState(false);
  const [inputError, setInputError] = useState<string | null>(null);

  const entries = Object.entries(env ?? {}).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );

  function handleAdd() {
    const trimmedKey = newKey.trim();
    const candidateValue: string | null =
      allowUnset && unsetMode ? null : newValue;
    const validation = validateEnvMap(
      { [trimmedKey]: candidateValue },
      pathPrefix,
    );
    if (validation.errors.length > 0) {
      setInputError(validation.errors[0]!.message);
      return;
    }
    setInputError(null);
    onChange({ ...(env ?? {}), [trimmedKey]: candidateValue });
    setNewKey("");
    setNewValue("");
    setUnsetMode(false);
  }

  function handleRemove(key: string) {
    const next = { ...(env ?? {}) };
    delete next[key];
    onChange(Object.keys(next).length > 0 ? next : undefined);
  }

  return (
    <div className="space-y-2">
      {entries.length > 0 && (
        <div className="space-y-1">
          {entries.map(([key, value]) => (
            <div
              key={key}
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-background px-2.5 py-1.5 text-xs"
            >
              <div className="min-w-0 truncate font-mono text-foreground">
                <span>{key}</span>
                <span className="text-muted-foreground">
                  {value === null ? " = null (unset)" : ` = ${value}`}
                </span>
              </div>
              <button
                type="button"
                onClick={() => handleRemove(key)}
                className="rounded border border-border px-2 py-0.5 text-xs text-muted-foreground hover:bg-accent hover:text-accent-foreground"
              >
                Remove
              </button>
            </div>
          ))}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <input
          type="text"
          aria-label={`${pathPrefix} variable name`}
          placeholder="ENV_NAME"
          value={newKey}
          onChange={(e) => setNewKey(e.target.value)}
          className="h-8 w-36 rounded-md border border-input bg-background px-2 font-mono text-xs text-foreground focus:outline-none focus:ring-1 focus:ring-ring"
        />
        {(!allowUnset || !unsetMode) && (
          <input
            type="text"
            aria-label={`${pathPrefix} variable value`}
            placeholder="VALUE"
            value={newValue}
            onChange={(e) => setNewValue(e.target.value)}
            className="h-8 min-w-36 flex-1 rounded-md border border-input bg-background px-2 font-mono text-xs text-foreground focus:outline-none focus:ring-1 focus:ring-ring"
          />
        )}
        {allowUnset && (
          <label className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
            <input
              type="checkbox"
              checked={unsetMode}
              onChange={(e) => setUnsetMode(e.target.checked)}
            />
            Unset (null)
          </label>
        )}
        <button
          type="button"
          onClick={handleAdd}
          className="h-8 rounded-md border border-border bg-background px-2.5 text-xs font-medium text-foreground hover:bg-accent hover:text-accent-foreground"
        >
          Add env
        </button>
      </div>
      {inputError && (
        <div className="text-xs text-destructive" role="alert">
          {inputError}
        </div>
      )}
    </div>
  );
}

interface RuleFieldsEditorProps {
  labelPrefix: string;
  rule: ProviderRule;
  permissionOptions?: readonly PermissionMode[];
  reasoningOptions?: readonly { id: string; label?: string }[];
  serviceTierOptions?: readonly { id: string; label?: string }[];
  supportsServiceTier?: boolean;
  allowEnvUnset: boolean;
  envPathPrefix: string;
  onChange: (nextRule: ProviderRule) => void;
}

function RuleFieldsEditor({
  labelPrefix,
  rule,
  permissionOptions = ["full", "auto", "accept-edits"],
  reasoningOptions,
  serviceTierOptions,
  supportsServiceTier = true,
  allowEnvUnset,
  envPathPrefix,
  onChange,
}: RuleFieldsEditorProps) {
  return (
    <div className="space-y-2.5">
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <label className="flex flex-col gap-1 text-xs text-muted-foreground">
          <span>Permission mode</span>
          <select
            aria-label={`${labelPrefix} permission mode`}
            className={SETTINGS_INLINE_SELECT_CLASS}
            value={rule.permissionMode ?? ""}
            onChange={(e) => {
              const value = e.target.value;
              onChange({
                ...rule,
                permissionMode:
                  value === "" ? undefined : (value as PermissionMode),
              });
            }}
          >
            <option value="">Inherit</option>
            {permissionOptions.map((mode) => (
              <option key={mode} value={mode}>
                {mode}
              </option>
            ))}
          </select>
        </label>

        <label className="flex flex-col gap-1 text-xs text-muted-foreground">
          <span>Reasoning level</span>
          {reasoningOptions && reasoningOptions.length > 0 ? (
            <select
              aria-label={`${labelPrefix} reasoning level`}
              className={SETTINGS_INLINE_SELECT_CLASS}
              value={rule.reasoningLevel ?? ""}
              onChange={(e) => {
                const value = e.target.value;
                onChange({
                  ...rule,
                  reasoningLevel: value === "" ? undefined : value,
                });
              }}
            >
              <option value="">Inherit</option>
              {reasoningOptions.map((level) => (
                <option key={level.id} value={level.id}>
                  {level.label ?? level.id}
                </option>
              ))}
            </select>
          ) : (
            <input
              type="text"
              aria-label={`${labelPrefix} reasoning level`}
              placeholder="Inherit (empty)"
              value={rule.reasoningLevel ?? ""}
              onChange={(e) => {
                const value = e.target.value;
                onChange({
                  ...rule,
                  reasoningLevel: value.trim() === "" ? undefined : value,
                });
              }}
              className="h-8 rounded-md border border-input bg-background px-2.5 text-xs text-foreground focus:outline-none focus:ring-1 focus:ring-ring"
            />
          )}
        </label>

        <label className="flex flex-col gap-1 text-xs text-muted-foreground">
          <span>Service tier</span>
          <select
            aria-label={`${labelPrefix} service tier`}
            className={SETTINGS_INLINE_SELECT_CLASS}
            disabled={!supportsServiceTier}
            value={rule.serviceTier ?? ""}
            onChange={(e) => {
              const value = e.target.value;
              onChange({
                ...rule,
                serviceTier: value === "" ? undefined : value,
              });
            }}
          >
            <option value="">Inherit</option>
            {(serviceTierOptions && serviceTierOptions.length > 0
              ? serviceTierOptions
              : [
                  { id: "default", label: "Default" },
                  { id: "fast", label: "Fast" },
                ]
            ).map((tier) => (
              <option key={tier.id} value={tier.id}>
                {tier.label ?? tier.id}
              </option>
            ))}
          </select>
        </label>

        <label className="flex flex-col gap-1 text-xs text-muted-foreground">
          <span>Model</span>
          <input
            type="text"
            aria-label={`${labelPrefix} model`}
            placeholder="Inherit (empty)"
            value={rule.model ?? ""}
            onChange={(e) => {
              const value = e.target.value;
              onChange({
                ...rule,
                model: value.trim() === "" ? undefined : value,
              });
            }}
            className="h-8 rounded-md border border-input bg-background px-2.5 text-xs text-foreground focus:outline-none focus:ring-1 focus:ring-ring"
          />
        </label>
      </div>

      <EnvEditor
        env={rule.env}
        allowUnset={allowEnvUnset}
        pathPrefix={envPathPrefix}
        onChange={(nextEnv) => onChange({ ...rule, env: nextEnv })}
      />
    </div>
  );
}

export function ExecutionDefaultsSettings() {
  const settingsState = useSettings();
  const providersState = experimental_useProviders();
  const sdk = useSdk();
  const rpc = useRpc<typeof rpcContract>();

  const normalizedSettings = useMemo(
    () => normalizeSettings(settingsState.values),
    [settingsState.values],
  );
  const parsedFromSettings = useMemo(
    () => parseAndValidateRules(normalizedSettings.rules),
    [normalizedSettings.rules],
  );

  const [draftDoc, setDraftDoc] = useState<RulesDocument>(
    parsedFromSettings.document,
  );
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const [serverErrors, setServerErrors] = useState<PolicyValidationError[]>([]);

  const [syncing, setSyncing] = useState(false);
  const [registeredProviders, setRegisteredProviders] = useState<string[]>([]);
  const [syncMessage, setSyncMessage] = useState<string | null>(null);

  const [projectsStatus, setProjectsStatus] = useState<
    "loading" | "ready" | "error"
  >("loading");
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [projectsError, setProjectsError] = useState<string | null>(null);

  const [newWildcardPattern, setNewWildcardPattern] = useState("acp-*");
  const [wildcardError, setWildcardError] = useState<string | null>(null);

  const [selectedProjectToAdd, setSelectedProjectToAdd] = useState("");
  const [projectProviderInputByProject, setProjectProviderInputByProject] =
    useState<Record<string, string>>({});

  useEffect(() => {
    if (!dirty) {
      setDraftDoc(parsedFromSettings.document);
    }
  }, [parsedFromSettings.document, dirty]);

  useEffect(() => {
    let cancelled = false;
    setProjectsStatus("loading");
    setProjectsError(null);
    Promise.resolve(sdk.projects.list())
      .then((list) => {
        if (cancelled) return;
        const mapped = Array.isArray(list)
          ? list.map((project) => ({
              id: project.id,
              name: project.name || project.id,
            }))
          : [];
        setProjects(mapped);
        setProjectsStatus("ready");
      })
      .catch((err) => {
        if (cancelled) return;
        setProjectsError(err instanceof Error ? err.message : String(err));
        setProjectsStatus("error");
      });
    return () => {
      cancelled = true;
    };
  }, [sdk]);

  const draftSettings = useMemo(
    () => ({
      ...normalizedSettings,
      rules: serializeRulesDoc(draftDoc),
    }),
    [normalizedSettings, draftDoc],
  );

  const draftValidation = useMemo(
    () => parseAndValidateRules(draftSettings.rules),
    [draftSettings.rules],
  );

  const combinedErrors = useMemo(() => {
    const list: PolicyValidationError[] = [];
    if (!dirty && parsedFromSettings.errors.length > 0) {
      list.push(...parsedFromSettings.errors);
    }
    list.push(...draftValidation.errors, ...serverErrors);
    return list;
  }, [dirty, parsedFromSettings.errors, draftValidation.errors, serverErrors]);

  function updateDraft(updater: (current: RulesDocument) => RulesDocument) {
    setDirty(true);
    setSaveMessage(null);
    setServerErrors([]);
    setDraftDoc((prev) => updater(prev));
  }

  function setProviderRule(providerKey: string, nextRule: ProviderRule) {
    updateDraft((current) => {
      const nextProviders = { ...(current.providers ?? {}) };
      const cleaned = cleanProviderRule(nextRule);
      if (cleaned) {
        nextProviders[providerKey] = cleaned;
      } else {
        delete nextProviders[providerKey];
      }
      return {
        ...current,
        providers:
          Object.keys(nextProviders).length > 0 ? nextProviders : undefined,
      };
    });
  }

  function handleAddWildcard() {
    const pattern = newWildcardPattern.trim();
    if (!pattern.includes("*") || !isValidProviderPattern(pattern)) {
      setWildcardError(
        'Wildcard pattern must end with a single "*", for example "acp-*"',
      );
      return;
    }
    setWildcardError(null);
    updateDraft((current) => ({
      ...current,
      providers: {
        ...(current.providers ?? {}),
        [pattern]: current.providers?.[pattern] ?? {},
      },
    }));
    setNewWildcardPattern("");
  }

  function handleRemoveWildcard(pattern: string) {
    updateDraft((current) => {
      const nextProviders = { ...(current.providers ?? {}) };
      delete nextProviders[pattern];
      return {
        ...current,
        providers:
          Object.keys(nextProviders).length > 0 ? nextProviders : undefined,
      };
    });
  }

  function handleAddProjectRule() {
    const projectId = selectedProjectToAdd.trim();
    if (!projectId) return;
    updateDraft((current) => ({
      ...current,
      projects: {
        ...(current.projects ?? {}),
        [projectId]: current.projects?.[projectId] ?? {},
      },
    }));
    setSelectedProjectToAdd("");
  }

  function setProjectRule(projectId: string, nextRule: ProjectRule) {
    updateDraft((current) => {
      const nextProjects = { ...(current.projects ?? {}) };
      const cleaned = cleanProjectRule(nextRule);
      if (cleaned) {
        nextProjects[projectId] = cleaned;
      } else {
        nextProjects[projectId] = {};
      }
      return {
        ...current,
        projects: nextProjects,
      };
    });
  }

  function removeProjectRule(projectId: string) {
    updateDraft((current) => {
      const nextProjects = { ...(current.projects ?? {}) };
      delete nextProjects[projectId];
      return {
        ...current,
        projects:
          Object.keys(nextProjects).length > 0 ? nextProjects : undefined,
      };
    });
  }

  function addProjectProviderOverride(projectId: string) {
    const rawPattern = (projectProviderInputByProject[projectId] ?? "").trim();
    if (!isValidProviderPattern(rawPattern)) return;
    updateDraft((current) => {
      const existing = current.projects?.[projectId] ?? {};
      return {
        ...current,
        projects: {
          ...(current.projects ?? {}),
          [projectId]: {
            ...existing,
            providers: {
              ...(existing.providers ?? {}),
              [rawPattern]: existing.providers?.[rawPattern] ?? {},
            },
          },
        },
      };
    });
    setProjectProviderInputByProject((prev) => ({ ...prev, [projectId]: "" }));
  }

  async function handleSave() {
    setSaving(true);
    setSaveMessage(null);
    setSyncMessage(null);
    setServerErrors([]);
    try {
      const serialized = serializeRulesDoc(draftDoc);
      const response = await rpc.call("updateRules", { rules: serialized });
      setRegisteredProviders(response.registeredProviders);
      if (!response.ok) {
        setServerErrors(response.errors);
        setSaveMessage("Rules rejected by server validation.");
        return;
      }
      const nextParsed = parseAndValidateRules(response.rules);
      setDraftDoc(nextParsed.document);
      setDirty(false);
      setSaveMessage("Rules saved.");
    } catch (err) {
      setSaveMessage(
        `Failed to save rules: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setSaving(false);
    }
  }

  async function handleSyncProviders() {
    setSyncing(true);
    setSaveMessage(null);
    setSyncMessage(null);
    try {
      const result = await rpc.call("syncProviders", {});
      setRegisteredProviders(result.registeredProviders);
      setSyncMessage(
        `Synced ${result.total} provider(s)${
          result.newlyRegistered.length > 0
            ? ` (+${result.newlyRegistered.length} new)`
            : ""
        }.`,
      );
    } catch (err) {
      setSyncMessage(
        `Sync failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setSyncing(false);
    }
  }

  const wildcardEntries = Object.entries(draftDoc.providers ?? {}).filter(
    ([key]) => key.includes("*"),
  );
  const projectEntries = Object.entries(draftDoc.projects ?? {});
  const projectsById = useMemo(
    () => new Map(projects.map((p) => [p.id, p])),
    [projects],
  );

  return (
    <div className="space-y-5">
      {combinedErrors.length > 0 && (
        <SettingsList title="Policy validation errors">
          {combinedErrors.map((err, idx) => (
            <SettingsListMessage
              key={`${err.code}-${err.path}-${idx}`}
              tone="error"
            >
              [{err.code}] {err.path}: {err.message}
            </SettingsListMessage>
          ))}
        </SettingsList>
      )}

      <SettingsList
        title="Actions & provider env sync"
        description="Save validated JSON rules to the BB server or sync registered providers for env injection."
      >
        <SettingsListItem
          title="Save & sync"
          meta={[
            dirty ? "Unsaved changes" : "Synced with server settings",
            registeredProviders.length > 0
              ? `Covered: ${registeredProviders.join(", ")}`
              : "Click Sync providers to inspect covered providers",
          ]}
          description={saveMessage ?? syncMessage ?? undefined}
          control={
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void handleSyncProviders()}
                disabled={syncing}
                className="h-8 rounded-md border border-border bg-background px-3 text-xs font-medium text-foreground hover:bg-accent hover:text-accent-foreground disabled:opacity-50"
              >
                {syncing ? "Syncing..." : "Sync providers"}
              </button>
              <button
                type="button"
                onClick={() => void handleSave()}
                disabled={saving || draftValidation.errors.length > 0}
                className="h-8 rounded-md border border-border bg-primary px-3 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
              >
                {saving ? "Saving..." : "Save rules"}
              </button>
            </div>
          }
        />
      </SettingsList>

      <SettingsList
        title="Global environment variables"
        description="Applied to all providers unless overridden or unset (null) in a narrower layer."
      >
        <SettingsListItem title="Global env">
          <EnvEditor
            env={draftDoc.env}
            allowUnset={false}
            pathPrefix="rules.env"
            onChange={(nextEnv) =>
              updateDraft((current) => ({ ...current, env: nextEnv }))
            }
          />
        </SettingsListItem>
      </SettingsList>

      <SettingsList
        title="Registered providers"
        description="Live providers from BB with their real capabilities and effective resolved defaults."
      >
        {providersState.status === "loading" && (
          <SettingsListMessage>Loading registered providers...</SettingsListMessage>
        )}
        {providersState.status === "error" && (
          <SettingsListMessage tone="error">
            Failed to load providers from BB.
          </SettingsListMessage>
        )}
        {providersState.status === "ready" &&
          providersState.providers.length === 0 && (
            <SettingsListMessage>
              No registered providers reported.
            </SettingsListMessage>
          )}
        {providersState.status === "ready" &&
          providersState.providers.map((provider) => {
            const effective = resolveExecutionRule(
              draftSettings,
              { providerId: provider.id },
              draftDoc,
            );
            const adapted = adaptToProviderCapabilities(effective, provider);
            const reasoningSummary =
              provider.reasoningLevels && provider.reasoningLevels.length > 0
                ? provider.reasoningLevels.map((level) => level.id).join(", ")
                : "none";
            const effectiveSummary = [
              `mode: ${adapted.permissionMode ?? "inherit"}${
                effective.sources.permissionMode
                  ? ` (${effective.sources.permissionMode})`
                  : ""
              }`,
              adapted.reasoningLevel
                ? `reasoning: ${adapted.reasoningLevel}`
                : null,
              adapted.serviceTier ? `tier: ${adapted.serviceTier}` : null,
              adapted.model ? `model: ${adapted.model}` : null,
            ]
              .filter((part): part is string => part !== null)
              .join(" · ");

            return (
              <SettingsListItem
                key={provider.id}
                title={provider.displayName}
                meta={[
                  provider.id,
                  `modes: ${provider.capabilities.permissionModes.join(", ") || "none"}`,
                  `reasoning: ${reasoningSummary}`,
                  `serviceTier: ${provider.capabilities.supportsServiceTier ? "yes" : "no"}`,
                ]}
                description={`Effective: ${effectiveSummary}`}
              >
                <RuleFieldsEditor
                  labelPrefix={provider.id}
                  rule={draftDoc.providers?.[provider.id] ?? {}}
                  permissionOptions={provider.capabilities.permissionModes}
                  reasoningOptions={provider.reasoningLevels}
                  serviceTierOptions={provider.serviceTiers}
                  supportsServiceTier={provider.capabilities.supportsServiceTier}
                  allowEnvUnset={true}
                  envPathPrefix={`rules.providers.${provider.id}.env`}
                  onChange={(nextRule) => setProviderRule(provider.id, nextRule)}
                />
              </SettingsListItem>
            );
          })}
      </SettingsList>

      <SettingsList
        title="Wildcard provider rules"
        description='Suffix patterns ending in "*" (e.g. "acp-*") match current and future providers by longest prefix.'
      >
        {wildcardEntries.length === 0 && (
          <SettingsListMessage>No wildcard rules configured.</SettingsListMessage>
        )}
        {wildcardEntries.map(([pattern, rule]) => (
          <SettingsListItem
            key={pattern}
            title={pattern}
            control={
              <button
                type="button"
                onClick={() => handleRemoveWildcard(pattern)}
                className="rounded-md border border-border px-2 py-1 text-xs text-muted-foreground hover:bg-accent hover:text-accent-foreground"
              >
                Remove
              </button>
            }
          >
            <RuleFieldsEditor
              labelPrefix={pattern}
              rule={rule}
              allowEnvUnset={true}
              envPathPrefix={`rules.providers.${pattern}.env`}
              onChange={(nextRule) =>
                updateDraft((current) => ({
                  ...current,
                  providers: {
                    ...(current.providers ?? {}),
                    [pattern]: nextRule,
                  },
                }))
              }
            />
          </SettingsListItem>
        ))}
        <SettingsListItem
          title="Add wildcard pattern"
          error={wildcardError}
          control={
            <div className="flex items-center gap-2">
              <input
                type="text"
                aria-label="New wildcard provider pattern"
                placeholder="acp-*"
                value={newWildcardPattern}
                onChange={(e) => setNewWildcardPattern(e.target.value)}
                className="h-8 w-36 rounded-md border border-input bg-background px-2 font-mono text-xs text-foreground"
              />
              <button
                type="button"
                onClick={handleAddWildcard}
                className="h-8 rounded-md border border-border bg-background px-2.5 text-xs font-medium text-foreground hover:bg-accent hover:text-accent-foreground"
              >
                Add pattern
              </button>
            </div>
          }
        />
      </SettingsList>

      <SettingsList
        title="Per-project overrides"
        description="Project rules override global and provider rules; nested project provider overrides have the highest priority."
        dividers={false}
      >
        {projectsStatus === "loading" && (
          <SettingsListMessage>Loading projects...</SettingsListMessage>
        )}
        {projectsStatus === "error" && (
          <SettingsListMessage tone="error">
            Failed to load projects: {projectsError}
          </SettingsListMessage>
        )}
        {projectEntries.length === 0 && projectsStatus === "ready" && (
          <SettingsListMessage>
            No project-specific overrides configured.
          </SettingsListMessage>
        )}
        {projectEntries.map(([projectId, projectRule]) => {
          const projectName = projectsById.get(projectId)?.name ?? projectId;
          const nestedProviders = Object.entries(projectRule.providers ?? {});
          return (
            <SettingsListItem
              key={projectId}
              title={projectName}
              meta={[projectId]}
              control={
                <button
                  type="button"
                  onClick={() => removeProjectRule(projectId)}
                  className="rounded-md border border-border px-2 py-1 text-xs text-muted-foreground hover:bg-accent hover:text-accent-foreground"
                >
                  Remove project
                </button>
              }
            >
              <RuleFieldsEditor
                labelPrefix={`project ${projectId}`}
                rule={projectRule}
                allowEnvUnset={true}
                envPathPrefix={`rules.projects.${projectId}.env`}
                onChange={(nextBase) =>
                  setProjectRule(projectId, {
                    ...nextBase,
                    providers: projectRule.providers,
                  })
                }
              />

              {nestedProviders.length > 0 && (
                <div className="space-y-2 border-l border-border pl-3">
                  {nestedProviders.map(([provKey, provRule]) => (
                    <div key={provKey} className="space-y-2">
                      <div className="flex items-center justify-between text-xs font-medium text-foreground">
                        <span>Provider override: {provKey}</span>
                        <button
                          type="button"
                          onClick={() => {
                            const nextNested = {
                              ...(projectRule.providers ?? {}),
                            };
                            delete nextNested[provKey];
                            setProjectRule(projectId, {
                              ...projectRule,
                              providers:
                                Object.keys(nextNested).length > 0
                                  ? nextNested
                                  : undefined,
                            });
                          }}
                          className="text-muted-foreground hover:text-foreground"
                        >
                          Remove
                        </button>
                      </div>
                      <RuleFieldsEditor
                        labelPrefix={`project ${projectId} ${provKey}`}
                        rule={provRule}
                        allowEnvUnset={true}
                        envPathPrefix={`rules.projects.${projectId}.providers.${provKey}.env`}
                        onChange={(nextChild) =>
                          setProjectRule(projectId, {
                            ...projectRule,
                            providers: {
                              ...(projectRule.providers ?? {}),
                              [provKey]: nextChild,
                            },
                          })
                        }
                      />
                    </div>
                  ))}
                </div>
              )}

              <div className="flex items-center gap-2 pt-1">
                <input
                  type="text"
                  aria-label={`Add provider override for ${projectId}`}
                  placeholder="claude-code or acp-*"
                  value={projectProviderInputByProject[projectId] ?? ""}
                  onChange={(e) =>
                    setProjectProviderInputByProject((prev) => ({
                      ...prev,
                      [projectId]: e.target.value,
                    }))
                  }
                  className="h-8 w-44 rounded-md border border-input bg-background px-2 font-mono text-xs text-foreground"
                />
                <button
                  type="button"
                  onClick={() => addProjectProviderOverride(projectId)}
                  className="h-8 rounded-md border border-border bg-background px-2.5 text-xs font-medium text-foreground hover:bg-accent hover:text-accent-foreground"
                >
                  Add provider override
                </button>
              </div>
            </SettingsListItem>
          );
        })}

        {projectsStatus === "ready" && projects.length > 0 && (
          <SettingsListItem
            title="Add project rule"
            control={
              <div className="flex items-center gap-2">
                <select
                  aria-label="Select project to add rule"
                  className={SETTINGS_INLINE_SELECT_CLASS}
                  value={selectedProjectToAdd}
                  onChange={(e) => setSelectedProjectToAdd(e.target.value)}
                >
                  <option value="">Select project...</option>
                  {projects
                    .filter((project) => !draftDoc.projects?.[project.id])
                    .map((project) => (
                      <option key={project.id} value={project.id}>
                        {project.name} ({project.id})
                      </option>
                    ))}
                </select>
                <SettingsListAction
                  className="p-0"
                  onClick={handleAddProjectRule}
                  disabled={!selectedProjectToAdd}
                >
                  Add project
                </SettingsListAction>
              </div>
            }
          />
        )}
      </SettingsList>
    </div>
  );
}

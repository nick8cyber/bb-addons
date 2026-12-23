---
name: execution-defaults
description: "Inspect, resolve, and validate server-stored execution defaults (permissionMode, reasoningLevel, serviceTier, model) and safe provider environment variables across all BB providers and projects."
---

# Execution Defaults (`bb execution-defaults`)

Use this skill when diagnosing or configuring default execution settings (`permissionMode`, `reasoningLevel`, `serviceTier`, `model`) or safe provider environment variables (`env`) managed by the `execution-defaults` plugin.

## CLI commands

```bash
bb execution-defaults show [--json]
bb execution-defaults resolve --provider <provider-id> [--project <project-id>] [--json]
bb execution-defaults validate [--json]
```

Examples (synthetic fixtures):

```bash
bb execution-defaults show --json
bb execution-defaults resolve --provider claude-code --project proj_demo --json
bb execution-defaults resolve --provider acp-future-agent --json
bb execution-defaults validate --json
```

- `show`: displays active top-level settings, parsed `rules`, any validation errors, and the list of `registeredProviders` covered by `experimental_contributeEnv`.
- `resolve`: computes the effective rule for a provider (including unknown/future providers like `acp-future-agent`) and optional project, reports the winning layer (`sources`) for each field and env key, and adapts picker fields against live `ProviderInfo` when the provider is known.
- `validate`: exits `0` when the policy is valid and `1` if `rules` contains invalid JSON, unknown keys, malformed wildcard patterns, forbidden/invalid env names or values, or exceeds the 32-variable limit per provider.

## Rule cascade order (general to specific)

1. **Global** (`global` / `global.env`): top-level settings (`defaultPermissionMode`, `defaultReasoningLevel`, `defaultServiceTier`) plus `rules.env`.
2. **Global wildcard providers** (`provider-wildcard:<pattern>`): trailing-`*` keys in `rules.providers` matching `providerId`, ordered by ascending prefix length (`"*"` < `"acp-*"` < `"acp-web-*"`).
3. **Global exact provider** (`provider:<providerId>`): exact key in `rules.providers`.
4. **Project base** (`project:<projectId>`): base fields in `rules.projects[projectId]`.
5. **Project wildcard providers** (`project-provider-wildcard:<projectId>:<pattern>`): matching trailing-`*` keys in `rules.projects[projectId].providers`, ordered by ascending prefix length.
6. **Project exact provider** (`project-provider:<projectId>:<providerId>`): exact key in `rules.projects[projectId].providers`.

## Environment variable rules & denylist

- Env entries accumulate from top to bottom. Setting a key to `null` in a narrower layer deletes that key inherited from a broader layer; an even narrower layer can set it again.
- Variable names must match `/^[A-Z_][A-Z0-9_]{0,127}$/`.
- Values must be UTF-8 strings of at most `4096` bytes with no NUL (`\0`) bytes.
- At most `32` effective env entries are permitted per `(providerId, projectId)` combination.
- Blocked (case-insensitively, including `null` entries) and never injected:
  - System/shell paths: `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `TMPDIR`, `PWD`, `OLDPWD`
  - Dynamic loaders: `LD_PRELOAD`, any `LD_*`, any `DYLD_*`
  - Runtime/shell injection: `NODE_OPTIONS`, `NODE_PATH`, `ELECTRON_RUN_AS_NODE`, `PYTHONSTARTUP`, `PYTHONPATH`, `RUBYOPT`, `PERL5OPT`, `BASH_ENV`, `ENV`, `ZDOTDIR`
  - BB internal variables: any `BB_*`

## Settings & UI notes

- Safe default on install: `enabled: true`, `defaultPermissionMode: "inherit"`, `defaultReasoningLevel: ""`, `defaultServiceTier: "inherit"`, `upgradeExistingAuto: "off"`, `rules: "{}"` — changes nothing until configured.
- In `new-thread` composers, manual user overrides are preserved for the current `(projectId, providerId)` until submission or switching provider/project.
- For existing open threads (`scope.kind === "thread"`), `upgradeExistingAuto` controls behavior: `"off"` skips existing threads, `"from-auto"` upgrades `"auto"` once without touching `"accept-edits"` or other fields, and `"always"` syncs differing fields once when opened.
- Future providers (such as `acp-future-agent`) are lazily registered on `message.dispatch` so env rules apply from their very first turn without reloading the plugin.

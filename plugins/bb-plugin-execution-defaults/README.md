# bb-plugin-execution-defaults (`Execution Defaults`)

Unified, server-stored execution defaults (`permissionMode`, `reasoningLevel`, `serviceTier`, `model`) and safe provider environment variable injection (`env`) across all current and future BB providers.

## Features

- **Server-stored defaults across devices:** replaces per-browser `localStorage`-only permission mode defaults with centralized BB plugin settings, synchronized cleanly to `bb.promptbox.permission-mode` on change without clobbering manual picks.
- **Deterministic rule cascade:** `Global → Wildcard providers (e.g. acp-*, longest prefix wins) → Exact provider → Project base → Project wildcard providers → Project exact provider`.
- **Capability-aware UI adaptation:** adapts resolved defaults against each provider's live `ProviderInfo` (`capabilities.permissionModes` with deterministic fallbacks, top-level `reasoningLevels`, and `capabilities.supportsServiceTier` / `serviceTiers`).
- **Manual choice respected:** preserves manual overrides in `new-thread` composers until submission or switching provider/project, and supports opt-in one-shot migration of existing threads (`upgradeExistingAuto`: `off`, `from-auto`, `always`).
- **Safe env injection for current and future providers:** dynamically registers `experimental_contributeEnv` from SDK discovery, explicit rule keys, and synchronously on `message.dispatch` so new providers (such as `acp-future-agent`) receive their `env` on the very first turn.
- **Strict env security policy:** enforces `/^[A-Z_][A-Z0-9_]{0,127}$/`, `<= 4096` UTF-8 bytes, no NUL bytes, at most 32 effective entries per provider, and a hard case-insensitive denylist (`PATH`, `HOME`, `LD_*`, `DYLD_*`, `NODE_OPTIONS`, `BASH_ENV`, `BB_*`, etc.).

## Installation

```bash
bb plugin install ./plugins/bb-plugin-execution-defaults
```

Or from Git:

```bash
bb plugin install git:https://github.com/nick8cyber/bb-addons.git@main --plugin execution-defaults
```

## Settings

| Setting | Type | Default | Description |
| --- | --- | --- | --- |
| `enabled` | `boolean` | `true` | Global switch. When `false`, pickers, `localStorage`, and env injection are disabled. |
| `defaultPermissionMode` | `select` | `"inherit"` | `"inherit"`, `"full"`, `"auto"`, or `"accept-edits"`. |
| `defaultReasoningLevel` | `string` | `""` | Optional global reasoning level (e.g. `"high"`, `"medium"`, `"max"`). |
| `defaultServiceTier` | `select` | `"inherit"` | `"inherit"`, `"default"`, or `"fast"`. |
| `upgradeExistingAuto` | `select` | `"off"` | Policy for open existing threads: `"off"`, `"from-auto"`, or `"always"`. |
| `rules` | `string` (JSON) | `"{}"` | Extended rules for `env`, `providers` (exact and `prefix*` wildcards), and `projects`. |

Example `rules` JSON:

```json
{
  "env": {
    "APP_TIER": "staging",
    "DEMO_FLAG": "1"
  },
  "providers": {
    "acp-*": {
      "permissionMode": "full",
      "env": {
        "FOO_BAR": "hello"
      }
    },
    "claude-code": {
      "permissionMode": "full",
      "reasoningLevel": "high"
    }
  },
  "projects": {
    "proj_demo": {
      "env": {
        "APP_TIER": null
      },
      "providers": {
        "claude-code": {
          "permissionMode": "accept-edits"
        }
      }
    }
  }
}
```

## CLI

```bash
bb execution-defaults show [--json]
bb execution-defaults resolve --provider claude-code --project proj_demo [--json]
bb execution-defaults validate [--json]
```

## Development & verification

```bash
npm ci
npx tsc --noEmit
npx vitest run
bb plugin build .
```

Specification and design:
- [docs/specs/execution-defaults.md](../../docs/specs/execution-defaults.md)
- [docs/adr/0090-execution-defaults-plugin.md](../../docs/adr/0090-execution-defaults-plugin.md)
- [docs/specs/acceptance/PLUG-550.md](../../docs/specs/acceptance/PLUG-550.md)

---
name: dreaming
description: Consolidate bb memory and Markdown knowledge bases with BB Dreaming — run pre-scans, inspect semantic proposals, review auto-applied changes, or undo changes by proposal or run.
---

# BB Dreaming (`bb dreaming`)

Use this skill when maintaining `bb memory` and knowledge base hygiene, inspecting consolidation proposals, reviewing auto-applied changes, or rolling back dreaming runs.

## How the Two-Stage Pipeline Works

1. **Stage 1 — Pre-Scanner (0 tokens, read-only):**
   - Reads scoped `bb memory` records (`project` + `global`) via the `memory` plugin RPC.
   - Scans configured `knowledgeRoots` (e.g. `/srv/knowledge-base`) and reads project contracts (`AGENTS.md`, `CLAUDE.md`, `ROLE.md`, `docs/specs/**`, `docs/adr/**`, `.bb/orchestrator/**`) strictly as read-only ground truth.
   - Flags broken file paths (verified on disk and `git ls-tree HEAD`, never running `git fetch`), broken relative Markdown links, broken `[[wikilinks]]`, stale relative dates older than 7 days, duplicate memory names/tags, and (when enabled) orphan `.claude/**/memory/*.md` files.
2. **Stage 2 — Semantic Synthesis:**
   - Spawns a hidden thread (`visibility: "hidden"`) in the narrowest allowed permission mode (`readonly` or `accept-edits`).
   - Groups findings into semantic `themes[]` and outputs strict JSON proposals scored with 6 signals (`relevance`, `frequency`, `diversity`, `recency`, `consolidation`, `richness`).
   - Enforces Hard Path Guard (never patches contracts or paths outside `knowledgeRoots`), `[pinned]` protection (pinned records are never pruned or merged away; conflicts become `pinned.conflict`), and `>= 2` independent threads for `memory.promote`.
   - Always stops and archives the hidden synthesis thread in `finally`.

## Schedule and `applyMode`

- **Ships off:** `scheduleEnabled` defaults to `false`. Enable it only when the owner asks to activate nightly runs (gated by Time 48h, Activity >= 5 threads across >= 2 days, and Quiet >= 30 min inside `02:00–06:00`).
- **Three `applyMode` values:**
  - `smart-auto` *(default)* — automatically applies safe non-pinned memory updates (`memory.merge`, `memory.update`, `memory.prune`, and `memory.promote` with `score >= 75` and >= 2 independent threads) with status `auto_applied`. `kb.patch`, `pinned.conflict`, and `role_pack.checklist_hint` wait in `pending`.
  - `full-auto` — same as `smart-auto`, plus `kb.patch` inside accepted `knowledgeRoots` (still guarded by Path Guard, `sha256`, and backups). `pinned.conflict` and `role_pack.checklist_hint` still wait in `pending`.
  - `manual` — all proposals remain `pending` until explicitly applied.
- **Important:** Do **not** apply proposals, pass `--allow-pinned`, or change `applyMode` / `scheduleEnabled` without the owner's explicit approval.

## Commands

```bash
# Check settings, applyMode, last run, proposal counts, and project gates
bb dreaming status --json

# Synchronous Stage 1 scan (0 tokens, never creates or applies proposals)
bb dreaming run --project proj_demo --scan-only --json

# Start a full background dreaming run (Stage 1 + Stage 2 + auto-apply per applyMode)
bb dreaming run --project proj_demo --json

# List proposals (defaults to pending; inspect auto-applied edits with --status auto_applied)
bb dreaming proposals --json
bb dreaming proposals --status auto_applied --json
bb dreaming proposals --run 12 --json

# Apply one proposal or all non-pinned pending proposals (owner approval required)
bb dreaming apply 42 --json
bb dreaming apply --all --json

# Apply a pinned.conflict card individually (cannot be combined with --all)
bb dreaming apply 43 --allow-pinned --json

# Reject a pending proposal (prevents future auto-apply of the same fingerprint)
bb dreaming reject 44 --json

# Undo one applied/auto_applied proposal or roll back an entire run in reverse order
bb dreaming undo 42 --json
bb dreaming undo --run 12 --json

# Inspect diary events and pre-mutation backups
bb dreaming diary --limit 50 --json
bb dreaming backups --json
```

## Handling Edge Cases

- **`pinned.conflict`:** `apply --all` always skips `pinned.conflict` cards, and combining `--all --allow-pinned` exits with code `2`. Apply individually by `<id>` with `--allow-pinned` only after explicit owner review.
- **`stale`:** Means a memory record's `version` or a KB file's `sha256` changed after synthesis (for example `mem_example01` was edited manually). Run `bb dreaming run --project proj_demo` again to regenerate fresh proposals.
- **Undoing auto-applied changes:** Inspect them with `bb dreaming proposals --status auto_applied`, then revert a single item via `bb dreaming undo <id>` or the whole run via `bb dreaming undo --run <runId>`. Reverted fingerprints will not be auto-applied again in future runs.

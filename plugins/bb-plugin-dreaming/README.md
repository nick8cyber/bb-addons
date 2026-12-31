# BB Dreaming (`bb-plugin-dreaming`)

Nightly consolidation plugin for `bb memory` and Markdown knowledge bases with a two-stage pipeline, 3-Gate scheduler, semantic themes, pre-mutation backups, and one-step undo.

## Architecture

- **Stage 1 — Pre-Scanner (0 LLM tokens, read-only):** checks `bb memory` via `builtin:memory` RPC (`listMemories`), Markdown knowledge roots (`knowledgeRoots`), and project contracts (`AGENTS.md`, `CLAUDE.md`, `ROLE.md`, `docs/specs/**`, `docs/adr/**`, `.bb/orchestrator/**`) as read-only ground truth. Detects broken paths (disk and `git ls-tree HEAD`, never `git fetch`), broken Markdown links and `[[wikilinks]]`, stale relative dates (`> 7` days), duplicate names/tags, and optional read-only `.claude/**/memory/*.md` orphans.
- **3-Gate Scheduler (`dream-sweep`):** registered always, **off by default** (`scheduleEnabled: false`). When enabled, triggers only when Time Gate (48h), Activity Gate (`>= 5` threads across `>= 2` local days), and Quiet & Window Gate (`>= 30` min idle within `02:00–06:00` local time, `0` running project threads) are all open under a single-flight SQLite lock.
- **Stage 2 — Semantic Synthesis:** spawns a hidden thread (`visibility: "hidden"`) in the narrowest permission mode declared by the provider (`readonly` or `accept-edits`, never `auto`/`full`), parses strict JSON with `themes[]` and `proposals[]`, runs deterministic 6-signal REM/Deep-Sleep scoring and Hard Path Guard, and always calls `stop` + `archive` in `finally`.
- **Apply, Auto-Apply & Undo:** supports `applyMode` (`smart-auto` default, `full-auto`, `manual`). Every mutation writes a full pre-mutation snapshot to `dream_backups` (rotated to 50 applied proposals / 20 runs) and supports individual (`undo <id>`) or whole-run (`undo --run <runId>`) rollback.
- **UI Panel, Inspector & Settings (Wave 2, PLUG-545):** `app.tsx` registers the **BB Dreaming** navigation panel (`DreamingPanel`) with pending-proposal badge (`usePendingBadge`), semantic proposal inspector (`DreamingInspector`), project & gate status tab (`ProjectsGatesTab`), diary & backup rollback tab (`DiaryBackupsTab`), and synthesis-model settings section (`DreamingSettings` via `experimental_ProviderModelPicker`).
- **Orchestrator Connector (`src/orchestrator-connector.ts`, PLUG-545):** reads recurring review verdict patterns from orchestrator's SQLite database strictly inside a short-lived out-of-process read-only child worker (`PRAGMA query_only = ON`) to preserve POSIX lock isolation and propose role-pack improvements.

## Documentation

- [Specification](../../docs/specs/dreaming.md)
- [ADR-0085: Dreaming Plugin Architecture](../../docs/adr/0085-dreaming-plugin-architecture.md)

## CLI

```bash
bb dreaming status [--json]
bb dreaming run --project proj_demo --scan-only [--json]
bb dreaming run --project proj_demo [--json]
bb dreaming proposals [--status pending|auto_applied|applied|rejected|undone|stale|failed] [--run <runId>] [--json]
bb dreaming apply <id> [--allow-pinned] [--json]
bb dreaming apply --all [--json]
bb dreaming reject <id> [--json]
bb dreaming undo <id> [--json]
bb dreaming undo --run <runId> [--json]
bb dreaming diary [--limit 50] [--json]
bb dreaming backups [--json]
```

## Development

```bash
npm ci
npm run typecheck
npm test
bb plugin build
```

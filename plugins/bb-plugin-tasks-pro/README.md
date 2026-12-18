# Tasks Pro

An advanced **read-only** task browser for bb tasks. Registers a separate
"Tasks Pro" navigation panel next to the builtin Tasks view: multi-field
filtering, tokenized search, multi-key sorting, grouping, a kanban board, a
task detail drawer, and named saved views.

Tasks Pro never mutates anything: it issues no write RPCs to the `tasks`
plugin, never opens its database files directly, and the kanban has no
drag-and-drop. The builtin board, `bb tasks` CLI, and dispatch keep working
on the same data.

## Features

- **Toolbar** — free-text search; multi-selects for projects, folders,
  statuses, priorities, labels; due/created/updated/completed date filters;
  thread/attachment/depth filters; Table↔Kanban switch; saved-view selector;
  "shown X of Y" counter.
- **Table** — every column sorts (click = direction, Shift+click = extra key);
  rows group by status / priority / project / folder / due bucket / label /
  parent with collapsible sections and counts.
- **Kanban** — workflow-status columns (backlog → canceled) with task cards:
  key, title, project chip, priority, due date, active-thread and attachment
  badges. View only.
- **Drawer** — click a task for a read-only panel: all fields, labels,
  markdown description, comments, attached threads (click → opens the bb
  thread), subtasks, PR links. "Open in Tasks" activates the native Tasks
  panel.
- **Saved views** — named `{filters, sort, group, search, view}` sets kept in
  plugin storage. Ships presets: *Overdue*, *In progress*, *Done this week*,
  *No due date*.
- **Derived columns** — `completedAt`, `lastStatusChangeAt`, `commentCount`,
  `threadCount`, `activeThreads`, and subtask `attachmentCount` are computed
  via incremental read-only RPC enrichment (`listComments`, `listTaskThreads`,
  and `listAttachments` for subtasks only; top-level `attachmentCount` and
  live `activeThreads` come from `listTaskCardMeta`) and persisted in
  `bb.storage.kv` under `enrichment_v1` (transparently chunked under 200 KiB).
  Tasks are enriched newest-first (`updatedAt DESC`) with bounded concurrency
  and a synchronous budget so views stay responsive even on a cold cache.

## Data flow

`server.ts` exposes a typed RPC contract:

| Method | Purpose |
|---|---|
| `getCatalog` | projects + folders + per-project labels for the toolbar |
| `queryTasks` | filtered + searched + sorted `EnrichedTask[]` (`total` is the unfiltered count) |
| `getTaskDetail` | one task, its subtasks, comments, threads, PRs |
| `listViews` / `saveView` / `deleteView` | saved views in plugin KV storage |

Reads go through `bb.sdk.plugins.callRpc({ pluginId: "tasks" })` —
`listAllTasks` + `listTaskCardMeta` + `listProjects`/`listFolders` +
`labelsByProject` (batched under the 500-key cap), cached with short TTLs so
filter clicks don't re-hit the builtin plugin (`callRpc` is expensive).
Per-task enrichment (`listComments`, `listTaskThreads`, and `listAttachments`
for subtasks) runs incrementally with a persistent `bb.storage.kv` cache
(30 s TTL for open/active/recently updated tasks, 6 h TTL for older closed
tasks) and a single-flight background warmer. Opening a task via
`getTaskDetail` immediately updates its cache entry from the already-fetched
comments and threads and enriches its subtasks directly. Pass `refresh: true`
in `queryTasks`/`getCatalog` input to bypass the short caches.

Filtering, search, sorting and grouping live in `src/query.ts` as pure
functions (`applyFilters`, `applySearch`, `applySort`, `applyGroup`), shared
between the server and unit tests.

## Degradation

- Builtin `tasks` plugin disabled/removed → the panel shows a retryable
  empty state (`available: false`) instead of crashing.
- Cold cache exceeding the synchronous wait budget or individual enrichment
  RPC failures/timeouts → affected tasks temporarily show `null` for
  `completedAt`, `lastStatusChangeAt`, `commentCount`, and `threadCount`,
  while falling back to `listTaskCardMeta` for `attachmentCount` and
  `activeThreads`; background warming continues and persists results to
  `bb.storage.kv`.

## Development

```sh
npm install
npm run typecheck   # tsc --noEmit
npm test            # vitest — filters, sort (null-last), grouping, search, RPC enrichment & KV cache
npm run build       # bb plugin build .
bb plugin install <absolute path to this directory>
```

Requires `bb >= 0.46.1`, `bbPluginSdk >= 0.6.49`. Schemas in
`src/tasks-contract.ts` mirror the builtin tasks RPC contract of
bb-app 0.48.1 — when upstream renames a field, fix the schema, not the
logic.

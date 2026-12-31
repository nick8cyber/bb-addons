# bb-addons

Independently usable plugins and themes for [bb](https://getbb.app).

Install any of them straight from this repository:

```bash
bb plugin install git:https://github.com/nick8cyber/bb-addons.git@main --plugin ru
bb plugin install git:https://github.com/nick8cyber/bb-addons.git@main --plugin favorite-models
bb plugin install git:https://github.com/nick8cyber/bb-addons.git@main --plugin usage-pro
bb plugin install git:https://github.com/nick8cyber/bb-addons.git@main --plugin advisor
bb plugin install git:https://github.com/nick8cyber/bb-addons.git@main --plugin provider-agy
bb plugin install git:https://github.com/nick8cyber/bb-addons.git@main --plugin provider-web-gemini
bb plugin install git:https://github.com/nick8cyber/bb-addons.git@main --plugin pi-gateways
bb plugin install git:https://github.com/nick8cyber/bb-addons.git@main --plugin speak
bb plugin install git:https://github.com/nick8cyber/bb-addons.git@main --plugin compact-ui
bb plugin install git:https://github.com/nick8cyber/bb-addons.git@main --plugin tasks-pro
bb plugin install git:https://github.com/nick8cyber/bb-addons.git@main --plugin remote-pills
bb plugin install git:https://github.com/nick8cyber/bb-addons.git@main --plugin provider-icons
bb plugin install git:https://github.com/nick8cyber/bb-addons.git@main --plugin housekeeping
bb plugin install git:https://github.com/nick8cyber/bb-addons.git@main --plugin execution-defaults
bb plugin install git:https://github.com/nick8cyber/bb-addons.git@main --plugin dreaming
bb plugin install git:https://github.com/nick8cyber/bb-addons.git@main --plugin external-compact
bb plugin install git:https://github.com/nick8cyber/bb-addons.git@main --plugin file-download
bb plugin install git:https://github.com/nick8cyber/bb-addons.git@main --plugin hide-dispatched
```

Or from a local clone — handy while developing, since bb reloads a `path:`
install in place:

```bash
bb plugin install ./plugins/bb-plugin-ru
```

## Plugins

### `ru` — Русификатор

Translates the bb interface into Russian: a 3140-entry dictionary, exact-match
only, so conversations, code, diffs and anything you type are left alone. A
globe button in the sidebar footer switches the language in place.

Coverage measurement and the procedure for extending the dictionary are in
[plugins/bb-plugin-ru/README.md](plugins/bb-plugin-ru/README.md).

### `favorite-models` ⭐

Star any provider's model and it gets pinned to the top of the picker.
Favourites are grouped per provider, and the store is normalised on read —
provider ids are canonicalised so entries cannot end up filed under a provider
that does not exist.

Details in
[plugins/bb-plugin-favorite-models/README.md](plugins/bb-plugin-favorite-models/README.md).

### `provider-agy` — Antigravity

Runs bb threads on `agy`, the Antigravity CLI, as a **native provider** over
its default **`agy acp`** transport (`experimental_acpProviderBridge` +
`src/acp-wrapper.ts`, declared permission modes `["full", "accept-edits"]`,
with legacy `stream-json` retained behind `AGY_TRANSPORT=stream-json`).
Requires `agy` on PATH and an authenticated `~/.gemini`.

What it handles on its own (details in the plugin README):

- **Account pool and visibility.** Several Google accounts, one agy HOME each;
  a thread is pinned to the least-used free account, and on a quota limit
  either waits out short resets (`preserveContextWaitMinutes`, default 15 min)
  on the same session or rotates to a free sibling with a compact handoff.
  Account status and manual selection live inside the model menu
  (`bb/session-options`) and the Info tab with no external banners or pills
  ([ADR 0099](docs/adr/0099-provider-agy-account-pin-and-switch-visibility.md)).
- **Native rate-limit protocol.** When the whole pool is cooling down, ACP
  settles turns with an atomic `provider.rateLimits (blocked)` packet (carrying
  a finite `resetsAtMs`) and `result` instead of `-32000`, handing retry
  scheduling to bb's persistent `provider-retry` (PLUG-621/622).
- **Accounts Google refuses.** Google account verification (`VALIDATION_REQUIRED`
  / "Verify your account to continue") and Terms of Service bans
  (`tos-disabled`) park the account permanently until manual unpark; location
  and `#3501` license refusals park for 2 h; the turn re-runs on a free
  sibling; a breaker stops parking after 3 accounts in 10 minutes, so a
  network fault cannot park the whole pool.
- **Model-aware account selection.** Each account has its own model catalog
  (`accounts-models.json`) polled via `agy models`; turns pick only among
  accounts supporting the model family; senior-tier plans enter via lower
  `priority` to serve exclusive models directly and common models only as
  reserve.
- **Transient failures, stall & orphan-command watchdogs.** Google's 5xx
  errors and a frozen agy reach bb tagged for builtin `provider-retry`.
  Stall watchdog enforces 15 min with no tool / 2 h with a tool in flight
  (`AGY_STALL_KILL_MS` / `AGY_TOOL_STALL_MS`). On ACP, an orphan background
  command watchdog reminds the agent after 60 minutes of silence with an open
  command and stops the turn cleanly after a 3-minute grace window so the
  thread does not stay stuck ([ADR 0102](docs/adr/0102-provider-agy-orphan-command-watchdog.md)).
- **Compaction.** bb's `/compact` runs as agy's own compaction. When Google
  refuses it, the bridge compacts by hand: the agent summarizes the old
  conversation and the thread continues on a fresh one that starts from that
  summary (or, without one, from a read-only look at the thread's own recent
  history); failing that, it goes back to the old conversation.
- **Parallel installs.** One pool can span several agy binaries: each account
  binds to a named install, a per-machine `agy-installs.json` registry maps
  names to binary paths, and an account whose install is locally unavailable
  is skipped rather than run on a substitute binary
  ([spec](docs/specs/provider-agy-installs.md)).

Behaviour contract and decisions:
[ACP spec](docs/specs/provider-agy-acp.md),
[recovery spec](docs/specs/provider-agy-recovery.md),
[ADR 0002](docs/adr/0002-provider-agy-failure-recovery.md),
[ADR 0003](docs/adr/0003-provider-agy-compaction-fallback.md),
[ADR 0021](docs/adr/0021-provider-agy-acp-transport.md),
[ADR 0030](docs/adr/0030-provider-agy-model-aware-accounts.md),
[ADR 0033](docs/adr/0033-provider-agy-installs.md),
[ADR 0072](docs/adr/0072-provider-agy-rotation-reset-keepalive-and-short-wait.md),
[ADR 0099](docs/adr/0099-provider-agy-account-pin-and-switch-visibility.md),
[ADR 0102](docs/adr/0102-provider-agy-orphan-command-watchdog.md).

The README also documents a real trap worth reading before writing any provider
bridge: how a refused `write_to_file` argument silently costs you a whole run —
[plugins/bb-plugin-provider-agy/README.md](plugins/bb-plugin-provider-agy/README.md).

### `provider-devin` — Devin

Runs bb threads through the native `acp-devin` provider. Its ACP bridge and
hooks restore bb thread rules after compaction, hide executor threads and
link them to the coordinator. Requires the `devin` CLI and its hook set.
Includes discoverable quota RPC (`provider-usage.v1`), four-phase turn
watchdog and two-stage session self-recovery (Stage 1 `session/load`
preserving context, Stage 2 `wedged-sessions.json` + `session/new`, PLUG-528).
For Devin subagents, PLUG-438 specifies SWE-2.1 (`swe-2-1-medium`) with `max`
reasoning (and PLUG-524 adds `claude-opus-5-5-medium` with `high`/`xhigh`/`max`),
while [ADR 0088](docs/adr/0088-devin-swe-2-flash-simple-level.md) also permits
`swe-2-flash-medium` with `medium` for orchestrator routes at the `simple` level.

Details in
[spec](docs/specs/provider-devin.md),
[ADR 0088](docs/adr/0088-devin-swe-2-flash-simple-level.md),
[plugins/bb-plugin-provider-devin/README.md](plugins/bb-plugin-provider-devin/README.md).

### `provider-web-gemini` — Gemini Web (`acp-web-gemini`, `acp-argon`, `acp-web-gemini-aistudio`)

Registers **three** keyless ACP providers over Chrome DevTools Protocol
(`playwright` or `playwright-core`): **`acp-web-gemini`** (`gemini.google.com`),
backward-compatible **`acp-argon`**, and **`acp-web-gemini-aistudio`** (Google
AI Studio). Used by orchestrator presets (`web-gemini-review`,
`web-gemini-research`, legacy: `argon-review`, `argon-research`).

- **Account pool, ordering and busy wait.** Multiple Google accounts in
  `pool.json` with exclusive per-turn leases (`accounts-state.json`), per-site
  health state, and per-model `accountOrder` (including strict `!<id>`
  exclusions) and `busyWaitMs` controls
  ([ADR 0097](docs/adr/0097-web-gemini-account-order-and-busy-refusal.md)).
- **Inner agent & read tools.** An internal context-collection and answer
  application agent ([ADR 0034](docs/adr/0034-provider-web-gemini-inner-agent.md))
  paired with bounded read-only file/search tool rounds
  ([tools spec](docs/specs/provider-web-gemini-tools.md)).
- **Reasoning levels & empty-answer recovery.** Maps `thought_level` (`low`,
  `medium`, `high`) to Gemini thinking modes (`fast`, `thinking`, `pro`) with
  quota checks; on AI Studio, empty answers trigger two-step recovery (follow-up
  ask, then a new chat with full accumulated tool context) instead of losing
  collected work ([ADR 0098](docs/adr/0098-web-gemini-empty-answer-recovery.md)).
- **Resource hygiene.** Multi-turn streaming with DOM isolation
  (`findTurnTarget`), prompt paste safety for large context (>500 chars),
  stop-button cancel handling, and automatic idle tab parking to `about:blank`
  for 0% background CPU usage.

Requirements: Google Chrome, `playwright` or `playwright-core` (the driver tries `playwright` first, then `playwright-core`), and an account pool (`pool.json`) with authenticated profiles.

```bash
bb plugin install git:https://github.com/nick8cyber/bb-addons.git@main --plugin provider-web-gemini
```

Architecture and design contract:
[Gemini Web spec](docs/specs/provider-argon.md),
[AI Studio spec](docs/specs/provider-web-gemini-aistudio.md),
[inner-agent spec](docs/specs/provider-web-gemini-inner-agent.md),
[tools spec](docs/specs/provider-web-gemini-tools.md),
[ADR 0027](docs/adr/0027-provider-argon-acp.md),
[ADR 0034](docs/adr/0034-provider-web-gemini-inner-agent.md),
[ADR 0097](docs/adr/0097-web-gemini-account-order-and-busy-refusal.md),
[ADR 0098](docs/adr/0098-web-gemini-empty-answer-recovery.md),
[plugins/bb-plugin-provider-web-gemini/README.md](plugins/bb-plugin-provider-web-gemini/README.md).

### `pi-gateways`

Connects **Google AI Studio**, **TokenRouter**, **OpenRouter**, **NVIDIA Build**,
**Radeon Cloud**, free models of **OpenCode Zen** and the **Kilo Code gateway**,
plus **Custom** endpoints to the `pi` provider over HTTP APIs, so heavyweight
CLI bridges never have to run. Manages and adopts **every** provider entry in
`~/.pi/agent/models.json` with drift detection, collision-safe id allocation,
and reference-only credential storage (`!command` / `$VAR`, never literal keys).
Free-model gateways select strictly by price; unpriced catalogues (Google AI
Studio, NVIDIA Build, Radeon Cloud) require explicit model selection.

```bash
bb pi-gateways status
bb pi-gateways presets
bb pi-gateways list
bb pi-gateways refresh
```

Design notes, adoption rules, and the two traps it exists to avoid are in
[plugins/bb-plugin-pi-gateways/README.md](plugins/bb-plugin-pi-gateways/README.md).

### `speak` 🔊

A speech button under every chat message that reads it aloud using **Gemini TTS**
(`gemini-3.1-flash-tts-preview`) with one of thirty prebuilt voices — Kore by
default. The Markdown is stripped to prose first, so code blocks are skipped,
links read as their label, and table pipes and emoji are dropped.

The browser's own voice takes over whenever Gemini will not answer: no key, a
rejected key, a spent rate limit, an unreachable endpoint. Every hand-off is
announced, because it decides whether the text leaves the machine.

Each model has its own daily free-tier allowance, so a second model can be named
to move to when the first runs dry — and pointed at a CLIProxyAPI, the reading
spreads across a pool of keys instead of leaning on one.

A floating player gives Play/Pause and speed (`0.75×`–`2.0×`, pitch preserved).
Long messages are cut into chunks and fetched ahead, so the reading starts
before the whole message has been synthesised.

```bash
bb speak status
```

Details in [plugins/bb-plugin-speak/README.md](plugins/bb-plugin-speak/README.md).

### `live-call` 📞 — live voice calls (beta)

A live voice call with the bb coordinator over the Gemini Live API: talk, interrupt,
and let it read threads, message agents, and start them — the last only after you
say «запускай». The call is relayed by the bb server, so Google sees the bb host,
never your device. Audio playback uses a streaming 24 kHz `AudioWorklet` player
([ADR 0054](docs/adr/0054-live-call-worklet-playback-and-bridge-hardening.md)).
One `gemini-4-live` session with tools (Extended is off, ADR-0006 rev. 2).
**Four kinds of call**: to the coordinator, about a thread, about a project with
its MCP connectors from an owner-approved registry, and about a specific message
([ADR 0026](docs/adr/0026-live-call-message-call.md)). A configurable "Second Brain"
engine defaults to **Gemini Helium** (`agy` / `high`), lets you pick any provider,
model, and reasoning level available on the host, and falls back to **Gemini 3.5
Flash Lite** via the plugin's API keys ([ADR 0089](docs/adr/0089-live-call-brain-engines.md)).
Every write is confirmed by a server-side gate (voice «да» / buttons); confirmation
rules and accepted residual risks are in ADR-0012.

```bash
bb call status
bb call connectors --project <id>   # start a project's MCP connectors without a call and list their tools
```

Two Gemini API keys go into the plugin's secret setting at install; nothing else is needed.

[Spec](docs/specs/live-call.md),
[contract](docs/specs/live-call-contract.md),
[project brain spec](docs/specs/live-call-project-brain.md),
ADRs [0005](docs/adr/0005-live-call-server-relay.md)–[0012](docs/adr/0012-live-call-voice-confirmation-rules.md), [0017](docs/adr/0017-live-call-project-brain.md), [0020](docs/adr/0020-live-call-fast-confirmation.md), [0026](docs/adr/0026-live-call-message-call.md), [0054](docs/adr/0054-live-call-worklet-playback-and-bridge-hardening.md), [0089](docs/adr/0089-live-call-brain-engines.md),
[plugin README](plugins/bb-plugin-live-call/README.md).

### `voice-stt` 🎙️ — Gemini STT Live Voice (voice input)

Voice input for bb (`0.1.32`) in two modes:

- **Native mic** in the composer. bb hands the recording to the plugin's
  `ai.voice.transcribe` service: Gemini Live, then Codex, then Groq as fallbacks
  (with Whisper silence-hallucination filtering).
- **Live dictation**: a floating mic button you can drag anywhere. Tap to start and
  tap again to stop, hold to talk, or drag to move it. Speech streams to Gemini Live
  while you talk, and the text lands in the composer draft 1–2 s after you stop.
  Tapping the recording card also stops it. `Ctrl/Cmd+Shift+V` toggles dictation and
  Esc cancels. Nothing is ever sent automatically.
- **Microphone**: Auto picks a sensible input. On a Mac it skips the Continuity
  iPhone mic and virtual devices. You can also pick a device per device under the
  plugin's settings, with a level check. On desktop the mic stays warm for 30 s after
  a dictation (`micWarmSeconds`), so the next one starts instantly and includes
  ~0.5 s before the tap. On phones and tablets the mic turns off right after the
  recording.
- **No lost first words on mobile**: a shadow `MediaRecorder` runs from 0 ms. If iOS
  Web Audio stays silent for 600 ms, capture switches to it seamlessly, with the
  start of the phrase intact. The audio is decoded on the fly and streamed to the
  same Gemini Live session, so live text keeps coming (confirmed on a real iPhone).
  If on-the-fly decoding fails, the whole file is transcribed when you stop.
- **Queued messages**: if a queued message is open for editing, dictation goes into
  that editor, unless the cursor is in the bottom composer.
- **Unstable networks and long recordings**: `Screen Wake Lock` keeps mobile active,
  a dropped WebSocket reconnects while you keep talking, and audio is paced into
  Gemini Live (a 30 s burst, then 1.25x real time) to stay within its input rate limit.

```bash
bb voice-stt status
bb voice-stt transcribe <file>
```

Gemini keys go into the plugin's secret setting. Codex uses the host's Codex login,
and a Groq key is optional.

[Spec (file pipeline)](docs/specs/voice-stt.md),
[spec (live dictation)](docs/specs/voice-stt-live.md),
ADRs [0014](docs/adr/0014-voice-stt-live-floating-button.md),
[0016](docs/adr/0016-voice-stt-mic-capture.md),
[0063](docs/adr/0063-voice-stt-zero-loss-dictation.md),
[plugin README](plugins/bb-plugin-voice-stt/README.md).

### `privacy-blur`

One click blurs sensitive data across the bb interface for screenshots and
screen sharing: emails, bb ids, paths, URLs, domains, IPs, tokens, project
and host names, and your own words. Toggle with the eye button in the
sidebar footer or `Alt+Shift+P`. Text is masked with the CSS Custom
Highlight API, so bb's DOM is never rewritten.

Details in
[plugins/bb-plugin-privacy-blur/README.md](plugins/bb-plugin-privacy-blur/README.md).

### `compact-ui`

The sidebar keeps the first five chats of every project and folds the rest
behind **Ещё N**. Expanding reaches the next decade, then adds ten roots
at a time; **Меньше** removes one batch. Both buttons share a row with the
visible/total root count. Pinned chats, the chat you are in, and
anything waiting on you are never folded away, so the limit only ever hides
chats you are done with.

It replaces bb's thread list through the exclusive
`experimental_threadList` slot, rebuilding open, open in split, pin,
read/unread (including `unreadFirst` sorting and the green dot for unread
successful completions, PLUG-479), inline rename, archive, delete, status
indicators, bb's keyboard-shortcut DOM contract, and **multi-select**
(`Shift+Click` range / `Shift+Cmd/Ctrl+Click` toggle, bulk actions menu,
`Cmd/Ctrl+C` `@thread:` copy, and batch dragging via `dragThreadIds`, PLUG-627).
Upstream SDK parity is guarded by `npm run check:upstream`.

The plugin also carries bb's screen-space and theme fixes:
- caps the whole message composer (text + attachments + toolbar) at one third
  of the working area on desktop and mobile ([composer spec](docs/specs/composer-viewport-cap.md),
  [ADR 0019](docs/adr/0019-composer-viewport-cap.md));
- folds sidebar navigation into a top chrome icon row ([nav-icon-row spec](docs/specs/nav-icon-row.md));
- auto-syncs the `System` theme with `prefers-color-scheme` on focus, visibility
  return, and every 45 s ([ADR 0052](docs/adr/0052-system-theme-sync.md)).

```bash
bb plugin config compact-ui set visibleThreads 10
```

[Spec](docs/specs/compact-ui.md),
[nav-icon-row spec](docs/specs/nav-icon-row.md),
[ADR 0052](docs/adr/0052-system-theme-sync.md),
[plugin README](plugins/bb-plugin-compact-ui/README.md).

### `thread-timestamps`

Always-visible date and time above every user and assistant message, in the
browser's local time zone: `13.10.2026 20:11`. Covers new messages, history,
and split panes without opening a menu or hovering over action buttons.

An independently maintained fork of bighitbiker3's Message Timestamps, with
bounded history requests, caching and cleanup on disable.

Details in
[plugins/bb-plugin-thread-timestamps/README.md](plugins/bb-plugin-thread-timestamps/README.md).

### `tasks-pro`

A read-only power view over bb's builtin task tracker, in its own sidebar
panel: a sortable table and a status kanban fed by the same data. Twelve
composable filters (projects, folders, statuses, priorities, labels, due /
created / updated / completed ranges, threads, attachments, depth),
multi-column sorting, grouping, token search across title/key/description/
project/labels, and saved views. Derived fields (`completedAt`,
`lastStatusChangeAt`, comments, threads, subtask attachments) come from
incremental read-only RPC enrichment of the builtin `tasks` plugin with a
cache in `bb.storage.kv` — no direct database access.

It never mutates tasks — no mutation RPC calls, no direct DB access, no
kanban drag. Details in
[plugins/bb-plugin-tasks-pro/README.md](plugins/bb-plugin-tasks-pro/README.md).

### `orchestrator`

Policy-driven delegation of `bb tasks` to executor threads: one `delegate`
call dispatches the task under a routing policy, wires the executor as a
hidden child with parent notifications, and a watchdog tracks the first
response, quota holds and auto-reissue down the level's route chain.

Key capabilities:
- **Work Graphs & Task Queue (§27–§34):** Deterministic execution state machine (`task_queue`, `task_transitions`) with background `run-queue` pipeline, TDD acceptance contracts before code, machine verification nodes (`checks`), and automated branch lifecycle.
- **Hierarchical Project Modes (`workGraphProjects`, PLUG-361):** Per-project mode overrides (`off` / `shadow` / `strict`). Strict isolation ensures projects in `strict` never block operations in other projects, while `off` projects enjoy absolute observer silence.
- **Unified Role & Approval Menu (PLUG-359):** Single compact composer action menu combining role selection (`orchestrator`, `executor`, `auditor`, `researcher`, `architect`) and interactive approval mode (`✅` Auto / `👤` Manual).
- **Settings Protection (PLUG-360, §32.3):** Audits all changes to critical settings (`workGraph`, `workGraphProjects`, `approvalMode`) in `events` and `command_runs`, raises owner interaction cards (`PluginInteractionRequest`) with `[ Keep ]` and `[ Revert ]` buttons for outside-menu changes, and rejects direct modification attempts from agent threads (`permission-denied: owner-only`).
- **Zero-Leak Sandbox (§33, ADR-0035):** Disposable Snapshot Sandbox using bubblewrap and RFC ASCII DLP masking for safe execution with public/free models.

Details in
[plugins/bb-plugin-orchestrator/README.md](plugins/bb-plugin-orchestrator/README.md).

### `housekeeping`

Scheduled cleanup of archived threads (including `.jsonl.zst` cold storage offloading via `threads.coldStore` and optional retention cleanup), working copies/worktrees, disk artifacts, and temporary directories, with fail-closed protection checks for active orchestrator tasks and rescue work (including `undeliveredRescueRecordedAtMs` expiry timestamps from `orchestrator.housekeepingProtection`).

```bash
bb plugin install git:https://github.com/nick8cyber/bb-addons.git@main --plugin housekeeping
```

[Spec](docs/specs/housekeeping.md), [ADR 0046](docs/adr/0046-housekeeping-policy-layer-over-native-retention.md), [plugin README](plugins/bb-plugin-housekeeping/README.md).

### `execution-defaults`

Unified, server-stored execution defaults (`permissionMode`, `reasoningLevel`, `serviceTier`, `model`) and safe provider environment variable injection (`env`) across all current and future BB providers (including `acp-*` wildcards) via a deterministic `Global → Provider → Project` cascade. Adapts pickers to each provider's real capabilities without clobbering manual overrides, dynamically hooks new providers on their first `message.dispatch`, and enforces a strict env denylist.

```bash
bb plugin install git:https://github.com/nick8cyber/bb-addons.git@main --plugin execution-defaults
```

[Spec](docs/specs/execution-defaults.md), [ADR 0090](docs/adr/0090-execution-defaults-plugin.md), [plugin README](plugins/bb-plugin-execution-defaults/README.md).

### `usage-pro`

Multi-account provider quota panel and sidebar footer with reset countdowns, replacing builtin `provider-usage`:
- **OpenAI Codex** (native + Pi routes, canonical account deduplication, and bounded auto-retry on `workspace_member_credits_depleted` via bb's native thread queue);
- **Claude Code** (session/weekly windows and external `claude-key` billing toggle between subscription and API tokens);
- **Google Antigravity** (`agy` pool via native `agy --output-format json -p /usage`, pool-less `direct` mode, `install:` / `Parked:` / `Out of rotation` markers) and **Google AI Ultra via Pi** (`agy:pi-ultra`);
- **Devin** (`acp-devin` via discoverable `provider-usage.v1` RPC) and **Gemini Web** (`acp-argon` reading `provider-web-gemini`'s `accounts-usage.json`);
- **All Machines** aggregation across enrolled hosts with optional footer bars.

[Account display spec](docs/specs/usage-account-display.md),
[All Machines spec](docs/specs/usage-pro-all-machines.md),
[Claude key toggle spec](docs/specs/usage-pro-claude-key-toggle.md),
[ADR 0004](docs/adr/0004-usage-account-display.md),
[ADR 0029](docs/adr/0029-usage-pro-native-google-sources.md),
[ADR 0067](docs/adr/0067-devin-usage-tracking.md),
[ADR 0088](docs/adr/0088-devin-swe-2-flash-simple-level.md),
[plugin README](plugins/bb-plugin-usage-pro/README.md).

### `advisor`

Independent thread reviewer (maintained MIT fork of `salemsayed/bb-plugin-advisor`): checks work before completion, tracks finding chains, and surfaces review failures honestly instead of silent approval. Enforces Russian output with automatic translation (`outputLanguage=ru`), renders a compact single-row collapsible card above the composer with a 2×2 action button grid on mobile, and validates `acp-devin` reviewer pairs (`swe-2-1-medium` + `max`, `claude-opus-5-5-medium` + `high|xhigh|max`).

[Language spec](docs/specs/advisor-language.md),
[compact banner spec](docs/specs/advisor-compact-banner.md),
[ADR 0001](docs/adr/0001-advisor-language-policy.md),
[ADR 0005](docs/adr/0005-advisor-compact-banner.md),
[plugin README](plugins/bb-plugin-advisor/README.md).

### `dreaming`

Two-stage consolidation for `bb memory` and Markdown knowledge bases: a 0-token read-only Pre-Scanner, a 3-Gate `dream-sweep` scheduler (off by default), semantic synthesis in a hidden `readonly`/`accept-edits` thread, deterministic 6-signal REM/Deep-Sleep scoring, pre-mutation `dream_backups` snapshots with one-step `undo`, a full UI panel/inspector with pending badge, and an out-of-process read-only orchestrator connector.

[Spec](docs/specs/dreaming.md),
[ADR 0085](docs/adr/0085-dreaming-plugin-architecture.md),
[plugin README](plugins/bb-plugin-dreaming/README.md).

### `external-compact`

Compresses cooled-off bb threads outside the provider session via AI Studio Gemini (configurable `model`, default `gemini-3.6-flash`, 1–2 API keys with 429 rotation, hierarchical chunking above ~800k tokens, explicit `too_large` refusal instead of silent truncation). Surfaces a `⏳ compact?` cache-expiry badge on idle/error threads, propagates `reasoningLevel` to the continuation thread, and enforces pre-export validation on `acp-devin` when model or reasoning is unknown.

[Spec](docs/specs/external-compact.md),
[plugin README](plugins/bb-plugin-external-compact/README.md).

### `file-download`

Explicit download banner above file previews in bb web/PWA via `experimental_saveFile` (no auto-download on open, 100 MB size cap), built-in `<iframe>` PDF preview when `navigator.pdfViewerEnabled` is true (reusing one fetched Blob), and remote `hostId` resolution across `workspace`, `host`, and `thread-storage` sources.

[Spec](docs/specs/file-download.md),
[plugin README](plugins/bb-plugin-file-download/README.md).

### `hide-dispatched`

Automatically hides child threads (`parentThreadId`, keeping user forks visible when `hideForks=false`) and dispatches from tracked plugins (`visibility: "hidden"`) out of the sidebar, with `bb hide-dispatched status|on|off|sweep` CLI controls.

[Spec](docs/specs/hide-dispatched.md),
[plugin README](plugins/bb-plugin-hide-dispatched/README.md).

### `server-switcher` — Compact server selector

A monochrome footer icon opens the current server and all switch targets in one click. Closed by default; no avatar rings or nested dropdown. Offline servers are disabled. MIT-licensed maintained fork.

```bash
bb plugin install git:https://github.com/nick8cyber/bb-addons.git@main --plugin server-switcher --yes
```

Details and upstream attribution: [Server Switcher](plugins/bb-plugin-server-switcher/README.md).

### `remote-pills` — Native pills for cross-instance thread links

Styles links to threads on other bb servers (`https://<handle>.getbb.app/projects/<projectId>/threads/thr_<id>` as well as private VPN/tunnel origins) identically to bb's native `.prompt-mention-pill` chips: rounded capsule, `UserRound` glyph, active theme pill tokens (`--pill-surface`, `--pill-surface-border`, `--pill-foreground`, `--pill-icon`), true alphabetic baseline alignment, and one-click navigation. Bare pasted URLs fold into `<host> · thr_<id>` without mutating React-owned child nodes.

```bash
bb plugin install git:https://github.com/nick8cyber/bb-addons.git@main --plugin remote-pills --yes
```

[Spec](docs/specs/remote-pills.md), [ADR 0045](docs/adr/0045-remote-thread-pills.md), [plugin README](plugins/bb-plugin-remote-pills/README.md).

### `provider-icons` — Distinct icons for hand-declared ACP agents

bb draws every ACP agent declared in `provider-acp`'s `customAgents` setting with the same generic briefcase. This plugin registers its own marks through `experimental_providerIcon`: a blue globe with a small yellow spark for `acp-web-gemini` and a purple four-point spark for `acp-web-gemini-aistudio`. It changes nothing about how the agents launch.

```bash
bb plugin install git:https://github.com/nick8cyber/bb-addons.git@main --plugin provider-icons --yes
```

[Spec](docs/specs/provider-icons.md), [ADR 0087](docs/adr/0087-provider-icons-for-hand-declared-acp-agents.md), [plugin README](plugins/bb-plugin-provider-icons/README.md).

## Themes

### `arctic-ledger`

A high-contrast blue light theme with a matching dark appearance.

```bash
cp -r themes/arctic-ledger "$(bb theme dir)/"
bb theme set arctic-ledger
```

## Layout

```
.bb/plugins.json   manifest bb reads when installing from a git URL
plugins/           one directory per plugin, each with its own README
themes/            one directory per theme
```

## Development

`scripts/check-changed-plugins.sh [base-ref]` — release gate: first runs
`scripts/check-docs-emails.mjs` over the entire `docs/` tree on `HEAD` whenever
`docs/` exists (including commits where no plugin is affected, exiting non-zero
on any disallowed email address or when `scripts/check-docs-emails.mjs` or
`node` is missing), then runs `npm test` and `tsc --noEmit` only in the
`plugins/` directories changed vs the base ref (default `origin/main`); exits
non-zero on any failure, exits 0 when no plugin is affected. Changing
`scripts/check-changed-plugins.sh` or `scripts/check-docs-emails.mjs` itself
also selects `bb-plugin-orchestrator` (when present) so the script's tests run.
Requires a clean working tree (untracked files are ignored) — only committed
changes are checked. A plugin's `node_modules` must be a real directory
carrying every `devDependencies` binary under `.bin`: a symlink (shared store)
is unlinked with `rm -f` first, and a missing binary (e.g. `tsc`) also makes
`npm ci` run again. `npm ci` run by this script holds an exclusive `flock` on
`.deps-install.lock` in the repository root, so concurrent runs of the script
cannot race installs or wipe `node_modules/.bin` mid-check.

To prevent CPU starvation across concurrent worktrees on smaller hosts:
- `npm test` and `tsc --noEmit` for each plugin hold an exclusive `flock` on
  `check-changed-plugins-run.lock` inside the shared Git common directory
  (`--git-common-dir`), serializing full check runs across all worktrees of the
  same repository. Wait time is bounded across the invocation by
  `BB_CHECK_LOCK_TIMEOUT_SEC` (default `1800`, range `0..7200`; under
  `release`, set to half of `checksMinutes`, capped at `7200`). Nested calls in
  the same repository skip re-locking via `BB_CHECK_LOCK_HELD=<canonical lock
  path>`; `BB_CHECK_NO_LOCK=1` disables the run lock for one manual run with a
  warning, and hosts without `flock` fall back to running without the lock with
  a warning.
- `bb-plugin-orchestrator` runs `node --test` with `--test-concurrency=2`, and
  its step-3 release checks run at niceness 19 (and, on Linux cgroup v2 when
  the host runs the server in a `…/server` cgroup with a writable sibling
  `../agents/cgroup.procs`, best-effort move check processes into `../agents`).

On failure the tail of the output lists the failed test names per plugin — TAP
`not ok` and vitest `FAIL`/`×` lines — because the release journal keeps only
the tail.

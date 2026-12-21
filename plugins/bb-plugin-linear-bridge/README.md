# Linear Bridge

Linear Bridge mirrors root BB Orchestrator coordinators to Linear. Issues show the thread, initial brief, branch and lifecycle. The waiting label identifies coordinators that need an owner response. Eligible owner comments on a mirror are queued in its BB thread.

## Installation

The plugin requires BB 0.52.0 or later and Orchestrator. The optional Linear plugin adds the issue chip to the BB thread header. From this plugin directory:

```sh
npm ci
bb plugin build .
bb plugin install .
```

Set `apiKey` in the Linear Bridge settings in BB. Use a personal Linear API key with access to the configured team and permission to create and update issues, labels and comments. The key stays in BB secret storage.

## Configuration

| Setting | Default | Use |
|---|---|---|
| `mode` | `dry-run` | Preview the mirror state. Choose `off` to suspend processing or `live` to enable it. |
| `defaultTeamKey`, `projectTeams` | `GH`, empty | Map BB projects to Linear teams with `projectId=TEAM,projectId=-`. A dash excludes the project. Set the default team to an empty string to restrict mirroring to explicitly mapped projects. |
| `ownerUserId`, `assignToOwner` | API key viewer, true | Select the sole author whose comments can enter BB and optionally assign new issues to that owner. |
| `waitingLabelName`, `mirrorLabelName` | `bb: ждёт меня`, `bb: координатор` | Names used by the saved views. |
| `archivedStateType` | `completed` | Workflow type used when a thread is archived. Deleted threads use `canceled`. |
| `threadLinkBaseUrl` | BB app URL | Override the base for thread links. |
| `pollIntervalSec`, `reconcileIntervalSec`, `waitingDebounceSec` | 45, 120, 60 | Comment polling, reconciliation and idle grace in seconds. |
| `maxRequestsPerHour` | 600 | Bridge budget within the shared Linear rate limit. |
| `stripCode` | true | Remove fenced blocks and inline code before masking and truncating. Inline secret field names become plain text so adjacent values can be masked. |
| `briefMaxChars`, `commentMaxChars` | 1500, 4000 | Bound exported briefs and comments. |
| `forwardSkipPrefix`, `ackReaction`, `inboundMaxPerWindow` | `//`, true, 5 | Skip private notes, acknowledge accepted messages and rate-limit deliveries per thread over ten minutes. |
| `bindLinearPlugin` | true | Synchronize the optional Linear chip. |

Run `bb linear-bridge doctor --json` in dry-run and inspect the configuration and access checks. In the Linear plugin, turn off `threadMovesStatus`, `prTransitions` and `agentWrites` before using the bridge on its issues. Agent writes can appear under the same Linear author as the owner. Then run:

```sh
bb plugin config linear-bridge set mode live
bb linear-bridge status --json
```

Automatic mirroring starts from the first live startup. Use `link` to connect an older eligible thread. Dry-run uses an isolated simulation with Linear reads and the same request budget as live mode.

## Commands

| Command | Use |
|---|---|
| `bb linear-bridge status` | Show local mirrors, queues, request budget and recent transitions. |
| `bb linear-bridge doctor` | Check the key, owner, teams, workflow types, labels and plugin integrations. |
| `bb linear-bridge sync [<thread>] [--refresh-description] [--resume-inbound <thread>]` | Reconcile and poll. The flags rebuild the managed description or end an inbound pause early. |
| `bb linear-bridge link <thread> <KEY-N> [--take-state] [--force]` | Bind an existing issue. Use `--take-state` to restore status management on the same link, or `--force` to replace the thread's current link. |
| `bb linear-bridge unlink <thread>` | End the association and remove the waiting label. |

Add `--json` to any command for machine-readable output. A comment beginning with the configured skip prefix stays in Linear. If a delivery outcome is uncertain, it appears in `status` and the bridge retains its ID without automatically sending it again.

## Linear request budget

At the default 45-second interval, a poll that fits in one page uses about 80 comment requests per hour. For a stable batch of up to 50 issues, the poller adds up to about 12 `Issues` requests per hour. It reuses team checks for five minutes and skips the batch read when reconciliation or delivery has already refreshed every member. Periodic reconciliation, pagination, viewer and delivery checks, and outbox operations also consume the shared Linear budget. The bridge's default limit is 600 requests per hour.

When polling pauses for rate limits, saved owner comments can still be delivered to BB using a team check less than five minutes old for the current link and a confirmed owner. An expired or negative check leaves delivery pending until Linear can verify the team.

## Saved views in Linear

Open **Views → New view**, set **Labels includes** to `bb: ждёт меня`, and optionally add **Assignee is me**. Save it as **BB: ждёт меня** and add it to Favorites. For a view of all mirrors, use `bb: координатор` and group by status. Use the configured names if you rename the labels.

## Known limitations

Keep `stripCode=true` to keep code in BB. Plain-text masking is best effort. The following forms may remain visible in Linear.

| Form | Known limitation |
|---|---|
| Flag value | A value beginning with a hyphen. |
| Unquoted value | `]` or another delimiter is part of the value. |
| YAML | Doubled single quotes `''` within a value and tags such as `!!str`. |
| TOML | Multiline strings `"""…"""` and `'''…'''`. |
| Markdown blockquote | Multiline JSON and YAML values with `>` at the start of each line, including an Authorization value on the next line or a YAML block scalar. |
| `curl --user` | A password with a comma, as in `curl --user app:test,CANARY`. |

[Russian setup guide](README.ru.md)

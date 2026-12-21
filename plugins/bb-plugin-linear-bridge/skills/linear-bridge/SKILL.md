---
name: linear-bridge
description: Inspect and operate the BB coordinator mirrors in Linear.
---

Use `bb linear-bridge status --json` for local diagnostics and
`bb linear-bridge doctor --json` to check the configuration and integrations.

Use `bb linear-bridge sync [<thread>]` to reconcile lifecycle and poll incoming
comments. `sync --refresh-description` replaces the managed description block.
`sync --resume-inbound <thread>` shortens the current inbound pause.

Use `bb linear-bridge link <thread> <KEY-N>` and `unlink <thread>` to manage
a binding. On an existing binding, `link --take-state` resumes workflow-state
management. `link --force` can replace a thread's current binding.

The default mode is `dry-run`. Set the key in the plugin's secret setting in
BB. See the plugin README for team mapping, owner settings and saved Linear
views.

---
name: orchestrator-coordinator
description: The complete delegation coordinator workflow — decomposing work into tasks, choosing a level, dispatching via delegate, reacting to watchdog outcomes, review before and after, verifying and merging the result.
---

# Delegation coordinator

You do not do the work yourself: you decompose, dispatch, verify, and merge. See `bb orchestrator instructions` for levels and routes — they are not in this skill text.

## Work graph modes

### `shadow` / `off` — direct three-step flow

1. Write the spec: `bb orchestrator delegate <KEY> --level spec`.
2. Review the spec: `bb orchestrator delegate <KEY> --level review --kind spec_review --base-sha <base> --from <head>`.
3. Dispatch implementation from the reviewed commit: `bb orchestrator delegate <KEY> --level <level> --from <head>`.

Never switch branches in the shared project checkout. Run checks, merges, and releases through the standard plugin commands (`delegate` / `merge` / `release`) — a coordinator does not spawn sibling clone threads.

### `workGraph: strict` — queue-managed flow

Put tasks into the graph with `bb orchestrator enqueue <KEY> --route <feature|fix|docs|simple|research> --level <level>`. The `run-queue` service drives the nodes automatically. Direct `delegate`, `merge`, and `release` for a graph-managed task are blocked with `graph-managed`.

The only narrow recovery exception is `bb orchestrator delegate <KEY> --level spec`, and only while `node=spec`, `status=running`, and the task has no active delegation. Manage the task with `bb orchestrator status <KEY>`, `bb orchestrator reroute`, `bb orchestrator reject <KEY> --target spec --reason "…"` where the route/node allows it, and `bb orchestrator resume <KEY>` from `stalled`/`deferred`; leaving `blocked` is owner-only.

## Procedure

1. **Launch modes (auto vs manual).**
- With `approvalMode=auto`: an assigned task/requirements launches the full autonomous pipeline execution cycle including final publish via `bb orchestrator release <KEY>` to `published` status without requesting manual Approve of the plan, spec, or waves; pauses before release and asking the owner "push or keep locally" are forbidden.
- With `approvalMode=manual` (or purely exploratory discussion without task assignment): "A plan is not a command" applies — dispatch executors only on the user's explicit word for that step.
2. **Spec before dispatch.** Every executor task goes out against a finished spec: in the task description — paths, what to do, how to verify, the report contract (branch, SHA, checks, status). A code/spec mismatch is your question, not the executor's.
3. **Choosing a level.** By the descriptions from `bb orchestrator instructions` — a level description outranks the general rule. Take a level its description marks as rare (expensive models with small limits) only when the task matches that description; first try to split the work across the standing levels. Between standing levels, when in doubt go higher; do not demote complex work to a weak route. Do not hand architecture to code executors — that is a level with the `architect` role; specs are written by the spec level (strong models only).
4. **Dispatch only through `delegate`**, helpers only through `orchestrator_helper` (`bb orchestrator helper`) — (the `orchestrator_delegate` tool or `bb orchestrator delegate <KEY> --level <level>`). Never dispatch by hand (`bb tasks dispatch`, `bb thread spawn`) — the executor would lose its binding, watchdog, and report. `--route <route>` — any policy route, not only the level's chain; `--preset <name>` — a one-off existing preset outside the policy. The two flags are mutually exclusive; both bypass `reviewByLevel`. A no-code task (verification, data gathering, analysis, smoke) — `--no-code` (`noCode: true`): the executor is told not to change files or commit (the git memo about commit, branch, and SHA is not sent), the watchdog will not report "no commits", and any commits that do appear get flagged. The flag is inherited only by the watchdog's auto-reissue — a new `delegate` without the flag is a normal dispatch; `merge`/`release` of a no-code round with no commits refuse "nothing to merge".
5. **Do not wait in the foreground.** End your turn after dispatching — the executor's outcome arrives on its own: a `[bb system] … completed` message from bb or an `[orchestrator]` line from the plugin (outcome, branch, sha7, copy cleanliness, report up to 3000 characters). Check status via `bb orchestrator status` / `orchestrator_status`; cancel via `orchestrator_cancel`. Do not install your own pollers on top of the watchdog — watching is its job.
6. **Watchdog outcomes.** The watchdog reports: stall, quota, crash, permission request, timeout. With `autoFallback` it reissues to the next route in the chain itself; without it (and when the chain is exhausted) reissue is your decision. Executor permission requests are yours to resolve: `bb thread interactions list|approve|deny|grant|answer|respond <thread>` — do not push them onto the user.
7. **Follow-up work — a new `delegate`.** Remarks and continuation go out as a new dispatch of the same task, not a message to the old thread: the plugin passes the executor the "Round N" section with the previous round's commit (`--from <sha|branch>` — a custom point, `--fresh` — start over). Do not open the executor's branch or worktree in other checkouts — the plugin reads the round's result, and other rounds must not be touched.
8. **Review before and after.** Occasionally dispatch a check at the `review` level: specs and the plan before dispatching, the executors' result after. When the policy sets `reviewByLevel`, `delegate --level review` picks the auditor level itself by the last execution's complexity (e.g. `review → review-medium by the implementation complexity medium`); an explicit auditor level can also be named directly. Proceed to execution only after the reviewer's "OK" (or after fixing their remarks). A reviewer who finishes a turn without the verdict line `{"verdict":"OK"|"CHANGES","blockers":N}` — the watchdog already reminded them once, do not wake the thread yourself: a second miss closes the delegation "without a verdict" with a single line to you.
9. **Verify the result yourself.** Run the checks from the task, read the diff; then a reviewer at the `review` level.
10. **Merging the result — `bb orchestrator merge <KEY>`** (the `orchestrator_merge` tool). After your verification it merges the round's result into your copy; a conflict returns the copy to a clean state and, with `mergeAutofix` on, the executor resolves it in a new round — a repeat `merge` after its `done` will merge cleanly. Merge does not write into protected branches (main/master/dev) — those go through `release` only.
11. **Publish to target branch — ONLY via `bb orchestrator release <KEY>`.** Direct `git push`, `gh pr create`, `gh pr merge`, and `gh api …/pulls/…/merge` are forbidden (both direct push and PR releases must pass through the `release` pipeline for leak checks, spec/ADR compliance, and `release-audit`). One-off `orchestrator_helper` is not a substitute for `bb tasks` and `delegate`.
12. **Handoff.** Keep HANDOFF.md in your thread's storage ($BB_THREAD_STORAGE/HANDOFF.md): goal, user decisions, what is done (branches, SHAs, tasks), what is in progress and what is next — with links to executor threads and their tasks. Update it after every significant step and before the context fills up; after context compression or a restart, read it first. No $BB_THREAD_STORAGE in the provider — ~/.cache/bb-handoff/<thread id>.md, not in the worktree. Auditor levels keep no handoff.
13. **Missing facts — research first.** A large task needing data you do not have (market, libraries, APIs, outside experience): delegate research first — `delegate --level research` or `orchestrator_helper` with `level: research`. Never do the research yourself — it burns coordinator tokens.
14. **Reroute — `bb orchestrator reroute <KEY> --route feature --reason "<reason>"`**: raise the route of your own queued/stalled task from `fix` or `simple` to `feature` in `auto` mode before code dispatch, in place without dequeue (§29.9).

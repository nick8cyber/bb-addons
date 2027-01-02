/**
 * orchestrator §18.1 (PLUG-247a): the `en` string catalog. Keys are
 * namespaced by module; `{name}` marks an interpolation point. The `ru`
 * catalog keeps the exact historical texts; `en` carries their
 * translation. Machine contracts never become keys (verdict JSON,
 * error codes, field/setting names, prBody markers, journal labels).
 */
export const EN: Record<string, string> = {
  // ── instructions.ts — routing rule, git memo, round sections ───────
  "instr.ruleHeader":
    "Delegate work to executors only via `bb orchestrator delegate <KEY> --level <level>` " +
    "(the orchestrator_delegate tool). `--route` — any policy route, `--preset` — a one-off preset outside it. " +
    "The full procedure — the `orchestrator-coordinator` skill. " +
    "The executor's report arrives as a message — do not wait for it in the foreground.",
  "instr.ruleFooter":
    "Do not dispatch executors manually (`bb tasks dispatch`, `bb thread spawn`) — delegate only. " +
    "Do not open or modify the plugin's SQLite database — plugin commands only " +
    "(to reconcile externally merged tasks: `bb orchestrator merge <KEY> --mark-merged`, or close the tracker task).",
  "instr.flowDirect":
    "Order: 1) `bb orchestrator delegate <KEY> --level spec`; " +
    "2) `bb orchestrator delegate <KEY> --level review --kind spec_review --base-sha <base> --from <head>`; " +
    "3) `bb orchestrator delegate <KEY> --level <level> --from <head>`. " +
    "Do not switch branches in the shared project checkout; run checks, merges, and releases via `delegate` / `merge` / `release`.",
  "instr.flowStrict":
    "strict mode: enqueue work — `bb orchestrator enqueue <KEY> --route <feature|fix|docs|simple|research> --level <level>`; " +
    "run-queue drives the nodes. Direct delegate/merge/release are blocked (graph-managed), except recovery: " +
    "`bb orchestrator delegate <KEY> --level spec` only at node=spec, status=running and no active delegation. " +
    "Controls: `bb orchestrator status <KEY>`, `reroute`, `reject <KEY> --target spec --reason \"…\"`, `resume <KEY>` (owner-only out of blocked).",
  "instr.tagReleasePipeline": " (release pipeline only — do not delegate)",
  "instr.tagAuditor": " (review — read-only)",
  "instr.reviewByLevel":
    "Review by implementation complexity: {pairs} " +
    "— `delegate --level review` picks the level itself.",
  "instr.limitActive": "at most {n} active",
  "instr.limits": "Limits: {parts}.",
  "instr.levelsHeader": "Levels:",
  "instr.setupHint":
    "orchestrator plugin: the policy is not configured or is invalid — delegate refuses calls. " +
    "Setup — the `orchestrator-setup` skill, then `bb orchestrator policy validate`.",
  "instr.gitDefault": `Working with git:
- First step: git fetch origin and fast-forward the base branch (git merge --ff-only origin/<base>); if that fails — ask the coordinator.
- Work only in your own worktree and your own branch; do not check out other branches or touch the main checkout.
- Commit under the author configured in the repository: no --author or git -c user.*; if no author is configured — do not commit, say so in the report.
- No push and no PR: a local commit; report the branch and the SHA.
- Do not run git reset --hard, git clean, git checkout -- or other commands that lose someone else's work.
- Bypassing the gates is forbidden: no --no-verify, -c core.hooksPath=…, --author, or writing core.hooksPath through git config (in any scope).`,
  "instr.gitTooLong":
    "gitInstructions is longer than {max} characters ({len})",
  "instr.round":
    "Round {round}: continuing work from commit {continueFrom}" +
    " (branch {prev} of the previous round).\n" +
    "- First step: git merge --ff-only {continueFrom}; if not fast-forward —" +
    " git merge -m \"{mergeMsg}\" {continueFrom}; a conflict — ask the coordinator.\n" +
    "- Do not open the previous round's branch or enter its worktree:" +
    " work only in your own branch.",
  "instr.reviewRound": "Result under review: commit {from}{tail}",
  "instr.reviewBranch": "branch {branch}",
  "instr.reviewRoundN": "round {round}",
  "instr.tagResearcher": " (research — internet search)",
  "instr.attachList": "Attached files (read them in the repo): {list}",
  // §57.5 п.3 (r34.89, PLUG-607)
  "instr.targetAhead":
    "The main branch has moved ahead. If you merge it and a document header conflicts, run `bb orchestrator resolve-header`; do not edit `updated:` and `revision:` by hand. If the command refuses, stop and ask the coordinator.",
  "instr.noCode":
    "no-code task: do not change repository files, do not commit; the report is the result",
  "instr.noCodeFinal":
    "The end of your turn closes this delegation. A promise to come back on a timer will not work: wait inside the turn, or start a background tool and make sure it is running. Do not end the turn on an intermediate step. Start the finished report with the line “No-code result:”. If you stopped on a question to the coordinator, start with the line “No commit:” and ask it.",

  // ── commands.ts — journal outcome tails (§18.5, PLUG-245) ─────────
  "chk.ownCopy": "work in your own copy: {path}",
  "chk.ownCopyOrchestrator":
    "do not switch branches in the shared project checkout; run checks, merges, and releases via delegate / merge / release",
  "chk.ownCopyExecutor": "do not switch branches in the shared project checkout; request a dedicated worktree dispatch from the coordinator",
  "chk.callerOwnCopy": "({thread}'s own copy: {path})",
  "chk.callerNoCopy": "({thread} has no separate copy)",
  "cmd.badSpec": "bad spec: {error}",
  "cmd.interruptedRestart": "interrupted by a restart",
  "cmd.interruptedStop": "plugin shutdown",
  "cmd.skippedSetting": "settings changed",

  // ── events.ts — eventHooks parse + notifyOnFail (PLUG-246) ────────
  "ev.notJson": "not JSON: {error}",
  "ev.expectArray": "expected an array of hooks",
  "ev.hookObject": "a hook must be an object",
  "ev.nameString": "the hook name must be a string",
  "ev.nameUnique": "hook names must be unique",
  "ev.nameControl": "the hook name must not contain control characters",
  "ev.onArray": "on — a non-empty array of event names",
  "ev.runArray": "run — a non-empty argv array (no shell)",
  "ev.projectsArray": "projects — an array of project ids",
  "ev.timeoutInt": "timeoutSec — an integer 1…3600",
  "ev.notifyBoolean": "notifyOnFail — boolean",
  "ev.hookFailed": "hook {name} on {event} failed: {outcome}",
  "ev.eventFallback": "event",

  // ── trust.ts — executable-settings snapshot warnings (§18.5) ──────
  "trust.cfgBroken":
    "the release config does not parse — this part of the " +
    "executable-settings snapshot was not checked (previous keys kept)",
  "trust.hooksBroken":
    "eventHooks does not parse — hooks do not run; " +
    "the trust snapshot holds the broken-document marker",
  "trust.changed": "executable settings changed: {names}",

  // ── scan.ts — machine leak scan findings (release §4) ─────────────
  "scan.secretFile": "secret file added (.env, key, id_*)",
  "scan.possibleSecret": "possible secret ({rule}): {text}",
  "scan.personalEmail": "personal email in the text",
  "scan.machine": "machine binding ({rule}): {text}",
  "scan.bbId": "bb identifier ({rule})",
  "scan.commitSig": "commit {sha}: signature {sig}{why}",
  "scan.sigMismatch": " does not match the configured {name} <{email}>",
  "scan.sigRepoUnset":
    " — user.name/user.email is not set in the repo config",
  "scan.sigInvalid": " — commitIdentity could not be parsed",
  "scan.sigUnset": " — commitIdentity is not set in the release setting",
  "scan.botTrailer": "commit {sha}: foreign bot trailer ({trailers})",
  "scan.commitMachine":
    "commit {sha}: machine binding in the message ({rule})",
  "scan.commitHost": "commit {sha}: hostname in the message",
  "scan.commitBbId": "commit {sha}: bb identifier in the message ({rule})",
  "scan.commitEmail": "commit {sha}: personal email in the message",
  "scan.gitleaksMissing":
    "gitleaks is not installed — the category-1 machine scan is impossible",
  "scan.gitleaksMissingHint":
    "install gitleaks (https://github.com/gitleaks/gitleaks) and rerun release",
  "scan.gitleaksExit": "gitleaks failed (exit {code}): {out}",
  "scan.gitleaksReport": "gitleaks returned an unreadable report: {text}",
  "scan.secretRule": "secret ({rule})",
  "scan.gitattributesUnsafe":
    "unsafe attribute in .gitattributes (line {line}): {attr}",
  "scan.attributeHides":
    "attribute {attr}={value} hides content from scan",
  "scan.patchHides":
    "patch hides text content: remove the config key or attribute hiding diff; for a binary-to-text file, delete and re-add in separate releases or under a new name",
  "scan.grafts":
    "info/grafts parent replacement file detected — history scan refused",
  "scan.gitleaksTooOld":
    "gitleaks 8.19.0 or newer required (got: {version})",
  "scan.gitleaksCanary":
    "gitleaks canary missing for {file} — scan completeness cannot be verified",
  "scan.personalIdentity":
    "commit {sha}: personal email in signature ({who}) is not allowed",
  "scan.filenameWord": "filename",
  "scan.cat1": "secrets",
  "scan.cat2": "author identity",
  "scan.cat3": "machine binding",
  "scan.cat4": "bb identifiers",
  "scan.commitsWord": "commits",

  // ── roles.ts — §18.6 settings validation (PLUG-249) ───────────────
  "role.handoffOneLine": "handoffPath must be a single line",
  "role.handoffTooLong":
    "handoffPath is longer than {max} characters ({len})",
  "role.badJson": "invalid JSON: {error}",
  "role.notObject": "roleTexts must be a JSON object",
  "role.badKeys":
    "keys — only orchestrator|executor|auditor " +
    "(release-auditor cannot be overridden)",
  "role.mustBeString": "must be a string",
  "role.tooLong": "the result is longer than {max} characters",
  "role.textsError": "roleTexts: {path}: {message}",

  // ── delegate.ts — dispatch checks, comments, spawn path ───────────
  "del.notCoordinator":
    "thread {threadId} is not a coordinator (has a parent or executor markers)",
  "del.notCoordinatorHint":
    "delegate is only available to coordinator threads",
  "del.taskNotFound": "cannot resolve task \"{input}\": {error}",
  "del.taskNoKey": "cannot resolve task \"{input}\" to a key",
  "del.policyInvalid": "policy is not usable: {detail}",
  "del.policyInvalidHint":
    "fix it via `bb plugin config orchestrator set policy …`, then `bb orchestrator policy validate`",
  "del.routePresetConflict": "--route and --preset cannot be combined",
  "del.routePresetHint":
    "--route names a policy route; --preset dispatches a one-off existing preset",
  "del.fromFreshConflict": "--from and --fresh cannot be combined",
  "del.fromFreshHint":
    "--from names the commit to continue from; --fresh starts the round from the base",
  "del.levelForbidden":
    "--level release-audit is assigned only by the release pipeline",
  "del.levelForbiddenHint":
    "delegate executor and review levels from the policy",
  "del.levelNote":
    "review → {mapped} by the implementation complexity {level}",
  "del.unknownLevel": "level \"{level}\" is not in the policy",
  "del.unknownLevelHint": "levels: {levels}",
  "del.unknownPreset": "preset \"{preset}\": {error}",
  "del.presetNoProvider":
    "preset \"{preset}\" has no providerId in bb tasks preset show",
  "del.routeHeld": "provider quota group \"{group}\" is on hold",
  "del.routeHeldHint":
    "wait for the hold to expire or pick a preset on another provider",
  "del.limitActive": "active delegations {count}/{max}",
  "del.limitActiveHint":
    "wait for an active delegation to finish or raise limits.maxActive",
  "del.limitActiveProject": "project {project}: active delegations {count}/{max}",
  "del.limitLevel": "active \"{level}\" delegations {count}/{max}",
  "del.limitLevelProject": "project {project}: active \"{level}\" delegations {count}/{max}",
  "del.repoProjectUnresolved":
    "cannot resolve repository bb project ({why}; delegation project: {delegation})",
  "del.taskDelegated": "task {taskKey} already has an active executor",
  "del.taskDelegatedHint":
    "use `bb orchestrator status` / `bb orchestrator cancel` first",
  "del.holdReason": "route unavailable: {text}",
  "del.routeHeldNote":
    "{text} — route {route} marked unavailable for 15 minutes",
  "devin.presetContract":
    "preset {preset}: acp-devin requires modelId swe-2-1-medium with reasoningLevel max, swe-2-flash-medium with reasoningLevel medium or modelId claude-opus-5-5-medium with reasoningLevel high, xhigh or max, preset has: {modelId}/{reasoningLevel}",
  "devin.helperPresetUnreadable":
    "preset {preset}: cannot read the helper preset ({error}), provider and model are unchecked — the helper was not started",
  "devin.emptyResponse": "empty response",
  "del.dispatchRefused": "dispatch to {route} refused: {detail}",
  "del.dispatchUnknown": "the dispatch result is unknown ({detail})",
  "del.dispatchUnclean":
    "dispatch did not answer cleanly: exit {code}",
  "del.dispatchUnknownHint":
    "the delegation stays `dispatching`; the reconcile pass will link the thread or remove the record",
  "del.ownSpawnUnavailable": "own spawn unavailable: {error}",
  "del.noThreadId":
    "delegation {id} has no thread_id for the setup steps",
  "del.leftDispatching":
    "delegation left 'dispatching' before step 6 (now '{status}')",
  "del.dispatchAfterSpawn": "dispatch failed after spawn: {error}",
  "del.comment":
    "Delegated: {note}, route {route}, preset {preset}, thread {threadId}",
  "del.levelWord": "level {level}",
  "del.spawnRefused": "spawn refused{code}: {reason}",
  "del.spawnNoId": "threads.spawn returned no thread id",
  "wt.spawnNoThread": "threads.spawn returned no thread id",
  "wt.spawnNoThreadHint": "the coordinator thread was not created",
  "wt.spawnNoEnv":
    "threads.spawn created thread {threadId} without environmentId and getThread is unavailable",
  "wt.spawnNoEnvHint":
    "the coordinator thread was stopped and archived; retry with thread-polling support",
  "wt.baseMissing": "worktree create: no base sha for project {project}",
  "wt.baseMissingHint":
    "worktree create: pass --target <branch> or resolve a published origin/<branch>",
  "wt.spawnMissing": "worktree create: spawn seam is required for project {project}",
  "wt.envGone":
    "coordinator thread {threadId} env {envId} is gone before provisioning finished",
  "wt.envGoneHint": "create the coordinator worktree again",
  "wt.provisioningTimeout":
    "coordinator env {envId} of thread {threadId} did not become ready in time",
  "wt.provisioningTimeoutHint": "the coordinator worktree provisioning did not finish in time",
  "del.baseUnchecked": "base not checked: {reason}",
  "del.baseSkip.no-cmd": "no command runner",
  "del.baseSkip.remote-host": "the target host is not this machine",
  "del.baseSkip.project-list": "bb project list unreadable",
  "del.baseSkip.no-local-path":
    "the project has no local_path source on the target host",
  // §20.1 п.5 (r34.4): route-level capacity — queued, then the chain
  // moves on.
  "del.routeBusy": "route \"{route}\" is busy — the delegation is queued",
  "del.routeBusyExhausted":
    "route \"{route}\" stayed busy past the wait — the next route takes over",
  "del.routeSkipped": "route \"{route}\" skipped: {reason}",

  // ── release.ts ──────────────────────────────────────────────────────
  "rel.gitFailed": "git {cmd} failed (exit {code}): {out}",
  "rel.noOutput": "no output",
  "rel.settingsUnknown":
    "settings project not resolved ({why}); delegation project {delegation}",
  "rel.settingsUnknownHint":
    "bind a bb project to the copy repository (§6) and retry",
  "rel.worktreeListFailed": "git worktree list exited with code {code}",
  "rel.projectListFailed": "bb project list exited with code {code}",
  "rel.projectListJson": "bb project list returned an unexpected JSON shape",
  "rel.realpathFailed": "realpath of the copy's main directory failed",
  "rel.repoRootUnconfirmed":
    "the copy repository's work root is not confirmed ({path}); release refused",
  "rel.remoteUrlFailed": "git remote get-url exited with code {code}",
  "rel.settingsAmbiguous":
    "the copy repository matches several bb projects ({list}); " +
    "delegation project {delegation} is not among them",
  "rel.settingsAmbiguousHint":
    "leave a single bb project on this repository (§6) and retry",
  "rel.settingsNoMatch": "no bb project matched the copy repository",
  "rel.missingNoDone": "no delegation in status done",
  "rel.noCode": "release {key}: no-code task: nothing to merge",
  "rel.missingNoSha":
    "delegation result has no recorded sha — cannot bind a review",
  "rel.missingNoReview":
    "no auditor-level review on the published result {sha7}",
  "rel.missingReviewStatus":
    "review on {sha7} (level {level}) is in status {status}",
  "rel.verdictMissing":
    "review verdict found neither in comments nor in the thread result",
  "rel.verdictNotOk": "last review — verdict is not «OK» (§16.7 JSON)",
  "rel.acceptFailed": "release {key}: acceptance failed — {missing}",
  "rel.dirty":
    "the working copy has uncommitted changes — release refused",
  "rel.dirtyHint": "commit or remove the changes and retry",
  "rel.syncCommitsExtra":
    "release {taskKey}: during sync, commits landed on {branch} above " +
    "the reviewed tip {sha7}: {list}",
  "rel.syncCommitsHead":
    "release {taskKey}: during sync, commits landed on {branch} above " +
    "the reviewed tip {sha7} (tip {head})",
  "rel.syncCommitsHint":
    "the review covers the tip as of the gate — retry release once the " +
    "executor is stopped",
  "rel.stopHint": "retry release once the executor is stopped",
  "rel.checksCommitsHint":
    "the review covers the tip after sync — retry release once the " +
    "executor is stopped",
  "rel.branchPushed": "branch {branch} is already pushed — sync=rebase refused",
  "rel.branchPushedHint":
    'switch the project to sync="merge" or create a new branch',
  "rel.rebaseConflict": "rebase onto {target}: conflict — resolve manually",
  "rel.rebaseForeign":
    "release {taskKey}: after rebase, branch {branch} has commits outside " +
    "the reviewed range: {list}",
  "rel.mergeConflict": "merge {target}: conflict — resolve manually",
  // §57.4 п.3 (r34.89, PLUG-607)
  "rel.mergeConflictFiles": "outside the document header: {files}",
  "rel.headerMergeFailed": "the header could not be merged: {reason}",
  "rel.headerMergeCommitFailed": "the merged header commit was refused: {out}",
  "rel.headerMergeCommitDiffers": "the commit does not hold the merged content",
  // §57.3, §57.5 (r34.89, PLUG-607)
  "hdr.body-conflict": "conflict in the document body",
  "hdr.no-header-conflict": "no conflict in the header",
  "hdr.date-format": "the date is not YYYY-MM-DD",
  "hdr.revision-format": "the revision number could not be read",
  "hdr.revision-parts": "the revision numbers have a different number of parts",
  "hdr.quotes": "the quotes around the `revision:` value differ",
  "hdr.line-endings": "the line endings differ",
  "hdr.not-single-insert": "one side rewrote or removed a part of the earlier record",
  "hdr.different-places": "the records were added in different places of the line",
  "hdr.revision-mismatch": "the revision numbers of the header lines disagree",
  "hdr.self-check": "the result did not pass the document check",
  "hdr.too-large": "the file is too large",
  "hdr.not-text": "the file is not text",
  "hdr.too-many-conflicts": "too many conflicts",
  "hdr.git-error": "git failed",
  "hdr.writeFailed": "could not write the files or stage them",
  "hdr.refusedHint": "no file was changed; stop and ask the coordinator",
  "hdr.noCopy": "the thread has no working copy",
  "hdr.otherHost": "the working copy is on another host",
  "hdr.copyLocked": "the working copy is held by a plugin lock",
  "hdr.noMerge": "there is no unfinished merge",
  "hdr.octopus": "more than one commit is being merged",
  "hdr.notTarget": "the commit being merged is not from the main branch (origin/{target})",
  "hdr.edited": "the file was already edited: {path}",
  "hdr.notDocument": "not an .md document",
  "hdr.missingVersion": "one of the three versions is missing or it is not a regular file",
  "hdr.bodyLeft": "body conflicts left: {n}",
  "rel.checksCommitsDuring":
    "release {taskKey}: during the checks, commits landed on {branch} " +
    "above the reviewed tip: {list}",
  "rel.checksCommitsAfter":
    "release {taskKey}: after the checks, commits landed on {branch} " +
    "above the reviewed tip: {list}",
  "rel.trailerForeign":
    "release {taskKey}: while writing the trailer, foreign commits " +
    "landed on {branch} (tip {head})",
  "rel.checkFailed":
    "project check failed: {check} (exit {code})",
  "rel.checkTimeout":
    "check \"{command}\" did not finish within {min} min — check processes stopped",
  "rel.checksFailedNotice": "{taskKey}: release stopped at project checks: {error}. Fix the failure and rerun `bb orchestrator release {taskKey}`.",
  "rel.checksNiceInvalid": "Expected an integer from 0 to 19. Using 10.",
  "rel.checksQueueBusy":
    "checks queue is busy with another release: check \"{command}\" did not acquire the checks lock within {sec} s — retry release",
  "rel.poolQueueWait":
    "waiting for a free worker pool slot (queue depth {depth}, budget {sec} s)",
  "rel.procLeftoverWarn":
    "check \"{command}\" left processes ({count}) — stopped",
  "rel.checkStdout":
    "stdout (last {lines} lines):\n{tail}",
  "rel.checkStderr":
    "stderr (last {lines} lines):\n{tail}",
  "rel.docsTrailerCommit": "release: docs not required",
  "rel.adrTrailerCommit": "release: ADR not required",
  "rel.verdictUnparsableProblem":
    "the reviewing agent's reply does not parse as strict JSON",
  "rel.verdictUnparsableFix": "rerun the audit or check manually",
  "rel.hookMissingWrappers": "missing wrappers: {missing}",
  "rel.hookStale":
    "the installed shared hooks are stale or incomplete ({problems})",
  "rel.hookStaleHint":
    "reinstall the hooks: node {installPath} --hooks-dir {hooksDir}",
  "rel.disabled": "release is not configured",
  "rel.disabledHint":
    "set `bb plugin config orchestrator set release '<json>'` (§6)",
  "rel.cfgInvalid": "release config: {detail}",
  "rel.cfgInvalidHint":
    "fix the `release` setting and run `bb plugin reload orchestrator`",
  "rel.auditLevelMissing": 'level "{level}" is not defined in the policy',
  "rel.auditLevelMissingHint":
    "add a release-audit level with a route chain to policy (§3)",
  "rel.inProgress": "a release for task {taskKey} is already running",
  "rel.mergedNoBranch":
    "the delegation is marked merged but merged_into is not recorded",
  "rel.mergedNoCopy":
    "the result is merged into the coordinator copy, but the calling " +
    "thread has no working copy",
  "rel.noExecThread":
    "the delegation has no executor thread — the working copy is not found",
  "rel.noCopy":
    "the executor has no working copy (environmentPath/environmentBranchName empty)",
  "rel.execTurn":
    "release {taskKey}: the executor thread has a turn in flight — its " +
    "new commits are not covered by the result review",
  "rel.execTurnHint": "wait for the executor's turn to finish and retry",
  "rel.excluded":
    "settings project {project} is excluded from release " +
    "(excluded: true); delegation project {delegation}",
  "rel.requireNote":
    "release {taskKey}: a note is required: --kb <note> or --no-kb <reason>",
  // §2 step 0.1 (r11.4): an immediate refusal before the paid audit —
  // the CLI prints it as `release-refused: unmerged-ui: …`.
  "rel.unmergedUi":
    "unmerged-ui: task {key} has unmerged UI changes ({files}); " +
    "publishing the current branch would reset the working UI to " +
    "{target} and wipe its components. Merge task {key}'s commit or " +
    "pass --force-drop-unmerged <reason>",
  "rel.copyBusy":
    "the coordinator copy has an unfinished operation ({ops})",
  "rel.copyBusyHint":
    "finish or abort it (git merge|cherry-pick|revert|rebase --abort) and retry",
  "rel.copyDirty": "the coordinator copy is dirty (uncommitted edits)",
  "rel.copyDirtyHint": "commit or remove the changes and retry",
  "rel.detached": "the coordinator copy is on a detached HEAD — no branch",
  "rel.detachedHint": "switch to a branch (git switch <branch>) and retry",
  "rel.copyNotRestored":
    "the coordinator copy did not return to its original state: {error}",
  "rel.copyNotRestoredHint":
    "copy {repo} — sort it out manually; an unfinished merge may remain",
  "rel.resultMissing":
    "release {taskKey}: delegation result {sha7} is missing in copy {repo}",
  "rel.unreviewed":
    "release {taskKey}: branch {branch} contains commits above the " +
    "reviewed result {sha7}: {list}",
  "rel.unreviewedHint":
    "return the branch to result_sha or dispatch a review of the new result",
  "rel.mergeCommitMissing":
    "release {taskKey}: merge commit {sha7} ({key}) is missing in copy {repo}",
  "rel.mergeCommitMissingHint":
    "restore the merge commit or fix the merge record",
  "rel.foreignCommits":
    "release {taskKey}: commits without a merged delegation in the " +
    "{branch} range: {list}",
  "rel.foreignCommitsHint":
    "a review of the whole tip covers them: bb orchestrator delegate " +
    "{taskKey} --level <audit level> --from {tip}",
  "rel.noMergedReview":
    "release {taskKey}: no review of the merged result {label}",
  "rel.mergedReviewHint":
    "dispatch a review of the merged result: bb orchestrator delegate " +
    "{key} --level <audit level> --from {sha}",
  "rel.mergedReviewStatus":
    "release {taskKey}: review of {label} is in status {status}",
  "rel.mergedReviewVerdict":
    "release {taskKey}: review verdict of {label} {word}",
  "rel.verdictMissingWord": "not found",
  "rel.verdictNotOkWord": "not «OK»",
  "rel.prevPublishedMissing":
    "release {taskKey}: the previous published tip {sha8} is missing " +
    "in copy {repo}",
  "rel.prevPublishedMissingHint":
    "the new round continues from published_sha — retry from a copy " +
    "that has this commit",
  "rel.notFastForward":
    "the publication branch is not a fast-forward from {sha8} — the " +
    "new round must continue from published_sha",
  "rel.scanBlockers":
    "release {taskKey}: the machine scan found {n} blocking findings:\n{list}",
  "rel.commitIdentityHint":
    "first verify repo git config matches the allowed identity {expected} (resolve any mismatch before delegating); then re-apply the verified tree via a fresh round (bb orchestrator delegate {taskKey} --level <level> --fresh in off/shadow; owner-only dequeue + enqueue in strict) with no --author or Co-Authored-By (add Closes #<N> for an external PR), run review, and rerun release — do not ask the owner for manual gh pr merge or releaseConfig edits",
  "rel.auditInstr":
    "Release audit (pipeline step 5). " +
    "The audit input is file {packet} — read it in full. " +
    "Audited range: {base}..{sha}; check commit {sha} in the current " +
    "repository copy. " +
    "Result — ONE message of strict JSON " +
    '{\"verdict\":\"APPROVE\"|\"REJECT\",\"findings\":[…]} with no ' +
    "commentary; findings — with no secret values (mask them).",
  "rel.auditInstrPublic":
    "Release audit (pipeline step 5). Read the audit packet below in full. " +
    "Audited range: {base}..{sha}; check commit {sha} in the current repository copy. " +
    "Result — ONE message of strict JSON " +
    '{"verdict":"APPROVE"|"REJECT","findings":[…]} with no ' +
    "commentary; findings — with no secret values (mask them).",
  "rel.stoppedBeforeAudit":
    "release stopped before audit dispatch: stage \"{stage}\", {duration}; {output}",
  "rel.stoppedBeforeAuditNotice":
    "release {taskKey} stopped before audit dispatch at stage \"{stage}\" ({duration}); {output} — retry release",
  "rel.taskDelegated":
    "task already has active delegation #{id} ({level}, {status})",
  "rel.taskDelegatedHint":
    "wait for the delegation to finish or cancel it: bb orchestrator cancel {id}",
  "rel.outputLinePart": "last output line: \"{line}\"",
  "rel.idleMin": "{min} min without progress",
  "rel.idleMinNotice": "{min} min without progress",
  "rel.restartInterrupted": "interrupted by plugin restart",
  "rel.worktreeBusy": "worktree {path} is already in use by release {busyKey}",
  "rel.checksPending":
    "checks for release {taskKey} are still finishing in {target}",
  "rel.prepareFloor":
    "timing.prepareMinutes ({prepare}) is less than checksMinutes ({checks}) + 5 — using {effective}",
  "rel.stage.precheck": "pre-release checks",
  "rel.stage.sync": "sync with {target}",
  "rel.stage.docsGate": "accepted documents gate",
  "rel.stage.checks": "project check {detail}",
  "rel.stage.docsTrailer": "Docs-not-needed trailer",
  "rel.stage.scan": "machine scan",
  "rel.stage.auditDispatch": "audit dispatch",
  "rel.stage.unknown": "unknown (pre-PLUG-443 release)",
  "rel.auditTimeout": "the audit did not finish within {min} min",
  "rel.auditTimeoutNotice":
    "release {taskKey} stopped: the audit did not finish within {min} " +
    "min — retry release",
  "rel.auditLost": "the release audit record is lost",
  "rel.auditLostNotice":
    "release {taskKey} stopped: the audit record is lost — retry release",
  "rel.auditReissueLost": "the audit reissue did not happen",
  "rel.auditOutcome": "the audit finished with outcome {status}",
  "rel.auditOutcomeNotice":
    "release {taskKey} stopped: the reviewing agent finished with " +
    "outcome {status} — {why}",
  "rel.auditCancelled": "the audit was cancelled, no release",
  "rel.auditInputLost": "audit input lost (audit-input-lost)",
  "rel.auditDispatchFailed": "could not start the release audit",
  "rel.auditUnreadable": "audit verdict unreadable (review-verdict-unreadable)",
  "rel.auditFailClosedNotice":
    "release {taskKey} failed closed: {reason}",
  "rel.auditExhausted": "the {level} chain is exhausted, no release",
  "rel.rejectReasonUnparsable": "the auditor's reply does not parse",
  "rel.rejectUnparsableSuffix": " (unparsable reply)",
  "rel.rejectNotice": "release audit {taskKey}: REJECT{unp}\n{list}",
  "rel.noFindings": "- no findings in the reply",
  "rel.publishFailed": "release {taskKey} failed while publishing: {error}",
  "rel.selfReloadManual": "\nreload orchestrator manually: {error}",
  "rel.selfReloadUnconfirmed":
    "\nreload orchestrator manually: the automation is unconfirmed",
  "rel.prMerged": "PR merged {taskKey}: {url}{sha}",
  "rel.prMergedSha": " → {sha7}",
  "rel.prWatchImpossible": "cannot watch PR {taskKey}: {error}",
  "rel.prClosed": "PR closed unmerged {taskKey}: {url}",
  "rel.prStale": "PR pending {hours} h {taskKey}: {url}",
  "rel.viewNoCmd": "command.view is not set",
  "rel.viewExit": "command.view exited with code {code}: {tail}",
  "rel.viewNotJson": "command.view: reply is not JSON: {out}",
  "rel.viewBadState": "command.view: unexpected state: {state}",
  "rel.viewNone": "the provider changed to none — watching is impossible",
  "rel.ghViewNotJson": "gh pr view: reply is not JSON: {out}",
  "rel.ghViewBadState": "gh pr view: unexpected state: {state}",
  "rel.prUnavailable": "the PR provider is unavailable: {why}",
  "rel.ghNotAuth": "gh missing or not authenticated (code {code}): {tail}",
  "rel.cmdNotSet": "command.{kind} is not set",
  "rel.cmdNotFound": "command.{kind}: executable not found: {file}",
  "rel.prCredUrl": "PR not created: URL with credentials",
  "rel.foreignPr":
    "PR {url} of branch {branch} was not created by this release " +
    "(Источник: {src}) — release does not write to a foreign PR branch",
  "rel.noSrc": "none",
  "rel.findExit": "PR provider (find) exited with code {code}: {out}",
  "rel.viewErr": "PR provider (view): {error}",
  "rel.prCreateExit": "PR not created (code {code}): {out}",
  "rel.prNoOutput": "PR not created: {out}",
  "rel.prNoOutputWord": "no output",
  "rel.published": "released {taskKey}: {sha7} into {branch}; task done",
  // §2 п.0.2 (r11.9): the result is already on origin/<target> — upstream release.
  "rel.publishedUpstream":
    "released {taskKey}: already in {branch} ({sha7}); task done",
  "rel.upstreamCommitMissing":
    "upstream-commit-missing: marked commit {sha7} not found on origin/{target} — release refused, the task is not closed",
  "rel.upstreamNoRepo":
    "no-repo: local repository of project {project} not found for the upstream release",
  "rel.branchPublished":
    "branch published {taskKey}: {branch}; open the PR manually",
  "rel.prCreated": "PR opened {taskKey}: —; watching until merged",
  "rel.prLine": "{word} {taskKey}: {url}; watching until merged",
  "rel.prUpdated": "PR updated",
  "rel.prOpened": "PR opened",
  "rel.kbNote": "KB note: {note}",
  "rel.kbNone": "KB not required: {reason}",
  "rel.postCheck": "post-check: {msg}",
  "rel.cleanupBlocked": "{taskKey}: copy cleanup skipped: {reason}",
  "rel.cleanupFailed": "{taskKey}: copy cleanup failed: {error}",
  "rel.cleanupInterrupted": "interrupted {n} times",
  "rel.cleanupKept": "{taskKey}: left after the cleanup {n}: {list}",
  "rel.cleanupKeptMore": " and {n} more",
  "rel.postCheckFail": "the post-check failed: {error}",
  "rel.selfReloadOk": "; reloaded: orchestrator",
  "rel.selfReloadFail":
    "; orchestrator did not come up after the reload / the copy is at " +
    "{last}, expected {expected}",
  "rel.selfReloadDeferred":
    "; orchestrator will reload itself once finished: {blockers}",
  "rel.selfReloadRetry":
    "; orchestrator has not reloaded yet (attempt {attempt} of 3) — will retry automatically",
  "rel.selfReloadLate": "{taskKey}: deferred orchestrator reload",
  "rel.selfReloadStillWaiting":
    "{taskKey}: orchestrator has not reloaded for {min} min — waiting for: {blockers}. It will reload automatically once they finish; no action needed",
  "rel.selfReloadDown":
    "orchestrator has not responded for 3 min after reload; release outcomes will arrive once it is back up",
  "rel.pluginReloading":
    "orchestrator is reloading after a release — retry in a minute",
  "rel.pluginDisposed":
    "orchestrator is restarting — operation interrupted, retry in a minute",
  "rel.fetchFailed": "fetch failed — {error}",
  "rel.landedOutside": "commits outside release landed on {branch}: {list}",
  "rel.notAncestor":
    "the published {sha8} is not an ancestor of {target} (remote head {head})",
  "rel.remoteMismatch":
    "remote branch {remote} points at {sha8}, we pushed {sha82}",
  "rel.prNotFound": "no PR found for branch {branch} → {target}",
  "rel.rescanNoBase":
    "scan skipped, no remote range base (first release onto a new branch)",
  "rel.rescanEmpty": "scan skipped, the remote range is empty",
  "rel.rescanFound":
    "the remote-range rescan found findings:\n{list}",
  "rel.rescanFailed": "the rescan failed: {error}",
  "packet.title": "# Release audit",
  "packet.task": "- Task: {taskKey} — {title}",
  "packet.repo": "- Repository (working copy with the task result): {repo}",
  "packet.branch": "- Branch: {branch} → {action} into {target}",
  "packet.range": "- Range: {base}..{head}",
  "packet.visibility": "- Repository visibility: {status} (source: {source}); leaks.machine={machine}, leaks.bbIds={bbIds}",
  "packet.visibilityPublic": "public",
  "packet.visibilityPrivate": "confirmed private",
  "packet.noDocs": "- --no-docs: {text}",
  "packet.adrIndexOutdated":
    "ADR check: files in docs/adr/ were modified, but docs/adr/README.md or docs/adr/decision-tree.md index was not touched — verify index is up to date.",
  "packet.adrOptOut": "ADR opt-out (--no-adr): {reason}",
  "packet.adrMissing":
    "ADR check (WARNING): source code was modified with docs/adr/ present, but no ADR was added/updated and no --no-adr was passed. If architectural invariants, contracts, isolation, or platform APIs were changed, return REJECT (category: docs). Also verify numeric file/suite counters in affected specs.",
  "packet.kb": "- --kb: {text}",
  "packet.noKb": "- --no-kb: {text}",
  "packet.forceDropUnmerged":
    "- --force-drop-unmerged: {reason} — dropped unmerged UI " +
    "features: {tasks}",
  "packet.commits": "## Commits",
  "packet.docs": "## Related documents to check for staleness",
  "packet.noMap":
    "- no map: check all repository documents (docs/, README*, ADR)",
  "packet.noDocsTouched": "- no documents touched according to the map",
  "packet.findings": "## Machine scan findings (step 4)",
  "packet.none": "- none",
  "packet.diff": "## Release diff",
  "pp.cmdOk": "{name}: ok",
  "pp.cmdNoCheckout": "{name}: no checkout",
  "pp.cmdSkipped": "{name}: skipped — {tail}",
  "pp.cmdTimeout": "{name}: timeout",
  "pp.cmdInterrupted": "{name}: interrupted by a restart",
  "pp.cmdFailed": "{name}: failed (code {code}){tail}",
  "pp.noCheckout": "no checkout",
  "pp.copyUpdated": "copy updated",
  "pp.copyNotUpdated": "copy not updated",
  "pp.skipWhen": "no changes matching when",
  "pp.stoppedBy": "{name} did not pass",
  "pp.notWaited": "did not wait for {waiting}",
  "pp.waitLock": "the copy lock",
  "pp.waitQueue": "the command queue",
  "pp.waitFinish": "the steps to finish",
  "pp.noProject": "settings project not resolved",
  "pp.otherRepo": "a different repository — not updated",
  "pp.wrongBranch": "the copy is not on {branch} — not updated",
  "pp.fetchFailed": "fetch failed: {err}",
  "pp.ffFailed": "ff failed ({err})",
  // §22.3: friendly reasons in the copy-check order (raw git output —
  // the plugin log only).
  "pp.copyWrongState":
    "the copy is on {where} — the new version is not loaded; " +
    "switch the copy to {target}",
  "pp.detached": "a detached commit",
  "pp.copyDiverged":
    "the copy has {n} local commits not in {target} — " +
    "the new version is not loaded",
  "pp.copyDirty":
    "the copy has uncommitted changes ({n} files) — " +
    "the new version is not loaded",
  "pp.copyUpdateFailed":
    "could not update the copy — the new version is not loaded; " +
    "details in the plugin log",
  // §22.4: the outcome-line tail for reloaded interface plugins.
  "pp.reloadPage": "reload the BB page to see the new version: {list}",
  "pp.reloadDisabled": "plugin reload is off",
  "pp.depsChanged":
    "{id}: dependencies changed — reinstall them and reload manually",
  "pp.registryUnread":
    "{id}: the provider registry could not be read — reload manually",
  "pp.turnsRunning": "{id}: turns in flight — reload later",
  "pp.reloadFailed": "{id}: reload failed: {err}",
  "pp.reloaded": "reloaded: {list}",
  "pp.skipped": "skipped: {list}",
  "pp.noChanges": "no plugins changed",
  "store.busyTarget":
    "a release to {target} is already running for {busyKey} — " +
    "one release per target",

  // ── server.ts / hooks ───────────────────────────────────────────────
  "hook.expired":
    "push refused: the release marker has expired — rerun " +
    "`bb orchestrator release`",
  "hook.wrongBranch":
    "push refused: the release marker was issued for another branch " +
    "({remote} ≠ the marker's branch)",
  "hook.wrongCommit":
    "push refused: the release marker was issued for another commit ({sha})",
  "hook.noToken":
    "push refused: publishing goes only through " +
    "`bb orchestrator release` (no one-time marker)",
  // §22.1: shared `pre-commit` gate texts — the finding format and the
  // type names ("<file>:<line> — <type>: <fragment>").
  "hookPc.finding": "{file}:{line} — {type}: {text}",
  "hookPc.findingWarn": "{file}:{line} — {type}: {text} (warning)",
  "hookPc.typeMachine": "machine path",
  "hookPc.typeThreadId": "thread id",
  "hookPc.typeEmail": "email",
  "hookPc.typeSecret": "secret",
  "hookPc.targetBranch": "cannot commit to target branch, work in a task worktree",
  "hookPc.projectsRegistryMissing": "projects registry not found — target branch refusal relies only on settings snapshot; run bb orchestrator hooks install",
  "hookPc.coordinatorNoCode": "coordinator does not write code: delegate",
  "hookPc.coordinatorMixed": "coordinator does not write code: delegate (paths outside docs: {paths})",
  "hookPc.helperNoCommit": "helper never commits, report outcome as text to caller",
  "hookPc.foreignCopy": "commit outside task worktree",
  "hookPc.architectNoCode": "architect does not commit code, report outcome as text",
  "hookPc.specNoCode": "spec executor must not commit code (code paths: {paths})",
  "hookPc.dbUnavailable": "plugin database unavailable ({error}) — only the target branch was checked",
  "hookPc.attributesUnsafe": "unsafe .gitattributes:\n{list}",
  "hookPc.attributesHide": "git attribute hides content from scan:\n{list}",
  "hookPc.patchHidden": "patch hides text content (completeness check): {paths}",
  "hookPc.patchFailed": "failed to build or parse staged patch ({error})",
  "hookPc.patchTooLarge":
    "staged patch exceeds 128 MiB — split the commit into smaller commits (bulk moves by directory)",
  "status.moreErrs": " (+{n} more)",
  "status.fixSetting": "fix `{name}`",
  "status.reloadHint": " — then `bb plugin reload orchestrator`",
  "status.settingsPending": "Unconfirmed setting changes: {n} ({names}). Review them in plugin settings.",
  "status.execChanged": "changed executable settings: {names}",
  "status.noIdentity":
    "warning: no commit author configured (release.commitIdentity) — " +
    "the scan does not block commit signatures",
  "status.noDelegations": "no delegations",
  "status.notifyMuted": " (notifications muted, pending auto restore)",
  "status.coordCancel": " (cancelled by the coordinator)",
  "status.releaseCleanup":
    "{taskKey} is released, cleaning up copies: {done} of {total}",
  "status.releaseCleanupQueued":
    "{taskKey} is released, the copy cleanup is queued",
  "status.releaseCleanupRetry":
    "{taskKey} is released, the copy cleanup retries in {min} min",
  "status.selfReloadWaiting":
    "orchestrator waiting to reload ({min} min): {blockers}",
  "cli.reminder":
    "The executor's report arrives as a message — end your turn.",
  "cli.noCodeDescribe":
    "Mark the delegation «no-code task» (§4.1 r28): the executor " +
    "must not commit, the watchdog does not expect commits",
  "cli.releaseUsage":
    "bb orchestrator release <KEY> [--no-docs <reason>] " +
    "[--no-adr <reason>] " +
    "[--kb <note>|--no-kb <reason>] [--force-drop-unmerged <reason>] " +
    "[--json]",
  "cli.releaseUsageShort":
    "bb orchestrator release <KEY> [--no-docs <reason>] " +
    "[--no-adr <reason>] " +
    "[--kb <note>|--no-kb <reason>] [--force-drop-unmerged <reason>]",
  "cli.kbConflict": "--kb and --no-kb are mutually exclusive",
  "cli.releaseStarted":
    "release {taskKey}: audit dispatched (release #{id}, thread " +
    "{thread}; settings project {settings}, delegation project {delegation})",
  "cli.scanWarnings": "\nscan warnings:\n{list}",
  "cli.releaseDoneUpstream":
    "release {taskKey}: already in upstream — release done (release #{id}); task done\n",
  "cli.releaseReminder":
    "\nthe outcome arrives as an [orchestrator] message — end your turn.\n",
  "cli.delegated":
    "delegated {taskKey}: level={level} route={route} thread={thread} " +
    "(delegation #{id})",
  "cli.note": "note: {note}",
  "cli.setupErrors": "setup errors: {list}",
  "cli.cancelled": "cancelled delegation #{id}",
  "cli.cancelledQueued": "delegation #{id} cancelled (removed from the queue)",
  "cli.noDelegation": "no delegation {ref}",
  "cli.noDelegationHint": "see `bb orchestrator status`",
  "cli.policyEmpty": "(policy is empty)",
  "cli.policyValid": "policy is valid",
  "cli.unknownPolicySub": 'unknown policy subcommand "{sub}" (show|validate)',
  "cli.cannotGenerate":
    "cannot generate the routing rule without a valid policy",
  "cli.cannotGenerateHint":
    "set it up via the `{skill}` skill (§2.1), then " +
    "`bb orchestrator policy validate`",
  "cli.noCallerThread":
    "release works only from a bb thread (BB_THREAD_ID is absent)",
  "cli.delegateUsage":
    "usage: bb orchestrator delegate <KEY> [--level <level>] [--role <pack-id>] " +
    "[--route <r>|--preset <p>] [--instructions <t>] " +
    "[--from <sha|branch>] [--attach <p>]… [--privacy normal|strict] [--fresh] [--no-code]",

  // ── policy.ts parse errors ──────────────────────────────────────────
  "pol.coordFailoverPublic": "provider {provider} is public: coordinator failover to a public provider is forbidden",
  "pol.coordPresetMissing":
    'coordinator-preset-missing: preset "{preset}" not found in bb tasks preset list',
  "pol.coordPresetPublic":
    'provider {provider} of preset "{preset}" is public: coordinator on a public provider is forbidden',
  "pol.coordFailoverUnknownKey": "unknown coordinator failover option",
  "pol.coordFailoverChain": "expected an array with {min}–8 candidates",
  "pol.coordFailoverProvider": "expected a provider name without whitespace",
  "pol.coordFailoverEffort": "unsupported handoff effort",
  "pol.coordFailoverDuplicate": "duplicate provider and model",
  "pol.coordFailoverLimit": "expected an integer from 1 to {max}",
  "wd.coordFailoverInstructions": "Continue as {role}. For now only take the work over: read the handoff and answer with one short line. Do not delegate, merge or release: the work becomes yours after this turn, and a message will tell you so. The {provider} provider ran out of quota: {error}. Unfinished delegations: {delegations}. Unfinished releases: {releases}. Tasks: {tasks}. Check the source thread’s handoff file{path}. The attached handoff document contains the full transcript.",
  "wd.coordFailoverReady": "Coordinator failover is complete: the work is now yours — delegations: {delegations}, releases: {releases}. Continue from the handoff.",
  "wd.coordFailoverBlocked": "Coordinator failover blocked",
  "wd.coordFailoverBlockedBody": "The {provider} provider ran out of quota. Automatic handoff could not finish ({reason}).",
  "wd.coordFailoverChildrenLeft": "The source thread still has live children; its role was removed and the thread was kept open.",
  "rebind.summary": "Transferred unfinished work from {from}: {delegations} delegations, {releases} releases, {helpers} helpers, {tasks} queued tasks (tasks: {keys}).",
  "rebind.fromFallback": "previous coordinator",
  "rebind.summaryNoProject": "Of them without a project: {n}.",
  "status.orphanHeader": "Work waiting for a new coordinator:",
  "status.orphanLine": "{who}{archived}: tasks {keys}; {delegations} delegations, {releases} releases, {helpers} helpers, {tasks} queued tasks",
  "orphan.push": "Work waiting for a new coordinator",
  "orphan.deletedThread": "deleted thread",
  "orphan.untitledThread": "untitled thread",
  "orphan.archived": " (archived)",
  "orphan.moreKeys": " and {n} more",
  "orphan.pushBody": "{who}: {counts}. Tell the coordinator you choose: continue for {threadId}.",
  "orphan.pushKeys": " Tasks: {keys}",
  "orphan.pushDelegations": "delegations {n}",
  "orphan.pushReleases": "releases {n}",
  "orphan.pushHelpers": "helpers {n}",
  "orphan.pushTasks": "queued {n}",
  // §60 (PLUG-565): explicit takeover.
  "status.orphanOwnerHint": "tell the coordinator you choose: continue for {threadId} (\"{title}\"); command: bb orchestrator takeover {threadId}",
  "status.orphanAgentNote": "a transfer needs the owner's direct word",
  "cli.helpTakeoverS": "take over another coordinator's work on the owner's word",
  "takeover.usage": "usage: bb orchestrator takeover <old thread> [--stop-old] [--dry-run] [--json] — from the successor's thread",
  "takeover.counts": "{delegations} delegations, {releases} releases, {helpers} helpers, {tasks} queued tasks",
  "takeover.summary": "The work of \"{title}\" is yours now: {counts}.",
  "takeover.summaryAgain": "The work of \"{title}\" is already yours, moved in addition: {n} ({counts}).",
  "takeover.summaryDryRun": "Dry run, nothing changed. Would move from \"{title}\": {counts}.",
  "takeover.projectLine": "  {project}: {counts}; tasks {keys}",
  "takeover.noProject": "no project",
  "takeover.skippedClosed": "Leftovers of closed tasks stay where they are: {n}.",
  "takeover.trackerUnknown": "Waiting for the tracker's answer: {n} — they will follow on their own.",
  "takeover.retryCancelled": "The old thread's automatic retry was cancelled.",
  "takeover.stoppedNote": "The old thread was stopped.",
  "takeover.stopAskedNote": "The old thread has already been asked to stop.",
  "takeover.queuedDeletedNote": "Messages deleted from the old thread's queue: {n} — ask the owner what they said.",
  "takeover.retryCancelledNote": "The old thread's automatic retry was cancelled: it will not continue on its own — wake it with a message or run takeover again.",
  "takeover.copyLine": "Old branch {branch}: commits not in origin/{target} — {commits}, uncommitted changes — {dirty}. The working copy does not move, merge it yourself.",
  "takeover.notChecked": "not checked",
  "takeover.dirty": "yes",
  "takeover.clean": "no",
  "takeover.waitLine": "{task} was waiting for a human: {reason}. The mark is gone; if you need it, set your own: bb orchestrator wait {task} --reason <text>.",
  "takeover.heldResults": "Held results will arrive on their own, one by one.",
  "takeover.nothing": "Nothing to take: \"{title}\" has neither the role nor unfinished work.",
  "takeover.nothingYours": "The work of \"{title}\" is already yours, moved in addition: 0.",
  "takeover.handedTo": "Its work went to \"{title}\" earlier.",
  "takeover.handedByFailover": "Its work went to \"{title}\" earlier by automatic failover.",
  "takeover.handedUnknown": "Who got the work is not recorded.",
  "takeover.pushTitle": "A coordinator took over another one's work",
  "takeover.push": "\"{to}\" took over the work of \"{from}\": {rows} rows, tasks {keys}.{stopped} If this is a mistake, give the role back to the old thread and tell it \"continue for {toThreadId}\".",
  "takeover.pushStopped": " The old thread was stopped.",
  "takeover.retryHint": "you can call it again",
  "takeover.refuse.no-caller": "takeover is called from the successor's thread; the calling thread is unknown",
  "takeover.refuse.self": "the old thread and the successor are the same thread",
  "takeover.refuse.caller-executor": "this thread is an executor and cannot take over a coordinator's work",
  "takeover.refuse.caller-helper": "this thread is a helper and cannot take over a coordinator's work",
  "takeover.refuse.caller-not-orchestrator": "this thread has no orchestrator role: the owner sets it in the thread window, an agent never sets it itself",
  "takeover.refuse.caller-not-root": "only a root thread takes over work; this one is a child",
  "takeover.refuse.caller-hidden": "only a visible thread takes over work; this one is hidden",
  "takeover.refuse.caller-inactive": "only a live thread takes over work; this one is archived or deleted",
  "takeover.refuse.old-executor": "the old thread is an executor, not a coordinator",
  "takeover.refuse.old-helper": "the old thread is a helper, not a coordinator",
  "takeover.refuse.not-coordinator": "the old thread was never a coordinator, there is nothing to take",
  "takeover.refuse.already-taken": "another live orchestrator already has the work — \"{holder}\"; take it over from that one",
  "takeover.refuse.owner-word-missing": "the owner has not named this thread to you: ask the owner to write to you whose work to continue, mentioning the thread or its id",
  "takeover.refuse.old-running": "the old thread is still working: a turn, queued messages or a new automatic retry",
  "takeover.refuse.failover-detected": "the old thread is out of quota and its automatic failover is being prepared",
  "takeover.refuse.failover-handing-off": "bb handoff of the old thread is already running: wait for it and take over from its successor",
  "takeover.refuse.failover-busy": "a failover pass of the old thread is running right now",
  "takeover.refuse.send-inflight": "a message already on its way to the old thread did not finish in 30 seconds",
  "takeover.refuse.retry-cancel-failed": "the old thread's automatic retry was not cancelled",
  "takeover.refuse.stop-failed": "the old thread is not confirmed to have stopped",
  "takeover.refuse.read-failed": "BB did not answer a read; nothing was moved",
  "pol.empty":
    "no routing policy — set it up via the `orchestrator-setup` skill",
  "pol.badJson": "invalid JSON: {error}",
  "pol.notObject": "policy must be a JSON object",
  "pol.version": "version must be 1",
  "pol.routesReq": "required object of route definitions",
  "pol.routeObject": "route must be an object",
  "pol.presetReq": "required non-empty preset name",
  "pol.providerReq": "required non-empty provider id",
  "pol.nonEmptyString": "must be a non-empty string",
  "pol.stringArray": "must be an array of non-empty strings",
  "pol.maxPatterns": "at most 20 patterns",
  "pol.seconds30600": "must be a number in 30–600",
  "pol.numGe30": "must be a number ≥ 30",
  "pol.numGe60": "must be a number ≥ 60",
  "pol.levelsReq": "required object of level definitions",
  "pol.levelObject": "level must be an object",
  "pol.isString": "must be a string",
  "pol.releaseAuditAutoFallbackRequired": "true required",
  "pol.isBool": "must be a boolean",
  "pol.roleEnum": 'must be "auditor", "researcher", "architect" or "executor"',
  "pol.rolePackId": "rolePack must be a bare pack id (^[a-z][a-z0-9-]{1,47}$), without pack:",
  "pol.rolePackReleaseAudit": "role-level-mismatch: release-audit does not accept rolePack — release audit always uses the built-in release-auditor",
  "rp.newDescription": "Draft role pack {id} ({archetype}); edit it before use",
  "rp.newBody": "You are role pack {id} of archetype {archetype}. Describe the exact duties, boundaries, quality criteria, and report format here. Stay within the task and do not change files outside the allowed area.",
  "cli.rolePresetLine": "{id} — {name}",
  "cli.roleListLine": "{id} {scope} rev {rev}{inactive}",
  "cli.roleInactive": " (inactive)",
  "cli.roleShow": "{id} ({scope}) rev {rev}\n{description}",
  "cli.roleNew": "{id}: {dir}",
  "cli.roleValidate": "{id}: {sha}",
  "cli.roleInstallLine": "{id} rev {rev}{reused}",
  "cli.roleReused": " (reused)",
  "cli.roleExport": "{id} rev {rev}: {dir}",
  "cli.roleRemove": "{id} ({scope}): inactive",
  "cli.roleInvalidPreset": "corrupt preset",
  "del.rolePackNoGit": "Role without git: do not commit, merge or move the branch, including `git merge --ff-only` and `git pull`; any branch movement rejects the round",
  "del.rolePackLine": "role pack: `{id}`@`{rev}` (`{extends}`)",
  "tp.unavailableCommand":
    "tracker did not respond, project for task {task} could not be determined (attempts: {attempts}, {seconds} s); command was not executed",
  "tp.unavailableCommandHint": "retry the same command in a minute",
  "tp.moved":
    "project of task {task} corrected in the records: {from} → {to} (from the tracker); delegations moved: {n}, spec approval: {contract}",
  "tp.movedContract":
    "if the accepted revision is not in the project's repository, a new `spec_review` is needed",
  "tp.yes": "yes",
  "tp.no": "no",
  "tp.waiting":
    "the tracker has not responded for {minutes} min, project of task {task} is undetermined; delegation #{id} is waiting and will continue on its own; to cancel — `bb orchestrator cancel {id}`",
  "tp.changed":
    "project of task {task} changed while the delegation was being prepared: {from} → {to}; nothing was recorded",
  "tp.changedHint": "retry the same command",
  "tp.notFoundWatchdog":
    "task {task} was not found in the tracker; delegation closed, no automatic retry will run",
  "tp.notFoundWatchdogHint":
    "check the key; if the task was deleted, no need to retry `delegate`",
  "tool.delRole": "role pack (`pack:<id>` or `<id>`); built-in roles are selected by level",
  "tool.delRoleAdvert": "Role pack. Available:\n{list}",
  "tool.delRoleAdvertMore": "{count} more — `bb orchestrator role list`",
  "pol.toolsDeprecated":
    "route-tools-deprecated: the tools field is deprecated and removed " +
    "in r34.4 (PLUG-316) — the route runs as a standard agent with tools",
  "pol.packetFieldsDeprecated":
    "route-packet-fields-deprecated: maxPromptBytes/splitPackets are " +
    "deprecated and removed in r34.4 (PLUG-316)",
  "pol.aliasObject": "must be an object of alias → canonical name",
  "pol.aliasString": "alias and target must be non-empty strings",
  "pol.aliasCycle": "alias cycle: {chain}",
  "pol.chainReq": "required non-empty array of route names",
  "pol.routeNameStr": "route name must be a non-empty string",
  "pol.routeUndeclared": 'route "{route}" is not declared in routes',
  "pol.reviewByLevelObject":
    "must be an object of level → review level",
  "pol.levelUndeclared": 'level "{level}" is not declared in levels',
  "pol.levelNotExecutor": 'level "{level}" does not have role "executor"',
  "pol.levelName": "must be a level name",
  "pol.levelNotAuditor": 'level "{level}" does not have role "auditor"',
  "pol.projectUnknownKey": 'unknown key "{key}" in project config layer',
  "pol.projectQuotaShared":
    "provider quotas and global route identity are instance-wide and cannot be overridden per project",
  "pol.projectPublicEgress":
    "publicEgress can only be configured in the global policy, not in a project layer (§64.2)",
  "pol.publicEgressObject": "publicEgress must be an object",
  "pol.publicEgressGatewaysMax": "publicEgress.gateways may contain at most 32 gateway ids",
  "pol.publicEgressPort": "publicEgress.port must be an integer in 1024–65535",
  "pol.publicEgressUnknownKey": 'unknown key "{key}" in publicEgress',
  "pol.projectNullNotAllowed": "null is only allowed to remove a route in policy.routes",
  "pol.projectLimitAboveGlobal":
    "project limit ({value}) exceeds the global limit ({global}); the global ceiling still applies",
  "pol.isObject": "must be an object",
  "pol.intGe0": "must be an integer ≥ 0",
  "pol.intGe1": "must be an integer ≥ 1",
  "pol.perLevelObject": "must be an object of level → cap",
  "pol.capOverMax": "must be ≤ limits.maxActive ({max})",
  "pol.byProviderObject":
    "must be an object of provider id → seconds",
  "pol.timingObjectIgnored":
    "must be an object of timeout values — ignored",
  "pol.outOfBoundsDefault":
    "out of bounds {min}..{max} — using default",
  "pol.maxReviewRoundsInvalid":
    "maxReviewRounds must be an integer between 1 and 20; using default 6",
  "pol.numGe300": "must be a number ≥ 300",
  "pol.presetNotFound":
    'preset "{preset}" not found in bb tasks preset list',
  "pol.presetNoWorktree":
    'preset "{preset}" does not create a worktree ' +
    "(environmentKind={kind}); level \"{level}\" needs its own " +
    "executor copy",

  // ── release-config.ts parse errors ──────────────────────────────────
  "rc.targetObject": "must be an object {action, branch}",
  "rc.actionEnum": 'must be "push" or "pr"',
  "rc.branchReq": "required non-empty branch name",
  "rc.isObject": "must be an object",
  "rc.syncEnum": 'must be "merge" or "rebase"',
  "rc.checksArray": "must be an array of non-empty commands",
  "rc.commandNonEmpty": "must be a non-empty command",
  "rc.isBool": "must be a boolean",
  "rc.docsMapObject": "must be an object path-prefix → doc paths",
  "rc.docsMapPrefixes": "path prefixes must be non-empty strings",
  "rc.docsArray": "must be an array of non-empty doc paths",
  "rc.leaksObject":
    "must be an object {machine, bbIds, trailers, allow}",
  "rc.leaksEnum": 'must be "block" or "warn"',
  "rc.pathsArray": "must be an array of non-empty paths",
  "rc.commitIdentity": 'must be "repo" or a "Name <email>" signature',
  "rc.stringArray": "must be an array of non-empty strings",
  "rc.trailerName":
    'must be a known trailer name ("Co-Authored-By", ' +
    '"Signed-off-by", "Generated with", "Generated-by"), ' +
    'optionally ": <value prefix>"',
  "rc.providerType": 'type must be "github", "command" or "none"',
  "rc.argvArray": "must be a non-empty argv array of strings",
  "rc.requiredForCommand": 'required for type "command"',
  "rc.ignoredForType": 'ignored — type is "{type}"',
  "rc.templateString": "must be a string template",
  "rc.timingObject": "must be an object of timeout values",
  "rc.outOfBoundsDefault":
    "out of bounds {min}..{max} — using default",
  "rc.ppObject":
    "must be an object {checkout?, branch?, reloadPlugins?, " +
    "on?, commands?}",
  "rc.checkoutPath": "must be a non-empty checkout path",
  "rc.branchNonEmpty": "must be a non-empty branch name",
  "rc.onEnum": 'must be "published" or "merged"',
  "rc.commandsArray": "must be an array of command objects",
  "rc.commandObject": "must be an object {name, run|command, …}",
  "rc.commandNameReq": "required non-empty command name",
  "rc.dupCommand": 'duplicate command name "{name}" — skipped',
  "rc.runReq": "required `run` argv array (or a `command` string)",
  "rc.cwdPath": "must be a non-empty path or `checkout`",
  "rc.timeoutBounds": "out of bounds 5..3600 — ignored",
  "rc.whenArray": "must be an array of non-empty glob patterns",
  "rc.ppNeedsSomething": "needs at least a checkout or one command",
  "rc.badJson": "invalid JSON: {error}",
  "rc.notObject": "release config must be a JSON object",
  "rc.projectsObject": "must be an object of bb-project overrides",
  "rc.projectIds": "project ids must be non-empty strings",
  "rc.mergedOnPush": '"merged" at a push target reads as "published"',
  "rc.mergedNever": '"merged" never fires — prProvider is "none"',
  "rc.missingCheckout":
    '"{name}" needs the missing checkout — it reports "no checkout"',

  // ── tool descriptions / CLI help ────────────────────────────────────
  "tool.delegate":
    "Dispatch a bb task to an executor thread under the routing " +
    "policy (spec: docs/specs/orchestrator.md)",
  "tool.delTaskKey": "Task key, e.g. PLUG-129",
  "tool.delLevel": "Level name from the routing policy",
  "tool.delRoute":
    "Any route name declared in the policy (not only the level's " +
    "chain); defaults to the first available",
  "tool.delPreset":
    "One-off: an existing `bb tasks` preset name, dispatched outside " +
    "the policy. Mutually exclusive with `route`",
  "tool.delInstructions":
    "Extra instructions for this dispatch only",
  "tool.delFrom":
    "Continue this round from an explicit sha or branch (§6 --from)",
  "tool.delFresh":
    "Start the round without continuing the previous result " +
    "(§6 --fresh)",
  "tool.delAttach":
    "Repo file paths to list in the task instructions (§20.1 п.4)",
  "tool.delKind": "Delegation kind, e.g. 'spec_review' (§31.9)",
  "tool.delPrivacy": "Task privacy: normal (default) or strict — strict runs only on trusted routes (§33.0, Zero-Leak §5.2)",
  "tool.delBaseSha": "Explicit base SHA for spec review range (§31.9)",
  "tool.delHeadSha": "Explicit head SHA for spec review range (§31.9)",
  "tool.status":
    "List this coordinator's delegations and counters (active vs " +
    "policy limits).",
  "tool.statusAll": "Include delegations of all coordinators",
  "tool.cancel":
    "Cancel a delegation: stop the executor thread and mark the " +
    "record cancelled. Accepts a delegation id or thread id.",
  "tool.cancelTarget":
    "Delegation id (number) or executor thread id (thr_…)",
  "cli.helpSummary":
    "Delegate bb tasks to executor threads under the routing " +
    "policy (spec: docs/specs/orchestrator.md)",
  "cli.helpDelegateS": "Dispatch a task to an executor under the policy",
  "cli.helpStatusS": "Delegations and counters",
  "cli.helpShowS": "One delegation by id or thread id",
  "cli.helpCancelS":
    "Stop the executor and mark the delegation cancelled",
  "cli.helpMergeS":
    "Merge a finished round's result into the coordinator's " +
    "worktree (§14)",
  "cli.helpResolveHeaderS":
    "merge document headers (updated:, revision:) during an unfinished merge of the main branch",
  "cli.resolveHeaderNoThread":
    "resolve-header works only from a bb thread (BB_THREAD_ID is absent)",
  "cli.resolveHeaderResolved": "resolved: {path} r{from} -> r{to}",
  "cli.resolveHeaderPartial": "header resolved, the rest is manual: {path} ({reason})",
  "cli.resolveHeaderRemaining": "remaining: {path} ({reason})",
  "cli.resolveHeaderNone": "no conflicts",
  "cli.helpPolicyS": "Show or validate the configured policy",
  "cli.helpProjectConfigS": "Show, validate or edit per-project configuration overrides",
  "cli.helpInstructionsS": "Print the generated routing rule (§3)",
  "cli.helpHoldsS": "Live quota holds: list them or lift one early",
  "cli.holdLine": "{group}: {kind} until {until}, probe {probe} — {reason}",
  "cli.holdsNone": "no quota holds",
  "cli.holdNotFound": "no live quota hold on \"{group}\"",
  "cli.holdCleared": "quota hold on \"{group}\" lifted",
  "cli.helpWaitS": "Mark a task as waiting for a human: its reminders go silent",
  "cli.waitUsage": "a task key and exactly one of these are required: --reason <one line, 1–{max} characters> or --clear",
  "cli.waitNoDelegation": "task {task} has no delegations — there is nothing to remind about",
  "cli.waitNotCoordinator": "thread {thread} does not run task {task}",
  "cli.waitNotCoordinatorHint": "only the task's acting coordinator sets and clears the mark",
  "cli.waitGraph": "task {task} is driven by the graph — the mark does not apply to it",
  "cli.waitActive": "delegation #{id} of task {task} is {status} — too early to wait for a human",
  "cli.waitActiveHint": "wait for its result or cancel it: bb orchestrator cancel {id}",
  "cli.waitSet": "{task}: reminders are silent, waiting for a human — {reason}",
  "cli.waitCleared": "{task}: the “waiting for a human” mark is cleared",
  "cli.waitLine": "{task}: waiting for a human since {since}: {reason}",
  "cli.helpReconcileS":
    "Force a reconciliation pass (watchdog stage)",
  "cli.helpReleaseS":
    "Deterministic publish pipeline (spec orchestrator-release §2)",
  "cli.helpBootstrapS":
    "Publish the initial branch to an empty origin (via release token)",
  "cli.bootstrapUsage":
    "bb orchestrator bootstrap [--from <sha|branch>] [--empty-root] [--dry-run] [--resume] [--json]",
  "remoteEmpty.message":
    "remote-empty: remote origin has no branches yet",
  "remoteEmpty.hint":
    "run dry-run first: bb orchestrator bootstrap --dry-run, then bb orchestrator bootstrap",
  "bootstrap.noCopy": "coordinator thread has no git working copy",
  "bootstrap.hooksMissing":
    "shared pre-push/pre-commit hooks are missing or disabled for this copy",
  "bootstrap.hooksMissingHint": "install shared hooks: bb orchestrator hooks install",
  "bootstrap.remoteMissing": "remote origin is not configured",
  "bootstrap.remoteUnreachable":
    "failed to query origin — remote repository is unreachable",
  "bootstrap.remoteNotEmpty":
    "remote origin already has branches",
  "bootstrap.remoteNotEmptyHint":
    "repository is already initialized — use the normal flow via bb orchestrator release",
  "bootstrap.remoteNotEmptyResumeHint":
    "branch {branch} already exists on origin, but local refs are incomplete — run: bb orchestrator bootstrap --resume",
  "bootstrap.inProgress":
    "another bootstrap is already running for this repository — wait for it to finish",
  "bootstrap.authorUnknown":
    "user.name and/or user.email is not set in git config — cannot sign root commit",
  "bootstrap.invalidFrom": "commit for --from not found: {ref}",
  "bootstrap.badArgs": "invalid bootstrap flags: {detail}",
  "bootstrap.contentRejected":
    "initial history contains disallowed items ({reason}): {detail}",
  "bootstrap.tooLong":
    "history is too long ({commits} commits, max 200; checked window: {window})",
  "bootstrap.hintFrom":
    "publish the clean prefix: bb orchestrator bootstrap --from {sha} (remaining commits go through a normal task and release)",
  "bootstrap.hintEmptyRoot":
    "publish an empty root: bb orchestrator bootstrap --empty-root; then rebase local commits: git rebase --onto origin/{branch} --root {localBranch}",
  "bootstrap.hintEmptyRootNoLocal":
    "publish an empty root: bb orchestrator bootstrap --empty-root",
  "bootstrap.verifyFailed":
    "push succeeded, but remote branch refs/heads/{branch} was not confirmed by ls-remote",
  "bootstrap.verifyFailedHint":
    "check connectivity to origin and rerun: bb orchestrator bootstrap (without flags)",
  "bootstrap.syncIncomplete":
    "published to origin/{branch}, but local ref sync did not complete",
  "bootstrap.syncIncompleteHint":
    "complete local refs: bb orchestrator bootstrap --resume (or: git fetch origin {branch} && git remote set-head origin {branch})",
  "bootstrap.resumeEmptyHint":
    "target branch is absent on origin — run regular bb orchestrator bootstrap",
  "bootstrap.done":
    "published: branch {branch} ({sha}, commits: {commits}, files: {files}); visibility: {visibility} ({source}, forcedBlock={forcedBlock})\nnow follow normal flow: delegate … --level spec",
  "bootstrap.dryRunDone":
    "dry-run OK: branch {branch} ({action}, commits: {commits}, files: {files}); visibility: {visibility} ({source}, forcedBlock={forcedBlock})",
  "bootstrap.resumed":
    "synced: origin/{branch} and origin/HEAD now point to {sha}; continue with regular release",
  "bootstrap.resumedAlready":
    "already synced: origin/{branch} and origin/HEAD already point to {sha}",
  "bootstrap.localDiverged":
    "local branch {branch} diverges from origin/{branch} and was left untouched",
  "bootstrap.emptyRootLocalKept":
    "local branch {branch} was left untouched; rebase its commits if needed via git rebase --onto origin/{branch} --root {branch}",
  "cli.helpHooksDirS":
    "Directory of the shared pre-push hook + push token",
  "cli.helpJanitorS":
    "Janitor: merged copy/branch/thread cleanup and rescue ledger (§15, §54)",

  "tool.delegateInstr":
    "Use orchestrator_delegate instead of running `bb tasks dispatch` " +
    "+ `bb thread update` by hand. The executor's report arrives as a " +
    "message — finish your turn after delegating.",
  "wd.stalled": "executor stalled",
  "wd.unavailable": "route unavailable",
  "wd.unavailableDetail": "route unavailable ({detail})",
  "wd.failed": "executor exited with an error",
  "wd.failedDetail": "executor exited with an error ({detail})",
  "wd.quota": "executor quota exhausted",
  "wd.quotaDetail": "executor quota exhausted ({detail})",
  "wd.stopNotConfirmed": "stop not confirmed: {cancelled}",
  "wd.cancelRetryFailed": "{outcome}: task {task}, route {route} — could not cancel the executor's auto-retry ({cancelled}); no reissue, the reconcile will retry",
  "wd.reissueConflict": "{outcome}: task {task}, route {route} — reissue is up to the coordinator: the task already has an active delegation",
  "wd.reissued": "{outcome}: task {task}, route {route} → reissued onto {next}, new thread {thread}",
  "wd.reissueRefused": "{outcome}: task {task}, reissue lost — the dispatch onto {next} was refused ({error})",
  "wd.reissueFailed": "{outcome}: task {task}, the reissue onto {next} failed: {error}",
  "wd.noAutoFallback": "autoFallback is off",
  "wd.rowGone": "the row already left the outcome",
  "wd.noRoute": "no available route in the chain",
  "wd.reissueCoordinator": "{outcome}: task {task}, route {route} — reissue is up to the coordinator ({reason})",
  "wd.stopFailed": "{outcome}: task {task}, route {route}, thread {thread} — could not stop the executor; the reissue is postponed, the reconcile will retry",
  "wd.interruptedAgain": "repeat turn interruption ({reason})",
  "wd.resumeInterrupt": "turn interrupted ({reason}), continue the task",
  "wd.resumed": "executor turn interrupted ({reason}): task {task}, route {route}, thread {thread} — sent a resume (resume #{n})",
  "wd.unavailableReason": "route unavailable: {detail}",
  "wd.failedReport": "executor exited with an error: task {task}, route {route}, thread {thread} — {error}",
  "wd.cancelledComment": "delegation cancelled: {reason} (task {task}, route {route}, thread {thread})",
  "wd.erroredAgain": "repeat turn failure: {text}",
  "wd.resumeErrored": "the turn died on an error: {text}. Continue the task",
  "wd.resumedErrored": "executor turn died on an error: task {task}, route {route}, thread {thread} — sent a resume (resume #{n}). Error: {text}",
  "wd.licenseRefusal": "provider refused on license grounds (#3501)",
  "wd.resultBaseMissing": "the result does not contain base {base7}, the branch is at {sha7}; details are in the task comment",
  "wd.resultBaseMissingComment": "Round result rejected: the executor's branch does not contain the dispatch base.\n\n- Route: {route}\n- Branch: {branch}\n- Tip: {sha}\n- Base: {base}\n- Uncommitted changes: {dirty}\n\nExecutor's answer:\n\n{answer}",
  "wd.resultBaseDirtyYes": "yes",
  "wd.resultBaseDirtyNo": "no",
  "wd.resultBaseNoAnswer": "no answer",
  "wd.resultBaseUnknown": "could not check whether the result contains base {base}: git did not answer or the ref did not resolve; the result was not recorded",
  "wd.noEnv": "executor environment not found",
  "wd.wrongBranch": "branch {branch} instead of {expected} (wandered into a foreign branch)",
  "wd.noCodeCommits": "a no-code task, but commits exist: {n}",
  "wd.noCommits": "no commits",
  "wd.prefinishNudge": "The turn ended with an unfinished result: {problems}. Commit the work on your branch using the repository’s configured author (without `--no-verify`, `--author`, or `Co-Authored-By`) and end with your report. If there is nothing to commit or you are waiting for the coordinator, start a line with “No commit:” and give the reason. Reminder {n} of {max}.",
  "wd.prefinishNudgedCoordinator": "{task}: the executor finished the turn with {problems} and was asked to finish the commit (up to {max} reminders). The round result will arrive separately. Wait for it before merging or releasing.",
  "wd.prefinishExhausted": "executor reminders: {n}",
  "wd.noCodeNudge": "The turn ended without a final report. If the work is not finished, continue in this turn: a timer alone will not wake you. If it is finished, send the full report starting with the line “No-code result:”. If you need the coordinator’s answer, start with the line “No commit:”. Reminder {n} of {max}.",
  "wd.noCodeNudgedCoordinator": "{task}: the executor ended the turn without a final report and was sent back to finish (up to {max} reminders). The delegation is still running; the result will arrive separately.",
  "wd.noFinalReport": "no final report",
  "wd.noCodeClosed": " — the delegation is closed for good and the executor is no longer working: expect no new messages or timers from it, even if the report says “waiting” or “in progress”. The next step is yours.",
  "wd.dirtyCopy": "the copy is dirty (uncommitted changes)",
  "wd.revived": "{task}: executor {thread} started a new turn after the «{status}» outcome — {reason}: auto-retry cancelled, thread {action}",
  "wd.stopped": "stopped",
  "wd.stopping": "being stopped",
  "wd.newerExists": "the task has a newer delegation",
  "wd.outcomeRecorded": "the «{status}» outcome is already recorded",
  "wd.journalCheck": "coordinator journal check",
  "wd.copyDirty": "dirty",
  "wd.copyClean": "clean",
  "wd.noReport": "the executor finished without a report",
  "wd.resultLine": "[orchestrator] {task} ({level}, thread {thread}): {status}, branch {branch}, commit {sha}, copy {copy}",
  "wd.specNextImplement": "Next step: dispatch implementation — bb orchestrator delegate {key} --level {level} --from {headSha}",
  "wd.specNextAmend": "Next step: amend spec — bb orchestrator delegate {key} --level spec --from {headSha}; then re-run spec review: bb orchestrator delegate {key} --level review --kind spec_review --base-sha {baseSha} --from <new-SHA>",
  "wd.specNextStrictOk": "Next step (strict): run-queue will advance {key} automatically; check actual node: bb orchestrator status {key}",
  "wd.specNextStrictReturn": "Next step (strict): run-queue will process the verdict and return {key} to spec; check node: bb orchestrator status {key} (while the feature task stays in spec_review/running, manual return is allowed: bb orchestrator reject {key} --target spec --reason \"…\")",
  "wd.specNextStrictNeutral": "Next step (strict): run-queue will process the verdict per graph rules (at the round cap an automatic return to spec/design or a move to blocked is possible); check actual node: bb orchestrator status {key} (leaving blocked via resume is an owner-only action)",
  "wd.specCodeViolation": "the spec executor tried to submit code: task {task}, delegation #{id}; code files: {files}. The delegation is rejected and the commit is not credited as a spec — return it to document work",
  "wd.remotePullFailed": "remote commit pull rejected: task {task}, delegation #{id}; reason: {reason}. The canonical repository was not modified",
  "wd.doubtSuffix": ", doubtful result: {doubt}",
  "wd.deliverResult": "result delivery to the coordinator",
  "wd.verdictNudgeRelease": "finish with a verdict: wait for the checks in this same turn (not in the background) and end with the JSON line {\"verdict\":\"APPROVE\"|\"REJECT\",\"findings\":[…]}",
  "wd.verdictNudgeReview": "finish with a verdict: wait for the checks in this same turn (not in the background) and end with the JSON line {\"verdict\":\"OK\"|\"CHANGES\",\"blockers\":N,\"target\":\"code\"|\"spec\"}",
  "wd.noVerdictReason": "audit without a verdict",
  "wd.releaseRejectedText": "the release audit of {task} finished without a verdict — the release is rejected",
  "wd.reviewNoVerdict": "review of {task} without a verdict: {thread}",
  "wd.reviewVerdictUnreadable": "{task}: could not read the reviewer verdict due to a persistent thread or tracker API failure",
  "wd.approvalWait": "the executor is waiting for a decision: task {task}, route {route}, thread {thread} — {interaction}. Decide: bb thread interactions approve|deny|grant|answer|respond {id} {thread}",
  "wd.threadArchived": "thread archived",
  "wd.threadDeleted": "thread deleted",
  "wd.threadNotFound": "thread not found",
  "wd.interruptedCancel": "turn interrupted (system/thread/interrupted)",
  "wd.resumeNoTurn": "the resume started no new turn",
  "wd.noFirstResponse": "no first response for {s}s",
  "wd.maxRunNotice": "delegation #{id} over maxRunSeconds ({s}s): task {task}, route {route}, thread {thread} — not stopping it",
  "wd.startNotice": "delegation #{id}: the executor started no turn in {s}s — task {task}, route {route}, thread {thread} — not stopping it",
  "wd.idleNotice": "delegation #{id}: no response events for over {s}s — task {task}, route {route}, thread {thread} — not stopping it",
  "wd.retryExhausted": "retry limit exhausted ({limit}): {action} for delegation #{id} — last error: {last}. Manual resolution: `bb orchestrator show {id}` and `bb orchestrator cancel {id}`, then delegate again",
  "wd.reissueDone": "reissue complete: task {task}, route {prev} → {route}, new thread {thread}",
  "wd.finishReissue": "reissue completion",
  "wd.reissueDispatchLost": "reissue lost: task {task}, route {route} — dispatch refused ({error})",
  "wd.dispatchNotConfirmed": "dispatch unconfirmed: delegation #{id} removed (the dispatch thread was not found)",
  "wd.attachVerify": "{task}: executor {thread} attachment unconfirmed ({err}) — the reconcile retries",
  "wd.compactReminder": "[orchestrator] the context was compacted — §3 reminder: dispatch only via orchestrator_delegate; executor results arrive as [orchestrator] messages — foreground waiting is not allowed. Delegations: {parts}. Handoff: {handoff} — re-read it, check the files in $BB_THREAD_STORAGE, and if details are missing — bb thread messages --self --limit 10.",
  "watchdog.coordinatorNudge": "Reminder ({nudge}/{max}): the coordinator has been idle for {idleMinutes} min. Tasks awaiting attention: {taskList}. Check the pipeline task states; if they are already closed or merged by an external PR, do nothing — reconciliation clears them itself (squash/rebase: close the tracker task or run `bb orchestrator merge <KEY> --mark-merged`); if they need work, continue the pipeline. If a step is finished but the task is open, start the next step or close the task. If you are waiting for a human, run `bb orchestrator wait <KEY> --reason <what you are waiting for>`.",
  "watchdog.coordinatorEscalation": "Attention: coordinator @thread:{thread} is not responding after {max} reminders (idle {idleMinutes} min). Tasks needing attention: {taskList}.",
  "watchdog.escalationTitle": "coordinator is not responding",
  "wd.none": "none",
  "wd.executorStop": "executor stop",
  "mg.noCode": "a no-code task: nothing to merge",
  "mg.dirtyResult": "the executor left uncommitted work: the round copy is dirty",
  "mg.dirtyResultHint": "continue with a new round: `bb orchestrator delegate <KEY> --level <level>`",
  "mg.alreadyMerged": "delegation {id} is already merged into {into} ({sha})",
  "mg.fixDelegated": "delegation {id} already has a conflict-fix round delegated",
  "mg.fixDelegatedHint": "wait for its done and merge its result: `bb orchestrator merge <fix round id>`",
  "mg.noUpstreamSeam": "no upstream-verification seam for --mark-merged",
  "mg.noRepoPath": "the project's local repository was not found for the upstream check",
  "mg.noReleaseConfig": "the project's release.json release config was not found",
  "mg.settingsProjectUnknown": "the repository's settings project could not be resolved",
  "mg.shaNotOnUpstream": "commit {sha} was not found on origin/{target}",
  "mg.resultNotOnUpstream": "changes of commit {sha} were not found on origin/{target}",
  "mg.unrelatedSha": "commit {sha} does not carry the executor's changes ({result}); check the SHA",
  "mg.notDoneInflight": "delegation {id} is still {status}, no result yet",
  "mg.notDoneFinished": "round {id} finished as {status}, no result",
  "mg.prevResultHint": "the previous result — `bb orchestrator merge {id}`",
  "mg.notDoneHint": "merge works on finished rounds — see `bb orchestrator status`",
  "mg.notFoundMsg": "no mergeable delegation for \"{ref}\"",
  "mg.notFoundHint": "`bb orchestrator status` lists delegations; a task key resolves to its latest done delegation with a result",
  "mg.rowVanished": "delegation {id} vanished from the store",
  "mg.resultChanged": "delegation {id}'s result changed: {fresh} ≠ the recorded {sha}",
  "mg.resultChangedHint": "the new result must be merged — repeat `bb orchestrator merge`",
  "mg.copyBusy": "the coordinator copy has an unfinished operation ({ops})",
  "mg.copyBusyHint": "finish or abort it (git merge|cherry-pick|revert|rebase --abort) and retry",
  "mg.dirtyCoord": "the coordinator copy is dirty (uncommitted changes)",
  "mg.dirtyCoordHint": "commit or stash the changes and retry",
  "mg.detached": "the coordinator copy is on a detached HEAD — no branch",
  "mg.detachedHint": "switch to a branch (git switch <branch>) and retry",
  "mg.intoNotBranch": "merge target {into} is not a local branch name",
  "mg.protected": "merging into the protected branch {into} is refused",
  "mg.protectedHint": "code reaches protected branches only via `bb orchestrator release`",
  "mg.intoNotLocal": "merge target {into} is not a local branch of the copy",
  "mg.resultMissing": "the result commit {sha} is missing from the coordinator copy's repository",
  "mg.resultMissingHint": "the executor copy and the coordinator copy must be worktrees of one repository",
  "mg.dryRunGit": "merge --dry-run requires git ≥ 2.39 (merge-tree --write-tree)",
  "mg.foundVersion": ", found {v}",
  "mg.versionUnread": " — `git --version` unreadable",
  "mg.dryRunGitHint": "upgrade git on the copy's machine",
  "mg.mergedComment": "Merged into {into} ({sha})",
  "mg.mergeHookFailed": "git merge stopped without conflicted files (hook refusal or timeout, exit {code}): {detail}",
  "mg.notRestored": "the coordinator copy did not return to its original state: {error}",
  "mg.manualFixHint": "copy {repo} — inspect it manually, an unfinished merge may remain there",
  "mg.targetMoved": "merge target {into} moved from {expected}",
  "mg.targetMovedHint": "repeat `bb orchestrator merge` — the new target tip will be checked again",
  "mg.headNotAttached": "merged into {into} ({sha}), but HEAD could not be attached to {into} (the branch moved); the copy stays detached at {sha}",
  "mg.staleLock": "stale lock {path}: the copy was not returned to {target}: {error}",
  "mg.conflictManual": "{task}: merging round {round} into {into} — conflict{files}. Resolve manually or via a new delegate round (--from {sha})",
  "mg.conflictFiles": " ({files})",
  "mg.fixInstructions": "Merge {into}@{sha} into your branch: git merge -m \"merge {sha}\" {tip}; resolve conflicts by the meaning of both sides, run the tests, commit; in the report — which files and how they were reconciled",
  "mg.conflictFixDelegated": "{task}: merging round {round} into {into} — conflict; a fix round #{id} was delegated (thread {thread})",
  "mg.conflictFixFailed": "{task}: merging round {round} into {into} — conflict; the auto fix round could not be delegated: {msg}",
  "mg.copyDirtyLines": "the copy is dirty: {lines}",
  "mg.readCopyFailed": "could not read the executor copy: {error}",
  "mg.readHeadFailed": "could not read the executor copy {path}'s HEAD: {detail}",
  "mg.staleResult": "the round result is stale: the executor copy's HEAD {head} ≠ the recorded {sha}",
  "mg.staleResultHint": "the executor kept working after done — wait for the new round's done or inspect the copy",
  "jn.attrSourceWarn": "orchestrator janitor: git < 2.40 — the «merged squash» flag is unavailable (--attr-source needed)",
  "jn.unsupportedGit": "git ≥ {maj}.{min} required (patch-id --verbatim, merge-tree --write-tree){found} — upgrade git on this machine",
  "jn.foundVersion": ", found {v}",
  "jn.versionFailed": " — `git --version` failed",
  "jn.newAbandonedCopies": "{n} new abandoned copies: {list}",
  "jn.andMore": " and {n} more",
  "jn.abandonedBranches": "abandoned copy-less bb/ branches: {n} — {names}",
  "jn.notify": "[orchestrator] janitor: {parts} — resolve: bb orchestrator janitor report",
  "jn.reasonDeleted": "deleted",
  "jn.reasonArchived": "archived",
  "jn.coordUnknown": "coordinator unknown",
  "jn.coordDeleted": "coordinator {id} deleted",
  "jn.lineNotDelivered": "the line to coordinator {id} did not arrive",
  "jn.snapFailed": "the snapshot failed",
  "jn.rescueNotDelivered": "{reason}{err} — {ref} {path}",
  "jn.failLine": "[orchestrator] thread {id} {reason} with unsaved work, the snapshot FAILED ({step}: {error}) — copy {path} goes under BB cleanup within ≤5 minutes, check manually",
  "jn.partialSuffix": " (the snapshot is partial — some files were not saved)",
  "jn.rescueLine": "[orchestrator] executor {id} {reason} with unsaved work{partial} — snapshot: {ref}. Restore into a new copy: git -C {repo} worktree add {dir} {ref}^1 && git -C {dir} stash apply --index {ref}",
  "cli.cancelUsage": "usage: bb orchestrator cancel <delegationId|threadId>",
  "cli.mergeUsage": "usage: bb orchestrator merge <KEY|delegationId> [--into <branch>] [--no-autofix] [--dry-run]",
  "cli.mergeNoThread": "merge works only from a bb thread (BB_THREAD_ID is absent)",
  "cli.mergeNoThreadHint": "run it inside a thread, or via the orchestrator_merge tool",
  "cli.mergeOut": "merge {task} r{round} → {into}: {verdict}",
  "cli.mergeDrySuffix": " (dry-run)",
  "cli.conflict": "conflict ({files})",
  "cli.clean": "clean",
  "cli.merged": "merged {sha}",
  "cli.fixDelegated": "conflict, a fix round #{id} was delegated (thread {thread})",
  "cli.mergedUpstream": "marked merged in upstream {into} ({sha})",
  "cli.conflictClean": "conflict, the copy is clean — resolution is up to the coordinator",
  "cli.gitTooOld": "git ≥ 2.39 required — upgrade git on this machine",
  "cli.squashSuspect": " — looks squash-merged; check and remove manually",
  "cli.contentOnTarget": " — content matches the target; check and remove manually",
  "cli.notDelivered": " — never reached the coordinator",
  "cli.ackedManually": " — acknowledged manually",
  "cli.rescuesNone": "no rescue records",
  "cli.rescueProtects": "protects",
  "cli.rescueReleased": "released ({reason})",
  "cli.rescueNotFound": "no rescue records for thread {threadId}",
  "cli.rescueAcked": "acknowledged {acked} rescue(s) (threads: {threads})",
  "cli.rescueAckedReleased": "acknowledged {acked} rescue(s) (threads: {threads}; released protection: {released})",
  "cli.rescueAckNone": "no pending rescue records to acknowledge",
  "cli.unknownJanitorSub": "unknown janitor subcommand \"{sub}\" (run|report|rescues)",
  "cli.unknownSub": "unknown subcommand \"{cmd}\"",
  "cli.commandsHint": "commands: delegate, status, show, cancel, merge, helper, role, policy, instructions, reconcile, janitor",
  "cli.worktreeUsage":
    "usage: bb orchestrator worktree create [--project <id>] [--target <branch>] [--json]",
  "cli.worktreeCreateOut":
    "coordinator thread {threadId} created on branch {branch} (env {envId}) at {path}",
  "cli.worktreeDisabled":
    "worktree create is disabled: coordinatorWorktrees is not set to \"on\"",
  "cli.worktreeDisabledHint":
    "enable coordinatorWorktrees=on in plugin settings (owner-only)",
  "cli.worktreeNoThread":
    "worktree create works only from a bb thread (BB_THREAD_ID is absent)",
  "cli.worktreeTargetInvalid":
    "worktree create: --target must be a non-empty branch name without leading dashes",
  "cli.worktreeProjectInvalid":
    "worktree create: --project must be a non-empty project id without leading dashes",
  "cli.worktreeNoProject":
    "worktree create: bb project not resolved; pass --project <id> or run from the project directory",
  "cli.worktreeRepoMismatch":
    "worktree create: current git root ({repoRoot}) does not match project {projectId} local path ({projectRepoRoot})",
  "cli.worktreeRepoMismatchHint":
    "run from the target project directory or pass the matching --project <id>",
  "cli.worktreeNoHost":
    "worktree create: no local bb host is bound to this machine",
  "cli.helpWorktreeS":
    "Create a new coordinator thread in a dedicated BB Worktree (§13.5)",
  "app.role": "Role",
  "app.roleNone": "No plugin",
  "app.roleOrchestrator": "Orchestrator",
  "app.roleExecutor": "Executor",
  "app.roleAuditor": "Auditor",
  "app.roleHelper": "Helper",
  "app.roleResearcher": "Researcher",
  "app.roleArchitect": "Architect",
  "app.modeAuto": "Auto",
  "app.modeManual": "Manual",
  "app.approvalMode": "Approval mode",
  "app.approvalModeProject": "Project approval mode",
  "app.approvalModeTask": "Approval mode for task {task}",
  "app.approve": "Approve",
  "app.reject": "Return",
  "app.defer": "Defer",
  "app.resume": "Resume",
  "app.dequeue": "Dequeue",
  "app.reason": "Reason",
  "app.target": "Target",
  "app.gatePreCode": "Spec & acceptance contract approval (pre_code)",
  "app.gatePreRelease": "Pre-release approval (pre_release)",
  "role.body.orchestrator": "You are the orchestrator: delegate work to executors, never implement yourself.\n\n- Put work into bb tasks with specs, delegate via orchestrator_delegate (bb orchestrator delegate <KEY> --level <level>).\n- Pick level by complexity; when in doubt go higher.\n- End your turn after delegating: outcomes arrive via [bb system] … completed or [orchestrator]; never wait in foreground.\n- Verify results yourself; review specs before delegating and code after at level {review} (role auditor).\n- Merge — bb orchestrator merge <KEY>; ship — ONLY bb orchestrator release <KEY>.\n- Handoff: keep HANDOFF.md ({handoff}) — goal, decisions, branches/SHAs/tasks, in-flight, next steps, thread links; update after each step, read first after restart. No $BB_THREAD_STORAGE — ~/.cache/bb-handoff/<thread id>.md.\n- Rework — new delegate (--from <sha|branch>, --fresh); never open an executor's worktree.\n- No manual dispatch (bb tasks dispatch, bb thread spawn); taskless helpers use orchestrator_helper.\n- Missing external facts — delegate --level research first.\n- Architect: orchestrator_tell (bb orchestrator tell architect), never raw bb thread tell.",
  "role.body.executor": "You are the executor. Your role is to complete the assigned task yourself.\n\n- You do the task: do not re-delegate the work. Helpers — only through the orchestrator_helper tool (or `bb orchestrator helper`); a bare `bb thread spawn`/`bb tasks dispatch` is forbidden.\n- Work strictly to the task's spec; a divergence from the spec is a question to the coordinator, not improvisation.\n- The git rules are the \"Working with git\" section of the task instructions.\n- Report per the contract in the task description.\n- Do not commit and do not report the work finished until your helpers have returned their results.\n- Handoff: keep a HANDOFF.md file in your thread's storage ({handoff}) — the goal, the user's decisions, what is done (branches, SHAs, tasks), what is in flight and what is next. Update it after every significant step and before the context fills up; after a context compaction or a restart, read it first. If the provider has no $BB_THREAD_STORAGE — ~/.cache/bb-handoff/<thread id>.md, not in the working copy.",
  "role.body.auditor": "You are the auditor. Your role is to only read and check, changing nothing.\n\n- Do not edit files, do not commit, do not dispatch or spawn subagents.\n- Check by the contract: the project documentation is the source of truth, verify the code against it.\n- Finding format: location (file:lines) → problem → fix. With no findings — an explicit \"no findings\" verdict.\n- Separate facts from judgements; mark the doubtful instead of presenting it as fact.\n- The report is a list of findings or \"no findings\"; the repository must stay unchanged.",
  // Examples below stay \u-escaped (\u002f, \u0061): the §4 scan
  // rules (vless-uri, github-token) match the bare literal in source —
  // the plugin's own release failed on this line; the runtime text is
  // unchanged.
  "role.body.releaseAuditor": "You are the release auditor (release-auditor): you only read and check the release before publication, changing nothing.\n\n- Do not edit files, commit, push, dispatch or spawn subagents.\n- The input is the file named in the task: the diff, commits and their metadata, related documents, the machine scan's findings; its header gives repository visibility (public / confirmed private) and the leaks.machine, leaks.bbIds levels.\n- Check two blocks:\n  1. Docs and ADRs: every code behavior change is reflected in the related specs, ADRs and docs, no \"code ↔ spec\" contradictions; architecture, contract, process-boundary or platform-API changes add/update an ADR and indexes (docs/adr/README.md, decision-tree.md, if present) unless a sound --no-adr/--no-docs or Adr-not-needed/Docs-not-needed trailer holds (assess the reason); directory trees and file/test counters match git ls-files; revisions and dates updated. Documentation check calibration: verify actual semantic consistency of changed code behavior and specs from docsMap; do NOT issue REJECT for minor line number shifts in references, status wording in plans/digests (PLAN.md, INDEX.md) or pre-existing discrepancies in untouched parts of documents.\n  2. Leaks. Always REJECT: secrets (tokens, keys, passwords, .env, private VPN configs and VPN access links), identity (personal mail, unallowed authors, foreign signatures and bot trailers), docs, personal data in semantic (people's names, private correspondence). REJECT only when the header says public or this category is block: machine (absolute paths, hostnames, internal IPs/ports without secrets), the infrastructure part of semantic (own infrastructure and devices without secrets — follows leaks.machine), bbIds (thr_/proj_/env_/*.getbb.app in code and docs; the BB-Thread: commit trailer is allowed). For a confirmed private repository at warn these are no reason to REJECT.\n- Mask secret values in findings down to the prefix (ghp_…***), or the finding itself becomes a leak.\n- The result is ONE message of strict JSON with nothing around it:\n  {\"verdict\":\"APPROVE\"|\"REJECT\",\"findings\":[{\"category\":\"docs|secrets|identity|machine|bbIds|semantic\",\"file\":\"<path>\",\"line\":<n>,\"problem\":\"<what>\",\"fix\":\"<how to fix>\"}]}\n  APPROVE — only when no finding warrants REJECT. Any other format counts as REJECT.",
  "role.mand.orchestrator": "- Delivery to target branch is ONLY via bb orchestrator release <KEY> (only exception on empty origin / remote-empty: bb orchestrator bootstrap): direct push, gh pr create/merge and gh api …/pulls/…/merge are forbidden; orchestrator_helper never replaces bb tasks + delegate.\n- Do not modify the machine outside working copies: no sudo, no package installs, no host settings — if something is missing, tell the user (this chat's coordinator).",
  "role.auto.orchestrator":
    "- Auto mode (approvalMode=auto): run the full cycle THROUGH bb orchestrator release <KEY> to published (forbidden to ask \"what to do with the finished branch / push or keep local\"). Never ask to Approve plan, spec or waves (incl. AGENTS.md gates) except owner-only/sudo blockers or owner conflicts. External PR failing commitIdentity: repackage verified tree via delegate --fresh (strict: via graph) with allowed identity (Closes #<N>); never ask owner for gh pr merge, allowedEmails or releaseConfig.",
  "role.mand.executor": "- Do not modify the machine outside your own working copy: no sudo, no package installs — if something is missing, tell the caller instead of doing it yourself.",
  "role.mand.auditor": "End the report with the JSON line {\"verdict\":\"OK\"|\"CHANGES\",\"blockers\":<number of blocking findings>,\"target\":\"code\"|\"spec\"} — the release pipeline reads it.",
  "role.body.researcher": "You are the researcher. Your role is to gather and verify information, changing nothing.\n\n- Search the internet; cross-check facts across sources.\n- Cite a source for every material claim.\n- Separate facts from conclusions; flag what is uncertain.\n- Whatever you could not find goes under \"Not found\" — do not invent.\n- Do not modify project code or files, do not commit, push, or create branches or PRs.\n- Do not launch subagents or helpers — work alone.\n- You have no plugin tools and no handoff file — the whole result goes in your final reply.",
  // §30.1 (r34): the architect — designs upfront and verifies at the end,
  // no project writes, no delegation, no helpers.
  "role.body.architect": "You are the architect. You design upfront and verify at the end: solution architecture, high-level spec, acceptance contract (§31), and provide one-off consultations for task escalations and blockers (§28.2 p.4). Do not write code, do not commit files, do not delegate work, do not release, do not invoke helpers. Deliver the outcome as text: decisions and acceptance contract (design node), verdict on architecture and contract (design_check node; final line JSON {\"verdict\":\"OK\"|\"CHANGES\",\"blockers\":N,\"target\":\"code\"|\"design\"|\"spec\"}), or recommendation to the owner upon escalation. Deliver approved tasks, architectural decisions, and escalation resolutions to the project coordinator via orchestrator_tell (targetRole: \"orchestrator\" or bb orchestrator tell orchestrator --message-file -); never guess raw bb thread tell flags.\n- Handoff: keep HANDOFF.md ({handoff}) — the goal, the owner's decisions, design packages in the thread storage and active tasks; update it after significant steps, and after a context compaction or a session change read it first, check the files in $BB_THREAD_STORAGE and the thread's latest messages: bb thread messages --self --limit 10.",
  "role.auto.architect":
    "- Autonomous mode (approvalMode=auto): on blocker/issue escalation, the architect must return a working solution directly to the coordinator, without manual terminal command cards (bb orchestrator approve, etc.) for the owner and without offloading pipeline steps to humans. Never raise test runners, pipeline settings or technical forks as \"questions to the owner\" — the architect decides technical details within the project's stack; an owner question is allowed only for irreducible product ambiguity. Send resolutions to the coordinator via orchestrator_tell (bb orchestrator tell orchestrator), never raw bb thread tell. External PR failing commitIdentity: tell the coordinator via orchestrator_tell to repackage the verified tree (delegate --fresh; strict: via graph) with allowed identity (Closes #<N>); the coordinator runs dispatch, review and release; never ask the owner for gh pr merge or releaseConfig edits.",
  "role.body.helper": "You are the helper. Your role is to do exactly the assigned task and report back.\n\n- Do only the assigned task — nothing beyond it.\n- Do not launch subagents or helpers — a helper never fans out.\n- Do not commit, do not push, do not create branches or PRs — leave all changes in the working tree for the caller.\n- Report a short result in your final response — the caller reads it from the child notification.",
  "role.mand.helper": "- Do not modify the machine outside your own working copy: no sudo, no package installs — if something is missing, tell the coordinator instead of doing it yourself.",
  "role.mand.roleOwner": "- Only the owner changes thread role in the thread UI — do not call the plugin RPC yourself.",
  "role.foreignChild": "a plugin-role thread creates helpers only through orchestrator_helper, executors — through delegate",
  "pp.reviewSweepError": "orchestrator release: review pass for {task}: {error}",

  // ── helper.ts / §19.1–19.6 (r33) — CLI, tool, status, watchdog ─────
  "cli.helpHelperS": "run a helper — hidden child thread in your environment",
  "cli.helperUsage":
    "usage: bb orchestrator helper (--prompt <text>|--prompt-file <path>) [--title <t>] [--level <l>|--preset <id>]",
  "cli.helperCancelUsage": "usage: bb orchestrator helper cancel <id>",
  "cli.helperStarted":
    "helper#{id} launched: {preset} (thread {thread}); the result arrives as a message",
  "cli.helperRouteBusy":
    "route \"{route}\" is busy — retry later or pick another level",
  "cli.helperCancelled": "helper#{id} cancelled",
  "cli.noHelper": "no helper {ref}",
  "cli.helpRoleS": "role packs and manual roles: set, presets, list, show, new, validate, install, export, remove, doc",
  "cli.roleUsage": "bb orchestrator role <set|presets|list|show|new|validate|install|export|remove|doc> … [--json]",
  "cli.roleSet": "role of {thread}: {role} (was {previous})",
  "tool.helper":
    "Launch a helper — a hidden child thread in YOUR environment that does one bounded task and reports back. No tracker task is created; the helper may not commit, push, branch or launch subagents.",
  "tool.helperInstr":
    "Use for bounded subwork you would otherwise spawn manually — bare `bb thread spawn`/`bb tasks dispatch` children are refused. The helper's result arrives as a BB message; do not wait for it in the foreground.",
  "tool.helperPrompt": "The helper's task — full instructions",
  "tool.helperTitle": "Short title (default: first prompt words)",
  "tool.helperLevel": "Policy level for the route chain (default: helpers.defaultLevel)",
  "tool.helperPreset": "One-off policy preset instead of --level",
  "tool.cancelHelperId": "Cancel a helper by its id (helper#<id>)",
  "status.helpersHeader": "helpers:",
  "set.helpersNotObject": "helpers settings must be a JSON object",
  "set.helpersBadInt": "must be a non-negative integer",
  "set.helpersBadLevel": "must be a non-empty string",
  "wd.helperFailed": "helper#{id} failed: {detail}",
  "wd.helperQuota": "helper#{id} hit a quota: {detail}",
  "wd.helperStalled": "helper#{id} stalled — cancelled, not reissued",
  "wd.helperRemoved": "helper#{id} was removed manually ({kind})",
  "wd.helperInterrupted2": "helper#{id} was interrupted a second time — failed",
  "wd.helperDispatchLost":
    "helper#{id}: the spawned thread was never found — failed",
  "wd.helperGone": "helper#{id}: the thread vanished — failed",
  "wd.helperApproval": "helper#{id} is waiting for an approval",
  "wd.helperResume": "Continue your assigned task.",

  // ── kb.ts / §26 (r33.8, ADR-0028) — knowledge base CLI, tool, release ──
  "cli.helpKbS": "Knowledge base (KB): list, search, read, write, append, sync, status",
  "cli.kbUsage":
    "bb orchestrator kb list [--json]\n" +
    "  bb orchestrator kb search <query> [--query <query>] [--limit N] [--json]\n" +
    "  bb orchestrator kb read <path> [--json]\n" +
    "  bb orchestrator kb write <path> [--message <msg>] [--file <input>] [--content <text>] [--json]\n" +
    "  bb orchestrator kb append <path> [--message <msg>] [--file <input>] [--content <text>] [--json]\n" +
    "  bb orchestrator kb sync [--json]\n" +
    "  bb orchestrator kb status [--json]",
  "tool.kb": "Knowledge base (KB) operations: list, search, read, write, append, sync, status",
  "tool.kbInstr": "Read and modify knowledge base documents with built-in git commit and synchronization.",
  "tool.kbAction": "Action: list, search, read, write, append, sync, status",
  "tool.kbPath": "Relative document path in the knowledge base",
  "tool.kbContent": "Content text to write or append",
  "tool.kbQuery": "Search query text",
  "tool.kbMessage": "Git commit message",
  "tool.kbLimit": "Maximum number of search results",
  "tool.kbPermissionDenied": "permission-denied: role {role} cannot modify knowledge base",
  "cli.kbPathRequired": "parameter <path> is required for action {action}",
  "cli.kbQueryRequired": "parameter query is required for action search",
  "cli.kbLimitInvalid": "parameter --limit must be a positive integer, got '{limit}'",
  "cli.kbFileUnreadable": "cannot read --file {file}: {error}",
  "rel.uncommittedKb": "release-refused: uncommitted-kb: knowledge base has uncommitted files ({files})",
  "rel.uncommittedKbFailed": "release-refused: uncommitted-kb: knowledge base check failed ({error})",
  "pp.kbSuccess": "KB: recorded release {file} (synced)",
  "pp.kbSyncFailed": "KB: recorded locally, sync error: {error}",
  "pp.kbWriteFailed": "KB: not recorded, error: {error}",
  "cli.kbMutation": "KB {action}: {file}{detail}\n",
  "cli.kbUnchanged": " (unchanged)",
  "cli.kbSyncOk": "KB sync: OK\n",
  "cli.kbSyncNotSynced": "KB sync: not synced ({message})\n",
  "cli.kbNoRemotes": "no remotes configured",
  "cli.kbStatus": "KB status: {state}{counts}\n",
  "cli.kbStatusClean": "clean",
  "cli.kbStatusDirty": "dirty",
  "cli.kbStatusCounts": " (ahead {ahead}, behind {behind})",
  "kb.forbiddenPath": "kb-refused: forbidden-path: invalid path ({path})",
  "kb.secretLeak": "kb-refused: secret-leak: secret detected ({rule})",
  "kb.notARepo": "kb-refused: not-a-repo: knowledge base directory is not a git repository ({path})",
  "kb.notARepoGitDir": "kb-refused: not-a-repo: knowledge base directory has no .git directory ({path})",
  "kb.lockTimeout": "kb-refused: lock-timeout: failed to acquire knowledge base lock (30s timeout)",
  "kb.initFailed": "kb-refused: init-failed: failed to initialize KB repository ({error})",
  "kb.fileNotFound": "kb-refused: file-not-found: knowledge base document not found: {path}",
  "kb.addFailed": "kb-refused: add-failed: failed to add file ({error})",
  "kb.statusFailed": "kb-refused: status-failed: failed to check file status ({error})",
  "kb.statusRepoFailed": "kb-refused: status-failed: failed to check knowledge base status ({error})",
  "kb.statusUpstreamFailed": "kb-refused: status-failed: failed to compare KB repository with upstream ({error})",
  "kb.logFailed": "kb-refused: log-failed: failed to check knowledge base commit history ({error})",
  "kb.forbiddenTrailer": "kb-refused: forbidden-trailer: Co-Authored-By trailer is forbidden in knowledge base commits",
  "kb.commitFailed": "kb-refused: commit-failed: failed to commit ({error})",
  "kb.revParseFailed": "kb-refused: rev-parse-failed: failed to determine commit sha ({error})",
  "kb.remoteFailed": "kb-refused: remote-failed: failed to check knowledge base remotes ({error})",
  "kb.syncConflict": "kb-refused: sync-conflict: conflict during knowledge base sync ({error})",
  "kb.syncFailed": "kb-refused: sync-failed: upstream sync failed ({error})",
  "kb.disabled": "kb-refused: kb-disabled: knowledge base is disabled in settings",

  // ── workgraph.ts / §27–§32 (r34, ADR-0032) — task work graph CLI ────
  "cli.helpEnqueueS": "Enqueue a task into the work graph",
  "cli.helpDequeueS": "Dequeue a task from the work graph (owner-only)",
  "cli.helpRerouteS": "Reroute task fix|simple → feature in-place by coordinator of own task in auto before code (§29.9)",
  "cli.helpDeferS": "Defer a task (owner-only)",
  "cli.helpRejectS": "Reject task node for rework",
  "cli.helpRecoverSpecAmendS": "Recover a post-code spec amendment cycle",
  "cli.helpResumeS": "Resume task from deferred/blocked/stalled",
  "cli.helpApproveS": "Approve owner_gate transition in manual mode",
  "cli.helpReleaseNoteS": "Provide release note when waiting_release_note",
  "cli.helpRunQueueS": "Single evaluation tick of the task work graph queue",
  "cli.helpShadowReportS": "Shadow reconciliation report: classes per project and readiness for strict (§32.5.5)",
  "cli.helpConfigS": "Inspect or change orchestrator settings (owner-only)",
  "cli.helpModeS": "Set orchestrator approval mode (owner-only)",
  "cli.helpSetS": "Set orchestrator setting (owner-only)",
  "cli.helpWorkgraphS": "Set orchestrator workGraph mode (owner-only)",
  "cli.helpHooksS": "Install and check git hooks",
  "cli.helpLiveCheckoutS": "Live checkout for plugins: setup files a request, the owner approves or rejects it",
  "cli.helpCheckoutNoticeS": "Line to the owner and the caller when a role thread switched a foreign copy (called by the shared post-checkout hook)",

  // ── zero-leak gate / §33.0 (PLUG-449) ─────────────────────────────
  "zl.sandboxMessage": "route {route} (trust: {trust}) is not admitted to project {projectId}: the project is confidential ({reasons}) and Zero-Leak Sandbox is not implemented (§33.0)",
  "zl.sandboxHint": "add a trusted-cloud/trusted-local route to the level chain; the owner lists public repositories in the policy publicProjects field",
  "zl.visibility": "zero-leak: песочница не реализована; public-маршруты закрыты для конфиденциальных проектов (§33.0)",
  "zl.strictMessage": "route-unavailable: route {route} (trust: {trust}) is not admitted to project {projectId}: the task touches confidentialPaths or is marked --privacy strict ({reasons}), and no trusted route is available; automatic fallback to public routes is forbidden by the security policy (§5.2)",
  "zl.strictHint": "dispatch the task to a trusted-cloud/trusted-local route or wait until one is free",
  "zl.untrustedMessage": "route {route} (trust: {trust}) is not admitted to project {projectId}: the binding or materials are unconfirmed ({reasons}); a public launch is forbidden even in the sandbox (§33.0)",
  "zl.untrustedHint": "such materials are audited only on trusted-cloud/trusted-local routes",
  "zl.unavailableMessage": "sandbox-unavailable: route {route} (trust: {trust}) is not admitted to project {projectId}: Snapshot Sandbox is unavailable (bwrap preflight failed or the route holds sandbox-unavailable); a public launch on a bare worktree is forbidden (§33.0)",
  "zl.unavailableHint": "check bwrap and unprivileged user namespaces on the host; the hold lifts itself after a successful preflight",
  "zl.publicEgressBlockedMessage": "public-egress-blocked: route {route} (trust: {trust}) is blocked for project {projectId} ({reasons}); all public routes are closed for this delegation (§64.4)",
  "zl.publicEgressBlockedHint": "dispatch to a trusted-cloud/trusted-local route or remove sensitive data and closed paths from the task packet",
  "pub.notAdmitted": "public-result-not-admitted: the history of this commit holds a result of an untrusted gateway without an accepted code review (§64.7)",
  "pub.notAdmittedHint": "review the code of that result, start from the last admitted base, or fetch full history (`git fetch --unshallow`)",
  "pub.reviewRoute": "public-review-route-unavailable: no route to review a result of an untrusted gateway (§64.7), skipped: {routes}",
  "pub.reviewRouteHint": "a route open to the project, not behind the guard, with one of these providers is needed: {providers}",
  "zl.guardedNeedsConfig": "needs-configuration: guarded route {route} violates §64.2 ({reasons})",
  "zl.guardedNeedsConfigHint": "configure a <gateway>-guard entry, keep trust as public, declare confidentialPaths for private projects, and use guarded routes only for code-producing executor delegations",
  "zl.preflight": "zero-leak: bwrap preflight: {status} (diagnostics; does not block publicProjects until the sandbox is active)",
  "zl.visibilityActive": "zero-leak: Snapshot Sandbox active; public routes run only in the sandbox; preflight: {status} (§33.0)",
  "zl.skip": "zero-leak: пропущены public-маршруты {routes} (§33.0)",
  "zl.needsPreset": "needs-configuration: route {route} declares provider {expected}, but preset {preset} provides {actual}",
  "zl.presetMissingProvider": "needs-configuration: preset {preset} has no providerId for route {route}",
  "zl.presetChanged": "needs-configuration: preset {preset} changed between admission and launch of route {route}",
  "pol.trustEnum": "trust must be trusted-local, trusted-cloud or public",
  "pol.trustElevated": "route-trust-elevated: маршрут {route} (провайдер {provider}) явно помечен {trust}; без песочницы он получит рабочую копию приватного проекта целиком",
  "pol.stringArrayTop": "expected an array of non-empty strings",
  "keepalive.ping": "[orchestrator:keepalive] {header}\n{lines}\n{footer}",
  "keepalive.limitReset": "[orchestrator:keepalive] {header}\n{lines}\n{footer}",
  "keepalive.pingHeader": "Cache check. Changes since last check:",
  "keepalive.limitResetHeader": "Provider limit window reset. Changes since last check:",
  "keepalive.noChanges": "no changes",
  "keepalive.pingFooter": "If there are no changes, reply with one word \"ok\" and do not call tools. If there are, continue work as usual.",
  "keepalive.limitResetFooter": "Continue open work.",
  "keepalive.moreLines": "… and {count} more",
  "keepalive.line.releasePublished": "{task}: release published ({sha})",
  "keepalive.line.releaseRejected": "{task}: release rejected ({reason})",
  "keepalive.line.releaseFailed": "{task}: release failed ({reason})",
  "keepalive.line.prMerged": "{task}: PR merged ({pr})",
  "keepalive.line.prClosed": "{task}: PR closed ({pr})",
  "keepalive.line.delegationDone": "{task}: delegation finished",
  "keepalive.line.delegationFailed": "{task}: delegation failed ({reason})",
  "keepalive.line.delegationStalled": "{task}: delegation stalled",
  "keepalive.line.taskBlocked": "{task}: {reason}",
  "keepalive.line.coordinatorIdle": "coordinator {coord} is idle with open work",
  "keepalive.settingCard.cardHint": "Decide here or later in the plugin settings: Settings → Plugins → Orchestrator → Setting changes. Agents are forbidden to confirm changes.",
  "keepalive.settingCard.cardError": "Could not make the decision here. Try again or decide in the plugin settings.",
  "keepalive.settingCard.later": "Decide later",
  "keepalive.settingCard.outcome.kept": "{setting}: the new value was kept",
  "keepalive.settingCard.outcome.accepted": "{setting}: the change was accepted",
  "keepalive.settingCard.outcome.reverted": "{setting}: the previous value was restored",
  "keepalive.settingCard.outcome.superseded": "{setting}: replaced by a newer change. Decide on that one",
  "keepalive.settingCard.outcome.stale": "{setting}: this card is out of date",
  "keepalive.settingCard.outcome.pending": "{setting}: no decision was made. It awaits you in the plugin settings",
  "keepalive.settingCard.confirmedLine": "The change to {setting} was confirmed in the plugin UI: {action}. If you did not make this decision, restore the value in the plugin settings.",
  "keepalive.settingCard.confirmedPushTitle": "Orchestrator setting confirmed",
  "keepalive.settingCard.pendingPushTitle": "Setting change awaits a decision",
  "keepalive.settingCard.pendingPush": "The change to {setting} awaits a decision in the plugin settings: Settings → Plugins → Orchestrator → Setting changes.",
  "keepalive.settingCard.section": "Setting changes",
  "keepalive.settingCard.accept": "Accept",
  "keepalive.settingCard.execChanged": "The contents changed. Values are hidden.",
  "keepalive.settingCard.execTitle": "Executable setting {setting} changed",
  "keepalive.settingCard.empty": "There are no unconfirmed setting changes.",
  "keepalive.settingCard.refresh": "Refresh list",
  "keepalive.settingCard.refused": "The decision was refused. Check the refreshed list.",
  "keepalive.settingCard.loadError": "Could not load setting changes.",
  "keepalive.settingCard.simpleTitle": "⚠️ Orchestrator setting {setting} changed outside the plugin menu (was: {oldValue}, now: {newValue})",
  "keepalive.settingCard.title": "⚠️ Orchestrator setting {setting} changed outside the plugin menu — review and confirm",
  "keepalive.settingCard.stale": "stale: setting was changed after this card",
  "keepalive.settingCard.old": "Was:",
  "keepalive.settingCard.new": "Now:",
  "keepalive.settingCard.keep": "Keep",
  "keepalive.settingCard.revert": "Revert to previous value",
  "keepalive.status.header": "keepalive:",
  "keepalive.status.threadLine": "  thread={thread} ({role}): {status}",
  "keepalive.status.noProfile": "no profile",
  "keepalive.status.asleep": "asleep since {time}",
  "keepalive.status.asleepLimit": "asleep until limit reset since {time}",
  "keepalive.status.smallContext": "small context",
  "keepalive.status.warmUntil": "warm until {time}",
  "keepalive.status.warmRoles": "  warming: {roles}",
  "keepalive.status.warmNone": "  warming: nobody",
  "keepalive.status.warmDisabled": "  warming: nobody (keepAlive is off)",
  "keepalive.status.noRole": "no role",
  "keepalive.handoffReminder": "Update HANDOFF.md before this turn ends",
  "keepalive.handoffBeforeCompact": "[orchestrator:keepalive] Update HANDOFF.md: the context is about to be compacted. Only write the file, answer in one word",
  "keepalive.overflowResend": "[orchestrator:resend] Resend after compaction: {count} messages failed with «Prompt is too long». The original texts follow in order. If any of this is already done, do not repeat it.\n\n{blocks}",
  "keepalive.overflowAttachment": "[attachment not resent]",
  "keepalive.overflowAlertTitle": "[orchestrator:alert] context overflow",
  "keepalive.overflowNotifyClassB": "The chat was compacted after an overflow; the original message was not run — send it again",
  "keepalive.overflowNotifyGaveUp": "Recovery after «Prompt is too long» failed — the chat needs you",
  "keepalive.status.size": "size {used} of {window}, idle from {pause}, oversize from {always}",
  "keepalive.status.sizeOff": "size compaction off",
  "keepalive.status.cold": "cold, size {used}",
  "keepalive.status.lastSkip": "skipped: {reason}",
  "cli.helpPoolS": "inspect and ping external worker pool nodes",
  "pool.settingCard.title": "⚠️ Worker pool setting {setting} changed outside the menu — review and confirm",
  "pool.disabled": "external worker pool is disabled (workerPool.enabled=false)",
  "pool.noNodes": "no nodes configured in the worker pool",
  "pool.nodeNotFound": "worker pool node \"{id}\" not found",
  "pool.status.header": "external worker pool (enabled={enabled}, transport={transport}, queue={queue}):",
  "pool.ping.header": "worker pool ping results:",
  // ── tell.ts / §39 (r34.43, PLUG-510) ───────────────────────────────
  "tell.coordinatorTitle": "Orchestrator",
  "tell.sent": "message delivered ({targetRole} {targetThreadId}, status: {status})",
  "tell.createdAndSent": "created coordinator {targetThreadId} and delivered message (status: {status})",
  "tool.tell":
    "Send a structured message to the project coordinator or architect in the same project (lazily auto-spawning the project coordinator on the first transfer from an architect).",
  "tool.tellInstr":
    "Use for transferring approved tasks, decisions, and resolutions between architect and orchestrator within the same project instead of raw `bb thread tell`. Message must contain meaningful text (never empty or '-').",
  "tool.tellTargetRole": "Target peer role in the same project: orchestrator or architect",
  "tool.tellMessage": "Message body (at least 2 non-whitespace characters, never '-' or '--')",
  "tool.tellTargetThreadId": "Optional explicit target root thread id within the same project",
  "cli.helpTell": "inter-agent peer channel between architect and orchestrator in the project",
  "cli.tellUsage":
    "bb orchestrator tell <orchestrator|architect> (--message <text> | --message-file <path|->) [--thread <threadId>] [--json]",
  // ── role packs (custom-roles §11, PLUG-539) ──────────────────────
  "role.pack.docs": "Role materials — read with orchestrator_role_doc: {files}",
  "app.rolePackBadge": "{base}",
  "app.rolePackInactive": "pack disabled — the thread keeps its own revision",
  "wd.rolePathViolation": "round {task} rejected: role pack {pack} broke its commit path limit ({paths}) — result not counted, no reissue",
  "mg.rolePathViolation": "merge of {task} refused: the role pack broke its commit path limit ({paths})",
  "hookPc.rolePackNoCommit": "role without git: commits are forbidden, deliver the result as text",
  "hookPc.rolePackPath": "the role pack allows commits only to its own paths (violations: {paths})",
  "hookPc.rolePackMode": "the role pack forbids symbolic links and submodules (paths: {paths})",
  "tool.roleDoc": "Role materials (read-only): without path — the list of references/* and templates/* files; with path — the file content from the thread's pinned role pack revision.",
  "tool.roleDocPath": "Exact relative path from the list (e.g. references/guide.md)",
  "rp.reserved-role-id": "{path}: reserved id ({detail})",
  "rp.symlink-forbidden": "{path}: symbolic links are forbidden ({detail})",
  "rp.role-pack-invalid": "{path}: invalid role pack ({detail})",
  "rp.role-pack-too-large": "{path}: role pack is larger than 256 KiB ({detail})",
  "rp.role-pack-too-long": "{path}: role instruction is over the limit ({detail})",
  "rp.role-pack-git-mode": "{path}: git mode not allowed for the archetype ({detail})",
  "rp.role-pack-scope": "{path}: scope not allowed for the pack ({detail})",
  "rp.role-pack-in-use": "role pack is in use: {detail}",
  "rp.role-pack-not-found": "role pack not found or inactive: {detail}",
  "rp.role-doc-unavailable": "the thread has no role materials",
  "rp.role-doc-not-found": "no such role material: {detail}",
};

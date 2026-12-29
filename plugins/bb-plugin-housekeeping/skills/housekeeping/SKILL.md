---
name: housekeeping
description: "Inspect BB storage health, move archived threads to cold storage or clean them safely, prune disk artifacts, and diagnose giant threads."
---

# Housekeeping

Unified maintenance and retention layer over BB core mechanisms:
- Moves archived threads into `.jsonl.zst` cold storage (`threads.coldStore`, default `afterDays: 3`, `hiddenAfterDays: 1`) using built-in `bb--storage-retention` with its own auto-rules held at `null`, plus optional expiration of old cold files (`coldDeleteAfterDays`, default `null` = keep forever).
- Deletes archived threads older than threshold (`threads.deleteArchived`, default 14 days, yielded when `threads.coldStore` is in `apply`) per node from leaves to root while respecting VETO invariants.
- Inspects database size and free pages; relies on core `database-maintenance incremental_vacuum` to reclaim disk.
- Enforces strict backup freshness (<26h) and free disk checks before applying deletions or cold-store transfers.
- Detects live giant threads (>25,000 events) and safely formats handoff summaries (`bb housekeeping giant-thread-summary <id>`).

## CLI Commands

```bash
bb housekeeping status              # Show status, schedules, and recent runs
bb housekeeping report [--module M] # Preview without action; --module M runs M even if M or the plugin is disabled
bb housekeeping run [--module M]    # Run cleanup passes (enabled modules only)
bb housekeeping run --dry-run       # Run enabled modules in report/dry-run mode
bb housekeeping journal [--since 7d]# Inspect the audit log
bb housekeeping config validate     # Check configuration schema and unknown keys
bb housekeeping giant-thread-summary <id> # Extract Markdown summary for manual handoff
```

## Safety Invariants (VETO)
Housekeeping never touches:
- Active or running threads
- Pinned threads
- Threads in `protect.threads` or projects in `protect.projects`
- Automation target threads (`protect.automationTargets`)
- Duty / operational threads
- Threads with undelivered orchestrator rescue work (`protect.orchestratorRescue`: unconditional VETO for deletion and archiving; for cold-store transfers allowed only once a known timestamp exceeds `protect.orchestratorRescueColdStoreGraceDays`, fail-closed when unknown)
- Live giant threads (>25,000 events)

Archived trees are processed bottom-up (from leaves to root) across `parentThreadId`, `sourceThreadId`, and `lifecycleOwnerThreadId`: any live, vetoed, cyclic, or too-recent node retains itself and its ancestors (`Blocked by retained dependent thread`), while clean sibling branches are processed normally.

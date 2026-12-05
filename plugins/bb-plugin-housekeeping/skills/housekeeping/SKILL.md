---
name: housekeeping
description: "Inspect BB storage health, clean archived threads safely, prune disk artifacts, and diagnose giant threads."
---

# Housekeeping

Unified maintenance and retention layer over BB core mechanisms:
- Deletes archived threads older than threshold (default 14 days) while respecting VETO invariants.
- Inspects database size and free pages; relies on core `database-maintenance incremental_vacuum` to reclaim disk.
- Enforces strict backup freshness (<26h) and free disk checks before applying deletions.
- Detects live giant threads (>25,000 events) and safely formats handoff summaries (`bb housekeeping giant-thread-summary <id>`).

## CLI Commands

```bash
bb housekeeping status              # Show status, schedules, and recent runs
bb housekeeping report [--module M] # Preview without action; --module M runs M even if M or the plugin is disabled
bb housekeeping run [--module M]    # Run cleanup passes (enabled modules only)
bb housekeeping run --dry-run       # Run enabled modules in report/dry-run mode
bb housekeeping journal [--since 7d]# Inspect the deletion audit log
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
- Threads with saved orchestrator rescue work (`protect.orchestratorRescue`)
- Live giant threads (>25,000 events)

A thread tree is only deleted when **all** nodes in the tree have been archived longer than the threshold.

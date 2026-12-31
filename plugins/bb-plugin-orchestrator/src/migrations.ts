/**
 * Zero-Leak §3.2 п.1 (PLUG-460): migrations appended to `MIGRATIONS`
 * (`src/store.ts`). Each entry is ONE recorded statement batch — append
 * only, never reorder (the hashes of earlier entries are pinned).
 */

/** Where a route hold comes from: a quota/route failure or the sandbox
 * preflight. The two never overwrite or lift each other. */
export type RouteHoldScope = "quota" | "sandbox";

export const ROUTE_HOLD_SCOPES: readonly RouteHoldScope[] = ["quota", "sandbox"];

/** Rebuild `route_holds` with `scope` and `PRIMARY KEY (quota_group,
 * scope)`: existing `sandbox-unavailable:` rows move to `sandbox`, every
 * other row stays `quota` with its original `until` and `reason`. */
export const ROUTE_HOLDS_SCOPE_MIGRATION = `CREATE TABLE route_holds_scoped (
    quota_group TEXT NOT NULL,
    scope TEXT NOT NULL DEFAULT 'quota' CHECK (scope IN ('quota','sandbox')),
    until INTEGER NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (quota_group, scope)
  );
  INSERT INTO route_holds_scoped (quota_group, scope, until, reason)
    SELECT quota_group,
      CASE WHEN reason LIKE 'sandbox-unavailable:%' THEN 'sandbox' ELSE 'quota' END,
      until, reason
    FROM route_holds;
  DROP TABLE route_holds;
  ALTER TABLE route_holds_scoped RENAME TO route_holds`;

/** orchestrator §52.3 п.1 (PLUG-591): what a hold is, who may rewrite it
 * and its probe. Existing rows stay `short` holds without a probe. */
export const ROUTE_HOLDS_PROBE_MIGRATION = `ALTER TABLE route_holds ADD COLUMN kind TEXT NOT NULL DEFAULT 'short';
  ALTER TABLE route_holds ADD COLUMN set_at INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE route_holds ADD COLUMN token TEXT;
  ALTER TABLE route_holds ADD COLUMN probe_at INTEGER;
  ALTER TABLE route_holds ADD COLUMN probe_route TEXT;
  ALTER TABLE route_holds ADD COLUMN probe_started_at INTEGER;
  ALTER TABLE route_holds ADD COLUMN probe_thread_id TEXT`;

/** orchestrator §53.4 (PLUG-631): the coordinator's «waiting for a human»
 * mark, one per task. `delegation_id` is the task's newest delegation at
 * the time of the mark: a newer round makes the mark void by itself. */
export const COORDINATOR_WAITS_MIGRATION = `CREATE TABLE coordinator_waits (
    task_key TEXT PRIMARY KEY,
    coordinator_thread_id TEXT NOT NULL,
    delegation_id INTEGER NOT NULL,
    reason TEXT NOT NULL,
    set_at INTEGER NOT NULL
  )`;

/** orchestrator §62.2 п.2 & §62.4 п.4 (PLUG-554, ADR-0108): immutable
 * commit properties cache (`janitor_commit_props`) and scan-stage merged
 * proof cache (`janitor_merged_proofs`), both pruned after 30 days idle. */
export const JANITOR_COMMIT_PROPS_MIGRATION = `CREATE TABLE janitor_commit_props (
    common_dir TEXT NOT NULL,
    sha TEXT NOT NULL,
    format TEXT NOT NULL,
    is_merge INTEGER,
    contentless INTEGER,
    verbatim_patch_id TEXT,
    stable_patch_id TEXT,
    last_seen_at INTEGER NOT NULL,
    PRIMARY KEY (common_dir, sha)
  );
  CREATE INDEX janitor_commit_props_last_seen_idx ON janitor_commit_props (last_seen_at);
  CREATE TABLE janitor_merged_proofs (
    common_dir TEXT NOT NULL,
    sha TEXT NOT NULL,
    target_ref TEXT NOT NULL,
    target_sha TEXT NOT NULL,
    last_seen_at INTEGER NOT NULL,
    PRIMARY KEY (common_dir, sha, target_ref)
  );
  CREATE INDEX janitor_merged_proofs_last_seen_idx ON janitor_merged_proofs (last_seen_at)`;

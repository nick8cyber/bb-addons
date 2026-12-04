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

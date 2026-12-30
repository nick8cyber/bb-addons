import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import Database from "better-sqlite3";
import { COORDINATOR_WAITS_MIGRATION } from "../src/migrations.js";
import { CoordinatorWorktreeStore, DelegationStore, MIGRATIONS } from "../src/store.js";

test("migrations create the §7 schema", () => {
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);

  const columns = (db
    .prepare(`PRAGMA table_info(delegations)`)
    .all() as { name: string }[]).map((c) => c.name);
  for (const col of [
    "id",
    "task_key",
    "task_id",
    "project_id",
    "coordinator_thread_id",
    "thread_id",
    "level",
    "route",
    "preset",
    "provider",
    "status",
    "reissue_of",
    "turn_started_at",
    "first_response_at",
    "last_seq",
    "setup_errors",
    "last_approval_notified_at",
    "timeout_notified_at",
    "no_code",
    "created_at",
    "updated_at",
  ]) {
    assert.ok(columns.includes(col), `missing column ${col}`);
  }

  const holdColumns = (db
    .prepare(`PRAGMA table_info(route_holds)`)
    .all() as { name: string }[]).map((c) => c.name);
  assert.deepEqual(holdColumns.sort(), [
    "kind",
    "probe_at",
    "probe_route",
    "probe_started_at",
    "probe_thread_id",
    "quota_group",
    "reason",
    "scope",
    "set_at",
    "token",
    "until",
  ]);

  const itemColumns = (db
    .prepare(`PRAGMA table_info(janitor_items)`)
    .all() as { name: string }[]).map((c) => c.name);
  assert.deepEqual(itemColumns.sort(), [
    "branch",
    "env_id",
    "first_seen_at",
    "last_checked_at",
    "path",
    "project_id",
    "reason",
    "removed_at",
    "size_kb",
    "state",
    "thread_id",
    "tip_sha",
  ]);

  const runColumns = (db
    .prepare(`PRAGMA table_info(janitor_runs)`)
    .all() as { name: string }[]).map((c) => c.name);
  assert.deepEqual(runColumns.sort(), [
    "error",
    "finished_at",
    "freed_kb",
    "id",
    "kept",
    "removed",
    "started_at",
  ]);

  // §27.1 (r34, PLUG-309): task_queue and task_transitions columns
  const taskQueueColumns = (db
    .prepare(`PRAGMA table_info(task_queue)`)
    .all() as { name: string }[]).map((c) => c.name);
  assert.deepEqual(taskQueueColumns.sort(), [
    "acceptance_sha",
    "branch",
    "check_attempts",
    "code_attempts",
    "code_review_rounds",
    "confirmation_mode",
    "coordinator_thread_id",
    "created_at",
    "deadline_at",
    "deferred_by",
    "deferred_reason",
    "depends_on",
    "design_check_rounds",
    "entered_at",
    "interaction_id",
    "level",
    "node",
    "node_alarm_at",
    "payload",
    "priority",
    "project_id",
    "release_attempts",
    "release_note",
    "result_sha",
    "route",
    "spec_attempts",
    "spec_review_rounds",
    "spec_sha",
    "status",
    "task_key",
    "updated_at",
  ]);

  const taskTransitionsColumns = (db
    .prepare(`PRAGMA table_info(task_transitions)`)
    .all() as { name: string }[]).map((c) => c.name);
  assert.deepEqual(taskTransitionsColumns.sort(), [
    "actor",
    "created_at",
    "from_node",
    "from_status",
    "id",
    "payload",
    "reason",
    "task_key",
    "to_node",
    "to_status",
  ]);
});

test("the partial unique index allows one active row per task", () => {
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  const store = new DelegationStore(db);
  const input = {
    taskKey: "PLUG-1",
    coordinatorThreadId: "thr_c",
    level: "simple",
    route: "simple",
    preset: "simple",
    provider: "p",
  };
  const row = store.insert(input);
  assert.throws(() => store.insert(input), /UNIQUE/);
  // A finished row frees the key; a second active one is refused.
  store.setStatus(row.id, "done");
  store.insert(input);
  assert.throws(() => store.insert(input), /UNIQUE/);
});

test("hasFreshDispatching scopes by project, owner, thread_id, and age", () => {
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  const store = new DelegationStore(db);
  const now = Date.now();
  const fresh = now - 60_000;
  const stale = now - 3 * 60_000;

  const insert = (opts: {
    projectId?: string;
    coordinator?: string;
    threadId?: string;
    createdAt?: number;
  }) => {
    const row = store.insert({
      taskKey: `T-${Math.random().toString(36).slice(2, 8)}`,
      projectId: opts.projectId,
      coordinatorThreadId: opts.coordinator ?? "thr_other",
      level: "simple",
      route: "r",
      preset: "p",
      provider: "p",
    });
    if (opts.threadId) store.setThreadInfo(row.id, opts.threadId);
    if (opts.createdAt) {
      db.prepare(`UPDATE delegations SET created_at = ? WHERE id = ?`).run(
        opts.createdAt,
        row.id,
      );
    }
    return row;
  };
  const probe = (projectId: string, threadId = "thr_candidate") =>
    store.hasFreshDispatching(now - 2 * 60_000, {
      projectId,
      excludingThreadId: threadId,
    });

  // same project, another coordinator's dispatch → executor marker
  insert({ projectId: "proj_a", createdAt: fresh });
  assert.equal(probe("proj_a"), true);
  // different project → not an executor marker
  assert.equal(probe("proj_b"), false);
  // a fresh dispatch this thread itself created → still a coordinator
  insert({ projectId: "proj_c", coordinator: "thr_candidate", createdAt: fresh });
  assert.equal(probe("proj_c"), false);
  // stale dispatching (>2 min) → no marker
  assert.equal(probe("proj_d"), false);
  insert({ projectId: "proj_d", createdAt: stale });
  assert.equal(probe("proj_d"), false);
  // linked thread_id → window closed
  insert({ projectId: "proj_e", createdAt: fresh, threadId: "thr_exec" });
  assert.equal(probe("proj_e"), false);
  // a row without project_id never matches a project scope
  insert({ createdAt: fresh });
  assert.equal(probe("proj_f"), false);
});

test("the r23 migration adds round/result/merge columns to an existing db", () => {
  const db = new Database(":memory:");
  // a database that predates r23: every migration before the multi-
  // column delegations ALTER (it is no longer the last statement —
  // later revisions append more migrations after it).
  const r23 = MIGRATIONS.findIndex((m) => m.includes("ADD COLUMN round"));
  assert.ok(r23 > 0, "r23 migration found");
  for (const m of MIGRATIONS.slice(0, r23)) db.exec(m);
  db.prepare(
    `INSERT INTO delegations (
      task_key, coordinator_thread_id, level, route, preset, provider,
      status, created_at, updated_at
    ) VALUES ('PLUG-0', 'thr_c', 'simple', 'simple', 'simple', 'p', 'done', 1, 1)`,
  ).run();
  db.exec(MIGRATIONS[r23]!);
  const columns = (db
    .prepare(`PRAGMA table_info(delegations)`)
    .all() as { name: string }[]).map((c) => c.name);
  for (const col of [
    "round",
    "continue_from",
    "result_branch",
    "result_sha",
    "result_commits",
    "result_dirty",
    "result_env_id",
    "merge_status",
    "merged_into",
    "merged_sha",
    "merged_at",
  ]) {
    assert.ok(columns.includes(col), `missing column ${col}`);
  }
  const row = db
    .prepare(`SELECT round, continue_from FROM delegations WHERE task_key = 'PLUG-0'`)
    .get() as { round: number; continue_from: string | null };
  assert.equal(row.round, 1);
  assert.equal(row.continue_from, null);
});

test("the r28 migration adds no_code to an existing db, defaulting 0", () => {
  const db = new Database(":memory:");
  const r28 = MIGRATIONS.findIndex((m) => m.includes("ADD COLUMN no_code"));
  assert.ok(r28 > 0, "r28 migration found");
  // §16.4 r29 (PLUG-240): the rescue ledger is appended right after
  // r28 (later revisions append their own migrations after both).
  assert.match(
    MIGRATIONS[r28 + 1]!,
    /janitor_rescues/,
    "the r29 rescue ledger follows r28",
  );
  for (const m of MIGRATIONS.slice(0, r28)) db.exec(m);
  db.prepare(
    `INSERT INTO delegations (
      task_key, coordinator_thread_id, level, route, preset, provider,
      status, created_at, updated_at
    ) VALUES ('PLUG-0', 'thr_c', 'simple', 'simple', 'simple', 'p', 'done', 1, 1)`,
  ).run();
  db.exec(MIGRATIONS[r28]!);
  const columns = (db
    .prepare(`PRAGMA table_info(delegations)`)
    .all() as { name: string }[]).map((c) => c.name);
  assert.ok(columns.includes("no_code"), "missing column no_code");
  const row = db
    .prepare(`SELECT no_code FROM delegations WHERE task_key = 'PLUG-0'`)
    .get() as { no_code: number };
  assert.equal(row.no_code, 0, "existing rows are ordinary dispatches");
});

test("the r24/25 migrations apply on a base that recorded main's 0–15", async () => {
  // The live plugin DB recorded main's MIGRATIONS[0..15] — #14 is
  // `explicit_route`, #15 is `publish_branch` (§16.6, PLUG-191). The
  // §16.5 columns and the legacy UPDATE are #16/#17 and must come AFTER,
  // or the SDK's statement-hash check aborts the plugin at startup
  // (PLUG-190, re-checked PLUG-196).
  const { createHash } = await import("node:crypto");
  const hash = (s: string) => createHash("sha256").update(s).digest("hex");
  assert.match(MIGRATIONS[14]!, /explicit_route/, "migration 14 is main's explicit_route");
  assert.match(MIGRATIONS[15]!, /publish_branch/, "migration 15 is main's publish_branch");
  assert.match(MIGRATIONS[16]!, /result_notified_at/, "the §16.5 columns come after");
  assert.match(MIGRATIONS[17]!, /result_notice = 'legacy'/, "the legacy UPDATE is last");

  const db = new Database(":memory:");
  db.exec(
    `CREATE TABLE _bb_migrations (
      id INTEGER PRIMARY KEY, applied_at INTEGER, statement_hash TEXT
    )`,
  );
  // Verbatim SDK runPluginStorageMigrations (0.4.87): recorded hashes
  // must match, unrecorded statements apply in order.
  const migrate = (statements: string[]) => {
    const rows = db
      .prepare(`SELECT id, statement_hash FROM _bb_migrations ORDER BY id`)
      .all() as { id: number; statement_hash: string | null }[];
    const applied = new Map(rows.map((r) => [r.id, r.statement_hash]));
    statements.map(hash).forEach((sh, i) => {
      const rec = applied.get(i);
      if (rec != null && rec !== sh) {
        throw new Error(`migration ${i} does not match the recorded statement`);
      }
    });
    db.transaction(() => {
      statements.forEach((s, i) => {
        if (applied.has(i)) return;
        db.exec(s);
        db.prepare(
          `INSERT INTO _bb_migrations (id, applied_at, statement_hash)
           VALUES (?,?,?)`,
        ).run(i, Date.now(), hash(s));
      });
    })();
  };
  // The base recorded main's list — our 0–15 are byte-identical to it.
  migrate(MIGRATIONS.slice(0, 16));
  db.prepare(
    `INSERT INTO delegations (
      task_key, coordinator_thread_id, level, route, preset, provider,
      status, created_at, updated_at
    ) VALUES ('PLUG-0', 'thr_c', 'simple', 'simple', 'simple', 'p', 'done', 1, 1),
             ('PLUG-1', 'thr_c', 'simple', 'simple', 'simple', 'p', 'failed', 1, 1),
             ('PLUG-2', 'thr_c', 'simple', 'simple', 'simple', 'p', 'running', 1, 1)`,
  ).run();
  migrate([...MIGRATIONS]); // must not throw "does not match"
  const recorded = db
    .prepare(`SELECT count(*) n FROM _bb_migrations`)
    .get() as { n: number };
  assert.equal(recorded.n, MIGRATIONS.length);
  // PLUG-193 #4: EVERY row terminal at the migration is marked — the
  // `legacy` notice doubles as the last_seq-sync scope.
  const notices = db
    .prepare(`SELECT task_key, result_notice FROM delegations ORDER BY task_key`)
    .all() as { task_key: string; result_notice: string | null }[];
  assert.deepEqual(notices, [
    { task_key: "PLUG-0", result_notice: "legacy" },
    { task_key: "PLUG-1", result_notice: "legacy" },
    { task_key: "PLUG-2", result_notice: null },
  ]);
});

/**
 * Pinned SHA-256 hashes of MIGRATIONS[0..54] (PLUG-283).
 *
 * `bb.storage.migrate` records statements by their sequential index and
 * checks their hash at startup. Shifting existing statements (or inserting
 * statements anywhere before the tail) breaks existing production databases
 * with `migration N does not match the recorded statement`.
 *
 * Migration 52 is `thread_roles_owner`, 53 is `queued_at`, 54 is `attach`.
 * Future migrations MUST only be appended to the end of MIGRATIONS.
 */
const EXPECTED_MIGRATION_HASHES_0_54: readonly string[] = [
  "10eefa3baf0eff5b1a0630500b1ca838380769fa0b89afb2e9d4342cffbb0a94", // 0: delegations
  "04ec499513aa3b5d24ebbdff3eca3909b5c9dcd910678d93d7137715a3c46c67", // 1: delegations_active_task_idx
  "cc316bc02450b233bf7c14582b9e894990f5f6de308fd36e8ddacecfafc1c86e", // 2: delegations_thread_idx
  "4917899ae5e0c1609aad444c56cbd39dc35c462de8044e05420e4d298e4ad744", // 3: delegations_coordinator_idx
  "0fb32b37859532360d207648e4530506eb8c744b213dc53b158c404e964fb9c9", // 4: route_holds
  "aaa8688da58142c5122fc50754fcd589918b2173f78a53a3915ace3d77de8fa0", // 5: project_id
  "0909b1d2b913e3b71e9ee5b073368fc03095ce4c29177c00168b1cfe45f05b58", // 6: resume_count
  "2a14de7aefaba3ae9b6038b05db82d38f03887ee5f01aaf26717322ee0084a2b", // 7: retry_count
  "dac08e5d20d8237840b8594265ea63ffdd0e11965b0669a93de092b7ce0de32d", // 8: pending_roles
  "64fbd979a0bc4284d248a334c26a74b4131a2e72c0f9b3b39564bc4725256746", // 9: thread_roles
  "6d760709a58637bcaeba31d7e86365920f98eefa816d7c5951be3e7385c0a3ed", // 10: releases
  "d6745a07548ffdbf4d9a403696d78861de0771365f91c66625e8cfcd0c11dfe9", // 11: releases_active_task_idx
  "dc01d7bc518cde13d5240a3552eea661e44bdd6956b02760d4ed327a59d60460", // 12: releases_task_idx
  "850eaf13258e637b5facb8688dd34c0f15c795a57b342238e825080938756ae4", // 13: delegations round
  "ff5b54f60d863708b5ef3e289bb544141251e0d76fbeeb1c5d9f0d99e79d68d6", // 14: delegations explicit_route
  "db8df86c48925e8caf8e2bee3de2abb8d9deb23bbfe225af24dec40246a151f5", // 15: releases publish_branch
  "adcf395d25b6a75cc548c5e7395703b3769e0114f427f4acfb228d1bdc711686", // 16: delegations result_notified_at
  "bda35d06c52895542e9509656a2a5dc18496564f96744a8367a9424a3048b2d4", // 17: delegations result_notified_at UPDATE
  "7ee35064399f8df9b32b283ac48b4543d9f001b268e286a105a5819c6e0679b4", // 18: janitor_items
  "15f2f4c9282baa4562e508299c4affd20649c6fcc4441c9a8d5c09a16903402d", // 19: releases pipeline_shas
  "ec249522c7201ecfde4a36421ce4e006dc91e9930415979df98d98659e2e34b0", // 20: janitor_items tip_sha
  "b4ca49dd9436996e9f9f98077b3a26d9841cecd1427280188a3d2457780ada6e", // 21: releases settings_project_id
  "e2d6f4a41a45c7a1f95f1c4b61799836fb9cf1d6de08bf369a9c7d1dc9771630", // 22: delegations no_code
  "67c2df9e79e7971789a2c3d953b3e1d026e1fce7983a369b4cbfab07c855ea36", // 23: janitor_rescues
  "42d5bc4bc02e4d40f055961c04a1f01f6065e94b9df2a4105aa85b16e15b6b31", // 24: releases notified_at
  "0a2ed5096b77e87e678cde71d9e4b7af8e3671ea3fcfc2232e29e46523ea66d7", // 25: releases repo_root
  "ea291e7446ba07565b1f1d6a8c2f8a790d3fa15803ee9a3cc02aff87fd6d7c6b", // 26: releases pr_state
  "d7ec7f9b056d6490d0c9939918bc7bdbb1d18da8423c3b7278a1c526253887a5", // 27: releases pr_checked_at
  "60df4e20bbf4067ec2a2df1abe994161b363089d3a59307f002f5c7da1ffe13e", // 28: releases pr_closed_at
  "c56c173f2b9448c90f3358a9a6647ca4f860533e4e0c7afaef1f070e4794ab0a", // 29: releases pr_stale_notified
  "b32ee5e42228b383e793dd89341075b96a422c5403887c113ecfecb3062160b3", // 30: releases pr_error_count
  "edb64b6bfc970aaafa78db0d7304c8c42c543de37787a0513d7013da2fff8893", // 31: delegations verdict_nudged_at
  "f0c9672b46c9695c711a1ef5f0cfa43539e72d2262f28562536a716bd8957a11", // 32: delegations verdict_nudge_seq
  "133923ac3c62dab48c27e50f65d4e208397ce157d45bf75b250d7ba88cad0c7f", // 33: releases notified_at UPDATE
  "430b66d6fe1af0051a2746aa8862c77f39020c9a2d2492e435c06e599957eeb1", // 34: releases pr_state UPDATE
  "c4ef801b459772c6909b59e156548c2875c58806fea825b1f9e7e862ca0284dd", // 35: releases notice_text
  "a5ecac82f903382cb7552b491bedbe080b5b821179617773780bb0d52651ff3f", // 36: releases notice_kind
  "74f539b51f85a27ca92a5cefaf2ba2db9cac996616d17690205206ef96c219ae", // 37: command_runs
  "3e57a121a236b2c4c8bc3214fbe6a2af7de2786b66aba6560cbf00f8aab73aa8", // 38: command_runs_status
  "083502331e894a0bbf2cbe9ae63fd73de456877f5f9a04a7e0f542e8c544fb37", // 39: command_runs_group
  "25b664d4a18ec9ae83520969915aabb61aa6584f774aee715a860510434fe149", // 40: releases pr_merge_sha
  "0ead389cef034fabbf71a4dcd8a71a8c97d678572b5ec75dc4e536a2852ff8bb", // 41: events
  "ba43965f6a1929e45f6269b214f68d3f44939d7a5d6689eeee87715754a03e7b", // 42: delegations verdict_event_at
  "8ba7403654be41b56c94b56b8a24d6ea0ecf739a78587934402883d1722f6b2d", // 43: command_runs notify_on_fail
  "2f5495ac30eee7a497f28438ae48c73439e32aabfcc7d93d9ea4bcc55efe4fa4", // 44: helpers
  "ee11e72cb8a455e06e151a19428705a60d4edca1bb2511b64fe10d36dbb102e2", // 45: helpers_thread_idx
  "dceeb2299abdf1a980f7ead1ad74e585c433023cb94eaa1fe462ea61ddc7ecb5", // 46: helpers_caller_idx
  "7e67bbaf2b9e279c99c978fef90cfa44f9c4649bdd520d4f4d162d29b4054490", // 47: helpers_delegation_idx
  "b370c36e89447775571bc5fa9827824938dcf46c4c35bcd4f060edd6692b4ac0", // 48: thread_facts
  "fa7fe5201923080a69a675803e8e3d5e69b3c7914d9ac1eb5f512188499a0b42", // 49: DELETE FROM pending_roles
  "560a3e16d0e2b24bd32aa6e4b54d9f5f3a48b600c8eca8cc12368ffc3dc61d72", // 50: migration-r33
  "414327bf939a4b1eee75f02883a35e1fe2f13be8f33bea036039f76c515befb8", // 51: helpers archived_at
  "1e5d55759fec361d4329a7724e60feed21ef38c2f7845db7174ce6b3314845b0", // 52: thread_roles_owner (PLUG-283 fix)
  "1fbab8797d97860cce32cf6e0902200eabcc69bb0522ea70d91adcb110e16c3e", // 53: queued_at
  "16d38186e522513d01981bd9fb2d3265de10f481022dabea0f1de5e0bb308f82", // 54: attach
];

test("§5.6 (r34.1): migration backfills finished_at for terminal rows, adds last_activity_at, wipes coordinator_watchdog_state", () => {
  const db = new Database(":memory:");
  const r341 = MIGRATIONS.findIndex((m) =>
    m.includes("ADD COLUMN finished_at"),
  );
  assert.ok(r341 > 0, "r34.1 migration found");
  for (const m of MIGRATIONS.slice(0, r341)) db.exec(m);
  const ins = db.prepare(
    `INSERT INTO delegations (
      task_key, coordinator_thread_id, level, route, preset, provider,
      status, created_at, updated_at
    ) VALUES (?, 'thr_c', 'simple', 'simple', 'simple', 'p', ?, 1, ?)`,
  );
  ins.run("PLUG-1", "done", 200);
  ins.run("PLUG-2", "running", 300);
  db.prepare(
    `INSERT INTO coordinator_watchdog_state (
      coordinator_thread_id, idle_since, nudge_count, last_nudge_at,
      escalated_at, updated_at
    ) VALUES ('thr_c', 1, 2, 3, 4, 5)`,
  ).run();
  db.exec(MIGRATIONS[r341]!);
  const done = db
    .prepare(`SELECT finished_at f FROM delegations WHERE task_key = 'PLUG-1'`)
    .get() as { f: number | null };
  assert.equal(
    done.f,
    200,
    "terminal rows get finished_at = updated_at — staying out of the watchdog epoch",
  );
  const running = db
    .prepare(`SELECT finished_at f FROM delegations WHERE task_key = 'PLUG-2'`)
    .get() as { f: number | null };
  assert.equal(running.f, null, "live rows keep finished_at NULL");
  const cols = (db
    .prepare(`PRAGMA table_info(coordinator_watchdog_state)`)
    .all() as { name: string }[]).map((c) => c.name);
  assert.ok(
    cols.includes("last_activity_at"),
    "last_activity_at added (DEFAULT 0)",
  );
  const left = db
    .prepare(`SELECT COUNT(*) c FROM coordinator_watchdog_state`)
    .get() as { c: number };
  assert.equal(left.c, 0, "DELETE FROM coordinator_watchdog_state ran");
});

test("migrations 0..54 immutable SHA-256 hash guard (anti-shift, PLUG-283)", () => {
  assert.ok(
    MIGRATIONS.length >= EXPECTED_MIGRATION_HASHES_0_54.length,
    `MIGRATIONS has ${MIGRATIONS.length} entries, expected at least ${EXPECTED_MIGRATION_HASHES_0_54.length}`,
  );
  for (let i = 0; i < EXPECTED_MIGRATION_HASHES_0_54.length; i++) {
    const actualHash = createHash("sha256").update(MIGRATIONS[i]!).digest("hex");
    assert.equal(
      actualHash,
      EXPECTED_MIGRATION_HASHES_0_54[i],
      `MIGRATIONS[${i}] SHA-256 changed or shifted! Expected ${EXPECTED_MIGRATION_HASHES_0_54[i]}, got ${actualHash}.\nStatement: ${MIGRATIONS[i]}`,
    );
  }
  assert.match(
    MIGRATIONS[52]!,
    /thread_roles_owner/,
    "migration 52 must be thread_roles_owner",
  );
  assert.match(
    MIGRATIONS[53]!,
    /queued_at/,
    "migration 53 must be queued_at",
  );
  assert.match(
    MIGRATIONS[54]!,
    /attach/,
    "migration 54 must be attach",
  );
});

test("§32.6 (r34.9, PLUG-400): task_queue rebuild migration preserves rows and admits level = 'high'", () => {
  const db = new Database(":memory:");
  const migIdx = MIGRATIONS.findIndex((m) =>
    m.includes("task_queue_new") && m.includes("'high'"),
  );
  assert.ok(migIdx > 0, "PLUG-400 rebuild migration found");
  // Run all migrations before the rebuild
  for (const m of MIGRATIONS.slice(0, migIdx)) db.exec(m);

  // Insert rows with all old valid levels
  const oldLevels = [
    "complex",
    "medium",
    "simple",
    "spec",
    "research",
    "architect",
  ];
  const ins = db.prepare(
    `INSERT INTO task_queue (
      task_key, project_id, coordinator_thread_id, route, level, node,
      status, priority, created_at, updated_at, entered_at
    ) VALUES (?, 'proj_test', 'thr_coord', 'feature', ?, 'start', 'queued', 100, 1000, 1000, 1000)`,
  );
  for (const lvl of oldLevels) {
    ins.run(`TASK-${lvl.toUpperCase()}`, lvl);
  }

  // Before migration: level = 'high' fails CHECK constraint
  assert.throws(
    () => ins.run("TASK-HIGH", "high"),
    /CHECK constraint failed/,
    "old schema must reject high",
  );

  // Run the rebuild migration
  db.exec(MIGRATIONS[migIdx]!);

  // All old rows preserved
  const rows = db
    .prepare("SELECT task_key, level FROM task_queue ORDER BY task_key")
    .all() as { task_key: string; level: string }[];
  assert.equal(rows.length, oldLevels.length);
  for (const lvl of oldLevels) {
    const found = rows.find((r) => r.task_key === `TASK-${lvl.toUpperCase()}`);
    assert.ok(found, `task for level ${lvl} preserved`);
    assert.equal(found.level, lvl);
  }

  // After migration: level = 'high' succeeds
  ins.run("TASK-HIGH", "high");
  const highRow = db
    .prepare("SELECT task_key, level FROM task_queue WHERE task_key = 'TASK-HIGH'")
    .get() as { task_key: string; level: string };
  assert.ok(highRow);
  assert.equal(highRow.level, "high");

  // Invalid level still rejected
  assert.throws(
    () => ins.run("TASK-BAD", "invalid_level"),
    /CHECK constraint failed/,
    "invalid level must still be rejected by CHECK",
  );

  // Idempotency: running migration a second time succeeds and preserves data
  db.exec(MIGRATIONS[migIdx]!);
  const countAfter = db
    .prepare("SELECT COUNT(*) c FROM task_queue")
    .get() as { c: number };
  assert.equal(countAfter.c, oldLevels.length + 1);
});

test("§7 coordinator_worktrees: schema + live/env uniqueness (PLUG-392)", () => {
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  const columns = (db
    .prepare(`PRAGMA table_info(coordinator_worktrees)`)
    .all() as { name: string }[]).map((c) => c.name);
  assert.deepEqual(columns.sort(), [
    "base_sha",
    "branch",
    "coordinator_thread_id",
    "created_at",
    "decision_generation",
    "env_id",
    "host_id",
    "id",
    "project_id",
    "reason",
    "repo_root",
    "state",
    "tip_sha",
    "updated_at",
    "worktree_path",
  ]);
  const indexes = (db
    .prepare(`PRAGMA index_list(coordinator_worktrees)`)
    .all() as { name: string }[]).map((i) => i.name);
  assert.ok(indexes.includes("coordinator_worktrees_live_idx"));
  assert.ok(indexes.includes("coordinator_worktrees_env_idx"));
  assert.ok(indexes.includes("coordinator_worktrees_branch_idx"));
});

test("PLUG-448 / ADR-0049: audit chain columns exist and backfill root/leaf", () => {
  const db = new Database(":memory:");
  for (const m of MIGRATIONS) db.exec(m);
  const cols = (db
    .prepare(`PRAGMA table_info(releases)`)
    .all() as { name: string }[]).map((c) => c.name);
  for (const col of [
    "audit_root_delegation_id",
    "audit_packet_path",
    "audit_head_sha",
    "terminal_at",
  ]) {
    assert.ok(cols.includes(col), `missing releases column ${col}`);
  }

  // Backfill logic: root chain A→B→C, release pointing at the ROOT (the
  // pre-migration shape) — the leaf migration must land on C.
  const store = new DelegationStore(db);
  const a = store.insert({
    taskKey: "PLUG-9",
    coordinatorThreadId: "thr_c",
    level: "release-audit",
    route: "ra",
    preset: "ra",
    provider: "p",
  });
  store.setStatus(a.id, "quota");
  const b = store.reissue(a.id, { route: "ra", preset: "ra", provider: "p" });
  // No auditing release yet — PLUG-448 guard refuses; bypass with raw SQL
  // to shape the chain the backfill must repair.
  db.prepare(`UPDATE delegations SET status='reissued' WHERE id=?`).run(a.id);
  const bId = b?.id ?? Number(
    db.prepare(`INSERT INTO delegations (task_key, coordinator_thread_id, level, route, preset, provider, status, reissue_of, created_at, updated_at)
      VALUES ('PLUG-9','thr_c','release-audit','ra','ra','p','reissued',?,1,1)`).run(a.id).lastInsertRowid,
  );
  const cId = Number(
    db.prepare(`INSERT INTO delegations (task_key, coordinator_thread_id, level, route, preset, provider, status, reissue_of, created_at, updated_at)
      VALUES ('PLUG-9','thr_c','release-audit','ra','ra','p','running',?,1,1)`).run(bId).lastInsertRowid,
  );
  db.prepare(
    `INSERT INTO releases (task_key, project_id, coordinator_thread_id, repo_path, branch, target_action, target_branch, status, audit_delegation_id, created_at, updated_at)
     VALUES ('PLUG-9','proj','thr_c','/r','br','push','main','auditing',?,1,1)`,
  ).run(a.id);
  // Re-run the two backfill migrations (last-but-one CTE pair before terminal_at).
  const rootCte = MIGRATIONS.find((m) => m.includes("WITH RECURSIVE up"));
  const leafCte = MIGRATIONS.find((m) => m.includes("WITH RECURSIVE down"));
  assert.ok(rootCte && leafCte, "backfill migrations present");
  db.exec(rootCte!);
  db.exec(leafCte!);
  const rel = db.prepare(`SELECT * FROM releases WHERE task_key='PLUG-9'`).get() as {
    audit_delegation_id: number;
    audit_root_delegation_id: number;
  };
  assert.equal(rel.audit_root_delegation_id, a.id, "root is the chain start");
  assert.equal(rel.audit_delegation_id, cId, "leaf is the chain end");
});

test("Zero-Leak §3.2 п.1 (PLUG-460): route_holds is rebuilt with scope; legacy sandbox rows move to `sandbox`", () => {
  const db = new Database(":memory:");
  const idx = MIGRATIONS.findIndex((m) => m.includes("route_holds_scoped"));
  assert.ok(idx > 0, "the scope migration is appended");
  // 74 in main; later migrations (PLUG-433 keepalive_state = 75) append after it.
  assert.equal(idx, 74, "recorded as migration 74");
  for (const m of MIGRATIONS.slice(0, idx)) db.exec(m);
  const until = Date.now() + 60_000;
  db.prepare(`INSERT INTO route_holds (quota_group, until, reason) VALUES (?, ?, ?)`)
    .run("pub", until, "sandbox-unavailable: unprivileged userns restricted");
  db.prepare(`INSERT INTO route_holds (quota_group, until, reason) VALUES (?, ?, ?)`)
    .run("zen", until, "quota: daily");
  db.exec(MIGRATIONS[idx]!);
  const rows = db.prepare(`SELECT quota_group, scope, until, reason FROM route_holds ORDER BY quota_group`).all();
  assert.deepEqual(rows, [
    { quota_group: "pub", scope: "sandbox", until, reason: "sandbox-unavailable: unprivileged userns restricted" },
    { quota_group: "zen", scope: "quota", until, reason: "quota: daily" },
  ]);
  // The store speaks the current schema (PLUG-591 adds columns later on).
  for (const m of MIGRATIONS.slice(idx + 1)) db.exec(m);
  const store = new DelegationStore(db);
  // One key, two independent scopes (composite primary key).
  store.hold("pub", until + 1, "quota: weekly");
  assert.equal(store.listHolds(Date.now()).filter((h) => h.quota_group === "pub").length, 2);
  assert.equal(store.getHold("pub", Date.now(), "sandbox")?.until, until);
});

/**
 * PLUG-433 (review #4881 blocker 1): `main` recorded MIGRATIONS[0..74]
 * (74 = Zero-Leak `route_holds` scope, PLUG-460). The keepalive table is
 * appended as 75 — a database migrated on `main` must upgrade without the
 * SDK's "migration N does not match the recorded statement" abort.
 */
const MAIN_MIGRATION_HASHES_55_74: readonly string[] = [
  "a5df83a6755037263de47c92dcbf5b70a8a9ee463962805a73686187937eb592", // 55
  "97848c5133d79ed30dc02a27f8ecf56be2a1c80cc92977d5f11ba678a776217a", // 56
  "f0f9dc9da206b7bed6ddf6733149821138f5499bccc63414f3f26f77de2fcda1", // 57
  "74ad9bb28de1c2639bf1bbbd3605051cfb027fc7e875a5e42e2b557bd9218552", // 58
  "0a8e32d8ba83471575dba32ba17ed246831c9052ed513cc7165f08fb8a8738b2", // 59
  "bdb5b295189d2733c1fb0d183bfeb02e707f3a84791950c20a8e17532723fa27", // 60
  "219f21f5228a0cc3bb60afd5e746f0fc8b729e6fbdabfe2ca04f1f0fef9391cc", // 61
  "f62bf5626f8eb4dc882603287ec742701df10d33da7a7b44b6abf701929739d5", // 62
  "d8ef91e44f502db4b9f0211f4e3d9717842b99a1702174b39414d0b0109ee5e0", // 63
  "8dd9693a7be88830ddb884fded1067d166839832539e8ed45d3fc1c1bac5079a", // 64
  "089dc78fb92c9bcf5078006b7fe4169bb6d57d7f82417bc0647e535612ec2e52", // 65
  "17980f616fad7ab2e25d2d87046d353164a7f9da7f2292d03eb23638c04468b0", // 66
  "110eb211568dead19c6ba0a3d20e28d523085d267235c16be33d6c6eefcb0b55", // 67
  "d7854c8fb29cf8a4693c7bdab02f10ba819111d891d0eba7d255c2f9f61a2500", // 68
  "82f6543157482f72b616320cb88e0fa32ee2087c632275bac32d395541e39660", // 69
  "490955795088b4ee41a82cfde1beebe2e8a414b80b154ba99edfce3318200616", // 70
  "b1dc77fac7c4b9c7ed1dff345b7ce7efdd04f3bbf670be1387b08b3b77f4587c", // 71
  "d22dc2454191f9e656fb468e188199b105b72485f552563531d76d7cbb7550b7", // 72
  "5a697216000a05086c7bdf66b707ea1fd485b2306c5aced1838dc4da64442174", // 73
  "ece83877a3ff235a3fd6f52b888403d9f070e0b4fb00170e665f4542b140f00b", // 74: route_holds scope (PLUG-460)
];

test("PLUG-433: a db that recorded main's 0–74 upgrades to keepalive_state (75) without a hash mismatch", () => {
  const hash = (s: string) => createHash("sha256").update(s).digest("hex");
  const mainList = MIGRATIONS.slice(0, 75);
  for (let i = 0; i < EXPECTED_MIGRATION_HASHES_0_54.length; i++) {
    assert.equal(hash(mainList[i]!), EXPECTED_MIGRATION_HASHES_0_54[i], `MIGRATIONS[${i}] differs from main`);
  }
  MAIN_MIGRATION_HASHES_55_74.forEach((h, k) => {
    assert.equal(hash(mainList[55 + k]!), h, `MIGRATIONS[${55 + k}] differs from main`);
  });
  assert.match(MIGRATIONS[74]!, /route_holds_scoped/, "migration 74 stays route_holds scope");
  assert.match(MIGRATIONS[75]!, /CREATE TABLE IF NOT EXISTS keepalive_state/, "keepalive_state is appended as 75");

  const db = new Database(":memory:");
  db.exec(`CREATE TABLE _bb_migrations (id INTEGER PRIMARY KEY, applied_at INTEGER, statement_hash TEXT)`);
  // Verbatim SDK runPluginStorageMigrations: recorded hashes must match,
  // unrecorded statements apply in order.
  const migrate = (statements: readonly string[]) => {
    const rows = db
      .prepare(`SELECT id, statement_hash FROM _bb_migrations ORDER BY id`)
      .all() as { id: number; statement_hash: string | null }[];
    const applied = new Map(rows.map((r) => [r.id, r.statement_hash]));
    statements.map(hash).forEach((sh, i) => {
      const rec = applied.get(i);
      if (rec != null && rec !== sh) throw new Error(`migration ${i} does not match the recorded statement`);
    });
    db.transaction(() => {
      statements.forEach((s, i) => {
        if (applied.has(i)) return;
        db.exec(s);
        db.prepare(`INSERT INTO _bb_migrations (id, applied_at, statement_hash) VALUES (?,?,?)`).run(i, Date.now(), hash(s));
      });
    })();
  };
  migrate(mainList);
  assert.equal(
    (db.prepare(`SELECT count(*) n FROM sqlite_master WHERE name = 'keepalive_state'`).get() as { n: number }).n,
    0,
  );
  assert.doesNotThrow(() => migrate([...MIGRATIONS]));
  const recorded = db.prepare(`SELECT count(*) n FROM _bb_migrations`).get() as { n: number };
  assert.equal(recorded.n, MIGRATIONS.length);
  const cols = (db.prepare(`PRAGMA table_info(keepalive_state)`).all() as { name: string }[]).map((c) => c.name);
  assert.ok(cols.includes("profile_key") && cols.includes("mode"), "keepalive_state created");
});

test("§15.2 (PLUG-474): janitor_branch_pending migration is appended at the tail", () => {
  const db = new Database(":memory:");
  const idx = MIGRATIONS.findIndex((m) =>
    m.includes("CREATE TABLE IF NOT EXISTS janitor_branch_pending"),
  );
  assert.equal(idx, 76, "janitor_branch_pending follows keepalive_state as migration 76");
  for (const m of MIGRATIONS) db.exec(m);
  const cols = (
    db.prepare(`PRAGMA table_info(janitor_branch_pending)`).all() as {
      name: string;
    }[]
  ).map((c) => c.name);
  assert.ok(cols.includes("repo_common_dir"));
  assert.ok(cols.includes("cover_refs"));
  const indexes = (
    db.prepare(`PRAGMA index_list(janitor_branch_pending)`).all() as {
      name: string;
    }[]
  ).map((i) => i.name);
  assert.ok(indexes.includes("janitor_branch_pending_active_idx"));
});

test("§36.9 (PLUG-509): keepalive_state.last_human_turn_at migration is appended at index 77", () => {
  const db = new Database(":memory:");
  const idx = MIGRATIONS.findIndex((m) =>
    m.includes("ALTER TABLE keepalive_state ADD COLUMN last_human_turn_at"),
  );
  assert.equal(idx, 77, "last_human_turn_at follows janitor_branch_pending as migration 77");
  for (const m of MIGRATIONS) db.exec(m);
  const cols = db.prepare(`PRAGMA table_info(keepalive_state)`).all() as Array<{
    name: string;
    type: string;
    dflt_value: string | null;
  }>;
  const col = cols.find((c) => c.name === "last_human_turn_at");
  assert.ok(col, "last_human_turn_at column exists on keepalive_state");
  assert.equal(col.type, "INTEGER");
});

test("§6.1 п.2 (PLUG-486): task_remote_epochs and delegations.remote_* migration is migration 78", () => {
  const db = new Database(":memory:");
  const idx = MIGRATIONS.findIndex((m) =>
    m.includes("CREATE TABLE IF NOT EXISTS task_remote_epochs"),
  );
  assert.equal(idx, 78, "task_remote_epochs follows last_human_turn_at as migration 78");
  for (const m of MIGRATIONS) db.exec(m);
  const epochCols = (
    db.prepare(`PRAGMA table_info(task_remote_epochs)`).all() as { name: string }[]
  ).map((c) => c.name);
  assert.ok(epochCols.includes("task_key"));
  assert.ok(epochCols.includes("active_epoch"));
  assert.ok(epochCols.includes("promoting_sha"));
  assert.ok(epochCols.includes("promoted_branch"));
  const delCols = (
    db.prepare(`PRAGMA table_info(delegations)`).all() as { name: string }[]
  ).map((c) => c.name);
  for (const col of [
    "remote_host_id",
    "remote_node_id",
    "remote_epoch",
    "remote_workspace_path",
    "remote_base_sha",
    "remote_last_pulled_sha",
    "remote_boot_id",
  ]) {
    assert.ok(delCols.includes(col), `missing column delegations.${col}`);
  }
});

test("§8.1 (PLUG-487): remote_cleanup_queue migration is appended at index 79 with 13 columns, unique index and clean upgrade from 0..78", () => {
  const db = new Database(":memory:");
  const idx = MIGRATIONS.findIndex((m) =>
    m.includes("CREATE TABLE IF NOT EXISTS remote_cleanup_queue"),
  );
  assert.equal(idx, 79, "remote_cleanup_queue follows task_remote_epochs as migration 79");

  // Upgrade path from 0..78 -> 0..79
  for (let i = 0; i < idx; i++) db.exec(MIGRATIONS[i]!);
  db.exec(MIGRATIONS[idx]!);

  const cols = (
    db.prepare(`PRAGMA table_info(remote_cleanup_queue)`).all() as { name: string }[]
  ).map((c) => c.name);
  assert.deepEqual(cols, [
    "id",
    "host_id",
    "node_id",
    "repo_key",
    "delegation_id",
    "epoch",
    "worktree_path",
    "branch",
    "cache_root",
    "attempts",
    "last_error",
    "next_retry_at",
    "created_at",
  ]);
  const indexes = (
    db.prepare(`PRAGMA index_list(remote_cleanup_queue)`).all() as Array<{
      name: string;
      unique: number;
    }>
  );
  const uniq = indexes.find((i) => i.name === "remote_cleanup_queue_unique_idx");
  assert.ok(uniq && uniq.unique === 1, "unique index remote_cleanup_queue_unique_idx exists");
  const due = indexes.find((i) => i.name === "remote_cleanup_queue_due_idx");
  assert.ok(due, "due index remote_cleanup_queue_due_idx exists");
});


test("PLUG-523 (C1) thread facts backfill aggregates non-null projects and excludes ambiguous or delegated roots", () => {
  const db = new Database(":memory:");
  for (const migration of MIGRATIONS.slice(0, 80)) db.exec(migration);
  const store = new DelegationStore(db);
  const worktrees = new CoordinatorWorktreeStore(db);
  for (const id of ["root", "old", "ambiguous", "worker"]) {
    store.setThreadRole(id, "orchestrator", id === "worker" ? "delegate" : "owner");
    worktrees.register({ coordinatorThreadId: id, projectId: "project-a", envId: id }, 10);
  }
  // Raw rows of the schema at migration 79: `keepAliveUpsert` writes the
  // later columns (PLUG-564 §36.9) that do not exist yet here.
  const keepAliveRow = db.prepare("INSERT INTO keepalive_state (thread_id, role, project_id, updated_at) VALUES (?, ?, ?, ?)");
  keepAliveRow.run("root", "orchestrator", null, 10);
  keepAliveRow.run("ambiguous", "orchestrator", "project-b", 10);
  store.setThreadRole("architect", "architect", "hook");
  keepAliveRow.run("architect", "architect", "project-b", 10);
  db.prepare("INSERT INTO thread_facts (thread_id, created_at) VALUES (?, ?)").run("old", 9);
  db.exec(MIGRATIONS[80]!);
  assert.deepEqual(store.threadFacts("root"), { projectId: "project-a", parentThreadId: null });
  assert.equal(store.threadCreatedAt("root"), 0);
  assert.deepEqual(store.threadFacts("architect"), { projectId: "project-b", parentThreadId: null });
  assert.equal(store.threadFacts("ambiguous"), undefined);
  assert.equal(store.threadFacts("worker"), undefined);
  assert.equal(store.threadCreatedAt("old"), 9);
  assert.equal(store.threadFacts("old")?.projectId, "project-a");
  store.noteThreadSeen("root", 33, "project-c", "parent");
  store.noteThreadSeen("root", undefined, "project-d", null);
  assert.equal(store.threadCreatedAt("root"), 33);
  assert.deepEqual(store.threadFacts("root"), { projectId: "project-d", parentThreadId: null });
  store.noteThreadSeen("new", undefined, "project-a", "parent");
  assert.equal(store.threadCreatedAt("new"), 0);
  assert.deepEqual(store.threadFacts("new"), { projectId: "project-a", parentThreadId: "parent" });
  db.close();
});

test("PLUG-537 (A1) migration 81 adds delegations_task_id_idx and delegations_level_status_idx and query plans use them", () => {
  assert.ok(MIGRATIONS.length - 1 >= 81, "migration 81 exists");
  assert.match(
    MIGRATIONS[81]!,
    /CREATE INDEX IF NOT EXISTS delegations_task_id_idx ON delegations\(task_key, id DESC\)/,
    "migration 81 creates delegations_task_id_idx",
  );
  assert.match(
    MIGRATIONS[81]!,
    /CREATE INDEX IF NOT EXISTS delegations_level_status_idx ON delegations\(level, status\)/,
    "migration 81 creates delegations_level_status_idx",
  );

  // Clean upgrade from 0..80 with existing rows in delegations, plus idempotent re-run
  const db = new Database(":memory:");
  for (let i = 0; i < 81; i++) db.exec(MIGRATIONS[i]!);
  const store = new DelegationStore(db);
  for (let i = 0; i < 10; i++) {
    const row = store.insert({
      taskKey: `TASK-${i}`,
      coordinatorThreadId: "thr_c",
      level: i % 2 === 0 ? "release-audit" : "simple",
      route: "r",
      preset: "p",
      provider: "p",
    });
    store.setStatus(row.id, "done");
  }
  db.exec(MIGRATIONS[81]!);
  // Second application is a no-op (IF NOT EXISTS)
  db.exec(MIGRATIONS[81]!);

  const indexes = db
    .prepare(`PRAGMA index_list(delegations)`)
    .all() as Array<{ name: string; unique: number }>;
  const taskIdIdx = indexes.find((i) => i.name === "delegations_task_id_idx");
  const levelStatusIdx = indexes.find((i) => i.name === "delegations_level_status_idx");
  assert.ok(taskIdIdx && taskIdIdx.unique === 0, "delegations_task_id_idx exists and is non-unique");
  assert.ok(levelStatusIdx && levelStatusIdx.unique === 0, "delegations_level_status_idx exists and is non-unique");

  const taskPlan = (
    db
      .prepare(`EXPLAIN QUERY PLAN SELECT * FROM delegations WHERE task_key = ? ORDER BY id DESC`)
      .all("TASK-1") as Array<{ detail: string }>
  )
    .map((r) => r.detail)
    .join(" | ");
  assert.match(taskPlan, /delegations_task_id_idx/, `expected delegations_task_id_idx in plan: ${taskPlan}`);
  assert.doesNotMatch(taskPlan, /SCAN delegations/, `unexpected full scan in plan: ${taskPlan}`);
  assert.doesNotMatch(taskPlan, /USE TEMP B-TREE/, `unexpected temp B-tree in plan: ${taskPlan}`);

  const levelPlan = (
    db
      .prepare(
        `EXPLAIN QUERY PLAN SELECT COUNT(*) AS n FROM delegations WHERE level = ? AND status IN ('dispatching','running')`,
      )
      .all("release-audit") as Array<{ detail: string }>
  )
    .map((r) => r.detail)
    .join(" | ");
  assert.match(
    levelPlan,
    /delegations_level_status_idx/,
    `expected delegations_level_status_idx in activeCountByLevel plan: ${levelPlan}`,
  );

  db.close();
});

test("PLUG-539 (CR1) migration 82 adds the role pack tables and eight columns, keeping existing rows", () => {
  assert.ok(MIGRATIONS.length - 1 >= 82, "migration 82 exists");
  const db = new Database(":memory:");
  for (const m of MIGRATIONS.slice(0, 82)) db.exec(m);
  db.prepare(
    `INSERT INTO delegations (task_key, coordinator_thread_id, level, route, preset, provider, status, created_at, updated_at)
     VALUES ('TST-1', 'thr_coord', 'simple', 'r', 'p', 'claude-code', 'running', 1, 1)`,
  ).run();
  db.prepare("INSERT INTO thread_roles (thread_id, role, source, decided_at) VALUES ('thr_a', 'executor', 'hook', 1)").run();
  db.prepare("INSERT INTO pending_roles (project_id, role, updated_at) VALUES ('proj_a', 'executor', 1)").run();
  db.exec(MIGRATIONS[82]!);
  const cols = (table: string) =>
    (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name);
  for (const c of ["role_pack", "role_pack_rev"]) assert.ok(cols("thread_roles").includes(c), c);
  assert.ok(cols("pending_roles").includes("role_pack"));
  for (const c of ["role_pack", "role_pack_rev", "role_pack_base_sha", "role_pack_target_url", "role_pack_target_branch"]) {
    assert.ok(cols("delegations").includes(c), c);
  }
  for (const table of ["role_pack_revisions", "role_packs", "role_pack_files"]) {
    assert.ok(cols(table).length > 0, table);
  }
  const idx = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'role_pack_revisions_content_idx'").get();
  assert.ok(idx, "unique content index");
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM delegations").get() as { n: number }).n, 1);
  const role = db.prepare("SELECT role, role_pack, role_pack_rev FROM thread_roles WHERE thread_id = 'thr_a'").get();
  assert.deepEqual({ ...(role as object) }, { role: "executor", role_pack: null, role_pack_rev: null });
  const store = new DelegationStore(db);
  assert.equal(store.pendingRole("proj_a"), "executor");
  db.close();
});

test("PLUG-552 migration 83 adds helpers.first_response_at and stamps running helpers with read journals", () => {
  assert.match(MIGRATIONS[83] ?? "", /^ALTER TABLE helpers ADD COLUMN first_response_at INTEGER;/);
  const db = new Database(":memory:");
  for (const m of MIGRATIONS.slice(0, 83)) db.exec(m);
  const insert = db.prepare(
    `INSERT INTO helpers (caller_thread_id, coordinator_thread_id, thread_id,
       preset, status, turn_started_at, last_seq, created_at, updated_at)
     VALUES ('thr_demo01', 'thr_demo01', ?, 'opus', ?, ?, ?, 10, 20)`,
  );
  insert.run("thr_demo02", "running", 500, 7);
  insert.run("thr_demo03", "running", null, 3);
  insert.run("thr_demo04", "running", 600, null);
  insert.run("thr_demo05", "done", null, 9);
  db.exec(MIGRATIONS[83]!);
  const cols = (db.prepare(`PRAGMA table_info(helpers)`).all() as Array<{ name: string }>).map((c) => c.name);
  assert.ok(cols.includes("first_response_at"), "helpers.first_response_at added");
  const rows = db
    .prepare(`SELECT thread_id, first_response_at FROM helpers ORDER BY id`)
    .all() as Array<{ thread_id: string; first_response_at: number | null }>;
  assert.deepEqual(rows, [
    { thread_id: "thr_demo02", first_response_at: 500 },
    { thread_id: "thr_demo03", first_response_at: 20 },
    { thread_id: "thr_demo04", first_response_at: null },
    { thread_id: "thr_demo05", first_response_at: null },
  ]);
  db.close();
});

test("PLUG-631 (§53.4) the tail migration adds coordinator_waits and leaves the epoch to the watchdog", () => {
  const probeIdx = MIGRATIONS.findIndex((m) => m.includes("ADD COLUMN probe_thread_id"));
  const idx = MIGRATIONS.findIndex((m) => m === COORDINATOR_WAITS_MIGRATION);
  assert.ok(idx > probeIdx, `coordinator_waits migration must follow probe migration (got ${idx} vs ${probeIdx})`);
  const db = new Database(":memory:");
  for (const m of MIGRATIONS.slice(0, idx)) db.exec(m);
  const now = Date.now();
  db.prepare(
    `INSERT INTO delegations (task_key, coordinator_thread_id, level, route, preset, provider, status, created_at, updated_at)
     VALUES ('DEMO-1', 'thr_demo_c1', 'simple', 'r', 'p', 'acp', 'done', ?, ?)`,
  ).run(now, now);
  for (const m of MIGRATIONS.slice(idx)) db.exec(m);
  const cols = (db.prepare(`PRAGMA table_info(coordinator_waits)`).all() as Array<{
    name: string; type: string; notnull: number; pk: number;
  }>).map((c) => [c.name, c.type, c.notnull, c.pk]);
  assert.deepEqual(cols, [
    ["task_key", "TEXT", 0, 1],
    ["coordinator_thread_id", "TEXT", 1, 0],
    ["delegation_id", "INTEGER", 1, 0],
    ["reason", "TEXT", 1, 0],
    ["set_at", "INTEGER", 1, 0],
  ]);
  const store = new DelegationStore(db);
  assert.equal(store.stepGuardSince(), null, "written by createWatchdog, not by SQL");
  assert.equal(store.delegationsByTask("DEMO-1").length, 1);
  const wait = { reason: "ждём", set_at: now, delegation_id: 1, coordinator_thread_id: "thr_demo_c1" };
  store.setCoordinatorWait("demo-1", wait);
  store.setCoordinatorWait("DEMO-1", { ...wait, reason: "ждём другого" });
  assert.deepEqual(store.coordinatorWait("DEMO-1", 0), { ...wait, reason: "ждём другого" });
  db.close();
});

test("PLUG-629 (§54.5, R25): tail migration adds janitor_rescues.acked_at after coordinator_waits, preserving existing rows with NULL", () => {
  const waitsIdx = MIGRATIONS.findIndex((m) => m === COORDINATOR_WAITS_MIGRATION);
  const idx = MIGRATIONS.findIndex((m) =>
    m.includes("ALTER TABLE janitor_rescues ADD COLUMN acked_at INTEGER"),
  );
  assert.ok(waitsIdx > 0, "coordinator_waits migration present");
  assert.equal(idx, waitsIdx + 1, `acked_at migration must immediately follow coordinator_waits (got ${idx} vs ${waitsIdx})`);
  assert.equal(idx, MIGRATIONS.length - 1, "acked_at migration must be at the tail of MIGRATIONS");
  const db = new Database(":memory:");
  for (const m of MIGRATIONS.slice(0, idx)) db.exec(m);
  db.prepare(
    `INSERT INTO janitor_rescues (
      thread_id, ref, repo_root, reason, notified, error, created_at
    ) VALUES
      ('t-rescue-1', 'refs/orchestrator/rescue/t-rescue-1', '/repo/demo', 'заархивирован', 0, NULL, 1000),
      ('t-rescue-2', NULL, '/repo/demo', 'удалён', 1, 'rev-parse failed', 2000)`,
  ).run();
  db.exec(MIGRATIONS[idx]!);
  const cols = (
    db.prepare(`PRAGMA table_info(janitor_rescues)`).all() as Array<{ name: string }>
  ).map((c) => c.name);
  assert.ok(cols.includes("acked_at"), "janitor_rescues.acked_at column added");
  const rows = db
    .prepare(`SELECT thread_id, ref, notified, error, created_at, acked_at FROM janitor_rescues ORDER BY id`)
    .all() as Array<{
      thread_id: string;
      ref: string | null;
      notified: number;
      error: string | null;
      created_at: number;
      acked_at: number | null;
    }>;
  assert.deepEqual(rows, [
    {
      thread_id: "t-rescue-1",
      ref: "refs/orchestrator/rescue/t-rescue-1",
      notified: 0,
      error: null,
      created_at: 1000,
      acked_at: null,
    },
    {
      thread_id: "t-rescue-2",
      ref: null,
      notified: 1,
      error: "rev-parse failed",
      created_at: 2000,
      acked_at: null,
    },
  ]);
  db.close();
});

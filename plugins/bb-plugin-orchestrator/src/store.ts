/**
 * SQLite storage (spec §7): `delegations` and `route_holds`, additive-only
 * migrations applied through `bb.storage.migrate`. `pending_roles` and
 * `thread_roles` are added by the roles task (PLUG-141), after these.
 */
import type { Database } from "better-sqlite3";
import {
  dirname as dirnamePath,
  normalize as normalizePath,
  resolve as resolvePath,
  sep,
} from "node:path";
import { OrchestratorError, PLUGIN_DISPOSED_CODE } from "./errors.js";
import type { EventHookSetting } from "./events.js";
import { T_RU, type T } from "./i18n/index.js";
import type { WorkGraphMode } from "./workgraph-mode.js";
import {
  COORDINATOR_WAITS_MIGRATION,
  JANITOR_COMMIT_PROPS_MIGRATION,
  ROUTE_HOLDS_PROBE_MIGRATION,
  ROUTE_HOLDS_SCOPE_MIGRATION,
  type RouteHoldScope,
} from "./migrations.js";
import { attachReleaseRepoBinding, attachZeroLeakLaunch, parseDelegateAttach, withoutPresetSnapshot, withPresetSnapshot, type PresetSnapshot } from "./zero-leak-gate.js";

export const MIGRATIONS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS delegations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_key TEXT NOT NULL,
    task_id TEXT,
    coordinator_thread_id TEXT NOT NULL,
    thread_id TEXT,
    level TEXT NOT NULL,
    route TEXT NOT NULL,
    preset TEXT NOT NULL,
    provider TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN (
      'dispatching','running','done','failed','stalled','quota','reissued','cancelled'
    )),
    reissue_of INTEGER,
    turn_started_at INTEGER,
    first_response_at INTEGER,
    last_seq INTEGER,
    setup_errors TEXT NOT NULL DEFAULT '[]',
    last_approval_notified_at INTEGER,
    timeout_notified_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  // One active delegation per task: the DB-level guard against double dispatch.
  `CREATE UNIQUE INDEX IF NOT EXISTS delegations_active_task_idx
    ON delegations(task_key) WHERE status IN ('dispatching','running')`,
  `CREATE INDEX IF NOT EXISTS delegations_thread_idx ON delegations(thread_id)`,
  `CREATE INDEX IF NOT EXISTS delegations_coordinator_idx
    ON delegations(coordinator_thread_id, status)`,
  `CREATE TABLE IF NOT EXISTS route_holds (
    quota_group TEXT PRIMARY KEY,
    until INTEGER NOT NULL,
    reason TEXT NOT NULL DEFAULT ''
  )`,
  // §3: the fresh-dispatching executor marker is scoped to the thread's
  // bb project, so delegations record the coordinator's project.
  `ALTER TABLE delegations ADD COLUMN project_id TEXT`,
  // §5.3 `interrupted` outcome: how many times the watchdog already asked
  // the executor to resume after a non-manual interruption.
  `ALTER TABLE delegations ADD COLUMN resume_count INTEGER NOT NULL DEFAULT 0`,
  // §7 retry limit: consecutive failed retries of one reconcile action
  // (unconfirmed stop, reissue dispatch with an unknown outcome).
  `ALTER TABLE delegations ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0`,
  // §7/§13.2: the new-chat window's current role pick per project, and the
  // decided role per thread (source of truth for §3 and §13).
  `CREATE TABLE IF NOT EXISTS pending_roles (
    project_id TEXT PRIMARY KEY,
    role TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS thread_roles (
    thread_id TEXT PRIMARY KEY,
    role TEXT NOT NULL,
    decided_at INTEGER NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('hook','delegate'))
  )`,
  // orchestrator-release §2: one release pipeline run per task at a time;
  // published rows double as the step-7 «выложено в обход» reference.
  `CREATE TABLE IF NOT EXISTS releases (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_key TEXT NOT NULL,
    project_id TEXT NOT NULL,
    coordinator_thread_id TEXT NOT NULL,
    repo_path TEXT NOT NULL,
    branch TEXT NOT NULL,
    target_action TEXT NOT NULL CHECK (target_action IN ('push','pr')),
    target_branch TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN (
      'auditing','rejected','publishing','published','failed'
    )),
    head_sha TEXT,
    published_sha TEXT,
    remote_base_sha TEXT,
    audit_delegation_id INTEGER,
    no_docs_reason TEXT,
    kb_note TEXT,
    no_kb_reason TEXT,
    pr_url TEXT,
    error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS releases_active_task_idx
    ON releases(task_key) WHERE status IN ('auditing','publishing')`,
  `CREATE INDEX IF NOT EXISTS releases_task_idx ON releases(task_key)`,
  // §7 rev 23 (ADR-0024): rounds — every dispatch gets `round` and an
  // optional `continue_from`; `result_*` — the round's outcome read from
  // the executor's worktree at `done` (§4.1); `merge_*` — the §14 merge
  // step's record, filled by the merge task. One migration statement per
  // column (SQLite has no multi-column ALTER); exec'd as one migration.
  `ALTER TABLE delegations ADD COLUMN round INTEGER NOT NULL DEFAULT 1;
   ALTER TABLE delegations ADD COLUMN continue_from TEXT;
   ALTER TABLE delegations ADD COLUMN result_branch TEXT;
   ALTER TABLE delegations ADD COLUMN result_sha TEXT;
   ALTER TABLE delegations ADD COLUMN result_commits INTEGER;
   ALTER TABLE delegations ADD COLUMN result_dirty INTEGER;
   ALTER TABLE delegations ADD COLUMN result_env_id TEXT;
   ALTER TABLE delegations ADD COLUMN merge_status TEXT;
   ALTER TABLE delegations ADD COLUMN merged_into TEXT;
   ALTER TABLE delegations ADD COLUMN merged_sha TEXT;
   ALTER TABLE delegations ADD COLUMN merged_at INTEGER`,
  // §2.3 r24 (PLUG-182): the dispatch used an explicit `--route`/`--preset`
  // — its §5.4 reissue restarts the level chain from the beginning.
  `ALTER TABLE delegations ADD COLUMN explicit_route INTEGER NOT NULL DEFAULT 0`,
  // §16.6 (PLUG-191): with `threadIds` off the remote branch is a neutral
  // `release/<sha7>` recorded at the first release and reused by repeats
  // — one branch and one PR per task.
  `ALTER TABLE releases ADD COLUMN publish_branch TEXT`,
  // §7 rev 24/25: `result_notified_at`/`result_notice` — the §16.5 result
  // delivery's record (`plugin` when the plugin message went out, NULL
  // notice when the coordinator was already gone); `revived_count` —
  // §16.2, how often a finished delegation came back to `running`;
  // `last_response_at` — §16.5 `idleSeconds`, the newest response-event
  // time of the current turn. `plugin_meta` — key/value service state
  // (the post-compaction reminder's per-coordinator cursor).
  `ALTER TABLE delegations ADD COLUMN result_notified_at INTEGER;
   ALTER TABLE delegations ADD COLUMN result_notice TEXT;
   ALTER TABLE delegations ADD COLUMN revived_count INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE delegations ADD COLUMN last_response_at INTEGER;
   CREATE TABLE IF NOT EXISTS plugin_meta (
     key TEXT PRIMARY KEY,
     value TEXT NOT NULL
   )`,
  // §7 rev 25 rollout: delegations finished BEFORE the §16.5 delivery
  // columns existed already reached the coordinator through BB's own
  // parent notifications — they are marked `legacy` so the first
  // reconcile does not re-send every stale result (PLUG-184 B1). The
  // marker covers EVERY terminal status: it doubles as the rollout
  // last_seq-sync scope — only rows already terminal at the migration
  // may be force-advanced (PLUG-193 #4; a row closed after the rollout
  // keeps its live cursor for the §16.2 wake rule).
  `UPDATE delegations SET result_notified_at = CAST(strftime('%s','now') AS INTEGER) * 1000,
     result_notice = 'legacy'
   WHERE status IN ('done','cancelled','failed','stalled','quota','reissued')
     AND result_notified_at IS NULL`,
  // §15 janitor, one migration: the per-env ledger (`first_seen_at` is the
  // first run the copy was seen merged — «влита» state), the run log, and
  // a small key-value table (daily coordinator-notify watermark).
  `CREATE TABLE IF NOT EXISTS janitor_items (
    env_id TEXT PRIMARY KEY,
    project_id TEXT,
    thread_id TEXT,
    path TEXT,
    branch TEXT,
    state TEXT NOT NULL CHECK (state IN ('removed','kept','reported')),
    reason TEXT,
    size_kb INTEGER,
    first_seen_at INTEGER,
    last_checked_at INTEGER,
    removed_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS janitor_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    started_at INTEGER NOT NULL,
    finished_at INTEGER,
    removed INTEGER NOT NULL DEFAULT 0,
    kept INTEGER NOT NULL DEFAULT 0,
    freed_kb INTEGER NOT NULL DEFAULT 0,
    error TEXT
  );
  CREATE TABLE IF NOT EXISTS janitor_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,
  // §17.3 (ревью PLUG-210): `pipeline_shas` — JSON-массив SHA коммитов,
  // которые создал сам конвейер выкладки на публикуемой ветке (синк-
  // слияние, трейлер --no-docs). Гейт ревью не считает их чужими, в том
  // числе на повторном запуске после отказа.
  `ALTER TABLE releases ADD COLUMN pipeline_shas TEXT`,
  // §17.4 (ревью PLUG-218): `tip_sha` — вершина удаляемого (ветка —
  // её tip, копия — tip её ветки; HEAD копии уходит в журнал и
  // `run --json`). Восстановление ветки: `git branch <ветка> <sha>`,
  // пока gc не убрал объекты (ADR-0024 «Восстановимость»).
  `ALTER TABLE janitor_items ADD COLUMN tip_sha TEXT`,
  // orchestrator-release §6 (r8, PLUG-231): проект настройки выкладки,
  // определённый один раз на шаге 1 — шаги 6–7 и повторные заходы той же
  // выкладки берут его из записи и заново не ищут.
  `ALTER TABLE releases ADD COLUMN settings_project_id TEXT`,
  // §4.1 r28 (PLUG-237): «задача без кода» — делегирование, не требующее
  // коммитов. Наследуется перевыпуском (§5.4); новый delegate без флага
  // — снова обычная раздача.
  `ALTER TABLE delegations ADD COLUMN no_code INTEGER NOT NULL DEFAULT 0`,
  // §16.4 r29 (PLUG-240): журнал спасений — каждая попытка снимка
  // грязной копии (и сбой) строкой: тред, ref, корень репозитория,
  // причина, время и дошла ли строка координатору. `janitor report`
  // читает её, не обходя репозитории, — спасённое без адресата не
  // теряется.
  `CREATE TABLE IF NOT EXISTS janitor_rescues (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    thread_id TEXT NOT NULL,
    ref TEXT,
    repo_root TEXT,
    reason TEXT NOT NULL,
    notified INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    created_at INTEGER NOT NULL
  )`,
  // orchestrator-release §7 (r10): `notified_at` — итоговая строка п.1
  // отправлена (захват -1 до отправки, stale 2 мин); `repo_root` —
  // realpath основного каталога репозитория, идентичность цели п.0;
  // `pr_*` — слежение за PR п.3 (одна запись на pr_url, 72 ч,
  // счётчик сбоев gh). В delegations `verdict_*` — напоминание
  // ревьюеру/аудитору без вердикта (§17 r31).
  `ALTER TABLE releases ADD COLUMN notified_at INTEGER`,
  `ALTER TABLE releases ADD COLUMN repo_root TEXT`,
  `ALTER TABLE releases ADD COLUMN pr_state TEXT`,
  `ALTER TABLE releases ADD COLUMN pr_checked_at INTEGER`,
  `ALTER TABLE releases ADD COLUMN pr_closed_at INTEGER`,
  `ALTER TABLE releases ADD COLUMN pr_stale_notified INTEGER`,
  `ALTER TABLE releases ADD COLUMN pr_error_count INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE delegations ADD COLUMN verdict_nudged_at INTEGER`,
  `ALTER TABLE delegations ADD COLUMN verdict_nudge_seq INTEGER`,
  `UPDATE releases SET notified_at = CAST(strftime('%s','now') AS INTEGER)*1000
   WHERE status IN ('published','rejected','failed') AND notified_at IS NULL`,
  `UPDATE releases SET pr_state = 'legacy'
   WHERE pr_url IS NOT NULL AND pr_state IS NULL`,
  // orchestrator-release §2 п.5 (r10): итоговая строка собирается один
  // раз и хранится до доставки (`notice_text`, `notice_kind`) — повтор
  // такта только переотправляет сохранённый текст, работу п.2 и
  // пост-проверку заново не выполняет.
  `ALTER TABLE releases ADD COLUMN notice_text TEXT`,
  `ALTER TABLE releases ADD COLUMN notice_kind TEXT`,
  // orchestrator §18.2 (r32, PLUG-245): журнал запускаемых команд —
  // queued переживает рестарт, running сверяется по pid + proc_start,
  // живая группа убивается до пометки interrupted. argv/cwd/env/stdin
  // хранятся в строке, чтобы запись queued запускалась после рестарта
  // без перечитывания конфига.
  `CREATE TABLE command_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source TEXT NOT NULL,
    run_key TEXT NOT NULL UNIQUE,
    group_key TEXT,
    name TEXT NOT NULL,
    status TEXT NOT NULL,
    argv TEXT,
    cwd TEXT,
    env TEXT,
    stdin TEXT,
    timeout_sec INTEGER,
    pid INTEGER,
    pgid INTEGER,
    proc_start TEXT,
    exit_code INTEGER,
    output_tail TEXT,
    queued_at INTEGER,
    started_at INTEGER,
    finished_at INTEGER
  )`,
  `CREATE INDEX command_runs_status ON command_runs(status)`,
  `CREATE INDEX command_runs_group ON command_runs(group_key)`,
  // orchestrator-release §2 п.6 (r11): merge-коммит PR для строки «влит → sha7».
  `ALTER TABLE releases ADD COLUMN pr_merge_sha TEXT`,
  // orchestrator §18.5 (r32, PLUG-246): таблица событий — запись идёт в
  // той же транзакции, что и переход, и там же сопоставляется с хуками
  // (queued в command_runs); позже событие хукам не сопоставляется.
  // verdict_event_at — отметка «review.verdict уже порождён» (один раз
  // на делегирование). notify_on_fail — флаг хука на момент постановки.
  `CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,
    payload TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `ALTER TABLE delegations ADD COLUMN verdict_event_at INTEGER`,
  `ALTER TABLE command_runs ADD COLUMN notify_on_fail INTEGER NOT NULL DEFAULT 0`,
  // orchestrator §19.4 (r33, PLUG-267): helpers — plugin-created worker
  // threads. The r33 migration also wipes `pending_roles` (the pre-r33
  // window wrote `orchestrator` on open — indistinguishable from a user
  // pick) and stamps `migration-r33`, the §19.3.6 fallback cutoff.
  `CREATE TABLE IF NOT EXISTS helpers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    caller_thread_id TEXT NOT NULL,
    caller_delegation_id INTEGER,
    coordinator_thread_id TEXT NOT NULL,
    thread_id TEXT,
    project_id TEXT,
    preset TEXT NOT NULL,
    route TEXT,
    level TEXT,
    title TEXT,
    status TEXT NOT NULL CHECK (status IN (
      'dispatching','running','done','failed','stalled','quota','cancelled'
    )),
    resume_count INTEGER NOT NULL DEFAULT 0,
    turn_started_at INTEGER,
    last_seq INTEGER,
    notified_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS helpers_thread_idx ON helpers(thread_id)`,
  `CREATE INDEX IF NOT EXISTS helpers_caller_idx
    ON helpers(caller_thread_id, status)`,
  `CREATE INDEX IF NOT EXISTS helpers_delegation_idx
    ON helpers(caller_delegation_id)`,
  // §19.3.6: a configure-time age probe — the hook records every seen
  // thread's `createdAt` (the configure context carries none), so a
  // role-less thread is told "old" (pre-r33 → §3 fallback) from "new"
  // (the hook should have written a role → `none` + a journal warning).
  `CREATE TABLE IF NOT EXISTS thread_facts (
    thread_id TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL
  )`,
  `DELETE FROM pending_roles`,
  `INSERT OR REPLACE INTO plugin_meta (key, value)
   VALUES ('migration-r33',
     CAST(CAST(strftime('%s','now') AS INTEGER) * 1000 AS TEXT))`,
  // §19.6 (r33): the once-archived mark — the 24 h cleanup pass selects
  // terminal helpers without it instead of re-archiving every minute.
  `ALTER TABLE helpers ADD COLUMN archived_at INTEGER`,
  // §25 (r33.4, PLUG-283): the owner's in-window role pick writes
  // `thread_roles.source = 'owner'` — SQLite cannot widen a CHECK, so
  // the table is recreated; old rows move over untouched. Must stay at
  // index 52 — live DBs already recorded its statement hash.
  `CREATE TABLE thread_roles_owner (
    thread_id TEXT PRIMARY KEY,
    role TEXT NOT NULL,
    decided_at INTEGER NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('hook','delegate','owner'))
  );
  INSERT INTO thread_roles_owner (thread_id, role, decided_at, source)
    SELECT thread_id, role, decided_at, source FROM thread_roles;
  DROP TABLE thread_roles;
  ALTER TABLE thread_roles_owner RENAME TO thread_roles`,
  // §20.1 п.5 (r34.4): a busy `maxActive` route parks the delegation
  // `dispatching` with `queued_at` set — the watchdog retries in
  // `queued_at` order until `routeBusyWaitSeconds` runs out. `attach`
  // holds the dispatch's attach spec as JSON
  // (`{"paths":[…],"from":…}`) so a reissue lists the same paths.
  `ALTER TABLE delegations ADD COLUMN queued_at INTEGER`,
  `ALTER TABLE delegations ADD COLUMN attach TEXT`,
  // §24.2 (r33.5): staged executor results per plugin — the release
  // gate's record of in-review rounds whose UI commits a release would
  // silently revert (`ui_touched`/`ui_files` feed the unmerged-ui
  // refusal); `releases.dropped_unmerged_reason` carries the
  // `--force-drop-unmerged` reason.
  `CREATE TABLE IF NOT EXISTS plugin_staged_features (
    task_key TEXT PRIMARY KEY,
    project_id TEXT,
    plugin_name TEXT NOT NULL,
    branch_name TEXT,
    result_sha TEXT NOT NULL,
    ui_touched INTEGER NOT NULL DEFAULT 0,
    ui_files TEXT,
    status TEXT NOT NULL CHECK (status IN ('in_review', 'merged', 'dropped')),
    dropped_reason TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS plugin_staged_features_plugin_idx
    ON plugin_staged_features(plugin_name, status);
  ALTER TABLE releases ADD COLUMN dropped_unmerged_reason TEXT`,
  // §5.6 (r33.11): the coordinator watchdog's per-coordinator state —
  // survives a plugin restart so the idle countdown continues on real
  // time. `idle_since` anchors the CURRENT quiet epoch (NULL while the
  // coordinator is active or has running executors); `nudge_count` and
  // `escalated_at` persist across epochs until a productive action.
  `CREATE TABLE IF NOT EXISTS coordinator_watchdog_state (
    coordinator_thread_id TEXT PRIMARY KEY,
    idle_since INTEGER,
    nudge_count INTEGER NOT NULL DEFAULT 0,
    last_nudge_at INTEGER,
    escalated_at INTEGER,
    updated_at INTEGER NOT NULL
  )`,
  // §27.1 (r34, PLUG-309): task_queue and task_transitions for work graph
  `CREATE TABLE IF NOT EXISTS task_queue (
    task_key TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    coordinator_thread_id TEXT NOT NULL,
    route TEXT NOT NULL CHECK(route IN ('feature', 'fix', 'docs', 'simple', 'research')),
    level TEXT NOT NULL CHECK(level IN ('complex', 'medium', 'simple', 'spec', 'research', 'architect')),
    node TEXT NOT NULL CHECK(node IN (
      'start', 'design', 'spec', 'spec_review', 'owner_gate', 'code', 'checks',
      'review', 'design_check', 'release', 'research'
    )),
    status TEXT NOT NULL CHECK(status IN (
      'queued', 'running', 'waiting_approval', 'waiting_release_note',
      'pr_open', 'blocked', 'stalled', 'deferred', 'done', 'cancelled'
    )),
    priority INTEGER NOT NULL DEFAULT 100,
    depends_on TEXT DEFAULT NULL,
    confirmation_mode TEXT NOT NULL DEFAULT 'manual' CHECK(confirmation_mode IN ('auto', 'manual')),
    branch TEXT DEFAULT NULL,
    interaction_id TEXT DEFAULT NULL,
    spec_sha TEXT DEFAULT NULL,
    acceptance_sha TEXT DEFAULT NULL,
    result_sha TEXT DEFAULT NULL,
    release_note TEXT DEFAULT NULL,
    spec_attempts INTEGER NOT NULL DEFAULT 0,
    spec_review_rounds INTEGER NOT NULL DEFAULT 0,
    code_attempts INTEGER NOT NULL DEFAULT 0,
    check_attempts INTEGER NOT NULL DEFAULT 0,
    code_review_rounds INTEGER NOT NULL DEFAULT 0,
    design_check_rounds INTEGER NOT NULL DEFAULT 0,
    release_attempts INTEGER NOT NULL DEFAULT 0,
    entered_at INTEGER NOT NULL,
    deadline_at INTEGER DEFAULT NULL,
    node_alarm_at INTEGER DEFAULT NULL,
    deferred_by TEXT DEFAULT NULL,
    deferred_reason TEXT DEFAULT NULL,
    payload TEXT DEFAULT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS task_transitions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_key TEXT NOT NULL,
    from_node TEXT NOT NULL,
    to_node TEXT NOT NULL,
    from_status TEXT NOT NULL,
    to_status TEXT NOT NULL,
    actor TEXT NOT NULL,
    reason TEXT NOT NULL,
    payload TEXT DEFAULT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_task_transitions_task ON task_transitions(task_key, created_at)`,
  // §5.6 (r34.1, PLUG-317): the coordinator watchdog must not act on
  // history — `finished_at` marks when a delegation went terminal (the
  // migration backfills it from `updated_at` for terminal rows only),
  // and `last_activity_at` records the coordinator's last owner turn or
  // productive action (0 = not yet resolved). The watchdog state table
  // is reset on upgrade: rows are lazily recreated on the next
  // coordinatorPass and `last_activity_at` is restored via the journal
  // back-scan (coordinatorFindLastUserTurn).
  `ALTER TABLE delegations ADD COLUMN finished_at INTEGER DEFAULT NULL;
   UPDATE delegations SET finished_at = updated_at
     WHERE status IN ('done','failed','stalled','quota','cancelled')
       AND finished_at IS NULL;
   ALTER TABLE coordinator_watchdog_state ADD COLUMN last_activity_at INTEGER NOT NULL DEFAULT 0;
   DELETE FROM coordinator_watchdog_state`,
  // §31.9 / ADR-0032: table for task spec contracts
  `CREATE TABLE IF NOT EXISTS task_spec_contracts (
    task_key TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    spec_path TEXT,
    spec_sha TEXT,
    spec_section TEXT,
    adr_path TEXT,
    is_architectural INTEGER DEFAULT 0,
    alters_contract INTEGER DEFAULT 0,
    mechanical_basis TEXT,
    approval_id TEXT,
    prepared_base_sha TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_task_spec_contracts_task ON task_spec_contracts(task_key)`,
  // §31.9 (ADR-0032 update): add project_id column to task_spec_contracts
  `ALTER TABLE task_spec_contracts ADD COLUMN project_id TEXT DEFAULT NULL`,
  // §32.6 (r34.9, PLUG-400): task_queue.level admits 'high' via table rebuild
  `DROP TABLE IF EXISTS task_queue_new;
   CREATE TABLE task_queue_new (
     task_key TEXT PRIMARY KEY,
     project_id TEXT NOT NULL,
     coordinator_thread_id TEXT NOT NULL,
     route TEXT NOT NULL CHECK(route IN ('feature', 'fix', 'docs', 'simple', 'research')),
     level TEXT NOT NULL CHECK(level IN ('complex', 'high', 'medium', 'simple', 'spec', 'research', 'architect')),
     node TEXT NOT NULL CHECK(node IN (
       'start', 'design', 'spec', 'spec_review', 'owner_gate', 'code', 'checks',
       'review', 'design_check', 'release', 'research'
     )),
     status TEXT NOT NULL CHECK(status IN (
       'queued', 'running', 'waiting_approval', 'waiting_release_note',
       'pr_open', 'blocked', 'stalled', 'deferred', 'done', 'cancelled'
     )),
     priority INTEGER NOT NULL DEFAULT 100,
     depends_on TEXT DEFAULT NULL,
     confirmation_mode TEXT NOT NULL DEFAULT 'manual' CHECK(confirmation_mode IN ('auto', 'manual')),
     branch TEXT DEFAULT NULL,
     interaction_id TEXT DEFAULT NULL,
     spec_sha TEXT DEFAULT NULL,
     acceptance_sha TEXT DEFAULT NULL,
     result_sha TEXT DEFAULT NULL,
     release_note TEXT DEFAULT NULL,
     spec_attempts INTEGER NOT NULL DEFAULT 0,
     spec_review_rounds INTEGER NOT NULL DEFAULT 0,
     code_attempts INTEGER NOT NULL DEFAULT 0,
     check_attempts INTEGER NOT NULL DEFAULT 0,
     code_review_rounds INTEGER NOT NULL DEFAULT 0,
     design_check_rounds INTEGER NOT NULL DEFAULT 0,
     release_attempts INTEGER NOT NULL DEFAULT 0,
     entered_at INTEGER NOT NULL,
     deadline_at INTEGER DEFAULT NULL,
     node_alarm_at INTEGER DEFAULT NULL,
     deferred_by TEXT DEFAULT NULL,
     deferred_reason TEXT DEFAULT NULL,
     payload TEXT DEFAULT NULL,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL
   );
   INSERT INTO task_queue_new SELECT * FROM task_queue;
   DROP TABLE task_queue;
   ALTER TABLE task_queue_new RENAME TO task_queue`,
  // §7 (r34.8, PLUG-392, ADR-0024): coordinator worktree bindings —
  // the durable env ↔ coordinator-thread record the §13.5/§16.9
  // lifecycle protects. One live binding per coordinator in a project
  // (live = active/archive_pending/held), one owner per env, removed
  // rows kept for the journal. `decision_generation` + `tip_sha` let a
  // removal admission be re-checked after a restart.
  `CREATE TABLE IF NOT EXISTS coordinator_worktrees (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id TEXT NOT NULL,
    coordinator_thread_id TEXT NOT NULL,
    env_id TEXT NOT NULL,
    host_id TEXT,
    repo_root TEXT,
    worktree_path TEXT,
    branch TEXT,
    base_sha TEXT,
    state TEXT NOT NULL CHECK (state IN (
      'active','archive_pending','held','remove_pending','env-removed','removed'
    )),
    reason TEXT,
    tip_sha TEXT,
    decision_generation INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS coordinator_worktrees_live_idx
    ON coordinator_worktrees(project_id, coordinator_thread_id)
    WHERE state IN ('active','archive_pending','held');
  CREATE UNIQUE INDEX IF NOT EXISTS coordinator_worktrees_env_idx
    ON coordinator_worktrees(env_id)
    WHERE state != 'removed';
  CREATE INDEX IF NOT EXISTS coordinator_worktrees_branch_idx
    ON coordinator_worktrees(branch)`,
  // §31.9 (r34.24, PLUG-447): spec_contract_at on delegations
  `ALTER TABLE delegations ADD COLUMN spec_contract_at INTEGER`,
  // §2 / ADR-0048 (r11.15, PLUG-452): no_adr_reason column for --no-adr
  `ALTER TABLE releases ADD COLUMN no_adr_reason TEXT`,
  // §2 r11.16 / ADR-0049 (PLUG-448): current audit leaf, immutable chain
  // root, restored auditor input and the terminal timestamp. The root/leaf
  // backfill walks `delegations.reissue_of` in both directions; corrupt
  // cycles stop at the depth guard instead of looping forever.
  `ALTER TABLE releases ADD COLUMN audit_root_delegation_id INTEGER;
   ALTER TABLE releases ADD COLUMN audit_packet_path TEXT;
   ALTER TABLE releases ADD COLUMN audit_head_sha TEXT;
   ALTER TABLE releases ADD COLUMN terminal_at INTEGER`,
  `WITH RECURSIVE up(release_id, cur, root, depth) AS (
     SELECT id, audit_delegation_id, audit_delegation_id, 0 FROM releases
       WHERE audit_delegation_id IS NOT NULL
     UNION ALL
     SELECT up.release_id, d.reissue_of, d.reissue_of, up.depth + 1
       FROM up JOIN delegations d ON d.id = up.cur
       WHERE d.reissue_of IS NOT NULL AND up.depth < 100
   )
   UPDATE releases SET audit_root_delegation_id = COALESCE((
     SELECT root FROM up WHERE up.release_id = releases.id
       ORDER BY depth DESC LIMIT 1
   ), audit_delegation_id)
   WHERE audit_delegation_id IS NOT NULL`,
  `WITH RECURSIVE down(release_id, cur, depth) AS (
     SELECT id, audit_root_delegation_id, 0 FROM releases
       WHERE audit_root_delegation_id IS NOT NULL
     UNION ALL
     SELECT down.release_id, d.id, down.depth + 1
       FROM down JOIN delegations d ON d.reissue_of = down.cur
       WHERE down.depth < 100
   )
   UPDATE releases SET audit_delegation_id = COALESCE((
     SELECT cur FROM down WHERE down.release_id = releases.id
       ORDER BY depth DESC LIMIT 1
   ), audit_delegation_id)
   WHERE audit_root_delegation_id IS NOT NULL`,
  `UPDATE releases SET terminal_at = COALESCE(updated_at, created_at)
   WHERE status IN ('published','failed','rejected') AND terminal_at IS NULL`,
  // §2 / §18.5 (r11.18, PLUG-443): releases worktree_path for atomic reservation
  `ALTER TABLE releases ADD COLUMN worktree_path TEXT;
   CREATE UNIQUE INDEX IF NOT EXISTS releases_worktree_path_idx ON releases(worktree_path) WHERE worktree_path IS NOT NULL`,
  // §2 / §18.5 (r11.18, PLUG-443): releases stage tracking fields
  `ALTER TABLE releases ADD COLUMN stage TEXT;
   ALTER TABLE releases ADD COLUMN stage_detail TEXT;
   ALTER TABLE releases ADD COLUMN stage_at INTEGER;
   ALTER TABLE releases ADD COLUMN stage_version INTEGER;
   ALTER TABLE releases ADD COLUMN last_output_line TEXT`,
  `ALTER TABLE releases ADD COLUMN restore_branch TEXT;
   ALTER TABLE releases ADD COLUMN restore_head TEXT;
   ALTER TABLE releases ADD COLUMN restore_lock_path TEXT;
   ALTER TABLE releases ADD COLUMN restore_owner TEXT`,
  `ALTER TABLE releases ADD COLUMN host_id TEXT`,
  `ALTER TABLE releases ADD COLUMN common_dir TEXT`,
  // Zero-Leak §3.2 п.1 (PLUG-460): quota and sandbox holds per route.
  ROUTE_HOLDS_SCOPE_MIGRATION,
  // §36.9 (PLUG-433, ADR-0057): keepalive state per coordinator/architect thread.
  `CREATE TABLE IF NOT EXISTS keepalive_state (
    thread_id TEXT PRIMARY KEY,
    role TEXT NOT NULL,
    project_id TEXT,
    project_checked_at INTEGER,
    profile_key TEXT,
    mode TEXT NOT NULL DEFAULT 'warm' CHECK (mode IN ('warm', 'asleep')),
    sleep_reason TEXT CHECK (sleep_reason IS NULL OR sleep_reason IN ('no-open-work', 'max-warm', 'limit')),
    sleep_window TEXT,
    sleep_resets_at INTEGER,
    turn_end_at INTEGER,
    last_event_at INTEGER,
    warm_since INTEGER,
    last_ping_at INTEGER,
    last_ping_turn_end INTEGER,
    last_limit_reset_sleep_at INTEGER,
    ping_in_flight INTEGER NOT NULL DEFAULT 0,
    was_read INTEGER,
    ping_changed INTEGER,
    asleep_at INTEGER,
    compact_requested_at INTEGER,
    compact_pre_seq TEXT,
    compact_request_id TEXT,
    compact_turn_id TEXT,
    episode_pre_seq TEXT,
    episode_request_ids TEXT,
    last_compact_turn_end INTEGER,
    context_tokens INTEGER,
    context_checked_at INTEGER,
    summary_event_id INTEGER NOT NULL DEFAULT 0,
    summary_transition_id INTEGER NOT NULL DEFAULT 0,
    journal_seq TEXT,
    last_skip_key TEXT,
    updated_at INTEGER NOT NULL
  )`,
  // §15.2 (r34.38, PLUG-474): durable deferred branch deletion queue.
  // A branch cannot be removed while its just-archived copy still exists;
  // the row carries the repository identity and the branch reflog watermark
  // needed to re-prove «nothing is lost» under the update-ref transaction.
  `CREATE TABLE IF NOT EXISTS janitor_branch_pending (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    env_id TEXT,
    thread_id TEXT,
    task_key TEXT,
    repo_common_dir TEXT NOT NULL,
    repo_root TEXT NOT NULL,
    branch TEXT NOT NULL,
    tip_sha TEXT NOT NULL,
    reflog_count INTEGER NOT NULL,
    reflog_top TEXT NOT NULL,
    reflog_base TEXT NOT NULL,
    cover_refs TEXT NOT NULL DEFAULT '[]',
    state TEXT NOT NULL CHECK (state IN ('pending','deleted','held','repo-gone')),
    reason TEXT,
    created_at INTEGER NOT NULL,
    last_checked_at INTEGER
  );
  CREATE UNIQUE INDEX IF NOT EXISTS janitor_branch_pending_active_idx
    ON janitor_branch_pending(repo_common_dir, branch)
    WHERE state = 'pending'`,
  // §36.9 (PLUG-509): last genuine human turn timestamp for Class A warm session retention.
  `ALTER TABLE keepalive_state ADD COLUMN last_human_turn_at INTEGER DEFAULT NULL`,
  // §6.1 п.2 (PLUG-486, ADR-0070): task remote epochs and delegation remote metadata (append-only).
  `CREATE TABLE IF NOT EXISTS task_remote_epochs (
    task_key TEXT PRIMARY KEY,
    active_epoch INTEGER NOT NULL DEFAULT 0,
    active_delegation_id INTEGER,
    active_host_id TEXT,
    active_node_id TEXT,
    base_sha TEXT,
    last_pulled_sha TEXT,
    promoting_sha TEXT,
    promoted_branch TEXT,
    updated_at INTEGER NOT NULL
  );
  ALTER TABLE delegations ADD COLUMN remote_host_id TEXT DEFAULT NULL;
  ALTER TABLE delegations ADD COLUMN remote_node_id TEXT DEFAULT NULL;
  ALTER TABLE delegations ADD COLUMN remote_epoch INTEGER DEFAULT NULL;
  ALTER TABLE delegations ADD COLUMN remote_workspace_path TEXT DEFAULT NULL;
  ALTER TABLE delegations ADD COLUMN remote_base_sha TEXT DEFAULT NULL;
  ALTER TABLE delegations ADD COLUMN remote_last_pulled_sha TEXT DEFAULT NULL;
  ALTER TABLE delegations ADD COLUMN remote_boot_id TEXT DEFAULT NULL`,
  // §8.1 (PLUG-487, ADR-0071): persistent deferred offline worker cleanup queue (append-only).
  `CREATE TABLE IF NOT EXISTS remote_cleanup_queue (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    host_id TEXT NOT NULL,
    node_id TEXT,
    repo_key TEXT NOT NULL,
    delegation_id INTEGER NOT NULL,
    epoch INTEGER NOT NULL,
    worktree_path TEXT NOT NULL,
    branch TEXT,
    cache_root TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    next_retry_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS remote_cleanup_queue_unique_idx
    ON remote_cleanup_queue(host_id, delegation_id, epoch);
  CREATE INDEX IF NOT EXISTS remote_cleanup_queue_due_idx
    ON remote_cleanup_queue(next_retry_at, host_id)`,
  // §13.6: compatible facts for existing local root coordinators.
  `ALTER TABLE thread_facts ADD COLUMN project_id TEXT;
  ALTER TABLE thread_facts ADD COLUMN parent_thread_id TEXT;
  WITH projects(thread_id, project_id) AS (
    SELECT thread_id, project_id FROM keepalive_state WHERE project_id IS NOT NULL
    UNION SELECT coordinator_thread_id, project_id FROM coordinator_worktrees WHERE project_id IS NOT NULL
    UNION SELECT coordinator_thread_id, project_id FROM delegations WHERE project_id IS NOT NULL
    UNION SELECT coordinator_thread_id, project_id FROM task_queue WHERE project_id IS NOT NULL
    UNION SELECT coordinator_thread_id, project_id FROM releases WHERE project_id IS NOT NULL
  )
  INSERT INTO thread_facts (thread_id, created_at, project_id, parent_thread_id)
  SELECT p.thread_id, 0, MAX(p.project_id), NULL
  FROM projects p JOIN thread_roles r ON r.thread_id = p.thread_id
  WHERE r.role IN ('orchestrator', 'architect') AND r.source != 'delegate'
    AND NOT EXISTS (SELECT 1 FROM delegations d WHERE d.thread_id = p.thread_id)
    AND NOT EXISTS (SELECT 1 FROM helpers h WHERE h.thread_id = p.thread_id)
  GROUP BY p.thread_id HAVING COUNT(DISTINCT p.project_id) = 1
  ON CONFLICT(thread_id) DO UPDATE SET
    parent_thread_id = CASE WHEN thread_facts.project_id IS NULL THEN NULL ELSE thread_facts.parent_thread_id END,
    project_id = COALESCE(thread_facts.project_id, excluded.project_id)`,
  // §40.1 (PLUG-537, ADR-0079): non-partial indexes on delegations for task lookup and level/status counts.
  `CREATE INDEX IF NOT EXISTS delegations_task_id_idx ON delegations(task_key, id DESC);
  CREATE INDEX IF NOT EXISTS delegations_level_status_idx ON delegations(level, status);`,
  // custom-roles §2 (PLUG-539, ADR-0083): role packs — immutable compiled
  // revisions, the active pointer per (scope, pack_id), pack files, and the
  // nullable binding/pin columns next to the built-in role.
  `CREATE TABLE IF NOT EXISTS role_pack_revisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope TEXT NOT NULL,
  pack_id TEXT NOT NULL,
  content_sha256 TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  extends TEXT NOT NULL,
  default_level TEXT,
  git_mode TEXT NOT NULL,
  allowed_paths_json TEXT NOT NULL,
  tools_json TEXT NOT NULL,
  body_markdown TEXT NOT NULL,
  doc_paths_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS role_pack_revisions_content_idx
  ON role_pack_revisions(scope, pack_id, content_sha256);
CREATE TABLE IF NOT EXISTS role_packs (
  scope TEXT NOT NULL,
  pack_id TEXT NOT NULL,
  active_rev INTEGER NOT NULL REFERENCES role_pack_revisions(id),
  active INTEGER NOT NULL DEFAULT 1,
  source_kind TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (scope, pack_id)
);
CREATE TABLE IF NOT EXISTS role_pack_files (
  rev_id INTEGER NOT NULL REFERENCES role_pack_revisions(id),
  rel_path TEXT NOT NULL,
  content TEXT NOT NULL,
  PRIMARY KEY (rev_id, rel_path)
);
ALTER TABLE thread_roles ADD COLUMN role_pack TEXT;
ALTER TABLE thread_roles ADD COLUMN role_pack_rev INTEGER;
ALTER TABLE pending_roles ADD COLUMN role_pack TEXT;
ALTER TABLE delegations ADD COLUMN role_pack TEXT;
ALTER TABLE delegations ADD COLUMN role_pack_rev INTEGER;
ALTER TABLE delegations ADD COLUMN role_pack_base_sha TEXT;
ALTER TABLE delegations ADD COLUMN role_pack_target_url TEXT;
ALTER TABLE delegations ADD COLUMN role_pack_target_branch TEXT;`,
  // orchestrator §19.1/§19.4 (PLUG-552): the helper's first response of the
  // current turn — the first-response window applies only while it is NULL
  // (§5.1). A helper already `running` with a read journal cursor proved
  // progress under the old silence clock: it is stamped so the upgrade
  // never stalls a live helper mid-turn.
  `ALTER TABLE helpers ADD COLUMN first_response_at INTEGER;
   UPDATE helpers SET first_response_at = COALESCE(turn_started_at, updated_at)
     WHERE status = 'running' AND last_seq IS NOT NULL`,
  `CREATE TABLE setting_confirmations (
     id INTEGER PRIMARY KEY,
     kind TEXT NOT NULL,
     setting TEXT NOT NULL,
     revision INTEGER NOT NULL DEFAULT 0,
     old_display TEXT NOT NULL DEFAULT '',
     new_display TEXT NOT NULL DEFAULT '',
     old_hash TEXT NOT NULL DEFAULT '',
     new_hash TEXT NOT NULL,
     checks_hash TEXT,
     untrusted_projects TEXT,
     state TEXT NOT NULL DEFAULT 'pending',
     created_at INTEGER NOT NULL,
     resolved_at INTEGER,
     card_thread_id TEXT,
     card_delivered_at INTEGER,
     confirmed_line_at INTEGER
   );
   CREATE UNIQUE INDEX setting_confirmations_pending_idx
     ON setting_confirmations(kind, setting) WHERE state = 'pending';`,
  // §36.9 (PLUG-564): size compaction, HANDOFF freshness and overflow
  // recovery bookkeeping for keepalive_state.
  `ALTER TABLE keepalive_state ADD COLUMN context_window INTEGER DEFAULT NULL;
   ALTER TABLE keepalive_state ADD COLUMN compact_after_tokens INTEGER DEFAULT NULL;
   ALTER TABLE keepalive_state ADD COLUMN compact_confirmed_at INTEGER DEFAULT NULL;
   ALTER TABLE keepalive_state ADD COLUMN handoff_written_at INTEGER DEFAULT NULL;
   ALTER TABLE keepalive_state ADD COLUMN handoff_scan_seq TEXT DEFAULT NULL;
   ALTER TABLE keepalive_state ADD COLUMN handoff_asked_at INTEGER DEFAULT NULL;
   ALTER TABLE keepalive_state ADD COLUMN handoff_stage_at INTEGER DEFAULT NULL;
   ALTER TABLE keepalive_state ADD COLUMN overflow_state TEXT DEFAULT NULL CHECK (overflow_state IS NULL OR overflow_state IN ('compacting', 'resent', 'gave-up'));
   ALTER TABLE keepalive_state ADD COLUMN overflow_request_ids TEXT DEFAULT NULL;
   ALTER TABLE keepalive_state ADD COLUMN overflow_resent_at INTEGER DEFAULT NULL;`,
  // §44.1 п.8.1 (r34.71, PLUG-576): accepted spec ranges per task with one-shot
  // idempotent backfill from existing behavior_change contracts that have both SHAs.
  `CREATE TABLE IF NOT EXISTS task_spec_accepted_ranges (
     task_key TEXT NOT NULL,
     seq INTEGER NOT NULL,
     base_sha TEXT NOT NULL,
     spec_sha TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     window_outcome TEXT DEFAULT NULL,
     PRIMARY KEY (task_key, seq),
     UNIQUE (task_key, base_sha, spec_sha)
   );
   INSERT OR IGNORE INTO task_spec_accepted_ranges (
     task_key, seq, base_sha, spec_sha, created_at, window_outcome
   )
   SELECT
     task_key,
     1,
     prepared_base_sha,
     spec_sha,
     CAST(strftime('%s','now') AS INTEGER) * 1000,
     NULL
   FROM task_spec_contracts
   WHERE kind = 'behavior_change'
     AND TRIM(COALESCE(prepared_base_sha, '')) <> ''
     AND TRIM(COALESCE(spec_sha, '')) <> '';`,
  // §51.6 (PLUG-581): when the setting card timed out and when the owner got
  // the push about it. Older rows keep NULL.
  `ALTER TABLE setting_confirmations ADD COLUMN card_expired_at INTEGER;
   ALTER TABLE setting_confirmations ADD COLUMN expired_push_at INTEGER;`,
  // §52.3 п.1 (r34.80, PLUG-591): hold kind, owner token and probe state.
  ROUTE_HOLDS_PROBE_MIGRATION,
  // §53.4 (r34.81, PLUG-631): «waiting for a human» marks.
  COORDINATOR_WAITS_MIGRATION,
  // §54.5 п.1 (r34.82, PLUG-629): manual acknowledgement timestamp for rescues.
  `ALTER TABLE janitor_rescues ADD COLUMN acked_at INTEGER`,
  // §58.1 (r34.90, PLUG-601): who confirmed the row's project. Rows written
  // before this migration, open or closed, stay `unknown`.
  `ALTER TABLE task_queue ADD COLUMN project_source TEXT NOT NULL DEFAULT 'unknown'
     CHECK (project_source IN ('tracker', 'unknown'))`,
  // §62.2 п.2 & §62.4 п.4 (r34.94, PLUG-554): immutable commit properties
  // cache and scan-stage merged proofs.
  JANITOR_COMMIT_PROPS_MIGRATION,
];

/**
 * §40.2 (PLUG-537, ADR-0079): select only terminal releases whose task still
 * has a release-audit delegation requiring cancelOrphanAuditChain work.
 * Unary `+d.level` prevents SQLite from picking delegations_level_status_idx
 * instead of delegations_task_id_idx inside the correlated EXISTS.
 */
export const TERMINAL_RELEASES_AUDIT_CLEANUP_SQL = `SELECT r.* FROM releases r
WHERE r.status IN ('failed', 'rejected', 'published')
  AND COALESCE(r.audit_root_delegation_id, r.audit_delegation_id) IS NOT NULL
  AND EXISTS (
    SELECT 1 FROM delegations d
    WHERE d.task_key = r.task_key
      AND +d.level = 'release-audit'
      AND (
        d.status IN ('dispatching', 'running')
        OR (
          d.thread_id IS NOT NULL
          AND d.thread_id != ''
          AND instr(COALESCE(d.setup_errors, ''), '"step":"stop-confirmed"') = 0
          AND NOT (
            d.status = 'cancelled'
            AND instr(COALESCE(d.setup_errors, ''), '"step":"coordinator-cancel"') > 0
          )
        )
      )
  )
ORDER BY r.id`;

/** §53.1 п.3 (r34.81, PLUG-631): `plugin_meta` key — the first start with
 * the §53 rules; nothing finished or created before it falls under them. */
export const STEP_GUARD_META = "step_guard_since";
/** §53.3 п.1: a finished step older than this is no longer supervised. */
export const OPEN_STEP_MAX_AGE_MS = 7 * 24 * 3_600_000;

/** §53.4: a «waiting for a human» mark. */
export interface CoordinatorWait {
  reason: string;
  set_at: number;
  delegation_id: number;
  coordinator_thread_id: string;
}

/** §53.1 п.1: a row without a result — a review, a research, `--no-code`
 * without commits, in any status. */
const rowWithoutResult = (alias: string): string =>
  `(${alias}.no_code = 1 AND COALESCE(${alias}.result_commits, 0) = 0)`;

export type CommandRunStatus =
  | "queued"
  | "running"
  | "ok"
  | "failed"
  | "timeout"
  | "interrupted"
  | "skipped";

/** §18.2 (r32): запись журнала одного запуска команды. */
export interface CommandRunRow {
  id: number;
  /** postPublish | eventHook | prProvider — источник команды. */
  source: string;
  run_key: string;
  /** Одна running на group_key — команды одной выкладки последовательны. */
  group_key: string | null;
  name: string;
  status: CommandRunStatus;
  argv: string | null;
  cwd: string | null;
  env: string | null;
  stdin: string | null;
  timeout_sec: number | null;
  pid: number | null;
  pgid: number | null;
  /** /proc/<pid>/stat starttime — отличие «наш лидер» от чужого pid. */
  proc_start: string | null;
  exit_code: number | null;
  output_tail: string | null;
  /** §18.5: флаг notifyOnFail хука на момент постановки (0/1). */
  notify_on_fail: number;
  queued_at: number | null;
  started_at: number | null;
  finished_at: number | null;
}

export interface CommandRunSpec {
  source: string;
  runKey: string;
  groupKey?: string;
  name: string;
  argv: string[];
  cwd: string;
  env?: Record<string, string>;
  stdin?: string;
  timeoutSec?: number;
  /** §18.5: у хуков — флаг notifyOnFail на момент постановки. */
  notifyOnFail?: boolean;
}

/** §18.5: запись таблицы событий — payload это JSON события v1
 * (тот же документ, что уходит хуку в stdin). */
export interface EventRow {
  id: number;
  kind: string;
  payload: string;
  created_at: number;
}

export const ACTIVE_STATUSES = ["dispatching", "running"] as const;

export type DelegationStatus =
  | "dispatching"
  | "running"
  | "done"
  | "failed"
  | "stalled"
  | "quota"
  | "reissued"
  | "cancelled";

export interface DelegationRow {
  id: number;
  task_key: string;
  task_id: string | null;
  project_id: string | null;
  coordinator_thread_id: string;
  thread_id: string | null;
  level: string;
  route: string;
  preset: string;
  provider: string;
  status: DelegationStatus;
  reissue_of: number | null;
  turn_started_at: number | null;
  first_response_at: number | null;
  last_seq: number | null;
  setup_errors: string;
  last_approval_notified_at: number | null;
  timeout_notified_at: number | null;
  resume_count: number;
  retry_count: number;
  round: number;
  continue_from: string | null;
  result_branch: string | null;
  result_sha: string | null;
  result_commits: number | null;
  result_dirty: number | null;
  result_env_id: string | null;
  merge_status: string | null;
  merged_into: string | null;
  merged_sha: string | null;
  merged_at: number | null;
  /** §2.3: the dispatch named an explicit `--route`/`--preset` (reissue
   * restarts the chain from its beginning). */
  explicit_route: number;
  result_notified_at: number | null;
  result_notice: string | null;
  revived_count: number;
  last_response_at: number | null;
  /** §4.1 r28: «задача без кода» — коммитов не ждём, коммиты — находка. */
  no_code: number;
  /** §17 r31: ревьюер/аудитор завершил ход без вердикта — напоминание
   * отправлено (время и seq журнала на момент отправки). */
  verdict_nudged_at: number | null;
  verdict_nudge_seq: number | null;
  /** §18.5: событие review.verdict уже порождено (один раз на
   * делегирование — оживший тред повторяет delegation.done, но не
   * review.verdict). */
  verdict_event_at: number | null;
  /** §31.9 (r34.24, PLUG-447): отметка времени однократной фиксации договора
   * по одобренному ревью спеки этим делегированием. */
  spec_contract_at: number | null;
  /** §20.1 п.5: parked behind a busy `maxActive` route — the watchdog
   * retries in `queued_at` order; null when not queued. */
  queued_at: number | null;
  /** §20.1 п.4: the dispatch's attach spec JSON
   * (`{"paths":string[],"from":string|null}`) — `--attach` file paths
   * and the explicit `--from` ref, inherited by reissues. */
  attach: string | null;
  /** §5.6 (r34.1): immutable timestamp of the terminal transition
   * (done/failed/stalled/quota/cancelled); NULL on revive to `running`.
   * The coordinator watchdog ignores rows finished before
   * `coordinator_watchdog_installed_at`. */
  finished_at: number | null;
  /** §6.1 п.2 (PLUG-486): external worker pool delegation fields. */
  remote_host_id?: string | null;
  remote_node_id?: string | null;
  remote_epoch?: number | null;
  remote_workspace_path?: string | null;
  remote_base_sha?: string | null;
  remote_last_pulled_sha?: string | null;
  remote_boot_id?: string | null;
  /** custom-roles §2 п.1 (PLUG-539): the round's pinned role pack — written
   * once at dispatch (Wave 2; fixtures in Wave 1), never updated. */
  role_pack?: string | null;
  role_pack_rev?: number | null;
  role_pack_base_sha?: string | null;
  role_pack_target_url?: string | null;
  role_pack_target_branch?: string | null;
  created_at: number;
  updated_at: number;
}

/** §6.1 п.2 (PLUG-486, ADR-0070): active remote attempt epoch `a<N>` per task. */
export interface TaskRemoteEpochRow {
  task_key: string;
  active_epoch: number;
  active_delegation_id: number | null;
  active_host_id: string | null;
  active_node_id: string | null;
  base_sha: string | null;
  last_pulled_sha: string | null;
  promoting_sha: string | null;
  promoted_branch: string | null;
  updated_at: number;
}

export interface RouteHoldRow {
  quota_group: string;
  /** Zero-Leak §3.2 п.1: `quota` (route/quota failures) or `sandbox`. */
  scope: RouteHoldScope;
  until: number;
  reason: string;
  /** §52.1 п.1: which rule set the term. */
  kind: RouteHoldKind;
  set_at: number;
  /** §52.3 п.3: the refine step and the probe recognize their hold by it. */
  token: string | null;
  /** When to probe; null — never. */
  probe_at: number | null;
  /** The refused route (`preset:<name>` for a one-off). */
  probe_route: string | null;
  probe_started_at: number | null;
  probe_thread_id: string | null;
}

/** §52.1 п.1: `short` — the plain minutes, `long` — a monthly/weekly limit
 * without a time, `reset` — until the announced reset. */
export type RouteHoldKind = "short" | "long" | "reset";

export type { RouteHoldScope } from "./migrations.js";

export interface PendingRoleRow {
  project_id: string;
  role: string;
  /** custom-roles §1 п.5: the picked pack id (`role` = its archetype). */
  role_pack?: string | null;
  updated_at: number;
}

export type ReleaseStatus =
  | "auditing"
  | "rejected"
  | "publishing"
  | "published"
  | "failed";

export interface SettingConfirmationRow {
  id: number;
  kind: "critical" | "exec";
  setting: string;
  revision: number;
  old_display: string;
  new_display: string;
  old_hash: string;
  new_hash: string;
  checks_hash: string | null;
  untrusted_projects: string | null;
  state: "pending" | "kept" | "reverted" | "superseded" | "stale";
  created_at: number;
  resolved_at: number | null;
  card_thread_id: string | null;
  card_delivered_at: number | null;
  confirmed_line_at: number | null;
  card_expired_at: number | null;
  expired_push_at: number | null;
}

export interface ReleaseRow {
  id: number;
  task_key: string;
  project_id: string;
  coordinator_thread_id: string;
  repo_path: string;
  branch: string;
  target_action: "push" | "pr";
  target_branch: string;
  status: ReleaseStatus;
  head_sha: string | null;
  published_sha: string | null;
  remote_base_sha: string | null;
  audit_delegation_id: number | null;
  /** §2 r11.16: корень цепочки перевыпусков аудита — точка таймаута. */
  audit_root_delegation_id: number | null;
  /** §2 r11.16: durable вход аудитора для всех перевыпусков. */
  audit_packet_path: string | null;
  audit_head_sha: string | null;
  /** §2 r11.16: неизменяемая отметка терминального перехода выкладки. */
  terminal_at: number | null;
  no_docs_reason: string | null;
  no_adr_reason: string | null;
  kb_note: string | null;
  no_kb_reason: string | null;
  pr_url: string | null;
  publish_branch: string | null;
  /** §17.3: JSON-массив SHA, созданных конвейером на этой выкладке. */
  pipeline_shas: string | null;
  /** §6 (r8): проект настройки, записанный на шаге 1. */
  settings_project_id: string | null;
  /** §2 r10 п.5: итоговая строка п.1 отправлена; отрицательное —
   * захват до отправки (минус время захвата, stale 2 мин). */
  notified_at: number | null;
  /** §2 r10 п.5: итоговая строка, собранная до отправки — повтор такта
   * переотправляет её, не повторяя работу. */
  notice_text: string | null;
  notice_kind: string | null;
  /** §2 r10 п.0: realpath основного каталога репозитория — идентичность
   * цели вместе с target_branch. */
  repo_root: string | null;
  host_id: string | null;
  /** PLUG-457/#668: realpath `--git-common-dir` — идентичность цели для
   * копий с вынесенными метаданными (`separate-git-dir`). */
  common_dir: string | null;
  /** §2 r10 п.3: open | closed | merged | error | legacy |
   * superseded | closed_final — «72 ч» это флаг pr_stale_notified,
   * не состояние (опрос до MERGED/CLOSED продолжается молча). */
  pr_state: string | null;
  pr_checked_at: number | null;
  pr_closed_at: number | null;
  pr_stale_notified: number | null;
  pr_error_count: number;
  /** §2 п.6 (r11): merge-коммит влитого PR — строка «влит → sha7». */
  pr_merge_sha: string | null;
  /** §24.2 (r33.5): причина `--force-drop-unmerged` — выкладка прошла
   * поверх незамерженных UI-фич того же плагина. */
  dropped_unmerged_reason: string | null;
  /** §2 / §18.5 (r11.18, PLUG-443): путь рабочей копии, атомарно удерживаемый выкладкой. */
  worktree_path: string | null;
  restore_branch: string | null;
  restore_head: string | null;
  restore_lock_path: string | null;
  restore_owner: string | null;
  /** §2 / §18.5 (r11.18, PLUG-443): текущий шаг конвейера. */
  stage: string | null;
  stage_detail: string | null;
  stage_at: number | null;
  stage_version: number | null;
  last_output_line: string | null;
  error: string | null;
  created_at: number;
  updated_at: number;
}

type ReleaseStatusSummary = Pick<ReleaseRow,
  "id" | "task_key" | "status" | "stage" | "last_output_line" | "error"
>;
type ReleaseRepoBinding = Pick<
  ReleaseRow,
  "host_id" | "coordinator_thread_id" | "project_id" | "settings_project_id" | "repo_root"
>;

export type ThreadRoleSource = "hook" | "delegate" | "owner";

export interface ThreadRoleRow {
  thread_id: string;
  role: string;
  decided_at: number;
  source: ThreadRoleSource;
  /** custom-roles §1 п.2 / §8 п.3 (PLUG-539): the role-pack binding next to
   * the built-in role — `NULL` both when the thread has no pack. */
  role_pack?: string | null;
  role_pack_rev?: number | null;
}

/** custom-roles §8 п.3: the binding written together with a role. */
export interface RolePackBinding {
  packId: string;
  rev: number;
}

/** custom-roles §2: one immutable compiled revision. */
export interface RolePackRevisionRow {
  id: number;
  scope: string;
  pack_id: string;
  content_sha256: string;
  name: string;
  description: string;
  extends: string;
  default_level: string | null;
  git_mode: string;
  allowed_paths_json: string;
  tools_json: string;
  body_markdown: string;
  doc_paths_json: string;
  created_at: number;
}

/** custom-roles §2: the active pointer of one pack in one scope. */
export interface RolePackRow {
  scope: string;
  pack_id: string;
  active_rev: number;
  active: number;
  source_kind: string;
  updated_at: number;
}

/** §5.6 (r33.11): the coordinator watchdog row — one per thread with the
 * confirmed `orchestrator` role. */
export interface CoordinatorWatchdogRow {
  coordinator_thread_id: string;
  /** Start of the current quiet idle epoch, or NULL while the thread is
   * active / has running executors / has no pending work. */
  idle_since: number | null;
  /** Nudges sent since the last productive action. */
  nudge_count: number;
  last_nudge_at: number | null;
  /** Owner escalation time — afterwards the watchdog waits silently. */
  escalated_at: number | null;
  /** §5.6 (r34.1): last owner turn or productive action of the
   * coordinator (0 = not resolved yet — the watchdog restores it via a
   * journal back-scan). A thread quiet longer than
   * `coordinatorMaxThreadAgeHours` is never woken. */
  last_activity_at: number;
  updated_at: number;
}

export type StagedFeatureStatus = "in_review" | "merged" | "dropped";

/** §24.2 (r33.5): one task's staged plugin work — which plugin the
 * round's commits touched and whether UI files were among them. The
 * release gate reads `in_review` rows with `ui_touched = 1` whose
 * `result_sha` is not an ancestor of the published HEAD. */
export interface StagedFeatureRow {
  task_key: string;
  project_id: string | null;
  plugin_name: string;
  branch_name: string | null;
  result_sha: string;
  ui_touched: number;
  /** JSON-массив путей интерфейса из диффа захода. */
  ui_files: string | null;
  status: StagedFeatureStatus;
  dropped_reason: string | null;
  created_at: number;
  updated_at: number;
}

/** §19.1/§19.4: helper statuses — no `reissued` (helpers are never
 * reissued) and no separate `unavailable` (a route failure is `failed`). */
export type HelperStatus =
  | "dispatching"
  | "running"
  | "done"
  | "failed"
  | "stalled"
  | "quota"
  | "cancelled";

export const HELPER_ACTIVE_STATUSES: readonly HelperStatus[] = [
  "dispatching",
  "running",
];

/** §19.4: the helpers row — a plugin-created worker thread bound to its
 * caller (and to the caller's delegation when the caller is an executor). */
export interface HelperRow {
  id: number;
  caller_thread_id: string;
  caller_delegation_id: number | null;
  coordinator_thread_id: string;
  thread_id: string | null;
  project_id: string | null;
  preset: string;
  route: string | null;
  level: string | null;
  title: string | null;
  status: HelperStatus;
  resume_count: number;
  turn_started_at: number | null;
  /** §19.1 (PLUG-552): first response event of the current turn — while
   * NULL the first-response window applies; once set, silence never stops
   * the helper. Cleared with every new turn start. */
  first_response_at: number | null;
  last_seq: number | null;
  notified_at: number | null;
  /** §19.6: set once the janitor pass archived the terminal thread. */
  archived_at: number | null;
  created_at: number;
  updated_at: number;
}

interface SetupError {
  step: string;
  message: string;
}

// ── §27.1 / §28.1 (r34, PLUG-309): task work-graph types ─────────────

export type TaskRoute = "feature" | "fix" | "docs" | "simple" | "research";
export type TaskLevel =
  | "complex"
  | "high"
  | "medium"
  | "simple"
  | "spec"
  | "research"
  | "architect";
export type TaskNode =
  | "start"
  | "design"
  | "spec"
  | "spec_review"
  | "owner_gate"
  | "code"
  | "checks"
  | "review"
  | "design_check"
  | "release"
  | "research";
export type TaskStatus =
  | "queued"
  | "running"
  | "waiting_approval"
  | "waiting_release_note"
  | "pr_open"
  | "blocked"
  | "stalled"
  | "deferred"
  | "done"
  | "cancelled";
export type ConfirmationMode = "auto" | "manual";

/** §28.2 п. 5: Будильник узла взводится ТОЛЬКО на активных рабочих узлах. */
export const ACTIVE_ALARM_NODES = new Set<TaskNode>([
  "design",
  "spec",
  "spec_review",
  "code",
  "checks",
  "review",
  "design_check",
  "release",
  "research",
]);

/** §28.2 п. 5: Пассивные состояния ожидания будильник НЕ взводят (node_alarm_at = NULL). */
export const PASSIVE_ALARM_STATUSES = new Set<TaskStatus>([
  "waiting_approval",
  "waiting_release_note",
  "pr_open",
  "deferred",
  "blocked",
  "done",
  "stalled",
  "cancelled",
]);

/** §58.1: `tracker` — the row's project was confirmed by the tracker. */
export type TaskProjectSource = "tracker" | "unknown";

/** §58.3: outcome of `moveTaskProject`. */
export interface MoveTaskProjectResult {
  /** `moved` — at least one non-empty project changed; `unchanged` — the
   * records already match (the source may have been confirmed); `postponed` —
   * a live delegation or release holds the move. */
  status: "moved" | "unchanged" | "postponed";
  taskKey: string;
  from: string[];
  to: string;
  delegations: number;
  releases: number;
  /** The accepted spec contract moved with the task. */
  contract: boolean;
  /** Who gets the notice: the queue row's coordinator, else the newest delegation's. */
  coordinatorThreadId: string | null;
}

/** §58.6 п.4: the durable «waiting for the tracker» mark. */
export interface TaskProjectWait {
  since: number;
  /** The silence itself put the row into the busy-route queue. */
  queued: boolean;
  /** The one long-wait notice has been sent. */
  noticed: boolean;
}

export const PROJECT_MOVED_STEP = "project-moved";
export const TASK_PROJECT_WAIT_STEP = "task-project-wait";

type JsonObject = Record<string, unknown>;

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJsonObject(raw: string | null | undefined): JsonObject | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isJsonObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function trimmedId(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** `appr:<project>:…` / `appr:transition:<project>:…` cut around the project. */
function splitApprovalProject(
  approvalId: unknown,
): { head: string; project: string; tail: string } | null {
  if (typeof approvalId !== "string") return null;
  const match = /^(appr:(?:transition:)?)([^:]+)(:.*)$/s.exec(approvalId);
  return match ? { head: match[1]!, project: match[2]!, tail: match[3]! } : null;
}

export interface TaskQueueRow {
  task_key: string;
  project_id: string;
  /** §58.1; absent only on synthesized rows. */
  project_source?: TaskProjectSource;
  coordinator_thread_id: string;
  route: TaskRoute;
  level: TaskLevel;
  node: TaskNode;
  status: TaskStatus;
  priority: number;
  depends_on: string | null;
  confirmation_mode: ConfirmationMode;
  branch: string | null;
  interaction_id: string | null;
  spec_sha: string | null;
  acceptance_sha: string | null;
  result_sha: string | null;
  release_note: string | null;
  spec_attempts: number;
  spec_review_rounds: number;
  code_attempts: number;
  check_attempts: number;
  code_review_rounds: number;
  design_check_rounds: number;
  release_attempts: number;
  entered_at: number;
  deadline_at: number | null;
  node_alarm_at: number | null;
  deferred_by: string | null;
  deferred_reason: string | null;
  payload: string | null;
  created_at: number;
  updated_at: number;
}

export interface TaskTransitionRow {
  id: number;
  task_key: string;
  from_node: TaskNode;
  to_node: TaskNode;
  from_status: TaskStatus;
  to_status: TaskStatus;
  actor: string;
  reason: string;
  payload: string | null;
  created_at: number;
}

export interface KeepAliveStateRow {
  thread_id: string;
  role: string;
  project_id: string | null;
  project_checked_at: number | null;
  profile_key: string | null;
  mode: "warm" | "asleep";
  sleep_reason: "no-open-work" | "max-warm" | "limit" | null;
  sleep_window: string | null;
  sleep_resets_at: number | null;
  turn_end_at: number | null;
  last_event_at: number | null;
  last_human_turn_at: number | null;
  warm_since: number | null;
  last_ping_at: number | null;
  last_ping_turn_end: number | null;
  last_limit_reset_sleep_at: number | null;
  ping_in_flight: number;
  was_read: number | null;
  ping_changed: number | null;
  asleep_at: number | null;
  compact_requested_at: number | null;
  compact_pre_seq: string | null;
  compact_request_id: string | null;
  compact_turn_id: string | null;
  episode_pre_seq: string | null;
  episode_request_ids: string | null;
  last_compact_turn_end: number | null;
  context_tokens: number | null;
  context_checked_at: number | null;
  summary_event_id: number;
  summary_transition_id: number;
  journal_seq: string | null;
  last_skip_key: string | null;
  /** §36.9 (PLUG-564) */
  context_window: number | null;
  compact_after_tokens: number | null;
  compact_confirmed_at: number | null;
  handoff_written_at: number | null;
  handoff_scan_seq: string | null;
  handoff_asked_at: number | null;
  handoff_stage_at: number | null;
  overflow_state: "compacting" | "resent" | "gave-up" | null;
  overflow_request_ids: string | null;
  overflow_resent_at: number | null;
  updated_at: number;
}

export interface TaskSpecContractRow {
  task_key: string;
  project_id: string | null;
  kind: "behavior_change" | "bugfix" | "mechanical";
  spec_path: string | null;
  spec_sha: string | null;
  spec_section: string | null;
  adr_path: string | null;
  is_architectural: number;
  alters_contract: number;
  mechanical_basis: string | null;
  approval_id: string | null;
  prepared_base_sha: string | null;
  created_at: number;
  updated_at: number;
}

/** §44.1 п.8.1 (r34.71, PLUG-576): принятый диапазон ревью спеки задачи. */
export interface TaskSpecAcceptedRangeRow {
  task_key: string;
  seq: number;
  base_sha: string;
  spec_sha: string;
  created_at: number;
  window_outcome: string | null;
}

export interface TransitionTaskInput {
  taskKey: string;
  expectedNode: TaskNode;
  expectedStatus: TaskStatus;
  toNode: TaskNode;
  toStatus: TaskStatus;
  actor: string;
  reason: string;
  now?: number;
  updates?: Partial<Omit<TaskQueueRow, "task_key" | "created_at">>;
  transitionPayload?: string | null;
  /** §28.2 п. 3: таймаут узла в секундах для взвода будильника node_alarm_at */
  timeoutSeconds?: number;
}

export interface TransitionTaskResult {
  ok: boolean;
  conflict?: boolean;
  task?: TaskQueueRow;
  transitionId?: number;
}

export function normalizeRepoRoot(raw: string): string {
  // PLUG-457: НЕ вызывать trim() на пути. В ФС Linux пробелы в конце имени
  // каталога значимы: `/tmp/repo` и `/tmp/repo ` — два разных каталога.
  // Убираем только завершающие слэши `/` и суффикс `/.git`.
  //
  // §24.1 п.7 / §35.7: функция ЧИСТО строковая — никаких синхронных
  // обращений к ФС. Симлинки разрешает server.ts асинхронно один раз за
  // уведомление и передаёт карту канонических путей в `canonicalPaths`.
  if (raw.length === 0) return raw;
  const stripGitSuffix = (value: string): string => {
    const normalized = normalizePath(value);
    return normalized.endsWith(`${sep}.git`)
      ? dirnamePath(normalized)
      : normalized;
  };
  let out = stripGitSuffix(raw);
  try {
    out = resolvePath(out);
  } catch {}
  return stripGitSuffix(out);
}

/** PLUG-457: нормализация подтверждённого рабочего дерева.
 *
 * В отличие от `normalizeRepoRoot` суффикс `/.git` НЕ снимается: рабочий
 * каталог сам может называться `.git` (например репозиторий внутри
 * `<parent>/.git`). Снятие суффикса склеивало его с родительским
 * репозиторием и будило чужого координатора. Только `normalizePath` +
 * `resolvePath`, без `trim()`: пробелы в конце имени каталога значимы. */
export function normalizeWorktreePath(raw: string): string {
  if (raw.length === 0) return raw;
  let out = normalizePath(raw);
  try {
    out = resolvePath(out);
  } catch {}
  return out;
}

/** §35.7: карта `normalizeRepoRoot(сырой путь)` → канонический realpath.
 * Готовит `server.ts` асинхронно ровно один раз за уведомление, чтобы
 * хранилище сравнивало пути без синхронных вызовов ФС. */
export type CanonicalRepoPathMap = ReadonlyMap<string, string>;

export interface RepoHostScope {
  hostId?: string | null;
  localHostId?: string | null;
  canonicalPaths?: CanonicalRepoPathMap | null;
  /** PLUG-457 (аудит выкладки #660): отдельная карта для СТАРЫХ записей
   * `coordinator_worktrees.repo_root`, где `/.git` исторически обозначал
   * каталог метаданных. Точные пути (`releases.repo_root` с подтверждённым
   * `host_id`, рабочие копии) в неё не попадают и канонизируются без снятия
   * суффикса `/.git`. */
  legacyMetaCanonicalPaths?: CanonicalRepoPathMap | null;
}

/** §35.7 (PLUG-457, аудит выкладки #660): канонизация ТОЧНОГО пути рабочего
 * корня/копии. Суффикс `/.git` НИКОГДА не снимается: репозиторий может сам
 * называться `.git` (вложенный `<parent>/.git`), и снятие суффикса склеивало
 * его с родительским репозиторием. */
export function canonicalExactRepoRoot(
  raw: string,
  scope: RepoHostScope = {},
): string {
  const exact = normalizeWorktreePath(raw);
  return scope.canonicalPaths?.get(exact) ?? exact;
}

/** §35.7: сравнение сырого пути из БД с каноническим корнем. */
export function canonicalStoredRepoRoot(
  raw: string,
  scope: RepoHostScope = {},
): string {
  // PLUG-457 (#660): старые записи `coordinator_worktrees.repo_root` снимали
  // `/.git` как суффикс каталога метаданных. Точный путь проверяем первым; но
  // снятие суффикса разрешено только когда сервер сам подтвердил, что это
  // каталог метаданных (`legacyMetaCanonicalPaths`), а не рабочее дерево
  // `<parent>/.git`, у которого удалили внутренние метаданные.
  const exact = normalizeWorktreePath(raw);
  if (scope.legacyMetaCanonicalPaths?.has(exact)) {
    return scope.legacyMetaCanonicalPaths.get(exact)!;
  }
  if (scope.canonicalPaths?.has(exact)) return scope.canonicalPaths.get(exact)!;
  if (scope.legacyMetaCanonicalPaths != null) return exact;
  const legacy = normalizeRepoRoot(raw);
  return scope.canonicalPaths?.get(legacy) ?? legacy;
}

/** #660: `releases.repo_root` с подтверждённым `host_id` — всегда точный
 * рабочий корень (снятие `/.git` запрещено); старые записи без хоста могли
 * хранить каталог метаданных и сравниваются legacy-правилом. */
function canonicalReleaseRepoRoot(
  raw: string,
  hostId: string | null | undefined,
  scope: RepoHostScope = {},
): string {
  return hostId != null
    ? canonicalExactRepoRoot(raw, scope)
    : canonicalStoredRepoRoot(raw, scope);
}

const normalizedHostId = (value: unknown): string | null =>
  typeof value === "string" && value.trim() ? value : null;

export function hostScopeIncludesHost(
  rowHostId: string | null | undefined,
  scope: RepoHostScope = {},
): boolean {
  const targetHost = normalizedHostId(scope.hostId);
  if (!targetHost) return false;
  const rowHost = normalizedHostId(rowHostId);
  if (rowHost) return rowHost === targetHost;
  return targetHost === normalizedHostId(scope.localHostId);
}

export function hostScopeIsLocal(scope: RepoHostScope = {}): boolean {
  const targetHost = normalizedHostId(scope.hostId);
  const localHost = normalizedHostId(scope.localHostId);
  return targetHost !== null && localHost !== null && targetHost === localHost;
}

/** Task keys are case-insensitive in bb; store them uppercased so the
 * partial unique index actually sees "plug-1" and "PLUG-1" as one task. */
export const normalizeTaskKey = (key: string) => key.trim().toUpperCase();

/** §32.5: наблюдатель событий привязан к базе, а не к экземпляру
 * хранилища — любой DelegationStore над той же базой (сервер, сторож,
 * тесты) порождает события, видимые сверке shadow. */
type EventObserver = (kind: string, doc: Record<string, unknown>) => void;
const EVENT_OBSERVERS = new WeakMap<Database, EventObserver>();

const GUARDED_DBS = new WeakMap<Database, Database>();
const IS_GUARDED_DB = new WeakSet<Database>();

function closedDbError(): OrchestratorError {
  return new OrchestratorError(
    PLUGIN_DISPOSED_CODE,
    "orchestrator database is closed",
  );
}

function assertDbOpen(rawDb: Database): void {
  if ((rawDb as { open?: boolean }).open === false) {
    throw closedDbError();
  }
}

function isClosedDbNativeError(e: unknown, rawDb: Database): boolean {
  if ((rawDb as { open?: boolean }).open === false) return true;
  if (e instanceof Error && /database connection is not open/i.test(e.message)) {
    return true;
  }
  return false;
}

const GUARDED_STMT_METHODS = new Set<string | symbol>([
  "run",
  "get",
  "all",
  "iterate",
  "pluck",
  "raw",
  "expand",
  "bind",
  "columns",
  "safeIntegers",
]);

function wrapStatement<T extends object>(rawDb: Database, stmt: T): T {
  const proxy: T = new Proxy(stmt, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, target);
      if (typeof value !== "function") return value;
      if (!GUARDED_STMT_METHODS.has(prop)) {
        return value.bind(target);
      }
      return (...args: unknown[]) => {
        assertDbOpen(rawDb);
        try {
          const res = Reflect.apply(value, target, args);
          return res === target ? proxy : res;
        } catch (e) {
          if (isClosedDbNativeError(e, rawDb)) throw closedDbError();
          throw e;
        }
      };
    },
  });
  return proxy;
}

function wrapTransactionFn<T extends Function>(rawDb: Database, tx: T): T {
  const wrapCallable = (fn: Function): Function =>
    function (this: unknown, ...args: unknown[]) {
      assertDbOpen(rawDb);
      try {
        return Reflect.apply(fn, this, args);
      } catch (e) {
        if (isClosedDbNativeError(e, rawDb)) throw closedDbError();
        throw e;
      }
    };
  // SQLite transaction helpers define `.default`, `.deferred`, `.immediate`,
  // and `.exclusive` as non-configurable read-only properties on the returned
  // function, so wrapping `tx` directly in a Proxy violates the Proxy `get`
  // invariant. Wrap with a fresh function and expose guarded sub-methods.
  const wrapped = wrapCallable(tx) as unknown as Record<string, unknown>;
  for (const mode of ["default", "deferred", "immediate", "exclusive"]) {
    const sub = (tx as unknown as Record<string, unknown>)[mode];
    if (typeof sub === "function") {
      wrapped[mode] = wrapCallable(sub);
    }
  }
  return wrapped as unknown as T;
}

/**
 * §48.4 п.2 (r34.72, PLUG-595): единый барьер закрытой базы для всех
 * хранилищ (`DelegationStore`, `JanitorStore`, `CoordinatorWorktreeStore`).
 * Проверяет `db.open` перед `prepare`, `exec`, `transaction`, `pragma` и
 * перед выполнением заранее подготовленных выражений; при закрытой базе
 * бросает `OrchestratorError("plugin-disposed")`. Повторный вызов с тем же
 * соединением или с самой обёрткой возвращает ту же обёртку (`WeakMap`),
 * поэтому `EVENT_OBSERVERS` сохраняет общий ключ между хранилищами.
 */
export function guardDatabase(db: Database): Database {
  if (IS_GUARDED_DB.has(db)) return db;
  const existing = GUARDED_DBS.get(db);
  if (existing) return existing;
  const guarded = new Proxy(db, {
    get(target, prop) {
      if (prop === "prepare") {
        return (...args: unknown[]) => {
          assertDbOpen(target);
          try {
            const stmt = Reflect.apply(target.prepare, target, args);
            return stmt && typeof stmt === "object"
              ? wrapStatement(target, stmt as object)
              : stmt;
          } catch (e) {
            if (isClosedDbNativeError(e, target)) throw closedDbError();
            throw e;
          }
        };
      }
      if (prop === "exec") {
        return (...args: unknown[]) => {
          assertDbOpen(target);
          try {
            const res = Reflect.apply(target.exec, target, args);
            return res === target ? guarded : res;
          } catch (e) {
            if (isClosedDbNativeError(e, target)) throw closedDbError();
            throw e;
          }
        };
      }
      if (prop === "transaction") {
        return (...args: unknown[]) => {
          assertDbOpen(target);
          try {
            const tx = Reflect.apply(target.transaction, target, args);
            return typeof tx === "function"
              ? wrapTransactionFn(target, tx)
              : tx;
          } catch (e) {
            if (isClosedDbNativeError(e, target)) throw closedDbError();
            throw e;
          }
        };
      }
      if (prop === "pragma") {
        const value = Reflect.get(target, prop, target);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          assertDbOpen(target);
          try {
            return Reflect.apply(value, target, args);
          } catch (e) {
            if (isClosedDbNativeError(e, target)) throw closedDbError();
            throw e;
          }
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  GUARDED_DBS.set(db, guarded);
  IS_GUARDED_DB.add(guarded);
  return guarded;
}

export interface HandoffRoleMark {
  source?: string;
  role?: string;
  via: "source-thread-id" | "attachment" | "handoff-list" | "failover" | "unresolved";
  at: number;
  listChecked?: boolean;
  /** custom-roles §8 п.5: inherited binding, when the source had one. */
  rolePack?: string;
  rolePackRev?: number;
}

export interface RebindCoordinatorProjectScope {
  projectId: string;
  /** Project of `fromThreadId` used for `project_id IS NULL` rows in delegations and helpers. */
  nullProjectOf?: string | null;
  worktrees?: boolean;
  allProjects?: undefined;
  excludeTaskKeys?: undefined;
}

/** §47.5 п.1 (PLUG-558): the whole unfinished work of the orphan in every
 * project, rows without a project included (no `nullProjectOf` rule);
 * `excludeTaskKeys` — closed-task tails and quiet keys whose tracker
 * status is unknown stay with the orphan. */
export interface RebindCoordinatorAllProjectsScope {
  allProjects: true;
  worktrees?: boolean;
  excludeTaskKeys?: readonly string[];
  projectId?: undefined;
  nullProjectOf?: undefined;
}

export type RebindCoordinatorScope =
  | RebindCoordinatorProjectScope
  | RebindCoordinatorAllProjectsScope;

/** §47.1 п.5 / п.7 (PLUG-558): one row of a coordinator's unfinished work
 * (§43.1 п.4) as the orphan pass sees it. `live` — a live process or an
 * undelivered result: a key with such a row is never a closed-task tail. */
export interface OrphanWorkRow {
  kind: "delegation" | "release" | "helper" | "task";
  id: number | string;
  taskKey: string | null;
  projectId: string | null;
  live: boolean;
  /** `updated_at` (delegations, releases, helpers) or `entered_at` (queue). */
  freshAt: number;
}

export interface RebindCoordinatorDetailedResult {
  delegations: number;
  releases: number;
  helpers: number;
  tasks: number;
  worktrees: number;
  movedHelpers: Array<{
    id: number;
    thread_id: string | null;
    caller_thread_id: string;
    coordinator_thread_id: string;
  }>;
  taskKeys: string[];
}

/** release r11.39 «Уборка копий после итога» (PLUG-602): метка уборки в
 * `plugin_meta`, ключ — `release-cleanup:<releaseId>`. */
export const RELEASE_CLEANUP_PREFIX = "release-cleanup:";

const HAS_CLEANUP_MARK = (rel: string) =>
  `EXISTS (SELECT 1 FROM plugin_meta pm WHERE pm.key = '${RELEASE_CLEANUP_PREFIX}' || ${rel}.id)`;

/** Незавершённая выкладка координатора; `rel` — имя или алиас `releases` в
 * запросе. Все столбцы с ним: во вложенном EXISTS и в JOIN голое имя
 * досталось бы чужой таблице. */
const REBIND_RELEASE_PREDICATE = (rel: string) => `(
  ${rel}.status IN ('auditing','publishing')
  OR ${rel}.notice_text IS NOT NULL
  OR (${rel}.status = 'published' AND (${rel}.notified_at IS NULL OR ${rel}.notified_at < 0))
  OR (${rel}.pr_url IS NOT NULL AND ${rel}.pr_state IN ('open','closed','merging'))
  OR ${HAS_CLEANUP_MARK(rel)}
)`;

const NOT_DETACHED_ROLE = (col: string) =>
  `NOT EXISTS (SELECT 1 FROM thread_roles r WHERE r.thread_id = ${col} AND r.role = 'none')`;

export class DelegationStore {
  private readonly db: Database;

  /** §18.5: действующие хуки событий и каталог их запуска — назначает
   * сервер после разбора настройки `eventHooks`; провайдер синхронный
   * (сопоставление — внутри транзакции перехода). null — хуков нет,
   * события в таблицу пишутся всё равно. */
  eventHooksProvider:
    | (() => { hooks: EventHookSetting[]; cwd: string } | null)
    | null = null;

  /** §19.1 (r33): the server wires the helper cascade here — every
   * delegation that leaves the active statuses cancels its helpers
   * (`done`/`reissued` fire as no-ops when no helper is left). */
  onDelegationFinished?: (id: number, status: DelegationStatus) => void;

  /** §28.2 п. 3: Resolver для таймаута узлов по умолчанию из node_policy */
  private nodeTimeoutResolver?: (node: string, projectId?: string | null) => number;

  setNodeTimeoutResolver(
    resolver?: (node: string, projectId?: string | null) => number,
  ): void {
    this.nodeTimeoutResolver = resolver;
  }

  /** §32.5 (PLUG-398): наблюдатель-сверка shadow подписан на события
   * (review.verdict, release.*, pr.merged, delegation.done, delegation.result) — вызывается
   * в ТОЙ ЖЕ транзакции, что и запись события; исключения глушатся:
   * сверка никогда не ломает штатный переход. */
  get eventObserver(): EventObserver | null {
    return EVENT_OBSERVERS.get(this.db) ?? null;
  }
  set eventObserver(fn: EventObserver | null) {
    if (fn) EVENT_OBSERVERS.set(this.db, fn);
    else EVENT_OBSERVERS.delete(this.db);
  }

  /** Вызов наблюдателя §32.5; исключения глушатся. Внутренние сигналы
   * (`delegation.result`) идут только сюда, в таблицу events не пишутся. */
  private notifyEventObserver(kind: string, doc: Record<string, unknown>): void {
    const fn = this.eventObserver;
    if (!fn) return;
    try {
      fn(kind, doc);
    } catch {
      // §32.5: сверка shadow не ломает штатный переход
    }
  }

  constructor(db: Database) {
    this.db = guardDatabase(db);
  }

  /** custom-roles §2 (PLUG-539): does the schema already carry the
   * migration-82 binding column? Partial schemas (upgrade fixtures) keep
   * the pre-82 writes; a positive answer is cached. */
  private rolePackColumnsCache = new Map<string, boolean>();
  private hasColumn(table: string, column: string): boolean {
    const key = `${table}.${column}`;
    if (this.rolePackColumnsCache.get(key)) return true;
    const has = (
      this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]
    ).some((c) => c.name === column);
    if (has) this.rolePackColumnsCache.set(key, true);
    return has;
  }

  /** §32.5.2: одна транзакция на «оценку + следование» зеркала. */
  inTransaction<R>(fn: () => R): R {
    return this.db.transaction(fn)();
  }

  private delegationRolePackColumnsPresent(): boolean {
    const names = new Set(
      (this.db.prepare(`PRAGMA table_info(delegations)`).all() as Array<{ name: string }>).map((r) => r.name),
    );
    return [
      "role_pack",
      "role_pack_rev",
      "role_pack_base_sha",
      "role_pack_target_url",
      "role_pack_target_branch",
    ].every((name) => names.has(name));
  }

  insert(input: {
    taskKey: string;
    taskId?: string;
    projectId?: string;
    coordinatorThreadId: string;
    level: string;
    route: string;
    preset: string;
    provider: string;
    round?: number;
    continueFrom?: string | null;
    /** §2.3: set when the dispatch named an explicit `--route`/`--preset`. */
    explicitRoute?: boolean;
    /** §4.1 r28: «задача без кода» (`delegate --no-code`). */
    noCode?: boolean;
    /** §20.1 п.4: the attach spec JSON — `{"paths","from"}`. */
    attach?: string | null;
    /** custom-roles §12.1 п.5: pinned role pack round (all five columns). */
    rolePack?: {
      packId: string;
      rev: number;
      baseSha: string;
      targetUrl: string | null;
      targetBranch: string | null;
    } | null;
    /** Test helper: explicit creation timestamp */
    now?: number;
  }): DelegationRow {
    const now = input.now ?? Date.now();
    const hasRolePackColumns = this.delegationRolePackColumnsPresent();
    if (!hasRolePackColumns && input.rolePack) {
      throw new Error("delegations role_pack columns are missing (migration 82)");
    }
    const info = this.db
      .prepare(
        `INSERT INTO delegations (
          task_key, task_id, project_id, coordinator_thread_id, level, route,
          preset, provider, status, round, continue_from, explicit_route,
          no_code, attach${hasRolePackColumns ? `, role_pack, role_pack_rev, role_pack_base_sha,
          role_pack_target_url, role_pack_target_branch` : ""}, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'dispatching', ?, ?, ?, ?, ?${hasRolePackColumns ? ", ?, ?, ?, ?, ?" : ""}, ?, ?)`,
      )
      .run(
        normalizeTaskKey(input.taskKey),
        input.taskId ?? null,
        input.projectId ?? null,
        input.coordinatorThreadId,
        input.level,
        input.route,
        input.preset,
        input.provider,
        input.round ?? 1,
        input.continueFrom ?? null,
        input.explicitRoute ? 1 : 0,
        input.noCode ? 1 : 0,
        input.attach ?? null,
        ...(hasRolePackColumns ? [
          input.rolePack?.packId ?? null,
          input.rolePack?.rev ?? null,
          input.rolePack?.baseSha ?? null,
          input.rolePack?.targetUrl ?? null,
          input.rolePack?.targetBranch ?? null,
        ] : []),
        now,
        now,
      );
    return this.get(Number(info.lastInsertRowid))!;
  }

  /** ADR-0049 п.2: insert the first release-audit delegation and bind the
   * release's current/root audit ids plus durable packet input in ONE
   * SQLite transaction, before any spawn await. */
  insertReleaseAuditBinding(
    releaseId: number,
    input: {
      taskKey: string;
      taskId?: string;
      projectId?: string;
      coordinatorThreadId: string;
      level: string;
      route: string;
      preset: string;
      provider: string;
      round?: number;
      continueFrom?: string | null;
      explicitRoute?: boolean;
      noCode?: boolean;
      attach?: string | null;
      now?: number;
    },
    binding: {
      auditPacketPath: string;
      auditHeadSha: string;
    },
  ): DelegationRow {
    return this.db.transaction(() => {
      const row = this.insert(input);
      const now = Date.now();
      const info = this.db
        .prepare(
          `UPDATE releases SET audit_delegation_id = ?, audit_root_delegation_id = ?,
           audit_packet_path = ?, audit_head_sha = ?, updated_at = ?
           WHERE id = ? AND status = 'auditing'`,
        )
        .run(
          row.id,
          row.id,
          binding.auditPacketPath,
          binding.auditHeadSha,
          now,
          releaseId,
        );
      if (info.changes === 0) {
        throw new Error(`release ${releaseId} is not auditing`);
      }
      return row;
    })();
  }

  get(id: number): DelegationRow | undefined {
    return this.db.prepare(`SELECT * FROM delegations WHERE id = ?`).get(id) as
      | DelegationRow
      | undefined;
  }

  byThreadId(threadId: string): DelegationRow | undefined {
    return this.db
      .prepare(`SELECT * FROM delegations WHERE thread_id = ? ORDER BY id DESC LIMIT 1`)
      .get(threadId) as DelegationRow | undefined;
  }

  activeByTaskKey(taskKey: string): DelegationRow | undefined {
    return this.db
      .prepare(
        `SELECT * FROM delegations
         WHERE task_key = ? AND status IN ('dispatching','running')`,
      )
      .get(normalizeTaskKey(taskKey)) as DelegationRow | undefined;
  }

  hasActiveDelegation(taskKey: string): boolean {
    return Boolean(this.activeByTaskKey(taskKey));
  }

  list(filter: { coordinatorThreadId?: string; status?: string } = {}): DelegationRow[] {
    const where: string[] = [];
    const args: unknown[] = [];
    if (filter.coordinatorThreadId) {
      where.push(`coordinator_thread_id = ?`);
      args.push(filter.coordinatorThreadId);
    }
    if (filter.status) {
      where.push(`status = ?`);
      args.push(filter.status);
    }
    const sql =
      `SELECT * FROM delegations` +
      (where.length ? ` WHERE ${where.join(" AND ")}` : "") +
      ` ORDER BY id DESC`;
    return this.db.prepare(sql).all(...args) as DelegationRow[];
  }

  /** Counts per status, e.g. `{ running: 2, done: 4 }`. */
  countsByStatus(): Record<string, number> {
    const rows = this.db
      .prepare(`SELECT status, COUNT(*) AS n FROM delegations GROUP BY status`)
      .all() as { status: string; n: number }[];
    return Object.fromEntries(rows.map((r) => [r.status, r.n]));
  }

  activeCount(opts?: { projectId?: string | null }): number {
    if (opts?.projectId) {
      const row = this.db
        .prepare(
          `SELECT COUNT(*) AS n FROM delegations WHERE status IN ('dispatching','running') AND project_id = ?`,
        )
        .get(opts.projectId) as { n: number };
      return row.n;
    }
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM delegations WHERE status IN ('dispatching','running')`,
      )
      .get() as { n: number };
    return row.n;
  }

  activeCountByLevel(
    level: string,
    opts?: { projectId?: string | null },
  ): number {
    if (opts?.projectId) {
      const row = this.db
        .prepare(
          `SELECT COUNT(*) AS n FROM delegations
           WHERE level = ? AND status IN ('dispatching','running') AND project_id = ?`,
        )
        .get(level, opts.projectId) as { n: number };
      return row.n;
    }
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM delegations
         WHERE level = ? AND status IN ('dispatching','running')`,
      )
      .get(level) as { n: number };
    return row.n;
  }

  /**
   * Executor heuristic (§3): a `dispatching` row with no `thread_id` younger
   * than `freshSince` in the same bb project means a dispatch is in flight
   * whose executor thread is not linked yet — a root thread in that window
   * may be that executor. A row the thread itself created does not count:
   * the dispatcher is the coordinator, not the executor.
   */
  hasFreshDispatching(
    freshSince: number,
    scope: { projectId: string; excludingThreadId: string },
  ): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 AS x FROM delegations
         WHERE status = 'dispatching' AND thread_id IS NULL AND created_at > ?
           AND project_id IS ? AND coordinator_thread_id IS NOT ?
         LIMIT 1`,
      )
      .get(freshSince, scope.projectId, scope.excludingThreadId) as
      | { x: number }
      | undefined;
    return row !== undefined;
  }

  setThreadInfo(id: number, threadId: string, taskId?: string): void {
    this.db
      .prepare(
        `UPDATE delegations SET thread_id = ?, task_id = COALESCE(?, task_id),
           queued_at = NULL, updated_at = ?
         WHERE id = ?`,
      )
      .run(threadId, taskId ?? null, Date.now(), id);
  }

  setStatus(id: number, status: DelegationStatus): void {
    this.db.transaction(() => {
      const at = Date.now();
      this.db
        .prepare(
          `UPDATE delegations SET status = ?, updated_at = ?,
           finished_at = CASE
             WHEN ? IN ('done','failed','stalled','quota','cancelled') THEN ?
             WHEN ? = 'running' THEN NULL
             ELSE finished_at END
           WHERE id = ?`,
        )
        .run(status, at, status, at, status, id);
      const row = this.get(id);
      if (row) this.emitDelegationTransition(row, status, at);
    })();
    if (status !== "dispatching" && status !== "running") {
      this.onDelegationFinished?.(id, status);
    }
  }

  /**
   * `UPDATE … SET status = to WHERE id = ? AND status = from` — the §4 step 6
   * guard: a delegation cancelled mid-dispatch is never flipped back to
   * `running`. Returns true when the row moved.
   */
  setStatusIf(
    id: number,
    from: DelegationStatus,
    to: DelegationStatus,
    /** §18.5: у делегирования ревью — прочитанный вердикт (r31) для
     * события review.verdict в той же транзакции. */
    opts?: {
      reviewVerdict?: { verdict: string; blockers: number | null; findings?: unknown; target?: "code" | "design" | "spec" };
      onVerdictClaimed?: () => void;
    },
  ): boolean {
    const moved = this.db.transaction(() => {
      if (to === "done") {
        const cur = this.get(id);
        if (!cur || cur.setup_errors.includes('"step":"coordinator-cancel-pending"')) {
          return false;
        }
      }
      const at = Date.now();
      const info = this.db
        .prepare(
          `UPDATE delegations SET status = ?, updated_at = ?,
           finished_at = CASE
             WHEN ? IN ('done','failed','stalled','quota','cancelled') THEN ?
             WHEN ? = 'running' THEN NULL
             ELSE finished_at END
           WHERE id = ? AND status = ?`,
        )
        .run(to, at, to, at, to, id, from);
      if (info.changes === 0) return false;
      const row = this.get(id);
      if (row) this.emitDelegationTransition(row, to, at, opts);
      return true;
    })();
    if (moved && to !== "dispatching" && to !== "running") {
      this.onDelegationFinished?.(id, to);
    }
    return moved;
  }

  /** Parse setup_errors defensively; corrupt JSON means no positive proof. */
  private setupErrorsOf(row: DelegationRow): SetupError[] | null {
    try {
      const parsed = JSON.parse(row.setup_errors) as unknown;
      return Array.isArray(parsed) ? (parsed as SetupError[]) : null;
    } catch {
      return null;
    }
  }

  /** §5.4/§15.2: terminal statuses whose reissue decision is still in
   * flight get the durable negative marker in the SAME UPDATE as the
   * status move. Explicit final paths use finalizeChain/markFailedFinal. */
  private withReissueDecisionPending(row: DelegationRow): string {
    const parsed = this.setupErrorsOf(row) ?? [];
    const kept = parsed.filter(
      (e) =>
        e?.step !== "reissue-decision-pending" &&
        e?.step !== "chain-exhausted",
    );
    kept.push({ step: "reissue-decision-pending", message: "watchdog" });
    return JSON.stringify(kept);
  }

  /** §5.4 r34.38: mark a terminal outcome as reissue-undecided in one
   * conditional UPDATE with the status/finished_at transition. */
  setOutcomeStatus(
    id: number,
    status: "stalled" | "quota" | "failed",
    at = Date.now(),
  ): boolean {
    const allowedFrom =
      status === "failed"
        ? ["running", "dispatching"]
        : ["running", "dispatching", "failed"];
    let wasActive = false;
    const moved = this.db.transaction(() => {
      const row = this.get(id);
      if (!row || !allowedFrom.includes(row.status)) {
        return false;
      }
      wasActive = row.status === "running" || row.status === "dispatching";
      const errors = this.withReissueDecisionPending(row);
      const marks = allowedFrom.map(() => "?").join(",");
      const info = this.db
        .prepare(
          `UPDATE delegations SET status = ?, updated_at = ?, finished_at = ?,
             setup_errors = ?
           WHERE id = ? AND status IN (${marks})`,
        )
        .run(status, at, at, errors, id, ...allowedFrom);
      if (info.changes === 0) return false;
      const fresh = this.get(id);
      if (fresh) this.emitDelegationTransition(fresh, status, at);
      return true;
    })();
    if (moved && wasActive) {
      this.onDelegationFinished?.(id, status);
    }
    return moved;
  }

  /** §5.4 r34.38: one durable finality marker. The row keeps its terminal
   * status; the decision timestamp is embedded as `<reason>@<unix-ms>`. */
  finalizeChain(
    id: number,
    status: "stalled" | "quota" | "failed",
    reason: string,
    at = Date.now(),
    allowedFrom: readonly DelegationStatus[] = [
      "running",
      "dispatching",
      "stalled",
      "quota",
      "failed",
    ],
  ): boolean {
    let wasActive = false;
    const moved = this.db.transaction(() => {
      const row = this.get(id);
      if (!row || !allowedFrom.includes(row.status)) {
        return false;
      }
      if (this.findSetupError(row, "coordinator-cancel") ||
          this.findSetupError(row, "coordinator-cancel-pending")) {
        return false;
      }
      wasActive = row.status === "running" || row.status === "dispatching";
      const parsed = this.setupErrorsOf(row) ?? [];
      const kept = parsed.filter(
        (e) =>
          e?.step !== "reissue-pending" &&
          e?.step !== "reissue-decision-pending" &&
          e?.step !== TASK_PROJECT_WAIT_STEP &&
          e?.step !== "chain-exhausted",
      );
      kept.push({ step: "chain-exhausted", message: `${reason}@${at}` });
      const marks = allowedFrom.map(() => "?").join(",");
      const info = this.db
        .prepare(
          `UPDATE delegations SET status = ?, updated_at = ?,
             finished_at = COALESCE(finished_at, ?), setup_errors = ?
           WHERE id = ? AND status IN (${marks})
             AND setup_errors NOT LIKE '%"step":"coordinator-cancel"%'
             AND setup_errors NOT LIKE '%"step":"coordinator-cancel-pending"%'`,
        )
        .run(status, at, at, JSON.stringify(kept), id, ...allowedFrom);
      if (info.changes === 0) return false;
      const fresh = this.get(id);
      if (fresh) this.emitDelegationTransition(fresh, status, at);
      return true;
    })();
    if (moved && wasActive) {
      this.onDelegationFinished?.(id, status);
    }
    return moved;
  }

  /** §5.4 r34.38: failed without autoFallback is final in the same UPDATE
   * that can still own the row — no intermediate «undecided» state. */
  markFailedFinal(
    id: number,
    reason = "auto-fallback-off",
    at = Date.now(),
    allowedFrom?: readonly DelegationStatus[],
  ): boolean {
    return this.finalizeChain(id, "failed", reason, at, allowedFrom);
  }

  /**
   * §20.1 п.5 (r34.4): park/unpark a `dispatching` row behind a busy
   * `maxActive` route — `queued_at` keeps the first-come order across
   * retries (a re-check does not re-stamp).
   */
  setQueuedAt(id: number, at: number | null): void {
    this.db.transaction(() => {
      const row = this.get(id);
      if (!row || row.status !== "dispatching" || row.thread_id != null ||
          this.findSetupError(row, "coordinator-cancel-pending")) return;
      let errors: SetupError[] = [];
      try {
        const parsed = JSON.parse(row.setup_errors) as unknown;
        if (Array.isArray(parsed)) errors = parsed as SetupError[];
      } catch {
        errors = [];
      }
      if (at == null) {
        errors = errors.filter((e) => e?.step !== "queue-waiting");
      } else if (!errors.some((e) => e?.step === "queue-waiting")) {
        errors.push({
          step: "queue-waiting",
          message: "busy route queue; spawn not started",
        });
      }
      this.db
        .prepare(
          `UPDATE delegations SET queued_at = ?, setup_errors = ?, updated_at = ? WHERE id = ?`,
        )
        .run(at, JSON.stringify(errors), Date.now(), id);
    })();
  }

  hasQueueClaim(row: DelegationRow): boolean {
    return row.queued_at != null || Boolean(this.findSetupError(row, "queue-waiting"));
  }

  /** ADR-0049: leaving the busy-route queue is the exact CAS boundary
   * between proven pre-spawn and a possible server-side spawn. The marker
   * and `queued_at` are removed together only while the row is still an
   * unspawned dispatching record. False means cancellation/state ownership
   * won the race and the caller must not enter the network spawn. */
  clearQueueWaitingForSpawn(id: number): boolean {
    return this.db.transaction(() => {
      const row = this.get(id);
      if (!row) return false;
      let errors: SetupError[] = [];
      try {
        const parsed = JSON.parse(row.setup_errors) as unknown;
        if (Array.isArray(parsed)) errors = parsed as SetupError[];
      } catch {
        errors = [];
      }
      if (errors.some((e) => e?.step === "coordinator-cancel-pending" || e?.step === "dispatch-unknown")) return false;
      if (row.queued_at == null && !errors.some((e) => e?.step === "queue-waiting")) return false;
      const kept = errors.filter((e) => e?.step !== "queue-waiting");
      const info = this.db
        .prepare(
          `UPDATE delegations SET queued_at = NULL, setup_errors = ?, updated_at = ?
           WHERE id = ? AND status = 'dispatching' AND thread_id IS NULL
             AND (queued_at IS NOT NULL OR setup_errors LIKE '%"step":"queue-waiting"%')`,
        )
        .run(JSON.stringify(kept), Date.now(), id);
      return info.changes > 0;
    })();
  }

  /** ADR-0049 pre-spawn cancellation of a busy-route queue row. When the
   * durable marker is still present this transaction itself is the CAS win:
   * no spawn can have started, so the unique-index holder may become
   * terminal immediately. Manual coordinator cancellation also records the
   * self-cancel delivery marker atomically. */
  cancelQueuedPreSpawn(
    id: number,
    actor: string,
    opts: { selfCancel?: boolean } = {},
  ): boolean {
    const cancelled = this.db.transaction(() => {
      const row = this.get(id);
      if (!row || row.status !== "dispatching" || row.thread_id != null) {
        return false;
      }
      let errors: SetupError[] = [];
      try {
        const parsed = JSON.parse(row.setup_errors) as unknown;
        if (Array.isArray(parsed)) errors = parsed as SetupError[];
      } catch {
        errors = [];
      }
      if (!errors.some((e) => e?.step === "queue-waiting")) return false;
      errors = errors.filter(
        (e) =>
          e?.step !== "queue-waiting" &&
          e?.step !== TASK_PROJECT_WAIT_STEP &&
          e?.step !== "coordinator-cancel-pending" &&
          e?.step !== "coordinator-cancel",
      );
      errors.push({ step: "coordinator-cancel", message: actor });
      const at = Date.now();
      const noticeSql = opts.selfCancel
        ? ", result_notified_at = ?, result_notice = 'self-cancel'"
        : "";
      const args: unknown[] = [JSON.stringify(errors), at, at];
      if (opts.selfCancel) args.push(at);
      const info = this.db
        .prepare(
          `UPDATE delegations SET status = 'cancelled', queued_at = NULL,
             setup_errors = ?, updated_at = ?, finished_at = ?${noticeSql}
           WHERE id = ? AND status = 'dispatching' AND thread_id IS NULL
             AND setup_errors LIKE '%"step":"queue-waiting"%'`,
        )
        .run(...args, id);
      if (info.changes === 0) return false;
      const fresh = this.get(id);
      if (fresh) this.emitDelegationTransition(fresh, "cancelled", at);
      return true;
    })();
    if (cancelled) {
      this.onDelegationFinished?.(id, "cancelled");
    }
    return cancelled;
  }

  /**
   * ADR-0049 / release §2 п.4: atomically verify that the release associated
   * with this audit chain root is still in status 'auditing' before spawning.
   * If the release is terminal (failed/rejected/publishing/published) or missing,
   * cancel the pre-spawn delegation immediately and return false to forbid spawn.
   */
  verifyAuditingReleaseForSpawn(delegationId: number, rootId: number): boolean {
    let cancelled = false;
    const allowed = this.db.transaction(() => {
      const row = this.get(delegationId);
      if (!row || row.status === "cancelled") return false;
      if (row.status !== "dispatching" || row.thread_id != null) return false;

      const release = this.db
        .prepare(
          `SELECT status FROM releases
           WHERE COALESCE(audit_root_delegation_id, audit_delegation_id) = ?
           ORDER BY id DESC LIMIT 1`,
        )
        .get(rootId) as { status: string } | undefined;

      if (release && release.status === "auditing") {
        return true;
      }

      let errors: SetupError[] = [];
      try {
        const parsed = JSON.parse(row.setup_errors) as unknown;
        if (Array.isArray(parsed)) errors = parsed as SetupError[];
      } catch {
        errors = [];
      }
      errors = errors.filter(
        (e) =>
          e?.step !== "coordinator-cancel-pending" &&
          e?.step !== "coordinator-cancel" &&
          e?.step !== "queue-waiting",
      );
      errors.push({ step: "coordinator-cancel", message: "release-terminal" });
      const at = Date.now();
      const info = this.db
        .prepare(
          `UPDATE delegations SET status = 'cancelled', queued_at = NULL,
             setup_errors = ?, updated_at = ?, finished_at = ?
           WHERE id = ? AND status = 'dispatching' AND thread_id IS NULL`,
        )
        .run(JSON.stringify(errors), at, at, delegationId);

      if (info.changes > 0) {
        cancelled = true;
        const fresh = this.get(delegationId);
        if (fresh) this.emitDelegationTransition(fresh, "cancelled", at);
      }
      return false;
    })();
    if (cancelled) {
      this.onDelegationFinished?.(delegationId, "cancelled");
    }
    return allowed;
  }

  setContinueFrom(id: number, sha: string | null): void {
    this.db
      .prepare(
        `UPDATE delegations SET continue_from = ?, updated_at = ? WHERE id = ?`,
      )
      .run(sha, Date.now(), id);
  }

  /**
   * §20.1 п.5 (r34.4): a skipped or timed-out route hands the SAME
   * dispatching row to the next chain route — only while the row is
   * still `dispatching` with no thread (the route is not yet burned).
   * `explicit_route` drops with the caller's pick: the new route is
   * plugin-chosen, so a later advance/reissue walks the chain from
   * its position instead of restarting into the burned route.
   */
  updateRoute(
    id: number,
    next: { route: string; preset: string; provider: string; presetSnapshot?: PresetSnapshot },
    expected?: DelegationRow,
  ): boolean {
    return this.db.transaction(() => {
      const row = this.get(id);
      if (!row || row.status !== "dispatching" || row.thread_id != null ||
          this.findSetupError(row, "coordinator-cancel-pending") ||
          this.findSetupError(row, "dispatch-unknown")) return false;
      if (expected && (row.route !== expected.route ||
          (this.hasQueueClaim(expected) && !this.hasQueueClaim(row)))) return false;
      if (row.queued_at != null && !this.findSetupError(row, "queue-waiting")) {
        this.setQueuedAt(id, row.queued_at);
      }
      const attach = next.presetSnapshot
        ? withPresetSnapshot(row.attach, next.presetSnapshot, "policy")
        : withoutPresetSnapshot(row.attach);
      return this.db.prepare(
        `UPDATE delegations SET route = ?, preset = ?, provider = ?,
           queued_at = NULL, explicit_route = 0, attach = ?, updated_at = ?
         WHERE id = ?`,
      ).run(next.route, next.preset, next.provider, attach, Date.now(), id).changes > 0;
    })();
  }

  /** Persist a proven pre-spawn refusal before releasing the task slot. */
  failUnspawnedDelegation(expected: DelegationRow, error: OrchestratorError): boolean {
    const { id } = expected;
    return this.db.transaction(() => {
      const row = this.get(id);
      if (!row || row.status !== "dispatching" || row.thread_id != null ||
          row.route !== expected.route || row.preset !== expected.preset ||
          row.provider !== expected.provider ||
          (this.hasQueueClaim(expected) && !this.hasQueueClaim(row)) ||
          this.findSetupError(row, "coordinator-cancel-pending") ||
          this.findSetupError(row, "dispatch-unknown")) return false;
      this.setQueuedAt(id, null);
      if (error.code === "audit-input-lost") this.clearSetupError(id, "reissue-pending");
      this.setSetupError(id, error.code, JSON.stringify({
        message: error.message,
        hint: error.hint,
        details: error.details,
      }));
      if (error.code === "audit-input-lost") {
        return this.markFailedFinal(id, "excluded:audit-input-lost", Date.now(), [
          "dispatching",
        ]);
      }
      return this.setStatusIf(id, "dispatching", "failed");
    })();
  }

  /** §33.0/§7: persist the verified preset snapshot (and any other
   * immutable attach metadata) on this delegation row. */
  setAttach(id: number, attach: string | null): void {
    this.db
      .prepare(`UPDATE delegations SET attach = ?, updated_at = ? WHERE id = ?`)
      .run(attach, Date.now(), id);
  }

  /** orchestrator §64.7 п.6 (PLUG-648): every row that may have produced a
   * public commit, in any task, project and status. */
  publicOriginRows(): DelegationRow[] {
    return this.db
      .prepare(`SELECT * FROM delegations WHERE attach LIKE '%"public_egress"%' ORDER BY id`)
      .all() as DelegationRow[];
  }

  /** §64.7 п.6: finished code reviews of a pinned public range, oldest
   * first. The verdict lives in their `attach.public_review`. */
  publicReviewRows(): DelegationRow[] {
    return this.db
      .prepare(`SELECT * FROM delegations WHERE attach LIKE '%"public_review"%' AND status = 'done' ORDER BY id`)
      .all() as DelegationRow[];
  }

  addSetupError(id: number, step: string, message: string): void {
    const row = this.get(id);
    if (!row) return;
    let errors: SetupError[] = [];
    try {
      const parsed = JSON.parse(row.setup_errors) as unknown;
      if (Array.isArray(parsed)) errors = parsed as SetupError[];
    } catch {
      // A corrupt value is overwritten rather than grown.
    }
    // One (step, message) pair is stored once — retries must not pile
    // up identical entries.
    errors = errors.filter(
      (e) => !(e?.step === step && e?.message === message),
    );
    errors.push({ step, message });
    this.db
      .prepare(`UPDATE delegations SET setup_errors = ?, updated_at = ? WHERE id = ?`)
      .run(JSON.stringify(errors), Date.now(), id);
  }

  /** Replace every entry of one step with a single durable value — used
   * for bounded retry/read counters that must survive a process restart. */
  setSetupError(id: number, step: string, message: string): void {
    const row = this.get(id);
    if (!row) return;
    let errors: SetupError[] = [];
    try {
      const parsed = JSON.parse(row.setup_errors) as unknown;
      if (Array.isArray(parsed)) errors = parsed as SetupError[];
    } catch {
      // A corrupt value is overwritten rather than grown.
    }
    errors = errors.filter((e) => e?.step !== step);
    errors.push({ step, message });
    this.db
      .prepare(`UPDATE delegations SET setup_errors = ?, updated_at = ? WHERE id = ?`)
      .run(JSON.stringify(errors), Date.now(), id);
  }

  remove(id: number): void {
    const prev = this.get(id);
    const info = this.db.prepare(`DELETE FROM delegations WHERE id = ?`).run(id);
    if (
      info.changes > 0 &&
      prev &&
      (prev.status === "dispatching" || prev.status === "running")
    ) {
      this.onDelegationFinished?.(id, "cancelled");
    }
  }

  /** All active (`dispatching`/`running`) rows, oldest first. */
  listActive(): DelegationRow[] {
    return this.db
      .prepare(
        `SELECT * FROM delegations
         WHERE status IN ('dispatching','running') ORDER BY id`,
      )
      .all() as DelegationRow[];
  }

  /**
   * §5.1: a new executor turn opened the first-response window — record its
   * start and clear the per-turn response marker.
   */
  setTurnStarted(id: number, at: number): void {
    this.db
      .prepare(
        `UPDATE delegations SET turn_started_at = ?, first_response_at = NULL,
         updated_at = ? WHERE id = ?`,
      )
      .run(at, Date.now(), id);
  }

  /** First response event of the current turn; keeps the earliest value. */
  setFirstResponse(id: number, at: number): void {
    this.db
      .prepare(
        `UPDATE delegations
         SET first_response_at = COALESCE(first_response_at, ?), updated_at = ?
         WHERE id = ?`,
      )
      .run(at, Date.now(), id);
  }

  /** Event-stream cursor (§5.1): only ever moves forward. */
  advanceLastSeq(id: number, seq: number): void {
    this.db
      .prepare(
        `UPDATE delegations SET last_seq = MAX(COALESCE(last_seq, -1), ?),
         updated_at = ? WHERE id = ?`,
      )
      .run(seq, Date.now(), id);
  }

  setApprovalNotified(id: number, at: number): void {
    this.db
      .prepare(
        `UPDATE delegations SET last_approval_notified_at = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(at, Date.now(), id);
  }

  setTimeoutNotified(id: number, at: number): void {
    this.db
      .prepare(
        `UPDATE delegations SET timeout_notified_at = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(at, Date.now(), id);
  }

  /** §5.3: a non-manual interruption ends the current turn — clear both
   * markers so `done` cannot latch and a later idle is not misread. */
  clearTurn(id: number): void {
    this.db
      .prepare(
        `UPDATE delegations SET turn_started_at = NULL, first_response_at = NULL,
         updated_at = ? WHERE id = ?`,
      )
      .run(Date.now(), id);
  }

  /** §5.3 `interrupted`: one resume has been issued. */
  bumpResume(id: number): void {
    this.db
      .prepare(
        `UPDATE delegations SET resume_count = resume_count + 1, updated_at = ?
         WHERE id = ?`,
      )
      .run(Date.now(), id);
  }

  /** §16.5: latest response-event time of the current turn (idleSeconds). */
  setLastResponse(id: number, at: number): void {
    this.db
      .prepare(
        `UPDATE delegations
         SET last_response_at = MAX(COALESCE(last_response_at, -1), ?),
         updated_at = ? WHERE id = ?`,
      )
      .run(at, Date.now(), id);
  }

  /**
   * §16.5: the coordinator was told (or could not be told — a gone
   * coordinator records `result_notified_at` with a NULL `result_notice`
   * so the delivery does not rescan forever). §25.6: `self-cancel` —
   * the coordinator's own `cancel` needs no result delivery at all.
   */
  setResultNotified(
    id: number,
    notice: "bb" | "plugin" | "legacy" | "self-cancel" | null,
  ): void {
    this.db
      .prepare(
        `UPDATE delegations SET result_notified_at = ?, result_notice = ?,
         updated_at = ? WHERE id = ?`,
      )
      .run(Date.now(), notice, Date.now(), id);
  }

  /**
   * §16.2: a `turn/started` on a finished delegation revives it — back to
   * `running`, `revived_count += 1`, and the delivery record cleared so
   * the next `done`/`cancelled` notifies again. The check for another
   * ACTIVE delegation of the same task runs inside the transaction —
   * otherwise the partial unique index throws mid-handler (PLUG-184).
   * Returns false when a sibling already owns the task.
   */
  revive(id: number): boolean {
    return this.db.transaction(() => {
      const row = this.get(id);
      if (!row) return false;
      // ADR-0049: release-audit rows are strictly one-shot. A late turn,
      // provider retry or tracker wake must never revive them — neither a
      // reissued ancestor nor any terminal or in-flight audit delegation.
      if (row.level === "release-audit") {
        return false;
      }
      // §64.5 п.1: a round behind the egress guard is one-shot as well — its
      // token, mask table and snapshot ended with it.
      if (
        parseDelegateAttach(row.attach).public_egress !== undefined &&
        attachZeroLeakLaunch(row.attach).executionMode === "snapshot-sandbox"
      ) {
        return false;
      }
      const other = this.db
        .prepare(
          `SELECT 1 AS x FROM delegations
           WHERE task_key = ? AND id <> ?
             AND status IN ('dispatching','running') LIMIT 1`,
        )
        .get(row.task_key, id) as { x: number } | undefined;
      if (other) return false;
      this.db
        .prepare(
          `UPDATE delegations SET status = 'running',
           revived_count = revived_count + 1,
           result_notified_at = NULL, result_notice = NULL,
           first_response_at = NULL, last_response_at = NULL,
           finished_at = NULL, updated_at = ?
           WHERE id = ?`,
        )
        .run(Date.now(), id);
      // §16.5: the next `done` re-opens BB's grace window — a stale
      // `result-window` marker would skip it and send over BB's notice.
      // A stale `coordinator-cancel` (PLUG-224) would keep «без отчёта»
      // wrongly suppressed on the new round. §50.2 п.9 (PLUG-608): a past
      // base refusal must neither block the reissue after a new failure
      // nor hide the comment about a new question.
      try {
        const errors = (
          JSON.parse(row.setup_errors) as { step?: string }[]
        ).filter(
          (e) =>
            e?.step !== "result-window" &&
            e?.step !== "coordinator-cancel" &&
            e?.step !== "result-base-missing" &&
            e?.step !== "result-base-missing-opt-out",
        );
        this.db
          .prepare(
            `UPDATE delegations SET setup_errors = ? WHERE id = ?`,
          )
          .run(JSON.stringify(errors), id);
      } catch {
        // A corrupt setup_errors stays as is — the window gate tolerates
        // a stale marker (its timestamp is old, i.e. already elapsed).
      }
      return true;
    })();
  }

  /**
   * §16.2: only the task's NEWEST delegation may revive — a row with a
   * bigger id is a past round that must never work again.
   */
  hasNewerForTask(taskKey: string, id: number): boolean {
    return (
      this.db
        .prepare(
          `SELECT 1 AS x FROM delegations
           WHERE task_key = ? AND id > ? LIMIT 1`,
        )
        .get(taskKey, id) !== undefined
    );
  }

  /**
   * §16.5 exactly-once (PLUG-184): the in-flight delivery marker —
   * `UPDATE … WHERE` is atomic, so a second caller (event vs reconcile
   * pass, or a second plugin process) sees the claim and leaves.
   * `updated_at` doubles as the claim's time: a crash mid-delivery
   * leaves the `-1` until it goes stale — the same predicate that
   * `listPendingResult` rescans lets the claim be TAKEN again after
   * two minutes, so a killed send cannot lose the result (PLUG-190).
   */
  claimResultDelivery(id: number): boolean {
    const staleBefore = Date.now() - 120_000;
    const info = this.db
      .prepare(
        `UPDATE delegations SET result_notified_at = -1, updated_at = ?
         WHERE id = ? AND (
           result_notified_at IS NULL
           OR (result_notified_at = -1 AND updated_at < ?)
         )`,
      )
      .run(Date.now(), id, staleBefore);
    return info.changes > 0;
  }

  /** A claimed delivery failed before the send — release it for a retry. */
  releaseResultClaim(id: number): void {
    this.db
      .prepare(
        `UPDATE delegations SET result_notified_at = NULL
         WHERE id = ? AND result_notified_at = -1`,
      )
      .run(id);
  }

  /** §16.5: `done`/`cancelled` rows whose result was not delivered yet —
   * plus claims that went stale (a crash mid-delivery). */
  listPendingResult(): DelegationRow[] {
    return this.db
      .prepare(
        `SELECT * FROM delegations
         WHERE status IN ('done','cancelled') AND (
           result_notified_at IS NULL
           OR (result_notified_at = -1 AND updated_at < ?)
         )
         ORDER BY id`,
      )
      .all(Date.now() - 120_000) as DelegationRow[];
  }

  /** §16.5 rollout (PLUG-193 #4): rows already terminal when the
   * delivery migration ran — the last_seq sync scope. A row closed
   * after the rollout (`result_notice` unset/'plugin'/'bb') is never
   * force-advanced: its post-cursor turns are real and go through the
   * §16.2 wake rule. */
  listLegacyTerminal(): DelegationRow[] {
    return this.db
      .prepare(
        `SELECT * FROM delegations
         WHERE result_notice = 'legacy' AND thread_id IS NOT NULL
         ORDER BY id`,
      )
      .all() as DelegationRow[];
  }

  /** Terminal rows that still name a thread — the §16.2 wake scan
   * scope (PLUG-193 #3; a stale cursor would let a HISTORICAL turn
   * revive or suppress them, PLUG-190). */
  listTerminalWithThread(): DelegationRow[] {
    return this.db
      .prepare(
        `SELECT * FROM delegations
         WHERE status NOT IN ('dispatching','running')
           AND thread_id IS NOT NULL
         ORDER BY id`,
      )
      .all() as DelegationRow[];
  }

  /** Distinct coordinator threads the store knows — the §16.5 reminder's scope. */
  coordinatorThreadIds(): string[] {
    const rows = this.db
      .prepare(`SELECT DISTINCT coordinator_thread_id AS t FROM delegations`)
      .all() as { t: string }[];
    return rows.map((r) => r.t);
  }

  /** §17.2 (мелко 6): coordinator threads that still own an ACTIVE
   * delegation — the post-compaction reminder polls only these, not the
   * whole history of coordinators every minute. */
  activeCoordinatorThreadIds(): string[] {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT coordinator_thread_id AS t FROM delegations
         WHERE status IN ('dispatching','running')
           AND ${NOT_DETACHED_ROLE("coordinator_thread_id")}`,
      )
      .all() as { t: string }[];
    return rows.map((r) => r.t);
  }

  private alertCoordinatorWorktrees(
    projectId: string | null,
    repoRoot: string | null,
    hostScope: RepoHostScope,
  ): Array<{ t: string; u: number; p: string | null }> {
    if (!repoRoot) {
      if (!projectId || hostScope.hostId != null) return [];
      return this.db
        .prepare(
          `SELECT coordinator_thread_id AS t, updated_at AS u, project_id AS p
           FROM coordinator_worktrees
           WHERE state = 'active' AND project_id = ?
             AND ${NOT_DETACHED_ROLE("coordinator_thread_id")}`,
        )
        .all(projectId) as { t: string; u: number; p: string | null }[];
    }
    // §7/§35.7: маршрутизируют только ДЕЙСТВУЮЩИЕ привязки. Недействующие
    // `remove_pending`, `env-removed` и `removed` остаются в журнале, но не
    // выбирают адресата (аудит выкладки PLUG-457: запись `env-removed` от
    // чужого проекта больше не пробуждает координатора).
    const worktrees = this.db
      .prepare(
        `SELECT coordinator_thread_id AS t, updated_at AS u, repo_root AS root,
                host_id AS h, project_id AS p
         FROM coordinator_worktrees
         WHERE state IN ('active', 'archive_pending', 'held')
           AND repo_root IS NOT NULL
           AND ${NOT_DETACHED_ROLE("coordinator_thread_id")}`,
      )
      .all() as { t: string; u: number; root: string; h: string | null; p: string | null }[];
    return worktrees.filter(
      (row) =>
        hostScopeIncludesHost(row.h, hostScope) &&
        canonicalStoredRepoRoot(row.root, hostScope) === repoRoot,
    );
  }

  private releaseHostMatches(
    hostId: string | null,
    hostScope: RepoHostScope,
  ): boolean {
    return Boolean(hostId) && hostId === hostScope.hostId && hostScopeIsLocal(hostScope);
  }

  alertActiveCoordinatorThreadIds(
    opts: {
      projectId?: string | null;
      repoRoot?: string | null;
      now?: number;
      isShadowProject?: (projectId: string | null) => boolean;
    } & RepoHostScope = {},
  ): string[] {
    type Activity = {
      at: number;
      projectHit: boolean;
      repoHit: boolean;
      /** §35.7: проекты, в которых у координатора ЕСТЬ активная работа
       * (раздача, задача очереди, локальная выкладка). Привязка
       * `coordinator_worktrees` к проекту A действует, только если работа
       * идёт в этом же проекте (или в проекте проверки) — иначе запись от
       * чужого проекта пробуждала бы завершённого координатора. */
      activeProjects: Set<string>;
    };
    const projectId = opts.projectId || null;
    const repoRoot = opts.repoRoot ? normalizeWorktreePath(opts.repoRoot) : null;
    const activity = new Map<string, Activity>();
    const touch = (threadId: string, at: number): Activity | undefined => {
      if (!threadId) return undefined;
      const cur = activity.get(threadId) ?? {
        at: 0,
        projectHit: false,
        repoHit: false,
        activeProjects: new Set<string>(),
      };
      cur.at = Math.max(cur.at, at || 0);
      activity.set(threadId, cur);
      return cur;
    };

    const delegations = this.db
      .prepare(
        `SELECT coordinator_thread_id AS t, project_id AS p, updated_at AS u
         FROM delegations WHERE status IN ('dispatching','running')
           AND ${NOT_DETACHED_ROLE("coordinator_thread_id")}`,
      )
      .all() as { t: string; p: string | null; u: number }[];
    for (const row of delegations) {
      const cur = touch(row.t, row.u);
      if (!cur) continue;
      if (row.p) cur.activeProjects.add(row.p);
      if (projectId && row.p === projectId) cur.projectHit = true;
    }

    // §35.7 п.2 (PLUG-509): exclude task_queue.updated_at (bumped every 60s by
    // shadow-reconcile). Compute realAt from entered_at, latest task_transitions
    // and latest delegation activity; skip stale (>24h) shadow rows.
    const nowMs = opts.now ?? Date.now();
    const SHADOW_STALE_MS = 24 * 3_600_000;
    const queue = this.db
      .prepare(
        `SELECT
           q.task_key AS task_key,
           q.coordinator_thread_id AS t,
           q.project_id AS p,
           q.entered_at AS entered_at,
           q.payload AS payload,
           (SELECT MAX(tr.created_at) FROM task_transitions tr WHERE tr.task_key = q.task_key) AS last_tr_at,
           (SELECT MAX(COALESCE(d.finished_at, d.updated_at, d.created_at))
            FROM delegations d
            WHERE d.task_key = q.task_key AND d.coordinator_thread_id = q.coordinator_thread_id) AS last_del_at,
           EXISTS(SELECT 1 FROM task_transitions tr WHERE tr.task_key = q.task_key AND tr.actor LIKE 'shadow:%') AS has_shadow_tr,
           EXISTS(SELECT 1 FROM task_transitions tr WHERE tr.task_key = q.task_key AND tr.actor NOT LIKE 'shadow:%') AS has_non_shadow_tr
         FROM task_queue q
         WHERE q.status IN ('running','queued')
           AND ${NOT_DETACHED_ROLE("q.coordinator_thread_id")}`,
      )
      .all() as Array<{
        task_key: string;
        t: string;
        p: string | null;
        entered_at: number | null;
        payload: string | null;
        last_tr_at: number | null;
        last_del_at: number | null;
        has_shadow_tr: number;
        has_non_shadow_tr: number;
      }>;
    for (const row of queue) {
      const realAt = Math.max(
        row.entered_at || 0,
        row.last_tr_at || 0,
        row.last_del_at || 0,
      );
      let originIsShadowAdopt = false;
      if (row.payload) {
        try {
          const parsed = JSON.parse(row.payload) as unknown;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            originIsShadowAdopt = (parsed as Record<string, unknown>).origin === "shadow-adopt";
          }
        } catch {
          // malformed payload does not mark row as shadow-adopt
        }
      }
      const isShadowRow =
        originIsShadowAdopt ||
        (Boolean(row.has_shadow_tr) && !Boolean(row.has_non_shadow_tr)) ||
        opts.isShadowProject?.(row.p) === true;
      if (isShadowRow && nowMs - realAt > SHADOW_STALE_MS) continue;
      const cur = touch(row.t, realAt);
      if (!cur) continue;
      if (row.p) cur.activeProjects.add(row.p);
      if (projectId && row.p === projectId) cur.projectHit = true;
    }

    const releases = this.db
      .prepare(
        `SELECT coordinator_thread_id, project_id, settings_project_id, repo_root, host_id, updated_at
         FROM releases WHERE status IN ('auditing','publishing')
           AND ${NOT_DETACHED_ROLE("coordinator_thread_id")}`,
      )
      .all() as Array<ReleaseRepoBinding & Pick<ReleaseRow, "updated_at">>;
    const checkoutNoticeScoped = repoRoot !== null || opts.hostId != null;
    for (const row of releases) {
      if (checkoutNoticeScoped && !this.releaseHostMatches(row.host_id, opts)) continue;
      const cur = touch(row.coordinator_thread_id, row.updated_at);
      if (!cur) continue;
      // §35.7: активность выкладки — тоже связь с проектом привязки: сама
      // выкладка идёт под `project_id`, а в режиме `checkout-notice` ещё и
      // под проектом настройки (родительский проект → вложенный репозиторий).
      if (row.project_id) cur.activeProjects.add(row.project_id);
      if (checkoutNoticeScoped && row.settings_project_id) {
        cur.activeProjects.add(row.settings_project_id);
      }
      // §35.7: a `live-checkout` notice knows only the project — the
      // recorded `project_id` is the exact one (a parent project's
      // release into a nested repo keeps `settings_project_id` of the
      // nested repo, and the `||` fallback would hide the parent's own
      // active coordinator behind an idle reserve). The checkout-notice
      // path, scoped by a copy/repo root, still keys on the settings
      // project first (the release runs under it).
      const releaseProjectMatches = checkoutNoticeScoped
        ? (row.settings_project_id || row.project_id) === projectId
        : row.project_id === projectId;
      if (projectId && releaseProjectMatches) {
        cur.projectHit = true;
      }
      // #660: новая выкладка с подтверждённым `host_id` хранит ТОЧНЫЙ
      // рабочий корень — `/.git` не снимаем. Старые записи без `host_id`
      // могли хранить каталог метаданных, для них действует legacy-правило.
      if (
        repoRoot &&
        row.repo_root &&
        canonicalReleaseRepoRoot(row.repo_root, row.host_id, opts) === repoRoot
      ) {
        cur.repoHit = true;
      }
    }

    // §35.7: привязка `coordinator_worktrees` маршрутизирует только вместе с
    // активностью в том же проекте. Запись от чужого проекта (даже действующая)
    // или недействующая (`env-removed`) не пробуждает завершённого координатора.
    const worktreeRows = this.alertCoordinatorWorktrees(projectId, repoRoot, opts);
    const worktreeProjectsByThread = new Map<string, Set<string>>();
    for (const row of worktreeRows) {
      if (!row.t) continue;
      const projects = worktreeProjectsByThread.get(row.t) ?? new Set<string>();
      if (row.p) projects.add(row.p);
      worktreeProjectsByThread.set(row.t, projects);
    }

    return [...activity.entries()]
      .filter(([threadId, row]) => {
        if (!projectId && !repoRoot) return true;
        const worktreeLinkedToActivity = [
          ...(worktreeProjectsByThread.get(threadId) ?? []),
        ].some((p) => row.activeProjects.has(p));
        return row.projectHit || row.repoHit || worktreeLinkedToActivity;
      })
      .sort((a, b) => b[1].at - a[1].at || a[0].localeCompare(b[0]))
      .map(([threadId]) => threadId);
  }

  projectCoordinatorThreadIds(
    opts: {
      projectId?: string | null;
      repoRoot?: string | null;
    } & RepoHostScope,
  ): string[] {
    const projectId = opts.projectId || null;
    const repoRoot = opts.repoRoot ? normalizeWorktreePath(opts.repoRoot) : null;
    const out: string[] = [];
    const seen = new Set<string>();
    const appendGroup = (rows: Array<{ t: string; u: number }>) => {
      rows.sort((a, b) => b.u - a.u || a.t.localeCompare(b.t));
      for (const row of rows) {
        if (!row.t || seen.has(row.t)) continue;
        seen.add(row.t);
        out.push(row.t);
      }
    };

    appendGroup(this.alertCoordinatorWorktrees(projectId, repoRoot, opts));

    const releases = this.db
      .prepare(
        `SELECT coordinator_thread_id, project_id, settings_project_id, repo_root, host_id, updated_at
         FROM releases
         WHERE ${NOT_DETACHED_ROLE("coordinator_thread_id")}`,
      )
      .all() as Array<ReleaseRepoBinding & Pick<ReleaseRow, "updated_at">>;
    const checkoutNoticeScoped = repoRoot !== null || opts.hostId != null;
    const scopedReleases = releases.filter((row) => {
      if (checkoutNoticeScoped && !this.releaseHostMatches(row.host_id, opts)) return false;
      // §35.7: a `live-checkout` fallback call knows only the project, and
      // the recorded `project_id` is the exact one. A parent project's
      // release into a nested repo keeps `settings_project_id` of the
      // nested repo, and matching on it would wake the parent's coordinator
      // for a project with no active coordinators of its own (ADR-0051).
      // The checkout-notice path, scoped by a copy/repo root, still keys
      // on the settings project as well.
      const projectHit =
        projectId !== null &&
        (checkoutNoticeScoped
          ? row.settings_project_id === projectId || row.project_id === projectId
          : row.project_id === projectId);
      const repoHit =
        repoRoot !== null &&
        row.repo_root !== null &&
        canonicalReleaseRepoRoot(row.repo_root, row.host_id, opts) === repoRoot;
      return projectHit || repoHit;
    });
    appendGroup(scopedReleases.map((row) => ({ t: row.coordinator_thread_id, u: row.updated_at })));

    const delegations = (
      this.db
        .prepare(
          `SELECT coordinator_thread_id AS t, project_id AS p, updated_at AS u
           FROM delegations
           WHERE ${NOT_DETACHED_ROLE("coordinator_thread_id")}`,
        )
        .all() as { t: string; p: string | null; u: number }[]
    ).filter((row) => projectId !== null && row.p === projectId);
    appendGroup(delegations);

    return out;
  }

  /** §35.7 п.2 (PLUG-457): тред — координатор истории, даже без строки
   * в `thread_roles`. Старый координатор по §3 создаёт делегацию/
   * очередь/выкладку/ворктри, не пописывая роль `orchestrator`; такой
   * тред в `extraThreads` `notifyOwnerLine` обязан пройти проверку
   * активной привязки к проекту, а не пропуститься как «обычный тред».
   * Один `SELECT 1 ... LIMIT 1` на таблицу, независимо от статуса. */
  isKnownCoordinatorThread(threadId: string): boolean {
    if (!threadId) return false;
    const hit = (
      table: "delegations" | "releases" | "task_queue" | "coordinator_worktrees",
    ): boolean =>
      this.db
        .prepare(`SELECT 1 FROM ${table} WHERE coordinator_thread_id = ? LIMIT 1`)
        .get(threadId) !== undefined;
    return (
      hit("delegations") ||
      hit("releases") ||
      hit("task_queue") ||
      hit("coordinator_worktrees")
    );
  }

  coordinatorThreadIdsByRecency(): string[] {
    const freshness = new Map<string, number>();
    const consider = (threadId: string | null | undefined, at: number) => {
      if (!threadId) return;
      freshness.set(threadId, Math.max(freshness.get(threadId) ?? 0, at || 0));
    };
    const queue = this.db
      .prepare(
        `SELECT coordinator_thread_id AS t, updated_at AS u FROM task_queue
         WHERE coordinator_thread_id IS NOT NULL AND coordinator_thread_id != ''
           AND ${NOT_DETACHED_ROLE("coordinator_thread_id")}`,
      )
      .all() as { t: string; u: number }[];
    for (const row of queue) consider(row.t, row.u);
    const delegations = this.db
      .prepare(
        `SELECT coordinator_thread_id AS t, updated_at AS u, id FROM delegations
         WHERE coordinator_thread_id IS NOT NULL AND coordinator_thread_id != ''
           AND ${NOT_DETACHED_ROLE("coordinator_thread_id")}`,
      )
      .all() as { t: string; u: number; id: number }[];
    for (const row of delegations) consider(row.t, Math.max(row.u, row.id));
    return [...freshness.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([threadId]) => threadId);
  }

  /** §35.7: уникальные сырые `repo_root` кандидатов (действующие
   * `coordinator_worktrees` по §7 и локальные `releases`), уже
   * отфильтрованные по хосту.
   * `server.ts` канонизирует каждый уникальный путь асинхронно ровно один
   * раз за уведомление и передаёт карту в `canonicalPaths` — хранилище не
   * обращается к ФС синхронно. */
  repoRootCandidatesForHostScope(hostScope: RepoHostScope = {}): string[] {
    const out = new Set<string>();
    const worktrees = this.db
      .prepare(
        `SELECT repo_root AS root, host_id AS h
         FROM coordinator_worktrees
         WHERE state IN ('active', 'archive_pending', 'held')
           AND repo_root IS NOT NULL AND repo_root != ''`,
      )
      .all() as { root: string; h: string | null }[];
    for (const row of worktrees) {
      if (row.root && hostScopeIncludesHost(row.h, hostScope)) out.add(row.root);
    }
    const releases = this.db
      .prepare(
        `SELECT repo_root, host_id FROM releases
         WHERE repo_root IS NOT NULL AND repo_root != ''`,
      )
      .all() as { repo_root: string; host_id: string | null }[];
    for (const row of releases) {
      if (row.repo_root && this.releaseHostMatches(row.host_id, hostScope)) {
        out.add(row.repo_root);
      }
    }
    // §35.7 п.3: `repo_path` активных локальных выкладок тоже канонизируется —
    // иначе симлинк на основную копию владельца не совпадёт со сравнением при
    // ошибке зонда Git.
    const activeReleases = this.db
      .prepare(
        `SELECT repo_path, host_id FROM releases
         WHERE status IN ('auditing','publishing')
           AND repo_path IS NOT NULL AND repo_path != ''`,
      )
      .all() as { repo_path: string; host_id: string | null }[];
    for (const row of activeReleases) {
      if (row.repo_path && this.releaseHostMatches(row.host_id, hostScope)) {
        out.add(row.repo_path);
      }
    }
    return [...out];
  }

  /** §35.7 п.3 (аудит выкладки PLUG-457): уникальные сырые `worktree_path`
   * действующих `coordinator_worktrees`, отфильтрованные по хосту.
   * Отдельно от `repoRootCandidatesForHostScope`: `worktree_path` — рабочая
   * копия, а не `repo_root` (legacy-записи каталога метаданных `/repo/.git`),
   * поэтому канонизируется без снятия суффикса `/.git` и обязана выставлять
   * ошибку доступа так же, как `repo_root`. */
  worktreePathCandidatesForHostScope(hostScope: RepoHostScope = {}): string[] {
    const rows = this.db
      .prepare(
        `SELECT worktree_path AS p, host_id AS h
         FROM coordinator_worktrees
         WHERE state IN ('active', 'archive_pending', 'held')
           AND worktree_path IS NOT NULL AND worktree_path != ''`,
      )
      .all() as { p: string; h: string | null }[];
    const out = new Set<string>();
    for (const row of rows) {
      if (row.p && hostScopeIncludesHost(row.h, hostScope)) out.add(row.p);
    }
    return [...out];
  }

  /** §35.7 / #660: уникальные ТОЧНЫЕ сохранённые пути, которые НЕЛЬЗЯ
   * канонизировать со снятием `/.git`: `releases.repo_root` (все записи;
   * новая выкладка с `host_id` хранит рабочий корень), `releases.repo_path`
   * активных выкладок и `worktree_path` действующих `coordinator_worktrees`.
   * `server.ts` канонизирует их в `canonicalPaths` без снятия суффикса. */
  exactStoredPathsForHostScope(hostScope: RepoHostScope = {}): string[] {
    const out = new Set<string>();
    const releases = this.db
      .prepare(
        `SELECT repo_root, host_id FROM releases
         WHERE repo_root IS NOT NULL AND repo_root != ''`,
      )
      .all() as { repo_root: string; host_id: string | null }[];
    for (const row of releases) {
      if (row.repo_root && this.releaseHostMatches(row.host_id, hostScope)) {
        out.add(row.repo_root);
      }
    }
    const activeReleases = this.db
      .prepare(
        `SELECT repo_path, host_id FROM releases
         WHERE status IN ('auditing','publishing')
           AND repo_path IS NOT NULL AND repo_path != ''`,
      )
      .all() as { repo_path: string; host_id: string | null }[];
    for (const row of activeReleases) {
      if (row.repo_path && this.releaseHostMatches(row.host_id, hostScope)) {
        out.add(row.repo_path);
      }
    }
    const worktrees = this.db
      .prepare(
        `SELECT worktree_path AS p, host_id AS h
         FROM coordinator_worktrees
         WHERE state IN ('active', 'archive_pending', 'held')
           AND worktree_path IS NOT NULL AND worktree_path != ''`,
      )
      .all() as { p: string; h: string | null }[];
    for (const row of worktrees) {
      if (row.p && hostScopeIncludesHost(row.h, hostScope)) out.add(row.p);
    }
    return [...out];
  }

  /** §35.7 / #660: уникальные `repo_root` действующих
   * `coordinator_worktrees` — единственные записи, где `/.git` исторически
   * мог обозначать каталог метаданных. `server.ts` канонизирует их отдельно
   * (`legacyMetaCanonicalPaths`) и снимает суффикс только у подтверждённого
   * каталога метаданных, а не у рабочего дерева `<parent>/.git`. */
  legacyMetaRepoRootCandidatesForHostScope(hostScope: RepoHostScope = {}): string[] {
    const rows = this.db
      .prepare(
        `SELECT repo_root AS root, host_id AS h
         FROM coordinator_worktrees
         WHERE state IN ('active', 'archive_pending', 'held')
           AND repo_root IS NOT NULL AND repo_root != ''`,
      )
      .all() as { root: string; h: string | null }[];
    const out = new Set<string>();
    for (const row of rows) {
      if (row.root && hostScopeIncludesHost(row.h, hostScope)) out.add(row.root);
    }
    return [...out];
  }

  projectIdsForNormalizedRepoRoot(
    canonicalRepoRoot: string,
    hostScope: RepoHostScope = {},
  ): string[] {
    const repoRoot = normalizeWorktreePath(canonicalRepoRoot);
    const ids = new Set<string>();
    const worktrees = this.db
      .prepare(
        `SELECT project_id AS p, repo_root AS root, host_id AS h
         FROM coordinator_worktrees
         WHERE state IN ('active', 'archive_pending', 'held')
           AND repo_root IS NOT NULL`,
      )
      .all() as { p: string | null; root: string | null; h: string | null }[];
    for (const row of worktrees) {
      if (
        row.p &&
        row.root &&
        hostScopeIncludesHost(row.h, hostScope) &&
        canonicalStoredRepoRoot(row.root, hostScope) === repoRoot
      ) {
        ids.add(row.p);
      }
    }
    const releases = this.db
      .prepare(
        `SELECT project_id, settings_project_id, repo_root, host_id
         FROM releases WHERE repo_root IS NOT NULL`,
      )
      .all() as Array<Omit<ReleaseRepoBinding, "coordinator_thread_id">>;
    for (const row of releases) {
      const projectId = row.settings_project_id || row.project_id;
      if (
        projectId &&
        row.repo_root &&
        canonicalReleaseRepoRoot(row.repo_root, row.host_id, hostScope) === repoRoot &&
        this.releaseHostMatches(row.host_id, hostScope)
      ) {
        ids.add(projectId);
      }
    }
    return [...ids].sort();
  }

  projectIdForNormalizedRepoRoot(
    canonicalRepoRoot: string,
    hostScope: RepoHostScope = {},
  ): { projectId?: string; ambiguous: boolean } {
    const ids = this.projectIdsForNormalizedRepoRoot(canonicalRepoRoot, hostScope);
    if (ids.length === 1) return { projectId: ids[0], ambiguous: false };
    return { ambiguous: ids.length > 1 };
  }

  coordinatorWorktreeAndReleasePaths(
    coordinatorThreadId: string,
    hostScope: RepoHostScope = {},
  ): {
    /** §35.7: `repo_root` собственных записей `coordinator_worktrees` —
     * основной корень репозитория (owner-copy) не подавляется. */
    worktreeRepoRoots: string[];
    worktreePaths: string[];
    activeReleaseServicePaths: string[];
    /** §35.7 п.3: `repo_root` активных локальных выкладок координатора —
     * защищают основную копию владельца даже при ошибке зонда Git. */
    activeReleaseRepoRoots: string[];
    delegationRefs: Array<{ threadId: string | null; envId: string | null }>;
  } {
    const worktrees = this.db
      .prepare(
        `SELECT worktree_path AS p, repo_root AS r, host_id AS h FROM coordinator_worktrees
         WHERE coordinator_thread_id = ?
           AND state IN ('active', 'archive_pending', 'held')
           AND worktree_path IS NOT NULL AND worktree_path != ''
         ORDER BY id`,
      )
      .all(coordinatorThreadId) as { p: string; h: string | null; r: string | null }[];
    const releases = this.db
      .prepare(
        `SELECT repo_path, repo_root, host_id
         FROM releases
         WHERE coordinator_thread_id = ? AND status IN ('auditing','publishing')
           AND repo_root IS NOT NULL
         ORDER BY id`,
      )
      .all(coordinatorThreadId) as Array<{ repo_root: string; repo_path: string; host_id: string | null }>;
    const servicePaths = releases
      .filter(
        (row) =>
          row.repo_path && row.repo_root.trim() &&
          this.releaseHostMatches(row.host_id, hostScope) &&
          // §35.7 п.3: сравниваем оба КАНОНИЗИРОВАННЫХ пути — `repo_path`
          // может быть симлинком на основную копию владельца (`repo_root`).
          // #660: `repo_path` — рабочая копия, а `repo_root` подтверждённой
          // выкладки — точный корень; `/.git` у обоих не снимается.
          canonicalExactRepoRoot(row.repo_path, hostScope) !==
            canonicalReleaseRepoRoot(row.repo_root, row.host_id, hostScope),
      )
      .map((row) => row.repo_path);
    const activeReleaseRepoRoots = releases
      .filter(
        (row) =>
          row.repo_root.trim() &&
          this.releaseHostMatches(row.host_id, hostScope),
      )
      .map((row) => row.repo_root);
    const delegationRefs = this.db
      .prepare(
        `SELECT thread_id AS t, result_env_id AS e FROM delegations
         WHERE coordinator_thread_id = ?
           AND (thread_id IS NOT NULL OR result_env_id IS NOT NULL)
         ORDER BY id DESC`,
      )
      .all(coordinatorThreadId) as { t: string | null; e: string | null }[];
    return {
      worktreeRepoRoots: [
        ...new Set(
          worktrees
            .filter((row) => hostScopeIncludesHost(row.h, hostScope))
            .map((row) => row.r)
            .filter((r): r is string => Boolean(r)),
        ),
      ],
      worktreePaths: [
        ...new Set(
          worktrees
            .filter((row) => hostScopeIncludesHost(row.h, hostScope))
            .map((row) => row.p),
        ),
      ],
      activeReleaseServicePaths: [...new Set(servicePaths)],
      activeReleaseRepoRoots: [...new Set(activeReleaseRepoRoots)],
      delegationRefs: delegationRefs.map((row) => ({ threadId: row.t, envId: row.e })),
    };
  }

  /** §17.2 (мелко 6): status counts of ONE coordinator's delegations —
   * the reminder names only its own rows, not global totals. */
  countsByStatusForCoordinator(
    coordinatorThreadId: string,
  ): Record<string, number> {
    const rows = this.db
      .prepare(
        `SELECT status, COUNT(*) AS n FROM delegations
         WHERE coordinator_thread_id = ? GROUP BY status`,
      )
      .all(coordinatorThreadId) as { status: string; n: number }[];
    return Object.fromEntries(rows.map((r) => [r.status, r.n]));
  }

  /** PLUG-485 (§4.1 п.2): remove persistent remote-check receipt from `plugin_meta`. */
  deleteRemoteCheckReceipt(releaseId: number): void {
    this.db
      .prepare(`DELETE FROM plugin_meta WHERE key = ?`)
      .run(`release_remote_checks:${releaseId}`);
  }

  recordSettingConfirmation(input: {
    kind: SettingConfirmationRow["kind"];
    setting: string;
    revision?: number;
    oldDisplay?: string;
    newDisplay?: string;
    oldHash: string;
    newHash: string;
    checksHash?: string;
    untrustedProjects?: string[];
    at: number;
  }): number {
    return this.inTransaction(() => {
      this.db.prepare(
        `UPDATE setting_confirmations SET state = 'superseded', resolved_at = ?
         WHERE kind = ? AND setting = ? AND state = 'pending'`,
      ).run(input.at, input.kind, input.setting);
      const inserted = this.db.prepare(
        `INSERT INTO setting_confirmations
          (kind, setting, revision, old_display, new_display, old_hash, new_hash,
           checks_hash, untrusted_projects, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(input.kind, input.setting, input.revision ?? 0, input.oldDisplay ?? "",
        input.newDisplay ?? "", input.oldHash, input.newHash, input.checksHash ?? null,
        input.untrustedProjects ? JSON.stringify(input.untrustedProjects) : null, input.at);
      return Number(inserted.lastInsertRowid);
    });
  }

  getSettingConfirmation(id: number): SettingConfirmationRow | undefined {
    return this.db.prepare(
      "SELECT * FROM setting_confirmations WHERE id = ?",
    ).get(id) as SettingConfirmationRow | undefined;
  }

  pendingSettingConfirmations(): SettingConfirmationRow[] {
    return this.db.prepare(
      "SELECT * FROM setting_confirmations WHERE state = 'pending' ORDER BY id",
    ).all() as SettingConfirmationRow[];
  }

  hasExecSettingConfirmations(): boolean {
    return this.db.prepare(
      "SELECT 1 FROM setting_confirmations WHERE kind = 'exec' LIMIT 1",
    ).get() !== undefined;
  }

  /** Pending records whose card has not been shown yet. */
  undeliveredSettingCards(): SettingConfirmationRow[] {
    return this.db.prepare(
      `SELECT * FROM setting_confirmations
       WHERE state = 'pending' AND card_delivered_at IS NULL
       ORDER BY id LIMIT 20`,
    ).all() as SettingConfirmationRow[];
  }

  /** §51.4 п.3: the record of this setting that waits for its card, if any. */
  undeliveredSettingCard(
    kind: SettingConfirmationRow["kind"], setting: string,
  ): SettingConfirmationRow | undefined {
    return this.db.prepare(
      `SELECT * FROM setting_confirmations
       WHERE kind = ? AND setting = ? AND state = 'pending' AND card_delivered_at IS NULL`,
    ).get(kind, setting) as SettingConfirmationRow | undefined;
  }

  /** §51.5–§51.6: records that still owe the owner a push — a decision was
   * made, or the card timed out without one. */
  undeliveredSettingPushes(): SettingConfirmationRow[] {
    return this.db.prepare(
      `SELECT * FROM setting_confirmations
       WHERE (state IN ('kept', 'reverted') AND confirmed_line_at IS NULL)
          OR (state = 'pending' AND card_expired_at IS NOT NULL AND expired_push_at IS NULL)
       ORDER BY id LIMIT 20`,
    ).all() as SettingConfirmationRow[];
  }

  resolveSettingConfirmation(
    id: number,
    state: "kept" | "reverted" | "stale",
    at: number,
    opts?: { allowSupersededRevert?: boolean },
  ): boolean {
    // A projectConfigs revert can create a new pending record during the
    // settings callback. The applied revert still resolves its own record.
    const allowSuperseded = state === "reverted" && opts?.allowSupersededRevert === true;
    const res = this.db.prepare(
      allowSuperseded
        ? `UPDATE setting_confirmations SET state = ?, resolved_at = ?
           WHERE id = ? AND state IN ('pending', 'superseded')`
        : `UPDATE setting_confirmations SET state = ?, resolved_at = ?
           WHERE id = ? AND state = 'pending'`,
    ).run(state, at, id);
    return res.changes > 0;
  }

  markSettingCardDelivered(id: number, threadId: string, at: number): void {
    this.db.prepare(
      "UPDATE setting_confirmations SET card_thread_id = ?, card_delivered_at = ? WHERE id = ?",
    ).run(threadId, at, id);
  }

  retrySettingCard(id: number, threadId: string, at: number): void {
    this.db.prepare(
      `UPDATE setting_confirmations SET card_thread_id = NULL, card_delivered_at = NULL
       WHERE id = ? AND card_thread_id = ? AND card_delivered_at = ?`,
    ).run(id, threadId, at);
  }

  markSettingConfirmationLineDelivered(id: number, at: number): void {
    this.db.prepare(
      "UPDATE setting_confirmations SET confirmed_line_at = ? WHERE id = ?",
    ).run(at, id);
  }

  markSettingCardExpired(id: number, at: number): void {
    this.db.prepare(
      "UPDATE setting_confirmations SET card_expired_at = ? WHERE id = ? AND state = 'pending'",
    ).run(at, id);
  }

  markSettingExpiredPushDelivered(id: number, at: number): void {
    this.db.prepare(
      "UPDATE setting_confirmations SET expired_push_at = ? WHERE id = ?",
    ).run(at, id);
  }

  /** `plugin_meta` — durable service cursors (post-compaction reminder). */
  metaGet(key: string): string | undefined {
    return (
      this.db.prepare(`SELECT value FROM plugin_meta WHERE key = ?`).get(key) as
        | { value: string }
        | undefined
    )?.value;
  }

  metaSet(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO plugin_meta (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(key, value);
  }

  metaSetIfAbsent(key: string, value: string): boolean {
    return this.db.prepare(
      `INSERT INTO plugin_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING`,
    ).run(key, value).changes > 0;
  }

  metaCompareAndSet(key: string, previous: string, value: string): boolean {
    return this.db.prepare(
      `UPDATE plugin_meta SET value = ? WHERE key = ? AND value = ?`,
    ).run(value, key, previous).changes > 0;
  }

  metaListByPrefix(prefix: string): { key: string; value: string }[] {
    return this.db.prepare(
      `SELECT key, value FROM plugin_meta WHERE key LIKE ? ESCAPE '!'`,
    ).all(prefix.replace(/[!%_]/g, "!$&") + "%") as { key: string; value: string }[];
  }

  handoffRoleMark(threadId: string): HandoffRoleMark | undefined {
    const raw = this.metaGet(`handoff_role:${threadId}`);
    return raw === undefined ? undefined : JSON.parse(raw) as HandoffRoleMark;
  }

  handoffInherited(threadId: string): boolean {
    const mark = this.handoffRoleMark(threadId);
    return !!mark && mark.via !== "unresolved" && this.threadRole(threadId)?.source === "owner";
  }

  coordinatorLineage(threadId: string): string[] {
    const lineage = [threadId];
    for (let step = 0; step < 10; step++) {
      const current = lineage[lineage.length - 1]!;
      const mark = this.handoffRoleMark(current);
      if (mark?.via === "unresolved") break;
      const previous = mark?.source ?? (this.db.prepare(
        `SELECT substr(key, length('coord_failover:') + 1) AS source
         FROM plugin_meta
         WHERE key GLOB 'coord_failover:*' AND json_valid(value)
           AND json_extract(value, '$.state') = 'done'
           AND json_extract(value, '$.targetThreadId') = ?
         ORDER BY json_extract(value, '$.at') DESC LIMIT 1`,
      ).get(current) as { source: string } | undefined)?.source;
      if (!previous || lineage.includes(previous)) break;
      lineage.push(previous);
    }
    return lineage;
  }

  /** §59.3 п.1: the source thread whose failover to `threadId` is not
   * confirmed yet, or null. Until bb answers with the target id, the source
   * comes from the `handoff_role:` mark the role hook left on the successor. */
  pendingFailoverSource(threadId: string): string | null {
    if (!threadId) return null;
    const mark = this.handoffRoleMark(threadId);
    const markedSource = mark && mark.via !== "unresolved" ? mark.source ?? null : null;
    const row = this.db.prepare(
      `SELECT substr(key, length('coord_failover:') + 1) AS source
       FROM plugin_meta
       WHERE key GLOB 'coord_failover:*' AND json_valid(value)
         AND json_extract(value, '$.state') = 'handing-off'
         AND json_extract(value, '$.confirmedAt') IS NULL
         AND json_extract(value, '$.rebound') IS NULL
         AND (json_extract(value, '$.targetThreadId') = ?
           OR (json_extract(value, '$.targetThreadId') IS NULL
             AND key = 'coord_failover:' || ? AND json_extract(value, '$.at') <= ?))
       LIMIT 1`,
    ).get(threadId, markedSource, mark?.at ?? 0) as { source: string } | undefined;
    return row?.source ?? null;
  }

  /** §59.3 п.3: the coordinator's work is changing hands — nothing is
   * delivered to it until the transfer is confirmed or given up. */
  isFailoverHandingOff(threadId: string): boolean {
    if (!threadId) return false;
    return this.db.prepare(
      `SELECT 1 FROM plugin_meta
       WHERE key = 'coord_failover:' || ? AND json_valid(value)
         AND json_extract(value, '$.state') = 'handing-off'`,
    ).get(threadId) !== undefined;
  }

  countCoordinatorFailovers(projectId: string, role: string, sinceMs: number): number {
    return (this.db.prepare(
      `SELECT COUNT(*) AS n FROM events WHERE kind = 'coordinator.failover'
         AND created_at >= ? AND json_extract(payload, '$.projectId') = ?
         AND json_extract(payload, '$.role') = ?`,
    ).get(sinceMs, projectId, role) as { n: number }).n;
  }

  /** §43.1 п.1 (PLUG-553): true when thread_roles explicitly holds role = 'none'. */
  isRoleDetached(threadId: string): boolean {
    if (!threadId) return false;
    return (
      this.db
        .prepare(
          `SELECT 1 FROM thread_roles WHERE thread_id = ? AND role = 'none' LIMIT 1`,
        )
        .get(threadId) !== undefined
    );
  }

  /** §43.1 п.2 (PLUG-553): true when role = 'none' was explicitly removed (or
   * pre-r34.65 delegate/owner removal), excluding hook-none and handoff-inherited none. */
  roleExplicitlyRemoved(threadId: string): boolean {
    if (!threadId) return false;
    const row = this.threadRole(threadId);
    if (!row || row.role !== "none") return false;
    if (this.metaGet(`role_removed:${threadId}`) !== undefined) return true;
    if (row.source === "delegate") return true;
    if (row.source === "owner" && !this.handoffInherited(threadId)) return true;
    return false;
  }

  private resolveFallbackProject(
    threadId: string,
    fallbackProjects?: ReadonlyMap<string, string | null> | Record<string, string | null>,
  ): string | null {
    if (fallbackProjects instanceof Map) {
      if (fallbackProjects.has(threadId)) return fallbackProjects.get(threadId) || null;
    } else if (
      fallbackProjects &&
      !(fallbackProjects instanceof Map) &&
      Object.prototype.hasOwnProperty.call(fallbackProjects, threadId)
    ) {
      return (fallbackProjects as Record<string, string | null>)[threadId] || null;
    }
    return this.threadFacts(threadId)?.projectId || null;
  }

  /** §43.4 п.1 шаг 1 (PLUG-553): detached threads that have unfinished delegations
   * or helpers with project_id IS NULL (used to look up DTO projects only when needed). */
  detachedNullProjectThreadIds(): string[] {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT tid FROM (
           SELECT d.coordinator_thread_id AS tid
           FROM delegations d
           JOIN thread_roles tr ON tr.thread_id = d.coordinator_thread_id AND tr.role = 'none'
           WHERE (d.project_id IS NULL OR d.project_id = '')
             AND d.id NOT IN (
               SELECT audit_delegation_id FROM releases
               WHERE status = 'auditing' AND audit_delegation_id IS NOT NULL
             )
             AND (
               d.status IN ('dispatching','running')
               OR (d.status IN ('done','cancelled') AND (d.result_notified_at IS NULL OR d.result_notified_at < 0))
               OR (${this.coordinatorPendingCondition("d")})
             )
           UNION
           SELECT h.coordinator_thread_id AS tid
           FROM helpers h
           JOIN thread_roles tr ON tr.thread_id = h.coordinator_thread_id AND tr.role = 'none'
           WHERE (h.project_id IS NULL OR h.project_id = '')
             AND h.status IN ('dispatching','running')
           UNION
           SELECT h.caller_thread_id AS tid
           FROM helpers h
           JOIN thread_roles tr ON tr.thread_id = h.caller_thread_id AND tr.role = 'none'
           WHERE (h.project_id IS NULL OR h.project_id = '')
             AND h.status IN ('dispatching','running')
         )
         WHERE tid IS NOT NULL AND tid != ''
         ORDER BY tid`,
      )
      .all(0) as { tid: string }[];
    return rows.map((r) => r.tid);
  }

  /** §43.1 п.4 / §43.6 (PLUG-553): count unfinished delegations and helpers with
   * project_id IS NULL whose detached owner thread has no known project. */
  countDetachedSkippedNoProject(
    fallbackProjects?: ReadonlyMap<string, string | null> | Record<string, string | null>,
  ): number {
    let skipped = 0;
    const dels = this.db
      .prepare(
        `SELECT d.id, d.coordinator_thread_id AS tid
         FROM delegations d
         JOIN thread_roles tr ON tr.thread_id = d.coordinator_thread_id AND tr.role = 'none'
         WHERE (d.project_id IS NULL OR d.project_id = '')
           AND d.id NOT IN (
             SELECT audit_delegation_id FROM releases
             WHERE status = 'auditing' AND audit_delegation_id IS NOT NULL
           )
           AND (
             d.status IN ('dispatching','running')
             OR (d.status IN ('done','cancelled') AND (d.result_notified_at IS NULL OR d.result_notified_at < 0))
             OR (${this.coordinatorPendingCondition("d")})
           )`,
      )
      .all(0) as { id: number; tid: string }[];
    for (const row of dels) {
      if (!this.resolveFallbackProject(row.tid, fallbackProjects)) skipped++;
    }
    const helpers = this.db
      .prepare(
        `SELECT h.id, h.coordinator_thread_id AS coord, h.caller_thread_id AS caller,
                (SELECT 1 FROM thread_roles r WHERE r.thread_id = h.coordinator_thread_id AND r.role = 'none') AS coord_det,
                (SELECT 1 FROM thread_roles r WHERE r.thread_id = h.caller_thread_id AND r.role = 'none') AS caller_det
         FROM helpers h
         WHERE (h.project_id IS NULL OR h.project_id = '')
           AND h.status IN ('dispatching','running')
           AND (
             EXISTS (SELECT 1 FROM thread_roles r WHERE r.thread_id = h.coordinator_thread_id AND r.role = 'none')
             OR EXISTS (SELECT 1 FROM thread_roles r WHERE r.thread_id = h.caller_thread_id AND r.role = 'none')
           )`,
      )
      .all() as Array<{
        id: number;
        coord: string;
        caller: string;
        coord_det: number | null;
        caller_det: number | null;
      }>;
    for (const row of helpers) {
      const owners: string[] = [];
      if (row.coord_det) owners.push(row.coord);
      if (row.caller_det && row.caller !== row.coord) owners.push(row.caller);
      if (owners.some((tid) => !this.resolveFallbackProject(tid, fallbackProjects))) {
        skipped++;
      }
    }
    return skipped;
  }

  /** §43.4 п.1 шаг 1 (PLUG-553): detached coordinators with unfinished work —
   * without projectId returns all (projectId, coordinatorThreadId) pairs in one
   * SQLite query; with projectId returns distinct detached threadIds for that project. */
  detachedCoordinatorIds(): Array<{ projectId: string; coordinatorThreadId: string }>;
  detachedCoordinatorIds(
    projectId: string,
    fallbackProjects?: ReadonlyMap<string, string | null> | Record<string, string | null>,
  ): string[];
  detachedCoordinatorIds(
    projectId?: string,
    fallbackProjects?: ReadonlyMap<string, string | null> | Record<string, string | null>,
  ): Array<{ projectId: string; coordinatorThreadId: string }> | string[] {
    if (projectId === undefined) {
      return this.db
        .prepare(
          `SELECT projectId, coordinatorThreadId FROM (
             SELECT COALESCE(NULLIF(d.project_id, ''), NULLIF(tf.project_id, '')) AS projectId,
                    d.coordinator_thread_id AS coordinatorThreadId
             FROM delegations d
             JOIN thread_roles tr ON tr.thread_id = d.coordinator_thread_id AND tr.role = 'none'
             LEFT JOIN thread_facts tf ON tf.thread_id = d.coordinator_thread_id
             WHERE d.status IN ('dispatching','running')
                OR (d.status IN ('done','cancelled') AND (d.result_notified_at IS NULL OR d.result_notified_at < 0))
                OR (${this.coordinatorPendingCondition("d")})
             UNION
             SELECT NULLIF(r.project_id, '') AS projectId,
                    d.coordinator_thread_id AS coordinatorThreadId
             FROM delegations d
             JOIN releases r ON r.audit_delegation_id = d.id AND r.status = 'auditing'
             JOIN thread_roles tr ON tr.thread_id = d.coordinator_thread_id AND tr.role = 'none'
             UNION
             SELECT NULLIF(r.project_id, '') AS projectId,
                    r.coordinator_thread_id AS coordinatorThreadId
             FROM releases r
             JOIN thread_roles tr ON tr.thread_id = r.coordinator_thread_id AND tr.role = 'none'
             WHERE ${REBIND_RELEASE_PREDICATE("r")}
             UNION
             SELECT COALESCE(NULLIF(h.project_id, ''), NULLIF(tf.project_id, '')) AS projectId,
                    h.coordinator_thread_id AS coordinatorThreadId
             FROM helpers h
             JOIN thread_roles tr ON tr.thread_id = h.coordinator_thread_id AND tr.role = 'none'
             LEFT JOIN thread_facts tf ON tf.thread_id = h.coordinator_thread_id
             WHERE h.status IN ('dispatching','running')
             UNION
             SELECT COALESCE(NULLIF(h.project_id, ''), NULLIF(tf.project_id, '')) AS projectId,
                    h.caller_thread_id AS coordinatorThreadId
             FROM helpers h
             JOIN thread_roles tr ON tr.thread_id = h.caller_thread_id AND tr.role = 'none'
             LEFT JOIN thread_facts tf ON tf.thread_id = h.caller_thread_id
             WHERE h.status IN ('dispatching','running')
             UNION
             SELECT NULLIF(q.project_id, '') AS projectId,
                    q.coordinator_thread_id AS coordinatorThreadId
             FROM task_queue q
             JOIN thread_roles tr ON tr.thread_id = q.coordinator_thread_id AND tr.role = 'none'
             WHERE q.status NOT IN ('done','cancelled')
           )
           WHERE projectId IS NOT NULL AND projectId != ''
             AND coordinatorThreadId IS NOT NULL AND coordinatorThreadId != ''
           ORDER BY projectId, coordinatorThreadId`,
        )
        .all(0) as Array<{ projectId: string; coordinatorThreadId: string }>;
    }

    const found = new Set<string>();
    const addIfMatches = (tid: string | null | undefined, rowProjectId: string | null | undefined) => {
      if (!tid) return;
      if (rowProjectId) {
        if (rowProjectId === projectId) found.add(tid);
      } else if (this.resolveFallbackProject(tid, fallbackProjects) === projectId) {
        found.add(tid);
      }
    };

    const dels = this.db
      .prepare(
        `SELECT d.coordinator_thread_id AS tid, d.project_id AS pid
         FROM delegations d
         JOIN thread_roles tr ON tr.thread_id = d.coordinator_thread_id AND tr.role = 'none'
         WHERE (d.project_id = ? OR d.project_id IS NULL OR d.project_id = '')
           AND (
             d.status IN ('dispatching','running')
             OR (d.status IN ('done','cancelled') AND (d.result_notified_at IS NULL OR d.result_notified_at < 0))
             OR (${this.coordinatorPendingCondition("d")})
           )`,
      )
      .all(projectId, 0) as { tid: string; pid: string | null }[];
    for (const row of dels) addIfMatches(row.tid, row.pid);

    const audits = this.db
      .prepare(
        `SELECT DISTINCT d.coordinator_thread_id AS tid
         FROM delegations d
         JOIN releases r ON r.audit_delegation_id = d.id AND r.status = 'auditing' AND r.project_id = ?
         JOIN thread_roles tr ON tr.thread_id = d.coordinator_thread_id AND tr.role = 'none'`,
      )
      .all(projectId) as { tid: string }[];
    for (const row of audits) if (row.tid) found.add(row.tid);

    const rels = this.db
      .prepare(
        `SELECT DISTINCT r.coordinator_thread_id AS tid
         FROM releases r
         JOIN thread_roles tr ON tr.thread_id = r.coordinator_thread_id AND tr.role = 'none'
         WHERE r.project_id = ? AND ${REBIND_RELEASE_PREDICATE("r")}`,
      )
      .all(projectId) as { tid: string }[];
    for (const row of rels) if (row.tid) found.add(row.tid);

    const helpers = this.db
      .prepare(
        `SELECT h.coordinator_thread_id AS coord, h.caller_thread_id AS caller, h.project_id AS pid,
                (SELECT 1 FROM thread_roles r WHERE r.thread_id = h.coordinator_thread_id AND r.role = 'none') AS coord_det,
                (SELECT 1 FROM thread_roles r WHERE r.thread_id = h.caller_thread_id AND r.role = 'none') AS caller_det
         FROM helpers h
         WHERE h.status IN ('dispatching','running')
           AND (h.project_id = ? OR h.project_id IS NULL OR h.project_id = '')
           AND (
             EXISTS (SELECT 1 FROM thread_roles r WHERE r.thread_id = h.coordinator_thread_id AND r.role = 'none')
             OR EXISTS (SELECT 1 FROM thread_roles r WHERE r.thread_id = h.caller_thread_id AND r.role = 'none')
           )`,
      )
      .all(projectId) as Array<{
        coord: string;
        caller: string;
        pid: string | null;
        coord_det: number | null;
        caller_det: number | null;
      }>;
    for (const row of helpers) {
      if (row.coord_det) addIfMatches(row.coord, row.pid);
      if (row.caller_det) addIfMatches(row.caller, row.pid);
    }

    const tasks = this.db
      .prepare(
        `SELECT DISTINCT q.coordinator_thread_id AS tid
         FROM task_queue q
         JOIN thread_roles tr ON tr.thread_id = q.coordinator_thread_id AND tr.role = 'none'
         WHERE q.project_id = ? AND q.status NOT IN ('done','cancelled')`,
      )
      .all(projectId) as { tid: string }[];
    for (const row of tasks) if (row.tid) found.add(row.tid);

    return [...found].sort();
  }

  rebindCoordinatorDetailed(
    fromThreadId: string,
    toThreadId: string,
    scope?: RebindCoordinatorScope,
  ): RebindCoordinatorDetailedResult {
    return this.inTransaction(() => {
      const taskKeySet = new Set<string>();
      const all = scope?.allProjects === true;
      const projectScope = scope && !all ? (scope as RebindCoordinatorProjectScope) : undefined;
      const excluded = new Set(all ? (scope?.excludeTaskKeys ?? []) : []);
      const keep = (taskKey: string | null | undefined) => !taskKey || !excluded.has(taskKey);
      const nullMatch =
        projectScope != null &&
        projectScope.nullProjectOf != null &&
        projectScope.nullProjectOf === projectScope.projectId
          ? 1
          : 0;

      const matchedDelegations = (
        projectScope
          ? this.db
              .prepare(
                `SELECT id, task_key, status, thread_id FROM delegations
                 WHERE coordinator_thread_id = ? AND (
                   (
                     (project_id = ? OR ((project_id IS NULL OR project_id = '') AND ? = 1))
                     AND (
                       status IN ('dispatching','running')
                       OR (status IN ('done','cancelled') AND (result_notified_at IS NULL OR result_notified_at < 0))
                       OR id IN (${this.coordinatorPendingSelect("d.id")})
                     )
                   )
                   OR id IN (
                     SELECT audit_delegation_id FROM releases
                     WHERE status = 'auditing' AND audit_delegation_id IS NOT NULL AND project_id = ?
                   )
                 )`,
              )
              .all(fromThreadId, projectScope.projectId, nullMatch, fromThreadId, 0, projectScope.projectId)
          : this.db
              .prepare(
                `SELECT id, task_key, status, thread_id FROM delegations
                 WHERE coordinator_thread_id = ? AND (
                   status IN ('dispatching','running')
                   OR (status IN ('done','cancelled') AND (result_notified_at IS NULL OR result_notified_at < 0))
                   OR id IN (${this.coordinatorPendingSelect("d.id")})
                   OR id IN (
                     SELECT audit_delegation_id FROM releases
                     WHERE status = 'auditing' AND audit_delegation_id IS NOT NULL
                   )
                 )`,
              )
              .all(fromThreadId, fromThreadId, 0)
      ) as Array<{ id: number; task_key: string; status: string; thread_id: string | null }>;
      const keptDelegations = matchedDelegations.filter((d) => keep(d.task_key));

      let delegations = 0;
      const updateDel = this.db.prepare(
        `UPDATE delegations SET coordinator_thread_id = ? WHERE id = ?`,
      );
      for (const d of keptDelegations) {
        delegations += updateDel.run(toThreadId, d.id).changes;
        if (d.task_key) taskKeySet.add(d.task_key);
        if (
          d.status === "dispatching" ||
          d.status === "running" ||
          (scope != null && d.thread_id != null)
        ) {
          this.clearSetupError(d.id, "attach-verified");
        }
      }

      const matchedReleases = (
        projectScope
          ? this.db
              .prepare(
                `SELECT id, task_key FROM releases
                 WHERE coordinator_thread_id = ? AND project_id = ? AND ${REBIND_RELEASE_PREDICATE("releases")}`,
              )
              .all(fromThreadId, projectScope.projectId)
          : this.db
              .prepare(
                `SELECT id, task_key FROM releases
                 WHERE coordinator_thread_id = ? AND ${REBIND_RELEASE_PREDICATE("releases")}`,
              )
              .all(fromThreadId)
      ) as Array<{ id: number; task_key: string }>;
      const updateRel = this.db.prepare(
        `UPDATE releases SET coordinator_thread_id = ? WHERE id = ?`,
      );
      let releases = 0;
      for (const r of matchedReleases) {
        if (!keep(r.task_key)) continue;
        releases += updateRel.run(toThreadId, r.id).changes;
        if (r.task_key) taskKeySet.add(r.task_key);
      }

      const movedHelpers = (
        projectScope
          ? this.db
              .prepare(
                `SELECT id, thread_id, caller_thread_id, coordinator_thread_id FROM helpers
                 WHERE status IN ('dispatching','running')
                   AND (project_id = ? OR ((project_id IS NULL OR project_id = '') AND ? = 1))
                   AND (coordinator_thread_id = ? OR caller_thread_id = ?)`,
              )
              .all(projectScope.projectId, nullMatch, fromThreadId, fromThreadId)
          : this.db
              .prepare(
                `SELECT id, thread_id, caller_thread_id, coordinator_thread_id FROM helpers
                 WHERE status IN ('dispatching','running')
                   AND (coordinator_thread_id = ? OR caller_thread_id = ?)`,
              )
              .all(fromThreadId, fromThreadId)
      ) as Array<{
        id: number;
        thread_id: string | null;
        caller_thread_id: string;
        coordinator_thread_id: string;
      }>;
      const updateHelper = this.db.prepare(
        `UPDATE helpers SET
           coordinator_thread_id = CASE WHEN coordinator_thread_id = ? THEN ? ELSE coordinator_thread_id END,
           caller_thread_id = CASE WHEN caller_thread_id = ? THEN ? ELSE caller_thread_id END
         WHERE id = ?`,
      );
      let helpers = 0;
      for (const h of movedHelpers) {
        helpers += updateHelper.run(
          fromThreadId,
          toThreadId,
          fromThreadId,
          toThreadId,
          h.id,
        ).changes;
      }

      const matchedTasks = (
        projectScope
          ? this.db
              .prepare(
                `SELECT task_key FROM task_queue
                 WHERE coordinator_thread_id = ? AND project_id = ? AND status NOT IN ('done','cancelled')`,
              )
              .all(fromThreadId, projectScope.projectId)
          : this.db
              .prepare(
                `SELECT task_key FROM task_queue
                 WHERE coordinator_thread_id = ? AND status NOT IN ('done','cancelled')`,
              )
              .all(fromThreadId)
      ) as Array<{ task_key: string }>;
      const updateTask = this.db.prepare(
        `UPDATE task_queue SET coordinator_thread_id = ? WHERE task_key = ?`,
      );
      let tasks = 0;
      for (const t of matchedTasks) {
        if (!keep(t.task_key)) continue;
        tasks += updateTask.run(toThreadId, t.task_key).changes;
        if (t.task_key) taskKeySet.add(t.task_key);
      }

      const worktrees =
        scope?.worktrees === false
          ? 0
          : new CoordinatorWorktreeStore(this.db).transferCoordinatorWorktrees(
              fromThreadId,
              toThreadId,
              Date.now(),
              false,
            );
      this.db
        .prepare(`DELETE FROM coordinator_watchdog_state WHERE coordinator_thread_id = ?`)
        .run(fromThreadId);

      return {
        delegations,
        releases,
        helpers,
        tasks,
        worktrees,
        movedHelpers,
        taskKeys: [...taskKeySet],
      };
    });
  }

  rebindCoordinator(
    fromThreadId: string,
    toThreadId: string,
    scope?: RebindCoordinatorScope,
  ) {
    const { delegations, releases, helpers, tasks, worktrees } =
      this.rebindCoordinatorDetailed(fromThreadId, toThreadId, scope);
    return { delegations, releases, helpers, tasks, worktrees };
  }

  /** §47.2 п.2 / §47.6 п.2 (PLUG-558): owners of unfinished coordinator work
   * (§43.1 п.4, the `detachedCoordinatorIds()` predicate) — WITHOUT a project
   * filter and without `thread_facts`: rows with an empty `project_id` count.
   * `detached: true` — owners with `thread_roles.role = 'none'` (orphans);
   * `false` — the rest (coordinator_thread_id only; `orphanAuditPass`). */
  private workOwnerIds(detached: boolean): string[] {
    const roleCond = (col: string) =>
      detached
        ? `EXISTS (SELECT 1 FROM thread_roles r WHERE r.thread_id = ${col} AND r.role = 'none')`
        : NOT_DETACHED_ROLE(col);
    const callerBranch = detached
      ? `UNION
         SELECT h.caller_thread_id AS tid FROM helpers h
         WHERE h.status IN ('dispatching','running') AND ${roleCond("h.caller_thread_id")}`
      : "";
    const rows = this.db
      .prepare(
        `SELECT DISTINCT tid FROM (
           SELECT d.coordinator_thread_id AS tid FROM delegations d
           WHERE (
               d.status IN ('dispatching','running')
               OR (d.status IN ('done','cancelled') AND (d.result_notified_at IS NULL OR d.result_notified_at < 0))
               OR (${this.coordinatorPendingCondition("d")})
               OR d.id IN (
                 SELECT audit_delegation_id FROM releases
                 WHERE status = 'auditing' AND audit_delegation_id IS NOT NULL
               )
             ) AND ${roleCond("d.coordinator_thread_id")}
           UNION
           SELECT r.coordinator_thread_id AS tid FROM releases r
           WHERE ${REBIND_RELEASE_PREDICATE("r")}
             AND ${roleCond("r.coordinator_thread_id")}
           UNION
           SELECT h.coordinator_thread_id AS tid FROM helpers h
           WHERE h.status IN ('dispatching','running') AND ${roleCond("h.coordinator_thread_id")}
           ${callerBranch}
           UNION
           SELECT q.coordinator_thread_id AS tid FROM task_queue q
           WHERE q.status NOT IN ('done','cancelled') AND ${roleCond("q.coordinator_thread_id")}
         )
         WHERE tid IS NOT NULL AND tid != ''
         ORDER BY tid`,
      )
      .all(0) as { tid: string }[];
    return rows.map((r) => r.tid);
  }

  /** §47.2 п.2 (PLUG-558): detached owners of unfinished work — one SQL
   * query, no SDK, rows without a project included. */
  detachedOrphanIds(): string[] {
    return this.workOwnerIds(true);
  }

  /** §47.6 п.2 (PLUG-558): NOT detached coordinators with unfinished work —
   * the threads `orphanAuditPass` reads to find deleted coordinators. */
  undetachedCoordinatorIdsWithWork(): string[] {
    return this.workOwnerIds(false);
  }

  /** §47.1 п.5 / п.7 (PLUG-558): the coordinator's unfinished work row by row
   * (same predicate as `rebindCoordinatorDetailed` without a scope). A
   * helper's task key is its caller delegation's key. */
  orphanWorkRows(threadId: string): OrphanWorkRow[] {
    const out: OrphanWorkRow[] = [];
    const dels = this.db
      .prepare(
        `SELECT d.id, d.task_key, d.project_id, d.status, d.result_notified_at, d.updated_at,
                (SELECT 1 FROM releases r WHERE r.audit_delegation_id = d.id AND r.status = 'auditing') AS audit
         FROM delegations d
         WHERE d.coordinator_thread_id = ? AND (
           d.status IN ('dispatching','running')
           OR (d.status IN ('done','cancelled') AND (d.result_notified_at IS NULL OR d.result_notified_at < 0))
           OR (${this.coordinatorPendingCondition("d")})
           OR d.id IN (
             SELECT audit_delegation_id FROM releases
             WHERE status = 'auditing' AND audit_delegation_id IS NOT NULL
           )
         )`,
      )
      .all(threadId, 0) as Array<{
        id: number;
        task_key: string | null;
        project_id: string | null;
        status: string;
        result_notified_at: number | null;
        updated_at: number;
        audit: number | null;
      }>;
    for (const d of dels) {
      const undelivered =
        (d.status === "done" || d.status === "cancelled") &&
        (d.result_notified_at == null || d.result_notified_at < 0);
      out.push({
        kind: "delegation",
        id: d.id,
        taskKey: d.task_key || null,
        projectId: d.project_id || null,
        live: d.status === "dispatching" || d.status === "running" || undelivered || d.audit === 1,
        freshAt: d.updated_at,
      });
    }
    const rels = this.db
      .prepare(
        `SELECT id, task_key, project_id, status, notice_text, notified_at, pr_state, updated_at,
                ${HAS_CLEANUP_MARK("releases")} AS cleanup
         FROM releases WHERE coordinator_thread_id = ? AND ${REBIND_RELEASE_PREDICATE("releases")}`,
      )
      .all(threadId) as Array<{
        id: number;
        task_key: string | null;
        project_id: string | null;
        status: string;
        notice_text: string | null;
        notified_at: number | null;
        pr_state: string | null;
        updated_at: number;
        cleanup: number;
      }>;
    for (const r of rels) {
      const undelivered = r.notified_at == null || r.notified_at < 0;
      out.push({
        kind: "release",
        id: r.id,
        taskKey: r.task_key || null,
        projectId: r.project_id || null,
        live:
          r.status === "auditing" ||
          r.status === "publishing" ||
          (r.notice_text != null && undelivered) ||
          (r.status === "published" && undelivered) ||
          r.pr_state === "open" ||
          r.pr_state === "merging" ||
          r.cleanup === 1,
        freshAt: r.updated_at,
      });
    }
    const helpers = this.db
      .prepare(
        `SELECT h.id, h.project_id, h.updated_at,
                (SELECT d.task_key FROM delegations d WHERE d.id = h.caller_delegation_id) AS task_key
         FROM helpers h
         WHERE h.status IN ('dispatching','running')
           AND (h.coordinator_thread_id = ? OR h.caller_thread_id = ?)`,
      )
      .all(threadId, threadId) as Array<{
        id: number;
        project_id: string | null;
        updated_at: number;
        task_key: string | null;
      }>;
    for (const h of helpers) {
      out.push({
        kind: "helper",
        id: h.id,
        taskKey: h.task_key || null,
        projectId: h.project_id || null,
        live: true,
        freshAt: h.updated_at,
      });
    }
    const tasks = this.db
      .prepare(
        `SELECT task_key, project_id, entered_at FROM task_queue
         WHERE coordinator_thread_id = ? AND status NOT IN ('done','cancelled')`,
      )
      .all(threadId) as Array<{ task_key: string; project_id: string | null; entered_at: number }>;
    for (const q of tasks) {
      out.push({
        kind: "task",
        id: q.task_key,
        taskKey: q.task_key || null,
        projectId: q.project_id || null,
        live: false,
        freshAt: q.entered_at,
      });
    }
    return out;
  }

  /** §47.4 п.2 б (PLUG-558, решение В2): a delegation of `threadId` in one of
   * `projectIds` created at or after `sinceMs`. */
  hasRecentDelegationInProjects(
    threadId: string,
    projectIds: readonly string[],
    sinceMs: number,
  ): boolean {
    if (!projectIds.length) return false;
    return (
      this.db
        .prepare(
          `SELECT 1 FROM delegations
           WHERE coordinator_thread_id = ? AND created_at >= ?
             AND project_id IN (${projectIds.map(() => "?").join(",")})
           LIMIT 1`,
        )
        .get(threadId, sinceMs, ...projectIds) !== undefined
    );
  }

  /** §7 retry limit: another failed retry of the same action. */
  bumpRetry(id: number): void {
    this.db
      .prepare(
        `UPDATE delegations SET retry_count = retry_count + 1, updated_at = ?
         WHERE id = ?`,
      )
      .run(Date.now(), id);
  }

  /**
   * §7 retry limit: the action finally succeeded — reset the counter and
   * drop the remembered `retry-last-error` step alongside it.
   */
  resetRetry(id: number): void {
    this.clearSetupError(id, "retry-last-error");
    this.db
      .prepare(
        `UPDATE delegations SET retry_count = 0, updated_at = ? WHERE id = ?`,
      )
      .run(Date.now(), id);
  }

  /** §19.1: drop every setup_errors entry of a step — the
   * `helpers-pending` mark is consumed when the wait ends. */
  removeSetupErrors(id: number, step: string): void {
    const row = this.get(id);
    if (!row) return;
    let errors: SetupError[] = [];
    try {
      const parsed = JSON.parse(row.setup_errors) as unknown;
      if (Array.isArray(parsed)) errors = parsed as SetupError[];
    } catch {
      return;
    }
    const next = errors.filter((e) => e?.step !== step);
    if (next.length === errors.length) return;
    this.db
      .prepare(
        `UPDATE delegations SET setup_errors = ?, updated_at = ? WHERE id = ?`,
      )
      .run(JSON.stringify(next), Date.now(), id);
  }

  /** One setup_errors entry by step name, or undefined. */
  findSetupError(
    row: DelegationRow,
    step: string,
  ): { step: string; message: string } | undefined {
    try {
      const parsed = JSON.parse(row.setup_errors) as {
        step?: string;
        message?: string;
      }[];
      if (!Array.isArray(parsed)) return undefined;
      const hit = parsed.filter((e) => e?.step === step).at(-1);
      return hit && typeof hit.message === "string"
        ? { step, message: hit.message }
        : undefined;
    } catch {
      return undefined;
    }
  }

  /** Rows in any of the given statuses, oldest first. */
  listByStatuses(statuses: readonly string[]): DelegationRow[] {
    if (!statuses.length) return [];
    const marks = statuses.map(() => "?").join(",");
    return this.db
      .prepare(
        `SELECT * FROM delegations WHERE status IN (${marks}) ORDER BY id`,
      )
      .all(...statuses) as DelegationRow[];
  }

  /**
   * Routes an automatic reissue already sent this task to (§5.4): a route
   * may be picked at most once per task — but only auto-reissues count,
   * routes of manual delegations stay eligible. §17.2 (мелко 4): the
   * budget is per ROUND — a later round's chain may re-walk routes an
   * earlier round already burned, so callers pass the current `round`.
   */
  routesUsedByTask(taskKey: string, round?: number): Set<string> {
    const key = normalizeTaskKey(taskKey);
    const rows = (
      round === undefined
        ? this.db
            .prepare(
              `SELECT DISTINCT route FROM delegations
               WHERE task_key = ? AND reissue_of IS NOT NULL`,
            )
            .all(key)
        : this.db
            .prepare(
              `SELECT DISTINCT route FROM delegations
               WHERE task_key = ? AND reissue_of IS NOT NULL AND round = ?`,
            )
            .all(key, round)
    ) as { route: string }[];
    return new Set(rows.map((r) => r.route));
  }

  /**
   * §17.2 r26 (PLUG-211 С2/мелко 2): the auto-reissue budget's «заход» is
   * one reissue CHAIN — the root dispatch (`reissue_of` NULL) plus every
   * row reissued from it. Round numbers are no longer one-per-chain:
   * review and release-audit dispatches share the executor's round space
   * but form their own chains, so their route reserve counts separately
   * and never eats the executor round's budget (or vice versa).
   * `reissuesOnly` mirrors `routesUsedByTask` — only routes an
   * auto-reissue already burned; without it every route of the chain
   * counts (the explicit --route/--preset restart rule).
   */
  chainUsedRoutes(
    row: DelegationRow,
    opts: { reissuesOnly?: boolean } = {},
  ): Set<string> {
    const rows = this.delegationsByTask(row.task_key);
    const byId = new Map(rows.map((r) => [r.id, r]));
    const rootOf = (r: DelegationRow): number => {
      let cur = r;
      const seen = new Set<number>();
      while (cur.reissue_of != null && !seen.has(cur.reissue_of)) {
        seen.add(cur.reissue_of);
        const prev = byId.get(cur.reissue_of);
        if (!prev) break;
        cur = prev;
      }
      return cur.id;
    };
    const root = rootOf(row);
    return new Set(
      rows
        .filter((r) => !opts.reissuesOnly || r.reissue_of != null)
        .filter((r) => rootOf(r) === root)
        .map((r) => r.route),
    );
  }

  /** Rows whose `setup_errors` carry an entry for `step` — the §7 scans
   * (e.g. `notify-muted` marks needing the `auto` restore, §17.2 r26). */
  listBySetupError(step: string): DelegationRow[] {
    return this.db
      .prepare(
        `SELECT * FROM delegations WHERE setup_errors LIKE ? ORDER BY id`,
      )
      .all(`%"step":"${step}"%`) as DelegationRow[];
  }

  /** §5.4 r34.25 (PLUG-448): корень цепочки `reissue_of` с защитой
   * от цикла — тот же обход, что определяет маршрутный бюджет цепочки. */
  reissueChainRootId(row: DelegationRow): number {
    const rows = this.delegationsByTask(row.task_key);
    const byId = new Map(rows.map((r) => [r.id, r]));
    let cur = row;
    const seen = new Set<number>([cur.id]);
    while (cur.reissue_of != null) {
      if (seen.has(cur.reissue_of)) break;
      seen.add(cur.reissue_of);
      const prev = byId.get(cur.reissue_of);
      if (!prev) break;
      cur = prev;
    }
    return cur.id;
  }

  /** Последний лист цепочки `reissue_of` от корня (независимо от
   * терминальности статуса); при повреждённой/разветвлённой истории —
   * детерминированно самый новый лист. */
  reissueChainLeaf(rootId: number): DelegationRow | undefined {
    const root = this.get(rootId);
    if (!root) return undefined;
    const rows = this.delegationsByTask(root.task_key);
    const children = new Map<number, DelegationRow[]>();
    for (const r of rows) {
      if (r.reissue_of == null) continue;
      const list = children.get(r.reissue_of) ?? [];
      list.push(r);
      children.set(r.reissue_of, list);
    }
    let cur = root;
    const seen = new Set<number>([cur.id]);
    for (;;) {
      const next = (children.get(cur.id) ?? [])
        .filter((r) => !seen.has(r.id))
        .sort((a, b) => b.id - a.id)[0];
      if (!next) return cur;
      seen.add(next.id);
      cur = next;
    }
  }

  /** Активная выкладка exactly этой аудит-цепочки: корень хранится в
   * `audit_root_delegation_id`, у legacy-записей — в самом current id. */
  auditingReleaseByAuditRoot(rootId: number): ReleaseRow | undefined {
    return this.db
      .prepare(
        `SELECT * FROM releases
         WHERE status = 'auditing'
           AND COALESCE(audit_root_delegation_id, audit_delegation_id) = ?
         ORDER BY id DESC LIMIT 1`,
      )
      .get(rootId) as ReleaseRow | undefined;
  }

  /**
   * §5.4 reissue in one transaction: the old row moves to `reissued` and a
   * new `dispatching` row with `reissue_of` is inserted atomically, so a
   * service restart mid-reissue cannot leave a duplicate. Returns the new
   * row, or undefined when the old row already left `stalled`/`quota`/
   * `failed`. The reissue retries the SAME round (§4.1 r23): it inherits
   * `round` and `continue_from`, so a later manual delegate is the next
   * round, not the reissue.
   */
  reissue(
    id: number,
    next: {
      route: string;
      preset: string;
      provider: string;
      projectId?: string | null;
      presetSnapshot?: PresetSnapshot;
    },
  ): DelegationRow | undefined {
    const next_ = this.db.transaction(() => {
      const row = this.get(id);
      const isReleaseAudit = row?.level === "release-audit";
      const reissuePending = row
        ? row.setup_errors.includes('"step":"reissue-pending"')
        : false;
      const terminalReissueSource =
        (row?.status === "stalled" ||
          row?.status === "quota" ||
          row?.status === "failed") &&
        (!isReleaseAudit || reissuePending);
      const activeReleaseAuditSource =
        isReleaseAudit &&
        reissuePending &&
        (row?.status === "running" || row?.status === "dispatching");
      if (!row || (!terminalReissueSource && !activeReleaseAuditSource)) {
        return undefined;
      }
      // ADR-0049 / §5.4: отмена, выигравшая CAS против перевыпуска, блокирует
      // вставку преемника. Если стоит coordinator-cancel — перевыпуск невозможен.
      if (row.setup_errors.includes('"step":"coordinator-cancel"')) {
        return undefined;
      }
      let auditRelease: ReleaseRow | undefined;
      if (isReleaseAudit) {
        const rootId = this.reissueChainRootId(row);
        auditRelease = this.auditingReleaseByAuditRoot(rootId);
        if (!auditRelease) return undefined;
      }
      const now = Date.now();
      const oldUpdate = (isReleaseAudit || reissuePending)
        ? this.db
            .prepare(
              `UPDATE delegations SET status = 'reissued', updated_at = ?
               WHERE id = ?
                 AND setup_errors LIKE '%"step":"reissue-pending"%'
                 AND setup_errors NOT LIKE '%"step":"coordinator-cancel"%'`,
            )
            .run(now, id)
        : this.db
            .prepare(
              `UPDATE delegations SET status = 'reissued', updated_at = ?
               WHERE id = ? AND setup_errors NOT LIKE '%"step":"coordinator-cancel"%'`,
            )
            .run(now, id);
      if (oldUpdate.changes === 0) return undefined;
      const projectId = auditRelease
        ? attachReleaseRepoBinding(row.attach)?.project_id ??
          auditRelease.settings_project_id ?? auditRelease.project_id ?? row.project_id
        : next.projectId ?? row.project_id;
      const hasRolePackColumns = this.delegationRolePackColumnsPresent();
      const info = this.db
        .prepare(
          `INSERT INTO delegations (
            task_key, task_id, project_id, coordinator_thread_id, level,
            route, preset, provider, status, reissue_of, round, continue_from,
            explicit_route, no_code, attach${hasRolePackColumns ? `, role_pack, role_pack_rev,
            role_pack_base_sha, role_pack_target_url, role_pack_target_branch` : ""},
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'dispatching', ?, ?, ?, ?, ?, ?${hasRolePackColumns ? ", ?, ?, ?, ?, ?" : ""}, ?, ?)`,
        )
        .run(
          row.task_key,
          row.task_id,
          projectId,
          row.coordinator_thread_id,
          row.level,
          next.route,
          next.preset,
          next.provider,
          id,
          row.round,
          row.continue_from,
          // §5.4 (PLUG-186): an explicit --route/--preset lineage keeps
          // restarting the chain and skipping every used route — the
          // flag must reach each reissue, not just the first one.
          row.explicit_route,
          // §4.1 r28: a reissue is the same dispatch — the «без кода»
          // mark inherits with the round fields.
          row.no_code,
          // §20.1 п.4: the attach spec survives the reissue — the same
          // path list goes into the reissued seed prompt. §33.0/§7:
          // preset_snapshot does NOT survive a route change; the release
          // repository binding and the other immutable keys do.
          next.presetSnapshot
            ? withPresetSnapshot(row.attach, next.presetSnapshot, "policy")
            : withoutPresetSnapshot(row.attach),
          ...(hasRolePackColumns ? [
            row.role_pack ?? null,
            row.role_pack_rev ?? null,
            row.role_pack_base_sha ?? null,
            row.role_pack_target_url ?? null,
            row.role_pack_target_branch ?? null,
          ] : []),
          now,
          now,
        );
      const inserted = this.get(Number(info.lastInsertRowid));
      // ADR-0049: split-brain guard — current audit pointer advances in
      // the same SQLite transaction as `reissued` + successor insert.
      if (inserted && isReleaseAudit && auditRelease) {
        this.db
          .prepare(
            `UPDATE releases SET audit_delegation_id = ?, updated_at = ?
             WHERE id = ? AND status = 'auditing'`,
          )
          .run(inserted.id, now, auditRelease.id);
      }
      // ADR-0049: the reissue-pending marker's lifetime ends with the
      // successor insert — same transaction, so the pump never observes
      // a completed reissue that still carries the hold marker.
      if (inserted) {
        try {
          const parsed = JSON.parse(row.setup_errors) as unknown;
          if (Array.isArray(parsed)) {
            const kept = (parsed as { step?: string }[]).filter(
              (e) =>
                e?.step !== "reissue-pending" &&
                e?.step !== "reissue-decision-pending" &&
                e?.step !== TASK_PROJECT_WAIT_STEP,
            );
            if (kept.length !== parsed.length) {
              this.db
                .prepare(
                  `UPDATE delegations SET setup_errors = ? WHERE id = ?`,
                )
                .run(JSON.stringify(kept), id);
            }
          }
        } catch {
          // corrupt setup_errors — the reissue itself already landed
        }
      }
      return inserted;
    })();
    if (next_ !== undefined) this.onDelegationFinished?.(id, "reissued");
    return next_;
  }

  /**
   * §4.1: the next round number for a task — one above the highest round
   * the task already has.
   */
  nextRound(taskKey: string): number {
    const row = this.db
      .prepare(
        `SELECT COALESCE(MAX(round), 0) + 1 AS n FROM delegations
         WHERE task_key = ?`,
      )
      .get(normalizeTaskKey(taskKey)) as { n: number };
    return row.n;
  }

  /**
   * §4.1: the newest delegation of the task with a recorded round result —
   * the SHA the next round continues from.
   */
  latestResultByTask(taskKey: string): DelegationRow | undefined {
    return this.db
      .prepare(
        `SELECT * FROM delegations
         WHERE task_key = ? AND result_sha IS NOT NULL
         ORDER BY id DESC LIMIT 1`,
      )
      .get(normalizeTaskKey(taskKey)) as DelegationRow | undefined;
  }

  /**
   * §4.1: the recorded result a `continue_from` sha points at — its branch
   * and the round that produced it — for the «Заход N» / «Проверяемый
   * итог» instruction texts. Null when the ref names no recorded result
   * (e.g. an arbitrary `--from` commit).
   */
  resultRefForSha(
    taskKey: string,
    sha: string,
  ): { branch: string | null; round: number } | null {
    const row = this.db
      .prepare(
        `SELECT result_branch, round FROM delegations
         WHERE task_key = ? AND result_sha = ?
         ORDER BY id DESC LIMIT 1`,
      )
      .get(normalizeTaskKey(taskKey), sha) as
      | { result_branch: string | null; round: number }
      | undefined;
    return row ? { branch: row.result_branch, round: row.round } : null;
  }

  /** §4.1: record the executor worktree's state at `done`. §17.2 (С3):
   * a CHANGED `result_sha` — a revived thread that committed more —
   * voids the recorded merge: the new commits were never merged, so
   * `merge` must no longer answer `already-merged` and `release` must
   * not publish the stale `merged_into` range. */
  setRoundResult(
    id: number,
    result: {
      envId?: string | null;
      branch: string | null;
      sha: string;
      commits: number | null;
      dirty: boolean;
    },
  ): void {
    const prev = this.get(id);
    const shaChanged = prev != null && prev.result_sha !== result.sha;
    this.db
      .prepare(
        `UPDATE delegations SET result_env_id = ?, result_branch = ?,
         result_sha = ?, result_commits = ?, result_dirty = ?,
         merge_status = CASE WHEN ? THEN NULL ELSE merge_status END,
         merged_into = CASE WHEN ? THEN NULL ELSE merged_into END,
         merged_sha = CASE WHEN ? THEN NULL ELSE merged_sha END,
         merged_at = CASE WHEN ? THEN NULL ELSE merged_at END,
         updated_at = ?
         WHERE id = ?`,
      )
      .run(
        result.envId ?? null,
        result.branch,
        result.sha,
        result.commits,
        result.dirty ? 1 : 0,
        shaChanged ? 1 : 0,
        shaChanged ? 1 : 0,
        shaChanged ? 1 : 0,
        shaChanged ? 1 : 0,
        Date.now(),
        id,
      );
    // §32.5.1 п. 2: фактическая ветка раздачи известна только здесь —
    // delegation.done эмитится раньше, до сбора итога круга.
    if (prev?.task_key) {
      this.notifyEventObserver("delegation.result", {
        task: prev.task_key,
        delegationId: id,
      });
    }
  }

  /**
   * §14: the newest `done` delegation of the task with a recorded round
   * result — the row `merge <KEY>` targets.
   */
  latestDoneResultByTask(taskKey: string): DelegationRow | undefined {
    return this.db
      .prepare(
        `SELECT * FROM delegations
         WHERE task_key = ? AND status = 'done' AND result_sha IS NOT NULL
         ORDER BY id DESC LIMIT 1`,
      )
      .get(normalizeTaskKey(taskKey)) as DelegationRow | undefined;
  }

  /** §14: the merge landed — record target branch, merge commit, time. */
  setMerged(id: number, merged: { into: string; sha: string }): void {
    this.db
      .prepare(
        `UPDATE delegations SET merge_status = 'merged', merged_into = ?,
         merged_sha = ?, merged_at = ?, updated_at = ? WHERE id = ?`,
      )
      .run(merged.into, merged.sha, Date.now(), Date.now(), id);
  }

  /** §14: a merge outcome that produced no merge commit. */
  setMergeStatus(
    id: number,
    status: "conflict" | "fix-delegated" | "failed",
  ): void {
    this.db
      .prepare(
        `UPDATE delegations SET merge_status = ?, updated_at = ? WHERE id = ?`,
      )
      .run(status, Date.now(), id);
  }


  /** Drop every `setup_errors` entry of one step — after a successful retry. */
  clearSetupError(id: number, step: string): void {
    const row = this.get(id);
    if (!row) return;
    let errors: SetupError[] = [];
    try {
      const parsed = JSON.parse(row.setup_errors) as unknown;
      if (Array.isArray(parsed)) errors = parsed as SetupError[];
    } catch {
      return;
    }
    const kept = errors.filter((e) => e?.step !== step);
    if (kept.length === errors.length) return;
    this.db
      .prepare(`UPDATE delegations SET setup_errors = ?, updated_at = ? WHERE id = ?`)
      .run(JSON.stringify(kept), Date.now(), id);
  }


  /**
   * §5.4 (r34.27, PLUG-448, ADR-0049): Atomic CAS cancellation of a
   * delegation carrying `reissue-pending`. In a single SQLite transaction:
   * a) checks presence of `reissue-pending` in setup_errors (and absence of coordinator-cancel);
   * b) atomically sets status to 'running' (if thread_id != null) or 'dispatching';
   * c) removes `reissue-pending` from setup_errors;
   * d) records 'coordinator-cancel' and 'coordinator-cancel-pending' in setup_errors;
   * e) sets result_notice = 'self-cancel' and result_notified_at = now.
   *
   * Holding running/dispatching preserves the partial unique index
   * `delegations(task_key) WHERE status IN ('dispatching','running')`
   * from split-brain until thread stopping is confirmed.
   */
  cancelReissuePending(id: number, actor: string = "cli"): boolean {
    return this.db.transaction(() => {
      const row = this.get(id);
      if (!row) return false;
      let errors: SetupError[] = [];
      try {
        const parsed = JSON.parse(row.setup_errors) as unknown;
        if (Array.isArray(parsed)) errors = parsed as SetupError[];
      } catch {
        errors = [];
      }
      if (!errors.some((e) => e?.step === "reissue-pending")) return false;
      if (errors.some((e) => e?.step === "coordinator-cancel")) return false;

      errors = errors.filter(
        (e) =>
          e?.step !== "reissue-pending" &&
          e?.step !== "coordinator-cancel-pending" &&
          e?.step !== "coordinator-cancel",
      );
      errors.push({ step: "coordinator-cancel", message: actor });
      errors.push({ step: "coordinator-cancel-pending", message: actor });

      const at = Date.now();
      const nextStatus = row.thread_id != null ? "running" : "dispatching";
      const info = this.db
        .prepare(
          `UPDATE delegations
           SET status = CASE WHEN thread_id IS NOT NULL THEN 'running' ELSE 'dispatching' END,
               setup_errors = ?,
               result_notified_at = ?,
               result_notice = 'self-cancel',
               updated_at = ?
           WHERE id = ?
             AND setup_errors LIKE '%"step":"reissue-pending"%'
             AND setup_errors NOT LIKE '%"step":"coordinator-cancel"%'`,
        )
        .run(JSON.stringify(errors), at, at, id);

      if (info.changes === 0) return false;
      const fresh = this.get(id);
      if (fresh) this.emitDelegationTransition(fresh, nextStatus, at);
      return true;
    })();
  }

  /** Canonical audit-chain cancellation finalization: the terminal
   * `cancelled` state, the permanent `coordinator-cancel` marker and the
   * removal of `coordinator-cancel-pending` are one transaction — the
   * reissue CAS never races a half-written cancellation. */
  completeCoordinatorCancel(id: number, actor: string = "release-terminal"): boolean {
    let wasActive = false;
    const completed = this.db.transaction(() => {
      const row = this.get(id);
      if (!row) return false;
      wasActive = row.status === "dispatching" || row.status === "running";
      let errors: SetupError[] = [];
      try {
        const parsed = JSON.parse(row.setup_errors) as unknown;
        if (Array.isArray(parsed)) errors = parsed as SetupError[];
      } catch {
        // corrupt setup_errors are replaced below
      }
      errors = errors.filter(
        (e) =>
          e?.step !== "coordinator-cancel-pending" &&
          e?.step !== "coordinator-cancel" &&
          e?.step !== "reissue-pending" &&
          e?.step !== "queue-waiting" &&
          e?.step !== TASK_PROJECT_WAIT_STEP,
      );
      errors.push({ step: "coordinator-cancel", message: actor });
      const at = Date.now();
      this.db
        .prepare(
          `UPDATE delegations SET status = 'cancelled', queued_at = NULL,
           setup_errors = ?, updated_at = ?, finished_at = ? WHERE id = ?`,
        )
        .run(JSON.stringify(errors), at, at, id);
      const fresh = this.get(id);
      if (fresh) this.emitDelegationTransition(fresh, "cancelled", at);
      return true;
    })();
    if (completed && wasActive) {
      this.onDelegationFinished?.(id, "cancelled");
    }
    return completed;
  }

  /** ADR-0049 canonical dispatch-unknown negative: after the exact
   * metadata search and its control re-read both prove that BB created no
   * thread, the delegation terminal state and the release failure are one
   * transaction. `thread-not-created` is machine-readable; the unique-index
   * holder never remains active after the negative proof. */
  failAuditThreadNotCreated(
    id: number,
    releaseError: string,
    notice?: { kind: string; text: string },
  ): { changed: boolean; releaseId: number | null } {
    let delegationCancelled = false;
    const outcome = this.db.transaction(() => {
      const row = this.get(id);
      if (!row || (row.status !== "dispatching" && row.status !== "running")) {
        return { changed: false, releaseId: null };
      }
      let errors: SetupError[] = [];
      try {
        const parsed = JSON.parse(row.setup_errors) as unknown;
        if (Array.isArray(parsed)) errors = parsed as SetupError[];
      } catch {
        // corrupt setup_errors are replaced below
      }
      errors = errors.filter(
        (e) =>
          e?.step !== "coordinator-cancel-pending" &&
          e?.step !== "coordinator-cancel" &&
          e?.step !== "reissue-pending" &&
          e?.step !== "thread-not-created" &&
          e?.step !== "metadata-api-unavailable" &&
          e?.step !== "queue-waiting",
      );
      errors.push({ step: "thread-not-created", message: "exact metadata search negative" });
      errors.push({ step: "coordinator-cancel", message: "thread-not-created" });
      const at = Date.now();
      this.db
        .prepare(
          `UPDATE delegations SET status = 'cancelled', queued_at = NULL,
           setup_errors = ?, updated_at = ?, finished_at = ? WHERE id = ?`,
        )
        .run(JSON.stringify(errors), at, at, id);
      delegationCancelled = true;
      const fresh = this.get(id);
      if (fresh) this.emitDelegationTransition(fresh, "cancelled", at);

      const rootId = this.reissueChainRootId(row);
      const release = this.db
        .prepare(
          `SELECT * FROM releases
           WHERE status = 'auditing'
             AND (audit_delegation_id = ?
                  OR COALESCE(audit_root_delegation_id, audit_delegation_id) = ?)
           ORDER BY id DESC LIMIT 1`,
        )
        .get(id, rootId) as ReleaseRow | undefined;
      if (!release) return { changed: true, releaseId: null };
      const noticeSet = notice
        ? ", notice_text = ?, notice_kind = ?, notified_at = NULL"
        : "";
      const args: unknown[] = [releaseError, at, at];
      if (notice) args.push(notice.text, notice.kind);
      const info = this.db
        .prepare(
          `UPDATE releases SET status = 'failed', error = ?, updated_at = ?,
             terminal_at = COALESCE(terminal_at, ?)${noticeSet}
           WHERE id = ? AND status = 'auditing'`,
        )
        .run(...args, release.id);
      if (info.changes > 0) {
        this.deleteRemoteCheckReceipt(release.id);
      }
      const freshRelease = this.getRelease(release.id);
      if (info.changes > 0 && freshRelease) {
        this.emitReleaseTransition(freshRelease, "failed", at);
      }
      return { changed: info.changes > 0, releaseId: release.id };
    })();
    if (delegationCancelled) {
      this.onDelegationFinished?.(id, "cancelled");
    }
    return outcome;
  }

  /** ADR-0049: a proven pre-spawn dispatch refusal is terminal, but the
   * reissue decision is still in flight. Status, the hold marker and the
   * machine-readable refusal state are one transaction; `finished_at` is
   * written only when the reissue decision itself ends. */
  failReleaseAuditDispatchRefused(
    id: number,
    detail: string,
    refusalCode: string,
  ): boolean {
    const moved = this.db.transaction(() => {
      const row = this.get(id);
      if (!row || row.level !== "release-audit") return false;
      if (row.status !== "dispatching" && row.status !== "running") return false;
      let errors: SetupError[] = [];
      try {
        const parsed = JSON.parse(row.setup_errors) as unknown;
        if (Array.isArray(parsed)) errors = parsed as SetupError[];
      } catch {
        errors = [];
      }
      errors = errors.filter(
        (e) =>
          e?.step !== "reissue-pending" &&
          !String(e?.step ?? "").startsWith("dispatch-refused:") &&
          !String(e?.step ?? "").startsWith("dispatch-route:"),
      );
      errors.push({ step: "reissue-pending", message: "failed" });
      errors.push({
        step: `dispatch-refused:${refusalCode}`,
        message: detail.slice(0, 500),
      });
      errors.push({ step: `dispatch-route:${row.route}`, message: row.route });
      const at = Date.now();
      this.db
        .prepare(
          `UPDATE delegations SET status = 'failed', setup_errors = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(JSON.stringify(errors), at, id);
      const fresh = this.get(id);
      if (fresh) this.emitDelegationTransition(fresh, "failed", at);
      return true;
    })();
    if (moved) {
      this.onDelegationFinished?.(id, "failed");
    }
    return moved;
  }

  /** ADR-0049: ten consecutive metadata API outages fail the auditing
   * release, while the dispatch-unknown delegation itself remains active
   * and keeps the task's unique index until the exact search finishes. */
  failReleaseMetadataScanExhausted(
    id: number,
    releaseError: string,
    notice?: { kind: string; text: string },
  ): { changed: boolean; releaseId: number | null } {
    return this.db.transaction(() => {
      const row = this.get(id);
      if (!row || row.level !== "release-audit") {
        return { changed: false, releaseId: null };
      }
      let errors: SetupError[] = [];
      try {
        const parsed = JSON.parse(row.setup_errors) as unknown;
        if (Array.isArray(parsed)) errors = parsed as SetupError[];
      } catch {
        errors = [];
      }
      errors = errors.filter(
        (e) =>
          e?.step !== "metadata-api-outage-count" &&
          e?.step !== "metadata-api-unavailable" &&
          e?.step !== "retry-exhausted:metadata-api-unavailable" &&
          e?.step !== "coordinator-cancel-pending",
      );
      errors.push({
        step: "retry-exhausted:metadata-api-unavailable",
        message: "metadata api unavailable for 10 consecutive reconcile passes",
      });
      errors.push({
        step: "coordinator-cancel-pending",
        message: "release-terminal metadata scan exhausted",
      });
      const at = Date.now();
      this.db
        .prepare(
          `UPDATE delegations SET setup_errors = ?, updated_at = ? WHERE id = ?`,
        )
        .run(JSON.stringify(errors), at, id);

      const rootId = this.reissueChainRootId(row);
      const release = this.db
        .prepare(
          `SELECT * FROM releases
           WHERE status = 'auditing'
             AND (audit_delegation_id = ?
                  OR COALESCE(audit_root_delegation_id, audit_delegation_id) = ?)
           ORDER BY id DESC LIMIT 1`,
        )
        .get(id, rootId) as ReleaseRow | undefined;
      if (!release) return { changed: true, releaseId: null };
      const noticeSet = notice
        ? ", notice_text = ?, notice_kind = ?, notified_at = NULL"
        : "";
      const args: unknown[] = [releaseError, at, at];
      if (notice) args.push(notice.text, notice.kind);
      this.db
        .prepare(
          `UPDATE releases SET status = 'failed', error = ?, updated_at = ?,
             terminal_at = COALESCE(terminal_at, ?)${noticeSet}
           WHERE id = ? AND status = 'auditing'`,
        )
        .run(...args, release.id);
      this.deleteRemoteCheckReceipt(release.id);
      const freshRelease = this.getRelease(release.id);
      if (freshRelease) this.emitReleaseTransition(freshRelease, "failed", at);
      return { changed: true, releaseId: release.id };
    })();
  }

  /** ADR-0049: end a reissue decision without a successor — the terminal
   * outcome and the `reissue-pending` removal land in one transaction, so
   * the pump never sees an unmarked active row nor a terminal row still
   * holding the in-flight marker. */
  finishReissuePending(id: number, status: DelegationStatus): boolean {
    let wasActive = false;
    const finished = this.db.transaction(() => {
      const row = this.get(id);
      if (!row) return false;
      wasActive = row.status === "dispatching" || row.status === "running";
      let errors: SetupError[] = [];
      try {
        const parsed = JSON.parse(row.setup_errors) as unknown;
        if (Array.isArray(parsed)) errors = parsed as SetupError[];
      } catch {
        // corrupt setup_errors are replaced by the terminal write below
      }
      const kept = errors.filter((e) => e?.step !== "reissue-pending");
      const at = Date.now();
      this.db
        .prepare(
          `UPDATE delegations SET status = ?, setup_errors = ?, updated_at = ?,
           finished_at = CASE
             WHEN ? IN ('done','failed','stalled','quota','cancelled') THEN ?
             ELSE finished_at END
           WHERE id = ?`,
        )
        .run(status, JSON.stringify(kept), at, status, at, id);
      const fresh = this.get(id);
      if (fresh) this.emitDelegationTransition(fresh, status, at);
      return true;
    })();
    if (finished && wasActive && status !== "dispatching" && status !== "running") {
      this.onDelegationFinished?.(id, status);
    }
    return finished;
  }

  /** Quota groups and route names currently on hold (`route_holds.until`
   * in the future). `scope` limits the read to one hold purpose — the
   * route admission reads only `quota` while the sandbox is not active
   * (Zero-Leak §3.2 п.1). */
  heldGroups(now: number, scope?: RouteHoldScope): Set<string> {
    const rows = (scope
      ? this.db
        .prepare(`SELECT quota_group FROM route_holds WHERE until > ? AND scope = ?`)
        .all(now, scope)
      : this.db
        .prepare(`SELECT quota_group FROM route_holds WHERE until > ?`)
        .all(now)) as { quota_group: string }[];
    return new Set(rows.map((r) => r.quota_group));
  }

  /** Write (or extend) the hold of `group` in its own `scope` only — a
   * sandbox hold never overwrites the quota hold of the same key. §52.3
   * п.3: a live `quota` hold ending later than `until` stays as it is;
   * returns whether the row was written. */
  hold(
    group: string,
    until: number,
    reason: string,
    scope: RouteHoldScope = "quota",
    extra: {
      now?: number;
      kind?: RouteHoldKind;
      token?: string;
      probeAt?: number | null;
      probeRoute?: string;
    } = {},
  ): boolean {
    const at = extra.now ?? Date.now();
    const res = this.db
      .prepare(
        `INSERT OR REPLACE INTO route_holds
           (quota_group, scope, until, reason, kind, set_at, token, probe_at, probe_route)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?
         WHERE NOT EXISTS (
           SELECT 1 FROM route_holds
           WHERE quota_group = ? AND scope = ? AND scope = 'quota'
             AND until > ? AND until > ?
         )`,
      )
      .run(
        group, scope, until, reason,
        extra.kind ?? "short", at, extra.token ?? null,
        extra.probeAt ?? null, extra.probeRoute ?? null,
        group, scope, at, until,
      );
    return res.changes > 0;
  }

  /** §52.3 п.3: the only way to shorten a quota hold — by its owner. A
   * hold replaced meanwhile carries another token and is left alone. */
  replaceHold(
    group: string,
    token: string,
    patch: Partial<Pick<RouteHoldRow, "until" | "reason" | "kind" | "set_at" | "probe_at">>,
  ): boolean {
    const cols = Object.keys(patch) as (keyof typeof patch)[];
    if (!cols.length) return false;
    return this.db
      .prepare(
        `UPDATE route_holds SET ${cols.map((c) => `${c} = ?`).join(", ")}
         WHERE quota_group = ? AND scope = 'quota' AND token = ?`,
      )
      .run(...cols.map((c) => patch[c] ?? null), group, token).changes > 0;
  }

  quotaHoldsByToken(token: string): RouteHoldRow[] {
    return this.db
      .prepare(`SELECT * FROM route_holds WHERE scope = 'quota' AND token = ? ORDER BY quota_group`)
      .all(token) as RouteHoldRow[];
  }

  /** §52.4 п.5: a successful probe opens every group it was run for. */
  releaseHolds(token: string): number {
    return this.db
      .prepare(`DELETE FROM route_holds WHERE scope = 'quota' AND token = ?`)
      .run(token).changes;
  }

  /** §52.5 п.5: lift the quota hold of `group`, never a sandbox one. */
  clearQuotaHold(group: string): boolean {
    return this.db
      .prepare(`DELETE FROM route_holds WHERE quota_group = ? AND scope = 'quota'`)
      .run(group).changes > 0;
  }

  /**
   * §52.4 п.4: claim the most overdue probe — every hold of that route at
   * once. The next step is written before the launch, so a second tick, a
   * second instance or a restart never repeats it within the step. Empty —
   * nothing is due, or a probe is already running.
   */
  claimProbe(input: {
    now: number;
    stepMs: number;
    minHoldMs: number;
    token: string;
  }): RouteHoldRow[] {
    const { now, token } = input;
    const next = now + input.stepMs;
    const changes = this.db
      .prepare(
        `UPDATE route_holds
         SET probe_started_at = @now,
             probe_thread_id = NULL,
             token = @token,
             until = MAX(until, @minUntil),
             probe_at = CASE WHEN kind = 'reset' AND until <= @next THEN NULL ELSE @next END
         WHERE scope = 'quota' AND probe_at <= @now AND until > @now
           AND probe_route = (
             SELECT probe_route FROM route_holds
             WHERE scope = 'quota' AND probe_at <= @now AND until > @now
               AND probe_route IS NOT NULL
             ORDER BY probe_at, quota_group LIMIT 1
           )
           AND NOT EXISTS (
             SELECT 1 FROM route_holds
             WHERE scope = 'quota' AND probe_started_at IS NOT NULL
           )`,
      )
      .run({ now, token, next, minUntil: now + input.minHoldMs }).changes;
    return changes > 0 ? this.quotaHoldsByToken(token) : [];
  }

  setProbeThread(token: string, threadId: string): void {
    this.db
      .prepare(`UPDATE route_holds SET probe_thread_id = ? WHERE scope = 'quota' AND token = ?`)
      .run(threadId, token);
  }

  /** The probe is over; the hold itself stays. */
  finishProbe(token: string): void {
    this.db
      .prepare(
        `UPDATE route_holds SET probe_started_at = NULL, probe_thread_id = NULL
         WHERE scope = 'quota' AND token = ?`,
      )
      .run(token);
  }

  /** §52.4 п.6: the probe a previous instance left running. */
  activeProbeHold(): RouteHoldRow | undefined {
    return this.db
      .prepare(
        `SELECT * FROM route_holds
         WHERE scope = 'quota' AND probe_started_at IS NOT NULL AND token IS NOT NULL
         ORDER BY probe_started_at LIMIT 1`,
      )
      .get() as RouteHoldRow | undefined;
  }

  /** Zero-Leak §3.2 п.1: lift only the holds of `group` whose reason
   * starts with `reasonPrefix` (and, with `scope`, only in that scope).
   * An empty/blank prefix removes nothing (fail-closed), so a sandbox
   * unhold never clears a foreign quota hold. */
  unhold(group: string, reasonPrefix: string, scope?: RouteHoldScope): boolean {
    if (typeof reasonPrefix !== "string" || reasonPrefix.trim() === "") return false;
    // Exact, case-sensitive prefix (SQLite LIKE folds ASCII case).
    const res = scope
      ? this.db
        .prepare(
          `DELETE FROM route_holds
           WHERE quota_group = ? AND scope = ? AND substr(reason, 1, length(?)) = ?`,
        )
        .run(group, scope, reasonPrefix, reasonPrefix)
      : this.db
        .prepare(
          `DELETE FROM route_holds
           WHERE quota_group = ? AND substr(reason, 1, length(?)) = ?`,
        )
        .run(group, reasonPrefix, reasonPrefix);
    return res.changes > 0;
  }

  /** The live hold of `group` (the latest one across scopes, or in `scope`). */
  getHold(group: string, now: number = Date.now(), scope?: RouteHoldScope): RouteHoldRow | undefined {
    return (scope
      ? this.db
        .prepare(
          `SELECT * FROM route_holds WHERE quota_group = ? AND scope = ? AND until > ?
           ORDER BY until DESC LIMIT 1`,
        )
        .get(group, scope, now)
      : this.db
        .prepare(
          `SELECT * FROM route_holds WHERE quota_group = ? AND until > ?
           ORDER BY until DESC LIMIT 1`,
        )
        .get(group, now)) as RouteHoldRow | undefined;
  }

  isHeld(group: string, now: number = Date.now(), scope?: RouteHoldScope): boolean {
    return this.getHold(group, now, scope) !== undefined;
  }

  /** Strictly the `sandbox` scope (`sandbox-unavailable:` holds). */
  hasSandboxHold(group: string, now: number = Date.now()): boolean {
    return this.isHeld(group, now, "sandbox");
  }

  /** Live holds (`until > now`), optionally of one scope. */
  listHolds(now: number = Date.now(), scope?: RouteHoldScope): RouteHoldRow[] {
    return (scope
      ? this.db
        .prepare(`SELECT * FROM route_holds WHERE until > ? AND scope = ? ORDER BY until DESC`)
        .all(now, scope)
      : this.db
        .prepare(`SELECT * FROM route_holds WHERE until > ? ORDER BY until DESC`)
        .all(now)) as RouteHoldRow[];
  }

  holds(): RouteHoldRow[] {
    return this.db
      .prepare(`SELECT * FROM route_holds ORDER BY until DESC`)
      .all() as RouteHoldRow[];
  }

  // ── Roles (§13.2) ─────────────────────────────────────────────────

  /** The new-chat window's remembered pick for one project. */
  pendingRole(projectId: string): string | undefined {
    return (
      this.db
        .prepare(`SELECT role FROM pending_roles WHERE project_id = ?`)
        .get(projectId) as { role: string } | undefined
    )?.role;
  }

  /** custom-roles §7.2 п.3: the whole remembered pick — archetype and pack. */
  pendingRoleRow(projectId: string): PendingRoleRow | undefined {
    return this.db
      .prepare(`SELECT * FROM pending_roles WHERE project_id = ?`)
      .get(projectId) as PendingRoleRow | undefined;
  }

  /** Current selection wins: the row stores only the latest pick.
   * custom-roles §7.2 п.2: a pack pick stores `role = extends`,
   * `role_pack = packId`; a built-in pick clears `role_pack`. */
  setPendingRole(projectId: string, role: string, rolePack: string | null = null): void {
    if (!this.hasColumn("pending_roles", "role_pack")) {
      this.db
        .prepare(
          `INSERT INTO pending_roles (project_id, role, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT(project_id) DO UPDATE SET
             role = excluded.role, updated_at = excluded.updated_at`,
        )
        .run(projectId, role, Date.now());
      return;
    }
    this.db
      .prepare(
        `INSERT INTO pending_roles (project_id, role, role_pack, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(project_id) DO UPDATE SET
           role = excluded.role, role_pack = excluded.role_pack,
           updated_at = excluded.updated_at`,
      )
      .run(projectId, role, rolePack, Date.now());
  }

  /** All recorded thread roles, optionally filtered — the §17.1 r26
   * migration's scope (hook-written `orchestrator` rows). */
  listThreadRoles(
    filter: { role?: string; source?: ThreadRoleSource } = {},
  ): ThreadRoleRow[] {
    const where: string[] = [];
    const args: unknown[] = [];
    if (filter.role) {
      where.push("role = ?");
      args.push(filter.role);
    }
    if (filter.source) {
      where.push("source = ?");
      args.push(filter.source);
    }
    return this.db
      .prepare(
        `SELECT * FROM thread_roles` +
          (where.length ? ` WHERE ${where.join(" AND ")}` : "") +
          ` ORDER BY thread_id`,
      )
      .all(...args) as ThreadRoleRow[];
  }

  /** The decided role of a thread, when the hook or delegate recorded it. */
  threadRole(threadId: string): ThreadRoleRow | undefined {
    return this.db
      .prepare(`SELECT * FROM thread_roles WHERE thread_id = ?`)
      .get(threadId) as ThreadRoleRow | undefined;
  }

  /**
   * §13.2: record the decision once — or correct it. The delegate path
   * upserts because the hook may already have written `executor` from the
   * title alone before the delegation row existed (§4 step 4).
   */
  setThreadRole(
    threadId: string,
    role: string,
    source: ThreadRoleSource,
    pack: RolePackBinding | null = null,
  ): void {
    // custom-roles §1 п.4: every write sets BOTH binding columns — a write
    // without a pack clears a stale binding.
    if (!this.hasColumn("thread_roles", "role_pack")) {
      this.db
        .prepare(
          `INSERT INTO thread_roles (thread_id, role, decided_at, source)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(thread_id) DO UPDATE SET
             role = excluded.role,
             decided_at = excluded.decided_at,
             source = excluded.source`,
        )
        .run(threadId, role, Date.now(), source);
      if (role !== "none") this.clearRoleRemovalMarks(threadId);
      return;
    }
    this.db
      .prepare(
        `INSERT INTO thread_roles (thread_id, role, decided_at, source, role_pack, role_pack_rev)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(thread_id) DO UPDATE SET
           role = excluded.role,
           decided_at = excluded.decided_at,
           source = excluded.source,
           role_pack = excluded.role_pack,
           role_pack_rev = excluded.role_pack_rev`,
      )
      .run(threadId, role, Date.now(), source, pack?.packId ?? null, pack?.rev ?? null);
    if (role !== "none") this.clearRoleRemovalMarks(threadId);
  }

  /** §43.1 п.2 / §47.6 п.1 (PLUG-558) / §60.5 п.5 (PLUG-565): a role other
   * than `none` drops the removal mark, both orphan marks and the takeover
   * marks of the thread at once. */
  private clearRoleRemovalMarks(threadId: string): void {
    this.metaDelete(`role_removed:${threadId}`);
    this.metaDelete(`orphan_since:${threadId}`);
    this.metaDelete(`orphan_pushed:${threadId}`);
    this.metaDelete(`takeover:${threadId}`);
    this.metaDelete(`rebound_to:${threadId}`);
    this.metaDelete(`role_before_none:${threadId}`);
  }

  /** §60.6 п.1 (PLUG-565): the thread has ever coordinated — a delegation, a
   * release or a queue task in any status names it. Helpers do not count. */
  hasCoordinatorRows(threadId: string): boolean {
    return (
      this.db
        .prepare(
          `SELECT 1 FROM delegations WHERE coordinator_thread_id = ?
           UNION ALL SELECT 1 FROM releases WHERE coordinator_thread_id = ?
           UNION ALL SELECT 1 FROM task_queue WHERE coordinator_thread_id = ?
           LIMIT 1`,
        )
        .get(threadId, threadId, threadId) !== undefined
    );
  }

  // ── Role packs (custom-roles §2, PLUG-539) ────────────────────────

  /** custom-roles §6 п.1: the thread's pack binding, if any. */
  threadRolePack(threadId: string): RolePackBinding | undefined {
    const row = this.threadRole(threadId);
    return row?.role_pack != null && row.role_pack_rev != null
      ? { packId: row.role_pack, rev: row.role_pack_rev }
      : undefined;
  }

  rolePackRevision(id: number): RolePackRevisionRow | undefined {
    return this.db
      .prepare(`SELECT * FROM role_pack_revisions WHERE id = ?`)
      .get(id) as RolePackRevisionRow | undefined;
  }

  rolePackRevisionByContent(
    scope: string,
    packId: string,
    contentSha256: string,
  ): RolePackRevisionRow | undefined {
    return this.db
      .prepare(
        `SELECT * FROM role_pack_revisions
         WHERE scope = ? AND pack_id = ? AND content_sha256 = ?`,
      )
      .get(scope, packId, contentSha256) as RolePackRevisionRow | undefined;
  }

  rolePackFile(revId: number, relPath: string): string | undefined {
    return (
      this.db
        .prepare(`SELECT content FROM role_pack_files WHERE rev_id = ? AND rel_path = ?`)
        .get(revId, relPath) as { content: string } | undefined
    )?.content;
  }

  rolePackRow(scope: string, packId: string): RolePackRow | undefined {
    return this.db
      .prepare(`SELECT * FROM role_packs WHERE scope = ? AND pack_id = ?`)
      .get(scope, packId) as RolePackRow | undefined;
  }

  /** Active packs of the given scopes (custom-roles §7.1 candidates). */
  activeRolePacks(scopes: readonly string[]): RolePackRow[] {
    if (scopes.length === 0) return [];
    return this.db
      .prepare(
        `SELECT * FROM role_packs WHERE active = 1 AND scope IN (${scopes
          .map(() => "?")
          .join(",")}) ORDER BY pack_id, scope`,
      )
      .all(...scopes) as RolePackRow[];
  }

  /** All pack rows of the given scopes, active or not (CLI list/show). */
  rolePacksInScopes(scopes: readonly string[]): RolePackRow[] {
    if (scopes.length === 0) return [];
    return this.db
      .prepare(
        `SELECT * FROM role_packs WHERE scope IN (${scopes.map(() => "?").join(",")})
         ORDER BY pack_id, scope`,
      )
      .all(...scopes) as RolePackRow[];
  }

  /** All pack rows of one scope (CLI/global introspection). */
  rolePacksAll(scope?: string): RolePackRow[] {
    return scope === undefined
      ? (this.db.prepare(`SELECT * FROM role_packs ORDER BY pack_id, scope`).all() as RolePackRow[])
      : (this.db.prepare(`SELECT * FROM role_packs WHERE scope = ? ORDER BY pack_id, scope`).all(scope) as RolePackRow[]);
  }

  /** custom-roles §4 п.3: one `BEGIN IMMEDIATE` transaction — reuse the
   * revision with the same content in the same (scope, pack_id), else
   * insert it with its files; then point `role_packs` at it. */
  installRolePackRevisionRows(input: {
    scope: string;
    packId: string;
    contentSha256: string;
    name: string;
    description: string;
    extends: string;
    defaultLevel: string | null;
    gitMode: string;
    allowedPathsJson: string;
    toolsJson: string;
    bodyMarkdown: string;
    docPathsJson: string;
    files: ReadonlyArray<{ relPath: string; content: string }>;
    sourceKind: string;
    now: number;
  }): { revId: number; reused: boolean } {
    return this.db
      .transaction(() => {
        const existing = this.rolePackRevisionByContent(
          input.scope,
          input.packId,
          input.contentSha256,
        );
        let revId: number;
        let reused: boolean;
        if (existing) {
          revId = existing.id;
          reused = true;
        } else {
          const info = this.db
            .prepare(
              `INSERT INTO role_pack_revisions (
                 scope, pack_id, content_sha256, name, description, extends,
                 default_level, git_mode, allowed_paths_json, tools_json,
                 body_markdown, doc_paths_json, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              input.scope,
              input.packId,
              input.contentSha256,
              input.name,
              input.description,
              input.extends,
              input.defaultLevel,
              input.gitMode,
              input.allowedPathsJson,
              input.toolsJson,
              input.bodyMarkdown,
              input.docPathsJson,
              input.now,
            );
          revId = Number(info.lastInsertRowid);
          reused = false;
          const insertFile = this.db.prepare(
            `INSERT INTO role_pack_files (rev_id, rel_path, content) VALUES (?, ?, ?)`,
          );
          for (const f of input.files) insertFile.run(revId, f.relPath, f.content);
        }
        this.db
          .prepare(
            `INSERT INTO role_packs (scope, pack_id, active_rev, active, source_kind, updated_at)
             VALUES (?, ?, ?, 1, ?, ?)
             ON CONFLICT(scope, pack_id) DO UPDATE SET
               active_rev = excluded.active_rev, active = 1,
               source_kind = excluded.source_kind, updated_at = excluded.updated_at`,
          )
          .run(input.scope, input.packId, revId, input.sourceKind, input.now);
        return { revId, reused };
      })
      .immediate();
  }

  /** custom-roles §4 п.5: `active = 0` (the caller checked references). */
  setRolePackActive(scope: string, packId: string, active: boolean, now: number): boolean {
    return (
      this.db
        .prepare(
          `UPDATE role_packs SET active = ?, updated_at = ? WHERE scope = ? AND pack_id = ?`,
        )
        .run(active ? 1 : 0, now, scope, packId).changes > 0
    );
  }

  /** custom-roles §4 п.5: live references to a pack in one scope. */
  rolePackReferenceRows(scope: string, packId: string): {
    delegations: Array<{ id: number; task_key: string; project_id: string | null }>;
    pendingRoles: Array<{ project_id: string }>;
    threadRoles: Array<{ thread_id: string }>;
  } {
    const delegations = this.db
      .prepare(
        `SELECT d.id, d.task_key, d.project_id FROM delegations d
         JOIN role_pack_revisions r ON r.id = d.role_pack_rev
         WHERE d.status IN ('dispatching','running') AND d.role_pack = ?
           AND r.scope = ? ORDER BY d.id`,
      )
      .all(packId, scope) as Array<{ id: number; task_key: string; project_id: string | null }>;
    const pendingRoles = (
      this.db
        .prepare(`SELECT project_id FROM pending_roles WHERE role_pack = ? ORDER BY project_id`)
        .all(packId) as Array<{ project_id: string }>
    ).filter((r) =>
      scope === "*"
        ? !this.rolePackRow(r.project_id, packId)
        : r.project_id === scope,
    );
    const threadRoles = this.db
      .prepare(
        `SELECT t.thread_id FROM thread_roles t
         JOIN role_pack_revisions r ON r.id = t.role_pack_rev
         WHERE t.role_pack = ? AND r.scope = ? ORDER BY t.thread_id`,
      )
      .all(packId, scope) as Array<{ thread_id: string }>;
    return { delegations, pendingRoles, threadRoles };
  }

  // ── Coordinator watchdog (§5.6, r33.11) ──────────────────────────

  /** Threads whose decided role is `orchestrator` — the watchdog's scope. */
  orchestratorThreadIds(): string[] {
    const rows = this.db
      .prepare(
        `SELECT thread_id AS t FROM thread_roles WHERE role = 'orchestrator' ORDER BY decided_at DESC`,
      )
      .all() as { t: string }[];
    return rows.map((r) => r.t);
  }

  /** §32.3 (PLUG-360): Latest active coordinator thread id for alert routing. */
  /** §32.5.6: последний координатор проекта (по раздачам). */
  latestCoordinatorThreadIdForProject(projectId: string): string | undefined {
    const row = this.db
      .prepare(
        `SELECT coordinator_thread_id FROM delegations
         WHERE project_id = ? AND coordinator_thread_id IS NOT NULL AND coordinator_thread_id != ''
           AND ${NOT_DETACHED_ROLE("coordinator_thread_id")}
         ORDER BY id DESC LIMIT 1`,
      )
      .get(projectId) as { coordinator_thread_id: string } | undefined;
    return row?.coordinator_thread_id;
  }

  latestCoordinatorThreadId(): string | undefined {
    try {
      const task = this.db
        .prepare(
          `SELECT coordinator_thread_id FROM task_queue
           WHERE coordinator_thread_id IS NOT NULL AND coordinator_thread_id != ''
             AND ${NOT_DETACHED_ROLE("coordinator_thread_id")}
           ORDER BY updated_at DESC LIMIT 1`,
        )
        .get() as { coordinator_thread_id: string } | undefined;
      if (task?.coordinator_thread_id) return task.coordinator_thread_id;
    } catch {}

    try {
      const del = this.db
        .prepare(
          `SELECT coordinator_thread_id FROM delegations
           WHERE coordinator_thread_id IS NOT NULL AND coordinator_thread_id != ''
             AND ${NOT_DETACHED_ROLE("coordinator_thread_id")}
           ORDER BY id DESC LIMIT 1`,
        )
        .get() as { coordinator_thread_id: string } | undefined;
      if (del?.coordinator_thread_id) return del.coordinator_thread_id;
    } catch {}

    return undefined;
  }

  coordinatorWatchdogGet(
    coordinatorThreadId: string,
  ): CoordinatorWatchdogRow | undefined {
    return this.db
      .prepare(
        `SELECT * FROM coordinator_watchdog_state
         WHERE coordinator_thread_id = ?`,
      )
      .get(coordinatorThreadId) as CoordinatorWatchdogRow | undefined;
  }

  coordinatorWatchdogList(): CoordinatorWatchdogRow[] {
    return this.db
      .prepare(
        `SELECT * FROM coordinator_watchdog_state
         ORDER BY coordinator_thread_id`,
      )
      .all() as CoordinatorWatchdogRow[];
  }

  /** Get-or-create the row with a zeroed schedule. */
  coordinatorWatchdogEnsure(
    coordinatorThreadId: string,
  ): CoordinatorWatchdogRow {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO coordinator_watchdog_state
           (coordinator_thread_id, updated_at) VALUES (?, ?)`,
      )
      .run(coordinatorThreadId, Date.now());
    return this.coordinatorWatchdogGet(coordinatorThreadId)!;
  }

  /** Partial update — every listed key is written verbatim (NULL too). */
  coordinatorWatchdogPatch(
    coordinatorThreadId: string,
    patch: {
      idle_since?: number | null;
      nudge_count?: number;
      last_nudge_at?: number | null;
      escalated_at?: number | null;
      last_activity_at?: number;
    },
  ): void {
    const sets: string[] = [];
    const args: unknown[] = [];
    for (const key of [
      "idle_since",
      "nudge_count",
      "last_nudge_at",
      "escalated_at",
      "last_activity_at",
    ] as const) {
      if (key in patch) {
        sets.push(`${key} = ?`);
        args.push(patch[key]);
      }
    }
    if (!sets.length) return;
    this.coordinatorWatchdogEnsure(coordinatorThreadId);
    this.db
      .prepare(
        `UPDATE coordinator_watchdog_state
         SET ${sets.join(", ")}, updated_at = ?
         WHERE coordinator_thread_id = ?`,
      )
      .run(...args, Date.now(), coordinatorThreadId);
  }

  /** §5.6 п.4: a productive action or cleared queue — the schedule,
   * the escalation wait and the idle anchor all restart from zero, and
   * `last_activity_at` is unconditionally refreshed (a reset trigger
   * IS coordinator activity). */
  coordinatorWatchdogReset(coordinatorThreadId: string): void {
    this.coordinatorWatchdogPatch(coordinatorThreadId, {
      idle_since: null,
      nudge_count: 0,
      last_nudge_at: null,
      escalated_at: null,
      last_activity_at: Date.now(),
    });
  }

  coordinatorWatchdogDelete(coordinatorThreadId: string): void {
    this.db
      .prepare(
        `DELETE FROM coordinator_watchdog_state
         WHERE coordinator_thread_id = ?`,
      )
      .run(coordinatorThreadId);
  }

  /** §53.1 п.3: the §53 epoch; null — no key or not an integer, the
   * rules that depend on it are off. */
  stepGuardSince(): number | null {
    const raw = this.metaGet(STEP_GUARD_META);
    if (raw === undefined || raw.trim() === "") return null;
    const value = Number(raw);
    return Number.isSafeInteger(value) ? value : null;
  }

  /**
   * §5.6 п.1а–б, §53.2 (PLUG-631): tasks waiting on a coordinator. Of one
   * task the condition selects at most one row:
   *   (а) the NEWEST row, when it is `failed`/`stalled`/`quota`;
   *   (б) otherwise the newest RESULT row (§53.1 п.2), when it is `done`
   *       and not landed. Rows without a result above it — reviews,
   *       research, `--no-code` — must be settled at or after the §53
   *       epoch.
   * Rows whose staged feature the owner explicitly dropped
   * (`--force-drop-unmerged`) are settled and skipped. §5.6 (r34.1): only
   * rows finished at or after `installedAt`
   * (`coordinator_watchdog_installed_at`) count. §5.6 п.1 «г» (r34.86,
   * PLUG-636): a `published` release closes only rows finished at or before
   * it (`COALESCE(terminal_at, updated_at, created_at) >= finished_at`);
   * `auditing`/`publishing` hide the task unconditionally. Exactly one `?` —
   * `installedAt`; the §53 epoch goes into the text as an integer.
   */
  private coordinatorPendingCondition(alias = "d"): string {
    const since = this.stepGuardSince();
    const settledAbove =
      since === null
        ? "0"
        : `EXISTS (
                 SELECT 1 FROM delegations newest
                 WHERE newest.id = (
                     SELECT MAX(id) FROM delegations WHERE task_key = ${alias}.task_key
                   )
                   AND newest.status IN ('done', 'cancelled')
                   AND newest.finished_at >= ${since}
               )`;
    return `(
             (${alias}.status IN ('failed', 'stalled', 'quota')
               AND ${alias}.id = (
                 SELECT MAX(id) FROM delegations WHERE task_key = ${alias}.task_key
               ))
             OR (${alias}.status = 'done'
               AND (
                 ${alias}.merge_status IS NULL
                 OR ${alias}.merge_status IN ('conflict', 'failed')
               )
               AND ${alias}.id = (
                 SELECT MAX(r.id) FROM delegations r
                 WHERE r.task_key = ${alias}.task_key AND NOT ${rowWithoutResult("r")}
               )
               AND (
                 ${alias}.id = (
                   SELECT MAX(id) FROM delegations WHERE task_key = ${alias}.task_key
                 )
                 OR ${settledAbove}
               ))
           )
           AND ${alias}.finished_at >= ?
           AND ${alias}.task_key NOT IN (
             SELECT task_key FROM plugin_staged_features
             WHERE status = 'dropped'
           )
           AND NOT EXISTS (
             SELECT 1 FROM releases rel
             WHERE rel.task_key = ${alias}.task_key
               AND (rel.status IN ('auditing', 'publishing')
                 OR (rel.status = 'published'
                   AND COALESCE(rel.terminal_at, rel.updated_at, rel.created_at)
                     >= ${alias}.finished_at))
           )`;
  }

  private coordinatorPendingSelect(columns: string): string {
    return `SELECT ${columns} FROM delegations d
         WHERE d.coordinator_thread_id = ?
           AND ${this.coordinatorPendingCondition("d")}
         ORDER BY d.updated_at`;
  }

  coordinatorPendingTasks(
    coordinatorThreadId: string,
    installedAt = 0,
  ): { task_key: string; status: string; updated_at: number }[] {
    return this.db
      .prepare(
        this.coordinatorPendingSelect("d.task_key, d.status, d.updated_at"),
      )
      .all(coordinatorThreadId, installedAt) as {
      task_key: string;
      status: string;
      updated_at: number;
    }[];
  }

  /** §5.6 (r34.1): the same pending set as full rows — the 60 s
   * `reconcileUpstreamPass` reads result_sha/commits/project from them. */
  coordinatorPendingDelegations(
    coordinatorThreadId: string,
    installedAt = 0,
  ): DelegationRow[] {
    return this.db
      .prepare(this.coordinatorPendingSelect("d.*"))
      .all(coordinatorThreadId, installedAt) as DelegationRow[];
  }

  /**
   * §53.3 (PLUG-631): finished steps without a result this coordinator may
   * still owe a next move for — the task's NEWEST row, `done`, inside the
   * epochs and the age limit, with no landing or release after it and no
   * §53.2 row of the task at ANY coordinator. The tracker status is the
   * caller's part (`trackerTaskState`).
   */
  coordinatorOpenSteps(
    coordinatorThreadId: string,
    opts: { installedAt: number; now: number },
  ): DelegationRow[] {
    const since = this.stepGuardSince();
    if (since === null) return [];
    const notBefore = Math.max(
      since,
      opts.installedAt,
      opts.now - OPEN_STEP_MAX_AGE_MS,
    );
    return this.db
      .prepare(
        `SELECT d.* FROM delegations d
         WHERE d.coordinator_thread_id = ?
           AND d.status = 'done'
           AND ${rowWithoutResult("d")}
           AND d.finished_at >= ?
           AND d.id = (
             SELECT MAX(id) FROM delegations WHERE task_key = d.task_key
           )
           AND NOT EXISTS (
             SELECT 1 FROM delegations m
             WHERE m.task_key = d.task_key
               AND m.merge_status IN ('merged', 'merged-upstream')
               AND m.merged_at >= d.finished_at
           )
           AND NOT EXISTS (
             SELECT 1 FROM releases r
             WHERE r.task_key = d.task_key
               AND (r.status IN ('auditing', 'publishing')
                 OR (r.status = 'published' AND r.terminal_at >= d.finished_at))
           )
           AND NOT EXISTS (
             SELECT 1 FROM delegations p
             WHERE p.task_key = d.task_key
               AND ${this.coordinatorPendingCondition("p")}
           )
         ORDER BY d.updated_at`,
      )
      .all(coordinatorThreadId, notBefore, opts.installedAt) as DelegationRow[];
  }

  // ── «Waiting for a human» marks (§53.4, PLUG-631) ───────────────

  /** §53.4 п.2: the coordinator acting for the task — of the row §53.2
   * selects, else of the newest row; null — the task has no rows. */
  taskWaitCoordinator(taskKey: string, installedAt: number): string | null {
    const key = normalizeTaskKey(taskKey);
    const pending = this.db
      .prepare(
        `SELECT d.coordinator_thread_id AS tid FROM delegations d
         WHERE d.task_key = ? AND ${this.coordinatorPendingCondition("d")}`,
      )
      .get(key, installedAt) as { tid: string } | undefined;
    return pending?.tid ?? this.newestDelegation(key)?.coordinator_thread_id ?? null;
  }

  /** §53.1 п.2: the task's newest row, `L`. */
  newestDelegation(taskKey: string): DelegationRow | undefined {
    return this.db
      .prepare(
        `SELECT * FROM delegations WHERE task_key = ? ORDER BY id DESC LIMIT 1`,
      )
      .get(normalizeTaskKey(taskKey)) as DelegationRow | undefined;
  }

  setCoordinatorWait(taskKey: string, wait: CoordinatorWait): void {
    this.db
      .prepare(
        `INSERT INTO coordinator_waits
           (task_key, coordinator_thread_id, delegation_id, reason, set_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(task_key) DO UPDATE SET
           coordinator_thread_id = excluded.coordinator_thread_id,
           delegation_id = excluded.delegation_id,
           reason = excluded.reason,
           set_at = excluded.set_at`,
      )
      .run(
        normalizeTaskKey(taskKey),
        wait.coordinator_thread_id,
        wait.delegation_id,
        wait.reason,
        wait.set_at,
      );
  }

  /** §53.4 п.3: the mark still in force — the newest row and the acting
   * coordinator are the ones it was set for. */
  coordinatorWait(taskKey: string, installedAt: number): CoordinatorWait | null {
    const key = normalizeTaskKey(taskKey);
    const wait = this.db
      .prepare(
        `SELECT reason, set_at, delegation_id, coordinator_thread_id
         FROM coordinator_waits WHERE task_key = ?`,
      )
      .get(key) as CoordinatorWait | undefined;
    if (!wait) return null;
    if (this.newestDelegation(key)?.id !== wait.delegation_id) return null;
    return this.taskWaitCoordinator(key, installedAt) === wait.coordinator_thread_id
      ? wait
      : null;
  }

  /** Keys of the marks in force this coordinator holds. */
  coordinatorWaitKeys(coordinatorThreadId: string, installedAt: number): Set<string> {
    const rows = this.db
      .prepare(
        `SELECT task_key FROM coordinator_waits WHERE coordinator_thread_id = ?`,
      )
      .all(coordinatorThreadId) as { task_key: string }[];
    return new Set(
      rows
        .map((r) => r.task_key)
        .filter((key) => this.coordinatorWait(key, installedAt) !== null),
    );
  }

  /** §53.4 п.4: `--clear`, `merge`, `release`, `cancel` of the task. */
  clearCoordinatorWait(taskKey: string): boolean {
    return (
      this.db
        .prepare(`DELETE FROM coordinator_waits WHERE task_key = ?`)
        .run(normalizeTaskKey(taskKey)).changes > 0
    );
  }

  /** §53.4 п.4: an owner turn at `turnAt` answers every earlier mark of the
   * coordinator — which task it was about is unknown. */
  clearCoordinatorWaitsBefore(coordinatorThreadId: string, turnAt: number): number {
    return this.db
      .prepare(
        `DELETE FROM coordinator_waits
         WHERE coordinator_thread_id = ? AND set_at < ?`,
      )
      .run(coordinatorThreadId, turnAt).changes;
  }

  /** §5.6 п.9 (r34.1): `reconcileHistoryOnce` — every `done` row with a
   * recorded result and no landed merge status, WITHOUT the
   * `finished_at` epoch filter: historical rows get their
   * `merged-upstream` mark here once, so `bb orchestrator status`
   * stops showing them as unmerged. */
  doneDelegationsForReconcile(): DelegationRow[] {
    return this.db
      .prepare(
        `SELECT * FROM delegations
         WHERE status = 'done'
           AND result_sha IS NOT NULL
           AND COALESCE(result_commits, 0) > 0
           AND (merge_status IS NULL
             OR merge_status IN ('conflict', 'failed'))
         ORDER BY id`,
      )
      .all() as DelegationRow[];
  }

  /**
   * §5.6 (r34.1): the upstream-merge mark — atomic on purpose: the
   * WHERE still requires the same `result_sha` and an unmerged status,
   * so a fresh round or a local `merge` landing between the check and
   * the write can never be overwritten.
   */
  markMergedUpstream(
    id: number,
    resultSha: string,
    mergedInto: string,
    upstreamSha: string,
  ): boolean {
    const now = Date.now();
    const info = this.db
      .prepare(
        `UPDATE delegations SET merge_status = 'merged-upstream',
         merged_into = ?, merged_sha = ?, merged_at = ?, updated_at = ?
         WHERE id = ? AND status = 'done' AND result_sha = ?
           AND (merge_status IS NULL
             OR merge_status IN ('conflict', 'failed'))`,
      )
      .run(mergedInto, upstreamSha, now, now, id, resultSha);
    return info.changes > 0;
  }

  /** §5.6 (r34): with the work graph on, task_queue owns its tasks —
   * the watchdog wakes the coordinator only for these queue states. */
  taskQueueWatchKeys(coordinatorThreadId: string): string[] {
    const rows = this.db
      .prepare(
        `SELECT task_key AS k FROM task_queue
         WHERE coordinator_thread_id = ?
           AND status IN ('blocked', 'stalled', 'waiting_release_note')`,
      )
      .all(coordinatorThreadId) as { k: string }[];
    return rows.map((r) => r.k);
  }

  /** §5.6 (r34): keys registered in the task queue — excluded from the
   * delegation-based pending set while the graph drives them. */
  taskQueueKeys(coordinatorThreadId: string): Set<string> {
    const rows = this.db
      .prepare(
        `SELECT task_key AS k FROM task_queue
         WHERE coordinator_thread_id = ?`,
      )
      .all(coordinatorThreadId) as { k: string }[];
    return new Set(rows.map((r) => r.k));
  }

  /** §5.6 п.1: the coordinator still owns a working executor — while it
   * runs, sleeping is the contract, not a stall. */
  hasActiveForCoordinator(coordinatorThreadId: string): boolean {
    return (
      this.db
        .prepare(
          `SELECT 1 AS x FROM delegations
           WHERE coordinator_thread_id = ?
             AND status IN ('dispatching','running') LIMIT 1`,
        )
        .get(coordinatorThreadId) !== undefined
    );
  }

  // ── Helpers (§19.1/§19.4, r33) ─────────────────────────────────

  /**
   * §19.1: the limit check and the row insert are ONE transaction —
   * two parallel `helper` calls cannot both pass the cap. `perCaller`
   * is `helpers.maxActive`; `maxActive` is the policy's
   * `limits.maxActive`, shared with delegations.
   */
  insertHelperChecked(
    input: {
      callerThreadId: string;
      callerDelegationId?: number | null;
      coordinatorThreadId: string;
      projectId?: string | null;
      preset: string;
      route?: string | null;
      level?: string | null;
      title?: string | null;
    },
    caps: {
      /** `helpers.maxActive` — active helpers of THIS caller (§19.1:
       * the helpers setting is a per-caller cap). */
      perCaller: number;
      /** `limits.maxActive` — helpers count together with delegations
       * (ADR r33: «помощники в общем пределе политики»). */
      sharedMax?: number;
      /** §41.5 п.2: per-project `limits.maxActive` ceiling counted inside
       * `input.projectId` (delegations + helpers). */
      projectMax?: number;
      /** Optional localized message builder for `projectMax` refusal. */
      projectLimitMessage?: (count: number, max: number) => string;
    },
  ): HelperRow {
    return this.db.transaction(() => {
      const ownActive = this.activeHelpersByCaller(
        input.callerThreadId,
      ).length;
      if (ownActive >= caps.perCaller) {
        throw new OrchestratorError(
          "helper-limit",
          `active helpers ${ownActive}/${caps.perCaller}`,
        );
      }
      const helpersActive = this.helperActiveCount();
      if (caps.sharedMax !== undefined) {
        const shared = this.activeCount() + helpersActive;
        if (shared >= caps.sharedMax) {
          throw new OrchestratorError(
            "limit",
            `active delegations and helpers ${shared}/${caps.sharedMax}`,
          );
        }
      }
      if (caps.projectMax !== undefined && input.projectId) {
        const projectShared =
          this.activeCount({ projectId: input.projectId }) +
          this.helperActiveCount({ projectId: input.projectId });
        if (projectShared >= caps.projectMax) {
          throw new OrchestratorError(
            "limit",
            caps.projectLimitMessage
              ? caps.projectLimitMessage(projectShared, caps.projectMax)
              : `project ${input.projectId}: active delegations and helpers ${projectShared}/${caps.projectMax}`,
          );
        }
      }
      const now = Date.now();
      const info = this.db
        .prepare(
          `INSERT INTO helpers (
            caller_thread_id, caller_delegation_id, coordinator_thread_id,
            project_id, preset, route, level, title, status,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'dispatching', ?, ?)`,
        )
        .run(
          input.callerThreadId,
          input.callerDelegationId ?? null,
          input.coordinatorThreadId,
          input.projectId ?? null,
          input.preset,
          input.route ?? null,
          input.level ?? null,
          input.title ?? null,
          now,
          now,
        );
      return this.helper(Number(info.lastInsertRowid))!;
    })();
  }

  helper(id: number): HelperRow | undefined {
    return this.db.prepare(`SELECT * FROM helpers WHERE id = ?`).get(id) as
      | HelperRow
      | undefined;
  }

  helperByThreadId(threadId: string): HelperRow | undefined {
    return this.db
      .prepare(`SELECT * FROM helpers WHERE thread_id = ?`)
      .get(threadId) as HelperRow | undefined;
  }

  /** §19.6 status block + §19.1 merges/cancels — filtered listing. */
  listHelpers(
    filter: {
      coordinatorThreadId?: string;
      callerThreadId?: string;
      limit?: number;
    } = {},
  ): HelperRow[] {
    const where: string[] = [];
    const args: unknown[] = [];
    if (filter.coordinatorThreadId) {
      where.push("coordinator_thread_id = ?");
      args.push(filter.coordinatorThreadId);
    }
    if (filter.callerThreadId) {
      where.push("caller_thread_id = ?");
      args.push(filter.callerThreadId);
    }
    return this.db
      .prepare(
        `SELECT * FROM helpers` +
          (where.length ? ` WHERE ${where.join(" AND ")}` : "") +
          ` ORDER BY id DESC LIMIT ?`,
      )
      .all(...args, filter.limit ?? 50) as HelperRow[];
  }

  listActiveHelpers(): HelperRow[] {
    return this.db
      .prepare(
        `SELECT * FROM helpers WHERE status IN ('dispatching','running')
         ORDER BY id`,
      )
      .all() as HelperRow[];
  }

  helperActiveCount(opts?: { projectId?: string | null }): number {
    if (opts?.projectId) {
      return (
        this.db
          .prepare(
            `SELECT COUNT(*) n FROM helpers
             WHERE status IN ('dispatching','running') AND project_id = ?`,
          )
          .get(opts.projectId) as { n: number }
      ).n;
    }
    return (
      this.db
        .prepare(
          `SELECT COUNT(*) n FROM helpers
           WHERE status IN ('dispatching','running')`,
        )
        .get() as { n: number }
    ).n;
  }

  /** The caller's active helpers — the §19.1 `helper-limit` input and
   * the archive/delete cascade's target list. */
  activeHelpersByCaller(callerThreadId: string): HelperRow[] {
    return this.db
      .prepare(
        `SELECT * FROM helpers WHERE caller_thread_id = ?
         AND status IN ('dispatching','running') ORDER BY id`,
      )
      .all(callerThreadId) as HelperRow[];
  }

  /** §19.1: active helpers of one delegation — the done/merge gate and
   * the caller-delegation cascade. */
  activeHelpersByDelegation(delegationId: number): HelperRow[] {
    return this.db
      .prepare(
        `SELECT * FROM helpers WHERE caller_delegation_id = ?
         AND status IN ('dispatching','running') ORDER BY id`,
      )
      .all(delegationId) as HelperRow[];
  }

  /** Active helpers whose CALLER is this thread — the caller archive /
   * delete cascade (any caller: root chat or delegation executor). */
  activeHelpersByThreadCaller(callerThreadId: string): HelperRow[] {
    return this.activeHelpersByCaller(callerThreadId);
  }

  setHelperThread(id: number, threadId: string): void {
    this.db
      .prepare(
        `UPDATE helpers SET thread_id = ?, updated_at = ? WHERE id = ?`,
      )
      .run(threadId, Date.now(), id);
  }

  setHelperStatus(id: number, status: HelperStatus): void {
    this.db
      .prepare(`UPDATE helpers SET status = ?, updated_at = ? WHERE id = ?`)
      .run(status, Date.now(), id);
  }

  /** §5.3 ordering for helpers too — status first, `threads.stop` after:
   * an own stop must never read as an external interrupt. */
  setHelperStatusIf(
    id: number,
    from: HelperStatus,
    to: HelperStatus,
  ): boolean {
    return (
      this.db
        .prepare(
          `UPDATE helpers SET status = ?, updated_at = ?
           WHERE id = ? AND status = ?`,
        )
        .run(to, Date.now(), id, from).changes > 0
    );
  }

  bumpHelperResume(id: number): void {
    this.db
      .prepare(
        `UPDATE helpers SET resume_count = resume_count + 1,
         updated_at = ? WHERE id = ?`,
      )
      .run(Date.now(), id);
  }

  /** §19.1/§5.1 (PLUG-552): a new helper turn opened the first-response
   * window (spawn, relink, `resume`, `turn/started`) — record its start
   * and clear the per-turn response marker. */
  setHelperTurnStarted(id: number, at: number): void {
    this.db
      .prepare(
        `UPDATE helpers SET turn_started_at = ?, first_response_at = NULL,
         updated_at = ? WHERE id = ?`,
      )
      .run(at, Date.now(), id);
  }

  /** §19.1 (PLUG-552): first response event of the current turn; keeps
   * the earliest value. */
  setHelperFirstResponse(id: number, at: number): void {
    this.db
      .prepare(
        `UPDATE helpers
         SET first_response_at = COALESCE(first_response_at, ?), updated_at = ?
         WHERE id = ?`,
      )
      .run(at, Date.now(), id);
  }

  /** §19.1: the atomic terminal flip — a racing finish/cancel loses to
   * whoever committed first. Returns true when the row moved. */
  setHelperTerminal(id: number, to: HelperStatus): boolean {
    return (
      this.db
        .prepare(
          `UPDATE helpers SET status = ?, updated_at = ?
           WHERE id = ? AND status IN ('dispatching','running')`,
        )
        .run(to, Date.now(), id).changes > 0
    );
  }

  /** §19.1: the once-per-outcome line mark — atomic so a racing
   * notification path cannot double-send. */
  setHelperNotifiedIf(id: number, at: number): boolean {
    return (
      this.db
        .prepare(
          `UPDATE helpers SET notified_at = ?, updated_at = ?
           WHERE id = ? AND notified_at IS NULL`,
        )
        .run(at, Date.now(), id).changes > 0
    );
  }

  /** Dispatching and cancelled rows still lacking `thread_id` — the
   * reconcile's relink scope: a cancelled row's surfaced child is
   * still found and stopped (§19.1: «отмена до thread_id»). */
  listUnlinkedHelpers(): HelperRow[] {
    return this.db
      .prepare(
        `SELECT * FROM helpers WHERE thread_id IS NULL
         AND status IN ('dispatching','cancelled') ORDER BY id`,
      )
      .all() as HelperRow[];
  }

  /** §19.6: terminal helpers past the archive age whose thread has not
   * been archived yet — the marked `archived_at` keeps the janitor
   * pass from re-archiving the same row every minute. */
  listHelpersForArchive(olderThan: number): HelperRow[] {
    return this.db
      .prepare(
        `SELECT * FROM helpers WHERE thread_id IS NOT NULL
         AND status NOT IN ('dispatching','running')
         AND archived_at IS NULL AND updated_at < ? ORDER BY id`,
      )
      .all(olderThan) as HelperRow[];
  }

  markHelperArchived(id: number): void {
    this.db
      .prepare(`UPDATE helpers SET archived_at = ? WHERE id = ?`)
      .run(Date.now(), id);
  }

  clearHelperTurn(id: number): void {
    this.db
      .prepare(
        `UPDATE helpers SET turn_started_at = NULL, first_response_at = NULL,
         updated_at = ? WHERE id = ?`,
      )
      .run(Date.now(), id);
  }

  advanceHelperLastSeq(id: number, seq: number): void {
    this.db
      .prepare(
        `UPDATE helpers SET last_seq = MAX(COALESCE(last_seq, -1), ?),
         updated_at = ? WHERE id = ?`,
      )
      .run(seq, Date.now(), id);
  }

  /** §19.1: `notified_at` doubles as the once-per-outcome line mark —
   * a restart re-evaluates the outcome without duplicating the line. */
  setHelperNotified(id: number, at: number): void {
    this.db
      .prepare(`UPDATE helpers SET notified_at = ?, updated_at = ? WHERE id = ?`)
      .run(at, Date.now(), id);
  }

  // ── thread_facts (§19.3.6) ──────────────────────────────────────────

  /** The hook records every thread it sees with its `createdAt` — the
   * sync `configure` has no age fact of its own. */
  noteThreadSeen(
    threadId: string,
    createdAt: number | undefined,
    projectId: string | null = null,
    parentThreadId: string | null = null,
  ): void {
    this.db
      .prepare(
        `INSERT INTO thread_facts (thread_id, created_at, project_id, parent_thread_id)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(thread_id) DO UPDATE SET
           project_id = excluded.project_id, parent_thread_id = excluded.parent_thread_id,
           created_at = CASE WHEN thread_facts.created_at = 0 AND excluded.created_at > 0
             THEN excluded.created_at ELSE thread_facts.created_at END`,
      )
      .run(threadId, createdAt ?? 0, projectId, parentThreadId);
  }

  threadFacts(threadId: string): { projectId: string | null; parentThreadId: string | null } | undefined {
    return this.db.prepare(
      `SELECT project_id AS projectId, parent_thread_id AS parentThreadId FROM thread_facts WHERE thread_id = ?`,
    ).get(threadId) as ReturnType<DelegationStore["threadFacts"]>;
  }

  threadCreatedAt(threadId: string): number | undefined {
    return (
      this.db
        .prepare(`SELECT created_at FROM thread_facts WHERE thread_id = ?`)
        .get(threadId) as { created_at: number } | undefined
    )?.created_at;
  }

  // ── Manual role writes (§19.4) ──────────────────────────────────────

  /** §19.4: `role set … none` — the manual write is distinguishable from
   * a dispatch's: `thread_roles` keeps `source = delegate` and the §18.5
   * events table gets `role.manual` (who, when, the replaced role).
   * §25 (r33.4): the owner's in-window pick passes `source = "owner"`. */
  setRoleManual(
    threadId: string,
    role: string,
    actor: string,
    source: "delegate" | "owner" = "delegate",
    pack: RolePackBinding | null = null,
  ): void {
    const previous = this.threadRole(threadId)?.role ?? null;
    const at = Date.now();
    this.db.transaction(() => {
      this.setThreadRole(threadId, role, source, pack);
      if (role === "none") {
        // §60.6 п.2: the role this `none` replaced; `none` over `none` keeps it.
        if (previous !== null && previous !== "none") {
          this.metaSet(`role_before_none:${threadId}`, previous);
        }
        if (this.metaGet("last_owner_thread_id")?.trim() === threadId) {
          this.metaDelete("last_owner_thread_id");
          this.metaDelete("last_owner_message_at");
        }
      }
      const mark = this.handoffRoleMark(threadId);
      if (mark && mark.via !== "unresolved") {
        this.metaSet(
          `handoff_role:${threadId}`,
          JSON.stringify({
            ...mark,
            ...(source === "owner" ? { role } : {}),
            listChecked: true,
          }),
        );
      }
      this.emitEvent(
        "role.manual",
        {
          thread: threadId,
          role,
          previous,
          actor,
          rolePack: pack?.packId ?? null,
          rolePackRev: pack?.rev ?? null,
        },
        at,
      );
    })();
  }

  /** §19.4: the `role set … none` refusal input — every way this thread
   * participates in an active delegation or helper. */
  activeRoleParticipation(threadId: string): {
    executorDelegation: number | null;
    coordinatorDelegation: number | null;
    helperThread: number | null;
    helperCaller: number | null;
    helperCoordinator: number | null;
  } {
    const one = (sql: string) =>
      (
        this.db.prepare(sql).get(threadId) as { id: number } | undefined
      )?.id ?? null;
    return {
      executorDelegation: one(
        `SELECT id FROM delegations WHERE thread_id = ?
         AND status IN ('dispatching','running') LIMIT 1`,
      ),
      coordinatorDelegation: one(
        `SELECT id FROM delegations WHERE coordinator_thread_id = ?
         AND status IN ('dispatching','running') LIMIT 1`,
      ),
      helperThread: one(
        `SELECT id FROM helpers WHERE thread_id = ?
         AND status IN ('dispatching','running') LIMIT 1`,
      ),
      helperCaller: one(
        `SELECT id FROM helpers WHERE caller_thread_id = ?
         AND status IN ('dispatching','running') LIMIT 1`,
      ),
      helperCoordinator: one(
        `SELECT id FROM helpers WHERE coordinator_thread_id = ?
         AND status IN ('dispatching','running') LIMIT 1`,
      ),
    };
  }

  // ── Releases (orchestrator-release §2/§7) ─────────────────────────

  releaseStartConflict(input: {
    targetBranch: string;
    repoRoot?: string | null;
    /** PLUG-457/#668: realpath `--git-common-dir` цели — блокирует вторую
     * копию с вынесенными метаданными (`separate-git-dir`) атомарно. */
    commonDir?: string | null;
    /** PLUG-457: legacy-ключи того же репозитория (каталог метаданных
     * `separate-git-dir`, первая запись `worktree list`). */
    repoRootAliases?: string[];
    worktreePath?: string | null;
    /** PLUG-457: fail-closed для активных legacy-строк со старой схемы. */
    enforceLegacyTargetCheck?: boolean;
    /** PLUG-457: legacy-строки, принадлежность которых другому репозиторию
     * доказана вызывающим; такие не блокируют цель. */
    confirmedForeignLegacyIds?: number[];
  }): { kind: "target" | "checks" | "worktree"; taskKey: string } | null {
    // PLUG-457/#666: точный рабочий корень отделён от старых ключей каталогов
    // метаданных (`separate-git-dir`). Точный корень сопоставляется со всеми
    // записями; alias-ключи — только с переходными (host_id IS NULL), иначе
    // самостоятельный репозиторий, инициализированный в каталоге метаданных
    // другого репозитория, ложно блокирует цель по одноимённой ветке.
    const exactRoot = input.repoRoot || null;
    const exactCommonDir = input.commonDir || null;
    const aliasKeys = [
      ...new Set(
        (input.repoRootAliases ?? []).filter(
          (v): v is string => Boolean(v) && v !== exactRoot,
        ),
      ),
    ];
    const foreignLegacyIds = input.confirmedForeignLegacyIds ?? [];
    // PLUG-457: подтверждённо чужая legacy-выкладка не занимает нашу цель,
    // даже если её сохранённый (обрезанный старой версией) `repo_root`
    // совпал с нашим корнем.
    const notForeign = foreignLegacyIds.length
      ? ` AND id NOT IN (${foreignLegacyIds.map(() => "?").join(",")})`
      : "";
    if (exactRoot) {
      const busy = this.db
        .prepare(
          `SELECT id, task_key FROM releases
           WHERE status IN ('auditing','publishing')
             AND target_branch = ? AND repo_root = ?${notForeign} LIMIT 1`,
        )
        .get(input.targetBranch, exactRoot, ...foreignLegacyIds) as
        | { id: number; task_key: string }
        | undefined;
      if (busy) return { kind: "target", taskKey: busy.task_key };
    }
    if (exactCommonDir) {
      // PLUG-457/#668: общий каталог метаданных — две копии с разными
      // `repo_root` и одним `common_dir` не идут в одну ветку одновременно.
      // Самостоятельный репозиторий внутри каталога метаданных имеет другой
      // `common_dir` и здесь не ловится.
      const busy = this.db
        .prepare(
          `SELECT id, task_key FROM releases
           WHERE status IN ('auditing','publishing')
             AND target_branch = ? AND common_dir = ?${notForeign} LIMIT 1`,
        )
        .get(input.targetBranch, exactCommonDir, ...foreignLegacyIds) as
        | { id: number; task_key: string }
        | undefined;
      if (busy) return { kind: "target", taskKey: busy.task_key };
    }
    if (aliasKeys.length) {
      const aliasSlot = aliasKeys.map(() => "?").join(",");
      const busy = this.db
        .prepare(
          `SELECT id, task_key FROM releases
           WHERE status IN ('auditing','publishing')
             AND target_branch = ? AND host_id IS NULL AND common_dir IS NULL
             AND repo_root IN (${aliasSlot})${notForeign} LIMIT 1`,
        )
        .get(input.targetBranch, ...aliasKeys, ...foreignLegacyIds) as
        | { id: number; task_key: string }
        | undefined;
      if (busy) return { kind: "target", taskKey: busy.task_key };
    }
    if (input.enforceLegacyTargetCheck) {
      // PLUG-457: активная выкладка до PLUG-457 не несёт repo_root/host_id
      // (или несёт только repo_root каталога метаданных). Пока её
      // принадлежность не доказана как чужая, запуск второй выкладки в ту
      // же ветку отклоняется fail-closed.
      const legacyBusy = this.db
        .prepare(
          `SELECT id, task_key FROM releases
           WHERE status IN ('auditing','publishing')
             AND target_branch = ?
             AND (repo_root IS NULL OR host_id IS NULL OR common_dir IS NULL)${notForeign}
           LIMIT 1`,
        )
        .get(input.targetBranch, ...foreignLegacyIds) as
        | { id: number; task_key: string }
        | undefined;
      if (legacyBusy) {
        return { kind: "target", taskKey: legacyBusy.task_key };
      }
    }
    const checkConditions: string[] = [];
    const checkParams: unknown[] = [];
    if (exactRoot) {
      // PLUG-457/#666: точный рабочий корень — со всеми записями.
      checkConditions.push(`r.repo_root = ?`);
      checkParams.push(exactRoot);
    }
    if (exactCommonDir) {
      // PLUG-457/#668: общий каталог метаданных — тоже со всеми записями.
      checkConditions.push(`r.common_dir = ?`);
      checkParams.push(exactCommonDir);
    }
    if (aliasKeys.length) {
      // PLUG-457/#666: старые ключи каталогов метаданных — только с
      // переходными записями (host_id IS NULL).
      checkConditions.push(
        `r.host_id IS NULL AND r.common_dir IS NULL AND r.repo_root IN (${aliasKeys.map(() => "?").join(",")})`,
      );
      checkParams.push(...aliasKeys);
    }
    if (input.enforceLegacyTargetCheck) {
      checkConditions.push(
        `(r.repo_root IS NULL OR r.host_id IS NULL OR r.common_dir IS NULL)`,
      );
    }
    if (checkConditions.length) {
      // PLUG-457: незавершённая проверка подтверждённо чужой legacy-выкладки
      // не блокирует нашу цель.
      const notForeignCheck = foreignLegacyIds.length
        ? ` AND r.id NOT IN (${foreignLegacyIds.map(() => "?").join(",")})`
        : "";
      const checkBusy = this.db
        .prepare(
          `SELECT r.task_key, r.target_branch FROM command_runs cr
           JOIN releases r ON cr.run_key LIKE r.id || ':check:%'
           WHERE cr.source = 'check' AND cr.status = 'running'
             AND r.target_branch = ?${notForeignCheck}
             AND (${checkConditions.map((c) => `(${c})`).join(" OR ")})
           LIMIT 1`,
        )
        .get(input.targetBranch, ...foreignLegacyIds, ...checkParams) as
        | { task_key: string; target_branch: string }
        | undefined;
      if (checkBusy) return { kind: "checks", taskKey: checkBusy.task_key };
    }
    if (input.worktreePath) {
      const checkWtBusy = this.db
        .prepare(
          `SELECT r.task_key FROM command_runs cr
           JOIN releases r ON cr.run_key LIKE r.id || ':check:%'
           WHERE cr.source = 'check' AND cr.status = 'running'
             AND (r.worktree_path = ? OR cr.cwd = ?)
           LIMIT 1`,
        )
        .get(input.worktreePath, input.worktreePath) as
        | { task_key: string }
        | undefined;
      if (checkWtBusy) {
        return { kind: "checks", taskKey: checkWtBusy.task_key };
      }
    }
    if (input.worktreePath) {
      const wtBusy = this.db
        .prepare(
          `SELECT id, task_key FROM releases
           WHERE worktree_path = ? LIMIT 1`,
        )
        .get(input.worktreePath) as { id: number; task_key: string } | undefined;
      if (wtBusy) return { kind: "worktree", taskKey: wtBusy.task_key };
    }
    return null;
  }

  insertRelease(input: {
    taskKey: string;
    projectId: string;
    coordinatorThreadId: string;
    repoPath: string;
    branch: string;
    targetAction: "push" | "pr";
    targetBranch: string;
    noDocsReason?: string | null;
    noAdrReason?: string | null;
    kbNote?: string | null;
    noKbReason?: string | null;
    /** §6 (r8): resolved on step 1; absent only on pre-r8 rows. */
    settingsProjectId?: string | null;
    /** §2 r10 п.0: realpath основного каталога репозитория. С ним
     * вставка атомарно отказывает, когда в ту же цель (repo_root +
     * target_branch) уже идёт auditing/publishing выкладка. */
    repoRoot?: string | null;
    /** PLUG-457/#668: realpath `--git-common-dir` цели. Вторая копия с тем
     * же каталогом метаданных блокируется независимо от `repo_root`. */
    commonDir?: string | null;
    /** PLUG-457: legacy-ключи того же репозитория (см. `GitWorktreeRoot`). */
    repoRootAliases?: string[];
    /** PLUG-457: fail-closed для неразрешённых активных legacy-выкладок. */
    enforceLegacyTargetCheck?: boolean;
    /** PLUG-457: legacy-строки, принадлежность другому репозиторию доказана. */
    confirmedForeignLegacyIds?: number[];
    /** §2 / §18.5 (r11.18, PLUG-443): путь рабочей копии wt/release/<KEY>, резервируемый на шаге 1. */
    worktreePath?: string | null;
    copyRestore?: { branch: string; head: string | null; lockPath: string; owner: string };
    now?: number;
    hostId?: string | null;
  }, t: T = T_RU): ReleaseRow {
    const now = input.now ?? Date.now();
    const insert = this.db.transaction((): ReleaseRow => {
      // §2 r11.18: сначала более точный отказ о завершающихся проверках;
      // резервирование пути проверяется после него.
      const conflict = this.releaseStartConflict(input);
      if (conflict?.kind === "target") {
        throw new OrchestratorError(
          "release-target-busy",
          t("store.busyTarget", {
            target: input.targetBranch,
            busyKey: conflict.taskKey,
          }),
        );
      }
      if (conflict?.kind === "checks") {
        throw new OrchestratorError(
          "release-target-busy",
          t("rel.checksPending", {
            target: input.targetBranch,
            taskKey: conflict.taskKey,
          }),
        );
      }
      if (conflict?.kind === "worktree") {
        throw new OrchestratorError(
          "release-worktree-busy",
          t("rel.worktreeBusy", {
            path: input.worktreePath ?? "",
            busyKey: conflict.taskKey,
          }),
        );
      }
      let info;
      try {
        info = this.db
          .prepare(
            `INSERT INTO releases (
              task_key, project_id, coordinator_thread_id, repo_path, branch,
              target_action, target_branch, status, no_docs_reason, no_adr_reason, kb_note,
              no_kb_reason, settings_project_id, repo_root, worktree_path, stage, stage_at,
              stage_version, created_at, updated_at,
              restore_branch, restore_head, restore_lock_path, restore_owner, host_id,
              common_dir
            ) VALUES (?, ?, ?, ?, ?, ?, ?, 'auditing', ?, ?, ?, ?, ?, ?, ?, 'precheck', ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            normalizeTaskKey(input.taskKey),
            input.projectId,
            input.coordinatorThreadId,
            input.repoPath,
            input.branch,
            input.targetAction,
            input.targetBranch,
            input.noDocsReason ?? null,
            input.noAdrReason ?? null,
            input.kbNote ?? null,
            input.noKbReason ?? null,
            input.settingsProjectId ?? null,
            input.repoRoot ?? null,
            input.worktreePath ?? null,
            now,
            now,
            now,
            input.copyRestore?.branch ?? null,
            input.copyRestore?.head ?? null,
            input.copyRestore?.lockPath ?? null,
            input.copyRestore?.owner ?? null,
            normalizedHostId(input.hostId),
            input.commonDir ?? null,
          );
        return this.getRelease(Number(info.lastInsertRowid))!;
      } catch (err) {
        if (/UNIQUE constraint failed.*worktree_path/.test((err as Error).message)) {
          const wtBusy = this.db
            .prepare(`SELECT task_key FROM releases WHERE worktree_path = ? LIMIT 1`)
            .get(input.worktreePath) as { task_key: string } | undefined;
          throw new OrchestratorError(
            "release-worktree-busy",
            t("rel.worktreeBusy", {
              path: input.worktreePath,
              busyKey: wtBusy?.task_key ?? "unknown",
            }),
          );
        }
        throw err;
      }
    });
    return insert();
  }

  /** PLUG-457: активные выкладки в ту же `target_branch` — для проверки
   * принадлежности legacy-строк (`repo_root`/`host_id` до PLUG-457) ДО
   * захвата цели. Включает выкладки с незавершённой проверкой в
   * `command_runs`, чтобы гонка вставки legacy-строки не прошла мимо. */
  activeTargetReleases(targetBranch: string): ReleaseRow[] {
    return this.db
      .prepare(
        `SELECT DISTINCT r.* FROM releases r
         LEFT JOIN command_runs cr
           ON cr.run_key LIKE r.id || ':check:%'
          AND cr.source = 'check' AND cr.status = 'running'
         WHERE r.target_branch = ?
           AND (r.status IN ('auditing','publishing') OR cr.id IS NOT NULL)
         ORDER BY r.id`,
      )
      .all(targetBranch) as ReleaseRow[];
  }

  /** §2 r10 п.0: активные выкладки без записанного repo_root — строки
   * до r10; вызывающий вычисляет корень и дозаписывает, чтобы гейт одной
   * выкладки в цель их тоже видел. */
  releasesMissingRepoRoot(): ReleaseRow[] {
    return this.db
      .prepare(
        `SELECT * FROM releases
         WHERE status IN ('auditing','publishing') AND repo_root IS NULL
         ORDER BY id`,
      )
      .all() as ReleaseRow[];
  }

  setReleaseRepoRoot(id: number, repoRoot: string): void {
    this.db
      .prepare(`UPDATE releases SET repo_root = ? WHERE id = ?`)
      .run(repoRoot, id);
  }

  /** §2 r10 п.5: итоговая строка собрана — сохранить ДО отправки;
   * повтор такта только переотправляет этот текст. notified_at
   * сбрасывается: новая строка считается недоставленной. updated_at
   * НЕ двигаем — у отслеживаемых PR он остаётся моментом публикации
   * (база «72 ч» п.3). */
  setReleaseNotice(id: number, kind: string, text: string): void {
    this.db
      .prepare(
        `UPDATE releases SET notice_text = ?, notice_kind = ?,
           notified_at = NULL
         WHERE id = ?`,
      )
      .run(text, kind, id);
  }

  /** Итоговая строка + метка postPublish `finish` — одной транзакцией:
   * крах между записью строки и меткой оставил бы merging-запись без
   * признака «итог собран», и такт пересобрал бы дубль (PLUG-245 Б6). */
  setReleaseNoticeWithMeta(
    id: number,
    kind: string,
    text: string,
    metaKey: string,
    metaValue: string,
  ): void {
    this.db.transaction(() => {
      this.setReleaseNotice(id, kind, text);
      this.metaSet(metaKey, metaValue);
    })();
  }

  /** §2 r10 п.5: захват отправки — минус время захвата, протокол
   * claimResultDelivery (PLUG-190): захват старше 2 мин перехватывается
   * следующим тактом, лучше редкий дубль, чем потеря. Значение -1 от
   * кода до этой ревизии читается как давно устаревший захват.
   * updated_at не двигаем — он база «72 ч» п.3. */
  claimReleaseNotify(id: number): boolean {
    const now = Date.now();
    const staleAfter = -(now - 120_000);
    const info = this.db
      .prepare(
        `UPDATE releases SET notified_at = ?
         WHERE id = ? AND (
           notified_at IS NULL
           OR (notified_at < 0 AND notified_at >= ?)
         )`,
      )
      .run(-now, id, staleAfter);
    return info.changes > 0;
  }

  /** Доставка подтверждена — отметка и снятие сохранённой строки.
   * Условие на текст: если за время отправки записана СЛЕДУЮЩАЯ строка,
   * она не подтверждается и не стирается — её доставит досмотр. */
  confirmReleaseNotify(id: number, text: string): void {
    this.db
      .prepare(
        `UPDATE releases SET notified_at = ?,
           notice_text = NULL, notice_kind = NULL
         WHERE id = ? AND notice_text = ?`,
      )
      .run(Date.now(), id, text);
  }

  releaseReleaseNotify(id: number): void {
    this.db
      .prepare(
        `UPDATE releases SET notified_at = NULL
         WHERE id = ? AND notified_at < 0`,
      )
      .run(id);
  }

  /** §2 r10 п.5: записи с недоставленной итоговой строкой — досмотр
   * конвейера (включая устаревшие захваты). Сохранённая строка —
   * переотправка; published-запись БЕЗ строки — крах до её сохранения,
   * работа и текст собираются заново. */
  pendingReleaseNotices(): ReleaseRow[] {
    return this.db
      .prepare(
        `SELECT * FROM releases
         WHERE (
             notice_text IS NOT NULL OR status = 'published'
           ) AND (
             notified_at IS NULL
             OR (notified_at < 0 AND notified_at >= ?)
           )
         ORDER BY id`,
      )
      .all(-(Date.now() - 120_000)) as ReleaseRow[];
  }

  /** §2 r10 п.3: запись только что получила pr_url — начинаем следить.
   * Повторная инициализация (retry после сбоя) состояние не трогает. */
  initPrTracking(id: number): void {
    this.db
      .prepare(
        `UPDATE releases SET pr_state = 'open'
         WHERE id = ? AND pr_url IS NOT NULL AND pr_state IS NULL`,
      )
      .run(id);
  }

  /** §2 r10 п.3: записи выкладок, по которым идёт слежение за PR. */
  trackedPrReleases(): ReleaseRow[] {
    return this.db
      .prepare(
        `SELECT * FROM releases
         WHERE status = 'published' AND pr_url IS NOT NULL
           AND pr_state IN ('open','closed')
         ORDER BY id`,
      )
      .all() as ReleaseRow[];
  }

  /** §2 r10 п.3: одна запись на pr_url — трекинг ведёт новейшая. */
  latestReleaseByPrUrl(prUrl: string): ReleaseRow | undefined {
    return this.db
      .prepare(
        `SELECT * FROM releases WHERE pr_url = ? ORDER BY id DESC LIMIT 1`,
      )
      .get(prUrl) as ReleaseRow | undefined;
  }

  /** Условный переход pr_state — охрана строк п.3: UPDATE не сработал,
   * значит строку уже отправил другой такт. updated_at НЕ двигаем —
   * он остаётся моментом публикации PR (база для 72-часового stale). */
  transitionPrState(
    id: number,
    from: readonly string[],
    to: string,
    fields?: {
      prCheckedAt?: number | null;
      prClosedAt?: number | null;
      prStaleNotified?: number | null;
      prErrorCount?: number;
    },
  ): boolean {
    return this.db.transaction(() => {
      const sets = ["pr_state = ?"];
      const args: unknown[] = [to];
      const map: Record<string, string> = {
        prCheckedAt: "pr_checked_at",
        prClosedAt: "pr_closed_at",
        prStaleNotified: "pr_stale_notified",
        prErrorCount: "pr_error_count",
      };
      for (const [key, col] of Object.entries(map)) {
        if (fields && key in fields) {
          sets.push(`${col} = ?`);
          args.push((fields as Record<string, unknown>)[key]);
        }
      }
      // §15.2 (PLUG-474): the merge time is immutable evidence for the
      // janitor. Fill it on the transition itself without moving
      // `updated_at` (this method intentionally never touches that column).
      if (to === "merged" && !(fields && "prClosedAt" in fields)) {
        sets.push("pr_closed_at = COALESCE(pr_closed_at, ?)");
        args.push(Date.now());
      }
      const marks = from.map(() => "?").join(",");
      const info = this.db
        .prepare(
          `UPDATE releases SET ${sets.join(", ")}
           WHERE id = ? AND pr_state IN (${marks})`,
        )
        .run(...args, id, ...from);
      if (info.changes === 0) return false;
      // §18.5: событие PR — в той же транзакции, что и переход.
      const row = this.getRelease(id);
      if (row) this.emitPrTransition(row, to, Date.now());
      return true;
    })();
  }

  /** §2 r10 п.3: «PR висит 72 ч» — флаг, не состояние: после строки
   * опрос продолжается молча до MERGED/CLOSED («дальше молча»).
   * Условный UPDATE — одна строка на все такты. */
  markPrStaleNotified(id: number): boolean {
    const info = this.db
      .prepare(
        `UPDATE releases SET pr_stale_notified = 1
         WHERE id = ? AND pr_state = 'open' AND pr_stale_notified IS NULL`,
      )
      .run(id);
    return info.changes > 0;
  }

  /** Такт gh прошёл без смены состояния — отметка проверки и счётчик
   * ошибок (updated_at не двигаем: база 72 ч для п.3). */
  recordPrCheck(id: number, error: boolean, at = Date.now()): void {
    this.db
      .prepare(
        `UPDATE releases SET pr_checked_at = ?,
           pr_error_count = CASE WHEN ? THEN pr_error_count + 1 ELSE 0 END
         WHERE id = ?`,
      )
      .run(at, error ? 1 : 0, id);
  }

  /** §2 r10 п.3: старые записи с тем же pr_url слежение не ведут —
   * треком является новейшая. */
  supersedePrRows(prUrl: string, keepId: number): void {
    this.db
      .prepare(
        `UPDATE releases SET pr_state = 'superseded'
         WHERE pr_url = ? AND id != ?
           AND pr_state IN ('open','closed','stale','error')`,
      )
      .run(prUrl, keepId);
  }

  /** «PR обновлён» при досмотре: выложенная запись с тем же pr_url
   * была и раньше. */
  otherReleaseByPrUrl(prUrl: string, excludeId: number): boolean {
    return (
      this.db
        .prepare(
          `SELECT 1 FROM releases
           WHERE pr_url = ? AND id != ? AND status = 'published' LIMIT 1`,
        )
        .get(prUrl, excludeId) !== undefined
    );
  }

  metaDelete(key: string): void {
    this.db.prepare(`DELETE FROM plugin_meta WHERE key = ?`).run(key);
  }

  /** §17 r31: напоминание ревьюеру без вердикта — время и seq журнала
   * на момент отправки (второй промах считается только по ходу,
   * начавшемуся позже). */
  setVerdictNudge(id: number, nudgeSeq: number): void {
    this.db
      .prepare(
        `UPDATE delegations SET verdict_nudged_at = ?,
           verdict_nudge_seq = ?, updated_at = ? WHERE id = ?`,
      )
      .run(Date.now(), nudgeSeq, Date.now(), id);
  }

  getRelease(id: number): ReleaseRow | undefined {
    return this.db
      .prepare(`SELECT * FROM releases WHERE id = ?`)
      .get(id) as ReleaseRow | undefined;
  }

  latestReleaseByTask(taskKey: string): ReleaseRow | undefined {
    return this.db
      .prepare(
        `SELECT * FROM releases WHERE task_key = ? ORDER BY id DESC LIMIT 1`,
      )
      .get(normalizeTaskKey(taskKey)) as ReleaseRow | undefined;
  }

  activeReleaseByTask(taskKey: string): ReleaseRow | undefined {
    return this.db
      .prepare(
        `SELECT * FROM releases WHERE task_key = ?
         AND status IN ('auditing','publishing')`,
      )
      .get(normalizeTaskKey(taskKey)) as ReleaseRow | undefined;
  }

  /** §35.8: all releases of one task for `bb orchestrator status <KEY>`. */
  releasesByTask(taskKey: string): ReleaseRow[] {
    return this.db
      .prepare(
        `SELECT * FROM releases WHERE task_key = ? ORDER BY id DESC`,
      )
      .all(normalizeTaskKey(taskKey)) as ReleaseRow[];
  }

  releasesByStatuses(statuses: readonly string[]): ReleaseRow[] {
    if (!statuses.length) return [];
    const marks = statuses.map(() => "?").join(",");
    return this.db
      .prepare(
        `SELECT * FROM releases WHERE status IN (${marks}) ORDER BY id`,
      )
      .all(...statuses) as ReleaseRow[];
  }

  /**
   * §40.2 (PLUG-537, ADR-0079): terminal releases whose task still has a
   * release-audit delegation needing cancelOrphanAuditChain work. Declared as
   * an optional class method so mock stores in ReleaseDeps tests remain
   * type-compatible without implementing it.
   */
  terminalReleasesNeedingAuditCleanup?(): ReleaseRow[] {
    return this.db
      .prepare(TERMINAL_RELEASES_AUDIT_CLEANUP_SQL)
      .all() as ReleaseRow[];
  }

  releasesForStatus(coordinatorThreadId?: string): ReleaseStatusSummary[] {
    const active = "'auditing', 'publishing'";
    return this.db.prepare(
      `WITH recent AS (
         SELECT id FROM releases
         WHERE status NOT IN (${active})
           AND (@coordinator IS NULL OR coordinator_thread_id = @coordinator)
         ORDER BY id DESC LIMIT 50
       )
       SELECT id, task_key, status, stage, last_output_line, error
       FROM releases
       WHERE (@coordinator IS NULL OR coordinator_thread_id = @coordinator)
         AND (status IN (${active}) OR id IN (SELECT id FROM recent))
       ORDER BY id DESC`,
    ).all({ coordinator: coordinatorThreadId ?? null }) as ReleaseStatusSummary[];
  }

  updateRelease(
    id: number,
    fields: {
      status?: ReleaseStatus;
      headSha?: string | null;
      publishedSha?: string | null;
      remoteBaseSha?: string | null;
      auditDelegationId?: number | null;
      auditRootDelegationId?: number | null;
      auditPacketPath?: string | null;
      auditHeadSha?: string | null;
      prUrl?: string | null;
      publishBranch?: string | null;
      droppedUnmergedReason?: string | null;
      worktreePath?: string | null;
      stage?: string | null;
      stageDetail?: string | null;
      stageAt?: number | null;
      stageVersion?: number | null;
      lastOutputLine?: string | null;
      error?: string | null;
    },
  ): void {
    const sets: string[] = [];
    const args: unknown[] = [];
    const map: Record<string, string> = {
      status: "status",
      headSha: "head_sha",
      publishedSha: "published_sha",
      remoteBaseSha: "remote_base_sha",
      auditDelegationId: "audit_delegation_id",
      auditRootDelegationId: "audit_root_delegation_id",
      auditPacketPath: "audit_packet_path",
      auditHeadSha: "audit_head_sha",
      prUrl: "pr_url",
      publishBranch: "publish_branch",
      droppedUnmergedReason: "dropped_unmerged_reason",
      worktreePath: "worktree_path",
      stage: "stage",
      stageDetail: "stage_detail",
      stageAt: "stage_at",
      stageVersion: "stage_version",
      lastOutputLine: "last_output_line",
      error: "error",
    };
    for (const [key, col] of Object.entries(map)) {
      if (key in fields) {
        sets.push(`${col} = ?`);
        args.push((fields as Record<string, unknown>)[key]);
      }
    }
    // §2 r11.18: терминальный статус освобождает worktree_path, если нет активных проверок
    if (
      (fields.status === "published" ||
        fields.status === "rejected" ||
        fields.status === "failed") &&
      !("worktreePath" in fields)
    ) {
      if (!this.releaseHasRunningChecks(id)) {
        sets.push("worktree_path = CASE WHEN restore_owner IS NULL THEN NULL ELSE worktree_path END");
      }
    }
    if (!sets.length) return;
    sets.push("updated_at = ?");
    args.push(Date.now(), id);
    this.db.transaction(() => {
      // §18.5: терминальный статус через updateRelease (публикация в
      // release.ts идёт этим методом) — событие в той же транзакции,
      // но только при реальном переходе, не при повторной записи.
      const prev = this.getRelease(id);
      this.db
        .prepare(`UPDATE releases SET ${sets.join(", ")} WHERE id = ?`)
        .run(...args);
      if (
        fields.status &&
        ["published", "failed", "rejected"].includes(fields.status)
      ) {
        this.db
          .prepare(
            `UPDATE releases SET terminal_at = COALESCE(terminal_at, ?)
             WHERE id = ?`,
          )
          .run(Date.now(), id);
        this.deleteRemoteCheckReceipt(id);
      }
      if (fields.status && prev && prev.status !== fields.status) {
        const row = this.getRelease(id);
        if (row) this.emitReleaseTransition(row, fields.status, Date.now());
      }
    })();
  }

  /** §2 r11.18: снятие резервирования worktree_path после завершения и подтверждения остановки групп. */
  clearReleaseWorktreePath(id: number): void {
    this.db
      .prepare(`UPDATE releases SET worktree_path = NULL, updated_at = ?
                WHERE id = ? AND restore_owner IS NULL AND NOT EXISTS (
                  SELECT 1 FROM command_runs
                  WHERE source = 'check' AND status = 'running'
                    AND run_key LIKE releases.id || ':check:%'
                )`)
      .run(Date.now(), id);
  }

  pendingReleaseCopyRestores(): ReleaseRow[] {
    return this.db
      .prepare(`SELECT * FROM releases WHERE restore_owner IS NOT NULL`)
      .all() as ReleaseRow[];
  }

  completeReleaseCopyRestore(id: number, owner: string): void {
    this.db.transaction(() => {
      if (this.releaseHasRunningChecks(id)) return;
      this.db.prepare(`UPDATE releases SET
         restore_owner = NULL, restore_branch = NULL, restore_head = NULL,
         restore_lock_path = NULL, updated_at = ?,
         worktree_path = CASE WHEN status IN ('failed', 'rejected', 'published')
                              THEN NULL ELSE worktree_path END
         WHERE id = ? AND restore_owner = ?`).run(Date.now(), id, owner);
    })();
  }

  hasPendingReleaseCopyRestore(cwd: string): boolean {
    return this.db.prepare(`SELECT 1 FROM releases
      WHERE worktree_path = ? AND restore_owner IS NOT NULL`).get(cwd) !== undefined;
  }

  /** §2 r11.18: проверка наличия активных running проверок для выкладки. */
  releaseHasRunningChecks(id: number): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 FROM command_runs
         WHERE run_key LIKE ? AND source = 'check' AND status = 'running' LIMIT 1`,
      )
      .get(`${id}:check:%`);
    return row !== undefined;
  }

  runningChecksForRelease(id: number): CommandRunRow[] {
    return this.db
      .prepare(
        `SELECT * FROM command_runs
         WHERE run_key LIKE ? AND source = 'check' AND status = 'running'
         ORDER BY id`,
      )
      .all(`${id}:check:%`) as CommandRunRow[];
  }

  /**
   * §40.3 (PLUG-537, ADR-0079): running check command_runs belonging to
   * terminal releases via a single indexed scan of running checks. Declared
   * as an optional class method so mock stores in ReleaseDeps tests remain
   * type-compatible without implementing it.
   */
  runningChecksForTerminalReleases?(): {
    releaseId: number;
    run: CommandRunRow;
  }[] {
    const runs = this.db
      .prepare(
        `SELECT * FROM command_runs
         WHERE source = 'check' AND status = 'running'
         ORDER BY id`,
      )
      .all() as CommandRunRow[];
    if (runs.length === 0) return [];
    const terminalById = new Map<number, boolean>();
    const out: { releaseId: number; run: CommandRunRow }[] = [];
    for (const run of runs) {
      const m = /^([1-9][0-9]*):check:/i.exec(run.run_key);
      if (!m) continue;
      const releaseId = Number(m[1]);
      if (!Number.isSafeInteger(releaseId)) continue;
      let isTerminal = terminalById.get(releaseId);
      if (isTerminal === undefined) {
        const rel = this.getRelease(releaseId);
        isTerminal =
          rel !== undefined &&
          (rel.status === "failed" ||
            rel.status === "rejected" ||
            rel.status === "published");
        terminalById.set(releaseId, isTerminal);
      }
      if (isTerminal) out.push({ releaseId, run });
    }
    return out;
  }

  /** §2 r11.18: условный переход шага выкладки (WHERE status = 'auditing'). */
  transitionReleaseStage(
    id: number,
    stage: string,
    stageDetail?: string | null,
    stageAt?: number,
  ): { ok: boolean; stageVersion: number } {
    const at = stageAt ?? Date.now();
    return this.db.transaction(() => {
      const cur = this.getRelease(id);
      if (!cur || cur.status !== "auditing") return { ok: false, stageVersion: 0 };
      const nextVersion = (cur.stage_version ?? 0) + 1;
      const res = this.db
        .prepare(
          `UPDATE releases
           SET stage = ?, stage_detail = ?, stage_at = ?,
               stage_version = ?, last_output_line = NULL, updated_at = ?
           WHERE id = ? AND status = 'auditing'`,
        )
        .run(stage, stageDetail ?? null, at, nextVersion, at, id);
      return { ok: res.changes > 0, stageVersion: nextVersion };
    })();
  }

  /** §2 r11.18: условная запись последней строки вывода текущей команды проверки. */
  updateReleaseOutputLine(
    id: number,
    line: string,
    stageVersion: number,
  ): boolean {
    const res = this.db
      .prepare(
        `UPDATE releases
         SET last_output_line = ?, updated_at = ?
         WHERE id = ? AND status = 'auditing' AND stage_version = ?`,
      )
      .run(line, Date.now(), id, stageVersion);
    return res.changes > 0;
  }

  /** §2 r11.18: условный отказ конвейера (WHERE status = 'auditing'). */
  failReleaseIfAuditing(id: number, error: string, notice?: { text: string }): boolean {
    return this.db.transaction(() => {
      const at = Date.now();
      const noticeSet = notice
        ? ", notice_kind = 'checks-failed', notice_text = ?, notified_at = ?"
        : "";
      const res = this.db
        .prepare(
          `UPDATE releases
           SET status = 'failed', error = ?, updated_at = ?,
               terminal_at = COALESCE(terminal_at, ?)${noticeSet}
           WHERE id = ? AND status = 'auditing'`,
        )
        .run(error, at, at, ...(notice ? [notice.text, -at] : []), id);
      if (res.changes === 0) return false;
      this.deleteRemoteCheckReceipt(id);
      if (!this.releaseHasRunningChecks(id)) {
        this.clearReleaseWorktreePath(id);
      }
      const row = this.getRelease(id);
      if (row) this.emitReleaseTransition(row, "failed", at);
      return true;
    })();
  }

  /** §2 r11.18: условная запись audit_delegation_id (WHERE status = 'auditing'). */
  setReleaseAuditDelegationIfAuditing(
    id: number,
    auditDelegationId: number,
  ): boolean {
    const res = this.db
      .prepare(
        `UPDATE releases
         SET audit_delegation_id = ?, updated_at = ?
         WHERE id = ? AND status = 'auditing'`,
      )
      .run(auditDelegationId, Date.now(), id);
    return res.changes > 0;
  }

  /** §2 r11.18: атомарный переход сторожа в failed со свежим чтением last_output_line. */
  transitionReleaseWatchdog(
    id: number,
    stageVersion: number | null,
    buildNoticeAndError: (row: ReleaseRow) => {
      error: string;
      notice: { kind: string; text: string };
    },
  ): {
    ok: boolean;
    row?: ReleaseRow;
    error?: string;
    notice?: { kind: string; text: string };
  } {
    return this.db.transaction(() => {
      const row = this.getRelease(id);
      if (!row || row.status !== "auditing" || row.audit_delegation_id !== null) {
        return { ok: false };
      }
      if (stageVersion === null) {
        if (row.stage_version !== null && row.stage_version !== undefined) {
          return { ok: false };
        }
      } else {
        if (row.stage_version !== stageVersion) return { ok: false };
      }
      const { error, notice } = buildNoticeAndError(row);
      const at = Date.now();
      const res = this.db
        .prepare(
          `UPDATE releases
           SET status = 'failed', error = ?, notice_text = ?, notice_kind = ?,
               notified_at = NULL, updated_at = ?,
               terminal_at = COALESCE(terminal_at, ?)
           WHERE id = ? AND status = 'auditing' AND audit_delegation_id IS NULL AND stage_version IS ?`,
        )
        .run(error, notice.text, notice.kind, at, at, id, stageVersion);
      if (res.changes === 0) return { ok: false };
      this.deleteRemoteCheckReceipt(id);
      if (!this.releaseHasRunningChecks(id)) {
        this.clearReleaseWorktreePath(id);
      }
      const updated = this.getRelease(id);
      if (updated) this.emitReleaseTransition(updated, "failed", at);
      return { ok: true, row: updated, error, notice };
    })();
  }

  /** Условный перевод статуса выкладки — тот же приём, что setStatusIf:
   * кто первый перевёл, тот и владеет строкой об исходе (r31: сторож
   * отклоняет «аудит без вердикта» до done делегирования, чтобы насос
   * не успел отклонить своей строкой). `notice` — итоговая строка п.5:
   * пишется в той же записи, что и переход, — между «статус конечный» и
   * «строка сохранена» окна нет. */
  transitionReleaseStatus(
    id: number,
    from: readonly ReleaseStatus[],
    to: ReleaseStatus,
    error?: string,
    notice?: { kind: string; text: string },
  ): boolean {
    return this.db.transaction(() => {
      const at = Date.now();
      const marks = from.map(() => "?").join(",");
      const terminal = ["published", "failed", "rejected"].includes(to);
      let sets = "status = ?, error = ?, updated_at = ?";
      const args: unknown[] = [to, error ?? null, at];
      if (terminal) {
        sets += ", terminal_at = COALESCE(terminal_at, ?)";
        args.push(at);
        if (!this.releaseHasRunningChecks(id)) {
          sets += ", worktree_path = CASE WHEN restore_owner IS NULL THEN NULL ELSE worktree_path END";
        }
      }
      const noticeSet = notice
        ? ", notice_text = ?, notice_kind = ?, notified_at = NULL"
        : "";
      if (notice) args.push(notice.text, notice.kind);
      const info = this.db
        .prepare(
          `UPDATE releases SET ${sets}${noticeSet}
           WHERE id = ? AND status IN (${marks})`,
        )
        .run(...args, id, ...from);
      if (info.changes === 0) return false;
      if (terminal) {
        this.deleteRemoteCheckReceipt(id);
      }
      // §18.5: событие выкладки — в той же транзакции, что и переход.
      const row = this.getRelease(id);
      if (row) this.emitReleaseTransition(row, to, at);
      return true;
    })();
  }

  /** §2 r11.16 / §7: детерминированный backfill terminal_at для терминальных выкладок без него */
  backfillTerminalReleasesTerminalAt(now: number = Date.now()): number {
    const info = this.db
      .prepare(
        `UPDATE releases SET terminal_at = COALESCE(updated_at, created_at, ?)
         WHERE status IN ('published','failed','rejected') AND terminal_at IS NULL`,
      )
      .run(now);
    return info.changes;
  }

  /** §2 r11.16 / §7: выборка терминальных выкладок с пакетом аудита, подлежащим очистке по истечении срока хранения */
  staleAuditPacketReleases(cutoffMs: number): ReleaseRow[] {
    return this.db
      .prepare(
        `SELECT * FROM releases
         WHERE status IN ('published','failed','rejected')
           AND audit_packet_path IS NOT NULL
           AND terminal_at IS NOT NULL
           AND terminal_at <= ?
         ORDER BY id`,
      )
      .all(cutoffMs) as ReleaseRow[];
  }

  /** §2 r11.16 / §7: атомарная очистка пути к пакету аудита после unlink/ENOENT */
  clearReleaseAuditPacketPath(id: number): boolean {
    const info = this.db
      .prepare(
        `UPDATE releases SET audit_packet_path = NULL, updated_at = ?
         WHERE id = ? AND audit_packet_path IS NOT NULL`,
      )
      .run(Date.now(), id);
    return info.changes > 0;
  }

  /**
   * §2.3 r24: all delegations of the task, newest first — the caller
   * filters by level role (the policy decides which levels audit) or
   * status. Used by reviewByLevel mapping and release acceptance.
   */
  delegationsByTask(taskKey: string): DelegationRow[] {
    return this.db
      .prepare(
        `SELECT * FROM delegations WHERE task_key = ? ORDER BY id DESC`,
      )
      .all(normalizeTaskKey(taskKey)) as DelegationRow[];
  }

  /**
   * §15 (r33.7): «копия/тред → задача» индекс всех делегирований — для
   * `task-merged` в уборщике и автоочистки копий задачи. Одна выборка за
   * прогон вместо запроса на каждую среду.
   */
  delegationTaskIndex(): {
    taskKey: string;
    threadId: string | null;
    envId: string | null;
    branch: string | null;
    status: string;
  }[] {
    return (
      this.db
        .prepare(
          `SELECT task_key, thread_id, result_env_id, result_branch, status
           FROM delegations
           WHERE result_env_id IS NOT NULL OR thread_id IS NOT NULL
              OR result_branch IS NOT NULL`,
        )
        .all() as {
        task_key: string;
        thread_id: string | null;
        result_env_id: string | null;
        result_branch: string | null;
        status: string;
      }[]
    ).map((r) => ({
      taskKey: r.task_key,
      threadId: r.thread_id,
      envId: r.result_env_id,
      branch: r.result_branch,
      status: r.status,
    }));
  }

  /**
   * §15 (r33.7): последний подтверждённый релиз каждой задачи — ключ к
   * признанию копии «влитой по задаче» (`task-merged`) и к автоочистке
   * после выкладки. Только `published` с подтверждённым коммитом на
   * origin/<цель>: `published_sha` для push, `pr_merge_sha` для PR
   * (после squash-merge вершина ветки PR не предок целевой — берётся
   * коммит влития).
   */
  publishedReleases(): {
    taskKey: string;
    publishedSha: string;
    targetBranch: string;
    repoPath: string;
  }[] {
    const rows = this.db
      .prepare(
        `SELECT task_key, COALESCE(pr_merge_sha, published_sha) AS published_sha,
                target_branch, repo_path
         FROM releases
         WHERE (status = 'published' OR (target_action = 'pr' AND pr_state = 'merged'))
           AND COALESCE(pr_merge_sha, published_sha) IS NOT NULL
         ORDER BY id`,
      )
      .all() as {
      task_key: string;
      published_sha: string;
      target_branch: string;
      repo_path: string;
    }[];
    const byTask = new Map<
      string,
      {
        taskKey: string;
        publishedSha: string;
        targetBranch: string;
        repoPath: string;
      }
    >();
    for (const r of rows) {
      byTask.set(r.task_key, {
        taskKey: r.task_key,
        publishedSha: r.published_sha,
        targetBranch: r.target_branch,
        repoPath: r.repo_path,
      });
    }
    return [...byTask.values()];
  }

  /** §15.2 п.4 (PLUG-474): completed releases with strict completion proof
   * and immutable completion timestamps for `supersededAfterTaskDone`. */
  completedReleases(): {
    id: number;
    taskKey: string;
    publishedSha: string;
    targetBranch: string;
    repoPath: string;
    branch: string | null;
    headSha: string | null;
    targetAction: "push" | "pr";
    completedAt: number | null;
  }[] {
    const rows = this.db
      .prepare(
        `SELECT id, task_key, COALESCE(pr_merge_sha, published_sha) AS published_sha,
                target_branch, repo_path, branch, head_sha, target_action,
                terminal_at, pr_closed_at,
                (SELECT MAX(e.created_at) FROM events e
                  WHERE e.kind = 'pr.merged'
                    AND json_extract(e.payload, '$.releaseId') = releases.id) AS pr_merged_event_at
         FROM releases
         WHERE (
           target_action = 'push' AND status = 'published'
           AND published_sha IS NOT NULL
         ) OR (
           target_action = 'pr' AND pr_state = 'merged'
           AND COALESCE(pr_merge_sha, published_sha) IS NOT NULL
         )
         ORDER BY id`,
      )
      .all() as {
      id: number;
      task_key: string;
      published_sha: string;
      target_branch: string;
      repo_path: string;
      branch: string | null;
      head_sha: string | null;
      target_action: "push" | "pr";
      terminal_at: number | null;
      pr_closed_at: number | null;
      pr_merged_event_at: number | null;
    }[];
    // ORDER BY id ASC — последняя запись задачи перезаписывает прежние.
    const byTask = new Map<
      string,
      {
        id: number;
        taskKey: string;
        publishedSha: string;
        targetBranch: string;
        repoPath: string;
        branch: string | null;
        headSha: string | null;
        targetAction: "push" | "pr";
        completedAt: number | null;
      }
    >();
    for (const r of rows) {
      // §15.2: push timing is ONLY immutable terminal_at; PR timing is the
      // retained pr.merged event or the immutable close-time backfill —
      // never mutable updated_at.
      const completedAt =
        r.target_action === "push"
          ? r.terminal_at
          : (r.pr_merged_event_at ?? r.pr_closed_at);
      byTask.set(r.task_key, {
        id: r.id,
        taskKey: r.task_key,
        publishedSha: r.published_sha,
        targetBranch: r.target_branch,
        repoPath: r.repo_path,
        branch: r.branch,
        headSha: r.head_sha,
        targetAction: r.target_action,
        completedAt,
      });
    }
    return [...byTask.values()];
  }

  /** §15.2: conservative one-time close-time backfill for old merged PRs.
   * Never moves `updated_at`; returns true only when this call wrote it. */
  backfillPrClosedAt(releaseId: number, at: number): boolean {
    const info = this.db
      .prepare(
        `UPDATE releases SET pr_closed_at = COALESCE(pr_closed_at, ?)
         WHERE id = ? AND target_action = 'pr' AND pr_state = 'merged'
           AND pr_closed_at IS NULL`,
      )
      .run(at, releaseId);
    return info.changes > 0;
  }

  /** Latest release-audit delegation of a task (§3): the chain reissue
   * inserts newer rows, so "the audit's delegation" is always the newest
   * `release-audit` row for the task key. */
  latestDelegationByTaskAndLevel(
    taskKey: string,
    level: string,
  ): DelegationRow | undefined {
    return this.db
      .prepare(
        `SELECT * FROM delegations WHERE task_key = ? AND level = ?
         ORDER BY id DESC LIMIT 1`,
      )
      .get(normalizeTaskKey(taskKey), level) as
      | DelegationRow
      | undefined;
  }

  /** §16.6 + §18.3: is this PR URL one the release pipeline itself
   * created FOR THIS TASK by THIS COORDINATOR? With `threadIds` off —
   * or a template/provider without a thread marker — our PRs carry no
   * «Источник»/`BB-Thread:` marker, so a repeat release may write only
   * into a PR this coordinator's release of this task recorded here —
   * a PR another coordinator's release created is still foreign
   * (PLUG-189). */
  prWasReleased(
    url: string,
    coordinatorThreadId: string,
    taskKey: string,
  ): boolean {
    return (
      this.db
        .prepare(
          `SELECT 1 AS x FROM releases
           WHERE pr_url = ? AND coordinator_thread_id = ?
             AND task_key = ? LIMIT 1`,
        )
        .get(url, coordinatorThreadId, normalizeTaskKey(taskKey)) !==
        undefined
    );
  }

  /** §18.3 (command без `find`): pr_url прошлой выкладки этой задачи
   * на ту же ветку публикации — кандидат на переиспользование, если
   * `view` отвечает OPEN. */
  lastPrUrl(taskKey: string, publishBranch: string): string | null {
    const row = this.db
      .prepare(
        `SELECT pr_url FROM releases
         WHERE task_key = ? AND pr_url IS NOT NULL
           AND COALESCE(publish_branch, branch) = ?
         ORDER BY id DESC LIMIT 1`,
      )
      .get(normalizeTaskKey(taskKey), publishBranch) as
      | { pr_url: string }
      | undefined;
    return row?.pr_url ?? null;
  }

  /** §2 step 7 «выложено в обход»: is this sha a commit release pushed? */
  shaWasReleased(sha: string): boolean {
    return (
      this.db
        .prepare(
          `SELECT 1 AS x FROM releases
           WHERE status = 'published'
             AND (head_sha = ? OR published_sha = ?) LIMIT 1`,
        )
        .get(sha, sha) !== undefined
    );
  }

  /** §17.3 (С4): the newest publish branch name recorded for the task —
   * any form (`release/<sha7>` or the executor's own while `threadIds`
   * was on); the caller decides which forms are reusable. */
  lastPublishBranch(taskKey: string): string | null {
    const row = this.db
      .prepare(
        `SELECT publish_branch FROM releases
         WHERE task_key = ? AND publish_branch IS NOT NULL
         ORDER BY id DESC LIMIT 1`,
      )
      .get(normalizeTaskKey(taskKey)) as
      | { publish_branch: string }
      | undefined;
    return row?.publish_branch ?? null;
  }

  /** §17.3 (Б4) + §58.5: every delegation the §14 merge recorded into this
   * branch, whatever its project — the project of a record may change, the
   * commit does not. Rows of another repository with a branch of the same
   * name are told apart by the caller: their commit is absent in its copy. */
  mergedDelegationsInto(branch: string): DelegationRow[] {
    return this.db
      .prepare(
        `SELECT * FROM delegations
         WHERE merge_status = 'merged' AND merged_into = ?`,
      )
      .all(branch) as DelegationRow[];
  }

  /**
   * §17.3 (С4): the commit the task's next round continues from — the
   * newest `published_sha` when it CONTAINS the latest round result
   * (the published tip carries the sync merge and the docs trailer, so
   * a repeat release fast-forwards the same remote branch), else the
   * latest recorded `result_sha`. Ancestry, not timestamps, decides —
   * `updated_at` moves on late writes (ревью PLUG-210 мелко).
   * `isAncestor(repoPath, a, b)` reports `git merge-base
   * --is-ancestor a b`; without it the old timestamp heuristic is the
   * degraded fallback.
   */
  async continuePoint(
    taskKey: string,
    isAncestor?: (
      repoPath: string,
      ancestor: string,
      descendant: string,
    ) => Promise<boolean>,
  ): Promise<string | null> {
    const key = normalizeTaskKey(taskKey);
    const result = this.latestResultByTask(key);
    const release = this.db
      .prepare(
        `SELECT published_sha, repo_path, updated_at FROM releases
         WHERE task_key = ? AND status = 'published'
           AND published_sha IS NOT NULL
         ORDER BY id DESC LIMIT 1`,
      )
      .get(key) as
      | { published_sha: string; repo_path: string; updated_at: number }
      | undefined;
    if (release && result?.result_sha && isAncestor) {
      const publishedCovers = await isAncestor(
        release.repo_path,
        result.result_sha,
        release.published_sha,
      ).catch(() => false);
      return publishedCovers ? release.published_sha : result.result_sha;
    }
    if (release && (!result?.result_sha || !isAncestor)) {
      if (!result?.result_sha) return release.published_sha;
      if (release.updated_at >= result.updated_at) {
        return release.published_sha;
      }
    }
    return result?.result_sha ?? null;
  }

  /** §17.3: SHAs the pipeline itself created on this run's branch —
   * unioned into the row so a retry's review gate ignores them. */
  addReleasePipelineShas(id: number, shas: readonly string[]): void {
    if (!shas.length) return;
    const row = this.getRelease(id);
    if (!row) return;
    let cur: string[] = [];
    try {
      const parsed = JSON.parse(row.pipeline_shas ?? "[]") as unknown;
      if (Array.isArray(parsed)) {
        cur = parsed.filter((x): x is string => typeof x === "string");
      }
    } catch { /* corrupt value — replaced below */ }
    this.db
      .prepare(
        `UPDATE releases SET pipeline_shas = ?, updated_at = ? WHERE id = ?`,
      )
      .run(JSON.stringify([...new Set([...cur, ...shas])]), Date.now(), id);
  }

  /** §17.3: every sha the pipeline ever created in this repo — the
   * review gate's exclusion set (any run, any status). */
  pipelineShasForRepo(repoPath: string): Set<string> {
    const rows = this.db
      .prepare(
        `SELECT pipeline_shas FROM releases
         WHERE repo_path = ? AND pipeline_shas IS NOT NULL`,
      )
      .all(repoPath) as { pipeline_shas: string }[];
    const out = new Set<string>();
    for (const r of rows) {
      try {
        const parsed = JSON.parse(r.pipeline_shas) as unknown;
        if (Array.isArray(parsed)) {
          for (const x of parsed) {
            if (typeof x === "string") out.add(x);
          }
        }
      } catch { /* ignore corrupt row */ }
    }
    return out;
  }

  /** §17.3: tips this repo's releases already pushed — «опубликовано»
   * for the gate's range regardless of the remote branch they hit. */
  publishedShasForRepo(repoPath: string): string[] {
    return (
      this.db
        .prepare(
          `SELECT published_sha FROM releases
           WHERE repo_path = ? AND status = 'published'
             AND published_sha IS NOT NULL`,
        )
        .all(repoPath) as { published_sha: string }[]
    ).map((r) => r.published_sha);
  }

  /** §17.3 (С4): the task's newest pushed tip — the fast-forward
   * baseline a repeat release continues from (the CURRENT row's
   * published_sha is still empty at publish time). */
  lastPublishedSha(taskKey: string): string | null {
    const row = this.db
      .prepare(
        `SELECT published_sha FROM releases
         WHERE task_key = ? AND status = 'published'
           AND published_sha IS NOT NULL
         ORDER BY id DESC LIMIT 1`,
      )
      .get(normalizeTaskKey(taskKey)) as
      | { published_sha: string }
      | undefined;
    return row?.published_sha ?? null;
  }

  /** §17.3: delegations of ANY task bound to a sha via `continue_from`
   * — the tip-review lookup (a review covering a merged branch tip may
   * live under a different task). Newest first. */
  delegationsByContinueFrom(sha: string): DelegationRow[] {
    return this.db
      .prepare(
        `SELECT * FROM delegations WHERE continue_from = ?
         ORDER BY id DESC`,
      )
      .all(sha) as DelegationRow[];
  }
  /* §18.5 (r32, PLUG-246): события. Запись в `events` и сопоставление
   * с действующими хуками идут в ТОЙ ЖЕ транзакции, что породивший
   * переход: для подходящего хука — запись command_runs `queued`
   * (run_key — `event:<id>:<имя>`). Позже событие хукам не
   * сопоставляется: добавленный/переименованный после события хук по
   * нему не запускается. */

  /**
   * §18.5 / §28.2: Запись событий задач и графа (task.alarm_triggered, task.blocked, etc.)
   */
  recordTaskEvent(
    kind: string,
    fields: Record<string, unknown>,
    at: number = Date.now(),
  ): number {
    return this.emitEvent(kind, fields, at);
  }

  /**
   * §32.3 (PLUG-360): Запись изменения критических настроек в events и command_runs.
   * В command_runs запись сохраняется сразу в терминальном статусе 'ok',
   * чтобы commandRunner не пытался исполнять её как фоновый процесс.
   */
  recordSettingChangeEvent(
    setting: string,
    oldValue: unknown,
    newValue: unknown,
    source: "menu" | "outside_menu",
    at: number = Date.now(),
    extra?: { reason?: string },
  ): number {
    const fields: Record<string, unknown> = {
      setting,
      oldValue,
      newValue,
      timestamp: at,
      source,
      ...(extra?.reason ? { reason: extra.reason } : {}),
    };
    const eventId = this.emitEvent("setting.changed", fields, at);
    try {
      const runKey = `setting:${setting}:${at}:${Math.random().toString(36).slice(2, 6)}`;
      const stdin = JSON.stringify({
        event: "setting.changed",
        setting,
        oldValue,
        newValue,
        timestamp: at,
        source,
      });
      this.db
        .prepare(
          `INSERT INTO command_runs (
            source, run_key, group_key, name, status, argv, cwd, env,
            stdin, timeout_sec, notify_on_fail, queued_at, started_at, finished_at,
            exit_code, output_tail
          ) VALUES (?, ?, ?, ?, 'ok', ?, ?, ?, ?, 0, 0, ?, ?, ?, 0, '')`,
        )
        .run(
          "setting.change",
          runKey,
          null,
          `setting:${setting}`,
          "[]",
          "/",
          null,
          stdin,
          at,
          at,
          at,
        );
    } catch {
      // command_runs audit insert failure should not break settings event recording
    }
    return eventId;
  }

  private emitEvent(
    kind: string,
    fields: Record<string, unknown>,
    at: number,
  ): number {
    const doc: Record<string, unknown> = {
      version: 1,
      event: kind,
      at,
      ...fields,
    };
    const info = this.db
      .prepare(
        `INSERT INTO events (kind, payload, created_at)
         VALUES (?, ?, ?)`,
      )
      .run(kind, JSON.stringify(doc), at);
    const eventId = Number(info.lastInsertRowid);
    this.notifyEventObserver(kind, doc);
    const ctx = this.eventHooksProvider?.();
    if (!ctx?.hooks.length) return eventId;
    for (const h of ctx.hooks) {
      if (!h.on.includes(kind)) continue;
      if (
        h.projects !== undefined &&
        (typeof doc.project !== "string" ||
          !h.projects.includes(doc.project))
      ) {
        continue;
      }
      this.enqueueCommandRun(
        {
          source: "hook",
          runKey: `event:${eventId}:${h.name}`,
          name: h.name,
          argv: h.run,
          cwd: ctx.cwd,
          env: {
            ORCH_EVENT: kind,
            ORCH_TASK: String(doc.task ?? ""),
            ORCH_PROJECT:
              typeof doc.project === "string" ? doc.project : "",
          },
          stdin: JSON.stringify(doc),
          timeoutSec: h.timeoutSec ?? 120,
          notifyOnFail: h.notifyOnFail ?? false,
        },
        at,
      );
    }
    return eventId;
  }

  /** §18.5 таблица переходов: делегирование → событие. `cancelled`,
   * `reissued` и промежуточные статусы — внутренние, событий нет;
   * `release-audit` не порождает delegation.done — его исход это
   * события выкладки. */
  private emitDelegationTransition(
    row: DelegationRow,
    to: DelegationStatus,
    at: number,
    opts?: {
      reviewVerdict?: { verdict: string; blockers: number | null; findings?: unknown; target?: "code" | "design" | "spec" };
      onVerdictClaimed?: () => void;
    },
  ): void {
    const base = {
      task: row.task_key,
      project: row.project_id,
      coordinatorThreadId: row.coordinator_thread_id,
      delegationId: row.id,
      level: row.level,
      route: row.route,
      threadId: row.thread_id,
    };
    if (to === "done") {
      if (row.level !== "release-audit") {
        this.emitEvent("delegation.done", base, at);
      }
      // review.verdict — делегирование ревью, ушедшее в done с
      // прочитанным вердиктом (r31); один раз на делегирование —
      // отметка verdict_event_at в той же транзакции (оживлённый тред
      // повторяет delegation.done, но не review.verdict).
      if (opts?.reviewVerdict) {
        const claimed =
          this.db
            .prepare(
              `UPDATE delegations SET verdict_event_at = ?
               WHERE id = ? AND verdict_event_at IS NULL`,
            )
            .run(at, row.id).changes > 0;
        if (claimed) {
          // §64.7 п.6: events are pruned with time, an admission is not —
          // the verdict on a pinned public range stays with the review.
          const attach = parseJsonObject(this.get(row.id)?.attach);
          if (attach?.public_review) {
            const { verdict, blockers, target } = opts.reviewVerdict;
            this.setAttach(row.id, JSON.stringify({
              ...attach,
              public_review: { ...(attach.public_review as JsonObject), verdict, blockers, ...(target ? { target } : {}) },
            }));
          }
          this.emitEvent(
            "review.verdict",
            {
              ...base,
              verdict: opts.reviewVerdict.verdict,
              blockers: opts.reviewVerdict.blockers,
              // §31.9 п. 8 (PLUG-432): необязательная цель возврата — аддитивно.
              ...(opts.reviewVerdict.target !== undefined
                ? { target: opts.reviewVerdict.target }
                : {}),
              ...(opts.reviewVerdict.findings !== undefined
                ? { findings: opts.reviewVerdict.findings }
                : {}),
            },
            at,
          );
          opts.onVerdictClaimed?.();
        }
      }
      return;
    }
    if (to === "failed") {
      this.emitEvent("delegation.failed", base, at);
      return;
    }
    if (to === "stalled" || to === "quota") {
      this.emitEvent("delegation.stalled", { ...base, reason: to }, at);
    }
  }

  private emitReleaseEvent(
    kind: string,
    row: ReleaseRow,
    at: number,
  ): void {
    this.emitEvent(
      kind,
      {
        task: row.task_key,
        // §18.5: у событий выкладки и PR — проект настройки выкладки.
        project: row.settings_project_id ?? row.project_id,
        coordinatorThreadId: row.coordinator_thread_id,
        releaseId: row.id,
        sha: row.pr_merge_sha ?? row.published_sha ?? row.head_sha,
        branch: row.publish_branch ?? row.branch,
        target: row.target_branch,
        prUrl: row.pr_url,
      },
      at,
    );
  }

  /** Статус выкладки → событие (§18.5). auditing/publishing —
   * промежуточные, событий нет. */
  private emitReleaseTransition(
    row: ReleaseRow,
    to: ReleaseStatus,
    at: number,
  ): void {
    const kind =
      to === "published"
        ? "release.published"
        : to === "rejected"
          ? "release.rejected"
          : to === "failed"
            ? "release.failed"
            : null;
    if (kind) this.emitReleaseEvent(kind, row, at);
  }

  /** pr_state → событие (§18.5): только merged/closed — open, merging,
   * superseded, error, closed_final — внутренние. */
  private emitPrTransition(row: ReleaseRow, to: string, at: number): void {
    const kind =
      to === "merged" ? "pr.merged" : to === "closed" ? "pr.closed" : null;
    if (kind) this.emitReleaseEvent(kind, row, at);
  }

  /** §18.5: событие по id — для строк notifyOnFail и тестов. */
  eventById(id: number): EventRow | undefined {
    return this.db
      .prepare(`SELECT * FROM events WHERE id = ?`)
      .get(id) as EventRow | undefined;
  }

  /** События по порядку записи (опционально — одного вида). */
  listEvents(kind?: string): EventRow[] {
    return (kind
      ? this.db
          .prepare(`SELECT * FROM events WHERE kind = ? ORDER BY id`)
          .all(kind)
      : this.db.prepare(`SELECT * FROM events ORDER BY id`).all()) as
      EventRow[];
  }

  /** §18.5: срок хранения events тот же, что у command_runs
   * (retentionDays). */
  pruneEvents(cutoff: number): number {
    return this.db
      .prepare(`DELETE FROM events WHERE created_at < ?`)
      .run(cutoff).changes;
  }

  /* §18.2 (r32, PLUG-245): журнал команд. run_key уникален — повторная
   * постановка той же команды выкладки после рестарта не дублирует её
   * (INSERT ON CONFLICT DO NOTHING + чтение существующей). */

  enqueueCommandRun(spec: CommandRunSpec, at: number): CommandRunRow {
    this.db
      .prepare(
        `INSERT INTO command_runs (
          source, run_key, group_key, name, status, argv, cwd, env,
          stdin, timeout_sec, notify_on_fail, queued_at
        ) VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(run_key) DO NOTHING`,
      )
      .run(
        spec.source,
        spec.runKey,
        spec.groupKey ?? null,
        spec.name,
        JSON.stringify(spec.argv),
        spec.cwd,
        spec.env ? JSON.stringify(spec.env) : null,
        spec.stdin ?? null,
        spec.timeoutSec ?? null,
        spec.notifyOnFail ? 1 : 0,
        at,
      );
    return this.db
      .prepare(`SELECT * FROM command_runs WHERE run_key = ?`)
      .get(spec.runKey) as CommandRunRow;
  }

  /** Терминальный skipped: создаёт запись, если её не было; ждущую
   * очередь переводит в skipped; running и терминальные не трогает. */
  markCommandRunSkipped(
    spec: CommandRunSpec,
    reason: string,
    at: number,
  ): void {
    this.db
      .prepare(
        `INSERT INTO command_runs (
          source, run_key, group_key, name, status, argv, cwd, env,
          stdin, timeout_sec, notify_on_fail, queued_at, finished_at,
          output_tail
        ) VALUES (?, ?, ?, ?, 'skipped', ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(run_key) DO UPDATE SET
          status = 'skipped',
          finished_at = excluded.finished_at,
          output_tail = excluded.output_tail
        WHERE command_runs.status = 'queued'`,
      )
      .run(
        spec.source,
        spec.runKey,
        spec.groupKey ?? null,
        spec.name,
        JSON.stringify(spec.argv),
        spec.cwd,
        spec.env ? JSON.stringify(spec.env) : null,
        spec.stdin ?? null,
        spec.timeoutSec ?? null,
        spec.notifyOnFail ? 1 : 0,
        at,
        at,
        reason,
      );
  }

  /** §18.5 (заход 5): queued → skipped по существующей записи журнала —
   * ранний выход postPublish не собирает спеку (команды может уже не
   * быть в настройке). */
  skipQueuedCommandRun(id: number, reason: string, at: number): void {
    this.db
      .prepare(
        `UPDATE command_runs
         SET status = 'skipped', finished_at = ?, output_tail = ?
         WHERE id = ? AND status = 'queued'`,
      )
      .run(at, reason, id);
  }

  commandRunByKey(runKey: string): CommandRunRow | undefined {
    return this.db
      .prepare(`SELECT * FROM command_runs WHERE run_key = ?`)
      .get(runKey) as CommandRunRow | undefined;
  }

  commandRunsByGroup(groupKey: string): CommandRunRow[] {
    return this.db
      .prepare(`SELECT * FROM command_runs WHERE group_key = ? ORDER BY id`)
      .all(groupKey) as CommandRunRow[];
  }

  queuedCommandRuns(): CommandRunRow[] {
    return this.db
      .prepare(`SELECT * FROM command_runs WHERE status = 'queued' ORDER BY id`)
      .all() as CommandRunRow[];
  }

  runningCommandRuns(): CommandRunRow[] {
    return this.db
      .prepare(`SELECT * FROM command_runs WHERE status = 'running' ORDER BY id`)
      .all() as CommandRunRow[];
  }

  /** r11.18: есть ли незавершённая project-check группа в этой копии. */
  hasRunningCheckForCwd(cwd: string, canonicalCwd?: string): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 FROM command_runs
         WHERE source = 'check' AND status = 'running' AND cwd IN (?, ?)
         LIMIT 1`,
      )
      .get(cwd, canonicalCwd ?? cwd);
    return row !== undefined;
  }

  /** Охрана «запущена один раз» (§18.2): queued → running один раз. */
  claimCommandRun(id: number, at: number): boolean {
    return (
      this.db
        .prepare(
          `UPDATE command_runs SET status = 'running', started_at = ?
           WHERE id = ? AND status = 'queued'`,
        )
        .run(at, id).changes > 0
    );
  }

  /** §2 r11.18 (PLUG-443): атомарный запуск команды проверки в running */
  startCheckCommandRun(
    releaseId: number,
    stageVersion: number,
    spec: CommandRunSpec,
    at: number,
  ): CommandRunRow | null {
    return this.db.transaction(() => {
      const rel = this.getRelease(releaseId);
      if (
        !rel ||
        rel.status !== "auditing" ||
        rel.audit_delegation_id !== null ||
        rel.stage_version !== stageVersion
      ) {
        return null;
      }
      this.db
        .prepare(
          `INSERT INTO command_runs (
            source, run_key, group_key, name, status, argv, cwd, env,
            stdin, timeout_sec, notify_on_fail, queued_at, started_at
          ) VALUES ('check', ?, ?, ?, 'running', ?, ?, ?, ?, ?, 0, ?, ?)
          ON CONFLICT(run_key) DO UPDATE SET
            status = 'running',
            started_at = excluded.started_at,
            cwd = excluded.cwd,
            argv = excluded.argv,
            env = excluded.env`,
        )
        .run(
          spec.runKey,
          spec.groupKey ?? null,
          spec.name,
          JSON.stringify(spec.argv),
          spec.cwd,
          spec.env ? JSON.stringify(spec.env) : null,
          spec.stdin ?? null,
          spec.timeoutSec ?? null,
          at,
          at,
        );
      return this.commandRunByKey(spec.runKey) ?? null;
    })();
  }

  /** §2 r11.18 (PLUG-443): атомарное сохранение pid/pgid/proc_start с проверкой auditing */
  attachCheckProcess(
    releaseId: number,
    stageVersion: number,
    runId: number,
    pid: number,
    pgid: number,
    procStart: string | null,
  ): boolean {
    return this.db.transaction(() => {
      const rel = this.getRelease(releaseId);
      if (
        !rel ||
        rel.status !== "auditing" ||
        rel.audit_delegation_id !== null ||
        rel.stage_version !== stageVersion
      ) {
        return false;
      }
      const res = this.db
        .prepare(
          `UPDATE command_runs
           SET pid = ?, pgid = ?, proc_start = ?
           WHERE id = ? AND status = 'running'`,
        )
        .run(pid, pgid, procStart, runId);
      return res.changes > 0;
    })();
  }

  attachCommandProcess(
    id: number,
    pid: number | null,
    pgid: number | null,
    procStart: string | null,
  ): void {
    this.db
      .prepare(
        `UPDATE command_runs SET pid = ?, pgid = ?, proc_start = ?
         WHERE id = ? AND status = 'running'`,
      )
      .run(pid, pgid, procStart, id);
  }

  finishCommandRun(
    id: number,
    status: CommandRunStatus,
    exitCode: number | null,
    outputTail: string | null,
    at: number,
  ): boolean {
    return (
      this.db
        .prepare(
          `UPDATE command_runs
           SET status = ?, exit_code = ?, output_tail = ?, finished_at = ?
           WHERE id = ? AND status = 'running'`,
        )
        .run(status, exitCode, outputTail, at, id).changes > 0
    );
  }

  interruptCommandRun(id: number, at: number): boolean {
    return this.finishCommandRun(id, "interrupted", null, null, at);
  }

  /** r11.18: терминал project-check выбирается атомарно с состоянием
   * выкладки. Если сторож/рестарт уже записал отказ, даже успешно
   * вышедший во время уборки лидер получает `interrupted`, а не свой
   * код завершения. */
  finishCheckCommandRun(
    releaseId: number,
    runId: number,
    status: CommandRunStatus,
    exitCode: number | null,
    outputTail: string | null,
    at: number,
  ): "finished" | "interrupted" | "lost" {
    return this.db.transaction(() => {
      const rel = this.getRelease(releaseId);
      const interrupted = rel?.status !== "auditing";
      const finalStatus: CommandRunStatus = interrupted ? "interrupted" : status;
      const finalExit = interrupted ? null : exitCode;
      const finalTail = interrupted ? null : outputTail;
      const changes = this.db
        .prepare(
          `UPDATE command_runs
           SET status = ?, exit_code = ?, output_tail = ?, finished_at = ?
           WHERE id = ? AND status = 'running'`,
        )
        .run(finalStatus, finalExit, finalTail, at, runId).changes;
      if (changes === 0) return "lost";
      return interrupted ? "interrupted" : "finished";
    })();
  }

  /** §18.2: чистка журнала старше retentionDays. */
  pruneCommandRuns(cutoff: number): number {
    return this.db
      .prepare(
        `DELETE FROM command_runs
         WHERE finished_at IS NOT NULL AND finished_at < ?`,
      )
      .run(cutoff).changes;
  }

  /** §2 п.6 (r11): merge-коммит влитого PR. */
  setPrMergeSha(id: number, sha: string | null): void {
    this.db
      .prepare(`UPDATE releases SET pr_merge_sha = ? WHERE id = ?`)
      .run(sha, id);
  }

  releasesByPrState(state: string): ReleaseRow[] {
    return this.db
      .prepare(`SELECT * FROM releases WHERE pr_state = ? ORDER BY id`)
      .all(state) as ReleaseRow[];
  }

  /** §24.2 (r33.5): record a finished round's staged plugin work. The
   * task_key is the primary key — a re-run refreshes the row's sha,
   * branch, plugin and UI flags. When updating an existing row, ui_files
   * are unioned and ui_touched remains true if either old or new touched UI. */
  recordStagedFeature(feature: {
    taskKey: string;
    projectId?: string | null;
    pluginName: string;
    branchName?: string | null;
    resultSha: string;
    uiTouched: boolean;
    uiFiles: string[];
    status?: StagedFeatureStatus;
    droppedReason?: string | null;
  }): void {
    const now = Date.now();
    const key = normalizeTaskKey(feature.taskKey);
    const existing = this.stagedFeature(key);
    let uiTouched = feature.uiTouched;
    let uiFiles = [...feature.uiFiles];
    if (existing) {
      if (existing.ui_touched === 1) {
        uiTouched = true;
      }
      try {
        const oldFiles = JSON.parse(existing.ui_files || "[]");
        if (Array.isArray(oldFiles)) {
          const set = new Set([...oldFiles, ...uiFiles]);
          uiFiles = Array.from(set);
        }
      } catch {
        // malformed old json — keep new files
      }
    }
    if (uiFiles.length > 0) {
      uiTouched = true;
    }
    this.db
      .prepare(
        `INSERT INTO plugin_staged_features (
          task_key, project_id, plugin_name, branch_name, result_sha,
          ui_touched, ui_files, status, dropped_reason, created_at,
          updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(task_key) DO UPDATE SET
          project_id = excluded.project_id,
          plugin_name = excluded.plugin_name,
          branch_name = excluded.branch_name,
          result_sha = excluded.result_sha,
          ui_touched = excluded.ui_touched,
          ui_files = excluded.ui_files,
          status = excluded.status,
          dropped_reason = excluded.dropped_reason,
          updated_at = excluded.updated_at`,
      )
      .run(
        key,
        feature.projectId ?? null,
        feature.pluginName,
        feature.branchName ?? null,
        feature.resultSha,
        uiTouched ? 1 : 0,
        JSON.stringify(uiFiles),
        feature.status ?? "in_review",
        feature.droppedReason ?? null,
        now,
        now,
      );
  }

  /** §24.2: staged features of one plugin — the release gate reads
   * `status = 'in_review'`; callers may ask for another status. */
  stagedFeaturesForPlugin(
    pluginName: string,
    status?: string,
  ): StagedFeatureRow[] {
    return status === undefined
      ? (this.db
          .prepare(
            `SELECT * FROM plugin_staged_features
             WHERE plugin_name = ? ORDER BY task_key`,
          )
          .all(pluginName) as StagedFeatureRow[])
      : (this.db
          .prepare(
            `SELECT * FROM plugin_staged_features
             WHERE plugin_name = ? AND status = ? ORDER BY task_key`,
          )
          .all(pluginName, status) as StagedFeatureRow[]);
  }

  /** §24.2: `--force-drop-unmerged <причина>` — незамерженные строки
   * уходят в `dropped` с причиной. */
  markStagedFeaturesDropped(taskKeys: string[], reason: string): void {
    if (!taskKeys.length) return;
    const now = Date.now();
    const marks = taskKeys.map(() => "?").join(",");
    this.db
      .prepare(
        `UPDATE plugin_staged_features
         SET status = 'dropped', dropped_reason = ?, updated_at = ?
         WHERE task_key IN (${marks}) AND status = 'in_review'`,
      )
      .run(
        reason,
        now,
        ...taskKeys.map((k) => normalizeTaskKey(k)),
      );
  }

  /** §24.2: the §14 merge landed — the staged row stops guarding. */
  markStagedFeatureMerged(taskKey: string): void {
    this.db
      .prepare(
        `UPDATE plugin_staged_features
         SET status = 'merged', updated_at = ? WHERE task_key = ?`,
      )
      .run(Date.now(), normalizeTaskKey(taskKey));
  }

  stagedFeature(taskKey: string): StagedFeatureRow | null {
    return (
      (this.db
        .prepare(
          `SELECT * FROM plugin_staged_features WHERE task_key = ?`,
        )
        .get(normalizeTaskKey(taskKey)) as StagedFeatureRow | undefined) ??
      null
    );
  }

  // ── §27.1 / §28.1 / §32 (r34, PLUG-309): task_queue and task_transitions ───

  getTask(taskKey: string): TaskQueueRow | null {
    const row = this.db
      .prepare(`SELECT * FROM task_queue WHERE task_key = ?`)
      .get(normalizeTaskKey(taskKey)) as TaskQueueRow | undefined;
    return row ?? null;
  }

  insertTask(
    input: {
      taskKey: string;
      projectId: string;
      projectSource?: TaskProjectSource;
      coordinatorThreadId: string;
      route: TaskRoute;
      level: TaskLevel;
      priority?: number;
      dependsOn?: string[] | null;
      confirmationMode?: ConfirmationMode;
      branch?: string | null;
      releaseNote?: string | null;
      payload?: string | null;
      actor?: string;
    },
    now: number = Date.now(),
  ): TaskQueueRow {
    return this.db.transaction(() => {
      const key = normalizeTaskKey(input.taskKey);
      const priority = input.priority ?? 100;
      const confirmationMode = input.confirmationMode ?? "manual";
      const dependsOn =
        input.dependsOn && input.dependsOn.length > 0
          ? JSON.stringify(input.dependsOn.map(normalizeTaskKey))
          : null;

      this.db
        .prepare(
          `INSERT INTO task_queue (
            task_key, project_id, project_source, coordinator_thread_id, route, level,
            node, status, priority, depends_on, confirmation_mode, branch,
            release_note, payload, entered_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, 'start', 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          key,
          input.projectId,
          input.projectSource ?? "unknown",
          input.coordinatorThreadId,
          input.route,
          input.level,
          priority,
          dependsOn,
          confirmationMode,
          input.branch ?? null,
          input.releaseNote ?? null,
          input.payload ?? null,
          now,
          now,
          now,
        );

      this.db
        .prepare(
          `INSERT INTO task_transitions (
            task_key, from_node, to_node, from_status, to_status, actor, reason, payload, created_at
          ) VALUES (?, 'start', 'start', 'queued', 'queued', ?, 'enqueue', ?, ?)`,
        )
        .run(
          key,
          input.actor ?? "coordinator",
          input.payload ?? null,
          now,
        );

      return this.getTask(key)!;
    })();
  }

  resetTaskForEnqueue(
    input: {
      taskKey: string;
      projectId?: string;
      projectSource?: TaskProjectSource;
      coordinatorThreadId?: string;
      route: TaskRoute;
      level: TaskLevel;
      priority?: number;
      dependsOn?: string[] | null;
      confirmationMode?: ConfirmationMode;
      branch?: string | null;
      releaseNote?: string | null;
      payload?: string | null;
      actor?: string;
    },
    now: number = Date.now(),
  ): TaskQueueRow {
    return this.db.transaction(() => {
      const key = normalizeTaskKey(input.taskKey);
      const existing = this.getTask(key);
      if (!existing) {
        throw new OrchestratorError("task-not-found", `task ${key} not found`);
      }
      const priority = input.priority ?? 100;
      const confirmationMode = input.confirmationMode ?? "manual";
      const dependsOn =
        input.dependsOn && input.dependsOn.length > 0
          ? JSON.stringify(input.dependsOn.map(normalizeTaskKey))
          : null;
      const branch = input.branch !== undefined ? input.branch : existing.branch;
      const projectId =
        input.projectId !== undefined && input.projectId.trim()
          ? input.projectId.trim()
          : existing.project_id;

      this.db
        .prepare(
          `UPDATE task_queue SET
            project_id = ?, project_source = ?,
            route = ?, level = ?, priority = ?, depends_on = ?, confirmation_mode = ?,
            branch = ?, release_note = ?, payload = ?,
            node = 'start', status = 'queued',
            spec_sha = NULL, acceptance_sha = NULL, result_sha = NULL, interaction_id = NULL,
            spec_attempts = 0, spec_review_rounds = 0, code_attempts = 0, check_attempts = 0,
            code_review_rounds = 0, design_check_rounds = 0, release_attempts = 0,
            deadline_at = NULL, node_alarm_at = NULL, deferred_by = NULL, deferred_reason = NULL,
            entered_at = ?, created_at = ?, updated_at = ?
          WHERE task_key = ?`,
        )
        .run(
          projectId,
          input.projectSource ?? "unknown",
          input.route,
          input.level,
          priority,
          dependsOn,
          confirmationMode,
          branch,
          input.releaseNote ?? null,
          input.payload ?? null,
          now,
          now,
          now,
          key,
        );

      this.db
        .prepare(
          `INSERT INTO task_transitions (
            task_key, from_node, to_node, from_status, to_status, actor, reason, payload, created_at
          ) VALUES (?, ?, 'start', ?, 'queued', ?, 'enqueue', ?, ?)`,
        )
        .run(
          key,
          existing.node,
          existing.status,
          input.actor ?? "coordinator",
          input.payload ?? null,
          now,
        );

      return this.getTask(key)!;
    })();
  }

  updateTask(
    taskKey: string,
    updates: Partial<TaskQueueRow>,
    now: number = Date.now(),
  ): void {
    const key = normalizeTaskKey(taskKey);
    const setClauses: string[] = ["updated_at = ?"];
    const values: unknown[] = [now];
    for (const [k, v] of Object.entries(updates)) {
      // §58.1 п.5: the project and its source change only through the
      // enqueue/adopt writes and `moveTaskProject`.
      if (k === "project_id" || k === "project_source") continue;
      if (k !== "task_key" && k !== "updated_at" && v !== undefined) {
        setClauses.push(`${k} = ?`);
        values.push(v);
      }
    }
    values.push(key);
    this.db
      .prepare(`UPDATE task_queue SET ${setClauses.join(", ")} WHERE task_key = ?`)
      .run(...values);
  }

  transitionTask(
    input: TransitionTaskInput,
    now: number = Date.now(),
  ): TransitionTaskResult {
    return this.db.transaction(() => {
      const key = normalizeTaskKey(input.taskKey);
      const existing = this.getTask(key);
      if (!existing) {
        return { ok: false, conflict: true };
      }
      if (
        existing.node !== input.expectedNode ||
        existing.status !== input.expectedStatus
      ) {
        return { ok: false, conflict: true, task: existing };
      }

      const setClauses: string[] = [
        "node = :toNode",
        "status = :toStatus",
        "updated_at = :now",
      ];
      const params: Record<string, unknown> = {
        taskKey: key,
        expectedNode: input.expectedNode,
        expectedStatus: input.expectedStatus,
        toNode: input.toNode,
        toStatus: input.toStatus,
        now,
      };

      const isReEnteringRunning =
        input.toStatus === "running" &&
        (input.toNode !== existing.node || existing.status !== "running");

      if (
        input.updates?.entered_at === undefined &&
        (input.toNode !== input.expectedNode || isReEnteringRunning)
      ) {
        setClauses.push("entered_at = :now");
      }

      // §28.2 п. 5: Сброс alarm_count в payload при смене узла или повторном входе в running;
      // фиксация/бэкфилл node_entered_at для стабильного якоря активного делегирования; сброс interaction_id
      const isLeavingWaitingApproval =
        existing.status === "waiting_approval" &&
        input.toStatus !== "waiting_approval";
      const isEnteringWaitingApproval =
        existing.status !== "waiting_approval" &&
        input.toStatus === "waiting_approval";
      if (
        input.toNode !== existing.node ||
        isLeavingWaitingApproval ||
        isEnteringWaitingApproval
      ) {
        if (!input.updates || input.updates.interaction_id === undefined) {
          setClauses.push("interaction_id = NULL");
        }
      }

      if (input.toNode !== existing.node) {
        let payloadObj: Record<string, unknown> = {};
        const sourcePayload =
          input.updates?.payload !== undefined
            ? input.updates.payload
            : existing.payload;
        if (sourcePayload) {
          try {
            const parsed = JSON.parse(sourcePayload);
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              payloadObj = parsed;
            }
          } catch {}
        }
        payloadObj.node_entered_at = now;
        payloadObj.alarm_count = 0;
        if (!input.updates) {
          input.updates = {};
        }
        input.updates.payload = JSON.stringify(payloadObj);
      } else if (isReEnteringRunning) {
        let payloadObj: Record<string, unknown> = {};
        const sourcePayload =
          input.updates?.payload !== undefined
            ? input.updates.payload
            : existing.payload;
        if (sourcePayload) {
          try {
            const parsed = JSON.parse(sourcePayload);
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              payloadObj = parsed;
            }
          } catch {}
        }
        let changed = false;
        if (payloadObj.alarm_count !== undefined && payloadObj.alarm_count !== 0) {
          payloadObj.alarm_count = 0;
          changed = true;
        }
        // Бэкфилл node_entered_at для legacy-задач при первом resume/переходе
        if (typeof payloadObj.node_entered_at !== "number") {
          const entryTime = this.getNodeEntryTime(key, input.toNode) ?? existing.entered_at;
          payloadObj.node_entered_at = entryTime;
          changed = true;
        }
        if (changed) {
          if (!input.updates) {
            input.updates = {};
          }
          input.updates.payload = JSON.stringify(payloadObj);
        }
      }

      // §28.2 п. 5: Будильник узла (node_alarm_at)
      if (input.updates?.node_alarm_at === undefined) {
        if (ACTIVE_ALARM_NODES.has(input.toNode) && input.toStatus === "running") {
          if (isReEnteringRunning) {
            const timeoutProjectId =
              (input.updates as { project_id?: string | null } | undefined)
                ?.project_id ??
              existing.project_id ??
              null;
            const timeoutSec =
              input.timeoutSeconds ??
              this.nodeTimeoutResolver?.(input.toNode, timeoutProjectId) ??
              3600;
            setClauses.push("node_alarm_at = :auto_node_alarm_at");
            params.auto_node_alarm_at = now + timeoutSec * 1000;
          }
        } else if (
          !ACTIVE_ALARM_NODES.has(input.toNode) ||
          PASSIVE_ALARM_STATUSES.has(input.toStatus)
        ) {
          setClauses.push("node_alarm_at = NULL");
        }
      }

      if (input.updates) {
        for (const [k, v] of Object.entries(input.updates)) {
          if (v !== undefined) {
            setClauses.push(`${k} = :${k}`);
            params[k] = v;
          }
        }
      }

      const info = this.db
        .prepare(
          `UPDATE task_queue SET ${setClauses.join(", ")}
           WHERE task_key = :taskKey AND node = :expectedNode AND status = :expectedStatus`,
        )
        .run(params);

      if (info.changes === 0) {
        return {
          ok: false,
          conflict: true,
          task: this.getTask(key) ?? undefined,
        };
      }

      const transInfo = this.db
        .prepare(
          `INSERT INTO task_transitions (
            task_key, from_node, to_node, from_status, to_status, actor, reason, payload, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          key,
          input.expectedNode,
          input.toNode,
          input.expectedStatus,
          input.toStatus,
          input.actor,
          input.reason,
          input.transitionPayload ?? null,
          now,
        );

      const updated = this.getTask(key)!;
      if (input.toStatus === "blocked") {
        this.recordTaskEvent(
          "task.blocked",
          {
            task: updated.task_key,
            taskKey: updated.task_key,
            coordinatorThreadId: updated.coordinator_thread_id,
            project: updated.project_id,
            reason: input.reason ?? null,
          },
          now,
        );
      }
      return {
        ok: true,
        task: updated,
        transitionId: Number(transInfo.lastInsertRowid),
      };
    })();
  }

  /**
   * §29.9 (PLUG-426): Смена маршрута на месте командой reroute координатором
   * своей задачи в auto до кода. Единая транзакция BEGIN IMMEDIATE с CAS по
   * (route, node, status, created_at). Без внешних вызовов.
   */
  rerouteTask(input: {
    taskKey: string;
    targetRoute: string;
    reason: string;
    callerThreadId: string | null;
    workGraphMode: WorkGraphMode;
    now: number;
  }): { ok: true; task: TaskQueueRow; fromRoute: string } {
    const key = normalizeTaskKey(input.taskKey);

    const runTx = this.db.transaction(() => {
      const task = this.getTask(key);
      if (!task) {
        throw new OrchestratorError(
          "task-not-found",
          `задача ${key} не найдена в очереди`,
        );
      }

      // а) у callerThreadId есть строка thread_roles с role = 'orchestrator' -> not-coordinator
      if (!input.callerThreadId) {
        throw new OrchestratorError(
          "permission-denied",
          "owner-only (§29.9: not-coordinator)",
        );
      }
      const roleRow = this.db
        .prepare("SELECT role FROM thread_roles WHERE thread_id = ?")
        .get(input.callerThreadId) as { role: string } | undefined;
      if (!roleRow || roleRow.role !== "orchestrator") {
        throw new OrchestratorError(
          "permission-denied",
          "owner-only (§29.9: not-coordinator)",
        );
      }

      // б) task_queue.coordinator_thread_id = callerThreadId -> foreign-coordinator
      if (task.coordinator_thread_id !== input.callerThreadId) {
        throw new OrchestratorError(
          "permission-denied",
          "owner-only (§29.9: foreign-coordinator)",
        );
      }

      // в) task_queue.confirmation_mode = 'auto' -> manual-mode
      if (task.confirmation_mode !== "auto") {
        throw new OrchestratorError(
          "permission-denied",
          "owner-only (§29.9: manual-mode)",
        );
      }

      // г) текущий route IN ('fix', 'simple'), целевой — только feature -> route-not-allowed
      if (
        input.targetRoute !== "feature" ||
        (task.route !== "fix" && task.route !== "simple")
      ) {
        throw new OrchestratorError(
          "permission-denied",
          "owner-only (§29.9: route-not-allowed)",
        );
      }

      // д) раздачи на узле code не было по всей истории ключа (включая заходы до прошлых dequeue):
      // нет строки delegations по task_key с level IN ('complex', 'high', 'medium', 'simple') в любом статусе
      // и нет записи task_transitions с to_node = 'code' -> code-dispatched
      const codeDelegation = this.db
        .prepare(
          "SELECT 1 FROM delegations WHERE task_key = ? AND level IN ('complex', 'high', 'medium', 'simple') LIMIT 1",
        )
        .get(key);
      const codeTransition = this.db
        .prepare(
          "SELECT 1 FROM task_transitions WHERE task_key = ? AND to_node = 'code' LIMIT 1",
        )
        .get(key);
      if (codeDelegation || codeTransition) {
        throw new OrchestratorError(
          "permission-denied",
          "owner-only (§29.9: code-dispatched)",
        );
      }

      // е) по task_key нет строк releases в любом статусе и записей task_transitions с to_status = 'pr_open' -> released
      const releaseRow = this.db
        .prepare("SELECT 1 FROM releases WHERE task_key = ? LIMIT 1")
        .get(key);
      const prTransition = this.db
        .prepare(
          "SELECT 1 FROM task_transitions WHERE task_key = ? AND to_status = 'pr_open' LIMIT 1",
        )
        .get(key);
      if (releaseRow || prTransition) {
        throw new OrchestratorError(
          "permission-denied",
          "owner-only (§29.9: released)",
        );
      }

      // ж) нет строки delegations по task_key в статусе dispatching или running -> task-busy
      const busyDelegation = this.db
        .prepare(
          "SELECT 1 FROM delegations WHERE task_key = ? AND status IN ('dispatching', 'running') LIMIT 1",
        )
        .get(key);
      if (busyDelegation) {
        throw new OrchestratorError(
          "permission-denied",
          "owner-only (§29.9: task-busy)",
        );
      }

      // з) в strict: node = 'start' и status IN ('queued', 'stalled'); в shadow: status NOT IN ('done', 'cancelled') -> not-at-start
      if (input.workGraphMode === "strict") {
        if (
          task.node !== "start" ||
          (task.status !== "queued" && task.status !== "stalled")
        ) {
          throw new OrchestratorError(
            "permission-denied",
            "owner-only (§29.9: not-at-start)",
          );
        }
      } else {
        if (task.status === "done" || task.status === "cancelled") {
          throw new OrchestratorError(
            "permission-denied",
            "owner-only (§29.9: not-at-start)",
          );
        }
      }

      // 3. Действие — только SQLite: CAS по прочитанному в той же транзакции
      const fromRoute = task.route;
      const nowMs = input.now;

      let info;
      if (input.workGraphMode === "strict") {
        info = this.db
          .prepare(
            `UPDATE task_queue SET route = 'feature', status = 'queued', updated_at = :now
             WHERE task_key = :k AND route = :route AND node = :node AND status = :status AND created_at = :createdAt`,
          )
          .run({
            k: key,
            route: task.route,
            node: task.node,
            status: task.status,
            createdAt: task.created_at,
            now: nowMs,
          });
      } else {
        info = this.db
          .prepare(
            `UPDATE task_queue SET route = 'feature', updated_at = :now
             WHERE task_key = :k AND route = :route AND node = :node AND status = :status AND created_at = :createdAt`,
          )
          .run({
            k: key,
            route: task.route,
            node: task.node,
            status: task.status,
            createdAt: task.created_at,
            now: nowMs,
          });
      }

      if (info.changes === 0) {
        const fresh = this.getTask(key);
        if (!fresh) {
          throw new OrchestratorError(
            "task-not-found",
            `задача ${key} не найдена в очереди`,
          );
        }
        if (
          input.targetRoute !== "feature" ||
          (fresh.route !== "fix" && fresh.route !== "simple")
        ) {
          throw new OrchestratorError(
            "permission-denied",
            "owner-only (§29.9: route-not-allowed)",
          );
        }
        if (input.workGraphMode === "strict") {
          if (
            fresh.node !== "start" ||
            (fresh.status !== "queued" && fresh.status !== "stalled")
          ) {
            throw new OrchestratorError(
              "permission-denied",
              "owner-only (§29.9: not-at-start)",
            );
          }
        } else {
          if (fresh.status === "done" || fresh.status === "cancelled") {
            throw new OrchestratorError(
              "permission-denied",
              "owner-only (§29.9: not-at-start)",
            );
          }
        }
        throw new OrchestratorError(
          "permission-denied",
          "owner-only (§29.9: route-not-allowed)",
        );
      }

      // 5. Журнал: task_transitions в той же транзакции
      const fromNode = task.node;
      const toNode = task.node;
      const fromStatus = task.status;
      const toStatus = input.workGraphMode === "strict" ? "queued" : task.status;
      const reasonStr = `coordinator-auto:reroute:${fromRoute}→feature:${input.reason}`;
      const payloadStr = JSON.stringify({
        event: "coordinator_auto",
        command: "reroute",
        from_route: fromRoute,
        to_route: "feature",
        caller_thread_id: input.callerThreadId,
      });

      this.db
        .prepare(
          `INSERT INTO task_transitions (
             task_key, from_node, to_node, from_status, to_status, actor, reason, payload, created_at
           ) VALUES (?, ?, ?, ?, ?, 'coordinator:auto', ?, ?, ?)`,
        )
        .run(
          key,
          fromNode,
          toNode,
          fromStatus,
          toStatus,
          reasonStr,
          payloadStr,
          nowMs,
        );

      const updated = this.getTask(key)!;
      return {
        ok: true as const,
        task: updated,
        fromRoute,
      };
    }).immediate;

    return runTx();
  }

  listQueuedTasks(): TaskQueueRow[] {
    return this.db
      .prepare(
        `SELECT * FROM task_queue WHERE status = 'queued' ORDER BY priority DESC, created_at ASC`,
      )
      .all() as TaskQueueRow[];
  }

  listActiveTasks(): TaskQueueRow[] {
    return this.db
      .prepare(
        `SELECT * FROM task_queue WHERE status = 'running' ORDER BY priority DESC, created_at ASC`,
      )
      .all() as TaskQueueRow[];
  }

  listWaitingApprovalTasks(): TaskQueueRow[] {
    return this.db
      .prepare(
        `SELECT * FROM task_queue WHERE status = 'waiting_approval' AND node = 'owner_gate' ORDER BY priority DESC, created_at ASC`,
      )
      .all() as TaskQueueRow[];
  }

  listPrOpenTasks(): TaskQueueRow[] {
    return this.db
      .prepare(
        `SELECT * FROM task_queue WHERE status = 'pr_open' AND node = 'release' ORDER BY priority DESC, created_at ASC`,
      )
      .all() as TaskQueueRow[];
  }

  listAllTasks(): TaskQueueRow[] {
    return this.db
      .prepare(
        `SELECT * FROM task_queue ORDER BY priority DESC, created_at ASC`,
      )
      .all() as TaskQueueRow[];
  }

  /** §32.5.5: строки журнала графа начиная с метки (отчёт сверки). */
  listTransitionsSince(since: number): TaskTransitionRow[] {
    return this.db
      .prepare(
        `SELECT * FROM task_transitions WHERE created_at >= ? ORDER BY created_at ASC, id ASC`,
      )
      .all(since) as TaskTransitionRow[];
  }

  /** §32.5.1 (PLUG-398): приём задачи в очередь shadow сразу в фактическом
   * узле. Нет записи — INSERT; запись закрыта (done/cancelled) — новый
   * цикл со сбросом счётчиков и артефактов. Строка журнала —
   * `shadow:adopt` с маркерами `none` (п. 4). Возвращает null, если
   * открытая запись уже есть (её ведёт следование, не приём). */
  adoptTask(
    input: {
      taskKey: string;
      projectId: string;
      projectSource?: TaskProjectSource;
      coordinatorThreadId: string;
      route: TaskRoute;
      level: TaskLevel;
      node: TaskNode;
      status: TaskStatus;
      confirmationMode: ConfirmationMode;
      branch: string | null;
      payload: string;
      command: string;
      transitionPayload?: string | null;
      /** §32.5.4 п. 3: `shadow-reopen` при переоткрытии закрытой записи */
      reasonPrefix?: "shadow-adopt" | "shadow-reopen";
      /** PLUG-480 §31.9 п.3.2: явная причина перехода (например spec-amend-open-skipped:<причина>) */
      reason?: string;
    },
    now: number = Date.now(),
  ): TaskQueueRow | null {
    return this.db.transaction(() => {
      const key = normalizeTaskKey(input.taskKey);
      const existing = this.getTask(key);
      if (
        existing &&
        existing.status !== "done" &&
        existing.status !== "cancelled"
      ) {
        return null;
      }
      if (!existing) {
        this.db
          .prepare(
            `INSERT INTO task_queue (
              task_key, project_id, project_source, coordinator_thread_id, route, level,
              node, status, priority, depends_on, confirmation_mode, branch,
              release_note, payload, entered_at, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 100, NULL, ?, ?, NULL, ?, ?, ?, ?)`,
          )
          .run(
            key,
            input.projectId,
            input.projectSource ?? "unknown",
            input.coordinatorThreadId,
            input.route,
            input.level,
            input.node,
            input.status,
            input.confirmationMode,
            input.branch,
            input.payload,
            now,
            now,
            now,
          );
      } else {
        this.db
          .prepare(
            `UPDATE task_queue SET
              project_id = ?, project_source = ?, coordinator_thread_id = ?, route = ?, level = ?,
              node = ?, status = ?, priority = 100, depends_on = NULL,
              confirmation_mode = ?, branch = ?, release_note = NULL, payload = ?,
              interaction_id = NULL, spec_sha = NULL, acceptance_sha = NULL, result_sha = NULL,
              spec_attempts = 0, spec_review_rounds = 0, code_attempts = 0, check_attempts = 0,
              code_review_rounds = 0, design_check_rounds = 0, release_attempts = 0,
              deadline_at = NULL, node_alarm_at = NULL, deferred_by = NULL, deferred_reason = NULL,
              entered_at = ?, created_at = ?, updated_at = ?
            WHERE task_key = ?`,
          )
          .run(
            input.projectId,
            input.projectSource ?? "unknown",
            input.coordinatorThreadId,
            input.route,
            input.level,
            input.node,
            input.status,
            input.confirmationMode,
            input.branch,
            input.payload,
            now,
            now,
            now,
            key,
          );
      }
      this.db
        .prepare(
          `INSERT INTO task_transitions (
            task_key, from_node, to_node, from_status, to_status, actor, reason, payload, created_at
          ) VALUES (?, 'none', ?, 'none', ?, 'shadow:adopt', ?, ?, ?)`,
        )
        .run(
          key,
          input.node,
          input.status,
          input.reason ?? `${input.reasonPrefix ?? "shadow-adopt"}:${input.command}`,
          input.transitionPayload ?? null,
          now,
        );
      return this.getTask(key);
    })();
  }

  listTransitions(taskKey: string): TaskTransitionRow[] {
    return this.db
      .prepare(
        `SELECT * FROM task_transitions WHERE task_key = ? ORDER BY created_at ASC, id ASC`,
      )
      .all(normalizeTaskKey(taskKey)) as TaskTransitionRow[];
  }

  /** §28.2 п. 5: Момент фактического входа в узел (по последнему переходу from_node != to_node). */
  getNodeEntryTime(taskKey: string, node: TaskNode): number | undefined {
    const row = this.db
      .prepare(
        `SELECT created_at FROM task_transitions
         WHERE task_key = ? AND to_node = ? AND from_node != ?
         ORDER BY created_at DESC, id DESC LIMIT 1`,
      )
      .get(normalizeTaskKey(taskKey), node, node) as { created_at: number } | undefined;
    return row?.created_at;
  }

  /** §29.2: Переключение confirmation_mode конкретной задачи (Б2, r34.2). */
  setTaskConfirmationMode(
    taskKey: string,
    mode: ConfirmationMode,
    now = Date.now(),
  ): boolean {
    const key = normalizeTaskKey(taskKey);
    const res = this.db
      .prepare(
        `UPDATE task_queue SET confirmation_mode = ?, updated_at = ? WHERE task_key = ?`,
      )
      .run(mode, now, key);
    return res.changes > 0;
  }

  getTaskConfirmationMode(taskKey: string): ConfirmationMode | null {
    const key = normalizeTaskKey(taskKey);
    const row = this.db
      .prepare(`SELECT confirmation_mode FROM task_queue WHERE task_key = ?`)
      .get(key) as { confirmation_mode: ConfirmationMode } | undefined;
    return row ? row.confirmation_mode : null;
  }

  insertTransition(input: {
    taskKey: string;
    fromNode: string;
    toNode: string;
    fromStatus: string;
    toStatus: string;
    actor: string;
    reason: string;
    payload?: string | null;
    createdAt?: number;
  }): number {
    const key = normalizeTaskKey(input.taskKey);
    const info = this.db
      .prepare(
        `INSERT INTO task_transitions (
          task_key, from_node, to_node, from_status, to_status, actor, reason, payload, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        key,
        input.fromNode,
        input.toNode,
        input.fromStatus,
        input.toStatus,
        input.actor,
        input.reason,
        input.payload ?? null,
        input.createdAt ?? Date.now(),
      );
    return Number(info.lastInsertRowid);
  }

  // ── §31.9 (ADR-0032): Task Spec Contracts ─────────────────────────────

  saveSpecContract(
    contract: {
      taskKey: string;
      projectId?: string | null;
      kind: "behavior_change" | "bugfix" | "mechanical";
      specPath?: string | null;
      specSha?: string | null;
      specSection?: string | null;
      adrPath?: string | null;
      isArchitectural?: boolean;
      altersContract?: boolean;
      mechanicalBasis?: string | null;
      approvalId?: string | null;
      preparedBaseSha?: string | null;
    },
    now: number = Date.now(),
  ): TaskSpecContractRow {
    const key = normalizeTaskKey(contract.taskKey);
    this.db
      .prepare(
        `INSERT INTO task_spec_contracts (
          task_key, project_id, kind, spec_path, spec_sha, spec_section, adr_path,
          is_architectural, alters_contract, mechanical_basis, approval_id,
          prepared_base_sha, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(task_key) DO UPDATE SET
          project_id = COALESCE(excluded.project_id, task_spec_contracts.project_id),
          kind = CASE
            WHEN task_spec_contracts.approval_id IS NOT NULL AND (excluded.approval_id = task_spec_contracts.approval_id OR excluded.approval_id IS NULL) AND excluded.kind != task_spec_contracts.kind
            THEN task_spec_contracts.kind
            ELSE excluded.kind
          END,
          spec_path = CASE
            WHEN task_spec_contracts.approval_id IS NOT NULL AND (excluded.approval_id = task_spec_contracts.approval_id OR excluded.approval_id IS NULL) AND task_spec_contracts.spec_path IS NOT NULL AND excluded.spec_path IS NULL
            THEN task_spec_contracts.spec_path
            ELSE COALESCE(excluded.spec_path, task_spec_contracts.spec_path)
          END,
          spec_sha = CASE
            WHEN task_spec_contracts.approval_id IS NOT NULL AND (excluded.approval_id = task_spec_contracts.approval_id OR excluded.approval_id IS NULL) AND task_spec_contracts.spec_sha IS NOT NULL AND excluded.spec_sha IS NULL
            THEN task_spec_contracts.spec_sha
            ELSE COALESCE(excluded.spec_sha, task_spec_contracts.spec_sha)
          END,
          spec_section = COALESCE(excluded.spec_section, task_spec_contracts.spec_section),
          adr_path = COALESCE(excluded.adr_path, task_spec_contracts.adr_path),
          is_architectural = COALESCE(excluded.is_architectural, task_spec_contracts.is_architectural),
          alters_contract = COALESCE(excluded.alters_contract, task_spec_contracts.alters_contract),
          mechanical_basis = CASE
            WHEN task_spec_contracts.approval_id IS NOT NULL AND (excluded.approval_id = task_spec_contracts.approval_id OR excluded.approval_id IS NULL) AND task_spec_contracts.kind != 'mechanical'
            THEN task_spec_contracts.mechanical_basis
            ELSE COALESCE(excluded.mechanical_basis, task_spec_contracts.mechanical_basis)
          END,
          approval_id = excluded.approval_id,
          prepared_base_sha = COALESCE(excluded.prepared_base_sha, task_spec_contracts.prepared_base_sha),
          updated_at = excluded.updated_at`,
      )
      .run(
        key,
        contract.projectId ?? null,
        contract.kind,
        contract.specPath ?? null,
        contract.specSha ?? null,
        contract.specSection ?? null,
        contract.adrPath ?? null,
        contract.isArchitectural ? 1 : 0,
        contract.altersContract ? 1 : 0,
        contract.mechanicalBasis ?? null,
        contract.approvalId ?? null,
        contract.preparedBaseSha ?? null,
        now,
        now,
      );
    return this.getSpecContract(key)!;
  }

  revokeSpecContractApproval(taskKey: string, now: number = Date.now()): boolean {
    const key = normalizeTaskKey(taskKey);
    const info = this.db
      .prepare(
        `UPDATE task_spec_contracts
         SET approval_id = NULL, spec_sha = NULL, updated_at = ?
         WHERE task_key = ?`,
      )
      .run(now, key);
    try {
      const task = this.getTask(key);
      if (task) {
        let newPayload = task.payload;
        if (task.payload) {
          try {
            const p = JSON.parse(task.payload);
            delete p.approval_id;
            delete p.approvalId;
            delete p.spec_sha;
            delete p.specSha;
            newPayload = JSON.stringify(p);
          } catch {}
        }
        this.updateTask(key, { payload: newPayload, spec_sha: null });
      }
    } catch {}
    return info.changes > 0;
  }

  getSpecContract(taskKey: string): TaskSpecContractRow | null {
    const key = normalizeTaskKey(taskKey);
    const row = this.db
      .prepare(`SELECT * FROM task_spec_contracts WHERE task_key = ?`)
      .get(key) as TaskSpecContractRow | undefined;
    return row ?? null;
  }

  /**
   * §44.1 п.8.1 (r34.71, PLUG-576): добавить принятый диапазон (base_sha -> spec_sha)
   * для задачи. Повтор пары (task_key, base_sha, spec_sha) не добавляется.
   */
  addSpecAcceptedRange(
    range: {
      taskKey: string;
      baseSha: string;
      specSha: string;
      windowOutcome?: string | null;
    },
    now: number = Date.now(),
  ): boolean {
    const key = normalizeTaskKey(range.taskKey);
    const baseSha = range.baseSha.trim();
    const specSha = range.specSha.trim();
    if (!key || !baseSha || !specSha) return false;
    const info = this.db
      .prepare(
        `INSERT OR IGNORE INTO task_spec_accepted_ranges (
           task_key, seq, base_sha, spec_sha, created_at, window_outcome
         )
         SELECT ?, COALESCE(MAX(seq), 0) + 1, ?, ?, ?, ?
         FROM task_spec_accepted_ranges
         WHERE task_key = ?`,
      )
      .run(key, baseSha, specSha, now, range.windowOutcome ?? null, key);
    return info.changes > 0;
  }

  /**
   * §44.1 п.8.1 (r34.71, PLUG-576): прочитать все принятые диапазоны задачи
   * по возрастанию `seq`.
   */
  listSpecAcceptedRanges(taskKey: string): TaskSpecAcceptedRangeRow[] {
    const key = normalizeTaskKey(taskKey);
    return this.db
      .prepare(
        `SELECT task_key, seq, base_sha, spec_sha, created_at, window_outcome
         FROM task_spec_accepted_ranges
         WHERE task_key = ?
         ORDER BY seq ASC`,
      )
      .all(key) as TaskSpecAcceptedRangeRow[];
  }

  /**
   * §31.9 (r34.24, PLUG-447): Step 3 of spec_review contract materialization:
   * Sets delegations.spec_contract_at = now in a transaction (atomic single-shot guard).
   * If 0 rows updated, returns false (already materialized by this delegation).
   * Otherwise runs fn within the transaction to persist the contract and update task_queue.
   */
  recordSpecContractOnVerdict(
    delegationId: number,
    fn: (now: number) => boolean,
  ): boolean {
    try {
      return this.db.transaction(() => {
        const now = Date.now();
        const info = this.db
          .prepare(
            `UPDATE delegations SET spec_contract_at = ?
             WHERE id = ? AND spec_contract_at IS NULL`,
          )
          .run(now, delegationId);
        if (info.changes === 0) return false;
        const ok = fn(now);
        if (!ok) {
          throw new Error("abort-spec-contract-record");
        }
        return true;
      })();
    } catch (e: any) {
      if (e?.message === "abort-spec-contract-record") return false;
      throw e;
    }
  }

  /**
   * §31.9: find accepted review for a task (from delegations & review.verdict events).
   * Used for legacy / manual tasks where count(task_queue)=0 and count(task_spec_contracts)=0.
   */
  getLatestAcceptedReview(
    taskKey: string,
    sha?: string,
  ): {
    delegation: DelegationRow;
    reviewedSha: string;
    verdictEvent?: any;
  } | null {
    const key = normalizeTaskKey(taskKey);
    const delegations = this.delegationsByTask(key);
    const reviews = delegations.filter(
      (d) =>
        (d.level.includes("review") ||
          d.level === "release-audit" ||
          d.level === "audit") &&
        d.status === "done" &&
        Boolean(d.continue_from),
    );
    if (reviews.length === 0) return null;

    const events = this.listEvents("review.verdict");
    for (const rev of reviews) {
      const revSha = rev.continue_from!;
      if (sha) {
        const cleanSha = sha.trim().toLowerCase();
        const cleanRev = revSha.trim().toLowerCase();
        if (cleanRev !== cleanSha) {
          // Strict canonical match: if both are 40 chars, must be exactly equal
          if (cleanRev.length === 40 && cleanSha.length === 40) {
            continue;
          }
          // If cleanRev is a valid short ref (7-39 hex chars)
          if (/^[0-9a-f]{7,39}$/.test(cleanRev) && cleanSha.startsWith(cleanRev)) {
            // matches prefix of full cleanSha
          } else {
            continue;
          }
        }
      }

      // Find the verdict event for this specific review delegation
      const delEvent = events
        .slice()
        .reverse()
        .find((e) => {
          try {
            const p = JSON.parse(e.payload);
            return p.delegationId === rev.id;
          } catch {
            return false;
          }
        });

      if (delEvent) {
        try {
          const p = JSON.parse(delEvent.payload);
          if (p.verdict === "OK" && p.blockers === 0) {
            return {
              delegation: rev,
              reviewedSha: revSha,
              verdictEvent: p,
            };
          }
        } catch {
          // parse error
        }
      }
    }
    return null;
  }

  /** §58.1 п.2–3: confirm the recorded project, or withdraw the confirmation. */
  setTaskProjectSource(taskKey: string, source: TaskProjectSource): void {
    this.db
      .prepare(`UPDATE task_queue SET project_source = ? WHERE task_key = ? AND project_source <> ?`)
      .run(source, normalizeTaskKey(taskKey), source);
  }

  /**
   * §58.3 (r34.90, PLUG-601): move every record of the task to the project
   * the tracker named — the queue row, the accepted contract with the project
   * segment of its approval id, delegations and releases — in one
   * transaction. Conditions and the current project are read inside it, so a
   * second caller finds nothing to do. Timestamps, node, status and counters
   * keep their values: the gates order approvals by them.
   */
  moveTaskProject(
    input: {
      taskKey: string;
      projectId: string;
      /** Tracker-side project ids of the answer: never a bb project. */
      trackerProjectIds?: readonly string[];
      caller: string;
    },
    now: number = Date.now(),
  ): MoveTaskProjectResult {
    return this.db.transaction((): MoveTaskProjectResult => {
      const key = normalizeTaskKey(input.taskKey);
      const to = input.projectId.trim();
      const task = this.getTask(key);
      const payload = parseJsonObject(task?.payload);
      const rowProject = trimmedId(task?.project_id) ?? trimmedId(payload?.project_id);
      const result = (
        status: MoveTaskProjectResult["status"],
        extra: Partial<MoveTaskProjectResult> = {},
      ): MoveTaskProjectResult => ({
        status,
        taskKey: key,
        from: [],
        to,
        delegations: 0,
        releases: 0,
        contract: false,
        coordinatorThreadId: null,
        ...extra,
      });

      if (task && rowProject === to) {
        if (task.project_id !== to || task.project_source !== "tracker") {
          this.db
            .prepare(`UPDATE task_queue SET project_id = ?, project_source = 'tracker' WHERE task_key = ?`)
            .run(to, key);
        }
        return result("unchanged");
      }

      // п.1: a live round would record its result under the old project.
      const busy = this.db
        .prepare(
          `SELECT 1 AS x FROM delegations WHERE task_key = ? AND status IN ('dispatching', 'running')
           UNION ALL
           SELECT 1 FROM releases WHERE task_key = ? AND status IN ('auditing', 'publishing')
           LIMIT 1`,
        )
        .get(key, key);
      if (busy) return result("postponed");

      // п.2: ids to replace. Without a queue project any recorded one is.
      const anyProject = !rowProject;
      const wrong = new Set<string>();
      for (const id of [task?.project_id, payload?.project_id, ...(input.trackerProjectIds ?? [])]) {
        const clean = trimmedId(id);
        if (clean && clean !== to) wrong.add(clean);
      }
      const replaceable = (id: unknown): boolean => {
        const clean = trimmedId(id);
        return clean !== null && clean !== to && (anyProject || wrong.has(clean));
      };
      const from = new Set<string>();
      const take = (id: unknown): boolean => {
        if (!replaceable(id)) return false;
        from.add(trimmedId(id)!);
        return true;
      };
      const moveApproval = (approvalId: unknown): string | null => {
        const parsed = splitApprovalProject(approvalId);
        if (!parsed || parsed.project === "proj" || !take(parsed.project)) return null;
        return `${parsed.head}${to}${parsed.tail}`;
      };
      let contract = false;

      if (task) {
        take(task.project_id);
        let nextPayload = task.payload;
        if (payload) {
          let changed = false;
          if ("project_id" in payload) {
            take(payload.project_id);
            if (payload.project_id !== to) {
              payload.project_id = to;
              changed = true;
            }
          }
          const nested = [payload.spec_contract, payload.specContract].filter(isJsonObject);
          for (const target of [payload, ...nested]) {
            for (const field of ["approval_id", "approvalId"]) {
              const moved = moveApproval(target[field]);
              if (moved) {
                target[field] = moved;
                contract = true;
                changed = true;
              }
            }
          }
          for (const target of nested) {
            for (const field of ["project_id", "projectId"]) {
              if (take(target[field])) {
                target[field] = to;
                changed = true;
              }
            }
          }
          if (changed) nextPayload = JSON.stringify(payload);
        }
        this.db
          .prepare(
            `UPDATE task_queue SET project_id = ?, project_source = 'tracker', payload = ? WHERE task_key = ?`,
          )
          .run(to, nextPayload, key);
      }

      const stored = this.getSpecContract(key);
      if (stored) {
        const approval = moveApproval(stored.approval_id);
        const projectMoved = take(stored.project_id);
        const fill = trimmedId(stored.project_id) === null;
        if (approval || projectMoved || fill) {
          this.db
            .prepare(`UPDATE task_spec_contracts SET project_id = ?, approval_id = ? WHERE task_key = ?`)
            .run(projectMoved || fill ? to : stored.project_id, approval ?? stored.approval_id, key);
        }
        if (approval || (projectMoved && trimmedId(stored.approval_id))) contract = true;
      }

      let delegations = 0;
      const rows = this.db
        .prepare(`SELECT * FROM delegations WHERE task_key = ? AND level <> 'release-audit' ORDER BY id`)
        .all(key) as DelegationRow[];
      for (const row of rows) {
        const own = trimmedId(row.project_id);
        // A project outside the set is a repository project recorded on
        // purpose (merge autofix, §41.6 п.2).
        if (own && own !== to && !replaceable(own)) continue;
        const attach = parseJsonObject(row.attach);
        let nextAttach = row.attach;
        if (attach?.kind === "spec_review" && attach.projectId !== to &&
            (trimmedId(attach.projectId) === null || replaceable(attach.projectId))) {
          take(attach.projectId);
          nextAttach = JSON.stringify({ ...attach, projectId: to });
        }
        if (own === to && nextAttach === row.attach) continue;
        let errors = row.setup_errors;
        if (own && own !== to) {
          take(own);
          delegations++;
          errors = JSON.stringify([
            ...(this.setupErrorsOf(row) ?? []),
            { step: PROJECT_MOVED_STEP, message: JSON.stringify({ from: own, to }) },
          ]);
        }
        this.db
          .prepare(`UPDATE delegations SET project_id = ?, attach = ?, setup_errors = ? WHERE id = ?`)
          .run(to, nextAttach, errors, row.id);
      }

      let releases = 0;
      const releaseRows = this.db
        .prepare(`SELECT id, project_id FROM releases WHERE task_key = ?`)
        .all(key) as { id: number; project_id: string | null }[];
      for (const row of releaseRows) {
        if (!take(row.project_id)) continue;
        this.db.prepare(`UPDATE releases SET project_id = ? WHERE id = ?`).run(to, row.id);
        releases++;
      }

      if (from.size === 0) return result("unchanged");
      const moved = result("moved", {
        from: [...from],
        delegations,
        releases,
        contract,
        coordinatorThreadId:
          trimmedId(task?.coordinator_thread_id) ?? trimmedId(rows.at(-1)?.coordinator_thread_id),
      });
      this.emitEvent(
        "task-project.moved",
        {
          taskKey: key,
          from: moved.from,
          to,
          caller: input.caller,
          delegations,
          releases,
          contract,
        },
        now,
      );
      return moved;
    })();
  }

  /** §58.7 п.1: the row or a predecessor of its reissue chain was moved to
   * another project — its materials may come from the old repository. */
  chainProjectMoved(row: DelegationRow): boolean {
    const seen = new Set<number>();
    let cur: DelegationRow | undefined = this.get(row.id) ?? row;
    while (cur && !seen.has(cur.id)) {
      if (this.findSetupError(cur, PROJECT_MOVED_STEP)) return true;
      seen.add(cur.id);
      cur = cur.reissue_of != null ? this.get(cur.reissue_of) : undefined;
    }
    return false;
  }

  /** §58.6 п.4: the parsed wait mark of a row, or null. */
  taskProjectWait(row: DelegationRow): TaskProjectWait | null {
    const mark = this.findSetupError(row, TASK_PROJECT_WAIT_STEP);
    if (!mark) return null;
    const doc = parseJsonObject(mark.message);
    return {
      since: typeof doc?.since === "number" ? doc.since : row.updated_at,
      queued: doc?.queued === true,
      noticed: doc?.noticed === true,
    };
  }

  /**
   * §58.6 п.1–2, п.4: the tracker is silent — keep the chain open. An
   * unspawned `dispatching` row joins the busy-route queue (its mark proves
   * there is no thread); a finished row keeps its outcome and stays
   * reissue-undecided. `started` — this call opened the wait. Null — the row
   * is no longer the watchdog's to hold.
   */
  waitForTaskProject(id: number, now: number): { started: boolean } | null {
    return this.db.transaction(() => {
      const row = this.get(id);
      if (!row || this.findSetupError(row, "coordinator-cancel") ||
          this.findSetupError(row, "coordinator-cancel-pending")) return null;
      const existing = this.taskProjectWait(row);
      let queued = false;
      if (row.status === "dispatching") {
        if (row.thread_id != null) return null;
        if (row.queued_at == null) {
          this.setQueuedAt(id, now);
          queued = true;
        }
      } else if (row.status === "stalled" || row.status === "quota" || row.status === "failed") {
        if (!this.findSetupError(row, "reissue-decision-pending")) {
          this.setSetupError(id, "reissue-decision-pending", "watchdog");
        }
      } else {
        return null;
      }
      if (existing) return { started: false };
      this.setSetupError(
        id,
        TASK_PROJECT_WAIT_STEP,
        JSON.stringify({ since: now, queued, noticed: false }),
      );
      return { started: true };
    })();
  }

  /** §58.6 п.6: claim the single long-wait notice of this wait. */
  claimTaskProjectWaitNotice(id: number): boolean {
    return this.db.transaction(() => {
      const row = this.get(id);
      const wait = row && this.taskProjectWait(row);
      if (!wait || wait.noticed) return false;
      this.setSetupError(id, TASK_PROJECT_WAIT_STEP, JSON.stringify({ ...wait, noticed: true }));
      return true;
    })();
  }

  /** §58.6 п.3–4: the tracker answered. A queue place the silence gave is
   * taken anew, so the wait is never charged to `routeBusyWaitSeconds`. */
  endTaskProjectWait(id: number, now: number): void {
    this.db.transaction(() => {
      const row = this.get(id);
      const wait = row && this.taskProjectWait(row);
      if (!row || !wait) return;
      this.removeSetupErrors(id, TASK_PROJECT_WAIT_STEP);
      if (wait.queued && row.queued_at != null) this.setQueuedAt(id, now);
    })();
  }

  /** §24.1: Active coordinator worktrees for hooks doctor */
  activeCoordinatorWorktrees(): Array<{ worktree_path: string | null }> {
    return this.db
      .prepare(
        `SELECT worktree_path FROM coordinator_worktrees WHERE state != 'removed'`,
      )
      .all() as Array<{ worktree_path: string | null }>;
  }

  // ── §36 (PLUG-433): keepalive state and summaries ─────────────────────

  keepAliveGet(threadId: string): KeepAliveStateRow | null {
    const row = this.db
      .prepare(`SELECT * FROM keepalive_state WHERE thread_id = ?`)
      .get(threadId) as KeepAliveStateRow | undefined;
    return row ?? null;
  }

  keepAlivePingInFlight(threadId: string): boolean {
    const row = this.db
      .prepare(`SELECT ping_in_flight FROM keepalive_state WHERE thread_id = ?`)
      .get(threadId) as { ping_in_flight: number } | undefined;
    return Boolean(row?.ping_in_flight);
  }

  keepAliveList(): KeepAliveStateRow[] {
    return this.db
      .prepare(`SELECT * FROM keepalive_state ORDER BY updated_at DESC`)
      .all() as KeepAliveStateRow[];
  }

  keepAliveDelete(threadId: string): void {
    this.db.prepare(`DELETE FROM keepalive_state WHERE thread_id = ?`).run(threadId);
    this.db.prepare(`DELETE FROM plugin_meta WHERE key = ?`).run(`keepalive_compact_rids:${threadId}`);
    this.db.prepare(`DELETE FROM plugin_meta WHERE key = ?`).run(`keepalive_judge:${threadId}`);
  }

  keepAliveResetAll(): void {
    this.db.prepare(`DELETE FROM keepalive_state`).run();
    this.db.prepare(`DELETE FROM plugin_meta WHERE key LIKE 'keepalive_compact_rids:%'`).run();
    this.db.prepare(`DELETE FROM plugin_meta WHERE key LIKE 'keepalive_judge:%'`).run();
  }

  keepAliveUpsert(
    row: Partial<KeepAliveStateRow> & { thread_id: string; role?: string },
    now: number = Date.now(),
  ): void {
    const existing = this.keepAliveGet(row.thread_id);
    if (!existing) {
      if (!row.role) {
        throw new Error(`cannot insert keepalive_state without role for ${row.thread_id}`);
      }
      const full: KeepAliveStateRow = {
        thread_id: row.thread_id,
        role: row.role,
        project_id: row.project_id ?? null,
        project_checked_at: row.project_checked_at ?? null,
        profile_key: row.profile_key ?? null,
        mode: row.mode ?? "warm",
        sleep_reason: row.sleep_reason ?? null,
        sleep_window: row.sleep_window ?? null,
        sleep_resets_at: row.sleep_resets_at ?? null,
        turn_end_at: row.turn_end_at ?? null,
        last_event_at: row.last_event_at ?? null,
        last_human_turn_at: row.last_human_turn_at ?? null,
        warm_since: row.warm_since ?? null,
        last_ping_at: row.last_ping_at ?? null,
        last_ping_turn_end: row.last_ping_turn_end ?? null,
        last_limit_reset_sleep_at: row.last_limit_reset_sleep_at ?? null,
        ping_in_flight: row.ping_in_flight ?? 0,
        was_read: row.was_read ?? null,
        ping_changed: row.ping_changed ?? null,
        asleep_at: row.asleep_at ?? null,
        compact_requested_at: row.compact_requested_at ?? null,
        compact_pre_seq: row.compact_pre_seq ?? null,
        compact_request_id: row.compact_request_id ?? null,
        compact_turn_id: row.compact_turn_id ?? null,
        episode_pre_seq: row.episode_pre_seq ?? null,
        episode_request_ids: row.episode_request_ids ?? null,
        last_compact_turn_end: row.last_compact_turn_end ?? null,
        context_tokens: row.context_tokens ?? null,
        context_checked_at: row.context_checked_at ?? null,
        summary_event_id: row.summary_event_id ?? 0,
        summary_transition_id: row.summary_transition_id ?? 0,
        journal_seq: row.journal_seq ?? null,
        last_skip_key: row.last_skip_key ?? null,
        context_window: row.context_window ?? null,
        compact_after_tokens: row.compact_after_tokens ?? null,
        compact_confirmed_at: row.compact_confirmed_at ?? null,
        handoff_written_at: row.handoff_written_at ?? null,
        handoff_scan_seq: row.handoff_scan_seq ?? null,
        handoff_asked_at: row.handoff_asked_at ?? null,
        handoff_stage_at: row.handoff_stage_at ?? null,
        overflow_state: row.overflow_state ?? null,
        overflow_request_ids: row.overflow_request_ids ?? null,
        overflow_resent_at: row.overflow_resent_at ?? null,
        updated_at: now,
      };
      this.db
        .prepare(
          `INSERT INTO keepalive_state (
            thread_id, role, project_id, project_checked_at, profile_key, mode,
            sleep_reason, sleep_window, sleep_resets_at, turn_end_at, last_event_at,
            last_human_turn_at, warm_since, last_ping_at, last_ping_turn_end,
            last_limit_reset_sleep_at, ping_in_flight, was_read, ping_changed,
            asleep_at, compact_requested_at, compact_pre_seq, compact_request_id,
            compact_turn_id, episode_pre_seq, episode_request_ids,
            last_compact_turn_end, context_tokens, context_checked_at,
            summary_event_id, summary_transition_id, journal_seq, last_skip_key,
            context_window, compact_after_tokens, compact_confirmed_at, handoff_written_at, handoff_scan_seq, handoff_asked_at, handoff_stage_at, overflow_state, overflow_request_ids, overflow_resent_at, updated_at
          ) VALUES (
            :thread_id, :role, :project_id, :project_checked_at, :profile_key, :mode,
            :sleep_reason, :sleep_window, :sleep_resets_at, :turn_end_at, :last_event_at,
            :last_human_turn_at, :warm_since, :last_ping_at, :last_ping_turn_end,
            :last_limit_reset_sleep_at, :ping_in_flight, :was_read, :ping_changed,
            :asleep_at, :compact_requested_at, :compact_pre_seq, :compact_request_id,
            :compact_turn_id, :episode_pre_seq, :episode_request_ids,
            :last_compact_turn_end, :context_tokens, :context_checked_at,
            :summary_event_id, :summary_transition_id, :journal_seq, :last_skip_key,
            :context_window, :compact_after_tokens, :compact_confirmed_at, :handoff_written_at, :handoff_scan_seq, :handoff_asked_at, :handoff_stage_at, :overflow_state, :overflow_request_ids, :overflow_resent_at, :updated_at
          )`,
        )
        .run(full);
      return;
    }

    const setClauses: string[] = ["updated_at = :updated_at"];
    const params: Record<string, unknown> = {
      thread_id: row.thread_id,
      updated_at: now,
    };
    for (const [k, v] of Object.entries(row)) {
      if (k !== "thread_id" && k !== "updated_at" && v !== undefined) {
        setClauses.push(`${k} = :${k}`);
        params[k] = v;
      }
    }
    this.db
      .prepare(`UPDATE keepalive_state SET ${setClauses.join(", ")} WHERE thread_id = :thread_id`)
      .run(params);
  }

  /** §36.4а (PLUG-564): a coordinator release still running — non-final
   * status updated no earlier than `sinceMs` (a stuck row stops blocking). */
  keepAliveRunningRelease(coordinatorThreadId: string, sinceMs: number): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 AS x FROM releases
          WHERE coordinator_thread_id = ? AND status IN ('auditing', 'publishing') AND updated_at >= ?
          LIMIT 1`,
      )
      .get(coordinatorThreadId, sinceMs) as { x: number } | undefined;
    return row != null;
  }

  maxEventId(): number {
    const row = this.db.prepare(`SELECT COALESCE(MAX(id), 0) AS m FROM events`).get() as { m: number };
    return row?.m ?? 0;
  }

  maxTaskTransitionId(): number {
    const row = this.db.prepare(`SELECT COALESCE(MAX(id), 0) AS m FROM task_transitions`).get() as { m: number };
    return row?.m ?? 0;
  }

  eventsForSummary(sinceId: number): Array<{ id: number; kind: string; payload: string; created_at: number }> {
    return this.db
      .prepare(`SELECT id, kind, payload, created_at FROM events WHERE id > ? ORDER BY id ASC`)
      .all(sinceId) as Array<{ id: number; kind: string; payload: string; created_at: number }>;
  }

  taskTransitionsForSummary(sinceId: number): Array<{
    id: number;
    task_key: string;
    from_status: string;
    to_status: string;
    reason: string | null;
    created_at: number;
  }> {
    return this.db
      .prepare(
        `SELECT id, task_key, from_status, to_status, reason, created_at
         FROM task_transitions WHERE id > ? AND to_status = 'blocked' ORDER BY id ASC`,
      )
      .all(sinceId) as Array<{
        id: number;
        task_key: string;
        from_status: string;
        to_status: string;
        reason: string | null;
        created_at: number;
      }>;
  }

  // ── Remote worker epochs & CAS (§6.1 п.2, §6.3, PLUG-486, ADR-0070) ──

  getRemoteEpoch(taskKey: string): TaskRemoteEpochRow | null {
    const row = this.db
      .prepare(`SELECT * FROM task_remote_epochs WHERE task_key = ?`)
      .get(taskKey) as TaskRemoteEpochRow | undefined;
    return row ?? null;
  }

  /**
   * Atomically allocate the next monotonic remote epoch `a<N>` (`N >= 1`) in
   * `BEGIN IMMEDIATE` and populate `delegations.remote_*` (§6.1 п.2).
   */
  allocateRemoteEpoch(input: {
    taskKey: string;
    delegationId: number;
    hostId: string;
    nodeId: string;
    baseSha: string;
    workspacePath?: string | null;
    bootId?: string | null;
    now?: number;
  }): TaskRemoteEpochRow {
    const at = input.now ?? Date.now();
    return this.db
      .transaction(() => {
        const existing = this.getRemoteEpoch(input.taskKey);
        const nextEpoch = (existing?.active_epoch ?? 0) + 1;
        this.db
          .prepare(
            `INSERT INTO task_remote_epochs (
               task_key, active_epoch, active_delegation_id, active_host_id,
               active_node_id, base_sha, last_pulled_sha, promoting_sha,
               promoted_branch, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?)
             ON CONFLICT(task_key) DO UPDATE SET
               active_epoch = excluded.active_epoch,
               active_delegation_id = excluded.active_delegation_id,
               active_host_id = excluded.active_host_id,
               active_node_id = excluded.active_node_id,
               base_sha = excluded.base_sha,
               last_pulled_sha = NULL,
               promoting_sha = NULL,
               promoted_branch = NULL,
               updated_at = excluded.updated_at`,
          )
          .run(
            input.taskKey,
            nextEpoch,
            input.delegationId,
            input.hostId,
            input.nodeId,
            input.baseSha,
            at,
          );
        this.db
          .prepare(
            `UPDATE delegations SET
               remote_host_id = ?,
               remote_node_id = ?,
               remote_epoch = ?,
               remote_workspace_path = ?,
               remote_base_sha = ?,
               remote_last_pulled_sha = NULL,
               remote_boot_id = ?,
               updated_at = ?
             WHERE id = ?`,
          )
          .run(
            input.hostId,
            input.nodeId,
            nextEpoch,
            input.workspacePath ?? null,
            input.baseSha,
            input.bootId ?? null,
            at,
            input.delegationId,
          );
        return this.getRemoteEpoch(input.taskKey)!;
      })
      .immediate();
  }

  setDelegationRemoteWorkspace(
    delegationId: number,
    workspacePath: string,
    bootId?: string | null,
    now?: number,
  ): void {
    const at = now ?? Date.now();
    this.db
      .prepare(
        `UPDATE delegations SET
           remote_workspace_path = ?,
           remote_boot_id = COALESCE(?, remote_boot_id),
           updated_at = ?
         WHERE id = ?`,
      )
      .run(workspacePath, bootId ?? null, at, delegationId);
  }

  /**
   * Clear all `delegations.remote_*` columns for a delegation row so that a
   * fallback to local execution or another candidate node never leaves stale
   * remote metadata on the row (§6.1 п.2, PLUG-486).
   */
  clearDelegationRemoteMetadata(delegationId: number, now?: number): void {
    const at = now ?? Date.now();
    this.db
      .prepare(
        `UPDATE delegations SET
           remote_host_id = NULL,
           remote_node_id = NULL,
           remote_epoch = NULL,
           remote_workspace_path = NULL,
           remote_base_sha = NULL,
           remote_last_pulled_sha = NULL,
           remote_boot_id = NULL,
           updated_at = ?
         WHERE id = ?
           AND (
             remote_host_id IS NOT NULL OR
             remote_node_id IS NOT NULL OR
             remote_epoch IS NOT NULL OR
             remote_workspace_path IS NOT NULL OR
             remote_base_sha IS NOT NULL OR
             remote_last_pulled_sha IS NOT NULL OR
             remote_boot_id IS NOT NULL
           )`,
      )
      .run(at, delegationId);
  }

  /**
   * Close the active remote epoch (e.g. when switching the task back to local
   * primary execution or after spawn/prepare failure) by incrementing `active_epoch`
   * and clearing active pointers in `BEGIN IMMEDIATE` (§6.1 п.2). When
   * `opts.clearDelegationId` is provided, also atomically clears `delegations.remote_*`
   * on that row in the same transaction.
   */
  closeRemoteEpoch(
    taskKey: string,
    now?: number,
    opts?: { clearDelegationId?: number },
  ): TaskRemoteEpochRow {
    const at = now ?? Date.now();
    return this.db
      .transaction(() => {
        const existing = this.getRemoteEpoch(taskKey);
        const nextEpoch = (existing?.active_epoch ?? 0) + 1;
        this.db
          .prepare(
            `INSERT INTO task_remote_epochs (
               task_key, active_epoch, active_delegation_id, active_host_id,
               active_node_id, base_sha, last_pulled_sha, promoting_sha,
               promoted_branch, updated_at
             ) VALUES (?, ?, NULL, NULL, NULL, NULL, NULL, NULL, NULL, ?)
             ON CONFLICT(task_key) DO UPDATE SET
               active_epoch = excluded.active_epoch,
               active_delegation_id = NULL,
               active_host_id = NULL,
               active_node_id = NULL,
               base_sha = NULL,
               last_pulled_sha = NULL,
               promoting_sha = NULL,
               promoted_branch = NULL,
               updated_at = excluded.updated_at`,
          )
          .run(taskKey, nextEpoch, at);
        if (opts?.clearDelegationId !== undefined) {
          this.clearDelegationRemoteMetadata(opts.clearDelegationId, at);
        }
        return this.getRemoteEpoch(taskKey)!;
      })
      .immediate();
  }

  /**
   * Two-phase CAS Phase 1 (`BEGIN IMMEDIATE`, §6.3 п.1): verify active epoch,
   * delegation ownership, and expected previous SHA, then reserve `promoting_sha`.
   */
  reserveRemotePromotion(input: {
    taskKey: string;
    delegationId: number;
    epoch: number;
    quarantineTip: string;
    expectedPrevSha: string | null;
    now?: number;
  }):
    | { ok: true; row: TaskRemoteEpochRow }
    | {
        ok: false;
        reason: "stale-epoch" | "concurrent-drift";
        current: TaskRemoteEpochRow | null;
      } {
    const at = input.now ?? Date.now();
    return this.db
      .transaction(() => {
        const cur = this.getRemoteEpoch(input.taskKey);
        if (
          !cur ||
          cur.active_epoch !== input.epoch ||
          cur.active_delegation_id !== input.delegationId
        ) {
          return {
            ok: false as const,
            reason: "stale-epoch" as const,
            current: cur,
          };
        }
        if ((cur.last_pulled_sha ?? "") !== (input.expectedPrevSha ?? "")) {
          return {
            ok: false as const,
            reason: "concurrent-drift" as const,
            current: cur,
          };
        }
        this.db
          .prepare(
            `UPDATE task_remote_epochs SET promoting_sha = ?, updated_at = ?
             WHERE task_key = ?`,
          )
          .run(input.quarantineTip, at, input.taskKey);
        return {
          ok: true as const,
          row: this.getRemoteEpoch(input.taskKey)!,
        };
      })
      .immediate();
  }

  /**
   * Clear `promoting_sha` when Phase 2 async `git update-ref` fails (§6.3 п.2).
   */
  abortRemotePromotion(input: {
    taskKey: string;
    delegationId: number;
    epoch: number;
    quarantineTip?: string;
    now?: number;
  }): boolean {
    const at = input.now ?? Date.now();
    return this.db
      .transaction(() => {
        const info = input.quarantineTip
          ? this.db
              .prepare(
                `UPDATE task_remote_epochs SET promoting_sha = NULL, updated_at = ?
                 WHERE task_key = ? AND active_epoch = ? AND active_delegation_id = ?
                   AND promoting_sha = ?`,
              )
              .run(
                at,
                input.taskKey,
                input.epoch,
                input.delegationId,
                input.quarantineTip,
              )
          : this.db
              .prepare(
                `UPDATE task_remote_epochs SET promoting_sha = NULL, updated_at = ?
                 WHERE task_key = ? AND active_epoch = ? AND active_delegation_id = ?`,
              )
              .run(at, input.taskKey, input.epoch, input.delegationId);
        return info.changes > 0;
      })
      .immediate();
  }

  /**
   * Two-phase CAS Phase 3 (`BEGIN IMMEDIATE`, §6.3 п.3): re-verify active epoch,
   * delegation ownership, and `promoting_sha`, then atomically update
   * `task_remote_epochs` and `delegations` (preserving `setRoundResult` merge
   * reset semantics when `result_sha` changes).
   */
  commitRemotePromotion(input: {
    taskKey: string;
    delegationId: number;
    epoch: number;
    quarantineTip: string;
    promotedBranch: string | null;
    commits: number | null;
    dirty: boolean;
    writeRoundResult: boolean;
    requirePromotingMatch?: boolean;
    now?: number;
  }):
    | { ok: true; row: TaskRemoteEpochRow }
    | { ok: false; reason: "stale-epoch"; current: TaskRemoteEpochRow | null } {
    const at = input.now ?? Date.now();
    let emitResultEvent = false;
    const outcome = this.db
      .transaction(() => {
        const cur = this.getRemoteEpoch(input.taskKey);
        if (
          !cur ||
          cur.active_epoch !== input.epoch ||
          cur.active_delegation_id !== input.delegationId
        ) {
          return {
            ok: false as const,
            reason: "stale-epoch" as const,
            current: cur,
          };
        }
        if (
          input.requirePromotingMatch !== false &&
          cur.promoting_sha !== input.quarantineTip
        ) {
          return {
            ok: false as const,
            reason: "stale-epoch" as const,
            current: cur,
          };
        }

        this.db
          .prepare(
            `UPDATE task_remote_epochs SET
               last_pulled_sha = ?,
               promoted_branch = COALESCE(?, promoted_branch),
               promoting_sha = NULL,
               updated_at = ?
             WHERE task_key = ?`,
          )
          .run(input.quarantineTip, input.promotedBranch, at, input.taskKey);

        if (input.writeRoundResult) {
          const prev = this.get(input.delegationId);
          const shaChanged =
            prev != null && prev.result_sha !== input.quarantineTip;
          this.db
            .prepare(
              `UPDATE delegations SET
                 remote_last_pulled_sha = ?,
                 result_branch = ?,
                 result_sha = ?,
                 result_commits = ?,
                 result_dirty = ?,
                 merge_status = CASE WHEN ? THEN NULL ELSE merge_status END,
                 merged_into = CASE WHEN ? THEN NULL ELSE merged_into END,
                 merged_sha = CASE WHEN ? THEN NULL ELSE merged_sha END,
                 merged_at = CASE WHEN ? THEN NULL ELSE merged_at END,
                 updated_at = ?
               WHERE id = ?`,
            )
            .run(
              input.quarantineTip,
              input.promotedBranch,
              input.quarantineTip,
              input.commits,
              input.dirty ? 1 : 0,
              shaChanged ? 1 : 0,
              shaChanged ? 1 : 0,
              shaChanged ? 1 : 0,
              shaChanged ? 1 : 0,
              at,
              input.delegationId,
            );
          emitResultEvent = Boolean(prev?.task_key);
        } else {
          this.db
            .prepare(
              `UPDATE delegations SET
                 remote_last_pulled_sha = ?,
                 updated_at = ?
               WHERE id = ?`,
            )
            .run(input.quarantineTip, at, input.delegationId);
        }

        return {
          ok: true as const,
          row: this.getRemoteEpoch(input.taskKey)!,
        };
      })
      .immediate();

    if (outcome.ok && emitResultEvent) {
      this.notifyEventObserver("delegation.result", {
        task: input.taskKey,
        delegationId: input.delegationId,
      });
    }
    return outcome;
  }

  /**
   * List active (`dispatching|running`) remote delegations for startup and
   * `reloadConfig()` recovery of `WorkerPoolHealth.activeDelegateSlots` (§6.1 п.1).
   */
  listActiveRemoteDelegations(): Array<{
    id: number;
    task_key: string;
    remote_node_id: string;
    remote_host_id: string | null;
    remote_epoch: number | null;
  }> {
    return this.db
      .prepare(
        `SELECT id, task_key, remote_node_id, remote_host_id, remote_epoch
         FROM delegations
         WHERE status IN ('dispatching', 'running')
           AND remote_node_id IS NOT NULL
         ORDER BY id ASC`,
      )
      .all() as Array<{
      id: number;
      task_key: string;
      remote_node_id: string;
      remote_host_id: string | null;
      remote_epoch: number | null;
    }>;
  }

  // ── Remote offline cleanup queue (§8.1, PLUG-487, ADR-0071) ───────────

  enqueueRemoteCleanup(entry: {
    hostId: string;
    nodeId?: string | null;
    repoKey: string;
    delegationId: number;
    epoch: number;
    worktreePath: string;
    branch?: string | null;
    cacheRoot?: string | null;
    lastError?: string | null;
    nextRetryAt?: number;
    now?: number;
  }): RemoteCleanupQueueRow {
    const at = entry.now ?? Date.now();
    const nextRetryAt = entry.nextRetryAt ?? at;
    return this.db
      .transaction(() => {
        this.db
          .prepare(
            `INSERT INTO remote_cleanup_queue (
               host_id, node_id, repo_key, delegation_id, epoch,
               worktree_path, branch, cache_root, attempts, last_error,
               next_retry_at, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
             ON CONFLICT(host_id, delegation_id, epoch) DO UPDATE SET
               node_id = COALESCE(excluded.node_id, node_id),
               worktree_path = CASE
                 WHEN excluded.worktree_path != '' THEN excluded.worktree_path
                 ELSE worktree_path
               END,
               branch = COALESCE(excluded.branch, branch),
               cache_root = COALESCE(excluded.cache_root, cache_root),
               last_error = COALESCE(excluded.last_error, last_error),
               next_retry_at = MIN(next_retry_at, excluded.next_retry_at)`,
          )
          .run(
            entry.hostId,
            entry.nodeId ?? null,
            entry.repoKey,
            entry.delegationId,
            entry.epoch,
            entry.worktreePath,
            entry.branch ?? null,
            entry.cacheRoot ?? null,
            entry.lastError ?? null,
            nextRetryAt,
            at,
          );
        return this.db
          .prepare(
            `SELECT * FROM remote_cleanup_queue
             WHERE host_id = ? AND delegation_id = ? AND epoch = ?`,
          )
          .get(entry.hostId, entry.delegationId, entry.epoch) as RemoteCleanupQueueRow;
      })
      .immediate();
  }

  listDueRemoteCleanups(
    nowMs: number,
    opts?: { hostId?: string; limit?: number },
  ): RemoteCleanupQueueRow[] {
    const limit =
      opts?.limit !== undefined && Number.isInteger(opts.limit) && opts.limit > 0
        ? opts.limit
        : 200;
    if (opts?.hostId) {
      return this.db
        .prepare(
          `SELECT * FROM remote_cleanup_queue
           WHERE host_id = ? AND next_retry_at <= ?
           ORDER BY next_retry_at ASC, id ASC
           LIMIT ?`,
        )
        .all(opts.hostId, nowMs, limit) as RemoteCleanupQueueRow[];
    }
    return this.db
      .prepare(
        `SELECT * FROM remote_cleanup_queue
         WHERE next_retry_at <= ?
         ORDER BY next_retry_at ASC, id ASC
         LIMIT ?`,
      )
      .all(nowMs, limit) as RemoteCleanupQueueRow[];
  }

  recordRemoteCleanupFailure(
    id: number,
    lastError: string,
    nextRetryAt: number,
  ): void {
    this.db
      .prepare(
        `UPDATE remote_cleanup_queue
         SET attempts = attempts + 1,
             last_error = ?,
             next_retry_at = ?
         WHERE id = ?`,
      )
      .run(lastError, nextRetryAt, id);
  }

  deleteRemoteCleanup(id: number): boolean {
    const info = this.db
      .prepare(`DELETE FROM remote_cleanup_queue WHERE id = ?`)
      .run(id);
    return info.changes > 0;
  }

  deleteRemoteCleanupByHost(hostId: string): number {
    const info = this.db
      .prepare(`DELETE FROM remote_cleanup_queue WHERE host_id = ?`)
      .run(hostId);
    return info.changes;
  }

  resetRemoteCleanupRetryForHost(hostId: string, nowMs: number): number {
    const info = this.db
      .prepare(
        `UPDATE remote_cleanup_queue
         SET next_retry_at = MIN(next_retry_at, ?)
         WHERE host_id = ?`,
      )
      .run(nowMs, hostId);
    return info.changes;
  }

  countRemoteCleanupQueue(): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS n FROM remote_cleanup_queue`)
      .get() as { n: number };
    return row?.n ?? 0;
  }
}

export interface RemoteCleanupQueueRow {
  id: number;
  host_id: string;
  node_id: string | null;
  repo_key: string;
  delegation_id: number;
  epoch: number;
  worktree_path: string;
  branch: string | null;
  cache_root: string | null;
  attempts: number;
  last_error: string | null;
  next_retry_at: number;
  created_at: number;
}


// ── Janitor (§15) ────────────────────────────────────────────────────

export type JanitorItemState = "removed" | "kept" | "reported";

export interface JanitorItemRow {
  env_id: string;
  project_id: string | null;
  thread_id: string | null;
  path: string | null;
  branch: string | null;
  state: JanitorItemState;
  reason: string | null;
  size_kb: number | null;
  /** First run the copy was seen merged (resets when the sighting breaks). */
  first_seen_at: number | null;
  last_checked_at: number | null;
  removed_at: number | null;
  /** §17.4 (PLUG-218): tip of the removed branch (copies: own-branch
   * tip, else HEAD) — restore with `git branch <name> <sha>`. */
  tip_sha: string | null;
}

export interface JanitorRunRow {
  id: number;
  started_at: number;
  finished_at: number | null;
  removed: number;
  kept: number;
  freed_kb: number;
  error: string | null;
}

/** §16.4 r29 (PLUG-240): one rescue snapshot attempt — success rows
 * carry the ref, failures carry `error` and no ref. */
export interface JanitorRescueRow {
  id: number;
  thread_id: string;
  ref: string | null;
  repo_root: string | null;
  reason: string;
  notified: number;
  error: string | null;
  created_at: number;
  acked_at: number | null;
}

export type JanitorBranchPendingState = "pending" | "deleted" | "held" | "repo-gone";

/** §15.2 (PLUG-474): durable deferred branch deletion row. */
export interface JanitorBranchPendingRow {
  id: number;
  env_id: string | null;
  thread_id: string | null;
  task_key: string | null;
  repo_common_dir: string;
  repo_root: string;
  branch: string;
  tip_sha: string;
  reflog_count: number;
  reflog_top: string;
  reflog_base: string;
  cover_refs: string;
  state: JanitorBranchPendingState;
  reason: string | null;
  created_at: number;
  last_checked_at: number | null;
}

export interface JanitorUpsertItemFields {
  projectId?: string | null;
  threadId?: string | null;
  path?: string | null;
  branch?: string | null;
  state: JanitorItemState;
  reason?: string | null;
  sizeKb?: number | null;
  firstSeenAt?: number | null;
  removedAt?: number | null;
  /** §17.4 (PLUG-218/220): stamped by the pre-delete «removing»
   * write and confirmed by «removed»; a later
   * «ветки больше нет» write never erases it (`fields ?? prev`). */
  tipSha?: string | null;
}

export interface JanitorCommitPropsRow {
  common_dir: string;
  sha: string;
  format: string;
  is_merge: number | null;
  contentless: number | null;
  verbatim_patch_id: string | null;
  stable_patch_id: string | null;
  last_seen_at: number;
}

export interface JanitorMergedProofRow {
  common_dir: string;
  sha: string;
  target_ref: string;
  target_sha: string;
  last_seen_at: number;
}

export class JanitorStore {
  private readonly db: Database;

  constructor(db: Database) {
    this.db = guardDatabase(db);
  }

  item(envId: string): JanitorItemRow | undefined {
    return this.db
      .prepare(`SELECT * FROM janitor_items WHERE env_id = ?`)
      .get(envId) as JanitorItemRow | undefined;
  }

  items(): JanitorItemRow[] {
    return this.db
      .prepare(`SELECT * FROM janitor_items ORDER BY last_checked_at DESC`)
      .all() as JanitorItemRow[];
  }

  /**
   * Upsert the per-env ledger row. `first_seen_at` is managed by the
   * caller (merged-sighting clock, §15); every write stamps
   * `last_checked_at`.
   */
  upsertItem(
    envId: string,
    fields: JanitorUpsertItemFields,
    at: number,
  ): void {
    const prev = this.item(envId);
    const next = {
      project_id: fields.projectId ?? prev?.project_id ?? null,
      thread_id: fields.threadId ?? prev?.thread_id ?? null,
      path: fields.path ?? prev?.path ?? null,
      branch: fields.branch ?? prev?.branch ?? null,
      state: fields.state,
      reason:
        fields.reason !== undefined ? fields.reason : (prev?.reason ?? null),
      size_kb:
        fields.sizeKb !== undefined ? fields.sizeKb : (prev?.size_kb ?? null),
      first_seen_at:
        fields.firstSeenAt !== undefined
          ? fields.firstSeenAt
          : (prev?.first_seen_at ?? null),
      removed_at:
        fields.removedAt !== undefined
          ? fields.removedAt
          : (prev?.removed_at ?? null),
      tip_sha: fields.tipSha ?? prev?.tip_sha ?? null,
    };
    this.db
      .prepare(
        `INSERT INTO janitor_items (
          env_id, project_id, thread_id, path, branch, state, reason,
          size_kb, first_seen_at, last_checked_at, removed_at, tip_sha
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(env_id) DO UPDATE SET
          project_id = excluded.project_id,
          thread_id = excluded.thread_id,
          path = excluded.path,
          branch = excluded.branch,
          state = excluded.state,
          reason = excluded.reason,
          size_kb = excluded.size_kb,
          first_seen_at = excluded.first_seen_at,
          last_checked_at = excluded.last_checked_at,
          removed_at = excluded.removed_at,
          tip_sha = excluded.tip_sha`,
      )
      .run(
        envId,
        next.project_id,
        next.thread_id,
        next.path,
        next.branch,
        next.state,
        next.reason,
        next.size_kb,
        next.first_seen_at,
        at,
        next.removed_at,
        next.tip_sha,
      );
  }

  /**
   * §62.7 п.2 (PLUG-554): batch upsert of normal ledger rows in a single
   * synchronous SQLite transaction (no `await` inside).
   */
  upsertItems(
    entries: readonly {
      envId: string;
      fields: JanitorUpsertItemFields;
      at: number;
    }[],
  ): void {
    if (entries.length === 0) return;
    const selectStmt = this.db.prepare(
      `SELECT * FROM janitor_items WHERE env_id = ?`,
    );
    const upsertStmt = this.db.prepare(
      `INSERT INTO janitor_items (
        env_id, project_id, thread_id, path, branch, state, reason,
        size_kb, first_seen_at, last_checked_at, removed_at, tip_sha
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(env_id) DO UPDATE SET
        project_id = excluded.project_id,
        thread_id = excluded.thread_id,
        path = excluded.path,
        branch = excluded.branch,
        state = excluded.state,
        reason = excluded.reason,
        size_kb = excluded.size_kb,
        first_seen_at = excluded.first_seen_at,
        last_checked_at = excluded.last_checked_at,
        removed_at = excluded.removed_at,
        tip_sha = excluded.tip_sha`,
    );
    const runTx = this.db.transaction(() => {
      for (const { envId, fields, at } of entries) {
        const prev = selectStmt.get(envId) as JanitorItemRow | undefined;
        const next = {
          project_id: fields.projectId ?? prev?.project_id ?? null,
          thread_id: fields.threadId ?? prev?.thread_id ?? null,
          path: fields.path ?? prev?.path ?? null,
          branch: fields.branch ?? prev?.branch ?? null,
          state: fields.state,
          reason:
            fields.reason !== undefined ? fields.reason : (prev?.reason ?? null),
          size_kb:
            fields.sizeKb !== undefined ? fields.sizeKb : (prev?.size_kb ?? null),
          first_seen_at:
            fields.firstSeenAt !== undefined
              ? fields.firstSeenAt
              : (prev?.first_seen_at ?? null),
          removed_at:
            fields.removedAt !== undefined
              ? fields.removedAt
              : (prev?.removed_at ?? null),
          tip_sha: fields.tipSha ?? prev?.tip_sha ?? null,
        };
        upsertStmt.run(
          envId,
          next.project_id,
          next.thread_id,
          next.path,
          next.branch,
          next.state,
          next.reason,
          next.size_kb,
          next.first_seen_at,
          at,
          next.removed_at,
          next.tip_sha,
        );
      }
    });
    runTx();
  }

  /** Forget an env row entirely (env disappeared and nothing to report). */
  removeItem(envId: string): void {
    this.db.prepare(`DELETE FROM janitor_items WHERE env_id = ?`).run(envId);
  }

  startRun(at: number): number {
    const info = this.db
      .prepare(`INSERT INTO janitor_runs (started_at) VALUES (?)`)
      .run(at);
    return Number(info.lastInsertRowid);
  }

  finishRun(
    id: number,
    result: {
      removed: number;
      kept: number;
      freedKb: number;
      error?: string | null;
    },
    at: number,
  ): void {
    this.db
      .prepare(
        `UPDATE janitor_runs SET finished_at = ?, removed = ?, kept = ?,
         freed_kb = ?, error = ? WHERE id = ?`,
      )
      .run(
        at,
        result.removed,
        result.kept,
        result.freedKb,
        result.error ?? null,
        id,
      );
  }

  latestRun(): JanitorRunRow | undefined {
    return this.db
      .prepare(`SELECT * FROM janitor_runs ORDER BY id DESC LIMIT 1`)
      .get() as JanitorRunRow | undefined;
  }

  /** §16.4 r29: append one rescue attempt to the ledger. */
  addRescue(
    r: {
      threadId: string;
      ref: string | null;
      repoRoot: string | null;
      reason: string;
      notified: boolean;
      error?: string | null;
    },
    at: number,
  ): void {
    this.db
      .prepare(
        `INSERT INTO janitor_rescues (
          thread_id, ref, repo_root, reason, notified, error, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        r.threadId,
        r.ref,
        r.repoRoot,
        r.reason,
        r.notified ? 1 : 0,
        r.error ?? null,
        at,
      );
  }

  rescues(): JanitorRescueRow[] {
    return this.db
      .prepare(`SELECT * FROM janitor_rescues ORDER BY id`)
      .all() as JanitorRescueRow[];
  }

  /** §54.3 п.4 / §54.4: only rows with `notified = 0`, optionally filtered by thread ids. */
  pendingRescues(threadIds?: ReadonlySet<string> | null): JanitorRescueRow[] {
    const rows = this.db
      .prepare(`SELECT * FROM janitor_rescues WHERE notified = 0 ORDER BY id`)
      .all() as JanitorRescueRow[];
    if (!threadIds || threadIds.size === 0) return rows;
    return rows.filter((r) => threadIds.has(r.thread_id));
  }

  /** §54.4 п.3: all rescue rows for a single thread (distinguishes `not-found` from `acked: 0`). */
  rescuesByThread(threadId: string): JanitorRescueRow[] {
    return this.db
      .prepare(`SELECT * FROM janitor_rescues WHERE thread_id = ? ORDER BY id`)
      .all(threadId) as JanitorRescueRow[];
  }

  /**
   * §54.4 п.6: atomically acknowledge ONLY the specified previously-read ids
   * that are still `notified = 0`. Rows inserted concurrently are untouched.
   */
  ackRescuesByIds(ids: readonly number[], at: number): JanitorRescueRow[] {
    const uniqueIds = Array.from(new Set(ids)).filter(
      (id) => Number.isInteger(id) && id > 0,
    );
    if (uniqueIds.length === 0) return [];
    const CHUNK = 500;
    const runTx = this.db.transaction(() => {
      const acked: JanitorRescueRow[] = [];
      for (let i = 0; i < uniqueIds.length; i += CHUNK) {
        const chunk = uniqueIds.slice(i, i + CHUNK);
        const placeholders = chunk.map(() => "?").join(", ");
        const matched = this.db
          .prepare(
            `SELECT * FROM janitor_rescues WHERE id IN (${placeholders}) AND notified = 0 ORDER BY id`,
          )
          .all(...chunk) as JanitorRescueRow[];
        if (matched.length === 0) continue;
        this.db
          .prepare(
            `UPDATE janitor_rescues SET notified = 1, acked_at = ? WHERE id IN (${placeholders}) AND notified = 0`,
          )
          .run(at, ...chunk);
        for (const r of matched) {
          acked.push({ ...r, notified: 1, acked_at: at });
        }
      }
      return acked;
    });
    return runTx.immediate();
  }

  /** §15.2: enqueue a branch for deletion after its copy disappears.
   * The partial unique index makes a repeated enqueue a no-op. */
  addBranchPending(
    row: {
      envId?: string | null;
      threadId?: string | null;
      taskKey?: string | null;
      repoCommonDir: string;
      repoRoot: string;
      branch: string;
      tipSha: string;
      reflogCount: number;
      reflogTop: string;
      reflogBase: string;
      coverRefs: { ref: string; sha: string; target: string }[];
    },
    at: number,
  ): boolean {
    const info = this.db
      .prepare(
        `INSERT OR IGNORE INTO janitor_branch_pending (
          env_id, thread_id, task_key, repo_common_dir, repo_root, branch,
          tip_sha, reflog_count, reflog_top, reflog_base, cover_refs,
          state, reason, created_at, last_checked_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, NULL)`,
      )
      .run(
        row.envId ?? null,
        row.threadId ?? null,
        row.taskKey ?? null,
        row.repoCommonDir,
        row.repoRoot,
        row.branch,
        row.tipSha,
        row.reflogCount,
        row.reflogTop,
        row.reflogBase,
        JSON.stringify(row.coverRefs),
        at,
      );
    return info.changes > 0;
  }

  pendingBranches(): JanitorBranchPendingRow[] {
    return this.db
      .prepare(
        `SELECT * FROM janitor_branch_pending WHERE state = 'pending' ORDER BY id`,
      )
      .all() as JanitorBranchPendingRow[];
  }

  branchPendingRows(): JanitorBranchPendingRow[] {
    return this.db
      .prepare(`SELECT * FROM janitor_branch_pending ORDER BY id`)
      .all() as JanitorBranchPendingRow[];
  }

  setBranchPendingState(
    id: number,
    state: JanitorBranchPendingState,
    reason: string | null,
    at: number,
  ): void {
    this.db
      .prepare(
        `UPDATE janitor_branch_pending SET state = ?, reason = ?, last_checked_at = ?
         WHERE id = ?`,
      )
      .run(state, reason, at, id);
  }

  touchBranchPending(id: number, reason: string | null, at: number): void {
    this.db
      .prepare(
        `UPDATE janitor_branch_pending SET reason = ?, last_checked_at = ?
         WHERE id = ? AND state = 'pending'`,
      )
      .run(reason, at, id);
  }

  meta(key: string): string | undefined {
    return (
      this.db.prepare(`SELECT value FROM janitor_meta WHERE key = ?`).get(key) as
        | { value: string }
        | undefined
    )?.value;
  }

  setMeta(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO janitor_meta (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(key, value);
  }

  // ── §62.2 & §62.4 (PLUG-554): commit props & merged proofs cache ────

  getCommitProps(
    commonDir: string,
    shas: readonly string[],
  ): Map<string, JanitorCommitPropsRow> {
    const result = new Map<string, JanitorCommitPropsRow>();
    if (shas.length === 0) return result;
    const CHUNK = 500;
    for (let i = 0; i < shas.length; i += CHUNK) {
      const chunk = shas.slice(i, i + CHUNK);
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = this.db
        .prepare(
          `SELECT * FROM janitor_commit_props
           WHERE common_dir = ? AND sha IN (${placeholders})`,
        )
        .all(commonDir, ...chunk) as JanitorCommitPropsRow[];
      for (const row of rows) {
        result.set(row.sha, row);
      }
    }
    return result;
  }

  upsertCommitProps(rows: readonly JanitorCommitPropsRow[]): void {
    if (rows.length === 0) return;
    const CHUNK = 500;
    const stmt = this.db.prepare(
      `INSERT INTO janitor_commit_props (
        common_dir, sha, format, is_merge, contentless,
        verbatim_patch_id, stable_patch_id, last_seen_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(common_dir, sha) DO UPDATE SET
        format = excluded.format,
        is_merge = CASE WHEN janitor_commit_props.format = excluded.format
          THEN COALESCE(excluded.is_merge, janitor_commit_props.is_merge)
          ELSE excluded.is_merge END,
        contentless = CASE WHEN janitor_commit_props.format = excluded.format
          THEN COALESCE(excluded.contentless, janitor_commit_props.contentless)
          ELSE excluded.contentless END,
        verbatim_patch_id = CASE WHEN janitor_commit_props.format = excluded.format
          THEN COALESCE(excluded.verbatim_patch_id, janitor_commit_props.verbatim_patch_id)
          ELSE excluded.verbatim_patch_id END,
        stable_patch_id = CASE WHEN janitor_commit_props.format = excluded.format
          THEN COALESCE(excluded.stable_patch_id, janitor_commit_props.stable_patch_id)
          ELSE excluded.stable_patch_id END,
        last_seen_at = MAX(janitor_commit_props.last_seen_at, excluded.last_seen_at)`,
    );
    for (let i = 0; i < rows.length; i += CHUNK) {
      const chunk = rows.slice(i, i + CHUNK);
      const runTx = this.db.transaction(() => {
        for (const r of chunk) {
          stmt.run(
            r.common_dir,
            r.sha,
            r.format,
            r.is_merge,
            r.contentless,
            r.verbatim_patch_id,
            r.stable_patch_id,
            r.last_seen_at,
          );
        }
      });
      runTx();
    }
  }

  touchCommitProps(
    commonDir: string,
    shas: readonly string[],
    at: number,
  ): void {
    if (shas.length === 0) return;
    const CHUNK = 500;
    for (let i = 0; i < shas.length; i += CHUNK) {
      const chunk = shas.slice(i, i + CHUNK);
      const placeholders = chunk.map(() => "?").join(", ");
      const runTx = this.db.transaction(() => {
        this.db
          .prepare(
            `UPDATE janitor_commit_props
             SET last_seen_at = ?
             WHERE common_dir = ? AND sha IN (${placeholders}) AND last_seen_at < ?`,
          )
          .run(at, commonDir, ...chunk, at);
      });
      runTx();
    }
  }

  pruneCommitProps(olderThanMs: number): number {
    const info = this.db
      .prepare(`DELETE FROM janitor_commit_props WHERE last_seen_at < ?`)
      .run(olderThanMs);
    return info.changes;
  }

  getMergedProofs(
    commonDir: string,
    shas: readonly string[],
  ): Map<string, JanitorMergedProofRow[]> {
    const result = new Map<string, JanitorMergedProofRow[]>();
    if (shas.length === 0) return result;
    const CHUNK = 500;
    for (let i = 0; i < shas.length; i += CHUNK) {
      const chunk = shas.slice(i, i + CHUNK);
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = this.db
        .prepare(
          `SELECT * FROM janitor_merged_proofs
           WHERE common_dir = ? AND sha IN (${placeholders})`,
        )
        .all(commonDir, ...chunk) as JanitorMergedProofRow[];
      for (const row of rows) {
        const list = result.get(row.sha) ?? [];
        list.push(row);
        result.set(row.sha, list);
      }
    }
    return result;
  }

  upsertMergedProofs(rows: readonly JanitorMergedProofRow[]): void {
    if (rows.length === 0) return;
    const CHUNK = 500;
    const stmt = this.db.prepare(
      `INSERT INTO janitor_merged_proofs (
        common_dir, sha, target_ref, target_sha, last_seen_at
      ) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(common_dir, sha, target_ref) DO UPDATE SET
        target_sha = excluded.target_sha,
        last_seen_at = MAX(janitor_merged_proofs.last_seen_at, excluded.last_seen_at)`,
    );
    for (let i = 0; i < rows.length; i += CHUNK) {
      const chunk = rows.slice(i, i + CHUNK);
      const runTx = this.db.transaction(() => {
        for (const r of chunk) {
          stmt.run(
            r.common_dir,
            r.sha,
            r.target_ref,
            r.target_sha,
            r.last_seen_at,
          );
        }
      });
      runTx();
    }
  }

  touchMergedProofs(
    entries: readonly { commonDir: string; sha: string; targetRef: string }[],
    at: number,
  ): void {
    if (entries.length === 0) return;
    const CHUNK = 500;
    const stmt = this.db.prepare(
      `UPDATE janitor_merged_proofs
       SET last_seen_at = ?
       WHERE common_dir = ? AND sha = ? AND target_ref = ? AND last_seen_at < ?`,
    );
    for (let i = 0; i < entries.length; i += CHUNK) {
      const chunk = entries.slice(i, i + CHUNK);
      const runTx = this.db.transaction(() => {
        for (const e of chunk) {
          stmt.run(at, e.commonDir, e.sha, e.targetRef, at);
        }
      });
      runTx();
    }
  }

  deleteMergedProof(commonDir: string, sha: string, targetRef: string): void {
    this.db
      .prepare(
        `DELETE FROM janitor_merged_proofs
         WHERE common_dir = ? AND sha = ? AND target_ref = ?`,
      )
      .run(commonDir, sha, targetRef);
  }

  pruneMergedProofs(olderThanMs: number): number {
    const info = this.db
      .prepare(`DELETE FROM janitor_merged_proofs WHERE last_seen_at < ?`)
      .run(olderThanMs);
    return info.changes;
  }

}

// ── Coordinator worktrees (§7 r34.8, §13.5/§16.9, PLUG-392) ──────────

export type CoordinatorWorktreeState =
  | "active"
  | "archive_pending"
  | "held"
  | "remove_pending"
  | "env-removed"
  | "removed";

/** §7/§16.9 п.3: closed list of hold codes recorded in `reason`. */
export const COORDINATOR_HOLD_REASONS = [
  "coordinator-live",
  "dirty-worktree",
  "unpushed-commits",
  "active-processes",
  "remote-unavailable",
  "generation-mismatch",
  "branch-active",
  "base-unpublished",
  "untracked-ignored",
  "tip-mismatch",
] as const;
export type CoordinatorHoldReason = (typeof COORDINATOR_HOLD_REASONS)[number];

/** States that count as the live binding of a coordinator (§7). */
export const COORDINATOR_LIVE_STATES: readonly CoordinatorWorktreeState[] = [
  "active",
  "archive_pending",
  "held",
];
/** States whose env must not be removed by plugin-driven cleanup. */
export const COORDINATOR_ENV_STATES: readonly CoordinatorWorktreeState[] = [
  "active",
  "archive_pending",
  "held",
  "remove_pending",
];

export interface CoordinatorWorktreeRow {
  id: number;
  project_id: string;
  coordinator_thread_id: string;
  env_id: string;
  host_id: string | null;
  repo_root: string | null;
  worktree_path: string | null;
  branch: string | null;
  base_sha: string | null;
  state: CoordinatorWorktreeState;
  reason: string | null;
  tip_sha: string | null;
  decision_generation: number;
  created_at: number;
  updated_at: number;
}

export interface CoordinatorWorktreeBind {
  projectId: string;
  coordinatorThreadId: string;
  envId: string;
  hostId?: string | null;
  repoRoot?: string | null;
  worktreePath?: string | null;
  branch?: string | null;
  baseSha?: string | null;
  tipSha?: string | null;
}

/**
 * §7: the durable coordinator ↔ env binding. `register` is idempotent
 * for one (project, thread): a live binding on the same env is
 * reactivated (new decision generation), a binding on a different env
 * is closed `removed` before the new row is written. A non-removed
 * binding on the env of ANOTHER thread refuses — one env, one owner.
 */
export class CoordinatorWorktreeStore {
  private readonly db: Database;

  constructor(db: Database) {
    this.db = guardDatabase(db);
  }

  /** Latest non-removed binding of the thread (any project). */
  byThread(threadId: string): CoordinatorWorktreeRow | undefined {
    return this.db
      .prepare(
        `SELECT * FROM coordinator_worktrees
         WHERE coordinator_thread_id = ? AND state != 'removed'
         ORDER BY id DESC LIMIT 1`,
      )
      .get(threadId) as CoordinatorWorktreeRow | undefined;
  }

  /** The live binding (active/archive_pending/held) of the thread. */
  liveByThread(threadId: string): CoordinatorWorktreeRow | undefined {
    return this.db
      .prepare(
        `SELECT * FROM coordinator_worktrees
         WHERE coordinator_thread_id = ?
           AND state IN ('active','archive_pending','held')
         ORDER BY id DESC LIMIT 1`,
      )
      .get(threadId) as CoordinatorWorktreeRow | undefined;
  }

  /** The env's non-removed binding, whatever thread owns it. */
  byEnv(envId: string): CoordinatorWorktreeRow | undefined {
    return this.db
      .prepare(
        `SELECT * FROM coordinator_worktrees
         WHERE env_id = ? AND state != 'removed'
         ORDER BY id DESC LIMIT 1`,
      )
      .get(envId) as CoordinatorWorktreeRow | undefined;
  }

  /** §7/§22 п.5: a branch registered anywhere but `removed` is
   * unconditionally excluded from the `bb/<task>-*` cleanup. */
  protectedBranches(): Set<string> {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT branch AS b FROM coordinator_worktrees
         WHERE state != 'removed' AND branch IS NOT NULL`,
      )
      .all() as { b: string }[];
    return new Set(rows.map((r) => r.b));
  }

  /** §60.12 п.1: every live copy of the thread, in any project. */
  liveListByThread(threadId: string): CoordinatorWorktreeRow[] {
    return this.db
      .prepare(
        `SELECT * FROM coordinator_worktrees
         WHERE coordinator_thread_id = ?
           AND state IN ('active','archive_pending','held')
         ORDER BY id`,
      )
      .all(threadId) as CoordinatorWorktreeRow[];
  }

  /** Bindings whose env plugin-driven cleanup must skip (§16.9). */
  envBindings(): CoordinatorWorktreeRow[] {
    return this.db
      .prepare(
        `SELECT * FROM coordinator_worktrees
         WHERE state IN ('active','archive_pending','held','remove_pending')
         ORDER BY id`,
      )
      .all() as CoordinatorWorktreeRow[];
  }

  /** Every non-removed binding — journal scans and reconcile. */
  bindings(): CoordinatorWorktreeRow[] {
    return this.db
      .prepare(
        `SELECT * FROM coordinator_worktrees WHERE state != 'removed' ORDER BY id`,
      )
      .all() as CoordinatorWorktreeRow[];
  }

  returnCoordinatorWorktree(fromThreadId: string, toThreadId: string, at: number): void {
    this.transferCoordinatorWorktrees(fromThreadId, toThreadId, at, true);
  }

  transferCoordinatorWorktrees(
    fromThreadId: string, toThreadId: string, at: number, reopen: boolean,
  ): number {
    return this.db.transaction(() => {
      const rows = this.db.prepare(
        `SELECT * FROM coordinator_worktrees WHERE coordinator_thread_id = ?
         AND ${reopen ? "state != 'removed'" : "state IN ('active','archive_pending','held')"}
         ORDER BY id`,
      ).all(fromThreadId) as CoordinatorWorktreeRow[];
      let transferred = 0;
      for (const row of rows) {
        const target = this.liveInProject(toThreadId, row.project_id);
        if (target?.env_id === row.env_id) {
          this.setState(row.id, "removed", null, at);
          continue;
        }
        if (target) this.setState(target.id, "removed", null, at);
        this.moveBinding(row.id, toThreadId, at, reopen);
        transferred++;
      }
      return transferred;
    })();
  }

  private liveInProject(threadId: string, projectId: string): CoordinatorWorktreeRow | undefined {
    return this.db.prepare(
      `SELECT * FROM coordinator_worktrees WHERE coordinator_thread_id = ? AND project_id = ?
       AND state IN ('active','archive_pending','held')`,
    ).get(threadId, projectId) as CoordinatorWorktreeRow | undefined;
  }

  private moveBinding(id: number, threadId: string, at: number, reopen: boolean): void {
    this.db.prepare(
      `UPDATE coordinator_worktrees SET coordinator_thread_id = ?, updated_at = ?
       ${reopen ? ", state = 'active', reason = 'coordinator-live', decision_generation = decision_generation + 1" : ""}
       WHERE id = ?`,
    ).run(threadId, at, id);
  }

  /**
   * Register (or reactivate) the binding. Throws `conflict` when the
   * env already has a non-removed owner — §7 «одна среда, один владелец».
   */
  register(bind: CoordinatorWorktreeBind, at: number): CoordinatorWorktreeRow {
    return this.db.transaction(() => {
      const prev = this.liveInProject(bind.coordinatorThreadId, bind.projectId);
      if (prev && prev.env_id === bind.envId) {
        // Same env: refresh the fields and reopen the decision —
        // the live index keeps this the single live row.
        this.db
          .prepare(
            `UPDATE coordinator_worktrees SET
               host_id = ?, repo_root = ?, worktree_path = ?, branch = ?,
               base_sha = ?, tip_sha = ?, state = 'active',
               reason = 'coordinator-live',
               decision_generation = decision_generation + 1,
               updated_at = ?
             WHERE id = ?`,
          )
          .run(
            bind.hostId ?? prev.host_id,
            bind.repoRoot ?? prev.repo_root,
            bind.worktreePath ?? prev.worktree_path,
            bind.branch ?? prev.branch,
            bind.baseSha ?? prev.base_sha,
            bind.tipSha ?? prev.tip_sha,
            at,
            prev.id,
          );
        return this.byId(prev.id)!;
      }
      const envOwner = this.byEnv(bind.envId);
      if (envOwner && envOwner.coordinator_thread_id !== bind.coordinatorThreadId) {
        const lineage = new DelegationStore(this.db).coordinatorLineage(bind.coordinatorThreadId);
        if (envOwner.project_id === bind.projectId && lineage.slice(1).includes(envOwner.coordinator_thread_id)) {
          if (prev) this.setState(prev.id, "removed", null, at);
          this.moveBinding(envOwner.id, bind.coordinatorThreadId, at, true);
          return this.byId(envOwner.id)!;
        }
        throw new OrchestratorError(
          "conflict",
          `env ${bind.envId} is already bound to thread ${envOwner.coordinator_thread_id}`,
        );
      }
      // A stale non-live row of the same thread on this env (env-removed,
      // remove_pending) blocks the unique env index — close it first.
      if (envOwner && envOwner.id !== prev?.id) {
        this.setState(envOwner.id, "removed", null, at);
      }
      if (prev) this.setState(prev.id, "removed", null, at);
      const info = this.db
        .prepare(
          `INSERT INTO coordinator_worktrees (
             project_id, coordinator_thread_id, env_id, host_id,
             repo_root, worktree_path, branch, base_sha, state, reason,
             tip_sha, decision_generation, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', 'coordinator-live', ?, 1, ?, ?)`,
        )
        .run(
          bind.projectId,
          bind.coordinatorThreadId,
          bind.envId,
          bind.hostId ?? null,
          bind.repoRoot ?? null,
          bind.worktreePath ?? null,
          bind.branch ?? null,
          bind.baseSha ?? null,
          bind.tipSha ?? null,
          at,
          at,
        );
      return this.byId(Number(info.lastInsertRowid))!;
    })();
  }

  byId(id: number): CoordinatorWorktreeRow | undefined {
    return this.db
      .prepare(`SELECT * FROM coordinator_worktrees WHERE id = ?`)
      .get(id) as CoordinatorWorktreeRow | undefined;
  }

  setState(
    id: number,
    state: CoordinatorWorktreeState,
    reason: string | null,
    at: number,
    tipSha?: string | null,
  ): void {
    this.db
      .prepare(
        `UPDATE coordinator_worktrees SET state = ?, reason = ?,
           tip_sha = COALESCE(?, tip_sha), updated_at = ?
         WHERE id = ?`,
      )
      .run(state, reason, tipSha ?? null, at, id);
  }

  /**
   * §7: a new removal check or an unarchive opens a new decision
   * generation — a verdict written for an older generation is
   * discarded (`decide` is a CAS on it).
   */
  beginDecision(
    id: number,
    state: CoordinatorWorktreeState,
    at: number,
  ): number | null {
    const info = this.db
      .prepare(
        `UPDATE coordinator_worktrees SET
           state = ?, reason = NULL,
           decision_generation = decision_generation + 1,
           updated_at = ?
         WHERE id = ?`,
      )
      .run(state, at, id);
    if (info.changes === 0) return null;
    return this.byId(id)?.decision_generation ?? null;
  }

  /** Compare-and-swap the verdict of a decision generation. */
  decide(
    id: number,
    generation: number,
    state: CoordinatorWorktreeState,
    reason: string | null,
    at: number,
    tipSha?: string | null,
  ): boolean {
    const info = this.db
      .prepare(
        `UPDATE coordinator_worktrees SET state = ?, reason = ?,
           tip_sha = COALESCE(?, tip_sha), updated_at = ?
         WHERE id = ? AND decision_generation = ?`,
      )
      .run(state, reason, tipSha ?? null, at, id, generation);
    return info.changes === 1;
  }
}

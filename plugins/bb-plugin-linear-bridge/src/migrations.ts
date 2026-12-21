export const MIGRATIONS = [`
CREATE TABLE mirrors (
  thread_id            TEXT PRIMARY KEY,
  project_id           TEXT NOT NULL,
  kind                 TEXT NOT NULL DEFAULT 'coordinator'
                         CHECK (kind IN ('coordinator','delegation')),   -- MVP: только coordinator
  parent_mirror_id     TEXT,                                             -- задел: подзадачи
  team_id              TEXT NOT NULL,
  issue_id             TEXT NOT NULL,      -- UUID задачи Linear; при автосоздании генерирует мост (§7.3)
  link_id              TEXT NOT NULL UNIQUE, -- UUID одного поколения привязки (§7.3)
  identifier           TEXT,               -- GH-123; NULL до подтверждения создания
  issue_url            TEXT,
  link_origin          TEXT NOT NULL CHECK (link_origin IN ('auto','manual')),
  phase                TEXT NOT NULL CHECK (phase IN
                         ('creating','working','waiting','closed','unlinked','orphaned')),
  phase_seq            INTEGER NOT NULL DEFAULT 0,  -- +1 при каждой смене phase (ключи §7.3)
  write_seq            INTEGER NOT NULL DEFAULT 0,  -- ревизия изменяемой проекции §7.3
  eligibility          TEXT NOT NULL DEFAULT 'eligible'
                         CHECK (eligibility IN ('eligible','ineligible','unknown')),
  last_confirmed_eligibility INTEGER NOT NULL DEFAULT 1, -- решение для удаления недоступного треда
  state_managed        INTEGER NOT NULL DEFAULT 1,  -- 0 после ручной смены статуса в Linear (R-15)
  last_written_state_id TEXT,              -- ожидаемый stateId после создания, подтверждённой записи или link
  waiting_label_on     INTEGER NOT NULL DEFAULT 0,  -- что мост считает выставленным
  waiting_episode      INTEGER NOT NULL DEFAULT 0,
  waiting_reason       TEXT,               -- idle | interaction | failed
  last_idle_at         INTEGER,
  idle_turn_seq        INTEGER,            -- seq последнего turn/completed для наблюдаемого idle
  failed_at            INTEGER,            -- время сбоя по BB для восстановления после R-9
  failed_turn_seq      INTEGER,            -- граница turn/completed для R-7a (§10)
  synced_title         TEXT,
  first_brief          TEXT,               -- NULL до подтверждения текста, иначе очищенный фрагмент (§7.4)
  inbound_since        INTEGER NOT NULL,   -- неизменная нижняя граница истории текущей привязки
  inbound_scanned_through INTEGER NOT NULL, -- верхняя граница последнего завершённого обхода
  bind_status          TEXT,               -- ok | skipped | failed:<код>
  agent_session_id     TEXT,               -- задел этапа 2
  created_at           INTEGER NOT NULL,
  updated_at           INTEGER NOT NULL,
  closed_at            INTEGER,
  closed_reason        TEXT CHECK (closed_reason IN ('archived','deleted'))
);
CREATE UNIQUE INDEX mirrors_issue_live_uidx ON mirrors(issue_id) WHERE phase <> 'unlinked';
CREATE INDEX mirrors_phase_idx ON mirrors(phase);

CREATE TABLE bridge_comments (           -- свои комментарии: защита от эха
  comment_id   TEXT PRIMARY KEY,          -- клиентский UUID, записан ДО отправки
  thread_id    TEXT NOT NULL,
  issue_id     TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN
                 ('waiting','failed','closed','reopened','notice','delivery')),
  dedupe_key   TEXT NOT NULL UNIQUE,      -- §7.3
  created_at   INTEGER NOT NULL
);

CREATE TABLE inbound_comments (          -- комментарии Linear, которые мост уже видел
  comment_id   TEXT PRIMARY KEY,
  issue_id     TEXT NOT NULL,
  thread_id    TEXT NOT NULL,
  link_id      TEXT NOT NULL,
  author_id    TEXT,
  created_at   INTEGER NOT NULL,         -- createdAt комментария в Linear
  message_text TEXT,                     -- готовый текст к отправке; очищается в конечной фазе
  status       TEXT NOT NULL CHECK (status IN
                 ('pending','delivering','delivered','uncertain','dry_run','skipped_own',
                  'skipped_author','skipped_prefix','skipped_old','paused','rejected_closed',
                  'superseded','failed')),
  attempts     INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER,
  last_error   TEXT,
  seen_at      INTEGER NOT NULL,
  delivered_at INTEGER
);
CREATE INDEX inbound_pending_idx ON inbound_comments(status, next_attempt_at) WHERE status = 'pending';

CREATE TABLE inbound_pauses (                       -- интервалы предохранителя §8.4
  link_id       TEXT NOT NULL,
  started_at    INTEGER NOT NULL,
  ended_at      INTEGER NOT NULL CHECK (ended_at >= started_at),
  PRIMARY KEY (link_id, started_at)
);

CREATE TABLE comment_scan (
  id            INTEGER PRIMARY KEY CHECK (id = 1),  -- один незавершённый обход
  members_json  TEXT NOT NULL,                      -- до 50 {threadId, issueId, linkId, lowerAt}
  lower_at      INTEGER NOT NULL,                   -- исключающая граница
  upper_at      INTEGER NOT NULL,                   -- включающая граница
  after_cursor  TEXT                               -- NULL для первой страницы
);

CREATE TABLE outbox (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_id       TEXT NOT NULL,
  project_id      TEXT NOT NULL,
  team_id         TEXT NOT NULL,
  issue_id        TEXT NOT NULL,
  link_id         TEXT NOT NULL,                  -- привязка, для которой создана операция
  op              TEXT NOT NULL CHECK (op IN
                    ('issue.create','issue.update','comment.create',
                     'reaction.create','label.ensure')),
  payload_json    TEXT NOT NULL,
  dedupe_key      TEXT NOT NULL UNIQUE,
  terminal_cleanup INTEGER NOT NULL DEFAULT 0,     -- завершающее снятие метки R-17
  status          TEXT NOT NULL CHECK (status IN
                    ('pending','sent','dry_run','failed','superseded')),
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  last_error      TEXT,
  created_at      INTEGER NOT NULL,
  sent_at         INTEGER
);
CREATE INDEX outbox_pending_idx ON outbox(status, next_attempt_at) WHERE status = 'pending';

CREATE TABLE team_cache (
  team_key          TEXT PRIMARY KEY,
  team_id           TEXT NOT NULL,
  states_json       TEXT NOT NULL,       -- [{id,name,type,position}]
  waiting_label_id  TEXT,
  mirror_label_id   TEXT,
  fetched_at        INTEGER NOT NULL
);

CREATE TABLE transitions (               -- журнал решений для status/doctor и тестов
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_id  TEXT NOT NULL,
  at         INTEGER NOT NULL,
  rule       TEXT NOT NULL,              -- R-1 … R-19
  from_phase TEXT,
  to_phase   TEXT,
  actions    TEXT NOT NULL               -- JSON-массив абстрактных действий
);
CREATE INDEX transitions_thread_idx ON transitions(thread_id, at);

CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`];

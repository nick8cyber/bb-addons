---
title: Linear Bridge — детерминированное зеркало тредов-координаторов оркестратора BB в задачи Linear
status: draft
date: 2026-12-21
updated: 2026-12-21
revision: 1.3 (2026-12-21, BBAD-21, ADR-0088 — исправления четырёх блокеров ревью)
adr: ../adr/0088-linear-bridge.md
---

# Linear Bridge (`bb-plugin-linear-bridge`)

Нормативный текст плагина. Решения и отвергнутые варианты описаны в [ADR-0088](../adr/0088-linear-bridge.md) [new], договор приёмки — [BBAD-21](acceptance/BBAD-21.md) [new]. Ссылки «§N» ведут на разделы этого документа, «R-N» — на строки таблицы переходов §6. Всё, чего нет в репозитории на базе, помечено `[new]` и перечислено в разделе «Новые сущности».

**Зачем.** Владелец ставит крупные задачи через треды-координаторы оркестратора, и уследить за ними трудно. Плагин зеркалит каждый тред-координатор в задачу Linear: краткая постановка, ссылка на тред, ветка, текущий статус. Метка «ждёт меня» собирает в один вид Linear все задачи, где ждут ревью, приёмки или ответа владельца. Комментарий владельца в Linear доходит до треда-координатора как новое поручение или ответ. Все решения принимает код по таблице переходов (§6), LLM в синхронизации не участвует.

**Чего плагин не делает.** Не меняет плагины `orchestrator` и `linear`. Не читает их SQLite. Не выводит подзадачи и делегации в Linear (MVP). Не создаёт статусы workflow и не меняет процесс команды в Linear.

## 0. Термины

- **Координатор** — тред BB, который проходит проверку §3: решённая роль оркестратора `orchestrator` и нет родительского треда.
- **Зеркало** — запись `mirrors` [new] (§4.2): связь «тред-координатор ↔ задача Linear» и состояние синхронизации.
- **Фаза зеркала** (`mirrors.phase` [new]): `creating` (задача заказана, но ответ Linear ещё не подтверждён), `working`, `waiting`, `closed`, `unlinked`, `orphaned` (§6.1).
- **Эпизод ожидания** — непрерывный отрезок времени в фазе `waiting`. Начинается переходом в `waiting` и заканчивается переходом в любую другую фазу. Номер текущего эпизода хранится в `mirrors.waiting_episode` [new].
- **Активная работа координатора** — хотя бы одна запись со статусом `dispatching`/`running` в `delegations` или `helpers`, либо со статусом `auditing`/`publishing` в `releases`, где `coordinator_thread_id` равен треду. Источник — CLI оркестратора (§5.2).
- **Владелец** — пользователь Linear, чьи комментарии доставляются в тред (§8.1).
- **Свой комментарий** — комментарий, который создал мост. Его клиентский UUID записан в `bridge_comments` [new] до отправки (§7.3).
- **Режим** (`mode` [new]): `off`, `dry-run`, `live` (§2).

## 1. Манифест и структура

- Каталог: `plugins/bb-plugin-linear-bridge/` [new]. Идентификатор плагина — `linear-bridge`: SDK выводит его из имени пакета `bb-plugin-linear-bridge` без префикса `bb-plugin-`.
- `package.json` [new]: `"type": "module"`, `engines: { "bb": ">=0.52.0", "bbPluginSdk": ">=0.6.132" }`, `bb.server: "./server.ts"`. Без `bb.app`: в MVP у плагина нет UI, только CLI и настройки.
- Скрипт `test`: `node --experimental-strip-types --test tests/*.test.ts`, как у оркестратора. Скрипт `typecheck`: `tsc --noEmit`.
- Зависимости: только `@get-bb/plugin-sdk` и `zod`. **Без SDK Linear** (`@linear/sdk`): клиент — тонкая обёртка над `fetch` (§7.1).
- Модули (каждый с тестируемым входом без живого bb и Linear):

| Файл | Ответственность |
|---|---|
| `server.ts` [new] | Сборка зависимостей, подписка на события, таймеры, регистрация CLI. Логики решений здесь нет. |
| `src/settings.ts` [new] | Дескрипторы настроек §2 и разбор `projectTeams`. |
| `src/store.ts` [new], `src/migrations.ts` [new] | SQLite плагина (§4) через `bb.storage.database()` и `bb.storage.migrate`. |
| `src/eligibility.ts` [new] | Проверка «координатор или нет» (§3). |
| `src/orchestrator-port.ts` [new] | Адаптер к оркестратору: RPC `threadRole` и CLI `status --coordinator` (§5.2). |
| `src/rules.ts` [new] | **Чистая** функция `decide(mirror, event, facts) → { next, actions[] }` по таблице §6. Ни ввода-вывода, ни часов: `now` приходит параметром. |
| `src/linear-client.ts` [new] | GraphQL-клиент Linear, учёт бюджета (§7.1, §9). |
| `src/sink.ts` [new] | Интерфейс `IssueSink` [new] и реализация MVP `MirrorIssueSink` [new]: переводит абстрактные действия `rules.ts` в операции outbox (§7.2, §11). |
| `src/outbox.ts` [new] | Надёжная очередь записей в Linear, повторы, сухой прогон (§7.2). |
| `src/inbound.ts` [new] | Опрос комментариев, фильтр авторов, доставка в тред (§8). |
| `src/reconcile.ts` [new] | Сверка при старте и по таймеру (§10). |
| `src/format.ts` [new] | Тексты описания и комментариев, усечение, маскирование секретов (§7.4, §7.5). |
| `src/linear-plugin-port.ts` [new] | Необязательный вызов `bindThread` Linear-плагина и чтение его настроек для `doctor` (§5.3). |
| `src/cli.ts` [new] | `bb linear-bridge …` (§12). |
| `README.md` [new], `README.ru.md` [new] | Установка, ключ API, сохранённый вид Linear (§13), отключение автоматизаций Linear-плагина. |

## 2. Настройки

SDK `0.6.132` допускает только скалярные настройки (`string`, `boolean`, `number`, `select`). Плагин **никогда не пишет свои настройки сам**: на нём действует то же ограничение, что описано в `src/settings.ts` Linear-плагина. Ключи после выпуска не переименовываются: ключ секрета — это имя файла, в котором он лежит.

| Ключ | Тип | По умолчанию | Смысл |
|---|---|---|---|
| `apiKey` [new] | string, `secret: true` | — | Персональный API-ключ Linear с правом записи. Хранится в секретах BB (файл 0600). Не попадает в логи, CLI, ответы RPC и агентам. |
| `mode` [new] | select `off`/`dry-run`/`live` | `dry-run` | `off`: события не обрабатываются, таймеры не запущены. `dry-run`: правила считаются в отдельном состоянии симуляции (§4.1), в Linear уходят только чтения. `live`: полная работа. |
| `defaultTeamKey` [new] | string | `GH` | Ключ команды Linear для проектов, которых нет в `projectTeams`. Пустая строка — такие проекты не зеркалятся. |
| `projectTeams` [new] | string | `""` | Явное соответствие `projectId=TEAMKEY` через запятую. Значение `-` вместо ключа исключает проект. Неразборчивую пару `doctor` показывает ошибкой, и эта пара игнорируется. |
| `ownerUserId` [new] | string | `""` | id пользователя Linear — владельца. Пусто — `viewer.id` ключа (§8.1). |
| `assignToOwner` [new] | boolean | `true` | Назначать новую задачу на владельца. |
| `waitingLabelName` [new] | string | `bb: ждёт меня` | Имя метки «ждёт меня». |
| `mirrorLabelName` [new] | string | `bb: координатор` | Имя метки, которую получает каждая задача-зеркало (для видов и фильтров). |
| `archivedStateType` [new] | select `completed`/`canceled` | `completed` | Тип состояния workflow, в который переходит задача при архивации треда. Удаление треда всегда переводит в `canceled`. |
| `threadLinkBaseUrl` [new] | string | `""` | База ссылки на тред. Пусто — `bb.server.experimental_appUrl`. Нет обоих — вместо ссылки команда `bb thread show <id>` (§7.4). |
| `pollIntervalSec` [new] | number | `45` | Период опроса комментариев. Ограничивается диапазоном 30–300. |
| `reconcileIntervalSec` [new] | number | `120` | Период сверки §10. Ограничивается диапазоном 60–900. |
| `waitingDebounceSec` [new] | number | `60` | Сколько тред должен простоять `idle` без активной работы, прежде чем мост решит «ждёт меня» (R-6). Диапазон 0–600. |
| `maxRequestsPerHour` [new] | number | `600` | Собственный потолок моста по запросам к Linear в скользящем часе (§9). Диапазон 60–2000. |
| `stripCode` [new] | boolean | `true` | Убирать код из переносимого текста перед маскированием и усечением (§7.5). |
| `briefMaxChars` [new] | number | `1500` | Сколько символов первой постановки идёт в описание. |
| `commentMaxChars` [new] | number | `4000` | Предел длины комментария моста. |
| `forwardSkipPrefix` [new] | string | `//` | Комментарий владельца, который начинается с этой строки, в тред не доставляется: это заметка «для себя». Пусто — фильтр выключен. |
| `ackReaction` [new] | boolean | `true` | Ставить реакцию `👀` на доставленный комментарий владельца. |
| `inboundMaxPerWindow` [new] | number | `5` | Предохранитель от петли (§8.4): сколько комментариев на один тред за 10 минут доставляется, прежде чем доставка для треда приостанавливается. |
| `bindLinearPlugin` [new] | boolean | `true` | Вызывать необязательный `bindThread` Linear-плагина (§5.3). |

Изменение настроек перезагружает плагин. При остановке экземпляр прекращает брать новые операции, а начатые операции дожидаются результата или таймаута и фиксируют исход в своём хранилище. При запуске `live` начальная сверка §10 предшествует отправке накопленных операций.

## 3. Кого зеркалить

**Общие условия допуска.** Тред должен быть без родителя (`parentThreadId === null`) и в проекте, которому текущая карта `projectTeams`/`defaultTeamKey` назначает команду. Для существующей привязки и её outbox карта должна указывать на сохранённую команду Linear. Решённая роль из RPC `threadRole({ threadId })` (§5.2) должна иметь `role === "orchestrator"` или `base === "orchestrator"`. Другие роли не проходят проверку.

**Новая привязка.** Чистая `isMirrorCandidate(thread, role) → boolean` [new] в `src/eligibility.ts` проверяет общие условия и требует `deletedAt === null` и `archivedAt === null`. Это обязательное условие для R-1/R-2 и `link` с любыми флагами. Для автоматического создания дополнительно действует граница `mirror_since` (§10). При неизвестной роли создание откладывается, а `kv eligibility_retry:<threadId>` ставит тред на повторную проверку.

**Существующая привязка.** Сверка, изменение родителя, опрос и работники очередей проверяют общие условия. R-19 ставит каналы на паузу при подтверждённой потере роли или появлении родителя (`mirror-not-coordinator`) и при недоступном или неверном ответе RPC (`eligibility_retry:<threadId>`). Связь сохраняется. После восстановления допуска сначала применяется снимок §10, затем продолжаются актуальные операции. Если SDK подтвердил удаление и итоговый DTO недоступен, для обслуживания этой связи используются последние подтверждённые роль и отсутствие родителя. Ранее подтверждённая потеря допуска блокирует и закрытие. Таймаут или ошибка чтения сами по себе не подтверждают удаление.

**Обслуживание закрытия.** Архивация и удаление существующего допущенного зеркала запускают R-10/R-11 через событие или сверку. Для уже сохранённой фазы `closed` допуск сохраняется после перезапуска при тех же общих условиях. Он разрешает завершающие операции R-10/R-11, R-12 при восстановлении из архива, проверку задачи в Linear (R-15/R-16), опрос в течение 72 ч после закрытия и обработку уже сохранённых входящих записей с `rejected_closed` и служебным уведомлением (§8.2–§8.3). Срок опроса не ограничивает повторы завершающих операций и обработку уже сохранённых записей. Пока тред закрыт, обычные обновления заголовка, описания и ожидания не планируются, а обычные устаревшие операции не задерживают закрытие (§7.2).

Карта проектов и команд ограничивает все существующие связи, включая архивные, восстановление outbox и продолжение опроса. Явное исключение проекта или смена назначенной команды приостанавливает эти операции. `status` может показывать сохранённые связи как вне текущей области.

## 4. Хранилище

`bb.storage.database()`, миграции через `bb.storage.migrate(db, MIGRATIONS)`. Все времена хранятся в мс эпохи (`INTEGER`).

### 4.1. Общие правила

- Каждая запись в Linear проходит через `outbox` (§7.2). Прямых вызовов мутаций в обход outbox нет.
- Уникальные индексы — главная защита от дублей. Код полагается на `INSERT … ON CONFLICT DO NOTHING` и проверяет `changes`, а не на чтение перед записью.
- Задел этапа 2 (§11) и подзадач лежит в схеме колонками, которые MVP не заполняет: `mirrors.kind`, `mirrors.parent_mirror_id`, `mirrors.agent_session_id`.
- `live` использует рабочие таблицы SQLite. `dry-run` читает согласованный снимок рабочих таблиц и прогоняет те же правила и CLI на его копии в памяти. Фазы, дедупликация, курсоры, очередь, предупреждения и журнал решений симуляции записываются только в копию. При выходе из сухого прогона копия отбрасывается. Потребление реального бюджета запросов учитывается в обоих режимах (§9).

### 4.2. Таблицы

```sql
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
-- ключи: budget_snapshot, mirror_since, eligibility_retry:<thr>, warned:<code>, schema_rev
```

Журнал `transitions` чистится раз в сутки: остаются записи за последние 30 дней. Записи `outbox` со статусом `sent`/`superseded`/`dry_run` старше 14 дней удаляются. Записи `inbound_comments` и `bridge_comments` **не удаляются**, пока жива задача: на них держится защита от повторной доставки и эха.

## 5. Внешние контракты

### 5.1. SDK BB

| Что | Как используется |
|---|---|
| `bb.events.on("thread.created")` | Повод проверить кандидатство (R-1). |
| `bb.events.on("message.dispatched")` | Повод проверить кандидатство (R-1) и перечитать журнал треда (R-2a, §7.4). Текст постановки берётся из журнала. `message.dispatch` — хук, подписка моста только на событие доставки. |
| `bb.events.on("thread.active")` | R-2, R-5. |
| `bb.events.on("thread.idle")` | R-6, R-7. В событии есть `lastAssistantText`. |
| `bb.events.on("interaction.pending")` | R-8. |
| `bb.events.on("thread.failed")` | R-9. |
| `bb.events.on("thread.archived")`, `("thread.deleted")`, `("thread.unarchived")` | R-10, R-11, R-12. |
| `bb.events.on("experimental_thread.parentChanged")` | Повторная проверка кандидата (R-19). При отсутствии события в SDK проверку делает сверка. |
| `bb.sdk.threads.get`, `threads.list` | Сверка §10. Существующие связи читаются по ID, включая архивные треды. Обход новых кандидатов использует страницы списка и время создания треда по BB. |
| `bb.sdk.threads.events.list({ threadId, order: "desc", types: ["turn/completed"], limit: "1" })` | Последний завершённый ход (`seq`, `createdAt`, `data.status`, `data.error`) для различения периодов `idle` и восстановления после сбоя (§10). |
| `bb.sdk.threads.interactions.list({ threadId })` | Снимок незавершённых запросов для R-8/R-8a (§10). Адаптер принимает массив или `{ interactions: [...] }`, требует `id` и `kind`; записи со статусом `pending`, `resolving` или без статуса считаются открытыми. Сбой чтения или неверная форма дают `unknown`, а пустой массив означает отсутствие запросов. |
| `bb.sdk.threads.events.list({ threadId, afterSeq: "0", order: "asc", limit: "20", types: ["client/turn/requested"] })` | Постраничное чтение журнала треда для первой пользовательской постановки, включая пропущенные события `message.dispatched` (§7.4). |
| `bb.sdk.threads.output` | Последний ответ ассистента, если в момент R-7 нет `lastAssistantText` (после перезапуска). |
| `bb.sdk.threads.send({ threadId, input: [{ type: "text", text: message, mentions: [] }], mode: "queue-if-active" })` | Доставка комментариев владельца (§8.3). Так же отправляет сообщения оркестратор. |
| `bb.sdk.environments.get` | Ветка и вид окружения для описания (§7.4). |
| `bb.sdk.projects.get` | Имя проекта BB для описания. |
| `bb.sdk.plugins.callRpc` | Оркестратор `threadRole`; Linear-плагин `bindThread`/`threadIssue` (§5.2, §5.3). |
| `bb.server.experimental_appUrl` | База ссылки на тред (§2). |

Обработчики событий только ставят задачу в **последовательную очередь на тред** (`Map<threadId, Promise>`) и сразу возвращают управление. Сверка, изменения привязки и отправка обоих направлений также используют эту очередь. Внутри неё читается актуальное зеркало, собираются факты и вызывается `decide`.

### 5.2. Оркестратор (только RPC и CLI)

Чтение SQLite оркестратора запрещено (ADR-0058, ADR-0084, ADR-0086). Используется ровно два входа, оба закрыты адаптером `OrchestratorPort` [new] с подменой в тестах:

1. **Роль:** `bb.sdk.plugins.callRpc({ pluginId: "orchestrator", method: "threadRole", input: { threadId } })`, таймаут 5 с. Ответ проверяется не строгой схемой zod `{ role: string, source: string|null, base?: string }`. Ответ можно переиспользовать в пределах одной проверки §3.
2. **Активная работа:** `bb orchestrator status --coordinator <threadId> --json` через `execFile` (бинарник — `BB_CLI` или `bb` из `PATH`), таймаут 20 с, `maxBuffer` 4 МиБ. Ответ проверяется схемой `{ ok: true, delegations: [{status}], helpers: [{status}], releases: [{status}] }`, лишние поля разрешены. `activeWork = count(delegations ∪ helpers со статусом dispatching|running) + count(releases со статусом auditing|publishing)`. На базе без `--all` команда отдаёт только незавершённые записи координатора, но фильтр по статусам применяется всё равно.
3. Ошибка, таймаут, `ok:false` или ответ не по схеме дают `activeWork = unknown`. Для R-6/R-7 `unknown` значит «**не переводить** в `waiting»: решение откладывается до следующей сверки, а в `kv` один раз пишется предупреждение `warned:orchestrator-cli`. Ложная метка «ждёт меня» хуже опоздавшей.
4. Вызовы CLI ограничены: не больше 2 одновременных процессов на плагин и не больше одного вызова на тред за 10 с (результат держится в памяти 10 с).

### 5.3. Linear-плагин (необязательно)

Linear-плагин (`linear`, публикация `vburojevic/bb-plugin-linear`, проверено на `0.8.2`) публикует внутренние RPC без версий. Мост **ничего** не делает через них обязательно.

1. **Чип в шапке треда.** После подтверждённого создания или `link` при `bindLinearPlugin = true` мост вызывает `callRpc({ pluginId: "linear", method: "bindThread", input: { threadId, issueId } })`, таймаут 5 с, ответ `{ ok: boolean, message: string|null }`. При `unlink` вызов тот же с `issueId: null`. Первым передаётся UUID задачи. Если `ok:false` и в `message` есть признак незнакомого идентификатора, мост один раз повторяет вызов с `identifier` (`GH-123`). Результат пишется в `mirrors.bind_status`. Ошибка, отсутствие плагина или ответ не по схеме — это `bind_status = failed:<код>` и одно предупреждение на версию плагина (`warned:linear-rpc:<version>`). Синхронизация при этом продолжается.
2. **Настройки для `doctor`.** `bb plugin config linear --json` через CLI. Читается только объект `values` (секреты там отдаются как `{ set: boolean }`, значения не раскрываются). Проверки — §12.2.
3. Мост **не** пользуется `createIssue`, `comment`, `updateIssue`, `updateThreadWork` и прочими RPC Linear-плагина. Обоснование — в ADR-0088.

### 5.4. Linear GraphQL

Конечная точка `https://api.linear.app/graphql`, заголовок `Authorization: <apiKey>` (персональный ключ без `Bearer`). Используемые операции (поля проверены по схеме `0.8.2` Linear-плагина):

| Операция | Назначение |
|---|---|
| `viewer { id name }` | Владелец по умолчанию, проверка ключа. |
| `teams(filter: { key: { eq } }) { nodes { id key states { nodes { id name type position } } } }` | Команда и её workflow (§7.6). |
| `issueLabels(filter: { name: { eq } })`, `issueLabelCreate` | Метки `waitingLabelName`, `mirrorLabelName` (§7.6). |
| `issueCreate(input: { id, teamId, title, description, stateId, labelIds, assigneeId })` | Создание с клиентским `id` (§7.3). |
| `issueUpdate(id, input: { title?, description?, stateId?, addedLabelIds?, removedLabelIds? })` | Статус, метки, заголовок, описание с обновлённым управляемым блоком. Метки меняются через `addedLabelIds`/`removedLabelIds`. |
| `issue(id) { id identifier url title description team { id } state { id type } labels { nodes { id } } archivedAt trashed }` | Проверка после сбоя создания, сверка, разрешение задачи для `link` и свежее чтение перед записью статуса или описания (§7.2). |
| `issues(filter: { id: { in } }) { … }` | Пакетная сверка состояния (§8.2). |
| `comments(filter: { issue: { id: { in } }, createdAt: { gt, lte } }, orderBy: createdAt, first: 100, after: cursor) { nodes { id body createdAt user { id } botActor { id } externalUser { id } parent { id body } issue { id identifier } } pageInfo { hasNextPage endCursor } }` | Постраничный опрос комментариев в фиксированном окне (§8.2). |
| `commentCreate(input: { id, issueId, body, parentId? })` | Комментарий с клиентским `id` (§7.3). |
| `reactionCreate(input: { commentId, emoji })` | Подтверждение доставки (`ackReaction`). |

Вебхуки Linear в MVP не используются. Им нужен публичный HTTPS-адрес и администратор воркспейса; ссылки `bb connect` закрыты сессией, и бот Linear их не пройдёт. Опроса хватает при бюджете §9. Вебхуки — направление этапа 2 (§11).

## 6. Таблица переходов

### 6.1. Фазы

```
(нет) ──R-1/R-2──▶ creating ──R-3──▶ working ◀──R-5──── waiting
                                        │  ──R-7/R-8/R-9──▶  │
                                        ▼ R-10/R-11          ▼ R-10/R-11
                                      closed ──R-12──▶ working

  R-16 (задача пропала в Linear):  любая живая фаза ─▶ orphaned
  R-17 unlink (CLI):               любая фаза ─▶ unlinked
  R-18 link (CLI):                 нет/unlinked/orphaned ─▶ working (затем оценка R-7)
  R-19 проверка кандидата:         фаза сохраняется, синхронизация может быть на паузе
```

### 6.2. Правила

Столбец «Действия» перечисляет абстрактные действия `rules.ts` (`CreateIssue`, `SetState(type)`, `AddWaitingLabel`, `RemoveWaitingLabel`, `PostComment(kind, text)`, `SyncTitle`, `SyncDescription`, `Bind`, `Unbind`, `ScheduleCheck(at)`, `Warn(code)`, `SupersedePending`). Перевод записей Linear в операции outbox делает `IssueSink` (§7.2). `SetState(type)` планируется при `state_managed = 1`. При `state_managed = 0` действие отбрасывается с записью `skipped:state-unmanaged`. Работник повторно проверяет управление и делает свежее чтение перед каждой попыткой мутации (§7.2). Для уже существующей привязки применяется допуск обслуживания §3.

| № | Событие (и условие) | Фаза до → после | Действия |
|---|---|---|---|
| R-1 | `thread.created`, `message.dispatched` или сверка; зеркала нет; кандидат допущен к автосозданию (§3, §10); есть текст постановки (§7.4) | — → `creating` | `CreateIssue` (state = первый по `position` тип `started`, метки `mirrorLabelName`, при `assignToOwner` — назначение). Если текста постановки ещё нет (тред создан пустым), создание откладывается до первого `message.dispatched`/`thread.active`/сверки. |
| R-2 | `thread.active` или сверка подтверждает `active`; зеркала нет; кандидат допущен к автосозданию (§3, §10) | — → `creating` | Как R-1. При подтверждённо пустом журнале пользовательских постановок без известного события доставки или при первой пользовательской постановке без текста описание получает временную строку «постановка недоступна», а `first_brief` остаётся `NULL`. При неизвестном результате чтения журнала создание откладывается (§7.4). |
| R-2a | `message.dispatched` или сверка; открытое автозеркало с подтверждённой задачей и `first_brief IS NULL` (§7.4) | `working`/`waiting` → та же | Если журнал подтвердил текст первой пользовательской постановки, сохранить `first_brief` и поставить `SyncDescription` в той же транзакции. При подтверждённо пустом журнале пользовательских постановок, неизвестном результате чтения или первой пользовательской постановке без текста сохранить `NULL` для следующей проверки. |
| R-3 | Подтверждено создание задачи (ответ `issueCreate` или `issue(id)` в сверке) | `creating` → `working` | Записать `identifier`/`url` и `last_written_state_id` из входного `stateId` создания; `Bind`; применить актуальный снимок §10. |
| R-4 | Любое событие R-5…R-12 при фазе `creating` | `creating` | Запомнить период `idle` либо сбросить его при `active`. После R-3 применить сверку §10, включая актуальный список запросов. |
| R-5 | `thread.active` или сверка: тред `active`, открытых запросов нет | `waiting` → `working` | Очистить `last_idle_at` и `idle_turn_seq`; `RemoveWaitingLabel`; эпизод ожидания закрыт. |
| R-5a | `thread.active` или сверка: тред `active` | `working` → `working` | Очистить `last_idle_at` и `idle_turn_seq`. |
| R-6 | `thread.idle` или сверка обнаружила новый период `idle` (§10) | `working` → `working` | Запомнить `last_idle_at = now`, `idle_turn_seq` (если известен) и `lastAssistantText` (в памяти, после маскирования и усечения по §7.5); `ScheduleCheck(now + waitingDebounceSec)`. Повтор наблюдения того же периода сохраняет время начала. |
| R-7 | Срабатывает проверка R-6 или сверка: тред по `threads.get` `idle`, период `idle` актуален по §10, прошло ≥ `waitingDebounceSec`, `activeWork = 0` | `working` → `waiting` (`reason = idle`) | `AddWaitingLabel`; `waiting_episode += 1`; `PostComment(waiting, …)` (§7.5). При `activeWork > 0` остаться в `working`; при `unknown` остаться в `working` и повторить проверку при сверке. |
| R-7a | Тред `idle`, подтверждено отсутствие открытых запросов. При `reason = idle` сверка наблюдает новый период `idle` либо `activeWork > 0`. При `reason = failed` журнал BB подтверждает новый успешно завершённый после сбоя ход (§10). | `waiting` с `reason = idle\|failed` → `working` | Закрыть эпизод, `RemoveWaitingLabel`; при новом периоде (включая восстановление после сбоя) применить R-6 с новым сроком. R-7 дальше учитывает актуальную работу координатора. |
| R-8 | `interaction.pending` или сверка обнаружила открытый запрос (§10) | `working`/`waiting` → `waiting` (`reason = interaction`) | Из `working`: `AddWaitingLabel`, новый эпизод. Для каждого нового `interaction.id`: `PostComment(waiting, …)` с текстом вопроса (§7.5). Дебаунс и `activeWork` на это правило не влияют. |
| R-8a | Сверка подтвердила, что список открытых запросов пуст | `waiting` с `reason = interaction` → `working` | Закрыть эпизод, `RemoveWaitingLabel`, оценить текущий `active`/`idle`/`error` по R-5a/R-6/R-9. Пока снимок запросов `unknown`, сохранённое ожидание ответа остаётся. |
| R-9 | `thread.failed` или сверка подтвердила состояние `error` | `working`/`waiting` → `waiting` (`reason = failed`) | Как R-8, комментарий `failed` с усечённым `error`. Сохранить границу сбоя для R-7a (§10). Дедупликация комментария — по эпизоду. |
| R-10 | `thread.archived` или сверка подтвердила архивацию | любая живая → `closed` | `RemoveWaitingLabel`; `SetState(archivedStateType)`; `PostComment(closed, «тред архивирован»)`; сохранить `closed_at = now` и `closed_reason = archived`. |
| R-11 | `thread.deleted` или сверка подтвердила удаление | любая живая или `closed` с `closed_reason = archived` → `closed` | `RemoveWaitingLabel`; `SetState(canceled)`; `PostComment(closed, «тред удалён»)`; сохранить `closed_at = now` и `closed_reason = deleted`. |
| R-12 | `thread.unarchived` | `closed` с `closed_reason = archived` → `working` | Очистить `closed_at` и `closed_reason`; `SetState(started)` (с той же защитой от ручной смены); `PostComment(reopened)`; затем оценка §10. |
| R-13 | Сверка: `threads.get` показывает заголовок ≠ `synced_title` | живая → та же | `SyncTitle`. Отдельного события о переименовании в SDK нет, поэтому заголовок сверяется только таймером. |
| R-14 | Найден новый комментарий владельца или обрабатывается сохранённый `pending` (§8) | живая, `closed` → та же | Для открытого треда доставить по §8.3. Для закрытого сохранить `rejected_closed` и поставить один ответ в Linear. Фаза сохраняется. |
| R-15 | Опрос, сверка или чтение перед `SetState`: `state.id` задачи ≠ `last_written_state_id`, а запись моста не подтверждена (§7.2) | любая → та же | `state_managed = 0`; `Warn(state-taken-over)` один раз; ожидающие операции статуса становятся `superseded`. Метки и комментарии продолжают работать. `link --take-state` возвращает управление. |
| R-16 | Опрос, сверка или чтение перед записью статуса или описания подтвердили, что задача удалена, в корзине (`trashed`) или `issue(id)` отвечает «не найдено» | любая → `orphaned` | Остановить запись и опрос; `Warn(issue-gone)`. **Задача повторно не создаётся.** Выход только через `link`/`unlink`. |
| R-17 | CLI `unlink <thread>` | любая → `unlinked` | Сначала `SupersedePending` для прежней связи, затем `RemoveWaitingLabel` как завершающая операция для подтверждённой задачи. Смена фазы, отмена и добавление операции атомарны. Затем `Unbind`. Повторный `unlink` в фазе `unlinked` ничего не планирует. |
| R-18 | CLI `link <thread> <KEY-N>` с подтверждённым кандидатом §3 | `unlinked`/`orphaned`/нет → `working` (затем оценка §10) | §12.1: проверка задачи, `inbound_since = inbound_scanned_through = now`, `Bind`. Статус задачи при привязке сохраняется: `last_written_state_id = текущий`, `state_managed = 1`. |
| R-19 | Сверка, проверка перед отправкой или изменение родителя: определён допуск §3 | та же | Обновить `eligibility` и сохранить последнее подтверждённое решение. При `ineligible` поставить исходящий и входящий каналы на паузу и выдать `Warn(mirror-not-coordinator)`. При `unknown` поставить на паузу и запланировать повтор проверки. При возврате допуска снять активное предупреждение и обновить снимок §10 перед возобновлением каналов. |

Открытый запрос имеет приоритет над обычным `idle` и сбоем. При обработке `thread.active` и `thread.failed` нужно сначала проверить список запросов. Пока он неизвестен, сохраняется уже установленное ожидание запроса. `decide` возвращает действия в порядке строки. `IssueSink` кладёт операции одной задачи в outbox с возрастающим `id`, и работник выполняет их по порядку (§7.2). Переход R-10/R-11 и постановка операций закрытия фиксируются одной транзакцией.

### 6.3. Инварианты (проверяются тестами)

1. На один `thread_id` — не больше одного зеркала. На один `issue_id` — не больше одного живого (не `unlinked`) зеркала.
2. Для обычного `idle` и сбоя — не больше одного комментария каждого вида на эпизод ожидания. Для запросов BB единица дедупликации — `interaction.id` за всё время связи треда: два разных запроса дают два комментария даже в одном эпизоде.
3. Для допущенного зеркала метка «ждёт меня» соответствует фазе `waiting` после опустошения outbox. После явного `unlink` метка снимается завершающей операцией R-17.
4. Мост сохраняет ручную смену статуса, обнаруженную опросом, сверкой или свежим чтением перед мутацией (R-15, §7.2). Управление возвращает `link --take-state`.
5. Мост не создаёт задачу для треда, у которого есть зеркало в любой фазе, включая `unlinked` и `orphaned`.
6. Повторная обработка того же события или повторная сверка с теми же фактами не порождает новых операций outbox (идемпотентность по `dedupe_key`, §7.3).

## 7. Запись в Linear

### 7.1. Клиент

`LinearClient` [new] — `fetch` с таймаутом 15 с, один `POST` на запрос, без пакетирования мутаций. Он разбирает:

- HTTP 401/403 → ошибка `auth`, outbox останавливается целиком и `doctor` показывает `auth-failed`;
- HTTP 429 или GraphQL `extensions.code = RATELIMITED` → ошибка `ratelimited`, пауза до `X-RateLimit-Requests-Reset` (§9);
- GraphQL-ошибки валидации → `invalid` (без повторов);
- сеть, 5xx, таймаут → `transient` (повтор с отступом).

Заголовки `X-RateLimit-Requests-{Limit,Remaining,Reset}` и `X-RateLimit-Complexity-{Limit,Remaining,Reset}` после каждого ответа пишутся в снимок бюджета (§9). Значение `Reset` разбирается так же, как в `parseResetAt` Linear-плагина: мс, с или дельта по величине числа, а неразборчивое значение — `null`.

### 7.2. Outbox

- Каждое действие `IssueSink` превращает в одну строку `outbox` с `dedupe_key` (§7.3). `INSERT … ON CONFLICT(dedupe_key) DO NOTHING`: повтор действия ничего не добавляет.
- Работник outbox — один на плагин. Он берёт `pending` со сроком `next_attempt_at <= now` в порядке `id`, по задачам строго последовательно (следующая операция задачи ждёт завершения предыдущей), между задачами — до 2 одновременно.
- При `mode = dry-run` работник применяет операцию к проекции в памяти, переводит её в `dry_run` в копии очереди и пишет в лог `[dry-run] <op> <issue>`. Для симулированного `issue.create` сразу применяется R-3 с `identifier = "DRY-<номер строки outbox>"`. Симулированная задача читается из проекции. Для настоящей задачи проекция накладывает выполненные в симуляции изменения полей на результат чтения Linear. В сухом прогоне `Bind` и `Unbind` также только симулируются. При загрузке `live` сверка работает с последним сохранённым рабочим снимком (§4.1).
- Повторы: `transient` — экспоненциальный отступ 30 с, 1 мин, 2 мин, … до 30 мин, без предела попыток, пока операция актуальна для привязки. `invalid` → `failed` сразу. `auth` → строка остаётся `pending`, работник стоит до исправления ключа.
- Перед отправкой работник проверяет область проекта и команды, допуск §3 и совпадение `link_id` с текущей привязкой. Операции статуса, метки, заголовка и описания проверяются против текущей цели. Устаревшие обычные операции становятся `superseded`. Если операция метки, заголовка или описания потеряла ответ, сверка подтверждает фактическое значение либо ставит компенсирующую операцию с текущей целью.
- **Проверка `SetState` перед отправкой.** В очереди задачи, после проверки цели и допуска, работник проверяет `state_managed` и перед каждой попыткой `issueUpdate(stateId)` заново читает `issue(id)` из Linear. Снимок опроса или сверки для этого чтения не используется. При подтверждённом отсутствии задачи применяется R-16. При таймауте, ошибке или неполном ответе без `state.id` мутация не отправляется. Строка остаётся `pending`: для временного сбоя или неполного ответа применяется отступ, для `auth` и лимита — соответствующая пауза. После исправления причины вновь выполняется свежее чтение.
- Если свежий `state.id` отличается от `last_written_state_id`, транзакция применяет R-15 и отменяет ожидающие записи статуса, включая текущую. Совпадение с целью само по себе не подтверждает, что потерянный ответ скрывал успешную запись моста. Если свежий статус совпал с ожидаемым и уже равен цели, операция завершается без мутации. Иначе работник сразу вызывает `issueUpdate(stateId)`. Только подтверждённая мутация обновляет `last_written_state_id` вместе с завершением операции. Чтение и мутация в Linear — два запроса. Изменение, совершённое после чтения и до обработки мутации Linear, этот предохранитель обнаружить не может.
- **Обновление описания.** В outbox сохраняется целевой управляемый блок. В очереди задачи, после проверки цели и допуска, перед каждой попыткой `issueUpdate(description)` работник читает актуальный `issue(id).description` напрямую из Linear и заменяет в нём только управляемый блок по §7.4. Снимок сверки и результат предыдущей попытки для слияния не используются. Если целевой блок уже на месте, строка завершается без мутации. Если поле пришло с `null`, описание считается пустым. При подтверждённом отсутствии задачи применяется R-16. Таймаут, ошибка или неполный ответ без поля `description` оставляют операцию `pending` без мутации, с отступом для временного сбоя либо паузой по ключу или бюджету. Перед повтором выполняется новое чтение. Ручная правка между чтением и мутацией остаётся вне этой защиты: Linear принимает описание целиком отдельным запросом.
- **Продолжение закрытия.** После перехода в `closed` текущие операции R-10/R-11 и уведомления `rejected_closed` остаются допустимыми, в том числе при старте и после окончания 72 ч опроса. Перед отправкой выполняются общие проверки §3 и проверка актуальности операции. Незавершённые обновления заголовка, описания и выставление метки ожидания переводятся в `superseded` в транзакции закрытия, включая операции с отложенным повтором. Это освобождает очередь для закрытия и уведомлений.
- При R-17 сначала отменяются `pending` операции прежней связи и недоставленные входящие (`pending → superseded`, §8.3). Затем добавляется операция снятия метки с `terminal_cleanup = 1` для подтверждённой задачи или если создание уже отправлялось. Она адресована UUID старой задачи и проходит после `unlinked`, включая `link --force` на другую задачу. Для этой запрошенной владельцем очистки проверяются проект и команда. Если ту же задачу успели привязать заново, работник под очередью записи на эту задачу отменяет завершающую операцию и передаёт сверку метки новой связи.
- Если при `unlink` создание уже отправлялось, но его результат неизвестен, терминальная очистка сначала читает задачу по сохранённому UUID. При подтверждённом отсутствии очистка завершается без мутации, при наличии снимается только метка ожидания.

### 7.3. Идемпотентность и ключи

- **Поколение привязки.** Мост выделяет новый `link_id = randomUUID()` при R-1/R-2 и при каждой новой связи R-18, в том числе при повторном `link` той же задачи после `unlink`. UUID сохраняется в одной транзакции с привязкой и её операциями. Повторный запуск, сверка и `link` действующей связи (включая `--take-state`) сохраняют `link_id`. Событие или отложенная операция используют поколение, породившее их. В ключах ниже `<link>` — этот UUID. `phase_seq`, `write_seq` и номер эпизода по-прежнему монотонны на треде.
- **Создание задачи без дублей.** Мост генерирует `issue_id = randomUUID()` и **в одной транзакции** вставляет зеркало (`phase = creating`) и строку outbox `issue.create` с `input.id = issue_id`. Если ответ потерян (обрыв, перезапуск), повтор идёт с тем же `id`. Ошибка Linear «сущность с таким id уже существует» трактуется как успех и подтверждается чтением `issue(id)`. Перед повтором после перезапуска outbox сначала читает `issue(id)` и, если задача есть, сразу применяет R-3.
- **Комментарии без эха.** Мост генерирует `comment_id`, пишет `bridge_comments` (с `dedupe_key`) и outbox `comment.create` с `input.id = comment_id` в одной транзакции **до** отправки. Поэтому даже при потерянном ответе опрос (§8) узнает свой комментарий по id.
- Ключи событий с единственным эффектом:
  - `create:<thread>`;
  - `state:<link>:<type>:<phase_seq>`, где `phase_seq` — значение `mirrors.phase_seq` после перехода, породившего действие. Повторная обработка того же события фазу не меняет, поэтому `phase_seq` и ключ остаются прежними;
  - `comment:<link>:waiting:<episode>:idle`;
  - `comment:<link>:interaction:<interactionId>`;
  - `comment:<link>:failed:<episode>`;
  - `comment:<link>:closed:<closedReason>:<closedAt>`, `comment:<link>:reopened:<at>`;
  - `notice:<commentId>:<failed|rejected_closed>` и `notice:<link>:paused:<startedAt>`;
  - `reaction:<commentId>`.
- Изменяемые поля (`title`, блок `description`, метка ожидания) получают ключ `field:<link>:<field>:<write_seq>`. Ревизия растёт при постановке новой операции и сохраняется в одной транзакции с ней. При сравнении цели используются свежий снимок Linear (или подтверждённое значение после последней записи) и актуальные операции поля текущей привязки. Эквивалентная незавершённая операция переиспользуется; новая цель отменяет прежнюю `pending` этого поля. Если подтверждённое значение уже равно цели и нет неизвестного результата прежней записи, новая строка не нужна. Факт подтверждённой записи заменяет использованный снимок. Новый наблюдаемый дрейф после успешной записи получает новую ревизию, в том числе повторное ручное снятие метки в том же эпизоде. Так же обрабатываются возвраты заголовка и управляемого блока описания к прежним значениям. Терминальная очистка R-17 получает собственную ревизию и ключ `unlink-label:<link>:<write_seq>` старой привязки.

### 7.4. Задача: заголовок и описание

- **Заголовок** — `thread.title`, иначе `thread.titleFallback`, иначе «Тред-координатор <короткий id>». Длина ≤ 255 символов, при усечении в конце ставится `…`.
- **Описание** (Markdown) генерирует `format.ts`. Мост перезаписывает только блок между маркерами `<!-- bb-linear-bridge:start -->` и `<!-- bb-linear-bridge:end -->`. Если владелец дописал текст вне блока, текст сохраняется. Если маркеры удалены, блок дописывается в конец заново.

```markdown
<!-- bb-linear-bridge:start -->
**Тред BB:** [<заголовок треда>](<base>/projects/<projectId>/threads/<threadId>)
**Проект BB:** <имя проекта>
**Окружение:** <worktree | checkout | …>, ветка `<branchName>` (база `<baseBranch|defaultBranch>`)

> <первые briefMaxChars символов первой постановки, маскирование §7.5>

_Задачу ведёт bb-linear-bridge. Комментарий владельца уходит в тред; начни с `//`, чтобы не отправлять._
<!-- bb-linear-bridge:end -->
```

- Первая постановка определяется по журналу конкретного треда. Мост читает `threads.events.list({ threadId, afterSeq: "0", order: "asc", limit: "20", types: ["client/turn/requested"] })` и выбирает первое событие с `data.initiator === "user"`. Текст образуется склейкой в исходном порядке полей `text` элементов `data.input[]` с `type: "text"`. Если на странице нет пользовательской постановки, мост продолжает чтение с `afterSeq`, равным последнему `seq` страницы. `message.dispatched` служит сигналом перечитать журнал.
- История пользовательских постановок подтверждённо пуста после чтения журнала до конца без события `client/turn/requested` с `data.initiator === "user"`. Ошибка или обрыв чтения дают неизвестный результат, и создание откладывается до повторной проверки R-1/R-2 в сверке. Пустая история при R-1 также откладывает создание. Если событие доставки уже пришло, а история ещё пуста, нужно дождаться записи, в том числе при последующем R-2. R-2 может создать задачу с временной строкой «постановка недоступна» при подтверждённо пустой истории без известного события доставки либо при первой пользовательской постановке без текста. При создании `mirrors.first_brief` получает очищенный и усечённый фрагмент, если текст подтверждён, или `NULL` для временной строки.
- Пока у открытого автозеркала `first_brief IS NULL`, после подтверждения создания (R-3), на каждом `message.dispatched` и при сверке перечитывается журнал треда от начала. Доставка во время `creating` покрывается проверкой после R-3. Как только найден текст первой пользовательской постановки, R-2a сохраняет его и планирует замену временной строки в управляемом блоке, даже если ветка и заголовок прежние. После перезапуска `NULL` по-прежнему требует проверки. Сохранённый фрагмент используется при `sync --refresh-description` и сверке ветки. У вручную привязанного зеркала фрагмент определяется тем же правилом при обновлении описания.
- Ссылка: база `threadLinkBaseUrl` или `experimental_appUrl` без завершающего `/`. Без базы вместо ссылки пишется `` `bb thread show <threadId>` ``.
- Абсолютные пути окружения, имена машин и id хостов в описание **не** попадают.

### 7.5. Комментарии моста

Каждый комментарий начинается со строки-заголовка с эмодзи и кончается подписью `— bb-linear-bridge`.

| kind | Когда | Текст |
|---|---|---|
| `waiting` (`idle`) | R-7 | `⏳ **Ждёт тебя**: координатор остановился без активных делегаций.` Затем цитата последнего ответа ассистента (`lastAssistantText`, при отсутствии — `threads.output`), усечённая до `commentMaxChars − длина обвязки` по границе строки, с `…(усечено, полностью в треде)` и ссылкой на тред. |
| `waiting` (`interaction`) | R-8 | `❓ **Нужен ответ в BB**: <вид запроса>`. Затем заголовок или вопрос запроса, если в `PendingInteraction` есть текстовое поле (усечение до 1000 символов). Аргументы инструментов и команды запроса **не** выводятся. Ответ на запрос разрешения даётся только в BB. |
| `failed` | R-9 | `⚠️ **Тред упал**: <error, усечение до 1000>`. |
| `closed` | R-10/R-11 | `✅ Тред архивирован.` / `🗑️ Тред удалён.` |
| `reopened` | R-12 | `↩️ Тред возвращён из архива.` |
| `notice` | §8.4, R-14 для закрытого треда | Служебные уведомления (§8). |

При `stripCode=true` (по умолчанию) код из треда остаётся в BB. Мост заменяет блоки в обратных кавычках или тильдах, включая незакрытые, и инлайн-код на `[код — в треде]`. Закрывающее ограждение находится вне цитаты, имеет отступ не более трёх пробелов, состоит из того же символа и по длине не уступает открывающему. Секретное имя в инлайн-коде сохраняется как обычный текст, чтобы маскирование распознало значение рядом с ним. Имя проекта проходит ту же очистку.

**Маскирование секретов** (`redactSecrets` [new], детерминированное) выполняется до усечения и записи в outbox, включая заголовок, первую постановку, цитаты, запросы и ошибки. Перед каждой отправкой мост заново убирает код согласно `stripCode`, маскирует секреты и применяет текущие пределы длины к сохранённым текстам outbox. Та же последовательность применяется к `first_brief` при сборке описания. Правила маскирования применяются и к диагностике (§14).

1. В строке с заголовком `Authorization` (включая имя в кавычках) сопоставление имени выполняется без учёта регистра. После двоеточия заголовок маскируется до конца строки, а в поле JSON — до конца значения. Это закрывает значение целиком при любой схеме авторизации, в том числе `Bearer` и `Basic`. Следующая строка сохраняется.
2. В остальных фрагментах маскируются самостоятельные `Bearer <токен>` и значения `api-key`, `api_key`, `apiKey`, `X-API-Key` после `=` или `:`, независимо от регистра. Имена параметров могут быть в кавычках. Значение в кавычках закрывается целиком, некавыченное — до пробельного символа или разделителя параметров (запятой, точки с запятой, `&`). Сохраняются имя параметра и соседние поля.
3. Целиком маскируются токены `lin_api_[A-Za-z0-9_-]+`, `lin_oauth_[A-Za-z0-9_-]+`, `sk-[A-Za-z0-9_-]{16,}`, `gh[pousr]_[A-Za-z0-9]{20,}`, `xox[abposr]-[A-Za-z0-9-]+`, `AKIA[0-9A-Z]{16}` и многострочные блоки `-----BEGIN [A-Z ]*PRIVATE KEY-----…-----END [A-Z ]*PRIVATE KEY-----`. Совпадение заменяется на `[скрыто]`. Тесты покрывают каждый шаблон и границу усечения.

Маскирование выполняется по принципу best effort. Оно охватывает точное значение ключа моста, заголовки Authorization и Cookie (включая Proxy-Authorization и Set-Cookie), Bearer, перечисленные выше семейства токенов, `github_pat_`, `glpat-`, JWT, PEM-блоки, поля с секретными именами в присваиваниях, ENV, YAML, JSON и TOML. Поддерживаются вложенные поля, перенос JSON-значения на следующую строку, JSON с одним или двумя уровнями сериализации и YAML block scalar. Мост маскирует значения секретных флагов CLI после пробела или `=` и пароли в URI и аргументах `-u` и `--user`, включая пустое имя пользователя.

#### Известные ограничения

Основной барьер для секретов в коде — включённый по умолчанию `stripCode=true`. Следующие формы за пределами поддерживаемого маскирования могут остаться видимыми в обычном тексте.

| Форма | Известное ограничение |
|---|---|
| Значение после флага | Значение начинается с дефиса. |
| Значение без кавычек | `]` и другие символы, которые маскировщик принимает за разделители, входят в само значение. |
| YAML | Удвоенная одинарная кавычка `''` внутри значения и теги вроде `!!str`. |
| TOML | Многострочные строки `"""…"""` и `'''…'''`. |
| Цитата Markdown | Многострочные значения JSON и YAML с `>` в начале каждой строки. Например, значение поля Authorization на следующей строке или содержимое YAML block scalar. |
| `curl --user` | Пароль содержит запятую, как в `curl --user app:test,CANARY`. |

### 7.6. Команда, статусы и метки

- Команда — по ключу из `projectTeams`/`defaultTeamKey`, кэш `team_cache` на 1 час. `sync` и `doctor` сбрасывают кэш.
- Тип состояния → `stateId`: из `states` команды берётся состояние нужного `type` (`started`, `completed`, `canceled`) с наименьшим `position`. **Имена не используются.** Если нужного типа нет, это `Warn(no-state:<type>)` и действие `SetState` отбрасывается.
- Метки ищутся по точному имени сначала среди меток команды, затем среди меток воркспейса. Если не найдены, в `live` их создаёт `issueLabelCreate` (метка воркспейса без `teamId`, цвета: «ждёт меня» `#F2994A`, «координатор» `#5E6AD2`) через outbox `label.ensure`. В `dry-run` метки не создаются: `status` показывает «будет создана».
- «Ждёт меня» — **метка, а не статус workflow** (решение владельца 3, ADR-0088). В фазе `waiting` статус задачи остаётся `started`.

## 8. Комментарии Linear → тред

### 8.1. Кто владелец

Непустой `ownerUserId` задаёт владельца. При пустом значении мост получает `viewer.id` текущим ключом перед запуском входящего канала **при каждой загрузке**, в том числе после смены `apiKey`. Результат живёт в памяти экземпляра до 24 ч. Сам ключ и производные от него значения не используются для долговременного кэша. При истечении TTL или ошибке авторизации подтверждение теряет силу. Успешный `viewer` заново подтверждает владельца.

До подтверждения владельца опрос с классификацией и доставка стоят. Сохранённые `pending` остаются в очереди, курсор не продвигается. Ошибка или неполный ответ `viewer` дают `owner-unresolved` и повтор на следующей сверке по бюджету §9. После подтверждения каждый сохранённый `pending` проверяется по новому id. Если автор прежний, а владелец сменился, запись становится `skipped_author`. `doctor` проверяет `viewer` своим чтением (§12.2).

Комментарий доставляется, только если выполнено **всё** сразу:

1. `user.id === owner`, `botActor === null`, `externalUser === null`;
2. `comment.id` нет в `bridge_comments` (своё — `skipped_own`);
3. `createdAt > mirrors.inbound_since` (старое — `skipped_old`). Эта граница ставится при создании зеркала и при новой привязке. Курсор завершённых обходов хранится отдельно (§8.2);
4. тело после `trim()` не начинается с `forwardSkipPrefix` (`skipped_prefix`);
5. для привязки нет текущей паузы и `createdAt` не попадает ни в один сохранённый интервал паузы (§8.4, `paused`).

Чужие комментарии получают статус `skipped_author` и **не** доставляются. Правки уже доставленных комментариев (`updatedAt > createdAt`) не пересылаются повторно.

### 8.2. Опрос

- Каждые `pollIntervalSec` (с поправкой §9) опрашиваются допущенные подтверждённые задачи живых зеркал и зеркал `closed`, для которых с `closed_at` прошло меньше 72 ч. Для `closed` действует допуск обслуживания §3, в том числе при продолжении сохранённого обхода после рестарта. Симулированные задачи `DRY-n` не участвуют. Если незавершённого обхода нет, выбираются до 50 задач с наименьшим `inbound_scanned_through` (при равенстве по `thread_id`). Фиксируются состав пачки, `upper_at = now` и для каждого участника `lowerAt = max(inbound_since, inbound_scanned_through − 120 с)`. Общий `lower_at` — минимальный `lowerAt` в пачке. Нахлёст компенсирует небольшие задержки видимости и расхождения часов. Запрос читает `lower_at < createdAt ≤ upper_at`. При сохранении страницы для каждого комментария дополнительно действует собственная исключающая граница `lowerAt` его привязки.
- Страницы по 100 комментариев читаются с сохранённым `after_cursor`, обычно одним запросом за цикл, максимум пятью при наличии продолжения и бюджета. После каждой успешной страницы одной транзакцией сохраняются строки `inbound_comments` и следующий курсор. `ON CONFLICT DO NOTHING` сохраняет исходную запись независимо от нахлёста или правок комментария. Комментарии, прошедшие фильтр §8.1, сохраняются как `pending` с готовым текстом §8.3. Доставку запускает отдельный проход.
- На последней странице в той же транзакции `inbound_scanned_through` всех участников поднимается до `upper_at`, запись обхода удаляется. После исчерпания лимита страниц, перезапуска, сетевой ошибки или остановки по бюджету продолжается тот же обход с теми же границами и курсором. Если Linear отклонил курсор, тот же обход повторяется с первой страницы. Если участник сменил связь или выпал из области опроса, пачка аннулируется без продвижения отметок, а следующий обход формируется по текущим связям. Транзакция перед записью страницы проверяет актуальность пачки: устаревший ответ не продвигает курсор.
- Тем же циклом, не чаще раза в 5 минут, запрос `issues(filter: { id: { in } })` проверяет R-15/R-16 для допущенных подтверждённых задач. Запуск доставки сохранённых `pending` от получения страницы или запаса бюджета Linear не зависит.

### 8.3. Доставка

- Сообщение в тред:

```
[linear GH-123] Комментарий владельца в Linear:

<тело комментария как есть>
```

Если это ответ в ветке на комментарий моста, добавляется строка `(ответ на: «<первые 200 символов родительского комментария>»)`.

- Проход доставки запускается после первой сверки при старте, после записи страниц и по таймеру даже при пустом опросе либо паузе бюджета, если личность владельца подтверждена (§8.1). Он выбирает все сохранённые `pending` со сроком `next_attempt_at ≤ now`. Перед попыткой повторно проверяются `link_id`, допуск обслуживания §3, владелец, предохранитель §8.4 и открытость треда. Для снятой привязки запись становится `superseded`. Для закрытого треда одна транзакция фиксирует `rejected_closed` и ставит один `notice` на комментарий: «тред закрыт, сообщение не доставлено; верни тред из архива в BB». В этом случае `threads.send` и реакция не выполняются. Сохранённые `pending` обрабатываются этим правилом и по истечении окна опроса.
- В рабочем режиме транзакция атомарно захватывает запись (`pending → delivering`, `attempts += 1`), затем вызывается `threads.send` (§5.1). Ответ с `ok: true` и `delivery: "sent"` или `"queued"` даёт `delivered` и `delivered_at`. В той же транзакции при `ackReaction` ставится в outbox `reaction.create` (`👀`).
- Только подтверждённый отказ до помещения в очередь или отправки разрешает повтор. Адаптер признаёт отказ подтверждённым, когда вызов заведомо не ушёл в SDK либо SDK явно вернул результат с гарантией непринятия. Тогда запись возвращается в `pending` с `last_error` и сроком повтора через `pollIntervalSec`. Пятый такой отказ даёт `failed` и один `notice` на комментарий: «не удалось доставить в тред: <код>».
- Таймаут, разрыв соединения, неоднозначный ответ или непомеченное исключение после начала вызова дают `uncertain`. После перезапуска все оставшиеся `delivering` также становятся `uncertain`: вызов мог быть принят. Мост предупреждает в `status` и в журнале, реакцию не ставит и автоматически не отправляет этот id снова. Так обеспечивается доставка «не больше одного раза».
- В `dry-run` проход доставки ставит `dry_run` только в симуляции, пишет в лог идентификатор операции и не вызывает `threads.send`. В конечной фазе `message_text` очищается. Идентификатор записи остаётся для дедупликации.

### 8.4. Предохранитель от петли

Комментарии, которые агент пишет через Linear-плагин (`agentWrites = comment|full`), подписаны тем же пользователем, что и комментарии владельца. Отличить их по API нельзя (ADR-0088). Защита:

1. `doctor` предупреждает `linear-agent-writes`, если в Linear-плагине `agentWrites ≠ off` (§12.2).
2. Если за последние 10 минут в тред доставлено `inboundMaxPerWindow` комментариев, следующий получает статус `paused`. В той же транзакции для текущего `link_id` сохраняется интервал `[now, now + 30 мин)` в `inbound_pauses` и планируется один `notice`: «доставка приостановлена на 30 минут: слишком много комментариев подряд».
3. Комментарий получает конечный статус `paused`, если обработан во время текущей паузы **или** его Linear `createdAt` входит в любой сохранённый интервал `[started_at, ended_at)` этой привязки. Правило применяется при записи страницы и перед отправкой сохранённого `pending`. Оно действует и при первом чтении после истечения паузы, после перезапуска, отложенного опроса или ручного возобновления. Владелец может отправить новый комментарий. `sync --resume-inbound <thread>` сокращает текущий интервал до `ended_at = now`, сохраняя прошедшую часть и записи `paused`. Порог за последние 10 минут продолжает действовать.
4. Истёкший интервал можно удалить, когда завершённый обход привязки продвинул её нижнюю границу следующего обхода (§8.2) до `ended_at` или дальше, а сохранённых `pending` с `createdAt` внутри интервала уже нет. Незавершённая страница, истечение таймера и перезапуск не дают права на очистку. При снятии связи R-17 старый обход аннулируется, оставшиеся `pending` отменяются, и интервалы этой связи можно удалить.

## 9. Бюджет запросов Linear

- Предел Linear для персонального ключа — 2500 запросов и 3 000 000 очков сложности в час на пользователя. Он **общий** с Linear-плагином и любым другим клиентом того же пользователя.
- Мост ведёт свой счётчик запросов в скользящем часе (кольцевой буфер меток времени в памяти, снимок в `kv.budget_snapshot` раз в минуту) и последний снимок заголовков Linear.
- Режимы по порядку проверки:

| Условие | Поведение |
|---|---|
| 429/`RATELIMITED` | Всё (опрос и outbox) стоит до `Reset` (нет `Reset` — 15 мин). |
| `Requests-Remaining < 5 %` от `Limit` или свой счётчик ≥ `maxRequestsPerHour` | Опрос стоит. Outbox отправляет только `issue.create` и операции с меткой «ждёт меня», остальное ждёт. |
| `Remaining < 20 %` или свой счётчик ≥ 80 % `maxRequestsPerHour` | Интервал опроса ×4 (не больше 300 с). |
| иначе | Обычный интервал. |

- Оценка при обычной работе: опрос ~80 запросов в час (45 с), пакетная проверка статусов ~12 в час, записи — от единиц до десятков на активного координатора. Свежее чтение перед каждой попыткой записи статуса или описания и чтение `viewer` также расходуют бюджет. Потолок 600 в час — около четверти предела.
- `status` показывает: запросов за час, остаток по заголовкам, текущий режим и время до `Reset`.

## 10. Сверка (reconcile)

Запускается при загрузке плагина (через 10 с после старта), каждые `reconcileIntervalSec` и командой `sync`. Повторный запуск с теми же фактами соблюдает инвариант 6.

**Граница автосоздания.** При первой загрузке в `live`, перед подпиской на события и первой сверкой, мост один раз сохраняет `kv.mirror_since = now` в рабочую SQLite. Автосоздание через события, сверку или `sync <thread>` требует подтверждённого `thread.createdAt >= mirror_since`. Более поздняя активность старого треда не сдвигает его время создания. При отсутствии достоверного времени решение откладывается до чтения DTO. Перезапуск, пауза `off`, смена карты проектов и переходы между режимами сохраняют рабочую границу. `dry-run` использует границу из копии состояния или собственное время запуска при её отсутствии. Ручной `link` и обслуживание существующих зеркал проверяются по §3 без этой даты.

1. **Допуск и незавершённые создания.** Отфильтровать существующие зеркала по проекту и команде, применить R-19. Для допущенного `creating` с уже отправлявшейся операцией `issue.create` прочитать `issue(id)`: задача есть → R-3, отсутствует → оставить в outbox.
2. **Пропущенные координаторы.** Каждый старт начинает полный постраничный обход `threads.list` по зеркалируемым проектам. При обработке страниц проверяются граница `mirror_since` и кандидатство §3. У полного обхода нет отсечения по `updatedAt`. Обычные обходы между полными проверяют треды, обновлённые за 7 дней. Если с начала последнего завершённого полного обхода прошло 7 дней, очередной обход снова полный.
   - В одном проходе сверки обрабатывается до 20 новых кандидатов. Текущая страница и позиция сохраняются в памяти между проходами. По достижении лимита следующий проход продолжает с непрочитанной записи. При ошибке страницы повторяется та же страница. Полный обход завершён после последней страницы каждого проекта. Перезапуск начинает его заново, а запись `mirrors` позволяет пропустить уже подтверждённые и ожидающие создания связи. Начальная сверка выполняет один ограниченный проход обнаружения и допускает продолжение работы outbox, пока следующие проходы обходят оставшиеся страницы.
   - Рассматривать кандидатов без зеркала в любой фазе. Переоценивать `kv eligibility_retry:*` по области, дате создания и текущему DTO без семидневного отсечения. Для допущенных кандидатов прочитать первую постановку (§7.4), применить R-1 или R-2 при подтверждённом `active`. `sync <thread>` применяет те же условия к указанному треду и сохраняет позицию общего обхода.
Для ранее допущенного сохранённого зеркала текущая карта проекта и последний подтверждённый допуск обязательны: R-11 также подтверждают два последовательных результата `threads.get` с HTTP 404 и кодом `thread_not_found` от сервера с интервалом не менее 60 с (счётчик и время первого ответа в `kv`); иной результат прерывает последовательность, а сеть, таймаут, 5xx и другие коды оставляют факт удаления неизвестным.

3. **Факты BB для допущенных зеркал.** Получить `threads.get` для `working`/`waiting`/`closed`. Архивация и удаление имеют приоритет (R-10/R-11). Для возвращённого треда сначала R-12. Если тред остаётся закрытым, применить только обслуживание §3, сохранив актуальные операции закрытия в outbox. Для открытого треда прочитать `threads.interactions.list` (§5.1). В каждом подтверждённом запросе восстановить R-8 по `interaction.id`, в порядке id. При непустом списке запросов сохранять `waiting` независимо от `active` и активной работы. При подтверждённом пустом списке применить R-8a, затем обычные правила жизненного цикла. Если список неизвестен, повторить чтение в следующем проходе, а установленное ожидание запроса сохранить.
4. **Наблюдаемый период `idle` и восстановление после сбоя.** R-5/R-5a очищают время и seq периода. При `active` с открытым запросом очищаются те же поля без смены фазы. При `idle` сверка читает последний `turn/completed` (§5.1). Новый период начинается, когда время начала отсутствует или обнаружен другой `seq`. Для фазы `working` при первой сверке после загрузки без подтверждения старого периода (например, если сохранено время без seq) дебаунс начинается заново. Дальнейшие сверки того же наблюдаемого периода сохраняют время. Событие `thread.idle` после `active` также начинает новый период. Таймер R-7 учитывает только текущий период, поэтому прежний таймер не выставит метку раньше нового срока. Для уже ожидающего по `idle` применить R-7a при подтверждённом новом завершённом ходе или активной работе.
   - Если тред `error` и запросов нет, применить R-9 (`failedTurn`/`runtime.failure`, если есть). При входе в ожидание по сбою сохранить `failed_at` (время сбоя BB, если известно, иначе время первого подтверждённого наблюдения сбоя) и `failed_turn_seq` (seq последнего `turn/completed` на момент сбоя, если известен). Повторное наблюдение того же сбоя сохраняет границу.
   - Для `waiting(reason = failed)` сверка `idle` с подтверждённо пустым списком запросов применяет R-7a, если последний `turn/completed` успешен (`data.status = completed`, без `data.error`) и его `seq > failed_turn_seq`. Если граница seq неизвестна, доказательством служит `createdAt > failed_at` успешного завершения. Пропущенный `active` не мешает восстановлению. Старый, неуспешный или неизвестный ход оставляет ожидание сбоя. После R-7a тред снова `working`, метка снимается. Когда истечёт новый дебаунс, R-7 выставит её только при `activeWork = 0` и добавит один комментарий обычного ожидания.
5. **Проекция Linear.** Для открытых зеркал сверить заголовок (R-13), блок описания при смене ветки и фактическую метку по §7.3. Для открытых автозеркал с `first_brief IS NULL` перечитать историю и применить R-2a, в том числе при первой сверке после R-3. Метка, снятая владельцем вручную в фазе `waiting`, возвращается при каждом обнаруженном расхождении. Смена статуса и исчезновение задачи обрабатываются по R-15/R-16.
6. **Возобновление входящего канала.** При старте зафиксировать неопределённые исходы `delivering`. После подтверждения владельца (§8.1) запустить проход сохранённых `pending` (§8.3) и продолжить незавершённый обход Linear по §8.2.

## 11. Этап 2: Linear Agents API (направление, не MVP)

Linear позволяет установить приложение-агент (OAuth с `actor=app`, области `app:assignable`/`app:mentionable`). Такое приложение получает **сессии агента** (`AgentSession`) на задачах, пишет в них активности (`thought`, `action`, `elicitation`, `response`, `error`), а Linear сам показывает состояние сессии (`pending`, `active`, `awaitingInput`, `error`, `complete`). Сообщения пользователя приходят вебхуком `AgentSessionEvent` (`created`, `prompted`).

Архитектура MVP оставляет для этого место, и этап 2 не требует переписывать ядро:

- `rules.ts` порождает **абстрактные** действия. На этапе 2 появляется вторая реализация `IssueSink` — `AgentSessionSink` [new, этап 2]. Она переводит `AddWaitingLabel` + `PostComment(waiting)` в активность `elicitation` (Linear сам выставит `awaitingInput`), `RemoveWaitingLabel` — в `thought`/`action`, `closed` — в `response`, `failed` — в `error`. Выбор приёмника — настройка `sink` [new, этап 2] (`mirror`/`agent-session`/`both`).
- Входящий канал — интерфейс `InboundSource` [new]: MVP — `CommentPoller`, этап 2 — `AgentWebhookSource` (нужны `webhookUrl` с публичным HTTPS и проверка подписи `Linear-Signature`). Фильтр авторов §8.1 и `inbound_comments` общие. Для `prompted` используется id активности вместо id комментария.
- В схеме уже есть `mirrors.agent_session_id`. Подзадачи (решение владельца 2) — `mirrors.kind = 'delegation'` и `parent_mirror_id`. Правило создания для них в MVP **запрещено** проверкой `kind = 'coordinator'` в `decide`.
- Секреты OAuth-приложения на этапе 2 — новые секретные ключи настроек. `apiKey` остаётся для чтения.

## 12. CLI

`bb.cli.register` — команда `bb linear-bridge`. Все подкоманды поддерживают `--json` (`{ ok: true, … }` или `{ ok: false, error: { code, message, hint } }`). Без `--json` вывод краткий, по-русски. Код выхода 0/1. В режиме `off` доступны `status` и `doctor`, команды синхронизации и привязки возвращают `mode-off`.

| Команда | Что делает |
|---|---|
| `status [--json]` | Режим, граница автосоздания `mirror_since` (§10), бюджет (§9), количество зеркал по фазам, список зеркал (`identifier`, фаза, ожидание с какого времени, `eligibility`, `state_managed`, `bind_status`), очередь outbox (`pending`/`failed`), число входящих `pending`/`uncertain`, последние 10 записей `transitions`. В сухом прогоне показывает проекцию симуляции. Никаких сетевых запросов. |
| `doctor [--json]` | Проверки §12.2. Делает только чтения: ни одной мутации в Linear и BB. |
| `sync [<thread>] [--refresh-description] [--resume-inbound <thread>] [--json]` | Внеочередная сверка §10 (вся или одного треда) и один цикл опроса. `--refresh-description` пересобирает блок описания. `--resume-inbound` снимает паузу §8.4. |
| `link <thread> <KEY-N> [--take-state] [--force] [--json]` | §12.1. |
| `unlink <thread> [--json]` | R-17. Задачу в Linear не трогает, кроме снятия метки «ждёт меня». |

### 12.1. `link`

1. Проверить тред по §3. Подтверждённое несоответствие → `not-coordinator` для роли или родителя, `project-out-of-scope` для области проекта; неподтверждённая роль → `eligibility-unknown`. Те же проверки действуют с любыми флагами. Уже существующее зеркало при потере допуска приостанавливается по R-19.
2. Разрешить `KEY-N` через `issue(id: "KEY-N")`, прочитать команду задачи. Отсутствие треда или задачи → `not-found`. Команда задачи должна совпадать с настроенной для проекта, иначе `team-mismatch`.
3. Задача уже привязана к другому зеркалу, кроме `unlinked` → `issue-taken` независимо от `--force`. Тред уже связан с другой задачей в живой фазе → `already-linked`, если не указан `--force`. После успешных проверок `--force` применяет R-17 к старой связи и R-18 к новой. Значения `waiting_episode`, `phase_seq` и `write_seq` сохраняют монотонность на треде.
4. Для новой привязки R-18 сохраняет `link_origin = manual`, UUID задачи, новый `link_id`, границы комментариев и текущий `stateId`. Затем `Bind` и оценка §10. Для той же действующей связи обычный `link` идемпотентен. `link --take-state` принимает наблюдаемый `stateId` как `last_written_state_id` и ставит `state_managed = 1`, сохраняя `link_id`, курсор, фазу и историю доставки. Старые операции статуса отменяются, а следующее событие со `SetState` снова может менять статус задачи после проверки §7.2.

### 12.2. `doctor`

| Код | Уровень | Проверка |
|---|---|---|
| `api-key-missing` / `auth-failed` | ошибка | Ключ задан, `viewer` отвечает. |
| `team-not-found:<KEY>` | ошибка | Команды из `defaultTeamKey`/`projectTeams` существуют. |
| `project-teams-parse:<pair>` | ошибка | Неразборчивая пара `projectTeams`. |
| `no-state:<type>` | ошибка | В workflow команды есть типы `started`, `completed`, `canceled`. |
| `label-missing:<name>` | инфо | Метки нет, в `live` она будет создана. |
| `owner-unresolved` | ошибка | Указанный `ownerUserId` не найден или при его отсутствии свежий `viewer.id` не подтверждён. |
| `link-base-missing` | инфо | Нет ни `threadLinkBaseUrl`, ни `experimental_appUrl`. |
| `orchestrator-rpc` / `orchestrator-cli` | ошибка | `threadRole` и `bb orchestrator status --json` отвечают по схеме §5.2. |
| `linear-plugin-thread-moves` | предупреждение | `values.threadMovesStatus === true` в Linear-плагине: два писателя статуса. |
| `linear-plugin-pr-transitions` | предупреждение | `values.prTransitions === true`: то же. |
| `linear-plugin-spawn-moves` | инфо | `values.spawnMovesStatus === true`: действует только для тредов, запущенных из задачи Linear, и с мостом не пересекается. Показывается для полноты. |
| `linear-plugin-link-back` | инфо | `values.linkBackComment === true`: лишние комментарии при старте треда. |
| `linear-agent-writes` | предупреждение | `values.agentWrites !== "off"`: комментарии агентов неотличимы от владельца (§8.4). |
| `linear-plugin-absent` | инфо | Linear-плагин не установлен: чипа в шапке треда не будет, мост работает. |
| `linear-rpc-bind` | предупреждение | Последний `bindThread` или проба `threadIssue` на одном зеркале завершились ошибкой или ответом не по схеме. |
| `mode-dry-run` / `mode-off` | инфо | Текущий режим. |
| `outbox-failed:<n>` | предупреждение | Есть операции `failed`. |
| `mirror-not-coordinator:<thread>`, `issue-gone:<thread>`, `state-taken-over:<thread>` | предупреждение | Накопленные предупреждения сверки. |
| `budget-low` | предупреждение | Режим бюджета не «обычный». |

## 13. Вид «висит на мне» в Linear (инструкция для README)

Мост не создаёт видов в Linear: это настройка рабочего места владельца. README описывает два шага:

1. Linear → **Views** → **New view** → фильтр `Labels includes «bb: ждёт меня»` (при желании `Assignee is me`). Сохранить как «BB: ждёт меня» и добавить в избранное.
2. Второй вид «BB: координаторы» — `Labels includes «bb: координатор»`, группировка по статусу: все зеркала.

Если метки переименованы через `waitingLabelName`/`mirrorLabelName`, в фильтрах используются новые имена.

## 14. Безопасность

- `apiKey` хранится как секретная настройка. `LinearClient` исключает заголовки запроса из диагностики, применяет маскирование §7.5 к полным заголовкам в тексте ошибок и убирает точное значение текущего ключа перед усечением. В лог, CLI, RPC, историю операций и тексты Linear попадают только очищенные данные.
- По умолчанию `stripCode` убирает код из текстов перед отправкой в Linear, затем применяется маскирование поддерживаемых форм (§7.5). Аргументы запросов разрешений (`interaction.pending`) в Linear не уходят.
- Входящий канал доставляет в тред только комментарии владельца (§8.1). Тело доставляется как есть, но с префиксом `[linear GH-N]`: агент видит, откуда пришло сообщение. Мост не исполняет команды из комментариев.
- Документы, код, тесты и коммиты не содержат абсолютных путей машины, имён хостов, адресов почты, реальных id BB и Linear (Zero-Leak репозитория).

## 15. Ошибки и журнал

`bb.log.info/warn/error` с префиксом `linear-bridge:`. Каждое решение `decide` пишется в `transitions`. Повторяющиеся предупреждения одного кода выводятся в лог не чаще раза в час (`kv warned:<code>` хранит время). Падение обработчика события не роняет плагин: исключение ловится в очереди треда, логируется, а пропущенное событие догоняет сверка §10.

## 16. Матрица проверок

| Раздел | Что проверяется | Где |
|---|---|---|
| §3 | Кандидатство по роли, родителю, проекту; отложенное решение при сбое RPC | `tests/eligibility.test.ts` |
| §6 | Каждая строка R-1…R-19 (включая R-2a/R-5a/R-7a/R-8a) и инварианты §6.3 | `tests/rules.test.ts` (табличные тесты на чистой `decide`) |
| §7.2–7.3 | Outbox: порядок, повторы, `superseded`, `dry-run`, идемпотентное создание и комментарии с клиентским id | `tests/outbox.test.ts` с моком GraphQL |
| §7.4–7.5 | Формат описания, сохранение текста вне маркеров, усечение, маскирование | `tests/format.test.ts` |
| §8 | Фильтр авторов, эхо, граница привязки, курсор обхода, сохранённые попытки, префикс, пауза, доставка «не больше одного раза» | `tests/inbound.test.ts` |
| §9 | Режимы бюджета, 429 | `tests/budget.test.ts` |
| §10 | Идемпотентность сверки, догон пропущенных событий, отсутствие дублей после «перезапуска» | `tests/reconcile.test.ts` |
| §12 | `status`/`doctor`/`sync`/`link`/`unlink`, JSON-ответы, `doctor` без мутаций | `tests/cli.test.ts` |
| Всё вместе | Ручной smoke на живом воркспейсе | Договор приёмки BBAD-21, раздел S |

## Новые сущности

Плагин `bb-plugin-linear-bridge` (id `linear-bridge`) и все его файлы из §1. Настройки §2. Таблицы `mirrors`, `bridge_comments`, `inbound_comments`, `inbound_pauses`, `comment_scan`, `outbox`, `team_cache`, `transitions`, `kv` (§4). Функции и типы `isMirrorCandidate`, `decide`, `IssueSink`, `MirrorIssueSink`, `OrchestratorPort`, `LinearClient`, `redactSecrets`, `InboundSource`, `CommentPoller` (§3–§11). Команда `bb linear-bridge` с подкомандами §12. На этапе 2 — `AgentSessionSink`, `AgentWebhookSource`, настройка `sink`. Метки Linear `bb: ждёт меня`, `bb: координатор` (создаются в воркспейсе при первом запуске в `live`).

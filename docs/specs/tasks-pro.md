---
title: Tasks Pro — расширенный просмотр задач bb
status: approved
owner: coordinator
date: 2026-11-06
updated: 2026-12-18
tags: [bb, plugins, tasks, explorer]
---

# Tasks Pro — расширенный просмотр задач bb

## 1. Запрос владельца

Во встроенном плагине `tasks` нет нормальной сортировки по статусам, датам
(создания/изменения/завершения), проектам, и нет нормального поиска. Нужны
классические фильтры задачника и кастомный плагин, который это даёт.

Решения владельца (2026-11-06): первая версия — **только просмотр** (без
мутаций); виды — **таблица с группировкой + канбан**.

Обновление решения (2026-12-18,
[ADR-0086](../adr/0086-tasks-pro-rpc-enrichment-without-direct-sqlite.md)):
**полный отказ от прямого чтения SQLite** базы плагина `tasks`
(`<dataDir>/plugins/tasks/data.db`) и **удаление `better-sqlite3`** из
`bb-plugin-tasks-pro`. Открытие чужой WAL-БД отдельной нативной копией
`sqlite3.c` внутри процесса `bb-server` снимает POSIX `fcntl`-блокировки
процесса с `data.db` и `data.db-shm` при закрытии соединения и создаёт риск
падения сервера по `SIGBUS` (SQLite «How To Corrupt An SQLite Database File»
§§2.2–2.3, [ADR-0084](../adr/0084-orchestrator-tasks-status-via-rpc.md)).
Производные поля (`completedAt`, `lastStatusChangeAt`, `commentCount`,
`threadCount`, `activeThreads` и `attachmentCount` подзадач) добываются
**инкрементальным RPC-обогащением** через публичные read-only методы builtin
`tasks` с персистентным кэшем в `bb.storage.kv`.

## 2. Поведение

Плагин `tasks-pro`, пакет `bb-plugin-tasks-pro`, живёт в
`plugins/bb-plugin-tasks-pro` репозитория bb-addons. Регистрирует свою
навигационную панель (`app.slots.navPanel`, обязательные `id:"explorer"`,
`title:"Tasks Pro"`, `path:"explorer"`, `icon` `ListFilter` или аналог) —
отдельный экран рядом с родным «Tasks». Родной плагин не трогаем: его доска, CLI `bb tasks` и dispatch
продолжают работать, данные общие.

Экран:

- **Тулбар**: поисковое поле; мультиселекты проектов, папок, статусов,
  приоритетов, лейблов; фильтры по датам; переключатель видов
  «Таблица / Канбан»; селектор сохранённых видов; счётчик «показано X из Y».
- **Таблица**: сортируемые колонки (клик по заголовку — направление,
  Shift+клик — добавление ключа); строки сгруппированы по выбранному ключу с
  сворачиваемыми секциями и счётчиками. Колонки: key, title, project, status,
  priority, labels, due, created, updated, completed, threads, attachments.
- **Канбан**: колонки по статусам в порядке workflow; карточка = key, title,
  project chip, priority, due, badges тредов/вложений. Без drag-and-drop
  (просмотр).
- **Клик по задаче** — read-only drawer справа: все поля задачи, лейблы,
  комментарии, прикреплённые треды (клик → `navigate.toThread`), сабтаски,
  PR-ссылки. Кнопка «Open in Tasks» ведёт в родную панель tasks.
  `experimental_useAppPanel().openTab` открывает только табы своего плагина —
  рабочий механизм: активация `navPanel` через навигационные actions
  (`experimental_useSidebarNavigation().actions.activate("tasks/<panelId>")`)
  либо обычная ссылка на роут панели; точный panelId и механизм исполнитель
  сверяет с SDK/хостом.
- **Сохранённые виды**: именованные наборы {filters, sort, group, search,
  view}, хранятся в storage плагина, применяются из селектора. Пресеты по
  умолчанию: «Просроченные», «В работе», «Сделано за неделю», «Все без
  срока».

Обновление данных: при монтировании, по фокусу окна и ручной кнопкой
refresh; если SDK даёт realtime/invalidation по тегам RPC tasks — использовать
его вместо поллинга.

## 3. Устройство и ограничения

### Источник данных — RPC builtin-плагина `tasks`

Вызов из нашего backend: `bb.sdk.plugins.callRpc({ pluginId: "tasks", method,
input, outputSchema })`. Каждый вызов оборачиваем: tasks выключен/удалён →
панель показывает понятный empty-state, а не падает. `callRpc` отваливается
по 75 с — запросы батчим (один `listAllTasks` + один `listTaskCardMeta` + один
`labelsByProject` на каталог) и кешируем каталог с TTL, а не дёргаем на каждый
клик фильтра.

Схемы вытащены из `bb-app@0.48.1`
`server/dist/builtin-plugins/tasks/dist/server.js` — контракт под этой
версией; исполнитель объявляет zod-схемы сам (они нужны `callRpc` как
`outputSchema`) и при расхождении чинит их, а не логику.

| method | input | output |
|---|---|---|
| `listAllTasks` | `{projectId?, statuses?, priorities?, labelIds?, activeOnly?, parentTaskId?, search?, sort?}` | `{tasks: Task[]}` — без пагинации, для видов «весь проект/фильтр» |
| `listProjects` | `{folderId?}` | `{projects: Project[]}` |
| `listFolders` | `null` | `{folders: Folder[]}` |
| `labelsByProject` | `{keys: projectId[]}` (1–500) | `Record<projectId, Label[]>` |
| `getTask` | `{taskId}` | `{task: Task \| null}` |
| `getTaskByKey` | `{taskKey}` | `{task: Task \| null}` |
| `listComments` | `{taskId}` | `{comments: Comment[]}` |
| `listTaskThreads` | `{taskId}` | `{taskThreads: TaskThread[]}` |
| `listTaskCardMeta` | `{projectId?}` | `{cards: [{taskId, attachmentCount, activeThreads[]}]}` — только задачи верхнего уровня (`parentTaskId === null`) |
| `listTaskPullRequests` | `{taskId}` | `{pullRequests: PR[], unavailableThreadIds}` |
| `listAttachments` | `{taskId}` | `{attachments: [{id, ...}]}` — вложения уровня задачи (вложения комментариев исключены; используется только для подзадач `parentTaskId !== null`) |

```ts
// Task.status: "backlog"|"todo"|"in_progress"|"in_review"|"done"|"canceled"
// Task.priority: "urgent"|"high"|"medium"|"low"|"none"
Task  = { id, projectId, number, key, title, description, status, priority,
          dueDate: string|null /* YYYY-MM-DD */, parentTaskId: string|null,
          position: number, createdAt: ISO, updatedAt: ISO, labelIds: string[] }
Project = { id, name, prefix, nextTaskNumber, color, folderId: string|null,
            linkedBbProjectId: string|null, createdAt: ISO }
Folder  = { id, name, parentFolderId: string|null, createdAt: ISO }
Label   = { id, projectId, name, color }
Comment = { id, taskId, kind: "user"|"agent"|"system", authorName,
            presetName|null, threadId|null, body, notifiedCount, createdAt }
TaskThread = { id, taskId, threadId, presetName, title,
               liveStatus: "starting"|"working"|"idle"|"completed"|"failed",
               attachedAt, updatedAt }
```

В `src/tasks-contract.ts` объявляется не-strict Zod-схема
`listAttachmentsOutput` [new]:

```ts
export const listAttachmentsOutput = z.object({
  attachments: z.array(z.object({ id: z.string() })),
});
```

### Инкрементальное RPC-обогащение и кэш `bb.storage.kv` (ADR-0086)

#### Запрет SQLite-драйверов и прямого доступа к базе `tasks`

- Пакет `plugins/bb-plugin-tasks-pro` **не объявляет и не импортирует**
  `better-sqlite3`, `@types/better-sqlite3`, `node:sqlite`, `DatabaseSync`,
  не обращается к `bb.server.experimental_dataDir` и не открывает
  `plugins/tasks/data.db` (и никакие другие файлы БД на диске).
- Запрет фиксируется статическим регрессионным тестом: ни один файл из
  `plugins/bb-plugin-tasks-pro/{server.ts,app.tsx,src/**/*.ts,src/**/*.tsx,package.json}`
  (исключая сам файл статического теста) не содержит подстрок
  `better-sqlite3`, `node:sqlite`, `DatabaseSync`, `experimental_dataDir` или
  `plugins/tasks/data.db`.

#### Чистые функции обогащения (`src/enrich.ts`)

В `src/enrich.ts` сохраняются `parseStatusTarget`, `isCompletionBody` и тип
`TaskEnrichment` (`completedAt`, `lastStatusChangeAt`, `commentCount`,
`threadCount`, `activeThreads`, `attachmentCount`); удаляются импорт
`better-sqlite3`, SQL-строки и `readEnrichment`. Вместо чтения БД вводятся
чистые детерминированные функции:

- `deriveCommentEnrichment(comments)` [new] — принимает список комментариев
  (`body`, `createdAt`) и возвращает `{ completedAt, lastStatusChangeAt,
  commentCount }`:
  - `commentCount = comments.length`;
  - `lastStatusChangeAt` — максимальный (лексикографически по ISO-строке
    `createdAt`) среди комментариев с `body.startsWith("Status changed to ")`,
    либо `null`, если таких комментариев нет;
  - `completedAt` — максимальный `createdAt` среди комментариев с
    `isCompletionBody(body)` (`"Status changed to Done"` /
    `"Status changed to Canceled"`), либо `null`, если таких нет.
- `deriveThreadEnrichment(taskThreads)` [new] — фильтрует записи с валидным
  `liveStatus ∈ {"starting", "working", "idle", "completed", "failed"}`,
  сортирует детерминированно по `attachedAt DESC, id DESC` (покодовое
  сравнение строк), возвращает:
  - `threadCount` — общее число валидных тредов;
  - `activeThreads` — подмножество валидных тредов с
    `liveStatus ∈ {"starting", "working"}` в том же порядке.
- `attachmentCount`:
  - для задач верхнего уровня (`task.parentTaskId === null`) берётся из
    пакетного `cardMeta.get(task.id)?.attachmentCount ?? 0` (**0 лишних RPC**);
  - для подзадач (`task.parentTaskId !== null`, которых нет в
    `listTaskCardMeta`) запрашивается через RPC
    `listAttachments({ taskId: task.id })` (`attachments.length`).

#### Кэш `createRpcEnrichmentStore` [new] и персистентность в `bb.storage.kv`

- **Ключ и формат записи:** `ENRICH_KV_KEY = "enrichment_v1"` [new]; запись
  на каждый `taskId` (`CachedTaskEnrichment` [new]):
  ```ts
  interface CachedTaskEnrichment {
    updatedAt: string;
    status: TaskStatus;
    fetchedAt: number;
    data: TaskEnrichment;
  }
  ```
- **Лимит `bb.storage.kv` (256 KiB на значение в хосте BB) и порядок записи:**
  при записи проверяется UTF-8 размер JSON.
  - Если полный объект `{ version: 1, entries }` не превышает
    `ENRICH_KV_CHUNK_MAX_BYTES = 200 * 1024` [new] (200 KiB): сначала
    записывается `{ version: 1, entries }` в `ENRICH_KV_KEY`, и только после
    этого удаляются устаревшие ключи `${ENRICH_KV_KEY}:chunk:*`.
  - Если размер превышает 200 KiB, записи детерминированно разбиваются на
    чанки `${ENRICH_KV_KEY}:chunk:0`, `${ENRICH_KV_KEY}:chunk:1`, … (каждый
    строго ≤ 200 KiB UTF-8). Порядок записи строгий: **сначала все новые
    чанки** `0..N-1`, **затем манифест** `{ version: 1, chunkCount: N }` в
    `ENRICH_KV_KEY`, **затем удаление лишних старых чанков** `>= N`. При
    обрыве между чанками и манифестом прежний манифест остаётся согласованным
    или расходящиеся записи отсеиваются проверкой `updatedAt`/`status`, а
    отсутствующие/битые чанки при чтении пропускаются без падения.
- **Жизненный цикл кэша:**
  - Ленивая single-flight загрузка из `bb.storage.kv` при первом запросе;
    повреждённые или невалидные записи пропускаются без падения.
  - Сохранение в `bb.storage.kv` выполняется сериализованно при наличии
    изменений (`dirty`): батчами во время фонового прохода (каждые
    `ENRICH_KV_FLUSH_BATCH = 25` [new] обновлённых задач) и по завершении
    прохода либо после обновления из `getTaskDetail`. Ошибки чтения/записи KV
    логируются через `bb.log.warn` и не ломают RPC (кэш продолжает работать в
    памяти).
  - Подрезка удалённых задач: при каждом полном снимке `listAllTasks` из кэша
    удаляются все `taskId`, отсутствующие в текущем списке задач; `getTaskDetail`
    подрезку кэша не выполняет.
  - На `bb.onDispose` вызывается `store.dispose()` [new], останавливающий
    фоновый догрузчик и запрещающий дальнейшие записи в `bb.storage.kv`.
- **Правила свежести (`isEnrichmentStale` [new]):**
  1. Запись отсутствует в кэше → устарело всегда.
  2. `cached.updatedAt !== task.updatedAt || cached.status !== task.status` →
     устарело всегда (независимо от TTL и `refresh`).
  3. Задача относится к «горячим», если верно хотя бы одно:
     - открытая задача (`task.status !== "done" && task.status !== "canceled"`);
     - есть активные треды в `cardMeta` (`(cardMeta.get(task.id)?.activeThreads.length ?? 0) > 0`)
       либо были активные треды в кэше (`cached.data.activeThreads.length > 0`);
     - `Date.now() - Date.parse(task.updatedAt) < 24 * 3600_000`
       (`RECENT_CLOSED_WINDOW_MS` [new]; при `NaN` — считать горячей).
     Для горячих задач действует короткий TTL `OPEN_ENRICH_TTL_MS = 30_000`
     [new] мс; при `refresh === true` горячие задачи перезапрашиваются сразу.
  4. Давно закрытая задача (`done`/`canceled`, `updatedAt` старше 24 ч и
     совпадает с `cached.updatedAt`, статус совпадает, активных тредов нет) →
     долгий TTL `CLOSED_ENRICH_TTL_MS = 6 * 3600_000` [new] мс (при
     `refresh === true` до истечения 6 ч не перезапрашивается).
  - **Ограничение `task.updatedAt` в хосте и принятое окно устаревания:** во
    встроенном `tasks` (`bb-app@0.52.0`) операции `createComment`,
    `upsertTaskThread` и `updateTaskThreadStatus` пишут только в свои таблицы
    и **не обновляют `task.updatedAt`**. Для корневых задач
    (`parentTaskId === null`) появление активного треда или изменение
    вложений сразу видно из свежего `listTaskCardMeta` (задача немедленно
    становится горячей, а `activeThreads` и `attachmentCount` синхронизируются
    в `buildEnriched`). Для давно закрытых задач без активных тредов — в
    первую очередь для **давно закрытых подзадач**, отсутствующих в
    `listTaskCardMeta` — новые комментарии и привязка тредов в `queryTasks`
    имеют **явно принятое окно устаревания до `CLOSED_ENRICH_TTL_MS` (6 ч)**;
    открытие задачи в drawer (`getTaskDetail({ taskId })`) всегда читает
    актуальные `comments` и `threads` напрямую и немедленно обновляет кэш
    `taskId`.
- **Очередь, приоритет, защита от шторма и таймаут:**
  - Порядок обхода устаревших/отсутствующих задач: **строго
    `task.updatedAt DESC`** (при равенстве `task.id DESC`), чтобы
    «Сделано за неделю», активные задачи и свежие подзадачи обогащались в
    первую секунду даже на холодном старте.
  - Лимит параллелизма: `ENRICH_CONCURRENCY = 6` [new] одновременно
    обогащаемых задач. Ограничение критично на холодном старте: встроенный
    обработчик `listComments` (`bb-app@0.52.0`) на каждый вызов дополнительно
    делает `sdk.threads.get` по каждому отдельному агентскому треду и
    `sdk.providers.list`, поэтому неконтролируемый обход сотен задач
    превращается в тысячи внутренних вызовов хоста.
  - Таймаут одного RPC: `ENRICH_RPC_TIMEOUT_MS = 5_000` [new] мс через
    `AbortSignal.timeout(5_000)` в `bb.sdk.plugins.callRpc`. Сбои и таймауты
    обогащения отдельных задач логируются через `bb.log.warn` (с указанием
    `taskId` и причины), чтобы на задачах с большим числом агентских тредов
    можно было отследить долю таймаутов, не останавливая общий проход.
  - Для корневой задачи (`parentTaskId === null`) на обогащение уходит 2 RPC
    (`listComments`, `listTaskThreads`), для подзадачи
    (`parentTaskId !== null`) — 3 RPC (`listComments`, `listTaskThreads`,
    `listAttachments`).
  - Single-flight фоновый догрузчик: не более одного активного цикла прохода;
    конкурентный `queryTasks` подмешивает новые устаревшие задачи в очередь
    с сохранением сортировки `updatedAt DESC` и ждёт того же прохода.
  - Бюджет синхронного ожидания в `queryTasks`: `SYNC_BUDGET_MS = 4_000`
    [new] мс (таймер бюджета очищается при раннем завершении). Неуспевшие
    старые архивные задачи спокойно догружаются в фоне и сохраняются в
    `bb.storage.kv`.
- **Graceful degradation (`buildEnriched` в `src/query.ts`):**
  - `EnrichSources` принимает `enrichmentByTaskId: ReadonlyMap<string, TaskEnrichment>`
    [new] (вместо прежних `sqliteByTaskId` и `sqliteAvailable`).
  - Присутствие `task.id` в `enrichmentByTaskId` означает валидное обогащение
    (включая нулевые `commentCount: 0` / `threadCount: 0`); для корневой
    задачи (при наличии записи в `cardMeta`) **и `attachmentCount`, и
    `activeThreads` всегда синхронизируются с актуальным `cardMeta`**, а
    `threadCount` берётся как `Math.max(enrichment.threadCount,
    card.activeThreads.length)` — фильтр `threads: "active"` и бейджи
    активных тредов/вложений для корневых задач не зависят от возраста кэша.
  - Отсутствие `task.id` в `enrichmentByTaskId` (ещё не догружена за
    `SYNC_BUDGET_MS` либо один из RPC задачи упал / истёк по таймауту) даёт
    `completedAt: null`, `lastStatusChangeAt: null`, `commentCount: null`,
    `threadCount: null` и фоллбэк `attachmentCount` / `activeThreads` на
    `cardMeta`. При сбое RPC у задачи, не имевшей кэша, частичная запись в кэш
    не пишется; при наличии прежней записи с теми же `updatedAt`/`status`
    прежняя запись сохраняется.
  - Внешний контракт `queryTasks` не меняется (признак незавершённого
    обогащения вроде `enrichmentPending` не добавляется): если холодный проход
    не уложился в `SYNC_BUDGET_MS = 4_000` мс, UI о неполноте не узнаёт, а
    ещё не обогащённые задачи временно имеют `completedAt: null` и выпадают
    из фильтра `completed` до завершения фонового прогрева (последующее
    обновление/фокус окна/refresh читает уже прогретый кэш). За счёт порядка
    `updatedAt DESC` свежие задачи («Сделано за неделю») обогащаются первыми.
- **Интеграция с `getTaskDetail({ taskId })`:**
  - Уже полученные `comments` и `threads` немедленно обновляют запись `taskId`
    в кэше (для подзадачи дополнительно запрашивается `listAttachments({ taskId })`,
    для корневой задачи `attachmentCount` берётся из `cardMeta`) без повторных
    RPC `listComments` / `listTaskThreads`.
  - `subtasks` обогащаются точечно (только отсутствующие/устаревшие подзадачи
    с теми же `concurrency = 6` и таймаутом 5 с) без ожидания общего фонового
    прохода по всему каталогу.

### Границы

- Только чтение: ни одного мутационного RPC (`createTask`, `updateTask`,
  `boardMove`, …) и ни одного прямого обращения к SQLite (ни на запись, ни на
  чтение) и ни одной зависимости от SQLite-драйверов. Канбан без drag.
- Лимиты входов `callRpc` соблюдаем: `labelsByProject` ≤ 500 ключей за вызов.
- Плагин не добавляет CLI-команд и agent tools — skills/ не нужен, README
  плагина на английском по конвенции bb-addons.
- Публичный SDK: `engines.bbPluginSdk >= 0.6.49`, `engines.bb >= 0.46.1` —
  как у bb-plugin-usage-pro; `bb plugin types` перед сборкой.

## 4. Функциональная спека

Backend экспортирует в свой frontend типизированный RPC (не прокси-пайп —
реальные методы):

- `getCatalog()` → `{projects, folders, labelsByProject}` — один вызов для
  тулбара.
- `queryTasks(q: Query)` → `{tasks: EnrichedTask[], total: number}` —
  фильтрация/поиск/сортировка на бэке; `EnrichedTask = Task & {project,
  labels, completedAt|null, lastStatusChangeAt|null, commentCount,
  attachmentCount, activeThreads}`.
- `getTaskDetail(taskId)` → `{task, subtasks, comments, threads,
  pullRequests, completedAt}` для drawer.
- `listViews()` / `saveView(view)` / `deleteView(id)` — сохранённые виды в
  storage плагина.

Query-движок — чистые функции (юнит-тесты на них обязательны):

```ts
type DateRange =
  | { kind: "today" | "last7d" | "last30d" }
  | { kind: "overdue" | "none" }
  | { kind: "range"; from: string; to: string }; // ISO date

interface Query {
  projectIds?: string[];   folderIds?: string[];
  statuses?: TaskStatus[]; priorities?: Priority[];
  labelIds?: string[];
  due?: DateRange; created?: DateRange;
  updated?: DateRange;     completed?: DateRange | "notCompleted";
  threads?: "active" | "any" | "none";
  // "active" = liveStatus in ("starting","working"); "any" = хотя бы один тред
  attachments?: boolean;
  depth?: "top" | "subtasks" | "all";
  search?: string;
  sort?: SortKey[];        // [{key, dir:"asc"|"desc"}], первый — главный
  group?: "status"|"priority"|"project"|"folder"|"dueBucket"|"label"|"parent"|"none";
}
```

- `applyFilters(tasks, q)` — AND между группами, OR внутри мультиселекта;
  пустая группа = без ограничения. `depth` по `parentTaskId`. `threads`
  и `attachments` — по данным обогащения (включая подзадачи) с фоллбэком на
  `listTaskCardMeta`.
- `applySearch(tasks, q)` — токенизация по пробелам, AND по токенам,
  case-insensitive; поля: title, key, number, description, имя/prefix
  проекта, имена лейблов задачи.
- `applySort(tasks, keys)` — стабильная мультиключевая; нативный порядок
  status = порядок workflow; priority urgent→none; даты null всегда в конец
  независимо от направления; `manual` = position.
- `applyGroup(tasks, key)` — секции с заголовком и count; `dueBucket` =
  overdue/today/this week/later/none; `label` — задача с несколькими лейблами
  входит в каждую секцию + секция «No label».

## 5. Проверка и установка

- `npm run typecheck` (`tsc --noEmit`), `npm test` (vitest: фильтры,
  сортировка null-last, группировка, поиск по токенам, чистые функции
  `deriveCommentEnrichment` / `deriveThreadEnrichment`, `createRpcEnrichmentStore`
  — правила свежести, порядок `updatedAt DESC`, конкурентность ≤ 6, таймаут 5 с,
  `SYNC_BUDGET_MS`, `listAttachments` только для подзадач, персистентность /
  чанкирование / подрезка в `bb.storage.kv`, деградация при сбое RPC,
  `getTaskDetail` + подзадачи, статический тест запрета SQLite).
- `npm run build` (`bb plugin build .`) — собирается без ошибок и warnings по
  API; в `node_modules` плагина физически отсутствует `better-sqlite3` /
  `better_sqlite3.node`.
- Из корня репозитория: `NODE_ENV=test bash scripts/check-changed-plugins.sh`
  и `git diff --check` завершаются с кодом `0`.
- Установка/обновление на стенде: `bb plugin build .` в каталоге
  установленного плагина + `bb plugin reload tasks-pro` (или
  `bb plugin install <путь>` при первичной установке); живой E2E RPC
  `getCatalog` и `queryTasks` (в том числе `completed: last7d`), замер
  длительности холодного прохода и числа задач, упавших по таймауту, а также
  нейтральная проверка `/proc/locks` по inode `plugins/tasks/data.db` и
  `plugins/tasks/data.db-shm` до и после вызовов RPC без открытия БД
  (детали — [договор приёмки PLUG-547](acceptance/PLUG-547.md)).
- Деградация: с выключенным плагином `tasks` — empty-state (`available: false`);
  при незавершённом холодном проходе (без сигнала неполноты в UI) или сбое
  RPC обогащения отдельных задач — `commentCount` / `threadCount` = `null`,
  `completedAt` / `lastStatusChangeAt` = `null` с фоллбэком `attachmentCount`
  / `activeThreads` на `cardMeta`, UI и остальные функции продолжают работать.

## 6. Решение

Отдельная панель, а не форк: builtin-плагин скомпилирован в bb и не имеет
точек расширения, а его read-only RPC-контракт (включая `listComments`,
`listTaskThreads`, `listAttachments` и пакетный `listTaskCardMeta`) покрывает
все нужные чтения без прямого доступа к SQLite-файлу `tasks/data.db`
([ADR-0086](../adr/0086-tasks-pro-rpc-enrichment-without-direct-sqlite.md)).
Форк бы разошёлся с апстримом и сломал CLI/dispatch.

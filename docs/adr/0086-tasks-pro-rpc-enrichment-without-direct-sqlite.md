---
title: Tasks Pro — удаление better-sqlite3 и прямого открытия tasks/data.db, переход на инкрементальное RPC-обогащение с кэшем bb.storage.kv
status: accepted
date: 2026-12-18
updated: 2026-12-18
---

# ADR-0086. Tasks Pro — инкрементальное RPC-обогащение и `bb.storage.kv` вместо `better-sqlite3` и прямого открытия `tasks/data.db`

- **Статус:** принято. Заменяет решение от 2026-11-06 о прямом read-only чтении SQLite в [tasks-pro.md](../specs/tasks-pro.md).
- **Задача:** `PLUG-547`.
- **Связанные спецификации:** [tasks-pro.md](../specs/tasks-pro.md) (§1, §3, §5, обновлено 2026-12-18), [договор приёмки PLUG-547](../specs/acceptance/PLUG-547.md) [new].
- **Связанные решения:** [ADR-0084](0084-orchestrator-tasks-status-via-rpc.md) (удаление прямого открытия `tasks/data.db` в `orchestrator`; в разделе «Последствия» явно выносило `tasks-pro` в отдельный вопрос), [ADR-0046](0046-housekeeping-policy-layer-over-native-retention.md) (дополнение 2026-12-17: аналогичный отказ от прямого открытия `bb.db` в `housekeeping`).

Пути ниже указаны относительно корня репозитория. Удаляемые этим решением функции и опции записаны обычным текстом, если в целевом коде их не остаётся.

## Контекст

### Первоисточники и механизм риска

1. SQLite, «How To Corrupt An SQLite Database File», §§2.2–2.3 (<https://www.sqlite.org/howtocorrupt.html>): POSIX-блокировки `fcntl` принадлежат процессу, а не файловому дескриптору; вызов `close()` на любом дескрипторе файла снимает все POSIX-блокировки процесса на этот файл. Одна копия SQLite защищается от этого собственной таблицей открытых inode, но две разные статические копии `sqlite3.c` внутри одного PID этой таблицы не разделяют.
2. [Linux `mmap(2)`](https://man7.org/linux/man-pages/man2/mmap.2.html) (раздел «ERRORS»): обращение к отображённой странице за текущим концом файла вызывает `SIGBUS`.
3. В [ADR-0084](0084-orchestrator-tasks-status-via-rpc.md) зафиксирован инцидент того же класса: закрытие второго соединения к `tasks/data.db` в процессе `bb-server` снимает POSIX-блокировки `tasks/data.db` и `tasks/data.db-shm`, после чего при повторной инициализации `-shm` контрольная точка WAL в рабочем потоке падает по `SIGBUS`.

### Текущее состояние `bb-plugin-tasks-pro`

1. `plugins/bb-plugin-tasks-pro/package.json` объявляет зависимости `better-sqlite3` (`^12.0.0`) и `@types/better-sqlite3`, вследствие чего каталог `plugins/bb-plugin-tasks-pro/node_modules` несёт собственный нативный аддон `better_sqlite3.node` со своей статической копией `sqlite3.c`.
2. `plugins/bb-plugin-tasks-pro/src/enrich.ts` импортирует `better-sqlite3` и в функции readEnrichment открывает `<dataDir>/plugins/tasks/data.db` (`readonly: true`), читает таблицы `comments`, `task_threads`, `attachments` и закрывает дескриптор через `db?.close()` в блоке `finally`.
3. `plugins/bb-plugin-tasks-pro/server.ts` формирует путь через `bb.server.experimental_dataDir` и вызывает readEnrichment при каждом `queryTasks` и `getTaskDetail`.
4. Таким образом, в одном PID процесса `bb-server` одновременно существуют постоянное соединение встроенного плагина `tasks` и периодически открываемое/закрываемое соединение второй копии `sqlite3.c` из `tasks-pro` к тому же файлу `tasks/data.db`. Read-only режим не защищает от снятия POSIX-блокировок при `close()`.

### Возможности и ограничения хоста BB

1. По сборке встроенного плагина `tasks` (`bb-app@0.52.0`) доступны все нужные read-only RPC-методы: `listAllTasks`, `listProjects`, `listFolders`, `labelsByProject`, `getTask`, `listComments`, `listTaskThreads`, `listTaskCardMeta`, `listTaskPullRequests`, а также `listAttachments`.
2. `listTaskCardMeta` возвращает `{ taskId, attachmentCount, activeThreads }` пакетно за один вызов, но покрывает только задачи верхнего уровня (`parentTaskId === null`).
3. `listAttachments({ taskId })` возвращает вложения уровня задачи (`listAttachmentsForTask`), исключая вложения комментариев — полная семантическая эквивалентность `listTaskCardMeta` и прежнего запроса `WHERE task_id IS NOT NULL`, без обращения к SQLite.
4. `bb.sdk.plugins.callRpc` поддерживает `signal?: AbortSignal`, а общий таймаут одиночного RPC-обработчика ограничен (~75 с), поэтому полный холодный обход сотен/тысяч задач нельзя делать синхронно внутри одного `queryTasks`.
5. **Ограничение `task.updatedAt` в `bb-app@0.52.0`:** встроенные операции `createComment`, `upsertTaskThread` и `updateTaskThreadStatus` пишут только в таблицы комментариев и тредов и **не обновляют `tasks.updated_at`**. Значит, `task.updatedAt` отражает правки полей и статусов задачи, но не фиксирует новый комментарий или привязку/смену статуса треда. Для корневых задач активные треды и вложения видны сразу через `listTaskCardMeta`, тогда как для подзадач (`parentTaskId !== null`) такого пакетного сигнала нет.
6. **Цена `listComments` при холодном старте:** встроенный обработчик `listComments` (`bb-app@0.52.0`) на каждый вызов дополнительно выполняет `sdk.threads.get` по каждому отдельному агентскому треду, встречающемуся в комментариях задачи, и `sdk.providers.list`. Холодный проход по сотням задач превращается в тысячи внутренних вызовов хоста, а на задачах с большим числом агентских тредов возрастает риск упереться в таймаут 5 с.
7. `bb.storage.kv` хранит JSON-значения плагина в базе хоста под его собственным соединением `bb-server` (без нового SQLite-аддона), но хост ограничивает размер одного значения пределом `256 KiB` (`KV_VALUE_MAX_BYTES = 256 * 1024`). На крупных трекерах (от ~800 задач) единая запись кэша способна превысить 256 KiB, поэтому персистентность должна прозрачно поддерживать чанкирование.
8. `bb.onDispose` даёт штатный хук остановки фоновых задач при перезагрузке/отключении плагина.

## Решение

1. **Полное удаление `better-sqlite3` и прямого доступа к `tasks/data.db`.**
   - Удалить `better-sqlite3` и `@types/better-sqlite3` из `plugins/bb-plugin-tasks-pro/package.json` и `plugins/bb-plugin-tasks-pro/package-lock.json`.
   - Удалить импорт `better-sqlite3`, SQL-строки и readEnrichment из `plugins/bb-plugin-tasks-pro/src/enrich.ts`, а также обращение к `bb.server.experimental_dataDir` и `plugins/tasks/data.db` из `plugins/bb-plugin-tasks-pro/server.ts`.
   - Добавить в `plugins/bb-plugin-tasks-pro/src/tasks-contract.ts` не-strict Zod-схему `listAttachmentsOutput = z.object({ attachments: z.array(z.object({ id: z.string() })) })` [new].
   - Зафиксировать запрет статическим регрессионным тестом по `plugins/bb-plugin-tasks-pro/{server.ts,app.tsx,src/**/*.ts,src/**/*.tsx,package.json}` (исключая сам файл статического теста): 0 вхождений `better-sqlite3`, `node:sqlite`, `DatabaseSync`, `experimental_dataDir`, `plugins/tasks/data.db`.

2. **Чистые детерминированные функции обогащения (`src/enrich.ts`).**
   - Сохранить `parseStatusTarget`, `isCompletionBody` и интерфейс `TaskEnrichment`.
   - Ввести `deriveCommentEnrichment(comments)` [new]: `commentCount = comments.length`, `lastStatusChangeAt` = максимальный (лексикографически) `createdAt` комментариев с `body.startsWith("Status changed to ")` (или `null`), `completedAt` = максимальный `createdAt` комментариев с `isCompletionBody(body)` (или `null`).
   - Ввести `deriveThreadEnrichment(taskThreads)` [new]: фильтрация валидных `liveStatus ∈ {"starting","working","idle","completed","failed"}`, сортировка `attachedAt DESC, id DESC`, `threadCount` = число валидных тредов, `activeThreads` = подмножество `starting|working` в том же порядке.
   - `attachmentCount`: для задач верхнего уровня (`parentTaskId === null`) брать из пакетного `cardMeta.get(task.id)?.attachmentCount ?? 0` (**0 вызовов `listAttachments`**); для подзадач (`parentTaskId !== null`) вызывать `listAttachments({ taskId: task.id })`.

3. **Инкрементальный кэш `createRpcEnrichmentStore` [new] в `bb.storage.kv`.**
   - Хранить записи под ключом `ENRICH_KV_KEY = "enrichment_v1"` [new]: на каждый `taskId` объект `{ updatedAt: string; status: TaskStatus; fetchedAt: number; data: TaskEnrichment }`.
   - Соблюдать лимит 256 KiB значения в `bb.storage.kv` и детерминированный порядок записи:
     - если UTF-8 JSON `{ version: 1, entries }` не превышает `ENRICH_KV_CHUNK_MAX_BYTES = 200 * 1024` [new], сначала записать его целиком в `ENRICH_KV_KEY`, затем удалить прежние чанки `${ENRICH_KV_KEY}:chunk:*`;
     - при превышении 200 KiB разложить записи по чанкам `${ENRICH_KV_KEY}:chunk:0..N-1` (каждый ≤ 200 KiB UTF-8) в строгом порядке: **сначала записать все чанки `0..N-1`, затем обновить манифест `{ version: 1, chunkCount: N }` в `ENRICH_KV_KEY`, затем удалить лишние старые чанки `>= N`**.
   - Загружать кэш лениво (single-flight) при первом запросе; битые или отсутствующие чанки и невалидные записи отбрасывать. Сохранять батчами (`ENRICH_KV_FLUSH_BATCH = 25` [new]) и по завершении прохода/обновления; ошибки KV логировать через `bb.log.warn` и не ронять RPC.
   - Подрезать удалённые `taskId` при каждом полном снимке `listAllTasks`; при `bb.onDispose` вызывать `store.dispose()` [new].

4. **Правила свежести кэша (`isEnrichmentStale` [new]) и явное принятие окна устаревания.**
   - Отсутствует в кэше или `cached.updatedAt !== task.updatedAt || cached.status !== task.status` → устарело всегда.
   - Горячая задача — открытая (`status !== "done" && status !== "canceled"`), либо есть активные треды в `cardMeta` или в кэше, либо `Date.now() - Date.parse(task.updatedAt) < 24 * 3600_000` → короткий TTL `OPEN_ENRICH_TTL_MS = 30_000` [new] мс (при `refresh === true` перезапрашивается немедленно).
   - Давно закрытая (`done`/`canceled`, `updatedAt` старше 24 ч, `updatedAt` и `status` совпадают с кэшем, активных тредов нет) → долгий TTL `CLOSED_ENRICH_TTL_MS = 6 * 3600_000` [new] мс (не перезапрашивается при `refresh === true` раньше истечения 6 ч).
   - Поскольку встроенный `tasks` не обновляет `task.updatedAt` на комментариях и тредах, для давно закрытых задач без активных тредов — и прежде всего для **давно закрытых подзадач**, отсутствующих в `listTaskCardMeta` — сознательно принимается окно устаревания `commentCount`, `threadCount` и `activeThreads` до 6 ч в `queryTasks`. Для корневых задач (`parentTaskId === null`) свежий `cardMeta` немедленно синхронизирует `activeThreads` и `attachmentCount` (и переводит задачу с новым рабочим тредом в горячие), а `getTaskDetail({ taskId })` всегда читает свежие данные и сразу обновляет кэш `taskId`.

5. **Очередь, порядок обхода, бюджет синхронного ожидания и деградация.**
   - Обходить устаревшие/отсутствующие задачи **строго по `task.updatedAt DESC`** (при равенстве — `task.id DESC`), чтобы пресет «Сделано за неделю», активные задачи и свежие подзадачи обогащались первыми даже на холодном старте.
   - Лимит параллелизма `ENRICH_CONCURRENCY = 6` [new], таймаут каждого RPC `ENRICH_RPC_TIMEOUT_MS = 5_000` [new] мс через `AbortSignal.timeout(5_000)`; ошибки и таймауты по отдельным задачам логируются через `bb.log.warn` без остановки очереди.
   - Single-flight фоновый догрузчик + синхронный бюджет ожидания в `queryTasks` `SYNC_BUDGET_MS = 4_000` [new] мс; оставшийся хвост архивных задач догружается в фоне и сохраняется в `bb.storage.kv`.
   - Позадачная деградация в `src/query.ts` (`EnrichSources.enrichmentByTaskId` [new] вместо глобального флага SQLite): для корневых задач с записью в `cardMeta` `attachmentCount` и `activeThreads` всегда берутся из свежего `cardMeta` (а `threadCount` при наличии кэша не меньше `card.activeThreads.length`); для ещё не догруженных или упавших по RPC задач `commentCount` / `threadCount = null`, `completedAt` / `lastStatusChangeAt = null`, фоллбэк `attachmentCount` / `activeThreads` на `cardMeta`. Внешний ответ `queryTasks` не дополняется флагом неполноты — UI о незавершённом холодном проходе не узнаёт до следующего обновления.

6. **Прямой прогрев из `getTaskDetail({ taskId })`.**
   - Сразу обновлять кэш `taskId` уже полученными `comments` и `threads` (без повторных `listComments` / `listTaskThreads`) и точечно обогащать `subtasks` без ожидания общего фонового прохода.

## Рассмотренные альтернативы

| Вариант | Почему отклонён |
| --- | --- |
| Оставить `better-sqlite3`, рассчитывая на общий модуль с сервером BB | Плагин имеет собственный `node_modules` и загружает свой нативный `better_sqlite3.node` со второй копией `sqlite3.c`; вдобавок сохраняется хрупкая привязка к внутренней схеме БД плагина `tasks`. |
| Заменить `better-sqlite3` на встроенный `node:sqlite` (`DatabaseSync`) | Воспроизводит ту же проблему второй статической копии `sqlite3.c` внутри процесса `bb-server`, уже разобранную в ADR-0084. |
| Вынести read-only чтение `tasks/data.db` в отдельный дочерний процесс | Добавляет накладные расходы и сложности управления дочерним процессом, сохраняя привязку к внутренней схеме чужой БД, хотя официальный RPC уже отдаёт все нужные данные. |
| Хранить кэш обогащения в собственной БД плагина (`bb.storage.database()`) | Создаёт отдельный SQLite-файл и схему миграций, а также тянет обратно зависимость `@types/better-sqlite3`. `bb.storage.kv` с прозрачным чанкированием ≤ 200 KiB решает задачу чистым JSON без единой SQLite-зависимости. |
| Обогащать все задачи синхронно при каждом `queryTasks` без кэша и бюджета | На трекерах с сотнями и тысячами задач создаёт шторм RPC и упирается в ~75-секундный лимит `callRpc`. |
| Ждать пакетного RPC обогащения в ядре BB | В `bb-app@0.52.0` пакетного RPC для комментариев и всех тредов нет, а риск `SIGBUS` требуется устранить немедленно. При появлении пакетного метода позже он подменяется внутри `createRpcEnrichmentStore` без смены внешнего контракта плагина. |

## Миграция, выкладка и безопасная проверка

1. **Настройки и хранилище:** сохранённые виды под ключом `"views"` в `bb.storage.kv` не затрагиваются; кэш обогащения живёт под отдельным ключом `enrichment_v1` (и при необходимости `enrichment_v1:chunk:*`). Ручных миграций нет.
2. **Удаление нативного аддона при выкладке:** в каталоге установленного плагина (путь из `bb plugin list` / переданный в `bb plugin install`) после обновления кода выполнить чистую установку зависимостей без `better-sqlite3` (удалив прежний `node_modules/better-sqlite3`, чтобы `better_sqlite3.node` физически отсутствовал), затем `bb plugin build .` и `bb plugin reload tasks-pro`.
3. **Безопасная проверка на стенде (без открытия БД):** не открывать `tasks/data.db` никаким SQLite-клиентом или скриптом. Определить PID процесса `bb-server` нейтральным способом (через unit `systemd`, `pgrep` или `ss`), снять `stat` (inode `plugins/tasks/data.db` и `plugins/tasks/data.db-shm`) и `grep " <PID сервера BB> " /proc/locks` до и после живых RPC `getCatalog` и `queryTasks` (`completed: last7d`), а также замерить длительность холодного прохода и число задач, упавших по таймауту. Если блокировки на `tasks/data.db-shm` уже были потеряны до выкладки (до перезагрузки плагина), восстановить их по процедуре ADR-0084 (полное отключение и повторное включение встроенного плагина `tasks`).

## Последствия

- **Плюсы:** из процесса `bb-server` полностью убран последний известный читатель `tasks/data.db` со второй копией SQLite; `bb-plugin-tasks-pro` больше не зависит от нативной компиляции `better-sqlite3` и внутренней схемы БД плагина `tasks`; горячие и свежие задачи обогащаются в первую секунду, корневые задачи всегда получают актуальные `activeThreads` и `attachmentCount` из `cardMeta`, а давно закрытые кэшируются в `bb.storage.kv` на 6 часов.
- **Минусы:**
  - **Цена `listComments` на холодном старте:** каждый вызов `listComments` внутри встроенного `tasks` делает `sdk.threads.get` по каждому отдельному агентскому треду и `sdk.providers.list`; холодный проход по сотням задач порождает тысячи внутренних вызовов хоста и повышает риск таймаута `5_000` мс на задачах с большим числом агентских тредов. Риск ограничивается `ENRICH_CONCURRENCY = 6`, таймаутом 5 с с логированием и однократностью холодного прогрева за счёт персистентного кэша `bb.storage.kv` (замеряется на стенде в T7).
  - **Временная неполнота без индикатора в UI:** при самом первом холодном запуске на большом трекере старые архивные задачи, не уложившиеся в бюджет `4_000` мс, временно получают `completedAt = null` / `commentCount = null` / `threadCount = null` (и выпадают из фильтров `completed` / `threads: "any"`) до окончания фоновой догрузки; внешний ответ `queryTasks` не содержит признака `enrichmentPending`, поэтому UI о неполноте не узнаёт. При последующих запросах и перезапусках сервера кэш уже прогрет в `bb.storage.kv`.
  - **Явно принятое окно устаревания до 6 ч для давно закрытых задач:** поскольку встроенный `tasks` не обновляет `task.updatedAt` на комментариях и тредах, а подзадач нет в `listTaskCardMeta`, новые комментарии и привязка тредов к подзадаче, закрытой больше 24 ч назад (и не-статусные комментарии к давно закрытым корневым задачам без активных тредов), могут отражаться в `queryTasks` с задержкой до `CLOSED_ENRICH_TTL_MS` (6 ч); `getTaskDetail` всегда читает актуальные данные и сразу обновляет кэш открытой задачи. Устранение этого окна без фонового опроса всех архивных задач возможно только при доработке ядра `tasks` (обновление `updated_at` либо пакетный RPC с подзадачами).
  - **Дополнительный RPC для подзадач:** для подзадач (`parentTaskId !== null`) требуется дополнительный RPC `listAttachments`, тогда как корневые задачи обходятся 0 лишними вызовами за счёт `listTaskCardMeta`.
- **Границы:** внешний RPC-контракт `tasks-pro` (`getCatalog`, `queryTasks`, `getTaskDetail`, `listViews`, `saveView`, `deleteView`), React UI-компоненты и поле `engines` в `package.json` не меняются.

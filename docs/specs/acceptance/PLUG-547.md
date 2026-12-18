# Договор приёмки PLUG-547

`bb-plugin-tasks-pro` полностью удаляет зависимость `better-sqlite3` и прямое открытие `<dataDir>/plugins/tasks/data.db` в процессе `bb-server`, переходя на инкрементальное RPC-обогащение с персистентным кэшем в `bb.storage.kv`.

- **Нормативный текст:** [спецификация tasks-pro.md](../tasks-pro.md) (§1, §3, §5, обновлено 2026-12-18).
- **ADR:** [ADR-0086](../../adr/0086-tasks-pro-rpc-enrichment-without-direct-sqlite.md) [new] (связано с [ADR-0084](../../adr/0084-orchestrator-tasks-status-via-rpc.md)).

> [!IMPORTANT]
> Закрытие дескриптора `tasks/data.db` второй статической копией `sqlite3.c` (`better_sqlite3.node`) внутри процесса `bb-server` снимает POSIX `fcntl`-блокировки процесса с `tasks/data.db` и `tasks/data.db-shm` (SQLite «How To Corrupt», §§2.2–2.3) — риск падения `bb-server` по `SIGBUS` при контрольной точке WAL. Ни тесты, ни стендовая проверка T7 не должны открывать рабочую базу `tasks/data.db` никаким драйвером или утилитой SQLite.

## Область изменений (этап `code`)

- `plugins/bb-plugin-tasks-pro/package.json`, `plugins/bb-plugin-tasks-pro/package-lock.json` — удалить `better-sqlite3` и `@types/better-sqlite3`.
- `plugins/bb-plugin-tasks-pro/src/tasks-contract.ts` — добавить не-strict Zod-схему `listAttachmentsOutput` [new].
- `plugins/bb-plugin-tasks-pro/src/enrich.ts` — удалить `import Database from "better-sqlite3"`, SQL-запросы и `readEnrichment`; сохранить `parseStatusTarget`, `isCompletionBody`, `TaskEnrichment`; добавить `deriveCommentEnrichment` [new], `deriveThreadEnrichment` [new], `isEnrichmentStale` [new] и `createRpcEnrichmentStore` [new] с персистентностью в `bb.storage.kv` (`ENRICH_KV_KEY = "enrichment_v1"` [new] и прозрачным чанкированием ≤ 200 KiB).
- `plugins/bb-plugin-tasks-pro/src/query.ts` — заменить `sqliteByTaskId` / `sqliteAvailable` в `EnrichSources` на позадачный `enrichmentByTaskId: ReadonlyMap<string, TaskEnrichment>` [new] с постоянной синхронизацией `attachmentCount` и `activeThreads` из свежего `cardMeta` для корневых задач (`threadCount >= card.activeThreads.length`) и фоллбэком `attachmentCount` / `activeThreads` на `cardMeta` и `commentCount` / `threadCount = null` при отсутствии обогащения.
- `plugins/bb-plugin-tasks-pro/server.ts` — удалить `bb.server.experimental_dataDir`, `plugins/tasks/data.db` и `readEnrichment`; подключить `createRpcEnrichmentStore`, `bb.onDispose`, интеграцию в `queryTasks` (`SYNC_BUDGET_MS = 4_000`) и `getTaskDetail` (прямое обновление кэша `taskId` + точечное обогащение `subtasks`), передавать `AbortSignal.timeout(5_000)` в `callRpc`.
- `plugins/bb-plugin-tasks-pro/README.md` — обновить разделы об обогащении и деградации (RPC + `bb.storage.kv` вместо SQLite).
- Тесты:
  - `plugins/bb-plugin-tasks-pro/src/enrich.test.ts` — переписать без SQLite-фикстуры на покрытие T2, T3, T4, T5;
  - `plugins/bb-plugin-tasks-pro/src/query.test.ts` — адаптировать `EnrichSources` под `enrichmentByTaskId` (позадачная деградация + подзадачи);
  - статический регрессионный тест запрета SQLite (в `src/enrich.test.ts` или отдельном `src/no-sqlite.test.ts` [new], исключая сам файл статического теста из сканирования).
- **Не менять:** внешний RPC-контракт (`getCatalog`, `queryTasks`, `getTaskDetail`, `listViews`, `saveView`, `deleteView`), React UI-компоненты (`app.tsx`, `src/*.tsx`), `engines` в `package.json`, `docs/**` на этапе кода, другие плагины репозитория.

## Критерии приёмки (`T1–T7`)

| № | Критерий | Как проверяется |
|---|---|---|
| T1 | **Полное удаление `better-sqlite3` и прямого доступа к `tasks/data.db` + схема `listAttachmentsOutput`:** в `package.json` и `package-lock.json` отсутствуют `better-sqlite3` и `@types/better-sqlite3`; ни один файл из `plugins/bb-plugin-tasks-pro/{server.ts,app.tsx,src/**/*.ts,src/**/*.tsx,package.json}` (исключая сам файл статического теста) не содержит `better-sqlite3`, `node:sqlite`, `DatabaseSync`, `experimental_dataDir` или `plugins/tasks/data.db`; в `src/tasks-contract.ts` объявлена не-strict схема `listAttachmentsOutput = z.object({ attachments: z.array(z.object({ id: z.string() })) })` (пропускает лишние поля upstream). | статический регрессионный тест в `npm test`; проверка схемы `listAttachmentsOutput.parse` с дополнительными полями; проверка `package.json` / `package-lock.json` |
| T2 | **Чистые функции обогащения и подсчёт `attachmentCount`:** `parseStatusTarget` и `isCompletionBody` сохраняют прежнее поведение; `deriveCommentEnrichment` возвращает `commentCount = comments.length`, `lastStatusChangeAt` = максимальный `createdAt` среди `body.startsWith("Status changed to ")` (или `null`), `completedAt` = максимальный `createdAt` среди `isCompletionBody(body)` (включая сохранение даты завершения при последующем переоткрытии, или `null`); `deriveThreadEnrichment` отфильтровывает невалидные `liveStatus`, сортирует строго `attachedAt DESC, id DESC`, считает `threadCount` и выделяет `activeThreads` (`starting` \| `working`); `attachmentCount` для `parentTaskId === null` берётся из `cardMeta` (**0 вызовов `listAttachments`**), для `parentTaskId !== null` — из `listAttachments({ taskId })`. | unit-тесты `src/enrich.test.ts` (без SQLite) и `src/query.test.ts` |
| T3 | **Инкрементальный кэш `createRpcEnrichmentStore`, свежесть и `bb.storage.kv`:** персистентность под `ENRICH_KV_KEY = "enrichment_v1"` с записью `{ updatedAt, status, fetchedAt, data }`; ленивая single-flight загрузка; сохранение батчами и по завершении прохода; подрезка удалённых задач из `listAllTasks`; прозрачное чанкирование (`enrichment_v1:chunk:N`, каждый ≤ 200 KiB UTF-8) при превышении порога 200 KiB со строгим порядком записи (**сначала чанки `0..N-1`, затем манифест в `ENRICH_KV_KEY`, затем удаление лишних чанков `>= N`**; в одноключевом режиме — сначала `ENRICH_KV_KEY`, затем удаление прежних чанков), корректным чтением после рестарта и устойчивостью к битым/отсутствующим чанкам и сбоям KV. Свежесть: смена `updatedAt` или `status` → устарело всегда; открытая задача / активные треды (в `cardMeta` или в кэше) / `updatedAt` младше 24 ч → `OPEN_ENRICH_TTL_MS = 30_000` (при `refresh: true` перезапрос сразу); давно закрытая (`done`/`canceled`, > 24 ч, совпадающие `updatedAt` и `status`, без активных тредов) → `CLOSED_ENRICH_TTL_MS = 6 * 3600_000` (при `refresh: true` в пределах 6 ч не перезапрашивается; поскольку `tasks` не обновляет `updatedAt` на комментариях и тредах, окно устаревания ≤ 6 ч для давно закрытых подзадач и комментариев принято явно). | unit-тесты `src/enrich.test.ts` с управляемыми часами и фейковым `bb.storage.kv` (включая имитацию лимита 256 KiB на значение и проверку порядка вызовов `set`/`delete` при чанкировании) |
| T4 | **Защита от шторма, порядок обхода, таймаут, `SYNC_BUDGET_MS`, `dispose` и деградация:** порядок обхода устаревших задач — строго `task.updatedAt DESC` (`id DESC` на равенстве); пиковое число одновременно обогащаемых задач ≤ `6`; каждый `callRpc` получает `AbortSignal` с таймаутом `5_000` мс; сбои/таймауты отдельных задач логируются через `bb.log.warn` без остановки очереди; параллельные `queryTasks` разделяют один single-flight фоновый проход; при превышении `SYNC_BUDGET_MS = 4_000` мс `queryTasks` возвращается в пределах бюджета со свежими обогащёнными задачами, а хвост архивных догружается в фоне и сохраняется в KV; в `buildEnriched` для корневых задач с записью в `cardMeta` `attachmentCount` и `activeThreads` всегда синхронизируются из свежего `cardMeta` (`threadCount >= card.activeThreads.length`), а для ещё не догруженных или упавших по RPC задач отдаются `commentCount: null`, `threadCount: null`, `completedAt: null`, `lastStatusChangeAt: null` и фоллбэк `attachmentCount` / `activeThreads` на `cardMeta` (при сбое RPC не затирает валидную прежнюю запись кэша); `dispose()` останавливает фоновый цикл и предотвращает записи в KV после выгрузки. | unit-тесты `src/enrich.test.ts` и `src/query.test.ts` с контролируемыми задержками/промисами, счётчиком пикового параллелизма, проверкой `signal`, логов предупреждений и отменой зависших RPC |
| T5 | **Интеграция `server.ts` (`queryTasks` и `getTaskDetail`):** `getTaskDetail({ taskId })` обновляет кэш `taskId` уже полученными `comments` / `threads` (0 лишних `listComments` / `listTaskThreads`), берёт `attachmentCount` из `cardMeta` для корневой задачи или через `listAttachments` для подзадачи, и обогащает `subtasks` без ожидания общего фонового прохода; `queryTasks` с фильтром `completed: { kind: "last7d" }` («Done this week») и фильтрами по подзадачам возвращает точные результаты **в пределах `SYNC_BUDGET_MS` либо после завершения фонового прогрева кэша** (с учётом явно принятого окна устаревания ≤ 6 ч для комментариев/тредов на давно закрытых подзадачах; внешний контракт ответа без признака неполноты в UI сохранён); при недоступном плагине `tasks` методы по-прежнему возвращают `available: false` без падения. | интеграционные тесты в `src/enrich.test.ts` (или `src/server.test.ts` [new]) на фейковом `BbPluginApi` |
| T6 | **Пакетные проверки, сборка и Zero-Leak:** в `plugins/bb-plugin-tasks-pro` проходят `npm run typecheck`, `npm test`, `npm run build` (`bb plugin build .`); после чистой установки зависимостей в `plugins/bb-plugin-tasks-pro/node_modules` отсутствует `better-sqlite3` / `better_sqlite3.node`; из корня репозитория `NODE_ENV=test bash scripts/check-changed-plugins.sh`, `git diff --check` и `gitleaks` завершаются с кодом `0`; в документах, коде, тестах и коммитах отсутствуют домашние и системные абсолютные пути машины, имена хостов и инстансов, адреса электронной почты, реальные идентификаторы BB и трейлеры соавторства. | вывод команд раздела «Как проверять» в отчёте исполнителя |
| T7 | **Стендовая выкладка, живой E2E RPC, замер холодного прохода и нейтральная проверка `/proc/locks` (без открытия баз):** после выкладки на целевом стенде в каталоге установленного плагина удалён `node_modules/better-sqlite3` (`better_sqlite3.node` физически отсутствует), выполнены `bb plugin build .` и `bb plugin reload tasks-pro`, живые RPC `getCatalog` и `queryTasks` (`completed: last7d`) возвращают `available: true` и корректные обогащённые задачи, зафиксированы длительность холодного прохода и число задач, упавших по таймауту обогащения, а проверка `/proc/locks` до и после RPC подтверждает сохранность POSIX-блокировок процесса `bb-server` на `plugins/tasks/data.db` и `plugins/tasks/data.db-shm` (подробные шаги ниже). При наличии дополнительных онлайн-стендов сверка повторяется на них. | отчёт этапа релиза и выкладки с выводом команд до и после RPC, временем холодного прохода и числом таймаутов |

## Как проверять локально (T1–T6)

Из `plugins/bb-plugin-tasks-pro`:

```sh
npm run typecheck
npm test
npm run build
test ! -e node_modules/better-sqlite3
```

Из корня репозитория (где `<base>` — `origin/main` или базовый коммит ветки):

```sh
NODE_ENV=test bash scripts/check-changed-plugins.sh <base>
git diff --check <base>..HEAD
gitleaks git --log-opts="<base>..HEAD" --no-banner
```

## Нейтральная стендовая проверка T7 (без открытия баз)

Все команды читают только метаданные файлов, логи и таблицу блокировок ядра Linux и **не открывают** `tasks/data.db` никаким драйвером SQLite.

Перед началом задать переменные окружения для проверяемого стенда:

- `DATA_DIR="${BB_DATA_DIR:-$HOME/.bb}"` — каталог данных сервера BB (сверяется по `bb status`).
- `PLUGIN_DIR` — каталог **установленного** плагина `tasks-pro` (тот самый путь, который передавался в `bb plugin install <dir>` и отображается в `bb plugin list`).
- `BB_PID` — PID процесса `bb-server` на проверяемой машине. Определяется нейтрально одним из способов (без обращения к БД):
  - если сервер запущен под `systemd`: `BB_PID="$(systemctl --user show -p MainPID --value <unit>)"` (или без `--user` для системного юнита);
  - либо по имени процесса: `BB_PID="$(pgrep -fo 'bb-server')"` (при нескольких совпадениях уточнить через `ss -ltnp` по порту сервера);
  - убедиться, что выбран именно сервер BB: `ps -p "$BB_PID" -o pid=,args=`.

1. Проверить физическое отсутствие нативного аддона в каталоге установленного плагина:

   ```sh
   test ! -e "$PLUGIN_DIR/node_modules/better-sqlite3"
   find "$PLUGIN_DIR" -name 'better_sqlite3.node'
   ```

   Ожидание: пустой вывод, код возврата `0`.

2. Собрать и перезагрузить плагин:

   ```sh
   (cd "$PLUGIN_DIR" && bb plugin build .)
   bb plugin reload tasks-pro
   ```

3. **До вызова RPC** зафиксировать inode базы `tasks` и текущие блокировки процесса `bb-server`:

   ```sh
   stat -c '%n ino=%i' \
     "$DATA_DIR/plugins/tasks/data.db" \
     "$DATA_DIR/plugins/tasks/data.db-shm"
   grep " $BB_PID " /proc/locks
   ```

4. Выполнить живые E2E RPC-вызовы `tasks-pro` (`getCatalog` и `queryTasks` с фильтром `completed: { kind: "last7d" }`, а также общий `queryTasks` на холодном кэше) через HTTP/CLI-интерфейс сервера BB и зафиксировать:
   - оба ответа возвращают `available: true`, непустой каталог/выборку и заполненные поля обогащения (`completedAt`, `commentCount`, `threadCount`);
   - **длительность холодного прохода** (время ответа первого холодного `queryTasks` и время до завершения фонового прогрева — когда доля задач с `commentCount === null` стабилизируется на `0` или перестают появляться новые записи прогрева/чанки KV);
   - **число задач, упавших по таймауту или ошибке RPC обогащения** (по предупреждениям `tasks-pro` в журнале сервера и по остатку задач с `commentCount === null` после прогрева).

5. **Сразу после вызовов RPC** повторить команды шага 3 и проверить `ps -p "$BB_PID" -o pid=,args=`.

Критерии прохождения T7:

- `better_sqlite3.node` физически отсутствует в каталоге `"$PLUGIN_DIR"`;
- PID процесса `bb-server` (`$BB_PID`) не менялся (сервер не перезапускался) и отвечает на `bb status`;
- inode файлов `plugins/tasks/data.db` и `plugins/tasks/data.db-shm` до и после RPC совпадают;
- после шага 4 у `$BB_PID` в `/proc/locks` сохраняются строки `POSIX` на inode `plugins/tasks/data.db-shm` (поле `MAJ:MIN:INODE`), и набор этих строк не стал беднее, чем до вызова RPC;
- живые RPC `getCatalog` и `queryTasks` (`completed: last7d`) завершились успешно (`available: true`), а в отчёте выкладки зафиксированы длительность холодного прохода и число задач, упавших по таймауту (с оценкой, если таймауты > 0).

> [!NOTE]
> `/proc/locks` отражает мгновенный снимок блокировок ядра; кратковременные отличия по `data.db` из-за параллельных транзакций допустимы. Пропажа всех строк `$BB_PID` на `plugins/tasks/data.db-shm` после вызова RPC `tasks-pro` означает провал T7. Если блокировки на `data.db-shm` уже отсутствовали ещё до шага 3 (следствие старой версии до выкладки), следует выполнить процедуру восстановления из [ADR-0084](../../adr/0084-orchestrator-tasks-status-via-rpc.md) (полное отключение и повторное включение встроенного плагина `tasks`), затем заново прогнать шаги 3–5.

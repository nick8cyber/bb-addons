---
title: Фоновая оценка shadow без лишней работы — 5-секундный такт без run-queue при отсутствии strict, мемоизация shadow_eval по ключу состояния и пакетное чтение статусов трекера
status: accepted
date: 2026-12-13
updated: 2026-12-17
---

# ADR-0078. Фоновая оценка `shadow`: разведение тактов, мемоизация `shadow_eval` и пакетное чтение трекера

- **Статус:** принято.
- **Задача:** PLUG-535.
- **Связанные спецификации:** [orchestrator.md §32.5](../specs/orchestrator.md) (r34.52, нормативный текст), [orchestrator.md §28.2 п.1 и §5.6 п.1.1](../specs/orchestrator.md) (r34.52), [orchestrator-graph.md §28.2 п.1, §32.5.4, §32.5.10](../specs/orchestrator-graph.md) (r34.52), [договор приёмки PLUG-535](../specs/acceptance/PLUG-535.md) [new].
- **Связанные решения:** [ADR-0041](0041-orchestrator-shadow-reconcile.md) (наблюдатель-сверка), [ADR-0058](0058-orchestrator-direct-tasks-sqlite-readonly.md) (прямое чтение SQLite трекера; заменено), [ADR-0084](0084-orchestrator-tasks-status-via-rpc.md) (статус трекера через RPC Tasks; заменяет п.5 этого решения).

## Контекст

В сервисе плагина `orchestrator` два фоновых таймера (`plugins/bb-plugin-orchestrator/server.ts`): `timersTimer` раз в 5 000 мс и `reconcileTimer` раз в 60 000 мс. Оба вызывали `pumpRunQueue()` → `runRunQueue` (`plugins/bb-plugin-orchestrator/src/workgraph.ts`) в любом режиме, кроме полного `off`.

В чистом `shadow` (`workGraph = "shadow"`, `workGraphProjects` пуст) конвейер ничего не продвигает — только вычисляет `shadow_eval`. Но на каждом 5-секундном тике `runRunQueue`:

1. клал ключи всех shadow-записей `queued` и активных статусов в `forceKeys`, и `syncShadowTerminalStatuses` (`plugins/bb-plugin-orchestrator/src/shadow-reconcile.ts`) обходил `trackerSyncMinIntervalMs` (60 с), открывая и закрывая `DatabaseSync` трекера отдельно на каждый ключ;
2. перезаписывал `task_queue.payload.shadow_eval` через `updateTask` ради нового `evaluated_at`, даже когда запись и её раздачи не менялись;
3. для записей на узле `code` или с вычисленным переходом в `code` вызывал `evaluateShadowSpecGate`: разрешение контекста задачи (`bb project list --json`) и несколько `git rev-parse` через `plugins/bb-plugin-orchestrator/src/cmd.ts`.

Дочерние процессы порождаются `fork()` из главного процесса сервера BB. На большом процессе это всплески Copy-on-Write page faults. Вместе с синхронным SQLite в главном потоке это давало регулярные остановки event loop на 1.9–2.5 с каждые 5 с: интерфейс и RPC всех плагинов замирали.

Зеркало `shadow` от этого такта не зависит: оно обновляется по событиям (`store.eventObserver`, наблюдение ручных `delegate`/`merge`/`release`), а синхронизация с трекером уже есть на 60-секундном такте сверки.

## Решение

1. **Разведение тактов.** `timersTimer` вызывает `pumpRunQueue()` только при `hasStrictWorkGraph()` [new]: глобальный `workGraph` или хотя бы одна действующая (неистёкшая) запись `workGraphProjects` равны `strict`. Без `strict` фоновый `run-queue` идёт на `reconcileTimer` (60 с), при старте сервиса и по явному CLI.
2. **Явный вызов — как раньше.** CLI `bb orchestrator run-queue` добавляет к нынешним полям только `forceShadowEval: true` [new], общую память `shadowEvalMemo` [new] и пакетный `getTrackerStatuses` [new]; `trackerSyncMinIntervalMs` и `trackerSyncLastChecked` он, как и сейчас, не передаёт. Поэтому явный вызов сверяет с трекером все незакрытые shadow-записи любого статуса (включая `waiting_approval`, `blocked`, `stalled`, `deferred`, `pr_open`) без пропуска по интервалу, полностью оценивает shadow-записи `queued` и активных статусов (с гейтом) и записывает их со свежим `evaluated_at`. Вариант «передавать интервал, а при `forceShadowEval` класть в `forceKeys` все незакрытые записи» отклонён: он даёт тот же набор опросов, но меняет обработчик CLI и отметки общего `lastChecked` без нужды.
3. **Мемоизация `shadow_eval`.** Для каждой записи считается ключ состояния `shadowEvalStateKey` [new]: узел, статус, маршрут, уровень, режим подтверждения, `spec_sha`, `result_sha`, `branch`, `project_id`, `coordinator_thread_id`, счётчики попыток и кругов (`spec_attempts`, `spec_review_rounds`, `code_attempts`, `check_attempts`, `code_review_rounds`, `design_check_rounds`, `release_attempts`), id, статус, `result_sha` и `result_commits` последней раздачи и `mirrorStateHash` [new] (`sha256` канонического JSON `payload` без `shadow_eval`). Все поля строки `task_queue` читаются без ввода-вывода. Часы прохода — `deps.now?.() ?? Date.now()`, один раз на проход: по ним сравнивается окно и ставятся `evaluatedAt` памяти и `shadow_eval.evaluated_at`. Память `shadowEvalMemo` [new] (`task_key` → `{ stateKey, evaluatedAt }`) живёт в процессе сервиса. Если ключ не изменился и окно `shadowEvalMinIntervalMs` [new] (60 000 мс) не истекло, фоновый проход не вызывает гейт, `git`, `bb project list` и `updateTask`. После окна оценка полная, но запись выполняется, только если `shadow_eval` изменился не только в `evaluated_at`.
4. **Интервал трекера.** В фоне `forceKeys` получают ровно те записи, которые на проходе получат полную оценку: со сменой ключа состояния, без записи в памяти или с истёкшим окном оценки (`now - evaluatedAt >= shadowEvalMinIntervalMs`). Так перед каждой полной оценкой задача сверяется с трекером, и закрытая в трекере задача не получает свежий `would_transition` (orchestrator-graph §32.5.4 п.2), а неизменная запись опрашивается не чаще раза в окно. Остальные незакрытые записи опрашиваются не чаще `trackerSyncMinIntervalMs`.
5. **Пакетное чтение.** `readLocalTrackerTaskStatuses` [new] открывает SQLite трекера один раз на батч (одно соединение, по одному `prepare` двух запросов). `syncShadowTerminalStatuses` сначала отбирает ключи, затем делает один пакетный вызов `getTrackerStatuses` [new] (`trackerStatusBatchViaCli` [new]). Разбор ключей, цепочка путей и два разрешённых случая CLI-фоллбэка ([ADR-0058](0058-orchestrator-direct-tasks-sqlite-readonly.md)) не меняются.
   *Заменено (2026-12-17, r34.60, `EXT-TASKS-RPC`, [ADR-0084](0084-orchestrator-tasks-status-via-rpc.md)): `readLocalTrackerTaskStatuses`, `trackerStatusBatchViaCli` и открытие SQLite трекера удалены. `getTrackerStatuses` — один `lookupMany` общего клиента статусов (RPC `tasks.getTaskByKey`) на батч; ключи без ответа на проходе не меняются. Отбор ключей, интервал, `forceKeys` и пп.1–4, 6 этого решения не меняются.*
6. **Совместимость.** Без переданной памяти (прямой вызов `runRunQueue`, существующие тесты) и при `forceShadowEval: true` поведение `forceKeys`, оценки и записи совпадает с прежним; набор опрашиваемых в трекере записей на явном `run-queue` не меняется. Без `getTrackerStatuses` синхронизация опрашивает трекер по одному ключу, как раньше. Схема БД, настройки, события и i18n не меняются.

## Рассмотренные альтернативы

| Вариант | Почему отклонён |
| --- | --- |
| Только увеличить период `timersTimer` | Замедляет `strict`: будильник узлов, `checkTimers` сторожа и выкладка завязаны на 5-секундный такт; лишняя работа в `shadow` остаётся, только реже |
| Полностью убрать `shadow_eval` из фона и считать только по CLI | `shadow_eval` — штатный результат теневого режима, его смотрят координатор и владелец до перехода в `strict`; фоновая синхронизация с трекером (orchestrator-graph §32.5.4) должна идти без участия человека |
| Хранить память оценки в `task_queue.payload` | Запись памяти сама меняет `payload` и `updated_at` — та же запись в WAL, от которой уходим; память в процессе дешевле, а после перезапуска достаточно одного полного прохода |
| Кэш статусов трекера по `mtimeMs` файла базы и `-wal` | Пакет плюс соблюдение интервала уже дают не больше одного открытия базы на 60 с; кэш по времени изменения ненадёжен при грубой точности часов файловой системы и при контрольных точках WAL, а неверный «свежий» кэш задержал бы закрытие задач |
| Вынести гейт и `git` в отдельный рабочий поток или процесс | Крупная переделка `cmd`-слоя ради работы, которая при неизменном состоянии вообще не нужна; мемоизация убирает причину, а не переносит её |
| Включить в ключ вершину ветки задачи (`git rev-parse`) | Сам расчёт ключа потребовал бы `fork()` на каждом тике; имя ветки (`branch` строки очереди) в ключе есть, а новые коммиты в ней подхватываются окном 60 с и явным `run-queue` |

## Последствия

- **Плюсы:** в чистом `shadow` 5-секундный такт больше не запускает `run-queue`. На неизменившихся shadow-записях — ни дочерних процессов, ни записи в `task_queue`, ни открытий SQLite трекера на фоновом проходе внутри окна. При любом числе записей — не больше одного открытия базы трекера на проход синхронизации. `strict` продвигается с прежней частотой.
- **Минусы:** в фоне `shadow_eval` и закрытие записей по трекеру отстают от факта до 60–120 с, если состояние записи не менялось. Изменения вне ключа (новые коммиты ветки задачи, новая строка `task_spec_contracts`, вердикт раздачи, которая не последняя) попадают в `shadow_eval` в пределах окна 60 с. Когда нужна мгновенная картина, координатор вызывает `bb orchestrator run-queue` — тогда оценка полная.
- **Граница:** зеркало (`shadow:adopt`, `shadow:follow`), классы вердикта, `readOnly` теневого гейта и правило молчания `off` не меняются; меняется только частота и цена фонового вычисления.

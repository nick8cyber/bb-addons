# Договор приёмки — `housekeeping`: холодное хранилище и обрезка архивных деревьев снизу вверх (PLUG-628)

> [!WARNING]
> Код по этому договору не начинается, пока спека не прошла ревью.

- **Нормативный текст:** [housekeeping](../housekeeping.md), ревизия 15 — §6.1, §6.4, §6.8, §7, §8, §11 п.3 и п.22–30.
- **Решение и причины:** [ADR-0046, дополнение 2](../../adr/0046-housekeeping-policy-layer-over-native-retention.md).
- **Сверено с:** `bb-app` 0.52.0, `bb--storage-retention` 0.1.0, кодом репозитория на базе `12fce24b`.

## Область кода

| Файл в `plugins/bb-plugin-housekeeping/` | Что меняется |
|---|---|
| `src/thread-graph.ts` [new] | Граф по трём ссылкам, корни, порядок снизу вверх, циклы. Общий для §6.1 и §6.8 |
| `src/modules/threads-cold-store.ts` [new] | Модуль `threads.coldStore` |
| `src/modules/threads-delete-archived.ts` | Переход на общий граф, перепроверка полным списком, пропуск при боевом `threads.coldStore` |
| `src/veto.ts`, `src/protection.ts`, `src/types.ts` | Действие `delete` или `cold-store` в проверке спасённой работы, `orchestratorRescueRecordedAt` [new], новые типы |
| `src/modules/storage-native.ts` | Три автоправила `null` при любом `deleteStorageOnArchive` |
| `src/config.ts` | Новые ключи, умолчания, проверка |
| `src/engine.ts`, `server.ts` | Запуск модуля, подменяемый вызов CLI, расписание |
| `README.md`, `skills/housekeeping/SKILL.md` | Новый модуль; правило «дерево удаляется целиком» заменить |
| `tests/thread-graph.test.ts` [new], `tests/threads-cold-store.test.ts` [new], существующие тесты | Критерии ниже |

**Не менять:** `plugins/bb-plugin-orchestrator/**`, `docs/**`, поведение `threads.archiveIdle`, `package.json` и `package-lock.json`. Строка `bb.db` в новых файлах `src/**` запрещена даже в комментарии: её ловит `tests/no-direct-bb-db.test.ts`.

## Критерии приёмки

Фикстуры синтетические: `t-root`, `t-leaf-1`, `t-leaf-2`, `t-veto`, проект `proj_demo`. Вызовы SDK, RPC и CLI подменяются; тесты не запускают настоящий `bb`.

**A. Граф и `threads.deleteArchived`**

| № | Проверка | Ожидание |
|---|---|---|
| A1 | **Живой владелец.** Архивный `t-leaf-1` с `lifecycleOwnerThreadId` на живой `t-root` | Корень, удаляется |
| A2 | **Внутренний узел.** Архивный тред ссылается на архивный `t-root`: три случая, по одному на каждое поле | Во всех трёх не корень |
| A3 | **Обрезка.** У архивного `t-root` дети `t-leaf-1` (чистый) и `t-veto` (закреплён) | Удалён только `t-leaf-1` с `childThreadsConfirmed: false`. `t-veto` пропущен по VETO, `t-root` — `Blocked by retained dependent thread` |
| A4 | **Живой зависящий тред.** Живой тред ссылается на `t-root`: три случая, по одному на каждое поле | `t-root` не удалён ни в одном |
| A5 | **Цепочка.** `t-root` ← `t-mid` ← `t-veto`, где `t-veto` моложе порога | 0 удалений, у `t-mid` и `t-root` производная причина |
| A6 | **Цикл.** `t-a` и `t-b` ссылаются друг на друга, `t-b` ссылается ещё на `t-root`, рядом чистый `t-leaf-1` | Удалён только `t-leaf-1`, у цикла `Dependency cycle`, обход завершается |
| A7 | **Два родителя.** `t-leaf-1` ссылается на `t-root` как на родителя и на `t-src` как на источник | Обработан один раз, раньше обоих |
| A8 | **Чистое дерево.** Все узлы связаны через `parentThreadId` или `lifecycleOwnerThreadId`. Отдельно — узел, связанный только через `sourceThreadId` | Первое можно удалить одним вызовом от корня. Во втором вызова от корня с `true` до удаления этого узла нет |
| A9 | **Гонка.** После снимка появился живой тред с `lifecycleOwnerThreadId` на `t-leaf-1` | `delete` для `t-leaf-1` не вызван |
| A10 | **Порог по узлу.** Скрытый узел старше `hiddenAfterDays`, видимый родитель моложе `afterDays`; отдельно — узлы разных проектов с `perProject` | Удалён только узел, прошедший свой порог |
| A11 | **Уступка.** `threads.coldStore` в `apply`; затем в `report`; затем выключен | `skipped` и 0 удалений; в двух других случаях модуль работает |

**B. `threads.coldStore`**

| № | Проверка | Ожидание |
|---|---|---|
| B1 | **Порядок.** Чистая цепочка `t-root` ← `t-mid` ← `t-leaf-1` | Запуски CLI: `t-leaf-1`, `t-mid`, `t-root` |
| B2 | **Вызов.** Аргументы и опции запуска, `BB_CLI` задан и не задан | `["storage", "cold-store", "--thread", id, "--yes"]`, `timeout: 30_000`; бинарник из `BB_CLI`, иначе `bb`. В `src/**` нет `execFileSync` и `spawnSync` для этого вызова |
| B3 | **Отказ.** Для `t-leaf-1` код 1; отдельно — код 0 с чужим `threadId` или не JSON | `t-leaf-1` в журнале `failed`, `t-root` не запускался, `t-leaf-2` в соседнем дереве перенесён |
| B4 | **Таймаут** на первом узле | Второго запуска нет, `status: "error"`, 0 вызовов `deleteColdThread` |
| B5 | **Условия запуска.** По одному: `state` падает; `state` без `policy`; каждое из трёх автоправил равно 30; `coldThreads` падает; `movingCount: 30`; `backupCheck` не пройден; защита недоступна | `skipped`, 0 запусков CLI, причина названа |
| B6 | **Предел посреди прохода.** `movingCount` доходит до 30 после второго переноса | Ровно 2 запуска |
| B7 | **Перепроверка.** Между снимком и переносом тред закреплён; разархивирован; не прочитался | CLI для него не запускается, предки удержаны |
| B8 | **Потолок.** `maxPerRun: 2`, четыре листа, первый отказывает | Ровно 2 запуска |
| B9 | **Отчёт.** Режим `report` на дереве из B1 | 0 запусков CLI, 0 удалений, `itemsActioned: 3`, `backupCheck` не вызывался |
| B10 | **Хранить бессрочно.** `coldDeleteAfterDays: null` | 0 вызовов `deleteColdThread` |
| B11 | **Удаление старых.** `coldDeleteAfterDays: 90`, две страницы. Строки: старая, свежая, `moving`, из `protect.threads`, из `protect.projects`; ещё одна старая на второй странице | Удалены ровно две старые, старшая первой. Вторая страница запрошена с `after` последней строки первой |

**C. Спасённая работа**

| № | Проверка | Ожидание |
|---|---|---|
| C1 | **Удаление.** Запись возрастом 1 и 100 суток, время известно | VETO в обоих случаях |
| C2 | **Выгрузка, время известно.** Порог 7 суток; возраст 7 суток минус 1 мс и ровно 7 суток | Удержан; разрешён |
| C3 | **Время непригодно.** Нет, `NaN`, `0`, в будущем | Удержан во всех случаях |
| C4 | **Сегодняшний ответ.** Провайдер защиты получает настоящую форму ответа оркестратора; отдельно — с лишними полями `createdAt` и `created_at` | `orchestratorRescueRecordedAt` пуст, тред удержан |
| C5 | **`threads.archiveIdle`** со спасённой работой любого возраста | VETO, как раньше |

**D. Политика и настройка**

| № | Проверка | Ожидание |
|---|---|---|
| D1 | **Автоправила.** `storage.native` в `apply`, `deleteStorageOnArchive` `true` и `false`, в политике были числа | В обоих случаях `configure` с тремя `null`. При `false` флаг взят из `state.policy` |
| D2 | **Старая сборка.** В `state.policy` нет `coldStoreAfterDays` | Ключа нет и во входе `configure`, `status: "ok"` |
| D3 | **Сбой `configure`** или ненулевое правило в ответе | `status: "error"` |
| D4 | **Отчёт.** `storage.native` в `report` | `configure` не вызывался |
| D5 | **Совместимость.** Полная настройка прежней версии без новых ключей | Проходит. `threads.coldStore` выключен с умолчаниями §7, порог спасённой работы 7, значения `threads.deleteArchived` не изменились |
| D6 | **Ошибки.** Неизвестный ключ в `threads.coldStore`; `maxMoving: 0`; `maxPerRun: 1.5`; `coldDeleteAfterDays: 0`; `orchestratorRescueColdStoreGraceDays: "7"` | Каждая — ошибка настройки |

**E. Проверки пакета**

| № | Команда | Ожидание |
|---|---|---|
| E1 | В каталоге плагина: `npm run typecheck`, `npm test`, `bb plugin build .` | Код 0 |
| E2 | Из корня: `NODE_ENV=test bash scripts/check-changed-plugins.sh` | Код 0 |
| E3 | `node scripts/check-docs-emails.mjs`, `gitleaks`, `git diff --check` | 0 находок |
| E4 | `git diff --name-only` относительно базы этапа | Только `plugins/bb-plugin-housekeeping/` |

Тест на закреплённый узел из §11 п.3 прежней ревизии («дерево не удаляется целиком») переписывается по A3. Остальные существующие тесты меняются, только если их фикстуре не хватает нового вызова SDK или RPC; каждый такой случай назвать в отчёте.

## Мутации

Для каждой в отчёте — что изменено и вывод упавшего теста. После проверки мутация убрана.

| № | Мутация | Падает |
|---|---|---|
| M1 | Вернуть `if (thread.lifecycleOwnerThreadId) continue;` в поиск корней | A1 |
| M2 | Убрать из графа `sourceThreadId`, затем отдельно `lifecycleOwnerThreadId` | A2, A4 |
| M3 | Не передавать удержание от потомка к предку | A3, A5, B3 |
| M4 | Обходить дерево от корня к листьям | B1 |
| M5 | Убрать защиту от циклов | A6 |
| M6 | Перед `delete` не перечитывать полный список | A9 |
| M7 | При неизвестном времени спасённой работы разрешать выгрузку | C3, C4 |
| M8 | Применять послабление по возрасту и к `delete` | C1 |
| M9 | Вызывать `configure` только при `deleteStorageOnArchive: true` | D1 |
| M10 | Проверять `movingCount` только в начале прохода | B6 |
| M11 | Убрать пропуск `threads.deleteArchived` при боевом `threads.coldStore` | A11 |
| M12 | При удалении холодных файлов не смотреть на `state` и `protect.projects` | B11 |

## Внедрение

Выполняет координатор после выкладки. Каждый шаг — только после успеха предыдущего.

1. Убедиться, что каталог холодного хранилища (`plugins/bb--storage-retention/cold-storage/` в каталоге данных BB) входит в офсайт-бэкап. После переноса файл там — единственная копия разговора.
2. `bb plugin enable bb--storage-retention`, затем `bb storage retention`: `archiveAfterDays`, `coldStoreAfterDays`, `deleteAfterDays` равны `null`.
3. `bb plugin reload housekeeping`, затем `bb housekeeping report --module threads.coldStore --json`: `status: "ok"`, в `skippedReasons` ожидаемые причины.
4. Перевести `threads.coldStore` в `apply` с `maxPerRun: 5` и выполнить один `bb housekeeping run --module threads.coldStore --json`.
5. Дождаться `movingCount: 0` в `bb storage cold-list`: все принятые треды в списке со `state: "stored"`. Один восстановить через `bb storage restore --thread <id>` и открыть.
6. `bb plugin list`: `bb--harness` в состоянии `running`. Вернуть `maxPerRun: 200`.

**Откат.** Выключить `threads.coldStore`. Перед возвратом прежней версии плагина убрать из настройки новые ключи. `bb--storage-retention` выключать только при `movingCount: 0`, иначе ядро удалит недописанные треды без копии.

## Открытый вопрос к координатору

Послабление `orchestratorRescueColdStoreGraceDays` сейчас не срабатывает: `housekeepingProtection` не отдаёт время записи, а описание PLUG-629 его тоже не добавляет. Чтобы оно заработало, PLUG-629 должна отдать `janitor_rescues.created_at` самой новой недоставленной записи треда. Имя поля сначала фиксируется в спеке оркестратора, затем в §8 спеки housekeeping. Приёмку этой задачи вопрос не блокирует: C4 проверяет поведение без времени.

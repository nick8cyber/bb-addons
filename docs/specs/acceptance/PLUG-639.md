# Приёмка PLUG-639. Исполнитель в `error`: поздний `provider/error` даёт `quota`, а не `failed`

Релиз плагина `orchestrator`. Нормативный текст — [orchestrator.md](../orchestrator.md) r34.87, §55.7; пометки — §5.3, §52.2 п.1, §55.4 п.3. Отдельного ADR нет: меняется только разбор журнала. При расхождении этого договора со спекой верна спека.

> [!WARNING]
> Код по этому договору не начинается, пока спека не прошла `spec_review` и `design_check`.

## Где теряется квота

`handleErrored` здесь ни при чём: его вызывает только `evaluateIdle`, то есть тред в `idle`. Тред в `error` разбирают три других места в `plugins/bb-plugin-orchestrator/src/watchdog.ts`:

| Вход | Когда | Чем решает сейчас |
|---|---|---|
| `onThreadFailed` | событие `thread.failed` | `error` события, иначе `lastErrorText` |
| `onTurnFailed` | событие `turn.failed` без категории квоты | `lastErrorText` |
| `reconcileRunning`, ветка `thread.status === "error"` | сверка | `lastErrorText` |

Все три читают поток один раз и сразу ставят `failed`, если текст не квотный. `provider/error`, записанный на сотню миллисекунд позже, уже никто не разберёт: `applyStreamEvent` пропускает неактивные записи.

## Швы

Меняется только `plugins/bb-plugin-orchestrator/src/watchdog.ts`:

| Шов | Что сделать |
|---|---|
| `erroredThreadCause` [new], рядом с `turnTailVerdict` | Чистая функция §55.7 п.3. Использует `turnTailVerdict`, `eventCategory`, `errorTextOf`, `isThreadCommandFailed`, `TEXTLESS_ERRORS` |
| `ERRORED_CAUSE_WAIT_MS` [new], рядом с `QUOTA_TEXT_RETRY_MS` | `1_000` |
| `decideErroredThread` [new], перед `onThreadFailed` | §55.7 пп. 1–7 |
| Три входа из таблицы выше | Блок от чтения `lastErrorText` до `toFailed` заменить вызовом `decideErroredThread`. Всё, что до него, не трогать |

Не меняются `turnTailVerdict`, `lastTurnError`, `handleErrored`, `applyStreamEvent`, `toQuota`, `quota-hold.ts`, `helper.ts` и `server.ts`. Настроек, миграций и новых текстов нет.

## Критерии и тесты

Файл — `plugins/bb-plugin-orchestrator/tests/watchdog.test.ts`. Тред — `thr_demo_exec` в `error`. «Поздний» — событие добавлено в журнал во время `deps.sleep(1000)`. «Отказ» — `client/turn/rejected` с парным `system/error` (`thread_command_failed`), текст без квотных слов. R1–R10 и R16 проверяются через **все три входа**.

| № | Журнал и условие | Ожидание | Ожиданий по 1 с | На базе |
|---|---|---|---|---|
| R1 | Чистый ход, отказ; поздний `provider/error` с `rate-limit` | `quota`, группа маршрута удержана | 1 | Падает |
| R2 | Ход с ошибкой `boom`; поздний `provider/error` с текстом `429` без категории | То же | 1 | Падает |
| R3 | Ход с ошибкой `boom`; поздний `provider/error` с `rate-limit` | То же | 1 | Падает |
| R4 | Отказ с `reason` `rate_limited`, затем `rate-limit`, без `provider/error`: (а) после чистого хода; (б) без `turn/completed` | То же | 0 | Падает |
| R5 | Чистый ход, неквотный отказ, `provider/error` не пришёл | `failed`, удержания нет | 1 | Падает только счётчик ожиданий |
| R6 | В журнале уже есть `provider/error` с текстом `boom` | `failed` | 0 | Проходит |
| R7 | `provider/error` с `rate-limit` и `willRetry = true` до и после чистого `turn/completed` | `failed` | 0 | Проходит |
| R8 | Ход с ошибкой; поздний `turn/started` | `running` | 1 | Падает |
| R9 | Ход с ошибкой; поздний `provider/error` с `rate-limit`, второе чтение не удалось | `running`; следующая сверка — `quota` | 1 до сверки | Падает |
| R10 | Ход с ошибкой `model not found` | `stalled` (маршрут недоступен) | 0 | Проходит |
| R11 | Запись уже `failed`, `provider/error` с `rate-limit` в хвосте; `thread.failed`, затем отдельно `turn.failed` без категории | `quota`, группа удержана | 0 | Падает |
| R12 | Сверка после перезапуска: `last_seq` уже за `provider/error` с текстом `429` | `quota` | 0 | Падает |
| R13 | `turn.failed` с категорией `auth`, ход с ошибкой `boom` | `failed` | 0 | Проходит |
| R14 | `thread.failed` с текстом `provider blew up`, в журнале `provider/error` с текстом `429` | `quota` | 0 | Падает |
| R15 | `thread.failed` с неквотным текстом, журнал пуст | `failed` | 0 | Проходит |
| R16 | R1 на маршруте с `autoFallback`, следующий маршрут цепочки — той же группы квоты, за ним — другой | Перевыпуск на маршрут другой группы | 1 | Падает |

R6, R7, R10, R13 и R15 — защита от регресса, дефект они не ловят.

## Проверки реализации

- Результаты новых тестов на базе и с исправлением — в отчёте; они совпадают со столбцом «На базе».
- **Прежние тесты проходят без правок**, стенды тестов тоже не меняются. Особо: `tests/remote-lease-cleanup.test.ts` (лишнее ожидание задержит ограждение) и `tests/remote-delegate.test.ts` (категория `quota_exceeded` распознаётся по запасному тексту). Нужна правка — вопрос координатору.
- `npm test`, `npx tsc --noEmit`, `NODE_ENV=test bash scripts/check-changed-plugins.sh` и Zero-Leak проходят. На каждое падение — прогон того же теста на базе.
- Фикстуры синтетические: без идентификаторов, путей и адресов стенда.

## Приёмка на стенде

Первый после выкладки отказ исполнителя, у которого `provider/error` с категорией квоты записан позже `thread.failed` или `turn.failed`, даёт исход `quota` и удержание группы. До такого случая критерий считается **непроверенным**, и отчёт так и пишет. Специально вызывать отказ не нужно.

## Вне объёма

- `provider/error`, опоздавший больше чем на секунду: исход останется `failed`, если не придёт ещё один сигнал.
- Живой сигнал, пришедший раньше любой записи об ошибке в журнале: ожидания нет, исход решает текст сигнала.
- Помощники (`helper.ts`): у них свой разбор журнала.
- Записи, получившие `failed` до выкладки: они не пересматриваются.

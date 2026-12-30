# Приёмка PLUG-640. Помощник: отказ на входе после чистого хода — ошибка, а не `done`

Релиз плагина `orchestrator`. Нормативный текст — [orchestrator.md](../orchestrator.md) r34.88, §55.8; правила отказа — §55.2 пп. 3–4; пометки — §19.1, §55.6. Отдельного ADR нет. При расхождении этого договора со спекой верна спека.

> [!WARNING]
> Код по этому договору не начинается, пока спека не прошла `spec_review` и `design_check`.

## Швы

| Файл | Что сделать |
|---|---|
| `plugins/bb-plugin-orchestrator/src/turn-tail.ts` [new] | `rejectedStartVerdict` [new] и перенесённые `eventCategory`, `isThreadCommandFailed`, `requestIdOf`. Из `watchdog.ts` и `helper.ts` ничего не импортирует |
| `plugins/bb-plugin-orchestrator/src/watchdog.ts` | `turnTailVerdict` вызывает общую функцию. Поведение то же |
| `plugins/bb-plugin-orchestrator/src/helper.ts` | `helperTurnTail` — §55.8 п.2; `idleOutcome`, `failedOutcome`, `onTurnFailed` — одно правило §55.8 п.3 |
| `plugins/bb-plugin-orchestrator/tests/helper.test.ts` | Тесты H1–H12 |

`quota-hold.ts`, `server.ts`, настройки, миграции и тексты `i18n` не меняются.

## Критерии и тесты

«Отказ» — `client/turn/rejected` с парным более новым `system/error` (`thread_command_failed`) после чистого `turn/completed`; текст `start refused`, `reason` не квотный, если не сказано иное.

**Входы.** «Все» — пять: `onThreadIdle`; `onThreadFailed` без сообщения; `onTurnFailed` без категории; `reconcile` с тредом в `idle`; `reconcile` с тредом в `error`. «Простой» — `onThreadIdle` и `reconcile` с тредом в `idle`.

| № | Журнал и сигнал | Входы | Ожидание | На базе |
|---|---|---|---|---|
| H1 | Отказ, затем `provider/error` с `rate-limit`; то же с `billing` | Все | `quota`, в строке `<категория> — start refused` | Падает |
| H2 | `provider/error` с `rate-limit` до отказа | Все | То же | Падает |
| H3 | Отказ без `provider/error`: (а) `reason` — `rate_limited`; (б) в тексте `usage limit reached` | Все | `quota` | Падает |
| H4 | Отказ без признаков квоты | Все | `failed`, в строке `start refused` | Падает |
| H5 | После чистого хода: (а) только `provider/error` с `rate-limit`; (б) `client/turn/rejected` без `system/error`; (в) `system/error` старше отказа; (г) другой `code` | Простой | `done`, строки нет | Проходит |
| H6 | Отказ, затем новый чистый ход | Простой | `done` | Проходит |
| H7 | Отказ, затем `client/turn/requested` с другим `requestId`: (а) исхода нет; (б) она отклонена без `system/error` | Простой | (а) `running`, строки нет; (б) `failed` с текстом первого отказа | Падает |
| H8 | Два отказа подряд, у каждого своя пара | Простой | `failed` с текстом новейшего | Падает |
| H9 | H4 и квота только в сигнале: (а) `thread.failed` с `429`; (б) `turn.failed` с категорией `quota_exceeded` | Свой у каждого | `quota`, в строке текст сигнала | Проходит |
| H10 | Ход закончен с ошибкой `boom`, `thread.failed` с `429` | `onThreadFailed` | `quota`, в строке текст сигнала | Падает |
| H11 | Отказ без `turn/completed` в хвосте, без признаков квоты | Все | `failed`, в строке `start refused` | Проходит |
| H12 | Исход из H4, затем ещё один `reconcile` | `onThreadIdle` | Строка вызвавшему одна, `threads.stop` вызван один раз | Падает |

H5, H6, H9 и H11 — защита от регресса, дефект они не ловят. H9 и H10 должны упасть, если убрать проверку сигнала (§55.8 п.3).

Столбец «На базе» проверен прототипом вне репозитория. Исполнитель прогоняет все тесты на базе заново.

## Проверки реализации

- **Правило отказа одно.** В `plugins/bb-plugin-orchestrator/src/helper.ts` нет своей проверки `client/turn/rejected`, в `turnTailVerdict` — тоже: обе функции вызывают `rejectedStartVerdict` [new].
- **Прежние тесты проходят без правок**, в том числе PLUG-176, PLUG-523, PLUG-552, PLUG-591 и PLUG-623. Нужна правка — вопрос координатору.
- **H5 действительно ловит ошибку.** Временно считать отказом любое `provider/error`, `system/error` или `client/turn/rejected` новее `turn/completed`: H5 должен упасть. Результат — в отчёте, замена в коммит не входит.
- `npm test`, `npx tsc --noEmit`, `NODE_ENV=test bash scripts/check-changed-plugins.sh` и Zero-Leak проходят. В отчёте — сколько тестов выполнено и сколько упало; на каждое падение — прогон того же теста на базе.
- Фикстуры синтетические (`thr_demo_*`, `req-1`): без идентификаторов, путей и адресов стенда.

## Приёмка на стенде

Первый после выкладки отказ на входе у помощника после чистого хода даёт `failed` или `quota` и строку вызвавшему с причиной. До такого случая критерий считается **непроверенным**, и отчёт так и пишет. Специально вызывать отказ не нужно.

## Вне объёма

- Ожидание позднего `provider/error`, как у исполнителей в `PLUG-639`: у помощника нет перевыпуска, исход влияет только на статус и строку.
- Отказ на входе без `turn/completed` в хвосте, где квоту называет только `reason` или более старый `provider/error`: остаётся `failed`.
- `turn/completed` со `status = "interrupted"`: остаётся `done`.

# Договор приёмки — устойчивость Gemini Web: отказ модели, ошибка сайта, хранение записей

Нормативный текст: `docs/specs/provider-web-gemini-inner-agent.md` r22 (§6 «Не-ответ модели», §7.4.1, §7.4.2 п. 5, §7.4.4, §7.4.6 «Ход с ошибкой сайта», §7.4.7, §9) и `docs/specs/provider-argon.md` r38 (§3.1, §3.4, §6 п. 33–36). Единый список шаблонов сторожа (§3.4 r37, §6 п. 32) закрывает PLUG-469; имя файла списка в спеке — `src/watchdog-patterns.mjs`, при другом имени в PLUG-469 спека правится под код тем же документным коммитом.

Все проверки — тесты в новых файлах: на базовом коммите их нет.

| № | Пункт | Файл и имя теста | Ожидание |
|---|---|---|---|
| D1 | Восемь живых фраз inner-agent §6 распознаются (включая «Я просто искусственный интеллект, работающий с текстом. Я не могу помочь вам с этим.»): шесть как `refused`, две («Sorry, something went wrong…», «I seem to be encountering an error…») как `errored` | `tests/model-refusal.test.mjs`: `live non-answers are recognised with their kind` | `ok` |
| D2 | Не распознаются: «не могу помочь: в задаче нет нужного приложения», «Произошла ошибка в тесте …: ожидалось 3», ответ длиннее 400 символов с фразой отказа, ответ с `<tool`, ответ с оградой кода, ответ из 5 предложений | тот же файл: `useful short answers are not non-answers` | `ok` |
| D3 | Распознавание идёт до разбора инструментов и конверта: не-ответ вместо вызова инструмента после раунда инструментов и не-ответ в режиме записи вместо конверта не порождают запрос исправления, `repairRounds` не растёт | тот же файл: `a non-answer is caught before tool and envelope parsing` | `ok` |
| D4 | Повтор шлёт ровно первый пакет хода и его файлы в новый чат: в отправленном сообщении нет истории обменов и результатов инструментов; `convId` сброшен; аккаунт не-ответа исключён при наличии другого свободного; в `exchanges.jsonl` есть запись `restart` | тот же файл: `the restart resends only the first package` | `ok` |
| D5 | После повтора `toolRounds` и `repairRounds` равны нулю, `refusalRetries` равен 1 и сохранён в записи хода, срок хода не изменился; восстановление хода не даёт второго повтора | тот же файл: `restart budgets are reset and the retry is counted once` | `ok` |
| D6 | Повторный не-ответ завершает ход `failed`: для `refused` — `model refused: … retried=yes`, для `errored` — `site error: source=answer … retried=yes`; аккаунт без кулдауна и парковки; событие `task:refused` в журнале | тот же файл: `a repeated non-answer fails the turn without touching the account` | `ok` |
| D7 | Задача без вердикта, задача записи и research-задача не возвращают не-ответ как ответ и не дают `passed`; в режиме записи рабочая копия не изменена | тот же файл: `a non-answer is never returned as the answer` | `ok` |
| D8 | Уведомление по признакам inner-agent §7.4.6 п. 1 не даёт `WEB_GEMINI_UNKNOWN_DIALOG` и попадает в `page.notices`; тот же элемент внутри `mat-dialog-container` или при видимом модальном фоне остаётся диалогом | `tests/site-error-turn.test.mjs`: `a site notice is not a dialog` | `ok` |
| D9 | Блок ошибки с кнопкой повтора в элементе ответа: кнопка нажимается один раз; после перехода и успешного ответа ход проходит | тот же файл: `a site error turn is retried once` | `ok` |
| D10 | Повторной ошибка считается только после перехода; повтор, не принятый за 10 с, и повторная ошибка дают `WEB_GEMINI_SITE_ERROR`, категорию `site-error` без кулдауна и парковки и строку `site error:`; драйвер не ждёт `STALL_MS` | тот же файл: `a repeated or unaccepted retry fails fast without parking the account` | `ok` |
| D11 | На ветке `dialog` маскированный текст сработавшего диалога — первый элемент `dialogs`, даже если диалог исчез к моменту сбора | тот же файл: `dialog evidence keeps the triggering dialog text` | `ok` |
| D12 | Сессия с ходом `failed` переживает `pruneJournal` после `state.retentionMs` и удаляется после `state.failedRetentionMs`; сессия без `failed` удаляется по прежнему сроку; `maxRecords` удаляет самые старые независимо от исхода; восстановление записи старше `state.retentionMs` отклоняется | `tests/failed-retention.test.mjs`: `sessions with a failed turn are kept longer for analysis only` | `ok` |
| D13 | `state.failedRetentionMs` меньше `state.retentionMs` заменяется на него; нечисловое, дробное и отрицательное значение — ошибка настроек | тот же файл: `failedRetentionMs is validated` | `ok` |
| D14 | Отсутствие модели в выборе на обоих сайтах пишет `modelCooldowns` на 6 ч и не меняет `parkedReason` и `cooldownUntilMs`; аккаунт выбирается для другой модели и не выбирается для этой; истёкшая запись удаляется при загрузке; `unlock` её снимает; файл состояния без поля читается как раньше | `tests/model-cooldown.test.mjs`: `a missing model cools the model, not the account` | `ok` |
| D15 | AI Studio: закреплённый аккаунт в кулдауне даёт строку `account unavailable: reason=cooldown until=…` без `driverCode`; строка `site error:` выдаётся только для ошибок драйвера и для не-ответа вида `errored` (`site error: source=answer`, inner-agent §6) | `tests/model-cooldown.test.mjs`: `a pinned account in cooldown is not a site error` | `ok` |
| D16 | Фикстуры тестов драйвера AI Studio берут playwright через `getPlaywright()`; в `tests/fixtures/` нет прямого `require("playwright")` | `tests/studio-capture.test.mjs`: `fixtures resolve the browser library like the driver` (тест читает исходники) | `ok` |
| D17 | Сессия с ходом `failed` старше `state.retentionMs` (удерживаемая только `failedRetentionMs`) не блокирует `session/new` в том же треде и рабочей копии: новая задача начинается с чистой сессии, запись не продолжается и остаётся для разбора (inner-agent §7.3 r23) | `tests/failed-retention.test.mjs`: `a forensic-only failed session does not block a new session` | `ok` |
| D18 | Повтор после не-ответа не списывает байты первого пакета второй раз: пакет больше половины потолка AI Studio при повторе не даёт `outgoing task context exceeds byte budget` (inner-agent §6 r23) | `tests/model-refusal.test.mjs`: `a refusal retry does not charge the package twice` | `ok` |
| D19 | Шесть живых фраз 5–6 декабря (inner-agent §6 r24) распознаются по частям предложения: пять как `refused`, «I encountered an error doing what you asked. Could you try again?» как `errored`; все восемь фраз D1 распознаются по-прежнему. Не распознаются: «Я не могу помочь вам с этим, файл не найден.», «Я просто языковая модель, но замечание одно: в строке 12 опечатка.», «Sorry, the diff is empty.», «Замечаний нет.» | `tests/model-refusal.test.mjs`: `live non-answers of 5-6 December are recognised by clauses` | `ok` |
| D20 | Задача с обязательным вердиктом: на короткий ответ не из списков («Не знаю, что с этим делать.») запрос исправления не отправляется (`repairRounds` равен 0), ход один раз начинается заново по D4; повтор завершает ход строкой `model refused: … retried=yes match=shape`, событие `task:refused` содержит `match: "shape"`; для фразы из списков в строке и событии `match=phrase` | тот же файл: `a short reply without the verdict is restarted, not repaired` | `ok` |
| D21 | Правило короткого ответа не задевает остальное: ответ длиннее 400 символов без вердикта получает запрос исправления как раньше; ответ из одной строки вердикта проходит; «Да.» в задаче без вердикта в режиме чтения возвращается как ответ; в режиме записи короткий ответ без конверта и без вызова инструмента перезапускает ход, рабочая копия не изменена | тот же файл: `the short-reply rule leaves valid and long answers alone` | `ok` |

D19–D21 добавлены ревизией r24 inner-agent §6 по сверке с журналом ходов 5–6 декабря: распознаватель r22 пропустил 29 из 74 живых не-ответов.

Фикстура для D8–D11 строится по разметке живой страницы: до написания тестов исполнитель или куратор сохраняет HTML элемента ответа с ошибкой и уведомления (снимок экрана случая 4 декабря лежит в записи хода `9335b74b465ba3623a5b823a275cad44`, но разметки там нет). Если поймать ошибку вживую не удаётся, фикстура строится по снимку экрана, а селекторы помечаются в спеке как непроверенные.

## Как проверять (вручную: ревьюер и куратор)

Размеченного блока команд для узла `checks` нет намеренно: пока не сделана PLUG-464, машина не может выполнить команду для каталога плагина. Из каталога `plugins/bb-plugin-provider-web-gemini`:

```text
env -u WEB_GEMINI_STATE_DIR -u ARGON_STATE_DIR NODE_ENV=test HOME=$(mktemp -d) PLAYWRIGHT_BROWSERS_PATH=/home/ubuntu/.cache/ms-playwright npm test
WEB_GEMINI_STATE_DIR=$(mktemp -d) PLAYWRIGHT_BROWSERS_PATH=/home/ubuntu/.cache/ms-playwright node --test --test-timeout=240000 tests/model-refusal.test.mjs tests/site-error-turn.test.mjs tests/failed-retention.test.mjs tests/studio-capture.test.mjs tests/model-cooldown.test.mjs
```

Обе команды: упавших и пропущенных тестов нет. Вторая до кода падает: файлов нет; после кода все названные в таблице тесты есть в её выводе со статусом `ok`.

Живая проверка после выкладки и обновления внешнего каталога сервера: одно ревью Neon High через оркестратор от раздачи до вердикта; при не-ответе модели в журнале есть `task:refused`, а строка исхода — `model refused:` или `site error: source=answer`, не формат вердикта.

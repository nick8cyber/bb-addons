# Договор приёмки — устойчивость Gemini Web: отказ модели, ошибка сайта, хранение записей

Нормативный текст: `docs/specs/provider-web-gemini-inner-agent.md` r21 (§6 «Шаблонный отказ модели», §7.4.1, §7.4.2 п. 5, §7.4.6 «Ход с ошибкой сайта», §7.4.7) и `docs/specs/provider-argon.md` r37 (§3.4, §6 п. 33–35). Единый список шаблонов сторожа (§3.4 r37, §6 п. 32) закрывает PLUG-469; имя файла списка в спеке — `src/watchdog-patterns.mjs`, при другом имени в PLUG-469 спека правится под код тем же документным коммитом.

Все проверки — тесты в новых файлах: на базовом коммите их нет.

| № | Пункт | Файл и имя теста | Ожидание |
|---|---|---|---|
| D1 | Пять фраз отказа из inner-agent §6 распознаются; ответ длиннее 400 символов с такой фразой, ответ с тегом `<tool` и ответ с оградой кода не распознаются | `tests/model-refusal.test.mjs`: `canned refusals are recognised only as short whole answers` | `ok` |
| D2 | После отказа запрос исправления не отправляется, `repairRounds` не растёт; ход один раз повторяется в новом чате, аккаунт отказа исключён при наличии другого свободного | тот же файл: `a refusal restarts the turn once in a new chat` | `ok` |
| D3 | Повторный отказ завершает ход `failed` строкой `model refused: chars=… generation=… rounds=… retried=yes`; аккаунт без кулдауна и парковки; событие `task:refused` в журнале | тот же файл: `a repeated refusal fails the turn without touching the account` | `ok` |
| D4 | Задача без вердикта и research-задача не возвращают отказ как ответ и не дают `passed` | тот же файл: `a refusal is never returned as the answer` | `ok` |
| D5 | Отказ после раундов инструментов: повтор начинает ход с пакета, счётчик раундов с нуля, `refusalRetries` сохранён в записи хода и переживает восстановление | тот же файл: `a mid-conversation refusal restarts from the package` | `ok` |
| D6 | Уведомление сайта без кнопок выбора («Что-то пошло не так» с «Подробнее» и «Отправить отзыв») не даёт `WEB_GEMINI_UNKNOWN_DIALOG` и попадает в `notices` записи доказательств | `tests/site-error-turn.test.mjs`: `a site notice is not a dialog` | `ok` |
| D7 | Блок ошибки с кнопкой повтора в элементе ответа: кнопка нажимается один раз, ожидание того же хода продолжается, при успешном ответе ход проходит | тот же файл: `a site error turn is retried once` | `ok` |
| D8 | Повторная ошибка даёт `WEB_GEMINI_SITE_ERROR`, категорию `site-error` без кулдауна и парковки, строку `site error:`; драйвер не ждёт `STALL_MS` | тот же файл: `a repeated site error fails fast without parking the account` | `ok` |
| D9 | На ветке `dialog` маскированный текст сработавшего диалога — первый элемент `dialogs`, даже если диалог исчез к моменту сбора | тот же файл: `dialog evidence keeps the triggering dialog text` | `ok` |
| D10 | Запись хода с исходом `failed` переживает `pruneJournal` после срока успешных записей и удаляется после `state.failedRetentionMs` | `tests/failed-retention.test.mjs`: `failed turn records outlive passed ones` | `ok` |
| D11 | Фикстуры тестов драйвера AI Studio берут playwright через `getPlaywright()`; в `tests/fixtures/` нет прямого `require("playwright")` | `tests/studio-capture.test.mjs`: `fixtures resolve the browser library like the driver` (тест читает исходники) | `ok` |

Фикстура для D6–D9 строится по разметке живой страницы: до написания тестов исполнитель или куратор сохраняет HTML элемента ответа с ошибкой и уведомления (снимок экрана случая 4 декабря лежит в записи хода `9335b74b465ba3623a5b823a275cad44`, но разметки там нет). Если поймать ошибку вживую не удаётся, фикстура строится по снимку экрана, а селекторы помечаются в спеке как непроверенные.

## Как проверять (вручную: ревьюер и куратор)

Размеченного блока команд для узла `checks` нет намеренно: пока не сделана PLUG-464, машина не может выполнить команду для каталога плагина. Из каталога `plugins/bb-plugin-provider-web-gemini`:

```text
node --test --test-timeout=240000 tests/model-refusal.test.mjs tests/site-error-turn.test.mjs tests/failed-retention.test.mjs tests/studio-capture.test.mjs
npm test
```

Первая команда: все названные тесты со статусом `ok`, упавших и пропущенных нет; до кода она падает. Вторая: полный набор без упавших.

Живая проверка после выкладки и обновления внешнего каталога сервера: одно ревью Neon High через оркестратор от раздачи до вердикта; при отказе модели в журнале есть `task:refused`, а строка исхода — `model refused:`, не формат вердикта.

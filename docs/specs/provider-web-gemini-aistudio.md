---
title: provider-web-gemini — провайдер «Gemini (AI Studio)»
status: draft
owner: coordinator
date: 2026-12-04
updated: 2026-12-08
revision: '7 (r7 — живой прогон 08.12: отказа доступа на двух аккаунтах `ultra` больше нет, первое настоящее ревью через AI Studio прошло, маршрут `arch-carbon` оркестратора переведён на этот провайдер по слову владельца, итоги в §10 п. 6; r6 — §8: поля строк не-ответа `model refused:` и `site error: source=answer` берутся из inner-agent §6 r24 и одинаковы на обоих сайтах; r5 — живой прогон 05.12: отсутствие модели даёт кулдаун модели на аккаунте, строка account unavailable для закреплённого аккаунта в кулдауне, не-ответ двух видов, итоги прогона в §10; r4 — аудит 05.12: §2 п. 6 подключение через customAgents, §8 строка model refused и единый список шаблонов сторожа; r3 — второе ревью спеки: полный текст ошибки хода проходит фильтр шаблонов сторожа, код SITE_LIMIT вместо QUOTA и категория site-limit, отсутствие модели закрывает модель на аккаунте сайта без парковки, отсутствие уровня Thinking — отказ запроса, строки stalled и unknown dialog без полей status и dialog, переполнение обязательными материалами как request too large, правило бюджета повторов; r2 — ревью спеки: строка исхода из фиксированного словаря без текста сайта, свой код у каждой ошибки драйвера, категории capture-failed, layout и site-error, предел перебора и бюджет ожидания для site-unavailable, бюджет пакета задачи под предел сообщения, парковка PERMISSION, живая приёмка без маршрута оркестратора; r1 — второй сайт одного пула по ADR-0053: раздельное здоровье аккаунта, ответ из перехваченного Markdown, запрет upload и research в задачах, категория site-unavailable)'
tags: [bb, plugins, provider-web-gemini, aistudio, acp, gemini]
---

# provider-web-gemini — провайдер «Gemini (AI Studio)»

Провайдер `acp-web-gemini-aistudio` отправляет запросы через веб-интерфейс `aistudio.google.com` под тем же вошедшим Google-аккаунтом пула, что и Gemini Web. Это запасной путь к тем же моделям, когда `gemini.google.com` отказывает или обрывает долгий ответ. Сервер, пул, аренда и журнал ходов общие с Gemini Web и описаны в [provider-argon.md](provider-argon.md) и [provider-web-gemini-inner-agent.md](provider-web-gemini-inner-agent.md). Здесь описано только то, чем AI Studio отличается. Решение и отвергнутые варианты — [ADR-0053](../adr/0053-web-gemini-aistudio-second-site.md).

Пути даны от `plugins/bb-plugin-provider-web-gemini`.

## 1. Границы

| Возможность | AI Studio | Причина |
|---|---|---|
| Обычный чат, продолжение разговора | да | — |
| Задача BB на чтение (ревью, аудит, архитектура) с инструментами чтения | да | — |
| Задача записи (`accept-edits`) | нет, отказ `AI Studio provider is read-only` | пишущий путь проверен только на Gemini Web |
| Research-задача (inner-agent §4.5–§4.6) | нет, отказ `not_started` с причиной `AI Studio provider does not support research tasks` | нет канала доказательств поиска |
| Скачивание файлов из ответа | нет, `files: []` | — |
| Сбор лимитов (`accounts-usage.json`) | нет | лимиты Gemini Web к AI Studio не относятся |

Драйвер выполняет только действия пользователя в интерфейсе: не подменяет заголовки, не вызывает внутренние адреса сайта, не решает капчи и не нажимает диалоги согласия.

## 2. Запуск

1. `index.mjs` регистрирует третьего провайдера: `id: "acp-web-gemini-aistudio"`, `displayName: "Gemini (AI Studio)"`, `badgeLabel: "AI Studio"`, `permissionModes: ["full"]`, `defaultPermissionMode: "full"`. В `acpLaunchSpec.env` добавляются `WEB_GEMINI_SITE=aistudio` и `WEB_GEMINI_HEADLESS=xvfb`. Оба значения `permissionCli` (`full` и `workspaceWrite`) равны `["--session-access=read-only"]`.
2. Скрипт сервера выбирает `resolveServerScript({ requireFiles: ["src/aistudio-driver.js"] })` (provider-argon.md §1). Привязанный к треду запуск использует тот же результат и добавляет `--bb-thread-id=<id>`.
3. Сервер читает сайт один раз: `SITE = "aistudio"`, если `WEB_GEMINI_SITE` без учёта регистра равен `aistudio`, иначе `"gemini"`. Других чтений переменной в сервере нет.
4. При `SITE = "aistudio"` сервер не стартует, если рядом нет `src/aistudio-driver.js` или `WEB_GEMINI_AISTUDIO_URL` задан и не проходит проверку §9.
5. `getDriver()` при `SITE = "aistudio"` загружает `src/aistudio-driver.js`. Переопределение `WEB_GEMINI_DRIVER_MODULE` для тестов действует для обоих сайтов.
6. На хосте без установленного плагина провайдер подключается отдельной записью `customAgents` плагина `provider-acp` (provider-argon.md §1 п. 10): `id: "web-gemini-aistudio"`, тот же скрипт сервера, в `env` — переменные записи Gemini Web плюс `WEB_GEMINI_SITE=aistudio` и `WEB_GEMINI_HEADLESS=xvfb`. Без такой записи провайдера в BB нет, даже если код и внешний каталог сервера обновлены.

## 3. Модели и настройки страницы

Список моделей сессии тот же, что у Gemini Web (provider-argon.md §2.1). Драйвер переводит имя в идентификатор AI Studio:

| Модель BB | Идентификатор AI Studio |
|---|---|
| `neon` | `gemini-4-neon` |
| `carbon` | `gemini-4-carbon` |
| `hydrogen` | `gemini-4-hydrogen` |
| `pro` | `gemini-3.1-pro-preview` |
| `flash-lite` | `gemini-3.5-flash-lite` |

Явный идентификатор вида `gemini-<…>` принимает только скрипт `scripts/aistudio-ask.mjs`. Имя без идентификатора даёт `WEB_GEMINI_AISTUDIO_MODEL_UNKNOWN` (§8) до обращения к странице. Драйвер AI Studio не бросает `ModelUnavailable` драйвера Gemini Web: все его отказы — `AiStudioError` с кодом из §8.

Перед отправкой драйвер по очереди проверяет и приводит страницу к запрошенному состоянию, и каждое значение перечитывает после изменения:

1. открывает свою вкладку на `/prompts/new_chat?model=<id>`; чужие вкладки не трогает;
2. проверяет вход и отсутствие капчи и диалогов (§8);
3. включает временный чат, если он не включён (`WEB_GEMINI_AISTUDIO_TEMPORARY=0` отключает);
4. выбирает модель. `WEB_GEMINI_AISTUDIO_MODEL_MISSING` бросается только по доказательству страницы: список моделей открыт, в нём видна хотя бы одна строка модели, и строки запрошенной модели нет. Список не открылся или пуст — `WEB_GEMINI_AISTUDIO_LAYOUT`;
5. выставляет уровень Thinking (`Low` / `Medium` / `High`); если у модели нет выбора уровня, в `meta.thinkingShown` пишется `null`; отсутствие запрошенного уровня в открытом непустом списке — `WEB_GEMINI_AISTUDIO_LEVEL_MISSING`;
6. выключает «Grounding with Google Search».

Несовпадение после изменения — ошибка вёрстки (§8), запрос не отправляется.

Правила тарифа Gemini Web (`carbon` только для `ultra`, provider-argon.md §3.3) к AI Studio не применяются. Модель доступна на аккаунте, если её нет в `accounts[<id>].sites.aistudio.lockedModels` и для неё нет действующего `sites.aistudio.modelCooldowns` (provider-argon.md §3.4 r38).

## 4. Разговоры

1. Разговор живёт во вкладке. Драйвер помечает вкладку синтетическим `convId` вида `aist-<accountId>-<uuid>` (`window.name = "bb-aistudio:<convId>"`) и оставляет её открытой. Следующее сообщение и раунды инструментов идут в ту же вкладку того же аккаунта.
2. При `WEB_GEMINI_AISTUDIO_TEMPORARY=0` чат сохраняется в истории аккаунта, и после первого ответа `convId` заменяется идентификатором из адреса `/prompts/<id>`, если страница его выдала.
3. Вкладка теряется при перезапуске Chrome, штатной уборке группы браузера (provider-argon.md §8.8), смене режима браузера (§8.9 там же) и по простою. Тогда драйвер возвращает `WEB_GEMINI_CONVERSATION_LOST`:
   - обычный чат получает ошибку с текстом о потере разговора, сервер сбрасывает `s.convId` и `s.backend`, следующее сообщение открывает новый чат без прежнего контекста;
   - задача BB получает одну повторную доставку сохранённого пакета в новый чат (inner-agent §7.3);
   - потеря вкладки посреди раунда инструментов завершает ход отказом.
4. Простаивающие вкладки закрываются через `WEB_GEMINI_AISTUDIO_TAB_IDLE_MS` (2 часа); одновременно остаётся не более трёх простаивающих вкладок. Уборка выполняется в начале каждой попытки под арендой аккаунта и трогает только вкладки с меткой `bb-aistudio:` того же origin.
5. Запись сессии и запись хода хранят `site`. Идентификатор разговора другого сайта при восстановлении отбрасывается (inner-agent §7.2).

## 5. Файлы

Проверка путей, корней и чувствительных имён — общая (provider-argon.md §2.4).

1. Режим `inline` (по умолчанию). Каждый файл читается как UTF-8 и добавляется к сообщению блоком с границами `<<<BB_FILE id=<24 hex> name=<JSON-строка имени>>>>` и `<<<BB_END_FILE id=<тот же id>>>>`; `id` случайный для каждого файла. Файл с нулевым байтом или символом замены отклоняется: `inline mode accepts UTF-8 text only`, без ротации.
2. Предел сообщения вместе с файлами — `WEB_GEMINI_AISTUDIO_MAX_INLINE_CHARS` (1 200 000 единиц UTF-16). Превышение — `WEB_GEMINI_AISTUDIO_INLINE_TOO_LARGE` до обращения к странице. **Бюджет пакета задачи подгоняется под этот предел:** при `SITE = "aistudio"` действующий `maxTotalBytes` внутреннего агента равен меньшему из настроенного значения и `WEB_GEMINI_AISTUDIO_MAX_INLINE_CHARS − 100 000` (inner-agent §4.4). Число единиц UTF-16 не превышает числа байтов UTF-8, поэтому пакет в пределах бюджета проходит предел сообщения; сборщик отрезает необязательные материалы по обычным правилам, а `request-size` остаётся только при переполнении обязательными. После вставки драйвер сверяет длину поля с длиной текста; расхождение — отказ, запрос не отправляется.
3. Режим `upload`: меню «+», пункт «Upload files», настоящий выбор файлов. Перед загрузкой клиент получает отдельное ACP-обновление с предупреждением: файлы сохраняются в Google Drive аккаунта и могут использоваться для улучшения продуктов Google. Загрузка подтверждается по каждой плашке вложения. Диалог `#copyright-acknowledgement-dialog` драйвер не нажимает и возвращает `WEB_GEMINI_AISTUDIO_UPLOAD_CONSENT`.
4. Режим выбирается опцией сессии `aistudio_files` (`inline` / `upload`, возвращается в `configOptions` только при `SITE = "aistudio"`) или переменной `WEB_GEMINI_AISTUDIO_FILES`. Выбор сохраняется в записи сессии.
5. **В ходе задачи BB режим всегда `inline`.** Если для сессии выбран `upload`, задача получает отказ `not_started` с причиной `AI Studio task turns do not upload files`; драйвер не вызывается. Пакет задачи и вложения в Google Drive не попадают.
6. При отмене во время загрузки драйвер убирает добавленные плашки. Если убрать не удалось, вкладка закрывается.

## 6. Ответ

1. Готовность: кнопка Run не в состоянии Stop, индикатора загрузки нет, появился новый ход модели с непустым текстом, идентификатор хода и длина текста не менялись три опроса подряд (опрос раз в 3 с).
2. Текст ответа драйвер получает пунктом «Copy as markdown» в меню хода. Событие `copy` перехватывается обработчиком в своей вкладке с `preventDefault`, системный буфер не используется. Обработчик ставится идемпотентно **перед каждым копированием**, а не только при создании вкладки.
3. Источник текста записывается в `textSource`: `aistudio-copy-markdown` или `aistudio-dom`.
4. **Ход задачи BB.** Ответом считается только перехваченный Markdown. Пустой перехват повторяется до трёх раз с паузой 700 мс. После трёх неудач ход завершается ошибкой `WEB_GEMINI_AISTUDIO_CAPTURE_FAILED` (§8); текст страницы ответом не становится.
5. **Обычный чат.** При пустом перехвате после трёх попыток ответом становится текст страницы с `textSource: "aistudio-dom"`.
6. Сравнение перехваченного текста с текстом страницы — только диагностика (`meta.copyMismatch`); на выбор источника оно не влияет.
7. Мысли читаются только из ходов модели, появившихся после отправки, и передаются в `onThoughtChunk` приращениями.
8. Правило п. 4 пересматривается после двухканальной пробы на живой странице (§10 п. 2): если текст страницы дословно сохраняет теги `<tool …/>`, блоки кода и таблицы, запасной источник в задаче может быть разрешён новой ревизией.

## 7. Отмена и сроки

1. При отмене или дедлайне драйвер нажимает Stop на странице и выходит с `ARGON_CANCELLED`.
2. Сервер ждёт выхода драйвера не дольше `WEB_GEMINI_AISTUDIO_STOP_WAIT_MS` (30 000 мс), удерживая аренду. Если драйвер не вышел, сервер закрывает вкладку попытки через CDP, затем отпускает аренду и закрывает ход; разговор этой вкладки считается потерянным.
3. При остановке сервера ожидание активных попыток — не более 30 с.
4. `WEB_GEMINI_AISTUDIO_STALL_MS` (1 800 000 мс): предел без изменений состояния страницы, пока модель работает; исход `WEB_GEMINI_STALLED`. `WEB_GEMINI_AISTUDIO_MAX_MS` (3 600 000 мс): потолок ожидания одного ответа; исход `WEB_GEMINI_STREAM_TIMEOUT`. Оба исхода — обрыв нашим драйвером.

## 8. Ошибки

Все эффекты на аккаунт пишутся в состояние сайта `aistudio` (provider-argon.md §3.1) и не меняют состояние сайта `gemini`, включая общее поле `tier`.

**Классификация только по коду.** Каждая ошибка драйвера AI Studio (`err.name === "AiStudioError"`) несёт код из таблицы. `classifyFailure` для такой ошибки смотрит только на код; текстовые правила матрицы provider-argon.md §3.4 к ней не применяются. `AiStudioError` без кода или с неизвестным кодом получает категорию `site-error`. Строка `site error:` выдаётся только для ошибок драйвера и для не-ответа вида `errored` (`site error: source=answer`, строка таблицы ниже): отказ сервера до драйвера получает строку `account unavailable:` или `provider error:` из таблицы и поле `driverCode` не несёт. Ошибки без этого имени (сбои playwright и CDP, общие ошибки с кодами `WEB_GEMINI_*`) классифицируются прежней матрицей provider-argon.md §3.4 (ветка `AiStudioError` в `classifyFailure` стоит первой). Поле `kind` у `AiStudioError` означает только подвид отказа из таблицы ниже (`capacity`, `throttled`, `internal`); внутренний класс ошибки драйвера, если он нужен, хранится в другом поле.

| Признак | Код | Категория | Кулдаун и парковка | Ротация | Начало строки исхода |
|---|---|---|---|---|---|
| «Model isn't available», «overloaded», «service is unavailable» | `WEB_GEMINI_AISTUDIO_UNAVAILABLE`, `kind: "capacity"` | `site-unavailable` | нет | п. 1 | `site unavailable (capacity):` |
| «Rate limit exceeded» | тот же код, `kind: "throttled"` | `site-unavailable` | нет | п. 1 | `site unavailable (throttled):` |
| «An internal error has occurred», «Network error» | тот же код, `kind: "internal"` | `site-unavailable` | нет | п. 1 | `site unavailable (internal):` |
| «quota exceeded» | `WEB_GEMINI_AISTUDIO_SITE_LIMIT` | `site-limit` | до времени сброса из текста; «daily» / «tomorrow» — 24 ч; иначе 60 с; потолок 24 ч; `parkedReason: "site-limit"` | да | `site limit reached:` |
| Модели нет в списке сайта на этом аккаунте | `WEB_GEMINI_AISTUDIO_MODEL_MISSING` | `model-missing` | кулдауна и парковки аккаунта нет; `sites.aistudio.modelCooldowns[<модель>]` на 6 ч (provider-argon.md §3.4 r38) | да | `model not offered:` |
| Уровня Thinking нет в списке модели | `WEB_GEMINI_AISTUDIO_LEVEL_MISSING` | `request-unsupported` | нет | нет | `thinking level not offered:` |
| У имени модели нет идентификатора сайта | `WEB_GEMINI_AISTUDIO_MODEL_UNKNOWN` | `request-unsupported` | нет | нет | `model has no site id:` |
| Переадресация на вход, «sign in» | `WEB_GEMINI_AISTUDIO_AUTH` | `auth-dead` | 7 сут, `parkedReason: "auth-dead"` | да | `sign-in required:` |
| Капча, «unusual traffic», диалог условий | `WEB_GEMINI_UNKNOWN_DIALOG` | `unknown-dialog` | 15 мин, `parkedReason: "unknown-dialog"` | по правилу provider-argon.md §3.4 | `unknown dialog:` |
| «unusual account activity», «Verify your account», «suspended» | `WEB_GEMINI_AISTUDIO_ACCOUNT_BLOCKED` | `human-action` | 7 сут, `parkedReason: "human-action"` | нет | `account blocked by site:` |
| «Permission denied» | `WEB_GEMINI_AISTUDIO_PERMISSION` | `human-action` | 1 ч, `parkedReason: "human-action"` | да | `permission denied by site:` |
| Блокировка ответа по безопасности | `WEB_GEMINI_AISTUDIO_SAFETY_BLOCKED` | `safety-blocked` | нет | нет | `answer blocked by site safety:` |
| Диалог согласия на загрузку | `WEB_GEMINI_AISTUDIO_UPLOAD_CONSENT` | `upload-consent` | нет | нет | `upload consent required:` |
| Сообщение больше предела или контекста модели | `WEB_GEMINI_AISTUDIO_INLINE_TOO_LARGE`, `WEB_GEMINI_AISTUDIO_CONTEXT_OVERFLOW` | `request-size` | нет | нет | `request too large:` |
| Вкладка разговора потеряна | `WEB_GEMINI_CONVERSATION_LOST` | `conversation-lost` | нет | нет | `conversation lost:` |
| Перехват Markdown не удался в задаче | `WEB_GEMINI_AISTUDIO_CAPTURE_FAILED` | `capture-failed` | нет | нет | `capture failed:` |
| Элемент страницы не найден, значение не выставилось | `WEB_GEMINI_AISTUDIO_LAYOUT` | `layout` | нет | нет | `page layout changed:` |
| Прочая ошибка страницы: неизвестное сообщение в ходе модели или уведомлении, вкладка ушла с сайта, чат сброшен, пустой ответ, ход модели не появился | `WEB_GEMINI_AISTUDIO_PAGE_ERROR` | `site-error` | нет | нет | `site error:` |
| Нет изменений дольше предела | `WEB_GEMINI_STALLED` | `transient` | нет | да | `stalled (<branch>):` |
| Превышен потолок ожидания | `WEB_GEMINI_STREAM_TIMEOUT` | `transient` | нет | да | `stream timeout:` |
| Не-ответ модели: отказ или текст ошибки (inner-agent §6) | — (распознаёт сервер, не драйвер) | — | нет | один повтор хода в новом чате | `model refused:` либо `site error: source=answer`; поля — по inner-agent §6 |
| Закреплённый или явно выбранный аккаунт недоступен: кулдаун, парковка, занят другим ходом | — (отказ сервера до драйвера) | — | нет | нет | `account unavailable: reason=<cooldown\|parked\|busy> until=<время ISO или ->` |
| Прочий отказ сервера до драйвера без кода | — | — | нет | нет | `provider error:` |

1. **`site-unavailable`: повторы и перебор.**
   - Повтор с ожиданием выполняет драйвер: по умолчанию 2 повтора через 60 и 120 с, для `throttled` задержки втрое длиннее (`WEB_GEMINI_AISTUDIO_UNAVAILABLE_RETRIES`, `WEB_GEMINI_AISTUDIO_UNAVAILABLE_DELAYS_MS`). Новый чат повторяется с чистой вкладки, продолжение — кнопкой «Rerun this turn» на ходе с ошибкой; если кнопка недоступна, сообщение отправляется заново с пометкой `meta.duplicatedUserMessage`.
   - Повторы разрешены в любом раунде хода, но суммарное ожидание повторов за ход ограничено `WEB_GEMINI_AISTUDIO_UNAVAILABLE_BUDGET_MS` (360 000 мс). Сервер передаёт драйверу остаток бюджета. Если задержка очередного повтора больше остатка, повтор не выполняется и попытка завершается отказом; ждать остаток драйвер не станет. Пример для `throttled`: первая задержка 180 с выполняется, вторая (360 с) больше остатка 180 с — второго повтора нет.
   - Ротация возможна только на первой отправке хода в новый чат. После первого `site-unavailable` в ходе сервер берёт **не более одного** нового аккаунта, какой бы ни была категория следующего отказа. Новый аккаунт получает одну попытку без повторов.
   - В раунде инструментов и в продолженном разговоре ротации нет: после исчерпания повторов ход завершается.
   - Исход хода — `failed`; строка исхода: `site unavailable (<kind>): accounts=<число> retries=<число> waited=<м>m<с>s`. Отмена и дедлайн прерывают ожидание.
2. **Сторож не должен увидеть шаблонов квоты ни в какой части ошибки.** Сторож оркестратора читает полный текст `Provider error: <сообщение>: <data JSON>` и ищет в нём подстроки `BUILTIN_QUOTA_PATTERNS` и `BUILTIN_UNAVAILABLE_PATTERNS` без учёта регистра. При `SITE = "aistudio"` действуют четыре правила:
   - Строка исхода хода задачи: `[web-gemini:failed] <начало из таблицы> <поля>`. Текст сайта в неё не входит; маскированный текст сайта лежит в записи доказательств и в журнале.
   - Поля после начала строки: для `request-size` — `chars=<число> limit=<число>` (при отказе до страницы), `bytes=<число> limit=<число>` (переполнение обязательными материалами на сборе, inner-agent §4.7 п. 7) или `tokens=<число> limit=<число>` (отказ модели, если страница сообщила числа); для `site limit reached` и `site unavailable` — счётчики из п. 1; для `stalled (<branch>)` — `noProgress=<м>m<с>s`; для строк не-ответа `model refused:` и `site error: source=answer` — поля inner-agent §6 «Реакция» (`chars`, `generation`, `rounds`, `retried`, у `model refused:` ещё `match`), те же, что на Gemini Web (r6); для остальных полей нет. В конце любой строки — `evidence=<короткий путь>` или `evidence=none`. Полей `status` и `dialog` из inner-agent §7.4.6 у AI Studio нет: исключения «признак лимита в статусе» и «диалог лимита» на этот сайт не распространяются.
   - Имена кодов, категорий и причин парковки AI Studio не содержат встроенных шаблонов сторожа. `error.data` хода содержит `outcome`, `reason`, `stage` и `driverCode`; поля `category` в нём нет. Список встроенных шаблонов — общий `WATCHDOG_PATTERNS` из `src/watchdog-patterns.mjs` (provider-argon.md §3.4 r37).
   - **Последний шаг перед отправкой любой ошибки хода** (и хода задачи, и обычного чата; и ошибок драйвера, и отказов сервера до драйвера, например причин сбора пакета с именем вложения): в `message` и во всех строковых значениях `data` каждое вхождение встроенных шаблонов без учёта регистра заменяется на `-` (шаг 2 фильтра inner-agent §7.4.6, без исключений для полей). Так `chars=1142950` уходит как `chars=11-50`, `turn-0429` — как `turn-0-`; точные числа и имена остаются в журнале и в записи доказательств.

   Итог: при любом отказе AI Studio сторож не ставит паузу `quota` и не помечает маршрут `unavailable`; задача получает `failed` и на уровне с `autoFallback` перевыпускается на следующий маршрут цепочки. Это запасной путь, ждать на нём незачем; кулдауны аккаунтов работают внутри пула. В обычном чате сообщение об ошибке дополняется маскированным текстом сайта и проходит тот же последний шаг.
3. В сводках `site-unavailable`, `site-limit`, `site-error`, `safety-blocked`, `human-action`, `model-locked` и `request-unsupported` — отказ сайта Google. `WEB_GEMINI_STALLED`, `WEB_GEMINI_STREAM_TIMEOUT`, `capture-failed` и `layout` — обрыв нашим драйвером.
4. Код ошибки драйвера передаётся клиенту в `error.data.driverCode` для всех категорий таблицы (после последнего шага п. 2).
5. Проверка входа `probeAuthHint` для AI Studio не выполняется: признак входа драйвер получает сам.
6. Доказательства обрыва собираются по inner-agent §7.4: то же расположение и имена файлов, схема `web-gemini-stall-evidence/1` с полем `site: "aistudio"`; неприменимые поля равны `null`. Видимый текст маскируется той же функцией `maskText`.

## 9. Переменные окружения

| Переменная | По умолчанию | Назначение |
|---|---|---|
| `WEB_GEMINI_SITE` | `gemini` | `aistudio` выбирает этот сайт; провайдер выставляет сам |
| `WEB_GEMINI_AISTUDIO_URL` | `https://aistudio.google.com` | Адрес для тестов с макетом. Допустимы только `https://aistudio.google.com` и `http://127.0.0.1:<порт>` / `http://localhost:<порт>`; иначе сервер не стартует |
| `WEB_GEMINI_AISTUDIO_TEMPORARY` | включён | `0` — сохранять чат в истории аккаунта |
| `WEB_GEMINI_AISTUDIO_FILES` | `inline` | Режим файлов обычного чата |
| `WEB_GEMINI_AISTUDIO_MAX_INLINE_CHARS` | `1200000` | Предел сообщения с файлами |
| `WEB_GEMINI_AISTUDIO_STALL_MS` | `1800000` | Предел без изменений при работающей модели |
| `WEB_GEMINI_AISTUDIO_MAX_MS` | `3600000` | Потолок ожидания ответа |
| `WEB_GEMINI_AISTUDIO_TAB_IDLE_MS` | `7200000` | Простой вкладки до закрытия |
| `WEB_GEMINI_AISTUDIO_STOP_WAIT_MS` | `30000` | Ожидание выхода драйвера после отмены |
| `WEB_GEMINI_AISTUDIO_UNAVAILABLE_RETRIES` | `2` | Число повторов на одну отправку (§8 п. 1) |
| `WEB_GEMINI_AISTUDIO_UNAVAILABLE_DELAYS_MS` | `60000,120000` | Задержки повторов |
| `WEB_GEMINI_AISTUDIO_UNAVAILABLE_BUDGET_MS` | `360000` | Суммарное ожидание повторов за ход |

## 10. Приёмка

1. Офлайн-тесты перечислены в provider-argon.md §6 п. 26–31. Тесты драйвера идут на локальном макете страницы и на стенде не пропускаются.
2. Живая приёмка на стенде выполняется куратором на публичных материалах (репозиторий `bb-addons`) и сохраняет доказательства:
   - Flash-Lite: новый чат, второй ход в той же вкладке, раунд инструмента `read_file`, отмена и следующий ход;
   - двухканальная проба: три ответа (с тегом `<tool …/>`, с блоком кода, с таблицей), для каждого сохранены перехваченный Markdown и текст страницы; итог пробы записывается в эту спеку новой ревизией;
   - ход AI Studio и следом ход Gemini Web на том же аккаунте: идентификатор группы браузера тот же, вкладка разговора жива;
   - после отказа AI Studio по нагрузке поля сайта `gemini` в `accounts-state.json` не изменились; после следующего хода Gemini Web блок `sites.aistudio` на месте;
   - Neon High прямым ходом ACP (`scripts/aistudio-acp-smoke.mjs`) с задачей ревью в форме оркестратора: пакет собран и закреплён на коммите, ответ и строка вердикта получены;
   - при отказе `site limit reached` в событии `provider/error` треда BB поле `errorInfo.category` не равно `rate-limit` и `billing` (сторож ставит паузу и по этому полю);
   - у двух аккаунтов пула совпадают списки моделей и уровней Thinking (проверка допущения для `WEB_GEMINI_AISTUDIO_LEVEL_MISSING`);
   - замер: сколько BB ждёт процесс ACP после `SIGTERM` до принудительного завершения; по замеру подтверждается или меняется `WEB_GEMINI_AISTUDIO_STOP_WAIT_MS` и потолок §7 п. 3.
3. Ход через маршрут оркестратора в приёмку не входит: провайдер получает доверие `public`, а orchestrator.md §33.0 запрещает public-маршруты на проектах вне `publicProjects`. Он проверяется после решения владельца о маршруте и о списке `publicProjects` либо после снятия блокировки (PLUG-460). Решение о маршруте для Carbon принято 8 декабря (п. 6).
4. Внешний каталог сервера на стенде обновляется вместе с плагином: рантайм-файлы скопированы, `cmp` чистый, включая `src/aistudio-driver.js`.
5. **Итог живого прогона 5 декабря (r5).** Драйвер на живой странице отработал настройку страницы: временный чат включён, Grounding выключен, модель и уровень выставлены, запрос отправлен. Google ответил «Permission denied. Please check your account permissions and project settings.» на трёх аккаунтах пула (два `pro`, один `ultra`); на странице баннер «Unlock Gemini 4 Neon». Провайдер отработал по §8: `human-action`, парковка сайта на 1 ч, поля сайта `gemini` не изменились, блок `sites.aistudio` пережил ход Gemini Web. Не проверены из-за отказа доступа: двухканальная проба (§6 п. 8), Neon High, совпадение списков моделей, `errorInfo.category`, `WEB_GEMINI_AISTUDIO_STOP_WAIT_MS`. Сервер в простое выходит по `SIGTERM` за 11 мс. До получения доступа аккаунтов к AI Studio маршрут в политику оркестратора не ставится.
6. **Итог живого прогона 8 декабря (r7).** Отказ «Permission denied» от 5 декабря на аккаунтах `ultra` не повторился. Запрос в одно слово, уровень `low`, 07:36–07:57 UTC: первый аккаунт `ultra` — Carbon ответил, Neon не ответил (сайт трижды показал «Model isn't available right now. Please wait a minute and try again.», повторы 60 и 120 с исчерпаны, исход `WEB_GEMINI_AISTUDIO_UNAVAILABLE`); второй аккаунт `ultra` — Carbon ответил, Neon ответил после одного повтора. Первое настоящее ревью через провайдера (10:44–11:00 UTC, Carbon, уровень `medium`, аккаунт `ultra`, тред оркестратора вне гейта): пакет 112 692 байта, основная часть ушла файлом; 10 отправок, 8 раундов инструментов из 8; `task:outcome` `passed` на стадии `verify`; строка вердикта получена (`CHANGES`, один блокер, по существу верный); 15 мин 42 с от сборки пакета до вердикта; отказов сайта по нагрузке не было. Тем же сообщением в Gemini Web на тех же аккаунтах в тот же день Carbon не ответил ни разу (заготовленная фраза; генерация без текста 120 с), Hydrogen ответил. Не проверены: штатный ход через маршрут оркестратора `arch-carbon` (п. 3; прогон 8 декабря шёл разовым пресетом вне гейта), аккаунты `pro` и без платного тарифа (часовой кулдаун `human-action` от 5 декабря истёк в тот же день, в выборе сайта они не заблокированы), Neon на задаче, двухканальная проба (§6 п. 8), `errorInfo.category`, `WEB_GEMINI_AISTUDIO_STOP_WAIT_MS`. По слову владельца от 8 декабря («Заменить Carbon через Gemini Web на AI Studio») маршрут `arch-carbon` политики оркестратора ведёт на этот провайдер: пресет с моделью `carbon`, `firstResponseSeconds: 600` — сборка пакета и первая отправка занимают до 3–4 минут, а при отказе по нагрузке драйвер сам ждёт ещё 60 и 120 с ([ADR-0069](../adr/0069-web-gemini-carbon-route-via-aistudio.md)). Маршруты Neon и Hydrogen остаются на Gemini Web; Neon через AI Studio в политику без отдельного решения владельца не вносится.

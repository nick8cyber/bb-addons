---
title: provider-web-gemini — провайдер «Gemini (AI Studio)»
status: draft
owner: coordinator
date: 2026-12-04
updated: 2026-12-04
revision: '1 (r1 — второй сайт одного пула по ADR-0052: раздельное здоровье аккаунта, ответ из перехваченного Markdown, запрет upload и research в задачах, категория site-unavailable)'
tags: [bb, plugins, provider-web-gemini, aistudio, acp, gemini]
---

# provider-web-gemini — провайдер «Gemini (AI Studio)»

Провайдер `acp-web-gemini-aistudio` отправляет запросы через веб-интерфейс `aistudio.google.com` под тем же вошедшим Google-аккаунтом пула, что и Gemini Web. Это запасной путь к тем же моделям, когда `gemini.google.com` отказывает или обрывает долгий ответ. Сервер, пул, аренда и журнал ходов общие с Gemini Web и описаны в [provider-argon.md](provider-argon.md) и [provider-web-gemini-inner-agent.md](provider-web-gemini-inner-agent.md). Здесь описано только то, чем AI Studio отличается. Решение и отвергнутые варианты — [ADR-0052](../adr/0052-web-gemini-aistudio-second-site.md).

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

## 3. Модели и настройки страницы

Список моделей сессии тот же, что у Gemini Web (provider-argon.md §2.1). Драйвер переводит имя в идентификатор AI Studio:

| Модель BB | Идентификатор AI Studio |
|---|---|
| `neon` | `gemini-4-neon` |
| `carbon` | `gemini-4-carbon` |
| `hydrogen` | `gemini-4-hydrogen` |
| `pro` | `gemini-3.1-pro-preview` |
| `flash-lite` | `gemini-3.5-flash-lite` |

Явный идентификатор вида `gemini-<…>` принимает только скрипт `scripts/aistudio-ask.mjs`. Имя без идентификатора даёт `ModelUnavailable`.

Перед отправкой драйвер по очереди проверяет и приводит страницу к запрошенному состоянию, и каждое значение перечитывает после изменения:

1. открывает свою вкладку на `/prompts/new_chat?model=<id>`; чужие вкладки не трогает;
2. проверяет вход и отсутствие капчи и диалогов (§8);
3. включает временный чат, если он не включён (`WEB_GEMINI_AISTUDIO_TEMPORARY=0` отключает);
4. выбирает модель; отсутствие модели в списке — `ModelUnavailable`;
5. выставляет уровень Thinking (`Low` / `Medium` / `High`); если у модели нет выбора уровня, в `meta.thinkingShown` пишется `null`; отсутствие запрошенного уровня в списке — `ModelUnavailable`;
6. выключает «Grounding with Google Search».

Несовпадение после изменения — ошибка вёрстки (§8), запрос не отправляется.

Правила тарифа Gemini Web (`carbon` только для `ultra`, provider-argon.md §3.3) к AI Studio не применяются. Модель доступна на аккаунте, если её нет в `accounts[<id>].sites.aistudio.lockedModels`.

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
2. Предел сообщения вместе с файлами — `WEB_GEMINI_AISTUDIO_MAX_INLINE_CHARS` (1 200 000 единиц UTF-16). Превышение — `WEB_GEMINI_AISTUDIO_INLINE_TOO_LARGE` до обращения к странице. После вставки драйвер сверяет длину поля с длиной текста; расхождение — отказ, запрос не отправляется.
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

Все эффекты на аккаунт пишутся в состояние сайта `aistudio` (provider-argon.md §3.1) и не меняют состояние сайта `gemini`.

| Признак | Код | Категория | Кулдаун и парковка | Ротация |
|---|---|---|---|---|
| «Model isn't available», «Rate limit exceeded», «overloaded», «service is unavailable», «An internal error has occurred», «Network error» | `WEB_GEMINI_AISTUDIO_UNAVAILABLE` | `site-unavailable` | нет | да, п. 1 ниже |
| «quota exceeded» | `WEB_GEMINI_AISTUDIO_QUOTA` | `rate-limit` | до времени сброса из текста; «daily» / «tomorrow» — 24 ч; иначе 60 с; потолок 24 ч; `parkedReason: "quota"` | да |
| Модели или уровня Thinking нет в списке | `WEB_GEMINI_MODEL_UNAVAILABLE` | `model-unavailable` | 6 ч, `parkedReason: "model-unavailable"` | да |
| Переадресация на вход, «sign in» | — | `auth-dead` | 7 сут, `parkedReason: "auth-dead"` | да |
| Капча, «unusual traffic», диалог условий | `WEB_GEMINI_UNKNOWN_DIALOG` | `unknown-dialog` | 15 мин, `parkedReason: "unknown-dialog"` | по правилу provider-argon.md §3.4 |
| «unusual account activity», «Verify your account», «suspended» | `WEB_GEMINI_AISTUDIO_ACCOUNT_BLOCKED` | `human-action` | 7 сут, `parkedReason: "human-action"` | нет |
| «Permission denied» | `WEB_GEMINI_AISTUDIO_PERMISSION` | `human-action` | нет | нет |
| Блокировка ответа по безопасности | `WEB_GEMINI_AISTUDIO_SAFETY_BLOCKED` | `safety-blocked` | нет | нет |
| Диалог согласия на загрузку | `WEB_GEMINI_AISTUDIO_UPLOAD_CONSENT` | `upload-consent` | нет | нет |
| Сообщение больше предела или контекста модели | `WEB_GEMINI_AISTUDIO_INLINE_TOO_LARGE`, `WEB_GEMINI_AISTUDIO_CONTEXT_OVERFLOW` | `request-size` | нет | нет |
| Вкладка разговора потеряна | `WEB_GEMINI_CONVERSATION_LOST` | `conversation-lost` | нет | нет |
| Перехват Markdown не удался в задаче | `WEB_GEMINI_AISTUDIO_CAPTURE_FAILED` | `transient` | нет | нет |
| Элемент страницы не найден, значение не выставилось | `WEB_GEMINI_AISTUDIO_LAYOUT` | `transient` | нет | нет |
| Нет изменений дольше предела, превышен потолок | `WEB_GEMINI_STALLED`, `WEB_GEMINI_STREAM_TIMEOUT` | `transient` | нет | да |

1. **`site-unavailable`.** На первом аккаунте хода (ACP `attempt = 1`) драйвер повторяет запрос: по умолчанию 2 повтора через 60 и 120 с, для «Rate limit exceeded» задержки втрое длиннее (`WEB_GEMINI_AISTUDIO_UNAVAILABLE_RETRIES`, `WEB_GEMINI_AISTUDIO_UNAVAILABLE_DELAYS_MS`). Новый чат повторяется с чистой вкладки, продолжение — кнопкой «Rerun this turn» на ходе с ошибкой; если кнопка недоступна, сообщение отправляется заново с пометкой `meta.duplicatedUserMessage`. Затем сервер берёт ещё один аккаунт с одной попыткой. После отказа на втором аккаунте ход завершается `failed` с причиной, начинающейся с `site-unavailable:` и содержащей текст отказа сайта. Третий аккаунт в одном ходу не берётся. Отмена и дедлайн прерывают ожидание.
2. В причине исхода `site-unavailable` нет слова `stalled`: это отказ Google. `WEB_GEMINI_STALLED`, `WEB_GEMINI_STREAM_TIMEOUT`, `WEB_GEMINI_AISTUDIO_CAPTURE_FAILED` и `WEB_GEMINI_AISTUDIO_LAYOUT` — сбои нашего драйвера и в счёт отказов Gemini не идут.
3. Коды `request-size`, `WEB_GEMINI_AISTUDIO_CAPTURE_FAILED` и `WEB_GEMINI_AISTUDIO_LAYOUT` передаются клиенту в `error.data.driverCode`.
4. Проверка входа `probeAuthHint` для AI Studio не выполняется: признак входа драйвер получает сам.
5. Доказательства обрыва собираются по inner-agent §7.4: то же расположение и имена файлов, схема `web-gemini-stall-evidence/1` с полем `site: "aistudio"`; неприменимые поля равны `null`. Видимый текст маскируется той же функцией `maskText`.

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
| `WEB_GEMINI_AISTUDIO_UNAVAILABLE_RETRIES` | `2` | Повторы на первом аккаунте |
| `WEB_GEMINI_AISTUDIO_UNAVAILABLE_DELAYS_MS` | `60000,120000` | Задержки повторов |

## 10. Приёмка

1. Офлайн-тесты перечислены в provider-argon.md §6 п. 26–30. Тесты драйвера идут на локальном макете страницы и на стенде не пропускаются.
2. Живая приёмка на стенде выполняется куратором и сохраняет доказательства:
   - Flash-Lite: новый чат, второй ход в той же вкладке, раунд инструмента `read_file`, отмена и следующий ход;
   - двухканальная проба: три ответа (с тегом `<tool …/>`, с блоком кода, с таблицей), для каждого сохранены перехваченный Markdown и текст страницы; итог пробы записывается в эту спеку новой ревизией;
   - ход AI Studio и следом ход Gemini Web на том же аккаунте: идентификатор группы браузера тот же, вкладка разговора жива;
   - после отказа AI Studio по нагрузке поля сайта `gemini` в `accounts-state.json` не изменились; после следующего хода Gemini Web блок `sites.aistudio` на месте;
   - Neon High через оркестратор: ревью спеки дошло до ответа и вердикта.
3. Зеркало стенда обновляется до первого запуска AI Studio: рантайм-файлы скопированы, `cmp` чистый, включая `src/aistudio-driver.js`.

# bb-plugin-provider-web-gemini

ACP-провайдер «Gemini Web» (`acp-web-gemini`, обратная совместимость: `acp-argon`) для bb поверх веб-интерфейса `gemini.google.com` без API-ключей.

Провайдер обслуживает семейство моделей веб-Gemini (химические элементы: `neon` [Gemini 4], `carbon`, `hydrogen` и др.).
Транспорт работает по JSON-RPC 2.0 (протокол ACP) через `acp-server.mjs` и управляет изолированными headless-профилями Chrome по Chrome DevTools Protocol (`playwright` или `playwright-core`).

Архитектурное решение и контекст: `docs/adr/0027-provider-argon-acp.md`.
Спецификация: `docs/specs/provider-argon.md`.

## Требования

- Google Chrome (системный `google-chrome-stable` или путь через `GEMINI_CHROME_BIN`);
- `playwright` или `playwright-core` (драйвер пробует сначала `playwright`, затем `playwright-core`);
- Пул аккаунтов (`pool.json`) с авторизованными профилями;
- `flock` (пакет `util-linux`) — обязателен на Linux для сериализации операций над маркерами групп браузера через `flock(2)` (PLUG-374); без него на Linux операции завершаются fail-closed ошибкой `BG_LOCK_UNAVAILABLE`.

## Модели и возможности

- **`Gemini 4 Neon`** (`neon`) — Глубокий анализ (модель по умолчанию; `argon` — псевдоним обратной совместимости).
- **`Gemini 4 Carbon`** (`carbon`) — Самые сложные задачи (тариф Ultra).
- **`Gemini 4 Hydrogen`** (`hydrogen`) — Повседневные дела.
- **`Gemini 3.1 Pro`** (`pro`) — Исследования.
- **`Gemini 3.5 Flash-Lite`** (`flash-lite`, псевдоним `fast`) — Быстрые ответы.
- Уровни рассуждений (`thought_level`): **Low**, **Medium**, **High** (`low`, `medium`, `high`).
- Потоковая передача чанков (`supportsStreaming: true`), отмена генерации (`supportsCancel: true`).

## Архитектура

1. **`index.mjs`**: манифест плагина BB (`export default function plugin(bb)`), регистрация основного провайдера `acp-web-gemini` и алиаса обратной совместимости `acp-argon` с возможностями потоковой передачи (`supportsStreaming: true`), отмены (`supportsCancel: true`), уровнями рассуждений `low`, `medium`, `high`.
2. **`acp-server.mjs`**: JSON-RPC 2.0 ACP-сервер (stdio). Управляет пулом аккаунтов (`pool.json`), файлом состояния и эксклюзивной аренды (`accounts-state.json`), разбором времени сброса квот, ротацией и корректным завершением с освобождением аренды при закрытии или `SIGTERM`.
3. **`src/gemini-driver.js`**: веб-драйвер на базе CDP (`playwright` или `playwright-core`), надёжная вставка больших промптов через `execCommand('insertText')`, отслеживание многоходовых ответов строго через `findTurnTarget` без утечки предыдущего ответа, парковка вкладки на `about:blank` в простое для нулевой фоновой нагрузки CPU.
4. **`src/profile-manager.js`**, **`bin/gemini.js`**, **`scripts/`**: утилиты ручного входа в аккаунты Google и управления пулом профилей.
5. **`src/aistudio-driver.js`**: второй драйвер — тот же вызов `sendPrompt`, но через веб-интерфейс `aistudio.google.com` (см. «Работа через AI Studio»). Chrome, пул, аренда и разбор ошибок общие с `gemini-driver.js` и `acp-server.mjs`.

## Универсальная настройка пула аккаунтов

Конфигурация пула задаётся файлом `pool.json` в каталоге состояния (`WEB_GEMINI_POOL_FILE` / `ARGON_POOL_FILE` или `~/.bb/plugins/provider-web-gemini/pool.json`, фолбэк: `~/.bb/plugins/provider-argon/pool.json`):

```json
{
  "accounts": [
    { "id": "acc1", "email": "user1@example.com", "profileDir": "~/.gemini-cli-profile", "cdpPort": 9222, "priority": 10, "tier": "pro" },
    { "id": "acc2", "email": "user2@example.com", "profileDir": "~/.gemini-cli-profile-2", "cdpPort": 9223, "priority": 10, "tier": "ultra" }
  ]
}
```

### Параметры аккаунтов:
- `id`: уникальный идентификатор профиля/аккаунта;
- `email`: контактный email (для информации);
- `profileDir`: путь к каталогу профиля Chrome (`~/` раскрывается автоматически);
- `cdpPort`: порт удалённой отладки Chrome CDP;
- `tier`: тариф аккаунта — `"pro"` (по умолчанию) или `"ultra"`. Запросы к модели Carbon направляются строго на Ultra-аккаунты. При запросах к Neon Pro-аккаунты вызываются первыми, сохраняя квоту Ultra для Carbon;
- `priority`: числовой приоритет аккаунта (по умолчанию `10`). Чем выше приоритет, тем раньше вызывается аккаунт. Значение `priority <= 0` полностью отключает аккаунт.

Также поддерживается обратная совместимость со структурой каталогов `$STATE_DIR/accounts/<label>/backend.json`.

**Выключение аккаунта — два действия**: удалить из `pool.json` И переименовать `accounts/<label>/backend.json` → `backend.json.disabled` (оба файла — независимые источники пула).

### Ручной логин нового аккаунта

Если `scripts/glogin.mjs` упирается в `signin/rejected` (антибот Google на холодном профиле), вход делает владелец через web-VNC: headed-хром под Xvfb на CDP-порту аккаунта + VNC-мост наружу через `bb connect expose`. Процедура и правила (гейт `/app` открывается только реальным кликом владельца; `Continue` на speedbump пароля пропускает смену; не закрывать окно Chrome) — в спецификации `docs/specs/provider-argon.md` §7 и `infra/provider-argon.md` в KB.

## Файлы, приложенные к сообщению

Файлы из сообщения (`resource_link` с `file://`, `localFile`, `image`) принимаются, если лежат в рабочей папке сессии, в её `additionalDirectories` или в папке вложений своего BB-треда — `$BB_THREAD_STORAGE/Attachments` (туда BB копирует файлы, приложенные к сообщению). Чувствительные файлы (`.env` и т. п.) отклоняются в любой из этих папок.

## Работа через AI Studio

Второй путь к тем же моделям: обычный веб-интерфейс `aistudio.google.com` под тем же вошедшим Google-аккаунтом из пула. Нужен, когда `gemini.google.com` отказывает, сбрасывает чат или молчит на долгих запросах (Neon, High).

Как включить:
- провайдер **`acp-web-gemini-aistudio`** («Gemini (AI Studio)») — тот же `acp-server.mjs` с `WEB_GEMINI_SITE=aistudio`; пул, `accounts-state.json` и аренда общие с обычным провайдером;
- либо переменная `WEB_GEMINI_SITE=aistudio` для любого запуска `acp-server.mjs`;
- либо без bb-треда: `node scripts/aistudio-ask.mjs --prompt-file запрос.md --out результат --account acc1` — берёт аренду аккаунта пула так же, как провайдер, и сохраняет ответ (`<out>.md`), журнал и `<out>-meta.json` (настройки, которые страница показала перед отправкой, время, аккаунт).

Что делает драйвер (только обычные действия в интерфейсе от имени вошедшего пользователя; заголовки браузера не подменяются, внутренние адреса AI Studio не вызываются, капчи не решаются):
1. открывает **свою вкладку** в Chrome аккаунта (чужие вкладки не трогает) на `/prompts/new_chat?model=<id модели>`;
2. проверяет вход и отсутствие капчи/диалогов; при входе/капче/условиях останавливается ошибкой (`not authenticated` / `unknown dialog`) и ничего не нажимает;
3. включает **Temporary chat** (разговор не сохраняется в историю аккаунта; Google оговаривает, что политика логирования действует и во временном чате), проверяет модель, выставляет уровень Thinking, **выключает Grounding with Google Search**;
4. вставляет запрос целиком и сверяет длину поля с длиной запроса;
5. отправляет Ctrl+Enter; пока кнопка Run в состоянии **Stop**, ждёт (не обрывает по короткой тишине; предел — `WEB_GEMINI_AISTUDIO_STALL_MS`/`_MAX_MS`);
6. перехватывает текст «Copy as markdown» в своей вкладке без системного буфера; при расхождении проверяет текст DOM. Вкладка разговора помечается synthetic `convId` и остаётся открытой для следующего хода.

Режим браузера: нужен оконный Chrome (`xvfb`). В `HeadlessChrome` AI Studio возвращает `Permission denied`; драйвер сообщает, что нужен оконный режим, и не ротирует аккаунт.

Файлы настраиваются опцией сессии `aistudio_files` или переменной `WEB_GEMINI_AISTUDIO_FILES`: `inline` (по умолчанию) добавляет UTF-8 текстовые файлы в сообщение с уникальными границами; бинарные файлы требуют `upload`. Режим `upload` использует меню «+» и настоящий file chooser. AI Studio предупреждает, что загрузки сохраняются в Google Drive и могут использоваться для улучшения продуктов Google; при неподтверждённом диалоге согласия драйвер останавливается и ничего не нажимает.

Продолжение идёт в помеченной вкладке того же аккаунта. Потеря вкладки даёт `WEB_GEMINI_CONVERSATION_LOST`; обычная сессия начинает следующий ход в новом чате, при восстановлении незавершённой задачи сервер один раз повторно доставляет сохранённый пакет. Потеря вкладки посреди обычного инструментального раунда завершает текущий ход ошибкой. Временный чат включён по умолчанию; `WEB_GEMINI_AISTUDIO_TEMPORARY=0` сохраняет чат и использует id из `/prompts/<id>`, если страница его выдала.

При отказе из-за нагрузки на первом аккаунте хода (ACP `attempt=1`) драйвер по умолчанию делает два повтора через 60 и 120 секунд. Каждый следующий аккаунт после ротации получает одну попытку без ожидания. При быстрых отказах Neon на двух аккаунтах весь ход занимает примерно 3–4 минуты, после чего оркестратор может перейти к запасной модели. Для Rate limit задержки втрое длиннее. Их задают `WEB_GEMINI_AISTUDIO_UNAVAILABLE_RETRIES` и список миллисекунд `WEB_GEMINI_AISTUDIO_UNAVAILABLE_DELAYS_MS` через запятую. Отмена и дедлайн прерывают ожидание. Для нового чата открывается чистая вкладка. В продолжении драйвер нажимает Rerun на ходе с ошибкой. Если кнопка недоступна, он повторно отправляет сообщение и отмечает это в метаданных. После исчерпания попыток действуют обычные правила ротации пула.

Провайдер запускает комплектный сервер с правами чтения. Файловые задачи записи возвращают ошибку. Сервер хранит сайт разговора в журнале. Диагностический снимок сохраняется при сбое в каталоге evidence со сроком хранения журнала.

Проверка без установки в bb: `node scripts/aistudio-acp-smoke.mjs --account acc1 --model flash-lite --thinking low` поднимает `acp-server.mjs` вручную с журналом аренды общего пула и отправляет один запрос по протоколу ACP.

## Переменные окружения

Поддерживаются как целевые переменные `WEB_GEMINI_*`, так и прежние `ARGON_*` для полной обратной совместимости:
- `WEB_GEMINI_FAKE=1` / `ARGON_FAKE=1`: офлайн-режим заглушки для тестов протокола (без запуска Chrome и пула).
- `WEB_GEMINI_STATE_DIR` / `ARGON_STATE_DIR`: путь к каталогу состояния (по умолчанию `~/.bb/plugins/provider-web-gemini`, фолбэк: `~/.bb/plugins/provider-argon`).
- `WEB_GEMINI_ORCHESTRATOR_DATA_DIR`: каталог данных оркестратора, используемый для приёма пакета аудита выкладки release-audit/release-<N>-audit.md (спека §4.7 п. 1). Точка входа index.mjs передаёт переменную в acpLaunchSpec.env из bb.server.experimental_dataDir. При её отсутствии поиск переходит к $BB_DATA_DIR/plugins/orchestrator, затем к ~/.bb/plugins/orchestrator.
- `WEB_GEMINI_POOL_FILE` / `ARGON_POOL_FILE`: путь к файлу пула (по умолчанию `$STATE_DIR/pool.json`).
- `WEB_GEMINI_BACKENDS` / `ARGON_BACKENDS`: JSON-массив описаний бэкендов в виде строки.
- `WEB_GEMINI_SEND_DEADLINE_MS` / `ARGON_SEND_DEADLINE_MS`: дедлайн негенерационных фаз хода — collect/delivery/verify/commit и фазовый бюджет авторетрая стола (по умолчанию 1 200 000 мс — 20 минут). На время стадии generation заменяется потолком `WEB_GEMINI_SESSION_CAP_MS`.
- `WEB_GEMINI_MAX_PROMPT_BYTES` / `ARGON_MAX_PROMPT_BYTES`: потолок размера исходящего промпта в байтах UTF-8 (по умолчанию `100000` — ниже порога ~120 КБ, на котором Chrome виснет на `insertText`; `0`/отрицательное — без лимита). При превышении текст задачи переливается в файл-вложение `pkg-<sessionId>-prompt-<ts>.md` (r22, PLUG-303); при ошибке записи файла — отказ `prompt too large: … exceeds limit …` до выбора аккаунта и аренды.
- `WEB_GEMINI_MAX_TOOL_ROUNDS` / `ARGON_MAX_TOOL_ROUNDS`: потолок раундов инструментов чтения за ход (по умолчанию 8; spec `provider-web-gemini-tools`).
- `WEB_GEMINI_MAX_MESSAGE_BYTES` / `ARGON_MAX_MESSAGE_BYTES`: потолок первого сообщения сессии с упакованными вложениями (по умолчанию 120 000 байт).
- `WEB_GEMINI_TOOL_TIMEOUT_MS` / `ARGON_TOOL_TIMEOUT_MS`: таймаут одного вызова локального инструмента (по умолчанию 15 000 мс).
- `WEB_GEMINI_USAGE_REFRESH_MS` / `ARGON_USAGE_REFRESH_MS`: интервал троттлинга сбора лимитов использования на аккаунт (по умолчанию 300 000 мс — 5 минут).
- `WEB_GEMINI_USAGE_TIMEOUT_MS` / `ARGON_USAGE_TIMEOUT_MS`: таймаут сбора лимитов после хода (по умолчанию 10 000 мс).
- `WEB_GEMINI_DEBUG` / `ARGON_DEBUG`: отладочное логирование сбора лимитов и драйвера.
- `WEB_GEMINI_STALL_MS` / `ARGON_STALL_MS`: таймаут отсутствия прогресса генерации — при видимом stop-button/busy, а также когда стоп-кнопка ушла, но готового контента нет (по умолчанию 120 000 мс — 2 минуты; fail fast с исходом stalled). Пока видна кнопка Stop, активный индикатор мышления или инструмента (.animated-thinking-content, .tool-status, статус «Searching the web» / «Ищу в интернете») считается признаком жизни и продлевает таймер стола до потолка SESSION_CAP_MS. Для thinking: high нижняя граница STALL_MS составляет 600 000 мс (10 минут), если переменная окружения не задаёт больше (PLUG-407).
- `WEB_GEMINI_SESSION_CAP_MS` / `ARGON_SESSION_CAP_MS`: абсолютный потолок длительности хода / генерации (по умолчанию 14 400 000 мс — 4 часа; пока есть прогресс, SEND_DEADLINE 20 мин к генерации не применяется).
- `WEB_GEMINI_SITE`: `gemini` (по умолчанию) или `aistudio` — какой веб-интерфейс использует драйвер (провайдер «Gemini (AI Studio)» выставляет `aistudio` сам).
- `WEB_GEMINI_AISTUDIO_URL`: базовый адрес AI Studio (по умолчанию `https://aistudio.google.com`; нужен тестам с макетом страницы).
- `WEB_GEMINI_AISTUDIO_TEMPORARY`: `0` — не включать временный чат (по умолчанию включён).
- `WEB_GEMINI_AISTUDIO_FILES`: `inline` — вставлять UTF-8 текстовые файлы в сообщение (по умолчанию); `upload` — загружать через AI Studio с предупреждением о Google Drive.
- `WEB_GEMINI_AISTUDIO_STALL_MS`: сколько ждать без изменений при кнопке Stop (по умолчанию 1 800 000 мс — 30 минут).
- `WEB_GEMINI_AISTUDIO_MAX_MS`: потолок ожидания одного ответа (по умолчанию 3 600 000 мс — 60 минут).
- `WEB_GEMINI_AISTUDIO_TAB_IDLE_MS`: время простоя вкладки разговора до автоматического закрытия (по умолчанию 2 часа; одновременно остаются не более трёх старых вкладок).
- `WEB_GEMINI_AISTUDIO_STOP_WAIT_MS`: сколько после отмены или дедлайна ждать выхода драйвера AI Studio, прежде чем закрыть ход и отпустить аренду (по умолчанию 120 000 мс; при остановке сервера — до 60 с). Пока драйвер не вышел, аренда аккаунта держится.
- `GEMINI_PARK_IDLE`: парковка вкладки на `about:blank` в простое (`1` по умолчанию, `0` для отключения).
- `GEMINI_PROFILE_DIR`: путь к каталогу профиля Chrome для одиночного профиля по умолчанию.
- `GEMINI_PROFILE`: имя или каталог профиля Chrome для одиночного профиля по умолчанию (по умолчанию `~/.gemini-cli-profile`).
- `GEMINI_CDP_PORT`: порт CDP для одиночного профиля по умолчанию (по умолчанию `9222`).
- `WEB_GEMINI_USE_BUNDLED=1` / `ARGON_USE_BUNDLED=1`: принудительное использование встроенного `acp-server.mjs`.
- `GEMINI_NO_AUTOSPAWN=1`: запрет авто-перезапуска Chrome.
- `BG_MARKER_LOCK_WAIT_MS`: таймаут ожидания блокировки маркера группы браузера в миллисекундах (по умолчанию `10000` мс / 10 с, PLUG-374).

**Разделение пула между OS-пользователями:** `profileDir` в `pool.json` должен быть абсолютным (`~` резолвится в HOME читающего процесса — `pool-add.mjs` пишет абсолютным); `STATE_DIR` общий с default-ACL `rwx` на каталог и `accounts/`; у второго юзера ставить `GEMINI_NO_AUTOSPAWN=1`.

## Тестирование

- Офлайн-тесты: `npm test` (`node --test tests/*.test.mjs`); `tests/aistudio-driver.test.mjs` гоняет драйвер AI Studio на локальном макете страницы в отдельном фоновом Chrome (нужны `google-chrome-stable` и `playwright-core`; без Chrome тесты пропускаются)
- Ручной дымовой тест с живым Chrome: `npm run test:live`

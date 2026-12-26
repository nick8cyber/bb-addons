# bb-plugin-provider-web-gemini

Плагин регистрирует три ACP-провайдера для BB без API-ключей: «Gemini (Web)» (`acp-web-gemini`), совместимый «Gemini (Argon)» (`acp-argon`) и «Gemini (AI Studio)» (`acp-web-gemini-aistudio`).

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

1. **`index.mjs`**: манифест плагина BB (`export default function plugin(bb)`), регистрация трёх провайдеров с возможностями потоковой передачи (`supportsStreaming: true`), отмены (`supportsCancel: true`), уровнями рассуждений `low`, `medium`, `high`.
2. **`acp-server.mjs`**: JSON-RPC 2.0 ACP-сервер (stdio). Управляет пулом аккаунтов (`pool.json`), файлом состояния и эксклюзивной аренды (`accounts-state.json`), разбором времени сброса квот, ротацией и корректным завершением с освобождением аренды при закрытии или `SIGTERM`.
3. **`src/gemini-driver.js`**: веб-драйвер на базе CDP (`playwright` или `playwright-core`), надёжная вставка больших промптов через `execCommand('insertText')`, отслеживание многоходовых ответов строго через `findTurnTarget` без утечки предыдущего ответа, парковка вкладки на `about:blank` в простое для нулевой фоновой нагрузки CPU.
4. **`src/profile-manager.js`**, **`bin/gemini.js`**, **`scripts/`**: утилиты ручного входа в аккаунты Google и управления пулом профилей.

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

### Порядок аккаунтов и ожидание занятого (`accountOrder`, `busyWaitMs`)

В корне `pool.json` можно задать порядок выбора аккаунтов и срок ожидания занятого аккаунта по модели (действуют одинаково на Gemini Web и AI Studio; без них поведение прежнее):

```json
{
  "accounts": [
    { "id": "acc1", "cdpPort": 9222, "priority": 10, "tier": "pro" },
    { "id": "acc2", "cdpPort": 9223, "priority": 15, "tier": "ultra" },
    { "id": "acc3", "cdpPort": 9224, "priority": 10, "tier": "pro" }
  ],
  "accountOrder": {
    "neon": ["*", "!acc2"],
    "default": ["acc1", "*"]
  },
  "busyWaitMs": {
    "carbon": 0,
    "default": 60000
  }
}
```

- `accountOrder`: ключ — id модели (`neon`, `carbon`, `hydrogen`, `pro`, `flash-lite`) или `default`. Элемент `*` обозначает остальные аккаунты пула, `!<id>` закрывает аккаунт для модели. Чтобы модель не занимала конкретный аккаунт ни при первом выборе, ни при перезапуске, используйте `["*", "!acc2"]` (список без `*` или с `!<id>` строгий). Строгий `default` действует и на Carbon: если в нём закрыт единственный Ultra-аккаунт, а своего ключа у Carbon нет, на Gemini Web модель останется без аккаунта.
- `busyWaitMs`: целое от `0` до `1200000` мс (действует на новые ходы задач; `0` — отказ сразу до сбора контекста, без настройки — прежние 130 с).
- После любой правки `accountOrder` или `busyWaitMs` запускайте проверку:

  ```bash
  node scripts/pool-add.mjs --check
  ```

  Запрет применён, только когда код выхода `0` и нужный аккаунт виден в выводе среди закрытых. Настройки читаются при старте и действуют на процессы, запущенные после правки.

Также поддерживается обратная совместимость со структурой каталогов `$STATE_DIR/accounts/<label>/backend.json`.

**Выключение аккаунта — два действия**: удалить из `pool.json` И переименовать `accounts/<label>/backend.json` → `backend.json.disabled` (оба файла — независимые источники пула).

### Ручной логин нового аккаунта

Если `scripts/glogin.mjs` упирается в `signin/rejected` (антибот Google на холодном профиле), вход делает владелец через web-VNC: headed-хром под Xvfb на CDP-порту аккаунта + VNC-мост наружу через `bb connect expose`. Процедура и правила (гейт `/app` открывается только реальным кликом владельца; `Continue` на speedbump пароля пропускает смену; не закрывать окно Chrome) — в спецификации `docs/specs/provider-argon.md` §7 и `infra/provider-argon.md` в KB.

## Gemini (AI Studio)

Выберите «Gemini (AI Studio)» в BB для чата или задачи на чтение. Провайдер запускает оконный Chrome под Xvfb с теми же профилями и общей арендой аккаунтов, что и Gemini (Web). Кулдауны, парковки и доступность моделей хранятся отдельно в `sites.aistudio`. Правило тарифа Ultra для Carbon действует в Gemini (Web). Для обслуживания здоровья AI Studio используйте `unpark <id|all> --site aistudio` и `unlock <id|all> [model] --site aistudio` в `acp-server.mjs`.

> [!IMPORTANT]
> Разговор привязан к вкладке Chrome. Перезапуск браузера, смена режима или уборка по простою могут закрыть вкладку. Обычный чат после этого продолжается в новой беседе: сервер прикладывает к ней прежнюю переписку. При восстановлении незавершённой задачи сервер один раз повторно доставляет сохранённый пакет в новый чат.

У задач AI Studio доступен только режим чтения. Задачи записи, research и задачи с выбранным режимом файлов `upload` получают `not_started`. Обычный чат принимает текстовые файлы в режиме `inline` или предлагает `upload` через меню AI Studio. Перед загрузкой в Google Drive появляется отдельное предупреждение, а диалог согласия остаётся пользователю.

Драйвер выключает Grounding with Google Search, проверяет модель и Thinking и получает ответ через «Copy as markdown». Задача требует перехваченный Markdown. Обычный чат после трёх пустых перехватов использует текст страницы. При отказе по нагрузке драйвер повторяет отправку в пределах бюджета хода. Первая отправка нового чата может сменить аккаунт один раз после такого отказа.

Для приёмки с авторизованным пулом есть `scripts/aistudio-acp-smoke.mjs`. Скрипт `scripts/aistudio-ask.mjs` читает запрос из файла, использует общую аренду аккаунта и сохраняет ответ и метаданные локально. Полный контракт описан в [спецификации AI Studio](../../docs/specs/provider-web-gemini-aistudio.md).

## Переменные окружения

Поддерживаются как целевые переменные `WEB_GEMINI_*`, так и прежние `ARGON_*` для полной обратной совместимости:
- `WEB_GEMINI_FAKE=1` / `ARGON_FAKE=1`: офлайн-режим заглушки для тестов протокола (без запуска Chrome и пула).
- `WEB_GEMINI_STATE_DIR` / `ARGON_STATE_DIR`: путь к каталогу состояния (по умолчанию `~/.bb/plugins/provider-web-gemini`, фолбэк: `~/.bb/plugins/provider-argon`).
- `WEB_GEMINI_ORCHESTRATOR_DATA_DIR`: каталог данных оркестратора, используемый для приёма пакета аудита выкладки release-audit/release-<N>-audit.md (спека §4.7 п. 1). Точка входа index.mjs передаёт переменную в acpLaunchSpec.env из bb.server.experimental_dataDir. При её отсутствии поиск переходит к $BB_DATA_DIR/plugins/orchestrator, затем к ~/.bb/plugins/orchestrator.
- `WEB_GEMINI_POOL_FILE` / `ARGON_POOL_FILE`: путь к файлу пула (по умолчанию `$STATE_DIR/pool.json`).
- `WEB_GEMINI_BACKENDS` / `ARGON_BACKENDS`: JSON-массив описаний бэкендов в виде строки.
- `WEB_GEMINI_SEND_DEADLINE_MS` / `ARGON_SEND_DEADLINE_MS`: дедлайн негенерационных фаз хода — collect/delivery/verify/commit и фазовый бюджет авторетрая стола (по умолчанию 1 200 000 мс — 20 минут). На время стадии generation заменяется потолком `WEB_GEMINI_SESSION_CAP_MS`.
- `WEB_GEMINI_MAX_PROMPT_BYTES` / `ARGON_MAX_PROMPT_BYTES`: потолок размера исходящего промпта в байтах UTF-8 (по умолчанию `100000` — ниже порога ~120 КБ, на котором Chrome виснет на `insertText`; на AI Studio по умолчанию `WEB_GEMINI_AISTUDIO_MAX_INLINE_CHARS`; `0`/отрицательное — без лимита). Результаты инструментов сверх предела в обычном чате сокращаются. При превышении текст задачи переливается в файл-вложение `pkg-<sessionId>-prompt-<ts>.md` (r22, PLUG-303); при ошибке записи файла — отказ `prompt too large: … exceeds limit …` до выбора аккаунта и аренды.
- `WEB_GEMINI_MAX_TOOL_ROUNDS` / `ARGON_MAX_TOOL_ROUNDS`: потолок раундов инструментов чтения за ход (по умолчанию 8; spec `provider-web-gemini-tools`).
- `WEB_GEMINI_MAX_MESSAGE_BYTES` / `ARGON_MAX_MESSAGE_BYTES`: потолок первого сообщения сессии с упакованными вложениями (по умолчанию 120 000 байт).
- `WEB_GEMINI_TOOL_TIMEOUT_MS` / `ARGON_TOOL_TIMEOUT_MS`: таймаут одного вызова локального инструмента (по умолчанию 15 000 мс).
- `WEB_GEMINI_USAGE_REFRESH_MS` / `ARGON_USAGE_REFRESH_MS`: интервал троттлинга сбора лимитов использования на аккаунт (по умолчанию 300 000 мс — 5 минут).
- `WEB_GEMINI_USAGE_TIMEOUT_MS` / `ARGON_USAGE_TIMEOUT_MS`: таймаут сбора лимитов после хода (по умолчанию 10 000 мс).
- `WEB_GEMINI_DEBUG` / `ARGON_DEBUG`: отладочное логирование сбора лимитов и драйвера.
- `WEB_GEMINI_STALL_MS` / `ARGON_STALL_MS`: таймаут отсутствия прогресса генерации без признаков генерации (стоп-кнопка и спиннер ушли, готового контента нет, либо цель потеряна без контента; по умолчанию 120 000 мс — 2 минуты; fail fast с исходом stalled). Пока видна кнопка Stop, активный индикатор мышления или инструмента (.animated-thinking-content, .tool-status, статус «Searching the web» / «Ищу в интернете») считается признаком жизни и продлевает таймер стола до потолка SESSION_CAP_MS. Для thinking: high нижняя граница STALL_MS составляет 600 000 мс (10 минут), если переменная окружения не задаёт больше (PLUG-407).
- `WEB_GEMINI_GENERATING_STALL_MS`: порог отсутствия прогресса в `thinking: low`/`medium`, пока на странице есть признак генерации (`hasStopButton || isBusyOrThinking`, по умолчанию 300 000 мс — 5 минут, не ниже `WEB_GEMINI_STALL_MS`; без псевдонима `ARGON_*`, PLUG-597).
- `WEB_GEMINI_GENERATING_STALL_MS_<MODEL>`: переопределение `WEB_GEMINI_GENERATING_STALL_MS` для конкретной модели (`<MODEL>` — id из `MODELS` заглавными буквами с `_` вместо `-`: `CARBON`, `NEON`, `HYDROGEN`, `PRO`, `FLASH_LITE`; не ниже `WEB_GEMINI_STALL_MS`; без псевдонима `ARGON_*`, PLUG-597).
- `WEB_GEMINI_GENERATING_FLIP_CAP_MS`: общий потолок ожидания в `thinking: low`/`medium` без содержательного прогресса при мигании признака генерации (по умолчанию `2 × GENERATING_STALL_MS` — 600 000 мс / 10 минут, не ниже `GENERATING_STALL_MS + STALL_MS`; без псевдонима `ARGON_*`, PLUG-597).
- `WEB_GEMINI_SESSION_CAP_MS` / `ARGON_SESSION_CAP_MS`: абсолютный потолок длительности хода / генерации (по умолчанию 14 400 000 мс — 4 часа; пока есть прогресс, SEND_DEADLINE 20 мин к генерации не применяется).
- `GEMINI_PARK_IDLE`: парковка вкладки на `about:blank` в простое (`1` по умолчанию, `0` для отключения).
- `GEMINI_PROFILE_DIR`: путь к каталогу профиля Chrome для одиночного профиля по умолчанию.
- `GEMINI_PROFILE`: имя или каталог профиля Chrome для одиночного профиля по умолчанию (по умолчанию `~/.gemini-cli-profile`).
- `GEMINI_CDP_PORT`: порт CDP для одиночного профиля по умолчанию (по умолчанию `9222`).
- `WEB_GEMINI_USE_BUNDLED=1` / `ARGON_USE_BUNDLED=1`: принудительное использование встроенного `acp-server.mjs`.
- `GEMINI_NO_AUTOSPAWN=1`: запрет авто-перезапуска Chrome.
- `BG_MARKER_LOCK_WAIT_MS`: таймаут ожидания блокировки маркера группы браузера в миллисекундах (по умолчанию `10000` мс / 10 с, PLUG-374).

**Разделение пула между OS-пользователями:** `profileDir` в `pool.json` должен быть абсолютным (`~` резолвится в HOME читающего процесса — `pool-add.mjs` пишет абсолютным); `STATE_DIR` общий с default-ACL `rwx` на каталог и `accounts/`; у второго юзера ставить `GEMINI_NO_AUTOSPAWN=1`.

### AI Studio

| Переменная | По умолчанию | Назначение |
|---|---|---|
| `WEB_GEMINI_SITE` | `gemini` | Провайдер AI Studio выставляет `aistudio` |
| `WEB_GEMINI_AISTUDIO_URL` | `https://aistudio.google.com` | Официальный адрес или `http://127.0.0.1:<порт>` / `http://localhost:<порт>` для макета |
| `WEB_GEMINI_AISTUDIO_TEMPORARY` | включён | `0` сохраняет чат в истории аккаунта |
| `WEB_GEMINI_AISTUDIO_FILES` | `inline` | Режим файлов чата, также выбирается опцией `aistudio_files` |
| `WEB_GEMINI_AISTUDIO_MAX_INLINE_CHARS` | `1200000` | Предел UTF-16 для сообщения с файлами. Бюджет пакета задачи на 100 000 единиц ниже этого предела |
| `WEB_GEMINI_AISTUDIO_STALL_MS` | `1800000` | Предел без изменений, пока модель работает |
| `WEB_GEMINI_AISTUDIO_MAX_MS` | `3600000` | Потолок ожидания ответа |
| `WEB_GEMINI_AISTUDIO_EMPTY_RECOVERY_MS` | `1200000` | Предел восстановления после пустого ответа (просьба и новый чат делят один предел) |
| `WEB_GEMINI_AISTUDIO_TAB_IDLE_MS` | `7200000` | Срок простоя вкладки. Драйвер сохраняет до трёх простаивающих вкладок |
| `WEB_GEMINI_AISTUDIO_STOP_WAIT_MS` | `30000` | Ожидание выхода драйвера после отмены. По истечении срока сервер закрывает вкладку перед освобождением аренды |
| `WEB_GEMINI_AISTUDIO_UNAVAILABLE_RETRIES` | `2` | Число повторов отправки при временном отказе сайта |
| `WEB_GEMINI_AISTUDIO_UNAVAILABLE_DELAYS_MS` | `60000,120000` | Задержки повторов, втрое длиннее для `throttled` |
| `WEB_GEMINI_AISTUDIO_UNAVAILABLE_BUDGET_MS` | `360000` | Общий бюджет ожидания повторов на ход |

## Тестирование

- Офлайн-тесты запускаются командой `WEB_GEMINI_STATE_DIR=$(mktemp -d) npm test`. Драйвер AI Studio работает с локальным макетом в браузере из `GEMINI_CHROME_BIN` / `CHROME_BIN` или Chromium из Playwright.
- Ручной дымовой тест с живым Chrome: `npm run test:live`

# bb-addons

Независимые плагины и темы оформления для [bb](https://getbb.app).

Установка любого плагина напрямую из этого репозитория:

```bash
bb plugin install git:https://github.com/nick8cyber/bb-addons.git@main --plugin ru
bb plugin install git:https://github.com/nick8cyber/bb-addons.git@main --plugin favorite-models
bb plugin install git:https://github.com/nick8cyber/bb-addons.git@main --plugin usage-pro
bb plugin install git:https://github.com/nick8cyber/bb-addons.git@main --plugin advisor
bb plugin install git:https://github.com/nick8cyber/bb-addons.git@main --plugin provider-agy
bb plugin install git:https://github.com/nick8cyber/bb-addons.git@main --plugin provider-web-gemini
bb plugin install git:https://github.com/nick8cyber/bb-addons.git@main --plugin pi-gateways
bb plugin install git:https://github.com/nick8cyber/bb-addons.git@main --plugin speak
bb plugin install git:https://github.com/nick8cyber/bb-addons.git@main --plugin compact-ui
bb plugin install git:https://github.com/nick8cyber/bb-addons.git@main --plugin tasks-pro
bb plugin install git:https://github.com/nick8cyber/bb-addons.git@main --plugin remote-pills
bb plugin install git:https://github.com/nick8cyber/bb-addons.git@main --plugin provider-icons
bb plugin install git:https://github.com/nick8cyber/bb-addons.git@main --plugin orchestrator
bb plugin install git:https://github.com/nick8cyber/bb-addons.git@main --plugin housekeeping
bb plugin install git:https://github.com/nick8cyber/bb-addons.git@main --plugin execution-defaults
bb plugin install git:https://github.com/nick8cyber/bb-addons.git@main --plugin dreaming
bb plugin install git:https://github.com/nick8cyber/bb-addons.git@main --plugin external-compact
bb plugin install git:https://github.com/nick8cyber/bb-addons.git@main --plugin file-download
bb plugin install git:https://github.com/nick8cyber/bb-addons.git@main --plugin hide-dispatched
```

Либо из локальной копии (удобно при разработке, так как bb автоматически подхватывает изменения при установке из каталога):

```bash
bb plugin install ./plugins/bb-plugin-ru
```

## Плагины

### `ru` — Русификатор

Переводит интерфейс bb на русский язык: словарь на 3140 записей, строго точные совпадения, поэтому текст диалогов, код, диффы и пользовательский ввод остаются нетронутыми. Кнопка с глобусом в подвале боковой панели переключает язык на лету.

Подробности и методика расширения словаря: [plugins/bb-plugin-ru/README.md](plugins/bb-plugin-ru/README.md).

### `favorite-models` ⭐

Позволяет отметить звёздочкой любимые модели любого провайдера и закрепляет их вверху списка выбора. Избранные модели группируются по провайдерам, хранилище нормализуется при чтении.

Подробности: [plugins/bb-plugin-favorite-models/README.md](plugins/bb-plugin-favorite-models/README.md).

### `provider-agy` — Antigravity

Запускает треды bb через `agy` (Antigravity CLI) как **нативный провайдер** на транспорте **`agy acp`** по умолчанию (`experimental_acpProviderBridge` + `src/acp-wrapper.ts`, режимы прав `["full", "accept-edits"]`; резервный `stream-json` остаётся за флагом `AGY_TRANSPORT=stream-json`). Требует наличия `agy` в PATH и авторизованного профиля `~/.gemini`.

Ключевые возможности:
- **Пул аккаунтов и видимость:** несколько аккаунтов Google, отдельный agy HOME для каждого; тред привязывается к наименее загруженному аккаунту, при коротком сбросе квоты (`preserveContextWaitMinutes`, по умолчанию 15 мин) ждёт на месте с сохранением контекста, а при длинном — переносит ход на свободный аккаунт. Статус и ручной выбор аккаунта живут внутри меню модели (`bb/session-options`) и на вкладке Info без наружных плашек ([ADR 0099](docs/adr/0099-provider-agy-account-pin-and-switch-visibility.md)).
- **Штатный протокол лимитов:** когда охлаждается весь пул, ACP завершает ход атомарным пакетом `provider.rateLimits (blocked)` (с конечным `resetsAtMs`) и `result` вместо `-32000`, передавая расписание повторов встроенному `provider-retry` (PLUG-621/622).
- **Обработка блокировок:** автоматическая изоляция и постоянная парковка при `VALIDATION_REQUIRED` и `tos-disabled`, 2-часовой кулдаун при региональных и `#3501` лицензионных отказах, предохранитель от массовой парковки.
- **Выбор аккаунтов с учётом каталога моделей:** опрос `agy models`, выбор аккаунта с поддержкой семейства запрашиваемой модели, приоритетные тиры.
- **Надёжность, сторож зависаний и сторож забытых фоновых команд:** встроенный повтор при 5xx, тайм-ауты тишины (15 мин без инструмента / 2 ч с инструментом) и сторож осиротевших фоновых команд на ACP: напоминание после 60 минут тишины с открытой командой и чистая остановка хода через 3-минутное окно ([ADR 0102](docs/adr/0102-provider-agy-orphan-command-watchdog.md)).
- **Сжатие контекста:** поддержка `/compact` и ручной фоллбэк сжатия при отказах.
- **Параллельные установки:** поддержка нескольких бинарников agy через реестр `agy-installs.json` ([спека](docs/specs/provider-agy-installs.md)).

Контракт и решения: [спека ACP](docs/specs/provider-agy-acp.md), [спека восстановления](docs/specs/provider-agy-recovery.md), [ADR 0002](docs/adr/0002-provider-agy-failure-recovery.md), [ADR 0003](docs/adr/0003-provider-agy-compaction-fallback.md), [ADR 0021](docs/adr/0021-provider-agy-acp-transport.md), [ADR 0030](docs/adr/0030-provider-agy-model-aware-accounts.md), [ADR 0033](docs/adr/0033-provider-agy-installs.md), [ADR 0072](docs/adr/0072-provider-agy-rotation-reset-keepalive-and-short-wait.md), [ADR 0099](docs/adr/0099-provider-agy-account-pin-and-switch-visibility.md), [ADR 0102](docs/adr/0102-provider-agy-orphan-command-watchdog.md), [plugins/bb-plugin-provider-agy/README.md](plugins/bb-plugin-provider-agy/README.md).

### `provider-devin` — Devin

Запускает треды bb через нативный ACP-провайдер `acp-devin`. Хуки восстанавливают правила треда после сжатия, скрывают исполнительские треды и связывают их с координатором. Включает discoverable RPC квот `provider-usage.v1`, четырёхфазный вотчдог хода и двухступенчатое самовосстановление сессии (`Stage 1` через `session/load` с сохранением контекста, `Stage 2` через `wedged-sessions.json` + `session/new`, PLUG-528). Для Devin-субагентов PLUG-438 задаёт SWE-2.1 (`swe-2-1-medium`) с reasoning `max` (PLUG-524 добавляет `claude-opus-5-5-medium` с `high`/`xhigh`/`max`), а [ADR 0088](docs/adr/0088-devin-swe-2-flash-simple-level.md) разрешает `swe-2-flash-medium` с `medium` для оркестратора на уровне `simple`.

Подробности: [спека](docs/specs/provider-devin.md), [ADR 0088](docs/adr/0088-devin-swe-2-flash-simple-level.md), [plugins/bb-plugin-provider-devin/README.md](plugins/bb-plugin-provider-devin/README.md).

### `provider-web-gemini` — Gemini Web (`acp-web-gemini`, `acp-argon`, `acp-web-gemini-aistudio`)

Регистрирует **три** ACP-провайдера без API-ключей через Chrome DevTools Protocol (`playwright` / `playwright-core`): **`acp-web-gemini`** (`gemini.google.com`), совместимый **`acp-argon`** и **`acp-web-gemini-aistudio`** (Google AI Studio). Используется пресетами оркестратора (`web-gemini-review`, `web-gemini-research`, ранее `argon-review`, `argon-research`).

- **Пул аккаунтов, порядок и ожидание занятого:** мульти-аккаунтный пул в `pool.json` с арендой на ход, раздельным здоровьем сайтов и настройками по модели `accountOrder` (включая строгие запреты `!<id>`) и `busyWaitMs` ([ADR 0097](docs/adr/0097-web-gemini-account-order-and-busy-refusal.md)).
- **Внутренний агент и инструменты чтения:** внутренний агент подготовки контекста и применения ответа ([ADR 0034](docs/adr/0034-provider-web-gemini-inner-agent.md)) вместе с раундами инструментов чтения ([спека инструментов](docs/specs/provider-web-gemini-tools.md)).
- **Уровни рассуждения и спасение пустого ответа:** трансляция `thought_level` (`low`, `medium`, `high`) в режимы Gemini (`fast`, `thinking`, `pro`); на AI Studio пустой ответ не теряет собранный контекст — выполняются до двух шагов восстановления (просьба в том же чате, затем новый чат с пакетом и результатами инструментов, [ADR 0098](docs/adr/0098-web-gemini-empty-answer-recovery.md)).
- **Гигиена ресурсов:** потоковая передача с изоляцией DOM (`findTurnTarget`), безопасная вставка длинных промптов, отмена кнопкой Stop и парковка неактивных вкладок в `about:blank` для 0% фоновой нагрузки CPU.

Подробности: [спека Gemini Web](docs/specs/provider-argon.md), [спека AI Studio](docs/specs/provider-web-gemini-aistudio.md), [спека внутреннего агента](docs/specs/provider-web-gemini-inner-agent.md), [спека инструментов](docs/specs/provider-web-gemini-tools.md), [ADR 0027](docs/adr/0027-provider-argon-acp.md), [ADR 0034](docs/adr/0034-provider-web-gemini-inner-agent.md), [ADR 0097](docs/adr/0097-web-gemini-account-order-and-busy-refusal.md), [ADR 0098](docs/adr/0098-web-gemini-empty-answer-recovery.md), [plugins/bb-plugin-provider-web-gemini/README.md](plugins/bb-plugin-provider-web-gemini/README.md).

### `pi-gateways`

Подключает к провайдеру `pi` по HTTP API пресеты **Google AI Studio**, **TokenRouter**, **OpenRouter**, **NVIDIA Build**, **Radeon Cloud**, бесплатные модели **OpenCode Zen** и шлюза **Kilo Code**, а также произвольные (**Custom**) эндпоинты без запуска тяжеловесных CLI-мостов. Управляет всеми записями `~/.pi/agent/models.json` и поддерживает adoption сторонних блоков с защитой от дрейфа и хранением ключей только по ссылкам (`!command` / `$VAR`).

Подробности: [plugins/bb-plugin-pi-gateways/README.md](plugins/bb-plugin-pi-gateways/README.md).

### `speak` 🔊

Кнопка озвучивания под каждым сообщением через **Gemini TTS** (`gemini-3.1-flash-tts-preview`) с выбором из 30 голосов (по умолчанию Kore). Markdown очищается до прозы: блоки кода пропускаются, ссылки читаются по меткам. Встроенный фоллбэк на браузерный Web Speech API при отсутствии сети или ключа.

Подробности: [plugins/bb-plugin-speak/README.md](plugins/bb-plugin-speak/README.md).

### `live-call` 📞 — голосовой звонок с координатором (бета)

Голосовой звонок реального времени с координатором bb через Gemini Live API: разговор, перебивание, чтение тредов и запуск агентов (только по слову «запускай»). Релей через сервер bb защищает IP клиента, а воспроизведение идёт через потоковый `AudioWorklet`-плеер 24 кГц ([ADR 0054](docs/adr/0054-live-call-worklet-playback-and-bridge-hardening.md)). **Четыре режима звонка**: координатору, по треду, по проекту с MCP-коннекторами из утверждённого реестра и по конкретному сообщению ([ADR 0026](docs/adr/0026-live-call-message-call.md)). Настраиваемый движок «Второго мозга» по умолчанию работает на **Gemini Helium** (`agy` / `high`), позволяет выбрать любой провайдер, модель и reasoning хоста и автоматически переходит на резерв **Gemini 3.5 Flash Lite** с общим списком ключей Gemini ([ADR 0089](docs/adr/0089-live-call-brain-engines.md)). Все записи и запуски проходят серверный шлюз подтверждения владельца (ADR-0012).

Подробности: [спека](docs/specs/live-call.md), [контракт](docs/specs/live-call-contract.md), [спека проектного мозга](docs/specs/live-call-project-brain.md), ADR [0005](docs/adr/0005-live-call-server-relay.md)–[0012](docs/adr/0012-live-call-voice-confirmation-rules.md), [0017](docs/adr/0017-live-call-project-brain.md), [0020](docs/adr/0020-live-call-fast-confirmation.md), [0026](docs/adr/0026-live-call-message-call.md), [0054](docs/adr/0054-live-call-worklet-playback-and-bridge-hardening.md), [0089](docs/adr/0089-live-call-brain-engines.md), [plugins/bb-plugin-live-call/README.md](plugins/bb-plugin-live-call/README.md).

### `voice-stt` 🎙️ — голосовой ввод Gemini STT Live Voice

[Единый список ключей Gemini и Groq](docs/voice-keys.md) открывается в настройках Gemini STT Live Voice → Ключи API.

Голосовой ввод текста для bb (`0.1.32`) в двух режимах:
- **Нативный микрофон** в строке ввода (`ai.voice.transcribe`): цепочка `Gemini Live → Codex → Groq` с пейсингом `30 с` + `1,25×` и подавлением штампов тишины Whisper.
- **Живая диктовка**: перетаскиваемая плавающая кнопка микрофона (тап, удержание, `Ctrl/Cmd+Shift+V`, `Esc`), выбор микрофона по устройству и тёплый микрофон `30 с` на десктопе (`micWarmSeconds`), теневой `MediaRecorder` с `0 мс` на мобильных без потери первых слов, `Screen Wake Lock`, живой реконнект при обрыве WebSocket и приоритет редактируемого отложенного сообщения (`queued-message`).

Подробности: [спека файловой цепочки](docs/specs/voice-stt.md), [спека живого режима](docs/specs/voice-stt-live.md), ADR [0014](docs/adr/0014-voice-stt-live-floating-button.md), [0016](docs/adr/0016-voice-stt-mic-capture.md), [0063](docs/adr/0063-voice-stt-zero-loss-dictation.md), [plugins/bb-plugin-voice-stt/README.md](plugins/bb-plugin-voice-stt/README.md).

### `privacy-blur`

Размытие конфиденциальных данных в интерфейсе bb в один клик (`Alt+Shift+P` или кнопка с глазом): скрытие email, ID, путей, токенов, доменов и IP для скриншотов и демонстрации экрана через CSS Custom Highlight API без изменения DOM.

Подробности: [plugins/bb-plugin-privacy-blur/README.md](plugins/bb-plugin-privacy-blur/README.md).

### `compact-ui`

Компактный список чатов в боковой панели (`experimental_threadList`): сворачивание старых корневых чатов за «Ещё N» / «Меньше», сортировка «Непрочитанные сверху» (`unreadFirst`) и зелёная точка непрочитанного успешного завершения (PLUG-479), мультивыбор (`Shift+клик` / `Shift+Cmd/Ctrl+клик`), групповые операции и перетаскивание пачки `dragThreadIds` (PLUG-627), сверка паритета с апстримом `npm run check:upstream`. Также несёт верхний ряд иконок навигации ([спека nav-icon-row](docs/specs/nav-icon-row.md)), ограничение высоты композера до трети экрана ([спека](docs/specs/composer-viewport-cap.md), [ADR 0019](docs/adr/0019-composer-viewport-cap.md)) и автосинхронизацию системной темы `System` ([ADR 0052](docs/adr/0052-system-theme-sync.md)).

Подробности: [спека](docs/specs/compact-ui.md), [спека nav-icon-row](docs/specs/nav-icon-row.md), [ADR 0052](docs/adr/0052-system-theme-sync.md), [plugins/bb-plugin-compact-ui/README.md](plugins/bb-plugin-compact-ui/README.md).

### `thread-timestamps`

Постоянное отображение точной даты и времени над сообщениями пользователя и ассистента в локальном часовом поясе.

Подробности: [plugins/bb-plugin-thread-timestamps/README.md](plugins/bb-plugin-thread-timestamps/README.md).

### `remote-pills`

Оформляет ссылки на треды других серверов bb (`https://<handle>.getbb.app/projects/<projectId>/threads/thr_<id>` и собственные VPN/туннельные домены или порты) точь-в-точь как штатные скруглённые чипы `.prompt-mention-pill`: капсула с иконкой `UserRound`, токенами активной темы (`--pill-surface`, `--pill-surface-border`, `--pill-foreground`, `--pill-icon`), выравниванием по базовой линии строки и переходом в один клик без вмешательства в дочерние React-узлы. Голые вставленные URL автоматически сворачиваются в `<host> · thr_<id>`.

Подробности: [спека](docs/specs/remote-pills.md), [ADR 0045](docs/adr/0045-remote-thread-pills.md), [plugins/bb-plugin-remote-pills/README.md](plugins/bb-plugin-remote-pills/README.md).

### `provider-icons`

Свои значки для ACP-агентов, объявленных вручную в настройке `customAgents` плагина `provider-acp`: без него BB рисует их все одинаковым «чемоданчиком». Для `acp-web-gemini` — синий глобус с жёлтой искрой, для `acp-web-gemini-aistudio` — фиолетовая четырёхлучевая искра. Запуск агентов не меняется.

Подробности: [спека](docs/specs/provider-icons.md), [ADR 0087](docs/adr/0087-provider-icons-for-hand-declared-acp-agents.md), [plugins/bb-plugin-provider-icons/README.md](plugins/bb-plugin-provider-icons/README.md).

### `tasks-pro`

Расширенная панель встроенного трекера задач bb: таблица с сортировкой и канбан-доска, 12 фильтров, поиск по токенам и сохранённые представления (строго read-only через RPC встроенного плагина `tasks` с кэшем `bb.storage.kv`, без прямого доступа к SQLite).

Подробности: [plugins/bb-plugin-tasks-pro/README.md](plugins/bb-plugin-tasks-pro/README.md).

### `orchestrator`

Универсальный плагин оркестрации задач и управления конвейером разработки как код. Автоматическая маршрутизация задач по уровням сложности, сторож квот и зависаний, фоновое автопродвижение по графу состояний.

Ключевые возможности:
- **Граф задач и очередь кодом (§27–§34):** Детерминированный конечный автомат узлов (`task_queue`, `task_transitions`), фоновый конвейер `run-queue`, фиксация TDD-договоров приёмки до написания кода, машинный узел верификации `checks` и автоматизированный жизненный цикл веток.
- **Иерархический режим графа по проектам (`workGraphProjects`, PLUG-361):** Проектные переопределения (`off` / `shadow` / `strict`). Строгая изоляция гарантирует, что режим `strict` в одном проекте не блокирует работу других проектов стенда, а для проектов в `off` соблюдается абсолютная тишина наблюдателя (0 накладных расходов).
- **Компактное меню роли и режима одобрения (PLUG-359):** Единый элемент в строке действий композера (`RoleApprovalMenu`), совмещающий выбор роли треда (`orchestrator`, `executor`, `auditor`, `researcher`, `architect`) и режима подтверждения владельца (`✅` Авто / `👤` Сам).
- **Защита критических настроек (PLUG-360, §32.3):** Машинный аудит изменений `workGraph`, `workGraphProjects`, `approvalMode` в `events` и `command_runs`, карточки владельцу `PluginInteractionRequest` с кнопками `[ Оставить ]` и `[ Вернуть прежнее значение ]` при смене вне меню, запрет модификации настроек из тредов агентов (`permission-denied: owner-only`).
- **Zero-Leak Sandbox (§33, ADR-0035):** Одноразовая песочница Snapshot Sandbox на базе Bubblewrap с RFC ASCII DLP-маскированием секретов для безопасного запуска публичных и бесплатных моделей.

Подробности: [plugins/bb-plugin-orchestrator/README.md](plugins/bb-plugin-orchestrator/README.md).

### `housekeeping`

Плановая уборка архивных тредов (включая выгрузку в холодное хранилище `.jsonl.zst` через `threads.coldStore` и опциональную очистку старых холодных файлов), рабочих копий/worktree, дисковых артефактов и временных каталогов с fail-closed проверкой защиты активных задач оркестратора и rescue-работы (включая метки давности `undeliveredRescueRecordedAtMs` из `orchestrator.housekeepingProtection`).

```bash
bb plugin install git:https://github.com/nick8cyber/bb-addons.git@main --plugin housekeeping
```

Подробности: [Спецификация](docs/specs/housekeeping.md), [ADR 0046](docs/adr/0046-housekeeping-policy-layer-over-native-retention.md), [README плагина](plugins/bb-plugin-housekeeping/README.md).

### `execution-defaults`

Централизованное серверное хранение дефолтов запуска (`permissionMode`, `reasoningLevel`, `serviceTier`, `model`) и безопасный проброс переменных окружения (`env`) для всех текущих и будущих провайдеров BB (включая суффиксные маски `acp-*`) по детерминированному каскаду `Global → Provider → Project`. Адаптирует пикеры под реальные возможности каждого провайдера, сохраняет ручной выбор пользователя в композере, подключает новые провайдеры с первого `message.dispatch` и защищает окружение жёстким denylist.

```bash
bb plugin install git:https://github.com/nick8cyber/bb-addons.git@main --plugin execution-defaults
```

Подробности: [Спецификация](docs/specs/execution-defaults.md), [ADR 0090](docs/adr/0090-execution-defaults-plugin.md), [README плагина](plugins/bb-plugin-execution-defaults/README.md).

### `usage-pro`

Мульти-аккаунтная панель и футер квот и таймеров сброса вместо штатного `provider-usage`:
- **OpenAI Codex** (нативный + Pi, дедупликация по каноническому аккаунту и ограниченный автоповтор `workspace_member_credits_depleted` через штатную очередь треда BB);
- **Claude Code** (окна сессии/недели и внешний переключатель биллинга `claude-key` между подпиской и API-токенами);
- **Google Antigravity** (`agy`-пул через родной `agy --output-format json -p /usage`, прямой режим `direct`, метки `install:` / `Parked:` / `Out of rotation`) и **Google AI Ultra через Pi** (`agy:pi-ultra`);
- **Devin** (`acp-devin` через discoverable RPC `provider-usage.v1`) и **Gemini Web** (`acp-argon`, читает `accounts-usage.json` от `provider-web-gemini`);
- агрегация **«Все машины»** по подключённым хостам с опциональными мини-полосами в футере.

Подробности: [спека аккаунтов](docs/specs/usage-account-display.md), [спека «Все машины»](docs/specs/usage-pro-all-machines.md), [спека claude-key](docs/specs/usage-pro-claude-key-toggle.md), [ADR 0004](docs/adr/0004-usage-account-display.md), [ADR 0029](docs/adr/0029-usage-pro-native-google-sources.md), [ADR 0067](docs/adr/0067-devin-usage-tracking.md), [ADR 0088](docs/adr/0088-devin-swe-2-flash-simple-level.md), [plugins/bb-plugin-usage-pro/README.md](plugins/bb-plugin-usage-pro/README.md).

### `advisor`

Независимый ревьюер тредов (поддерживаемый MIT-форк `salemsayed/bb-plugin-advisor`): проверяет работу до завершения, ведёт цепочки замечаний и показывает сбой ревью как недоступную проверку, а не одобрение. Обязательный русский вывод с автопереводом (`outputLanguage=ru`), компактная однострочная сворачиваемая карточка над композером с сеткой кнопок 2×2 на мобильных, валидация пар моделей и reasoning на `acp-devin` (`swe-2-1-medium` + `max`, `claude-opus-5-5-medium` + `high|xhigh|max`).

Подробности: [спека языка](docs/specs/advisor-language.md), [спека компактной карточки](docs/specs/advisor-compact-banner.md), [ADR 0001](docs/adr/0001-advisor-language-policy.md), [ADR 0005](docs/adr/0005-advisor-compact-banner.md), [plugins/bb-plugin-advisor/README.md](plugins/bb-plugin-advisor/README.md).

### `dreaming`

Двухфазная консолидация `bb memory` и Markdown-баз знаний: Pre-Scanner без LLM-токенов, 3-Gate планировщик `dream-sweep` (выключен по умолчанию), семантический синтез в скрытом `readonly`/`accept-edits` треде, 6-сигнальный REM/Deep-Sleep скоринг, бэкапы `dream_backups` с одношаговым `undo`, UI-панель и инспектор предложений с бейджем ожидающих, а также out-of-process read-only коннектор оркестратора.

Подробности: [спека](docs/specs/dreaming.md), [ADR 0085](docs/adr/0085-dreaming-plugin-architecture.md), [plugins/bb-plugin-dreaming/README.md](plugins/bb-plugin-dreaming/README.md).

### `external-compact`

Внешнее сжатие остывших тредов через AI Studio Gemini (настраиваемая `model`, по умолчанию `gemini-3.6-flash`, ротация общих ключей Gemini, иерархическая нарезка историй >800k токенов, явный отказ `too_large` без молчаливой обрезки). Показывает бейдж `⏳ compact?` при истёкшем кэше, переносит `reasoningLevel` в новый тред и отклоняет запуск до экспорта на `acp-devin` без известных модели или reasoning.

Подробности: [спека](docs/specs/external-compact.md), [plugins/bb-plugin-external-compact/README.md](plugins/bb-plugin-external-compact/README.md).

### `file-download`

Плашка явного скачивания файлов над предпросмотром в веб/PWA через `experimental_saveFile` (без автоскачивания при открытии, лимит 100 МБ), встроенное `<iframe>` PDF-превью при `navigator.pdfViewerEnabled` (одно чтение Blob на превью и загрузку) и разрешение удалённого `hostId` для источников `workspace`, `host` и `thread-storage`.

Подробности: [спека](docs/specs/file-download.md), [plugins/bb-plugin-file-download/README.md](plugins/bb-plugin-file-download/README.md).

### `hide-dispatched`

Автоматическое скрытие из сайдбара дочерних тредов (`parentThreadId`, кроме пользовательских форков при `hideForks=false`) и диспатчей отслеживаемых плагинов (`visibility: "hidden"`), управление через CLI `bb hide-dispatched status|on|off|sweep`.

Подробности: [спека](docs/specs/hide-dispatched.md), [plugins/bb-plugin-hide-dispatched/README.md](plugins/bb-plugin-hide-dispatched/README.md).

### `server-switcher` — Компактный переключатель серверов

Монохромная иконка в футере сайдбара открывает текущий сервер и все цели переключения в один клик. По умолчанию закрыт; без колец аватаров и вложенных списков. Офлайн-серверы неактивны. Поддерживаемый MIT-форк.

```bash
bb plugin install git:https://github.com/nick8cyber/bb-addons.git@main --plugin server-switcher --yes
```

Подробности и указание исходного проекта: [Server Switcher](plugins/bb-plugin-server-switcher/README.md).

## Темы оформления

### `arctic-ledger`

Контрастная синяя светлая тема с согласованной тёмной версией.

```bash
cp -r themes/arctic-ledger "$(bb theme dir)/"
bb theme set arctic-ledger
```

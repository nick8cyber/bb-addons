---
title: Провайдер Devin (bb-plugin-provider-devin)
status: implemented
date: 2026-12-10
updated: 2026-12-22
revision: 1.16 (2026-12-22, ADR-0088 — §11.1: оркестратору разрешена пара swe-2-flash-medium + medium для уровня simple; §11.2 п. 3: у этой модели нет опции reasoning, мост не требует её подтверждения для medium; advisor, Live Call и автоматизации без изменений; 1.15: 2026-12-13, PLUG-528, ADR-0076 — вводная §7, §7.1–§7.5 и §10: вотчдог хода acp-devin перекалиброван под SWE-2.1 (max) и Claude Opus 5.5 по форензике ложных обрывов — порог тишины модели BB_DEVIN_LLM_IDLE_MS по умолчанию 300000 мс вместо 75000; новая фаза активной компакции контекста (сигналы _cognition.ai/compaction, compaction_update, compaction_summary_chunk, _meta[<ns>/compaction]) с потолком BB_DEVIN_COMPACTION_MAX_MS [new] 600000 мс и четырёхфазный syncDevinTurnWatchdog; сброс подряд идущих рециклов хода при прогрессе итерации и суммарный потолок BB_DEVIN_MAX_TOTAL_TURN_RECYCLES [new] = 6; страйк stallStreak и запись в wedged-sessions.json только для итерации без до-отменного вывода и без сигнала компакции, прогресс попытки iterMadeProgress [new] учитывается строго отдельно от turnProducedOutput; обновление README плагина — на этапе реализации; договор приёмки acceptance/PLUG-528.md); 1.14 (2026-12-10, PLUG-524, ADR-0073 — §11: белый список пар (`model`, `reasoning`) для субагентов `acp-devin` в оркестраторе и скрытом ревьюере `advisor` расширен по решению владельца — к `swe-2-1-medium` + `max` добавлена `claude-opus-5-5-medium` + `high` | `xhigh` | `max`; таблица «Кто что проверяет», п. 4–5 и п. 7 раздела «Скрытый ревьюер `advisor`» (`followPrimaryModel`, `setHostModel`, `selectionIssue`, селектор модели и уровней в `app.tsx`), §11.2 п. 2 и строки приёмки §11.4; Live Call остаётся на `swe-2-1-medium` + `max`, стартовый `--model swe-2-1-medium` и проверка «применено == запрошено» (§11.2 п. 1, п. 3) не меняются; синхронно [orchestrator.md](orchestrator.md) §2.3 r34.48); 1.13 (2026-12-07 — §12.4 и «Новые сущности»: фильтр listResources для отключённых хостов без успешных наблюдений в этом процессе (entry.hostStatus === "connected" || lastObservedAt.has(entry.resourceId)), ошибка "Usage resource no longer exists." в getResource для неопубликованного ресурса, осознанный сброс in-memory карт наблюдений при перезагрузке плагина и подтверждение отсутствия дублирующего источника Devin в bb-plugin-usage-pro, PLUG-502, уточнение ADR-0067; 1.12 — §12.1, §12.2, §12.4 и «Новые сущности»: исходящий GetUserStatus всегда в бинарном application/proto без JSON/415-фолбэка, заголовок Authorization: Basic <apiKey> без base64 и маскирование Basic|Bearer в санитайзере, 7 полей exa.codeium_common_pb.Metadata с ide_name/extension_name = "chisel", диагностика JSON-ошибок Connect, PLUG-499, уточнение ADR-0067; 1.11 — §12.1, §12.2, §12.4 и «Новые сущности»: поддержка ключа windsurf_api_key в credentials.toml с приоритетом api_key → windsurf_api_key и защитой обоих имён секрета, PLUG-497, уточнение ADR-0067; 1.10 — §12: трекинг подписки и лимитов Devin через provider/usage и provider-usage.v1, PLUG-496, ADR-0067; 1.9 — вводная: модель субагентов описана как действующая с PLUG-438, а не как целевая, по аудиту выкладки; 1.8 — §11 — статус implemented: описание поведения до PLUG-438 переведено в прошедшее время по аудиту выкладки; вводная §11 — контракт реализован в PLUG-438; §11.1 — external-compact и скрытый ревьюер advisor описаны как реализованные, интерфейс настроек advisor сохраняет max для acp-devin / swe-2-1-medium сразу при выборе; §11.2 п. 1 — подтверждённый стартовый ID --model swe-2-1-medium без условия; §11.2 п. 5 — шаг 0 выполнен, ACP подтверждает оба поля; фикстура теста 13 — замена на model-a / model-b выполнена; 1.7 — §11.2 п. 4 — итог шага 0: ACP подтверждает оба поля, SDK 0.6.132 не даёт доступа к ответам вне моста; решение координатора — проверка внутри моста расширением генератора scripts/vendor-acp-bridge.mjs; 1.6 — §11.1 и §11.4 — гейт ревьюера advisor на acp-devin проверяет и модель swe-2-1-medium, а не только max; единая серверная проверка пригодности и поле selectionIssue в modelConfiguration; явный уровень advisorReasoning сверяется с каталогом провайдера ревьюера; свежее чтение reasoning в общем пути runReview; 1.5 — §11.1 и §11.4 — reasoning основного треда для ревьюера advisor читается свежим при каждом обзоре, не из кэша; наследование и гейт max только для acp-devin, остальные провайдеры без изменений; модель ревьюера хоста acp-devin без пары swe-2-1-medium + max отклоняется при сохранении, запись до миграции помечается непригодной; 1.4 — §11.1 и §11.4 — скрытый ревьюер advisor на acp-devin только с max, иначе unavailable; отказ external-compact до выгрузки истории и Gemini; голосовые start_thread/handoff_thread Live Call — интерактивные треды; 1.3 — §11.1–§11.4 — мост сверяет «применено == запрошено» для всех тредов, max обеспечивают вызывающие, фикстура теста 13; 1.2 — §11 контракт миграции Devin-субагентов, PLUG-438)
plugin: bb-plugin-provider-devin
---

# Провайдер Devin (`bb-plugin-provider-devin`)

Плагин подключает локальный `devin` CLI к `bb` по протоколу ACP через вендорную копию моста `plugins/bb-plugin-provider-devin/src/vendor/acp-bridge.js`, собираемую из `@get-bb/plugin-sdk@0.6.132` скриптом `scripts/vendor-acp-bridge.mjs` с вклейкой `plugins/bb-plugin-provider-devin/src/devin-dialect.js`, обёртку `host.ts` и пользовательские хуки `devin-hooks/`. С PLUG-438 Devin-субагенты запускаются на SWE-2.1 (`swe-2-1-medium`) с reasoning `max` (§11). С PLUG-524 субагенты оркестратора и скрытый ревьюер `advisor` также допускают `claude-opus-5-5-medium` с reasoning `high`, `xhigh` или `max` (§11.1, белый список пар); мозговые центры Live Call и стартовый аргумент процесса `--model` остаются на `swe-2-1-medium`.

Документ фиксирует контракты режима прав сессии, мягких служебных уведомлений, выбора бинарника CLI, фазового вотчдога хода, двухступенчатого восстановления сессии, прав доступа к локальному состоянию и защитных хуков.

## 1. Режим прав сессии (`permissionMode`)

### 1.1. Контекст

Мост запускает `devin acp` с флагом `--permission-mode` (`permissionCli` в `server.ts`), но `devin acp` не переносит этот флаг в создаваемую ACP-сессию: фактический режим задаётся опцией сессии `mode` из `configOptions` ответа `session/new`, `session/load` или `session/resume`.

### 1.2. Таблица соответствия `DEVIN_ACP_MODE_BY_PERMISSION_MODE`

| `permissionMode` | Значение `mode` в `devin acp` | Статус в мосте `0.6.132` |
| --- | --- | --- |
| `"accept-edits"` | `"accept-edits"` | Активный режим (`server.ts` объявляет `["accept-edits", "full"]`) |
| `"full"` | `"bypass"` | Активный режим |
| `"workspace-write"` | `"accept-edits"` | Защитное соответствие (схема декодера SDK нормализует `workspace-write` в `accept-edits`) |
| `"auto"` | `"smart"` | Защитное соответствие на уровне `applyDevinAcpSessionMode` (`buildAcpSessionParams` отклоняет `auto`) |

### 1.3. Правила применения

1. Сразу после `session/new` и сразу после успешного восстановления сессии (`session/load` или `session/resume`), до `selectAcpNativeModel` и первого `session/prompt`, мост вызывает `applyDevinAcpSessionMode`.
2. Функция ищет в `configOptions` опцию с `category === "mode"`, а при её отсутствии — с `id === "mode"`.
3. Если опция и целевое значение присутствуют в `option.options`, мост отправляет `session/set_config_option` (`sessionId`, `configId: option.id`, `value`) с таймаутом `ACP_SESSION_CONFIG_TIMEOUT_MS` и собственной pass-through схемой `{ safeParse(value) { return { success: true, data: value }; } }` без привязки к внутренним переменным бандла. Если ответ вернул обновлённый `configOptions`, `session.nativeConfig.configOptions` обновляется до вызова `selectAcpNativeModel`.
4. Если опции или значения нет, либо `session/set_config_option` вернул ошибку, мост пишет предупреждение в `stderr` и продолжает работу в режиме агента по умолчанию (fail-open).

## 2. Служебные уведомления не прерывают ход

В ACP нельзя вклинить сообщение в активный `session/prompt` без `session/cancel`. В базовом мосте `turn/steer` и непустая `session.queuedInputs` в `runTurn` вызывают `requestSteerCancel(session)`, обрывая текущую работу агента.

1. Вход считается мягким служебным уведомлением (`isBbSystemNotice(input) === true`), если первый текстовый блок начинается с `"[bb system]"` или `"[orchestrator]"`.
2. В `turn/steer` элемент добавляется в `session.queuedInputs` с полем `soft: isBbSystemNotice(params.input)`. Если `soft === true`, `requestSteerCancel(session)` **не вызывается** — уведомление дожидается естественного окончания текущего `session/prompt` и обрабатывается следующей итерацией цикла `runTurn`.
3. В `runTurn` после отправки `session/prompt` отмена запрашивается только при наличии жёсткого элемента в очереди: `if (session.queuedInputs.some((item) => item.soft !== true)) { requestSteerCancel(session); }`.

## 3. Центральная настройка `subagentsDisabled` и работа с `config.json`

`server.ts` объявляет булеву настройку `subagentsDisabled` (`default: false`) и передаёт в `providerOptions` флаг `providerSubagentsEnabled: ctx.settings.subagentsDisabled !== true`.

1. На запросах `thread/start`, `thread/resume`, `thread/fork` обёртка `host.ts` читает `params.options.providerOptions.providerSubagentsEnabled` и синхронизирует поле `subagents_enabled` в `~/.config/devin/config.json` через `src/subagent-gate.mjs`.
2. При `providerSubagentsEnabled === false`:
   - если конфиг отсутствует, создаётся каталог `~/.config/devin` (`0o700`, если создаётся впервые), записывается `{\n  "subagents_enabled": false\n}\n` с правами `0o600`, а в `<dataDir>/subagents-gate.json` сохраняется `{ "prior": null }`;
   - если `subagents_enabled` уже `false`, конфиг не меняется и снимок не создаётся;
   - иначе исходное значение (`true` или `null`, если ключа не было) однократно фиксируется в `<dataDir>/subagents-gate.json`, а в конфиг прописывается `"subagents_enabled": false`.
3. При `providerSubagentsEnabled === true`:
   - если `<dataDir>/subagents-gate.json` отсутствует, конфиг не трогается;
   - иначе восстанавливается прежнее значение (`true` либо удаление вставленного поля при `prior: null`) и снимок удаляется.
4. **JSONC-безопасность, симлинки и атомарность (`src/subagent-gate.mjs`, `host.ts`):**
   - Поиск корневой открывающей скобки `{` в `applyDisabled` пропускает BOM, однострочные (`// ...`) и блочные (`/* ... */`) комментарии JSONC и строковые литералы, чтобы `{` внутри комментариев не повреждала файл.
   - Перед записью целевой путь разрешается через `realpathSync` (если файл существует и является симлинком, запись идёт в целевой файл без уничтожения симлинка).
   - Если целевой файл уже существует, сохраняются его текущие права (`stat.mode & 0o777`); для вновь создаваемых файлов выставляется `0o600`.
   - Запись выполняется через уникальный временный файл `<realTarget>.<pid>.<random>.tmp` в `dirname(realTarget)` с последующим `renameSync` и удалением временного файла при ошибке.

## 4. Центральная настройка `memoryEnabled`

`devin acp` не предоставляет локального способа отключить облачную память (Memory Drive / auto-notes). Настройка `memoryEnabled` (`default: true`) передаёт `providerMemoryEnabled` в `providerOptions`. При `providerMemoryEnabled === false` `host.ts` пишет диагностическую строку в `<dataDir>/subagents-gate.log` и не вносит недокументированных полей в `config.json`.

## 5. Версия `@get-bb/plugin-sdk@0.6.132` и сборка вендорного моста

1. В `package.json` фиксируются:
   - `engines`: `"bb": ">=0.49.0"`, `"bbPluginSdk": ">=0.6.132"`, `"node": ">=22.5.0"` (бандл моста использует встроенный `node:sqlite`);
   - `dependencies`: `"@get-bb/plugin-sdk": "0.6.132"`, `"cross-spawn": "^7.0.6"`, `"zod": "^4.3.6"` — все внешние пакеты, импортируемые `src/vendor/acp-bridge.js` в рантайме (`Git`-установка плагина не ставит `devDependencies`).
2. `scripts/vendor-acp-bridge.mjs` собирает `src/vendor/acp-bridge.js` из `dist/provider-bridge-acp.js` пакета `@get-bb/plugin-sdk@0.6.132`:
   - все патч-якоря проверяются через `replaceOnce` (ровно одно совпадение, иначе ошибка сборки); устаревшие проверки импортов `0.4.87` удаляются;
   - `src/devin-dialect.js` использует только собственные уникально именованные импорты (`devinFsSync` из `"node:fs"`, `devinFsPromises` из `"node:fs/promises"`, `devinOs` из `"node:os"`, `devinPath` из `"node:path"`, `resolveDevinBin` из `../resolve-devin-bin.mjs`) без обращения к внутренним идентификаторам esbuild (`z51`, `fs4`, `path9`);
   - диалект регистрируется штатным вызовом `registerAcpDialect(DEVIN_ACP_DIALECT)` и добавлением `devin: DEVIN_ACP_DIALECT.id` в `DIALECT_IDS_BY_COMMAND`.

## 6. Динамический выбор бинарника Devin CLI (`src/resolve-devin-bin.mjs`)

Автообновление Devin CLI может переключить `~/.local/bin/devin` на регрессионный релиз (например, `3000.12.57`, где gRPC-стрим `GetChatMessage` обрывается без ответа), а ручной откат симлинка пользователем или установка новой здоровой версии должны подхватываться без перезапуска `bb` и при любом пересоздании процесса внутри живого треда.

### 6.1. Алгоритм `resolveDevinBin(options?)`

Список известных сломанных версий `KNOWN_BAD_VERSIONS` по умолчанию содержит `["3000.12.57"]` и может переопределяться переменной окружения `BB_DEVIN_KNOWN_BAD_VERSIONS` (список через запятую; пустая строка `""` отключает фильтр). Извлечение версии из реального пути бинарника (`realpathSync`) ищет сегмент `\d+\.\d+\.\d+` (покрывая как `~/.local/share/devin/cli/_versions/<ver>/bin/devin`, так и `/usr/local/lib/devin/<ver>/bin/devin`).

Порядок выбора:

1. **Явный пин `BB_DEVIN_BIN`**: если переменная задана и указывает на существующий исполняемый файл (`X_OK`, не директория), возвращается он безусловно.
2. **Активный бинарник пользователя (`~/.local/bin/devin`, затем `/usr/local/bin/devin`)**:
   - проверяется существование и права исполнения; путь раскрывается через `realpathSync` (в тестах системный путь `/usr/local/bin/devin` может переопределяться через переменную `BB_DEVIN_USR_LOCAL_BIN` по аналогии с `BB_DEVIN_STATE_DIR`);
   - если из раскрытого пути извлекается версия из `KNOWN_BAD_VERSIONS`, кандидат отклоняется;
   - иначе возвращается этот кандидат — ручной пин или откат симлинка `~/.local/bin/devin` пользователем имеет приоритет над более свежими каталогами в `_versions`.
3. **Автоматический откат по `~/.local/share/devin/cli/_versions/<ver>/bin/devin`** (когда активный симлинк указывает на версию из `KNOWN_BAD_VERSIONS` или отсутствует):
   - перебираются только реальные подкаталоги (`lstatSync(entry).isDirectory()`; симлинк `current`, `_download` и `_update.lock` отбрасываются), чьё имя строго удовлетворяет `^\d+\.\d+\.\d+$`;
   - исключаются версии из `KNOWN_BAD_VERSIONS`;
   - проверяется наличие непустого исполняемого файла `bin/devin` (`statSync(bin).isFile() && statSync(bin).size > 0` и `accessSync(bin, X_OK)`);
   - оставшиеся версии сортируются по убыванию числовых компонент `[major, minor, patch]`, возвращается старшая здоровая сборка.
4. **Крайний резерв**: если здоровых сборок не нашлось, но существовал отклонённый кандидат из п. 2, пишется предупреждение в `stderr` и возвращается он; иначе возвращается литерал `"devin"`.

### 6.2. Точки применения (внешние запросы и внутренние перезапуски)

1. **`server.ts`** вызывает `resolveDevinBin()` при формировании базового `acpLaunchSpec`.
2. **`host.ts`** перед передачей JSON-RPC сообщения в вендорный мост обновляет `acpLaunchSpec.command = resolveDevinBin()` по точным путям протокола `0.6.132`:
   - `params.options.providerOptions.acpLaunchSpec` — для `thread/start`, `thread/resume`, `thread/fork`, `turn/start`, `turn/steer`;
   - `params.providerOptions.acpLaunchSpec` — для `model/list`, `provider/health`, `provider/usage`, `provider/installation/status`, `provider/installation/run`.
3. **Внутри вендорного моста (`startAgentSession` и `reconcileExecutionSettings`):**
   - в самом начале `startAgentSession(request)` вычисляется булев признак `const isDevinLaunch = request.params.dialectId === "devin" || devinPath.basename(request.params.agent.command) === "devin"`; переменная `let params = request.params` при `isDevinLaunch === true` обновляется **до** вызовов `resolveAcpDialect`, `resolveAgentLaunchArgs` и `createBridgeAgentConnection`: `params = { ...params, agent: { ...params.agent, command: resolveDevinBin() } }`;
   - в `reconcileExecutionSettings(session, options)` **до** сборки `construction` сохраняется `const prevCommand = session.construction.agent.command` и вычисляется `const nextCommand = session.dialect.id === "devin" ? resolveDevinBin() : prevCommand`; в `construction` создаётся **новый вложенный объект** `agent: { ...session.construction.agent, command: nextCommand }` (без мутации `session.construction.agent`), а условие `nextCommand !== prevCommand` включается в булев флаг `restart`.

## 7. Фазовый вотчдог LLM-ответа и двухступенчатое восстановление сессии

В `devin acp` случаются зависания стрима `GetChatMessage`, когда `session/prompt` остаётся незавершённым бесконечно. При этом агент штатно не шлёт чанки во время выполнения инструментов (`exec`, MCP `advisor_review`) и ожидания разрешений пользователя.

Долгая тишина в ACP бывает и без зависания (PLUG-528, [ADR-0076](../adr/0076-devin-swe21-watchdog-compaction-and-recovery.md) [new]):
- `devin acp` буферизует аргументы вызова инструмента (`write`, `edit`, `apply_patch`, `exec`) до конца JSON-блока без промежуточных `session/update`: запись файла больше 25 КБ даёт 80–250 с тишины;
- холодный первый токен SWE-2.1 (`max`) на контексте 170k–220k токенов приходит через 67–75 с, на холодном `session/load` — через 75 с и больше;
- авто-сжатие контекста внутри `devin acp` идёт без чанков вывода и сообщается отдельными сигналами компакции (§7.2.1).

Поэтому порог тишины модели — 5 мин, компакция — отдельная фаза вотчдога со своим потолком, а восстановление различает попытки с прогрессом и без него (§7.4).

### 7.1. Область действия, таймеры, флаги сессии и поведение `onExit`

Вотчдог активен **только** при `session.dialect.id === "devin"` и `session.activePromptKind === "turn"`. Для `activePromptKind === "compaction"` и `"agent"` вотчдог никогда не взводится.

Таймауты и лимиты читаются функциями `plugins/bb-plugin-provider-devin/src/devin-dialect.js` при каждом взведении; некорректное значение переменной окружения молча заменяется значением по умолчанию:

| Функция | Переменная окружения и валидация | По умолчанию |
| --- | --- | --- |
| `getDevinLlmIdleMs()` | `BB_DEVIN_LLM_IDLE_MS`, если она не задана или пуста — резервный алиас `BB_DEVIN_TURN_IDLE_MS` (порядок приоритета не меняется); конечное число `> 0` | **`300_000` мс** (5 мин; до PLUG-528 — `75_000` мс) |
| `getDevinOpenWorkMaxMs()` | `BB_DEVIN_OPEN_WORK_MAX_MS`; конечное число `> 0` | `3_600_000` мс |
| `getDevinCancelGraceMs()` | `BB_DEVIN_CANCEL_GRACE_MS`; конечное число `> 0` | `10_000` мс |
| `getDevinCompactionMaxMs()` [new] | `BB_DEVIN_COMPACTION_MAX_MS` [new]; конечное число `> 0` | **`600_000` мс** (10 мин) |
| `getDevinMaxTotalTurnRecycles()` [new] | `BB_DEVIN_MAX_TOTAL_TURN_RECYCLES` [new]; принимается только `n = Number(v)` при `Number.isInteger(n) && n >= MAX_TURN_RECYCLES` | **`6`** |

Константа `MAX_TURN_RECYCLES = 2` сохраняется и означает число рециклов **подряд без прогресса** (§7.4 п. 1).

На объекте `session` при создании (`startAgentSession`) инициализируются:
- `devinIdleTimer: void 0` — ожидание ответа модели (`BB_DEVIN_LLM_IDLE_MS`, резервный алиас `BB_DEVIN_TURN_IDLE_MS`, по умолчанию `300_000` мс);
- `devinOpenWorkTimer: void 0` — страховочный верхний потолок для зависшего незакрытого `tool_call` без ожидания человека (`BB_DEVIN_OPEN_WORK_MAX_MS`, по умолчанию `3_600_000` мс = 60 мин, чтобы не прерывать длительные сборки, прогоны тестов и `advisor_review`; принятый компромисс: действительно повисший `tool_call` обнаруживается через этот интервал);
- `devinCompactionTimer: void 0` [new] — страховочный потолок фазы активного сжатия контекста внутри хода (`BB_DEVIN_COMPACTION_MAX_MS` [new], по умолчанию `600_000` мс = 10 мин; §7.2.1);
- `devinCompacting: false` [new] — агент сейчас сжимает контекст (последний сигнал компакции своей сессии имел статус `"started"` или `"in_progress"`, §7.2.1);
- `devinIterProgress: false` [new] — текущая попытка `session/prompt` уже дала живой прогресс (чанк вывода хода или сигнал компакции до отправки `session/cancel`); сбрасывается перед каждой отправкой `session/prompt` (§7.4 п. 1);
- `devinGraceTimer: void 0` и `devinCancelSentAtMs: void 0` — ожидание завершения `session/prompt` после отправки вотчдогом `session/cancel` (`BB_DEVIN_CANCEL_GRACE_MS`, по умолчанию `10_000` мс; жёсткий абсолютный потолок от момента `devinCancelSentAtMs` — `3 * BB_DEVIN_CANCEL_GRACE_MS`);
- `devinCancelSent: false` — монотонный булев флаг вызова `session/prompt`: выставляется в `true` в момент отправки вотчдогом `session/cancel`. На объекте сессии, чей процесс завершается или пересобирается после срабатывания вотчдога, `devinCancelSent` **не сбрасывается никогда** (новый объект сессии создаётся со значением `false`; сброс в `false` допустим только на живом невышедшем процессе `!session.connection.exited`, когда `session/prompt` штатно завершился с любым `stopReason !== "cancelled"`);
- `replayedLastUserTurnText: ""` и `replayedPrevUpdateKind: void 0` — явно инициализированные поля для накопления полного текста последнего пользовательского сообщения при `session.loading === true`.

**Обработка `connection.onExit` при `session.devinCancelSent === true`:**
После штатной проверки `if (!wasCurrent || session.stopping || session.providerThreadId === "") { removeSession(session); return; }` добавляется **отдельная ветка без вызова `removeSession(session)`**:
```js
if (session.devinCancelSent) {
  return;
}
```
Благодаря этому:
1. падение CLI во время `devinGraceTimer` или принудительный `kill()` не вызывают ложный `emitSessionError` и не сбрасывают `activePromptKind` до пересборки (`session.reset` не отправляется);
2. сессия остаётся в `sessionsByBbThreadId` с `session.connection.exited === true` — поэтому `thread/stop` находит сессию во время восстановления, а после остановки по `MAX_TURN_RECYCLES` следующий пользовательский `turn/start` штатно находит сессию через `liveSessionForThread` и пересобирает её через `reconcileExecutionSettings`.

Функция **`disarmDevinTurnWatchdog(session)`** синхронно очищает **все четыре** таймера (`devinIdleTimer`, `devinOpenWorkTimer`, `devinCompactionTimer` [new], `devinGraceTimer`), сбрасывает `session.devinCompacting = false` [new] и вызывается безусловно:
1. в `setActivePromptKind(session, null)`;
2. в `stopSession(session)` (в том числе по `thread/stop`) и `releaseSession(session)`;
3. в `finally` вокруг `await promptResult` в `runTurn`.

Поэтому ни при штатном завершении хода, ни при `thread/stop`, ни при выходе из `runTurn` по ошибке `devinCompactionTimer` [new] не остаётся взведённым.

### 7.2. Фазовая синхронизация (`syncDevinTurnWatchdog(session)`)

Признаком прогресса модели считается `isTurnOutputUpdate(update) === true` (множество `TURN_OUTPUT_UPDATE_KINDS` SDK: `agent_message_chunk`, `agent_thought_chunk`, `tool_call`, `tool_call_update`, `plan`). Служебные события (`usage_update`, `available_commands_update`, `current_mode_update`) таймеры не перезапускают.

Сигнал компакции своей сессии (§7.2.1) тоже считается прогрессом агента для вотчдога и восстановления, но не является выводом хода: множество `TURN_OUTPUT_UPDATE_KINDS` и счётчик `session.turnOutputCount` его не учитывают.

Точки вызова `syncDevinTurnWatchdog(session)`:
1. сразу после `session.promptRequestPending = true` (и при `!session.connection.exited`: `session.devinCancelSent = false; session.devinCancelSentAtMs = void 0`) перед отправкой `session/prompt` в `runTurn`;
2. в `emitSessionUpdate(session, update, rawUpdate)` **после** `session.model.applySessionUpdate(rawUpdate)` (при `isTurnOutputUpdate(update) === true` или изменении `agentTurnHasOpenWork(session)`);
3. при добавлении и удалении записи в `session.pendingPermissions` (`handlePermissionRequest`, `cancelPendingPermissions`);
4. при добавлении и удалении записи в `session.pendingElicitations`;
5. в `handleAgentNotification` при сигнале компакции своей сессии до отправки `session/cancel` (§7.2.1 п. 3) [new].

Правила четырёхфазного `syncDevinTurnWatchdog(session)` (при `activePromptKind === "turn"`, `promptRequestPending === true`, `!session.stopping`, `!session.devinCancelSent`, `!session.connection.exited`); фазы проверяются сверху вниз, срабатывает первая подходящая:

| Фаза (условие) | `devinIdleTimer` | `devinOpenWorkTimer` | `devinCompactionTimer` [new] |
| --- | --- | --- | --- |
| 1. `pendingPermissions.size > 0` или `pendingElicitations.size > 0` (ждём человека) | **Снят** | **Снят** | **Снят** |
| 2. `session.devinCompacting === true` [new] (агент сжимает контекст) | **Снят** | **Снят** | **Перевзведён** на `getDevinCompactionMaxMs()` [new] → `onDevinTurnWatchdogTrigger(session, "compaction")` |
| 3. `model.hasUnfinishedToolCalls() === true` (идёт `exec` / MCP-вызов без ожидания человека) | **Снят** | **Перевзведён** на `getDevinOpenWorkMaxMs()` → `"open_work"` | **Снят** |
| 4. иначе (ждём GetChatMessage от модели) | **Перевзведён** на `getDevinLlmIdleMs()` → `"llm_idle"` | **Снят** | **Снят** |

Каждый вызов `syncDevinTurnWatchdog(session)` в фазах 2–4 перезапускает таймер своей фазы с полным интервалом: в фазах 3–4 — на каждом `isTurnOutputUpdate`, в фазе 2 — на каждом сигнале компакции `"started"` или `"in_progress"`.

В `onDevinTurnWatchdogTrigger(session, kind)` к существующим проверкам фазы (`"llm_idle"` при `agentTurnHasOpenWork(session)`, `"open_work"` при `!session.model.hasUnfinishedToolCalls()`) добавляется защита `if (kind === "compaction" && !session.devinCompacting) { syncDevinTurnWatchdog(session); return; }` [new]: устаревший таймер компакции не отменяет ход, а лишь пересинхронизирует фазу.

#### 7.2.1. Сигналы компакции (`inspectDevinCompactionSignal`) [new]

Авто-сжатие контекста внутри `devin acp` (на 184k–210k токенах) идёт без чанков вывода. В мосте `0.6.132` функция `handleAgentNotification` до PLUG-528 отбрасывала все уведомления с `method !== "session/update"`, а сигналы компакции внутри `session/update` не входят в `TURN_OUTPUT_UPDATE_KINDS` — `devinIdleTimer` убивал сессию посреди компакции.

1. **Чистая функция `inspectDevinCompactionSignal(method, params)` [new]** в `src/devin-dialect.js` (не затрагивает другие диалекты). Допустимые статусы — ровно пять строк: `"started"`, `"in_progress"`, `"completed"`, `"failed"`, `"cancelled"`. Возвращает `{ sessionId, status }` или `null`:
   - **Транспорт А (top-level vendor notification):** `typeof method === "string" && /^_[^/]+\/compaction$/u.test(method)` (в том числе `_cognition.ai/compaction`), `params` — объект, `params.status` — строка из допустимых; результат `{ sessionId: typeof params.sessionId === "string" ? params.sessionId : null, status }`.
   - **Транспорт Б (`method === "session/update"`):** при строковом `params.sessionId` и объекте `update = params.update` [new] сигналом считается любой из вариантов (результат `{ sessionId: params.sessionId, status }`):
     - `update.sessionUpdate === "compaction_update"` со строковым `update.status` из допустимых [new];
     - `update.sessionUpdate === "compaction_summary_chunk"` — трактуется как `status: "in_progress"` [new];
     - `update._meta` — объект с ключом, подходящим под `/^[^/]+\/compaction$/u` (например, `"cognition.ai/compaction"`), чьё значение — объект со строковым `status` из допустимых [new].
   - Во всех остальных случаях (другой `method`, не-объектные `params` или `update`, неизвестный или нестроковый статус, отсутствие `params.sessionId` в транспорте Б) — `null`.
2. **Точка встраивания в `handleAgentNotification(session, method, params)`** (`scripts/vendor-acp-bridge.mjs`): **до** раннего выхода `if (method !== "session/update") { return; }` при `session.dialect?.id === "devin" && !session.stopping && !session.loading && session.providerThreadId !== ""` вычисляется `const compactionSig = inspectDevinCompactionSignal(method, params)` [new]. Сигнал принимается, если `compactionSig !== null` и `(compactionSig.sessionId === null || compactionSig.sessionId === session.providerThreadId)` [new]; сигнал чужой сессии игнорируется.
3. **Обработка принятого сигнала:**
   - `status === "started"` или `"in_progress"` → `session.devinCompacting = true` [new]; `"completed"`, `"failed"` или `"cancelled"` → `session.devinCompacting = false` [new];
   - если `session.activePromptKind === "turn"` и `!session.devinCancelSent`: сигнал считается живым прогрессом агента — `session.devinIterProgress = true` [new], `clearDevinStallStreak(session.providerThreadId)`, `syncDevinTurnWatchdog(session)`;
   - если `session.activePromptKind === "turn"` и `session.devinCancelSent`: перезапускается `armDevinCancelGraceTimer(session)` с тем же абсолютным потолком `3 * graceMs` (§7.3 п. 4);
   - при `method !== "session/update"` после этого выполняется прежний `return;` (top-level `_cognition.ai/compaction` дальше не идёт), а `session/update` штатно продолжает разбор и публикацию по существующей ветке.
4. **Выход из компакции без `"completed"`:** любой обычный вывод хода в `emitSessionUpdate` (`turnOutput === true`: `agent_message_chunk`, `agent_thought_chunk`, `tool_call`, `tool_call_update`, `plan`) при `session.devinCompacting === true` и `!session.devinCancelSent` означает, что агент уже вернулся к основной генерации: `session.devinCompacting = false` [new] выставляется **перед** `syncDevinTurnWatchdog(session)` — **только если сам этот `rawUpdate` не несёт активного сигнала компакции** (статус `"started"` или `"in_progress"` по п. 1). Так `session/update` из `TURN_OUTPUT_UPDATE_KINDS` с `_meta["<ns>/compaction"]` в статусе `"started"` / `"in_progress"` не сбрасывает в том же пакете только что выставленный по п. 3 `devinCompacting = true`.
5. **Зависшая компакция:** если после последнего сигнала `"started"` или `"in_progress"` прошло `getDevinCompactionMaxMs()` [new] без сигналов и вывода, срабатывает `devinCompactionTimer` [new] и ход идёт по общей процедуре §7.3–§7.4.

### 7.3. Срабатывание вотчдога и перезапуск `devinGraceTimer` с жёстким потолком

При истечении `devinIdleTimer`, `devinOpenWorkTimer` или `devinCompactionTimer` [new] (после повторной проверки условий своей фазы в `onDevinTurnWatchdogTrigger(session, kind)` с `kind` из `"llm_idle"`, `"open_work"`, `"compaction"` [new] и `!session.stopping`):

1. Выставляются `session.devinCancelSent = true` и `session.devinCancelSentAtMs = Date.now()`, очищаются `devinIdleTimer`, `devinOpenWorkTimer` и `devinCompactionTimer` [new], сбрасывается `session.devinCompacting = false` [new].
2. Мост отправляет `session.connection.notify("session/cancel", { sessionId: session.providerThreadId })` (не трогая `session.cancelRequested`).
3. Функция `armDevinCancelGraceTimer(session)` проверяет, что вызов `session/prompt` всё ещё активен (`session.activePromptKind === "turn" && session.promptRequestPending === true && !session.stopping && !session.connection.exited`), и взводит `devinGraceTimer` на `Math.max(0, Math.min(graceMs, session.devinCancelSentAtMs + 3 * graceMs - Date.now()))`, где `graceMs = BB_DEVIN_CANCEL_GRACE_MS` (`10_000` мс) — тем самым хвостовые уведомления после `finally` или выхода процесса никогда не перевзводят таймер на отброшенной сессии.
4. **Обработка `session/update` при `session.devinCancelSent === true`:**
   - служебные апдейты (`usage_update`, `available_commands_update`, `current_mode_update`) и `tool_call_update` со `status === "cancelled"` проходят штатно в `emitSessionUpdate`, но **не перезапускают** `devinGraceTimer`;
   - прочие события из `TURN_OUTPUT_UPDATE_KINDS` (например, `tool_call_update{status: "completed" | "failed"}` от завершённого `exec` или финальный `agent_message_chunk`) **не снимают `devinGraceTimer` насовсем и не сбрасывают `session.devinCancelSent`**, а вызывают `armDevinCancelGraceTimer(session)` — **перезапуская** `devinGraceTimer` с зажимом по абсолютному потолку `session.devinCancelSentAtMs + 3 * graceMs`. Благодаря этому если CLI проигнорировал `session/cancel`, доделал `exec` и затем завис в `GetChatMessage` (или не прислал ответ на `session/prompt`), процесс гарантированно будет убит через `graceMs` тишины и не позднее `3 * graceMs` от момента отправки `session/cancel`.
   - сигналы компакции своей сессии на обоих транспортах (§7.2.1) при `session.devinCancelSent === true` также вызывают `armDevinCancelGraceTimer(session)` — перезапуск с тем же зажимом по абсолютному потолку, без сброса `session.devinCancelSent` и без установки `session.devinIterProgress` [new].
5. При срабатывании `devinGraceTimer` мост вызывает `void session.connection.kill()`, отклоняя зависший `session/prompt`.

### 7.4. Точка встраивания в `runTurn` и двухступенчатое восстановление

В протоколе моста `0.6.132` остановка пользователем выполняется методом `thread/stop` (`session.stopping = true`), а `session.cancelRequested = true` ставится **только** функцией `requestSteerCancel` (жёсткий steer). Вызов `await promptResult` помещается во внутренний блок `try / catch / finally` с локальным флагом `shouldRecoverStall`, чтобы перехват зависшего промпта выполнялся строго во внутреннем `catch`, а ошибки самой пересборки (`reconcileExecutionSettings` / `rebuildAgentSession`) попадали только во внешний `catch` без повторного цикла.

Условие входа в восстановление по вотчдогу — строго **`session.devinCancelSent === true && !session.stopping`**:
- **Ветка А (внутренний `catch (error)` при `shouldRecoverStall === true` и `session.devinCancelSent === true && !session.stopping`):** перехватывается **до** `dropTurnInput(pending)` и `dropQueuedTurnInputs(session, ...)`;
- **Ветка Б (промис `session/prompt` завершился со `stopReason === "cancelled"` при `session.devinCancelSent === true && !session.stopping`):** перехватывается сразу после `await promptResult` (если же `session/prompt` завершился с любым `stopReason !== "cancelled"` и `!session.connection.exited`, то `session.devinCancelSent` и `session.devinCancelSentAtMs` сразу сбрасываются в `false` / `void 0` и ход продолжается штатно).

Единая процедура восстановления в `runTurn`:

1. **Лимиты рециклов на ход, учёт прогресса попытки (`iterMadeProgress`) и вывода (`turnProducedOutput`) [new]:**
   - на входе `runTurn` заводятся `let turnRecycleCount = 0` (рециклы подряд без прогресса, лимит `MAX_TURN_RECYCLES = 2`), `let totalTurnRecycles = 0` [new] (рециклы за весь ход, лимит `getDevinMaxTotalTurnRecycles()` [new], по умолчанию `6`), `let turnProducedOutput = false`, `let stalledProviderThreadId = null` и `let savedRecoveryQueue = []`;
   - в каждой итерации `for (;;)` рядом с `let shouldRecoverStall = false` заводится `let iterMadeProgress = false` [new] (объявление на уровне итерации, чтобы значение из `finally` было видно в ветке `if (shouldRecoverStall)`); база счётчика `const iterOutputBaseline = session.turnOutputCount` снимается **после** `reconcileExecutionSettings` (на новом объекте сессии);
   - перед каждой отправкой `session/prompt` (рядом с `session.promptRequestPending = true`, в том числе при повторе после `isSessionBusyError`) сбрасываются `session.devinIterProgress = false` и `session.devinCompacting = false` [new];
   - в `emitSessionUpdate` при `session.dialect?.id === "devin" && session.activePromptKind === "turn" && !session.devinCancelSent && turnOutput` вместе с уже существующим `clearDevinStallStreak(session.providerThreadId)` выставляется `session.devinIterProgress = true` [new]; сигнал компакции ставит тот же флаг по §7.2.1 п. 3;
   - в `finally` вокруг `await promptResult` прогресс попытки и вывод хода фиксируются **строго раздельно**:
     - `iterMadeProgress = session.devinIterProgress === true;` [new] — прогресс текущей попытки строго до `session.devinCancelSent`: любой до-отменный `turnOutput` в `emitSessionUpdate` при `!session.devinCancelSent` либо принятый сигнал компакции своей сессии при `!session.devinCancelSent` (§7.2.1 п. 3). Хвостовые апдейты после `session/cancel` (включая `tool_call_update{status: "cancelled" | "failed"}`) `iterMadeProgress` не выставляют: при `session.devinCancelSent === true` флаг `session.devinIterProgress` не меняется (§7.3 п. 4);
     - для проверки пустого ответа — отдельно: `if (session.turnOutputCount > iterOutputBaseline) { turnProducedOutput = true; }`, **без опоры на `iterMadeProgress`**, чтобы сигнал компакции без ответа модели не подавлял предупреждение `"The agent ended the turn without replying"`; финальная проверка `"ended without replying"` опирается на `!turnProducedOutput`;
   - при каждом входе в восстановление (`shouldRecoverStall === true`): если `iterMadeProgress === true`, сначала `turnRecycleCount = 0` [new] (попытка доказала живую работу модели, и этот срыв — первый подряд после прогресса); затем увеличиваются оба счётчика `turnRecycleCount += 1; totalTurnRecycles += 1;` [new];
   - если `turnRecycleCount > MAX_TURN_RECYCLES || totalTurnRecycles > getDevinMaxTotalTurnRecycles()` [new], выполняется штатная очистка с ошибкой (`await session.connection.kill()`, `dropTurnInput`, `dropQueuedTurnInputs`, `emitSessionError`, `setActivePromptKind(session, null)`), причём текст ошибки прежний — `"Devin session stream wedged repeatedly; max turn recycles exceeded"` (обратная совместимость логов и тестов), а `session` остаётся в `sessionsByBbThreadId` с `connection.exited === true` для будущих ходов.
2. **Учёт `stallStreak` и `wedged-sessions.json` — только для попытки без прогресса:**
   - в памяти процесса моста ведётся `Map<providerThreadId, number>` (`stallStreakByProviderSession`, LRU до 200 записей); для `previousProviderThreadId = session.providerThreadId` счётчик увеличивается на `1` (`noteDevinStallStreak`) **только при `!iterMadeProgress`** [new] — когда от старта `session/prompt` до срабатывания вотчдога не пришло ни одного чанка вывода и ни одного сигнала компакции;
   - при `iterMadeProgress === true` [new] сессия в базе Devin заведомо жива: `noteDevinStallStreak` и `addWedgedDevinSession` не вызываются, страйк не начисляется, и выполняется Ступень 1 (`session/load` + выбор входа по п. 4, в том числе `[bb recovery]`);
   - **Ступень 1 (`stallStreak === 1`):** `previousProviderThreadId` **не записывается** в `wedged-sessions.json`;
   - **Ступень 2 (`stallStreak >= 2`):** `previousProviderThreadId` атомарно дописывается в `~/.local/state/bb-devin/wedged-sessions.json` (LRU до 200 записей; редкая гонка параллельного чтения-модификации-записи между несколькими воркерами принята как безопасная).
3. **Читатель `wedged-sessions.json` и накопление последнего сообщения при реплее (`startAgentSession`):**
   - при `request.kind === "resume"` и `isDevinLaunch === true` (условие из §6.2 п.3) перед вызовом `session/resume` / `session/load` проверяется `isDevinSessionWedged(request.resumeProviderThreadId)`; если `true`, восстановление пропускается и сразу выполняется `session/new` (`createdFreshSession = true`);
   - во время `session.loading === true` в `handleAgentNotification` накапливаются **все подряд идущие чанки** последнего сообщения пользователя: при приходе `user_message_chunk`, если `session.replayedPrevUpdateKind !== "user_message_chunk"`, присваивается `session.replayedLastUserTurnText = chunkText`, иначе `session.replayedLastUserTurnText += chunkText`, и выставляется `session.replayedPrevUpdateKind = "user_message_chunk"`; при любом другом типе апдейта обновляется только `session.replayedPrevUpdateKind = updateKind`.
4. **Пересборка сессии через штатный `reconcileExecutionSettings`, защита очереди и выбор переигрываемого входа:**
   - в процедуре восстановления элементы очереди сохраняются в `savedRecoveryQueue = session.queuedInputs.splice(0)`, сбрасываются `session.promptRequestPending = false`, `session.cancelRequested = false`, `session.restartAfterCancelError = false` (**не трогая** `session.devinCancelSent`), запоминается `stalledProviderThreadId = session.providerThreadId`, вызывается `await session.connection.kill()`, и выполняется `continue`;
   - в начале следующей итерации при выходе по `if (session.stopping)` все элементы `savedRecoveryQueue.splice(0)` отклоняются через `dropTurnInput(..., "ACP turn stopped before the steer was sent")` наряду с `dropQueuedTurnInputs`; иначе `reconcileExecutionSettings(session, pending.options)` видит `session.connection.exited === true` и вызывает `rebuildAgentSession(session, construction)`. После успешного возврата сохраняемая очередь возвращается в начало новой сессии: `if (savedRecoveryQueue.length > 0) { session.queuedInputs.unshift(...savedRecoveryQueue.splice(0)); }`, а `runTurn` сохраняет `session.turnSettled = previousSession.turnSettled` и `session.turnStartedAtMs = previousSession.turnStartedAtMs ?? Date.now()`. Если же пересборка бросила исключение (`awaitingPromptResult === false`), `catch` отклоняет и `pending`, и все элементы `savedRecoveryQueue.splice(0)` через `dropTurnInput(..., message)` с однократной штатной очисткой без потери ответов очереди;
   - **защита от повторного `input.accepted`:** при первом вызове `acceptTurnInput(session, pending)` выставляется `pending.alreadyAccepted = true`; условие отправки — `if (!inputAccepted && !pending.alreadyAccepted)`;
   - **выбор входа при `stalledProviderThreadId !== null`** (после выбора `stalledProviderThreadId` сбрасывается в `null`):
     - вычисляется `contextLost = session.providerThreadId !== stalledProviderThreadId` (истинно на Ступени 2 и при откате `session/resume`/`session/load` на `session/new`);
     - если `contextLost === false` (история сессии восстановлена):
       - ищется первый жёсткий steer `const hardSteerIdx = session.queuedInputs.findIndex((item) => item.soft !== true)`: при `hardSteerIdx !== -1` элемент извлекается через `const [hardSteer] = session.queuedInputs.splice(hardSteerIdx, 1)` и назначается `pending = hardSteer`;
       - иначе вычисляется текст отправленного пользовательского ввода по точной сигнатуре SDK `0.6.132` `buildPromptContentBlocks(session, pending.input)` с сохранением `session.pendingInstructions` (`const savedPendingInstructions = session.pendingInstructions; session.pendingInstructions = void 0; try { blocks = buildPromptContentBlocks(session, pending.input); } finally { session.pendingInstructions = savedPendingInstructions; }`), склеивается `sentText = blocks.filter((b) => b.type === "text").map((b) => b.text).join("").trim()`, а из накопленного реплея срезается возможный ведущий блок системных инструкций первого хода `replayedNormalized = (session.replayedLastUserTurnText ?? "").replace(/^\s*<system_instructions>[\s\S]*?<\/system_instructions>\s*/, "").trim()`. При строгом совпадении `sentText.length > 0 && replayedNormalized === sentText` используется `{ ...pending, input: [{ type: "text", text: "[bb recovery] Предыдущий ответ прервался из-за зависания стрима CLI. Продолжи выполнение последнего запроса без повторения уже завершённых шагов.", mentions: [] }], requestId: null, alreadyAccepted: true }`; иначе (включая пустой реплей без `user_message_chunk`) повторяется `{ ...pending, requestId: null, alreadyAccepted: true }` с полным исходным `pending.input`;
       - **Правило формы входа (PLUG-311):** синтетический вход восстановления (`[bb recovery] …`) обязан иметь ту же форму, что вход, прошедший `promptInputSchema`, включая `mentions: []`; без него `textWithBbSkillCommandsSpelledOut` падает с TypeError и ход завершается «Provider error»;
     - если `contextLost === true` (новая пустая сессия `session/new`): повторяется `{ ...pending, requestId: null, alreadyAccepted: true }` с полным исходным `pending.input`, а вся очередь `session.queuedInputs` сохраняется следом.
5. **Самоисцеление:** строго внутри `emitSessionUpdate(session, update, rawUpdate)` при `session.activePromptKind === "turn"`, `!session.devinCancelSent` и `isTurnOutputUpdate(update) === true` счётчик `stallStreak` для `session.providerThreadId` сбрасывается в `0`, а при наличии этого `sessionId` в `wedged-sessions.json` он удаляется оттуда. То же делает принятый сигнал компакции своей сессии до `session/cancel` (§7.2.1 п. 3) [new].
6. **Совместимость с действующими сценариями (PLUG-528) [new]:** в сценариях «повторный срыв подряд → Ступень 2» и «третий срыв подряд → `MAX_TURN_RECYCLES`» (E2E-тесты 9 и 10, §10 п. 3) зависшие попытки не дают ни одного чанка (`iterMadeProgress === false`) [new], поэтому `turnRecycleCount`, `stallStreak` и запись в `wedged-sessions.json` работают в них ровно как до PLUG-528. Потолок `totalTurnRecycles` [new] достижим только циклом попыток с прогрессом («1 чанк → зависание»), который иначе никогда не упёрся бы в `MAX_TURN_RECYCLES`.

### 7.5. Новые символы и файлы PLUG-528

- `plugins/bb-plugin-provider-devin/src/devin-dialect.js`: `getDevinCompactionMaxMs` [new], `getDevinMaxTotalTurnRecycles` [new], `inspectDevinCompactionSignal` [new]; новое значение по умолчанию `getDevinLlmIdleMs()` — `300000`.
- Поля сессии: `devinCompactionTimer` [new], `devinCompacting` [new], `devinIterProgress` [new]; локальные переменные `runTurn`: `totalTurnRecycles` [new], `iterMadeProgress` [new]; вид срабатывания вотчдога `"compaction"` [new].
- Переменные окружения: `BB_DEVIN_COMPACTION_MAX_MS` [new], `BB_DEVIN_MAX_TOTAL_TURN_RECYCLES` [new].
- Внешний wire-контракт Devin ACP: `_cognition.ai/compaction` [new], `compaction_update` [new], `compaction_summary_chunk` [new], ключ `_meta["cognition.ai/compaction"]` [new].
- Документы: `docs/adr/0076-devin-swe21-watchdog-compaction-and-recovery.md` [new], `docs/specs/acceptance/PLUG-528.md` [new].
- Внедрение: `plugins/bb-plugin-provider-devin/scripts/vendor-acp-bridge.mjs` с пересборкой `plugins/bb-plugin-provider-devin/src/vendor/acp-bridge.js` (`npm run vendor`), тесты — §10, таблица переменных окружения `plugins/bb-plugin-provider-devin/README.md` — §10 п. 7; зависимости `package.json` не меняются (`@get-bb/plugin-sdk` остаётся `0.6.132`).

## 8. Права доступа и атомарность локального состояния

Все собственные файлы состояния и журналов плагина и хуков размещаются внутри каталога `~/.local/state/bb-devin/` (базовый каталог состояния может переопределяться через `BB_DEVIN_STATE_DIR` для изолированных тестов):

| Путь | Права | Правила создания и записи |
| --- | --- | --- |
| `~/.local/state/bb-devin/` | `0o700` | `mkdir(..., { recursive: true, mode: 0o700 })` + явный `chmod(0o700)` только на сам каталог `bb-devin` и его подкаталоги |
| `~/.local/state/bb-devin/instructions/` | `0o700` | подкаталог инструкций тредов |
| `~/.local/state/bb-devin/instructions/<bbThreadId>.md` | `0o600` | уникальная атомарная запись (`<file>.<pid>.<rand>.tmp` + `rename`), только для `^thr_[a-z0-9]+$` |
| `~/.local/state/bb-devin/wedged-sessions.json` | `0o600` | уникальная атомарная запись (`tmp` + `rename`), JSON-массив до 200 записей |
| `~/.local/state/bb-devin/compacted/` | `0o700` | подкаталог меток сжатия контекста |
| `~/.local/state/bb-devin/compacted/<session_id>` | `0o600` | создание через `os.open(..., 0o600)` |
| `~/.local/state/bb-devin/hooks.log` | `0o600` | журнал хуков по умолчанию; если путь переопределён через `DEVIN_BB_LOG`, родительский каталог создаётся без изменения его прав (`chmod` на внешний родительский каталог вроде `/tmp` или `~/.local/state` **запрещён**) |

## 9. Пользовательские хуки `devin-hooks/`

### 9.1. Устойчивость к формату `stdin` и защита от обхода `GUARD_RE`

Единый список перехватываемых инструментов записи и исполнения (совпадает в `matcher` `devin-hooks/install.py` и в логике `devin-hooks/bb_subagents.py`):
`^(exec|write|edit|MultiEdit|apply_patch|notebook_edit|NotebookEdit|write_file|edit_file)$`.

1. Во всех трёх хуках (`bb_subagents.py`, `bb_instructions.py`, `no_blocking_wait.py`) входной JSON проверяется через `isinstance(data, dict)`; при невалидном JSON или не-словарном корне хук завершается кодом `0` без трассировки.
2. В `bb_subagents.py`:
   - `tool_input` разбирается безопасно: если это `str`, предпринимается попытка `json.loads`; если результат `dict` — используется он, иначе исходная строка сохраняется как сырой текст патча `raw_patch_text`, а `tool_input` полагается равным `{}`;
   - `patch_targets` извлекает пути из `tool_input` (`patch`, `diff`, `input`, `content`, `raw`) и из `raw_patch_text` по заголовкам `+++ `, `--- `, `*** Update File:`, `*** Add File:`, `*** Delete File:`, `*** Move to:` (с отсечением префиксов `a/` и `b/`, табуляций временных меток и `/dev/null`);
   - **канонизация путей для всех файловых и патч-инструментов (`write`, `edit`, `MultiEdit`, `notebook_edit`, `NotebookEdit`, `write_file`, `edit_file`, `apply_patch`):** каждый целевой путь (`file_path`, `path`, `notebook_path`, `edits[*].file_path` и элементы `patch_targets`) проходит `expanduser` + `expandvars`, относительный путь склеивается с `data.get("cwd") or os.getcwd()`, после чего проверяются **оба** пути — `os.path.abspath(candidate)` и `os.path.realpath(candidate)`. Путь блокируется кодом `2`, если он попадает под `GUARD_RE` **либо** под динамическую проверку относительно фактического домашнего каталога `os.path.expanduser("~")` / `os.path.realpath(os.path.expanduser("~"))` (защита `.config/devin/config.json`, `.claude/settings.json`, `.local/share/devin/hooks`, `devin-hooks/(bb_subagents|bb_instructions|no_blocking_wait|install).py` работает и при нестандартном `HOME`). Для произвольных shell-строк инструмента `exec` проверка по `GUARD_RE` остаётся эвристической (принятое ограничение анализа текста shell-команд).
3. В `no_blocking_wait.py` при `not isinstance(tool_input, dict)` хук штатно возвращает `0`.
4. В `bb_instructions.py` строго валидируются `BB_THREAD_ID` (`^thr_[a-z0-9]+$`) и `session_id` (`^[A-Za-z0-9_-]{1,128}$`), все типы полей события обрабатываются без необработанных исключений.

### 9.2. Установщик `devin-hooks/install.py`

1. **Чтение JSONC, резервная копия и отсутствующий конфиг:** если `~/.config/devin/config.json` отсутствует, установщик считает исходный объект пустым `{}` (создавая `~/.config/devin` с `0o700` при записи). При чтении существующего файла перед `json.loads` удаляются комментарии JSONC (`// ...` и `/* ... */` вне строковых литералов) и завершающие запятые; если в исходном тексте присутствовали комментарии JSONC и требуется перезапись файла, `install.py` предварительно сохраняет однократную резервную копию `<realTarget>.bak` (`0o600`), так как сериализация `json.dumps` нормализует файл в чистый JSON (документируется в `README.md`).
2. **Режим `--check`:** формирует диагностический вывод `{"would_write_keys": {k: new[k] for k in ("hooks", "subagents_enabled", "read_config_from") if k in new}}` без `KeyError`, когда `subagents_enabled` отсутствует в исходном конфиге, и завершается кодом `0` (в том числе при отсутствующем `config.json`).
3. **Атомарная запись, симлинки и права:** если `config.json` является симлинком, запись выполняется в `os.path.realpath(CONFIG)` без разрушения симлинка; права существующего файла сохраняются (`stat.st_mode & 0o777`), для нового файла выставляется `0o600`; временный файл создаётся уникальным (`<target>.<pid>.<rand>.tmp`) в той же директории с атомарным `os.replace`.
4. **Тестовые переменные окружения:** для изолированного тестирования установщик поддерживает переопределение путей через переменные окружения `DEVIN_CONFIG_PATH` (путь к файлу конфигурации вместо `~/.config/devin/config.json`), `DEVIN_HOOKS_DEST` (каталог установки хуков вместо `~/.local/share/bb-devin/hooks`) и `DEVIN_LEGACY_HOOKS` (путь к устаревшему симлинку вместо `~/.config/devin/hooks`).

## 10. Матрица обязательных проверок

Скрипт `"test"` в `plugins/bb-plugin-provider-devin/package.json` запускает и Node-тесты, и изолированные Python-тесты единой командой:

```json
"test": "node --test scripts/subagent-gate.test.mjs scripts/resolve-devin-bin.test.mjs scripts/devin-dialect.test.mjs scripts/acp-bridge-e2e.test.mjs && python3 -I devin-hooks/bb_subagents.test.py && python3 -I devin-hooks/bb_instructions.test.py && python3 -I devin-hooks/no_blocking_wait.test.py && python3 -I devin-hooks/install.test.py"
```

Состав обязательных тест-кейсов:

1. **`scripts/resolve-devin-bin.test.mjs`:**
   - приоритет `BB_DEVIN_BIN`;
   - приоритет здорового симлинка `~/.local/bin/devin` (ручной откат пользователя на младшую здоровую версию не перебивается более новой версией в `_versions`);
   - пропуск симлинка `~/.local/bin/devin` и `/usr/local/bin/devin` (включая `/usr/local/lib/devin/<ver>/bin/devin`), указывающего на `3000.12.57`, с выбором старшей здоровой версии из `_versions`;
   - игнорирование симлинка `current`, каталога `_download`, файла `_update.lock` и пустых бинарников в `_versions`.
2. **`scripts/devin-dialect.test.mjs`:**
   - классификация субагентов Devin в `delegation`;
   - сохранение инструкций треда с правами `0600` и каталогом `0700` при уникальных временных файлах;
   - `applyDevinAcpSessionMode` (включая защитные строки `"workspace-write"` и `"auto"`, обновление `configOptions` и fail-open);
   - мягкая очередь `[bb system]` / `[orchestrator]` без `requestSteerCancel`;
   - **(PLUG-528, P1) [new]** дефолты и переопределения таймаутов: `getDevinLlmIdleMs()` без env — `300000`, `BB_DEVIN_LLM_IDLE_MS` переопределяет, `BB_DEVIN_TURN_IDLE_MS` — резерв при пустой `BB_DEVIN_LLM_IDLE_MS`, нечисловые, нулевые и отрицательные значения дают дефолт; `getDevinCompactionMaxMs()` [new] — `600000` и переопределение `BB_DEVIN_COMPACTION_MAX_MS` [new]; `getDevinMaxTotalTurnRecycles()` [new] — `6`, целое `>= MAX_TURN_RECYCLES` из `BB_DEVIN_MAX_TOTAL_TURN_RECYCLES` [new] принимается, дробное, нечисловое или меньшее `MAX_TURN_RECYCLES` — дефолт;
   - **(PLUG-528) [new]** матрица `inspectDevinCompactionSignal` [new] по §7.2.1 п. 1: транспорт А для каждого из пяти статусов и без `sessionId` (→ `sessionId: null`), транспорт Б для `compaction_update` [new], `compaction_summary_chunk` [new] (→ `"in_progress"`) и `_meta["cognition.ai/compaction"]` [new]; `null` для неизвестного статуса, не-объектных `params`, метода без ведущего `_` или с лишним сегментом пути, обычного `agent_message_chunk` и `session/update` без `sessionId`;
   - **(PLUG-528, P6) [new]** `disarmDevinTurnWatchdog` очищает все четыре таймера включая `devinCompactionTimer` [new] и сбрасывает `devinCompacting` [new].
3. **`scripts/acp-bridge-e2e.test.mjs` (реальный спавн `host.ts` / вендорного моста поверх дочернего фейкового ACP-агента по stdio JSON-RPC):**
   - длинный открытый `tool_call` дольше `BB_DEVIN_LLM_IDLE_MS` успешно завершается без срабатывания `devinIdleTimer`;
   - зависший открытый `tool_call` без ожидания человека срабатывает по `BB_DEVIN_OPEN_WORK_MAX_MS`;
   - зависший `session/prompt`, во время которого пришли сначала мягкое уведомление `[bb system]`, а за ним жёсткий `turn/steer` до срабатывания `devinIdleTimer`: восстановление не блокируется `cancelRequested`, находит жёсткий steer через `findIndex` позади мягкого уведомления, выполняет его первым без повторного `input.accepted` для исходного ввода и доставляет `[bb system]` следом;
   - на `session/cancel` вотчдога фейковый агент присылает `tool_call_update{status: "failed"}` и завершает промис со `stopReason: "cancelled"`: ход проходит восстановление §7.4;
   - на `session/cancel` вотчдога фейковый агент игнорирует отмену, присылает `tool_call_update{status: "completed"}` и замолкает навсегда: `devinGraceTimer` перезапускается (а не снимается), убивает процесс по истечении grace и выполняет Ступень 1;
   - самопроизвольное падение CLI во время `devinGraceTimer` (до истечения grace): не порождает ложный `emitSessionError`, не отправляет `session.reset` и штатно проходит Ступень 1;
   - при игнорировании `session/cancel` и приходе `usage_update` / `tool_call_update{status: "cancelled"}` `devinGraceTimer` убивает процесс и выполняет Ступень 1 (`session/load` с реплеем двумя чанками `user_message_chunk`, включая первый ход с `<system_instructions>`, отправляет `[bb recovery]` без дубля по строгому равенству `===`; при реплее без единого `user_message_chunk` переигрывает полный исходный ввод без `TypeError`; подхватывает смену бинарника как при Ступени 1, так и между обычными ходами);
   - сбой спавна нового процесса при пересборке внутри восстановления: однократная штатная ошибка без повторного цикла и с корректным отклонением элементов очереди через `dropTurnInput`;
   - повторный срыв подряд переводит сессию на Ступень 2 (`wedged-sessions.json` + `session/new` + `contextLost: true` + переигрывание исходного ввода), а последующий `thread/resume` этого `providerThreadId` сразу обходит `session/load`;
   - третий срыв подряд в одном ходе останавливается по `MAX_TURN_RECYCLES = 2` со штатной ошибкой, после чего следующий пользовательский `turn/start` в том же треде штатно проходит и пересобирает сессию;
   - после нормального завершения хода ни один таймер вотчдога не остаётся активным;
   - **новые сценарии PLUG-528 [new]** (нумерация продолжает существующие тесты; таймауты масштабированы через env, точные условия — в [договоре приёмки PLUG-528](acceptance/PLUG-528.md) [new]):
     - длинная буферизованная генерация (тишина длиннее прежнего порога в масштабе, но короче `BB_DEVIN_LLM_IDLE_MS`, затем большой `tool_call` записи) завершается без `session/cancel` (P2);
     - top-level `_cognition.ai/compaction` [new] `started` → тишина длиннее `BB_DEVIN_LLM_IDLE_MS` → `completed` → ответ модели без `session/cancel` (P3а);
     - то же на транспорте `session/update` для `compaction_update` [new], `compaction_summary_chunk` [new] и `_meta["cognition.ai/compaction"]` [new]; сигнал с чужим `sessionId` не останавливает `devinIdleTimer` (P3б);
     - зависшая компакция дольше `BB_DEVIN_COMPACTION_MAX_MS` [new] даёт `session/cancel` и Ступень 1 без записи в `wedged-sessions.json` (P3в);
     - после Ступени 2 новая сессия выдаёт вывод и один раз зависает: Ступень 1 для новой сессии вместо ошибки `MAX_TURN_RECYCLES` (P4а);
     - цикл «1 чанк → зависание» останавливается на `BB_DEVIN_MAX_TOTAL_TURN_RECYCLES` [new] с прежним текстом ошибки (P4б);
     - попытка 1 с выводом и зависанием, попытка 2 (`session/load`) без вывода: сессия не попадает в `wedged-sessions.json`, попытка 3 снова идёт через `session/load` (P5); хвостовой `tool_call_update{status: "cancelled"}`, присланный агентом уже после `session/cancel` на попытке без до-отменного вывода, не даёт `iterMadeProgress === true` [new] и штатно начисляет страйк `stallStreak` (P5);
     - `thread/stop` во время активной компакции и штатное завершение хода после компакции не оставляют взведённый `devinCompactionTimer` [new] (P6).
4. **`scripts/subagent-gate.test.mjs`:**
   - JSONC с начальными `//` и `/* { } */` комментариями, отсутствующий конфиг, симлинкованный `config.json`, сохранение прав и атомарный round-trip.
5. **Python-тесты (`devin-hooks/*.test.py`):**
   - `bb_subagents.test.py`: строковый `tool_input` в `apply_patch`, блокировка относительных путей (`.config/devin/config.json` при `cwd=$HOME`, `.claude/settings.json`), `notebook_edit` и симлинков на защищённые файлы (в том числе при временном `HOME`), пропуск легитимных патчей, не-словарный JSON;
   - `bb_instructions.test.py`: инжекция после компакции, права `0700`/`0600`, запрет `chmod` на внешний каталог при `DEVIN_BB_LOG=/tmp/...`;
   - `no_blocking_wait.test.py`: блокировка `sleep >= 5` / `poll` и устойчивость к строковому `tool_input`;
   - `install.test.py`: `--check` без `subagents_enabled` и при отсутствующем `config.json`, чтение JSONC с комментариями и создание `.bak`, сохранение симлинка и прав файла, единый `matcher`.
6. **Сборка и типизация:** `npx tsc --noEmit`, `npm run vendor`, `bb plugin build`, `scripts/check-changed-plugins.sh`. После `npm run vendor` вендорный файл синхронен с генератором: `git diff --exit-code -- src/vendor/acp-bridge.js` пуст (PLUG-528, P6) [new].
7. **Документация плагина (PLUG-528, этап реализации) [new]:** в таблице переменных окружения `plugins/bb-plugin-provider-devin/README.md` для `BB_DEVIN_LLM_IDLE_MS` / `BB_DEVIN_TURN_IDLE_MS` указан дефолт `300000`, добавлены строки `BB_DEVIN_COMPACTION_MAX_MS` [new] (`600000`, потолок фазы компакции) и `BB_DEVIN_MAX_TOTAL_TURN_RECYCLES` [new] (`6`, суммарный потолок рециклов хода, целое не меньше `2`).

## 11. Миграция субагентов на SWE-2.1 (PLUG-438)

> [!IMPORTANT]
> Решение владельца от 28.11. Контракт раздела реализован в PLUG-438; ниже описано действующее поведение, а прежнее (до PLUG-438) упоминается только в прошедшем времени. Исходное решение и переход описаны в [ADR-0047](../adr/0047-devin-swe-2-1-subagents.md).
>
> Дополнение от 10.12.2026 (PLUG-524, [ADR-0073](../adr/0073-devin-opus-5-5-subagents.md)): для оркестратора и скрытого ревьюера `advisor` белый список пар расширен второй моделью — `claude-opus-5-5-medium` с reasoning `high`, `xhigh` или `max` (см. «Белый список пар» в §11.1). Остальные стороны контракта (Live Call, старт процесса провайдера, автоматизации, `external-compact`) не меняются.

### 11.1. Имя, идентификатор и область действия

| Где | Значение |
| --- | --- |
| Интерфейс, описания и инструкции | **SWE-2.1** |
| Провайдер BB | `acp-devin` |
| ID модели в пресете и SDK-вызове BB | `swe-2-1-medium` |
| Эффективный reasoning субагента | `max`, явно заданный при запуске |

`swe-2-1-medium` — публикуемый Devin ACP идентификатор семейства. Каталог сообщает `defaultReasoningEffort: medium` и уровни `low`, `medium`, `high`, `xhigh`, `max`. В BB-конфигурации задаются оба поля. Значение `medium` внутри ID и default из каталога не определяют reasoning запуска субагента.

**Белый список пар (PLUG-524).** Для оркестратора (раздачи и помощники) и скрытого ревьюера `advisor` допускаются пары из таблицы (точное равенство строк); пара SWE-2 Flash — только для оркестратора ([ADR-0088](../adr/0088-devin-swe-2-flash-simple-level.md)):

| Модель `acp-devin` | Допустимый reasoning | Где используется |
| --- | --- | --- |
| `swe-2-1-medium` | строго `max` | Штатные пресеты исполнителей и ревью SWE-2.1, ревьюер `advisor`; единственная пара Live Call и автоматизаций |
| `swe-2-flash-medium` | строго `medium` | Только оркестратор, уровень `simple` — решение владельца от 22.12.2026 (ADR-0088). Для `advisor`, Live Call и автоматизаций запрещена |
| `claude-opus-5-5-medium` | `high`, `xhigh` или `max` | Пресеты уровня Claude Opus 5.5 (`spec`, `complex`, `review`, `review-medium`, `release-audit`) и ревьюер `advisor` — решение владельца от 10.12.2026 |

`claude-opus-5-5-medium` — идентификатор модели Claude Opus 5.5 в каталоге Devin ACP (уровни `low`, `medium`, `high`, `xhigh`, `max`). Как и у `swe-2-1-medium`, суффикс `-medium` — часть ID, а не reasoning запуска. Любая другая модель `acp-devin` (`claude-opus-5-medium`, `claude-opus-4-*`, `claude-sonnet-*`, `swe-2`, `swe-2-high`), `swe-2-flash-medium` с любым уровнем, кроме `medium`, `swe-2-1-medium` ниже `max`, `claude-opus-5-5-medium` с `low`, `medium`, `default` или без reasoning в этих запусках по-прежнему отклоняются до спавна (fail-closed). Ниже в разделе слова «пара `swe-2-1-medium` + `max`» для оркестратора и `advisor` читаются как «пара из белого списка»; для Live Call и автоматизаций действует только `swe-2-1-medium` + `max`.

Контракт действует для всех новых запусков субагентов BB на Devin. Он охватывает назначение исполнителей и ревьюеров, помощников, повторные выдачи и смены маршрута, автоматизации, скрытые мозговые центры звонка по треду, по сообщению и по проекту, скрытого ревьюера плагина `advisor`, а также продолжение треда плагином `external-compact`. После миграции `swe-2` и `swe-2-high` запрещены в этих запусках, `swe-2-flash-medium` разрешена только оркестратору с reasoning `medium` (ADR-0088). Самостоятельные интерактивные треды сохраняют явный выбор модели и уровня, а их старые записи сохраняют исходные значения.

К самостоятельным интерактивным тредам относятся и видимые треды, которые Live Call создаёт голосовыми действиями `start_thread` и `handoff_thread` ([tools.ts](../../plugins/bb-plugin-live-call/src/tools.ts), `threads.spawn` без `visibility`, провайдера, модели и reasoning): это действия владельца в звонке, тред стартует на модели проекта по умолчанию, как новый чат из окна, и под контракт субагентов не подпадает.

**Кто что проверяет.** Провайдер не различает субагента и интерактивный тред, и такой признак в запрос запуска не вводится. Обязанности распределены так:

| Сторона | Что обеспечивает |
| --- | --- |
| ACP-мост провайдера (§11.2 п.3) | Для **всех** тредов: фактически применённые модель и reasoning совпадают с запрошенными, в том числе при переключении на `claude-opus-5-5-medium`. Проверку, что запрошена пара из белого списка (в том числе именно `max`), мост не делает. Не меняется в PLUG-524. |
| Оркестратор | Для своих раздач и помощников: пресет `acp-devin` содержит пару из белого списка — `swe-2-1-medium` + `max`, `swe-2-flash-medium` + `medium` или `claude-opus-5-5-medium` + `high` \| `xhigh` \| `max`, иначе отказ `devin-preset-contract` до спавна без перехода по цепочке ([спека оркестратора, §2.3](orchestrator.md#23-ревью-по-сложности-и-модель-по-просьбе-ревизия-24), r34.62). |
| Live Call | Оба пути создания скрытого мозга передают константную пару `swe-2-1-medium` + `max` ([контракт Live Call, §12.11.1](live-call-contract.md#12111-приёмка-миграции-мозговых-центров-на-swe-21-plug-438)). Расширение белого списка PLUG-524 Live Call не затрагивает. |
| `advisor` | Скрытый ревьюер ([server.ts](../../plugins/bb-plugin-advisor/server.ts), `resolveAdvisorModel`, `followPrimaryModel`, `getOrCreateAdvisorThread`) на `acp-devin` спавнится только с парой из белого списка — `swe-2-1-medium` + `max` или `claude-opus-5-5-medium` + `high` \| `xhigh` \| `max`, иначе обзор отдаёт `unavailable` до спавна. Модель ревьюера хоста на `acp-devin` без такой пары не сохраняется. Ревьюеры других провайдеров работают как прежде (контракт ниже). |
| Автоматизации | Их запускает ядро BB, плагин отклонить их не может. Действует сверка сохранённой конфигурации перед выкладкой (§11.4). |
| `external-compact` | Продолжение треда после сжатия ([server.ts](../../plugins/bb-plugin-external-compact/server.ts), `getThread` и `spawnContinuation`) переносит из исходного треда провайдера, модель **и** reasoning ([спека external-compact, «Поток» п. 5](external-compact.md#поток)). Для источника `acp-devin` с неизвестной моделью или reasoning продолжение не создаётся. |

**Продолжение треда в `external-compact`.** До PLUG-438 `getThread` переносил из `threads.defaultExecutionOptions` только `model`, а `spawnContinuation` передавал в `threads.spawn` только `providerId` и `model`, поэтому продолжение скрытого Devin-исполнителя стартовало на `swe-2-1-medium` с default каталога (`medium`) в нарушение требования `max`. Перенос реализован без изменений BB core и SDK: результат `threads.defaultExecutionOptions` содержит `reasoningLevel`, а `threads.spawn` его принимает ([external-compact.ts](../../plugins/bb-plugin-external-compact/src/external-compact.ts): `ContinuationTarget`, `continuationTargetFrom`, `continuationSpawnArgs`, отказ в `compactThread`). Реализованный контракт:

1. `ContinuationTarget` получает поле `reasoningLevel: string | null`. `getThread` заполняет его из `defaultExecutionOptions.reasoningLevel`, как и `model`.
2. `spawnContinuation` передаёт `reasoningLevel` в `threads.spawn`, если значение известно. Для провайдеров кроме `acp-devin` при `null` поле не передаётся, так же как `model`.
3. Если исходный тред на `acp-devin`, а `model` или `reasoningLevel` равны `null` (например, `defaultExecutionOptions` вернул `null` или ошибку), `compactThread` завершается отказом с существующим кодом `spawn_failed` сразу после `getThread` — до `exportHistory`, до любой (в том числе иерархической) суммаризации через Gemini и до `spawnContinuation`. Платный вызов Gemini и минуты выгрузки истории при заведомом отказе не тратятся. Текст отказа: «у исходного Devin-треда неизвестны модель или reasoning — продолжение на default каталога не создаётся». Новый тред не создаётся, исходный не архивируется.
4. Плагин не различает субагента и интерактивный тред. Он переносит значения исходного треда, а `max` у субагента обеспечивает сторона, которая этот тред запустила. Значение `max` плагин не подставляет и не проверяет. Подтверждение «применено == запрошено» в новом треде выполняет мост (§11.2 п.3).

**Скрытый ревьюер `advisor`.** Devin-треды вызывают MCP-инструмент `advisor_review`. Если для хоста не выбрана модель ревьюера, `resolveAdvisorModel` переходит в `followPrimaryModel`, и у `acp-devin` есть `permissionModes`, поэтому ревьюер спавнится скрытым тредом на провайдере и модели основного треда — `acp-devin` / `swe-2-1-medium` или (с PLUG-524) `acp-devin` / `claude-opus-5-5-medium`. До PLUG-438 reasoning брался только из настройки `advisorReasoning`: при `inherit` в `threads.spawn` уходил `null`, то есть default каталога `medium`, а значения `max` в перечне настройки не было. Это нарушало требование `max` так же, как у `external-compact`. Действующее поведение — свежее чтение reasoning, `max` в перечне и гейт пары ([server.ts](../../plugins/bb-plugin-advisor/server.ts): `DEVIN_REVIEWER_REASONING`, `followPrimaryModel`, `runReview`) — задаёт контракт ниже.

Контекст основного треда (`PrimaryContext`) кэшируется в `primaryContexts`. Кэш пишут два пути: `rememberContext` из `bb.agents.configure` на каждом ходе основного треда и `resolvePrimaryContext` при промахе. `resolvePrimaryContext` сначала возвращает кэш. Контекст конфигурации агента (`PluginAgentConfigurationContext` в SDK) поля reasoning не содержит, поэтому `rememberContext` reasoning сохранить не может. Кэш живёт до `retireThread` и не узнаёт о смене reasoning основного треда. Значит, reasoning из кэша на практике всегда отсутствует или устарел, и опираться на кэш нельзя.

Наследование reasoning и гейт пары затрагивают только ревьюеров на `acp-devin`. Для остальных провайдеров (Claude, Codex и других) наследование остаётся прежним: при `inherit` reasoning ревьюеру не передаётся, кэш используется как прежде, отдельное слово владельца на перенос reasoning у них не получено. Для всех провайдеров действует только сверка явно выбранного уровня с каталогом (п. 3). Реализованный контракт:

1. **Reasoning основного треда читается свежим при каждом обзоре.** Если ревьюер разрешается на `acp-devin` по пути `followPrimaryModel` с `advisorReasoning: inherit`, advisor при каждом обзоре заново вызывает `bb.sdk.threads.defaultExecutionOptions({ threadId })` основного треда и берёт `reasoningLevel` из этого ответа. Reasoning в `primaryContexts` не кладётся и оттуда не читается, ни через `rememberContext`, ни через `resolvePrimaryContext`. Остальные поля контекста кэш даёт как прежде. Чтение стоит в общем пути `runReview` ([server.ts](../../plugins/bb-plugin-advisor/server.ts), `runReview` → `resolveAdvisorModel` → `followPrimaryModel`), а не в обработчике инструмента: через `runReview` (вызов из `reviewPrimaryThreadWithState`) идут вызов инструмента `advisor_review`, ручной обзор (`runManualReview`), автоматический обзор по `thread.idle` и обзоры после автопродолжения. Поэтому свежее чтение и гейт п. 4 действуют одинаково на всех этих входах. Вариант «`rememberContext` сохраняет reasoning» отклонён: SDK не передаёт reasoning в `configure`, а поддерживаемого способа узнать его на каждом ходе без вызова `defaultExecutionOptions` нет.
2. **`inherit` у `acp-devin`.** Для основного треда на `acp-devin` значение `inherit` означает свежий reasoning основного треда из п. 1. Для любого другого провайдера `inherit` по-прежнему даёт `reasoningLevel: null` в `threads.spawn`, и свежее чтение `defaultExecutionOptions` для reasoning не выполняется.
3. В перечне `advisorReasoning` есть `max` (добавлен в PLUG-438): тип `RuntimeSettings`, zod-схема настроек и `options` дескриптора настройки. Default — `inherit`. Явный уровень, включая `max`, применяется к ревьюеру любого провайдера, как и другие явные уровни. Это отдельное значение настройки, а не смена наследования. Пока выбран `inherit`, ревьюеры Claude и Codex работают как раньше. Сверка с каталогом ниже касается любого явно выбранного уровня, а не только `max`: сохранённый уровень (`low`…`xhigh`), которого нет в каталоге модели ревьюера, даёт «advisor недоступен», а не передаётся в спавн, как до PLUG-438. Это принятое следствие правила «без тихой замены уровня».
   **Сверка явного уровня с каталогом.** Явный уровень проверяется по каталогу поддерживаемых усилий (`supportedReasoningEfforts`) модели ревьюера, тихой замены близким уровнем нет:
   - при сохранении: модель ревьюера хоста (`setHostModel`) проверяется по каталогу выбранной модели, как и до PLUG-438. `advisorReasoning` — общая настройка, провайдер ревьюера при её сохранении неизвестен (он берётся из основного треда), поэтому её значение сверяется при обзоре;
   - при обзоре: `followPrimaryModel` берёт из каталога, который уже читает `providerCanReview`, модель основного треда и проверяет, что явный уровень в её `supportedReasoningEfforts`. Если уровня нет (например, `max` при каталоге Codex `low`…`xhigh`), возвращается `{ kind: "unavailable" }` с причиной «reasoning {level} не поддерживается моделью {provider}/{model}; выберите другой уровень ревьюера или модель ревьюера для хоста». Если каталог прочитать не удалось (`unknown`), действует существующее правило «проверкой служит сам спавн», как и для режима разрешений. Так же, без отказа по каталогу, обрабатывается случай, когда каталог прочитан, но модели основного треда в нём нет (`catalog.models` без `context.model`) или `modelLoadError` не `null`: проверкой служит сам спавн. Иначе ревьюеры Claude и Codex с явным уровнем сломались бы там, где работали до PLUG-438. Для `acp-devin` пару и так держит п. 4. Для `acp-devin` это подтверждает мост (§11.2 п. 3).
4. **Гейт пары для `acp-devin`.** Если ревьюер разрешился на `acp-devin` по любому из путей, эффективная пара (модель, reasoning) обязана входить в белый список (PLUG-524): `swe-2-1-medium` + ровно `max` или `claude-opus-5-5-medium` + `high`, `xhigh` или `max`. Отказ возвращается в любом из случаев:
   - модель не `swe-2-1-medium` и не `claude-opus-5-5-medium`, в том числе модель основного треда при `followPrimaryModel` (`swe-2`, `swe-2-high`, `swe-2-flash-medium`, `claude-opus-5-medium` и любая другая модель каталога) — и при `inherit`, и при явной настройке `max`;
   - свежий reasoning равен `null` или `defaultExecutionOptions` вернул ошибку;
   - для `swe-2-1-medium` получен любой уровень, кроме `max` (`inherit` у основного треда на `high`, явная настройка `low`…`xhigh`);
   - для `claude-opus-5-5-medium` получен `low` или `medium` (при `inherit` у основного треда или явной настройкой).

   Пример допуска: основной тред `acp-devin` / `claude-opus-5-5-medium` со свежим reasoning `high`, `xhigh` или `max` при `advisorReasoning: inherit` спавнит ревьюера с той же парой; явная настройка `high`, `xhigh` или `max` при основном треде на `claude-opus-5-5-medium` тоже проходит гейт (дальше действует сверка с каталогом п. 3).

   Проверку делает единая серверная функция пригодности пары для `acp-devin` (п. 5); гейт срабатывает до `threads.spawn`. Тогда `followPrimaryModel` возвращает `{ kind: "unavailable" }` с причиной «ревьюер на acp-devin требует swe-2-1-medium с reasoning max или claude-opus-5-5-medium с reasoning high, xhigh или max, получено: {model}/{reasoning}; задайте подходящий reasoning ревьюера или модель ревьюера для хоста» (до PLUG-524: «ревьюер на acp-devin требует swe-2-1-medium и reasoning max, получено: …; задайте reasoning ревьюера max или модель ревьюера для хоста»). Подстановки допустимого уровня вместо полученного нет: так же, как оркестратор, advisor отказывает, а не исправляет конфигурацию молча. Обзор при этом честно сообщает «advisor не запускался» (существующий текст `unavailable`), а не `pass`.
5. **Модель ревьюера хоста: единая проверка пригодности.** На сервере advisor есть одна функция пригодности пары для `acp-devin`: на вход провайдер, модель и reasoning, на выход `null` (пригодна) или текст причины («модель ревьюера на acp-devin должна быть swe-2-1-medium с reasoning max или claude-opus-5-5-medium с reasoning high, xhigh или max, сохранено: {model}/{reasoning}»; до PLUG-524 текст называл только `swe-2-1-medium` с `max`). Для других провайдеров она всегда возвращает `null`. Пригодные пары на `acp-devin` — белый список PLUG-524: `swe-2-1-medium` + `max` и `claude-opus-5-5-medium` + `high` | `xhigh` | `max`. Константы сервера: прежние `DEVIN_PROVIDER_ID`, `DEVIN_REVIEWER_MODEL` (`swe-2-1-medium`), `DEVIN_REVIEWER_REASONING` (`max`) сохраняются, для второй пары добавляются константы модели `claude-opus-5-5-medium` и перечня уровней `["high", "xhigh", "max"]` (имена — на усмотрение реализации, по образцу оркестратора `DEVIN_OPUS_5_5_MODEL_ID` и `DEVIN_OPUS_5_5_REASONING_LEVELS`). Функция используется в гейте п. 4 и в местах ниже:
   - `setHostModel`: выбор с `providerId: "acp-devin"`, пара которого не входит в белый список (другая модель; `swe-2-1-medium` с уровнем, кроме `max`; `claude-opus-5-5-medium` с `low`, `medium`; любая модель с `default`), не сохраняется. Метод бросает ошибку с причиной из функции пригодности до записи в `advisor_host_models`, и прежняя запись хоста не меняется. Выборы других провайдеров проверяются как прежде.
   - Интерфейс настроек ([app.tsx](../../plugins/bb-plugin-advisor/app.tsx), `DEVIN_REVIEWER_REASONING`, `isDevinReviewerOption`, `isOfferedReviewerOption`): из моделей `acp-devin` в варианты ревьюера попадают только две модели белого списка (PLUG-524), уровень `default` («Model default») для них не предлагается:
     - `swe-2-1-medium`: выбор модели сразу сохраняет `reasoningLevel: "max"`, список уровней содержит только `max`. Если каталог не объявляет `max` для этой модели, вариант не предлагается (как до PLUG-524);
     - `claude-opus-5-5-medium`: список уровней — пересечение `supportedReasoningLevels` каталога с `["high", "xhigh", "max"]` в этом порядке. Выбор модели сразу сохраняет `"high"`, если он в пересечении, иначе первый доступный уровень из `["high", "xhigh", "max"]`. Если пересечение пусто, вариант не предлагается.

     Выбор моделей других провайдеров сохраняет `reasoningLevel: "default"`, как и до PLUG-438. Другие модели `acp-devin` в варианты ревьюера не попадают.
   - `resolveAdvisorModel`: запись хоста, для которой функция вернула причину, считается непригодной, как и недоступная модель: предупреждение в лог и переход в `followPrimaryModel`, где действует п. 4.
   - **Ответ `modelConfiguration`.** В `hostModelConfigurationSchema` есть поле `selectionIssue: string | null` (добавлено в PLUG-438). Сервер заполняет его для сохранённой записи хоста: причина из функции пригодности, а также условия недоступности, которые до PLUG-438 интерфейс считал сам (модели нет в `options` хоста, сохранённый уровень не входит в `supportedReasoningLevels`). Пригодная запись или её отсутствие — `null`.
   - Интерфейс настроек показывает существующее предупреждение «Saved configuration … is unavailable. Reviews currently follow the primary model.» тогда и только тогда, когда `selectionIssue` не `null`, и выводит текст причины из поля. Этим полем заменено прежнее локальное вычисление пригодности в [app.tsx](../../plugins/bb-plugin-advisor/app.tsx) (`reasoningAvailable`, где уровень `default` всегда считался допустимым). Список уровней у непригодной записи показывает её сохранённое значение как текущее, а не пустой выбор.
   - **Запись, сохранённая до миграции.** Значение `acp-devin` с reasoning `default`, уровнем или моделью вне белого списка в `advisor_host_models` автоматически не удаляется и не переписывается. Его помечает поле `selectionIssue`, при обзоре оно не используется (см. `resolveAdvisorModel` выше). Так владелец не увидит сохранённую модель, которая молча не используется. Пересохранить или сбросить запись владелец может обычным выбором.
6. Сохранённая сессия ревьюера (`advisor_sessions`) переиспользуется только при совпадении провайдера, модели и `reasoning_level` (существующее условие). Ревьюер, спавненный до миграции с ключом `default`, поэтому не переиспользуется: следующий обзор спавнит нового ревьюера с `max`.
7. Следствие для владельца: интерактивный Devin-тред на `swe-2-1-medium` ниже `max` или на `claude-opus-5-5-medium` с `low`/`medium` при настройке `inherit` получает `unavailable` вместо ревьюера на этом уровне. Это принятое следствие белого списка; обход — модель ревьюера хоста `acp-devin` / `swe-2-1-medium` / `max` или `acp-devin` / `claude-opus-5-5-medium` / `high` | `xhigh` | `max` (действует на все треды этого хоста), либо явная настройка `advisorReasoning` (`max` подходит обеим моделям, `high` и `xhigh` — только `claude-opus-5-5-medium`). Исполнитель оркестратора на `acp-devin` / `claude-opus-5-5-medium` с `high`, `xhigh` или `max` при `inherit` получает ревьюера с той же парой (PLUG-524). Основной Devin-тред на модели вне белого списка получает `unavailable` при любой настройке reasoning, обход — только модель ревьюера хоста. Наследование для других провайдеров не меняется: при `inherit` их ревьюеру по-прежнему передаётся `null`. Но настройка `advisorReasoning` общая, и явный `max` применяется к ревьюеру любого провайдера. Если каталог модели ревьюера не объявляет `max` (например, Codex с уровнями `low`…`xhigh`), её обзоры по п. 3 возвращают `unavailable` с причиной, без замены на ближайший уровень. Это принятое следствие выбора явного `max`. Подтверждение «применено == запрошено» в треде ревьюера выполняет мост (§11.2 п. 3).

На управляемых хостах, где действует требование владельца ко всем Devin-субагентам, нативную раздачу Devin отключают существующей настройкой `subagentsDisabled` (§3). Плагин управляет флагом включения, а модель нативного запуска выбирается профилем и роутером самого Devin. Наследование модели от родителя гарантировано только для конкретного профиля, а гарантия `max` для всех профилей через BB отсутствует. Действие настройки распространяется на пользовательский конфиг Devin на хосте. Для приёмки сверяется эффективное значение `subagents_enabled: false`, поскольку одного значения настройки BB недостаточно, если запись конфига не удалась. [Модели нативных субагентов в документации Devin](https://docs.devin.ai/cli/subagents#which-model-does-a-subagent-use).

### 11.2. Запуск и проверка фактической конфигурации

1. Общий `acpLaunchSpec.args` в [server.ts](../../plugins/bb-plugin-provider-devin/server.ts) задаёт `--model swe-2-1-medium` (`args: ["acp", "--model", "swe-2-1-medium"]`) уже при старте процесса, до `session/new`, `session/load` и нативного выбора. Стартовый ID совпадает с ACP ID SWE-2.1 и подтверждён при реализации PLUG-438. Плавающий CLI-алиас `swe` здесь непригоден для фиксации поколения. [Выбор модели в Devin CLI](https://docs.devin.ai/cli/models).
2. Каждый путь запуска субагента передаёт в провайдер явную пару `model` и `reasoningLevel`: Live Call и автоматизации — `swe-2-1-medium` и `max`; оркестратор и `advisor` — пару из белого списка §11.1 (`swe-2-1-medium` + `max` или `claude-opus-5-5-medium` + `high` | `xhigh` | `max`, PLUG-524; у оркестратора ещё `swe-2-flash-medium` + `medium`, ADR-0088). Требование пары проверяют вызывающие стороны по таблице §11.1: оркестратор в точках §2.3 своей спеки, `advisor` единой функцией пригодности, Live Call константой в коде создания мозга. Для автоматизаций runtime-проверки нет, их конфигурация сверяется перед выкладкой. Стартовый `--model swe-2-1-medium` (п. 1) не меняется: переход на `claude-opus-5-5-medium` выполняет мост (`devinApplyAcpModel`) установкой запрошенной модели в сессии и подтверждением по п. 3 до первого `session/prompt`.
3. Для любого треда, интерактивного или субагента, ACP-мост после применения запрошенных параметров подтверждает из ACP state (источник подтверждения — п. 4) до `session/prompt`: фактический ID модели совпадает с запрошенным `model`, фактический уровень reasoning совпадает с запрошенным `reasoningLevel`. Проверяется каждое поле, переданное в запросе запуска или смены. Если поле не передано, мост его не проверяет и ничего вместо него не подставляет. Требование действует при первом ходе, восстановлении ACP-сессии, пересоздании после ошибки и смене модели или уровня. Один успешный RPC без подтверждённого состояния недостаточен. Попытка завершается диагностируемой ошибкой, если запрошенная модель или уровень недоступны, настройка отклонена, состояние не подтверждено или восстановлено значение, отличное от запрошенного. Запрещены молчаливое продолжение на default каталога, подстановка близкого уровня (например, `xhigh` вместо запрошенного `max`) и откат к другой модели, включая старое поколение. **Исключение (ADR-0088):** у `swe-2-flash-medium` нет опции `thought_level` (каталог сообщает пустой список уровней и default `medium`), поэтому для пары `swe-2-flash-medium` + `medium` при отсутствии опции мост подтверждает только модель. Другой уровень у этой модели и отсутствие опции у остальных моделей — по-прежнему ошибка. Мост не проверяет, что запрошено именно `max`. Это обязанность вызывающих сторон (§11.1). Успешная инвентаризация каталога не заменяет проверку фактической сессии.
4. **Что считается подтверждением.** Значение подтверждено, только если его вернул сам Devin ACP после установки или при восстановлении сессии:
   - ответ `session/set_config_option` или `session/set_model` с непустым состоянием (`configOptions` или `models.currentModelId`), где `currentValue` нужной опции равен запрошенному;
   - или другое состояние, которое прислал ACP: ответ `session/new`, `session/load` или `resume`, либо уведомление об обновлении опций. Годится только путь, который подтвердит шаг 0 (п. 5).

   Не являются подтверждением:
   - значение в `session.nativeConfig`, записанное локально через `withAcpConfigValue` / `recordAcpConfigValue`. Код моста из SDK (`selectAcpNativeReasoning`) так зеркалирует запрошенное значение, когда ACP вернул `null`;
   - опция, синтезированная из объявления провайдера через `nativeReasoningToThoughtLevelOption`, а не полученная от ACP;
   - выход из `selectAcpNativeReasoning` без установки. В коде SDK функция молча возвращается, если ACP бросил ошибку на `session/set_config_option`, если нет опции уровня или если уровень не отображается в её значения;
   - успешный RPC без состояния и успешная инвентаризация каталога.

   Каждый такой исход для переданного поля означает «состояние не подтверждено» и ведёт к отказу по п. 3. Проверка реализуется в коде провайдера, а не ручной правкой сгенерированного [vendor/acp-bridge.js](../../plugins/bb-plugin-provider-devin/src/vendor/acp-bridge.js): `npm run vendor` перезапишет такую правку. Шаг 0 (п. 5, 28.11.2026, трасса в PLUG-438) установил: Devin ACP возвращает авторитетное состояние для модели и для уровня reasoning в ответах `session/set_config_option` и после `session/load` — до `session/prompt`, однако SDK 0.6.132 не предоставляет коду плагина вне моста доступа к этим ответам. Решение координатора по п. 5: проверка реализуется внутри ACP-моста расширением генератора [scripts/vendor-acp-bridge.mjs](../../plugins/bb-plugin-provider-devin/scripts/vendor-acp-bridge.mjs) — вклейка воспроизводится `npm run vendor`, изменений SDK и BB core не требуется. Ручная правка сгенерированного файла по-прежнему запрещена.
5. **Шаг 0 этапа реализации — источник подтверждения (выполнен 28.11.2026).** До кода проверки исполнитель через BB установил, возвращает ли Devin ACP авторитетное состояние после установки отдельно для модели и для reasoning (thought level). Средство — запись обмена моста в обычном интерактивном Devin-треде BB, без прямого запуска `devin` из shell и пробных субагентов. Результат (ответы `set_config_option` / `set_model`, наличие опции уровня в `configOptions`, состояние после `load` / `resume`) приложен к отчёту PLUG-438: ACP возвращает состояние для обоих полей (п. 4), поэтому ветка эскалации ниже не сработала. Правило ветвления сохраняется для будущих смен модели:
   - ACP возвращает состояние для поля — проверка этого поля реализуется по п. 3–4.
   - ACP не возвращает применённое значение поля, или проверку нельзя встроить без хука, которого нет в SDK, — реализация этого поля **останавливается и эскалируется координатору**. Запрещены оба обходных пути: включить гейт, который сломает обычные интерактивные треды из-за отсутствия состояния, и тихо пропустить субагента без подтверждения. Координатор выбирает поддерживаемый механизм, для изменения SDK или BB core — с решением владельца. До решения приёмка §11.4 по этому полю не закрыта, выкладка проверки поля не выполняется.
   - Поле с подтверждённым источником можно реализовать и проверить независимо от неподтверждённого.

### 11.3. Представление в BB

ACP-мост SDK уже вызывает `dialect.presentModel` при формировании `model/list`. Диалект Devin использует этот хук для `displayName: "SWE-2.1"` у записи `swe-2-1-medium`. Подпись применяется в местах интерфейса, которые читают `displayName`. `id`, поле `model`, поддерживаемые уровни и default каталога сохраняют значения от ACP. У хука нет обратного преобразования ID для выбора модели. Поддерживаемого алиаса конфигураций, который заменял бы этот ID при сохранении и разрешался бы обратно при запуске, в текущем API нет. В JSON пресетов, автоматизаций и CLI выводится технический ID и отдельное явное поле reasoning. Контракт обходится без изменений BB core или SDK.

### 11.4. Приёмка этапа реализации

| Проверка | Ожидаемый результат |
| --- | --- |
| Декларация и тестовый ACP-процесс | Фактический список аргументов из launch spec задаёт SWE-2.1 до нативного выбора. В аргументах при первом старте и перезапуске отсутствует любая из трёх запрещённых моделей. |
| Шаг 0: источник подтверждения | Отчёт с записью обмена моста из обычного Devin-треда BB (§11.2 п. 5): для модели и для reasoning указано, какой ответ ACP несёт применённое значение. Поле без такого ответа — эскалация координатору, проверка этого поля не выкладывается. |
| Нативное состояние ACP | Тестовый ACP-процесс подтверждает запрошенные `swe-2-1-medium` и `max` до первого `session/prompt` при создании и после `load` / `resume` / восстановления с новой сессией. Негативные варианты моделируют восстановление старого поколения при запрошенном SWE-2.1, отказ в установке reasoning, отсутствие `max` при наличии `xhigh` и неподтверждённую конфигурацию. Неподтверждённая конфигурация проверяется отдельными вариантами из §11.2 п. 4: ответ `null` на `set_config_option` (значение есть только в локальном зеркале), исключение на `set_config_option`, отсутствие опции уровня в `configOptions` от ACP при запрошенном reasoning. Запрос к модели при этих условиях не отправляется. Позитивный вариант интерактивного треда: запрошенный `high` подтверждается и не отклоняется, так как мост сверяет только «применено == запрошено». Тред без запрошенного reasoning стартует без отказа. |
| Пресеты оркестратора | Модульные тесты по [спеке оркестратора, §2.3](orchestrator.md#23-ревью-по-сложности-и-модель-по-просьбе-ревизия-24): синтетический пресет ниже доходит до спавна с парой, негативные пресеты с прежним ID, без `modelId` или без `max` получают отказ `devin-preset-contract` до спавна. PLUG-524: пресет `claude-opus-5-5-medium` с `high`, `xhigh`, `max` доходит до спавна с той же парой, с `medium`, `low`, пустым или без reasoning, а также `swe-2-1-medium` с `high`/`xhigh` — отказ ([договор приёмки PLUG-524](acceptance/PLUG-524.md), C1–C2). |
| Продолжение `external-compact` | Модульные тесты в [tests](../../plugins/bb-plugin-external-compact/tests) по §11.1: исходный тред `acp-devin` с `swe-2-1-medium` / `max` даёт `threads.spawn` с той же парой. Исходный тред другого провайдера с известным reasoning переносит его, с `null` — поле не передаёт. Для `acp-devin` при `defaultExecutionOptions` = `null` или без `reasoningLevel` результат `spawn_failed`; `exportHistory`, `summarize`, `threads.spawn` и `archiveSource` не вызываются. |
| Скрытый ревьюер `advisor` | Модульные тесты в [server.test.ts](../../plugins/bb-plugin-advisor/server.test.ts) по §11.1, «Скрытый ревьюер `advisor`». Тесты стоят на общем пути `runReview`: каждый сценарий ниже, где не сказано иное, прогоняется через вызов инструмента `advisor_review` и через ручной обзор (`runManualReview`). **Кэш:** сначала обычный ход основного треда `acp-devin` / `swe-2-1-medium` / `max` через `bb.agents.configure` (заполняет `primaryContexts` через `rememberContext`), затем `advisor_review` при `inherit` даёт `threads.spawn` ревьюера с `swe-2-1-medium` и `max`; `defaultExecutionOptions` вызван на этом обзоре. **Смена уровня:** после первого обзора на `max` reasoning основного треда меняется на `high`, следующий обзор без нового `configure` даёт `unavailable` без `threads.spawn`; обратная смена на `max` снова даёт спавн с `max`. **Гейт:** `advisorReasoning: max` принимается схемой и даёт `max` при основном треде на любом уровне; для `acp-devin` / `swe-2-1-medium` основной тред с `null` reasoning, с ошибкой `defaultExecutionOptions`, с `high` при `inherit` и явная настройка `xhigh` дают `unavailable` без `threads.spawn`. **Гейт модели:** основной тред `acp-devin` / `swe-2` / `max` при `inherit` даёт `unavailable` без `threads.spawn`; основной тред `acp-devin` / модель вне белого списка §11.1 (например, `swe-2` или `claude-opus-5-medium`) при явной настройке `advisorReasoning: max` даёт `unavailable` без `threads.spawn`. **Сверка с каталогом:** явный `max` при основном треде Codex, каталог модели которого не объявляет `max`, даёт `unavailable` с причиной без `threads.spawn`; тот же сценарий с объявленным `max` даёт спавн с `max`; явный `xhigh` при основном треде Claude или Codex, каталог модели которого не объявляет `xhigh`, даёт `unavailable` с причиной без `threads.spawn`; явный `high` при основном треде Claude или Codex, модели которого нет в прочитанном каталоге (или при `modelLoadError` не `null`), даёт `threads.spawn` с `high` без отказа по каталогу. **Сохранение модели хоста:** `setHostModel` с `acp-devin` / `swe-2-1-medium` / `default`, `acp-devin` / `swe-2-1-medium` / `xhigh` и `acp-devin` / модель вне белого списка §11.1 (например, `swe-2` или `claude-opus-5-medium`) / `max` бросает ошибку, запись в `advisor_host_models` не меняется; `acp-devin` / `swe-2-1-medium` / `max` сохраняется. **Запись до миграции:** вставленная напрямую в БД запись `acp-devin` / `swe-2-1-medium` / `default` не используется при обзоре (предупреждение, путь `followPrimaryModel`), `modelConfiguration` возвращает для этого хоста `selectionIssue` с причиной, для пригодной записи `acp-devin` / `swe-2-1-medium` / `max` и записи Claude с `default` — `null`. Тест интерфейса в [app.test.tsx](../../plugins/bb-plugin-advisor/app.test.tsx): при `selectionIssue` не `null` показывается предупреждение с текстом причины и сохранённое значение уровня, при `null` предупреждения нет, при выборе `acp-devin` / `swe-2-1-medium` отправляется `max`. Сохранённая сессия с ключом `default` не переиспользуется при `max`. **Белый список PLUG-524** ([договор приёмки PLUG-524](acceptance/PLUG-524.md), C3–C4): основной тред `acp-devin` / `claude-opus-5-5-medium` со свежим `high`, `xhigh` или `max` при `inherit` даёт спавн ревьюера с той же парой, с `medium`, `low` или `null` — `unavailable`; `setHostModel`, `selectionIssue` и интерфейс принимают `claude-opus-5-5-medium` с `high`, `xhigh` или `max` и отклоняют его с `default`, `low`, `medium`. **Другие провайдеры без изменений:** основной тред Claude или Codex с известным reasoning при `inherit` даёт `threads.spawn` с `reasoningLevel: null`, как до PLUG-438, а `defaultExecutionOptions` ради reasoning не вызывается. |
| Автоматизации и live-пресеты | Runtime-отказа нет: автоматизации запускает ядро BB. Перед выкладкой сверить по `bb tasks preset list --json` все восемь live-пресетов `acp-devin` и по `bb automation list --project <id> --json` / `bb automation show` одну найденную agent-автоматизацию из инвентаризации координатора. Требования различаются: agent-автоматизация (поле agentAutomation в fixture) — строго `swe-2-1-medium` + `max`; live-пресет задачи на `acp-devin` (поле taskPreset в fixture) — любая пара из белого списка §11.1 (`swe-2-1-medium` + `max`, `swe-2-flash-medium` + `medium` (ADR-0088) или, с PLUG-524, `claude-opus-5-5-medium` + `high` \| `xhigh` \| `max`). Fixture ниже. Расхождение блокирует выкладку до исправления конфигурации. |
| Каталог и активные инструкции | `model/list` отдаёт `displayName: "SWE-2.1"` под прежним техническим ID, `max` выбирается отдельно. Поиск по активным спекам, README, навыкам и пользовательским строкам плагинов не находит рекомендаций запускать старые модели. Исторические записи и негативные тесты остаются допустимыми. |
| Live Call и нативная раздача | Оба скрытых мозга передают каноническую пару, голос проходит проверки задержки из [контракта Live Call, §12.11.1](live-call-contract.md#12111-приёмка-миграции-мозговых-центров-на-swe-21-plug-438). Для управляемых хостов подтверждено отключение нативной раздачи. |

Минимальные ожидаемые поля синтетических конфигураций для `acp-devin`. Поле agentAutomation допускает только `swe-2-1-medium` + `max`. Поле taskPreset допускает любую пару белого списка оркестратора из §11.1: `swe-2-1-medium` + `max` (первая запись), `swe-2-flash-medium` + `medium` (вторая запись, ADR-0088) или `claude-opus-5-5-medium` + `high` | `xhigh` | `max` (третья запись, PLUG-524; уровень — любой из трёх):

```json
{
  "agentAutomation": { "model": "swe-2-1-medium", "reasoningLevel": "max" },
  "taskPreset": [
    { "modelId": "swe-2-1-medium", "reasoningLevel": "max" },
    { "modelId": "swe-2-flash-medium", "reasoningLevel": "medium" },
    { "modelId": "claude-opus-5-5-medium", "reasoningLevel": "high" }
  ]
}
```

Фикстура теста 13 в [acp-bridge-e2e.test.mjs](../../plugins/bb-plugin-provider-devin/scripts/acp-bridge-e2e.test.mjs) («thread/resume with permissionMode: full preserves returned bypass configOptions») проверяет режим прав, а не выбор модели. До PLUG-438 она использовала `swe-2` как текущую модель восстановленной сессии и `swe-1.5` как запрошенную; в PLUG-438 значения заменены на нейтральные синтетические ID, не совпадающие ни с одним реальным поколением Devin (`model-a` / `model-b`). Проверяемое поведение режима прав при этом не изменилось. Сценарии со старым поколением остаются только в отдельных негативных тестах из строки «Нативное состояние ACP».

Документный этап PLUG-438 проверял формулировки, ссылки и инвентаризацию; проверки argv, настройки ACP и задержки относятся к этапу реализации PLUG-438 и сверяются по таблице приёмки выше.

## 12. Трекинг подписки и лимитов (`provider/usage` и `provider-usage.v1`)

> [!IMPORTANT]
> Контракт PLUG-496 ([ADR-0067](../adr/0067-devin-usage-tracking.md)), уточнён в PLUG-497, PLUG-499 и PLUG-502. Каждая машина опрашивает свой Devin CLI локально через `host.ts` (`provider/usage`), а `plugins/bb-plugin-provider-devin/server.ts` публикует источник `provider-usage.v1` для `bb settings usage` и `bb-plugin-usage-pro`. Сервер BB никогда не читает чужие учётные данные ([`usage-pro-all-machines.md`](usage-pro-all-machines.md) §2).

### 12.1. Поиск и разбор учётных данных (`resolveDevinCredentialsPath`)

Модуль `plugins/bb-plugin-provider-devin/src/devin-usage.mjs` читает локальный файл `credentials.toml` (`0600`). Подтверждено по бинарнику Devin CLI (PLUG-497): на диске на всех платформах (Linux, macOS, Windows; системный keyring не используется) файл содержит ровно 5 полей — `windsurf_api_key`, `api_server_url`, `devin_webapp_host`, `devin_api_url`, `org_id` (без OAuth refresh; других имён ключа в CLI нет). Дополнительно поддерживается имя `api_key` как синоним секрета (совместимость со старыми/тестовыми конфигурациями). Поля `devin_api_url`, `devin_webapp_host` и `org_id` — известные опциональные поля файла (использовать их для `GetUserStatus` не обязательно).

1. **`resolveDevinCredentialsPath(options?)`** возвращает путь первого существующего непустого обычного файла (`isFile() && size > 0`) в следующем порядке:
   1. `env.BB_DEVIN_CREDENTIALS_PATH` — если переменная задана (непустая строка), проверяется **только** указанный путь, без фолбэка на домашний каталог (строгая изоляция тестов);
   2. `XDG_DATA_HOME/devin/credentials.toml` (если задан `XDG_DATA_HOME`), иначе `~/.local/share/devin/credentials.toml`;
   3. на `darwin`: `~/Library/Application Support/devin/credentials.toml`;
   4. на `win32`: `%LOCALAPPDATA%\devin\credentials.toml`, затем `%APPDATA%\devin\credentials.toml`.
2. **`parseDevinCredentialsToml(text)`** извлекает статический секрет (`api_key ?? windsurf_api_key`), `api_server_url` и известные опциональные поля `devin_api_url`, `devin_webapp_host`, `org_id`. Оба имени — `api_key` и `windsurf_api_key` — являются синонимами одного статического секрета; порядок приоритета (независимо от порядка строк в файле):
   1. `api_key` — если ключ присутствует и после `trim()` не пуст;
   2. `windsurf_api_key` — если `api_key` отсутствует либо пуст/пробелен после `trim()`, а значение `windsurf_api_key` после `trim()` не пусто;
   3. `null` — если оба ключа отсутствуют либо пусты/пробельны.

   Выбранное значение нормализуется в единственное поле: `api_key` в возвращаемом объекте `parseDevinCredentialsToml` (`{ api_key, api_server_url, devin_api_url, devin_webapp_host, org_id }`) и единое внутреннее поле `apiKey` в `readDevinUsage` / `fetchDevinUserStatus` (в заголовке `Authorization: Basic <apiKey>` и в поле `3` `api_key` сообщения `Metadata` внутри `GetUserStatusRequest`), проходя далее тот же санитайзер ошибок.
3. **Валидация и отсутствие учётных данных:** если файл не найден, не читается, итоговый секрет (`api_key ?? windsurf_api_key`) пуст или `api_server_url` некорректен (допускается только схема `https:`, плюс `http://127.0.0.1` и `http://localhost` для локальных тестовых стабов), `readDevinUsage` сразу возвращает `{ supported: true, usage: { status: "unauthenticated" } }` без сетевых вызовов.
4. **Локальная проверка аккаунта (`readDevinAccount`):** выполняется строго локально без сети и без `fetch` (по образцу `CURSOR_ACP_MAINTENANCE.readAccount` в `plugins/bb-plugin-provider-devin/src/vendor/acp-bridge.js`): при наличии читаемого `credentials.toml` с валидными непустым секретом (`api_key ?? windsurf_api_key` по приоритету из п. 2) и допустимым `api_server_url` возвращает `{ email: null }` (без `api_key`, `windsurf_api_key`, `apiKey` и других учётных данных в возвращаемом объекте), иначе возвращает `null`.
5. **Защита секрета:** `api_key` и `windsurf_api_key` — синонимы секрета; выбранное значение (`apiKey`) проходит единый санитайзер ошибок (`sanitizeErrorMessage`) и никогда не попадает в `readDevinAccount`, логи, `stderr`, сообщения об ошибках и ответы RPC. Пары ключ-значение для `api_key` и `windsurf_api_key`, а также заголовок `Authorization` со схемой `Basic` или `Bearer` (с разделителями `=` и `:`, в том числе с произвольным иным секретом) никогда не попадают в сообщения об ошибках незамаскированными: они маскируются единым санитайзером в формате `<ключ>=[redacted]` (§12.2 п. 4; имя ключа/заголовка может остаться, схема и значение секрета — никогда).

### 12.2. Протокол запроса квоты и диагностика ошибок (`fetchDevinUserStatus`)

1. **Исходящий бинарный запрос (`fetchDevinUserStatus`):**
   Подтверждено дизассемблированием бинарника Devin CLI (PLUG-499): у `GetUserStatusRequest` в CLI нет `serde`, только `prost`, и CLI отправляет **только** бинарный `application/proto`; Connect-сервер на JSON-запрос отвечает HTTP `400`, а не `415`. Поэтому прежний первичный JSON-запрос и фолбэк по HTTP `415` удаляются — `fetchDevinUserStatus` всегда выполняет ровно один исходящий бинарный запрос:
   - URL: `POST <api_server_url>/exa.seat_management_pb.SeatManagementService/GetUserStatus`;
   - заголовки:
     - `Connect-Protocol-Version: 1`;
     - `Content-Type: application/proto`;
     - `Accept: application/proto`;
     - `Authorization: Basic <apiKey>` — буквально строка `"Basic " + apiKey` **без** base64-кодирования, где `<apiKey>` — единое внутреннее значение `api_key ?? windsurf_api_key` по приоритету §12.1 п. 2 (при прямом вызове `fetchDevinUserStatus` с объектом учётных данных применяется тот же приоритет `api_key`, при его отсутствии/пустоте — `windsurf_api_key`);
   - тело: `Uint8Array`, сформированный `encodeGetUserStatusRequestProto(...)`;
   - таймаут: `10 000` мс (переопределяется через `options.timeoutMs`).
2. **Кодирование запроса `encodeGetUserStatusRequestProto` (`exa.codeium_common_pb.Metadata`):**
   - `GetUserStatusRequest` содержит поле `1` (`metadata`, wire-тег `0x0a`, length-delimited) типа `exa.codeium_common_pb.Metadata`.
   - Внутри `Metadata` кодируются ровно 7 строковых полей (wire type `2`, length-delimited UTF-8; пустые строки опускаются по правилам Proto3):
     - поле `1` (`ide_name`, тег `0x0a`) = `"chisel"` (не `"devin-cli"`);
     - поле `2` (`extension_version`, тег `0x12`) = версия CLI, извлечённая из раскрытого пути бинарника `resolveDevinBin()` (сегмент `^\d+\.\d+\.\d+$`, либо явный `options.extensionVersion`), фолбэк `"3000.12.43"`;
     - поле `3` (`api_key`, тег `0x1a`) = `<apiKey>`;
     - поле `4` (`locale`, тег `0x22`) = `"en"`;
     - поле `5` (`os`, тег `0x2a`) = платформа из `options.platform ?? process.platform`: `"darwin"` → `"macos"`, `"win32"` → `"windows"`, все прочие значения (включая `"linux"`) → `"linux"`;
     - поле `7` (`ide_version`, тег `0x3a`) = та же версия CLI, что и `extension_version` (фолбэк `"3000.12.43"`);
     - поле `12` (`extension_name`, тег `0x62`) = `"chisel"`.
   - `encodeGetUserStatusRequestProto(input)` принимает плоский объект параметров либо `{ metadata }` (в camelCase и/или snake_case: `ideName`/`ide_name`, `extensionVersion`/`extension_version`, `apiKey`/`api_key`, `locale`, `os`, `ideVersion`/`ide_version`, `extensionName`/`extension_name`) с умолчаниями `ideName = "chisel"`, `extensionVersion = "3000.12.43"`, `locale = "en"`, `os = "linux"`, `ideVersion = extensionVersion`, `extensionName = "chisel"`.
3. **Разбор ответа по `Content-Type` (`decodeGetUserStatusResponseProto` и JSON):**
   - при успешном HTTP-ответе (`response.ok`) способ разбора выбирается по заголовку `Content-Type` ответа (без учёта регистра, с поддержкой параметров вида `; charset=utf-8`):
     - если `Content-Type` ответа содержит `application/json` — тело разбирается как JSON (`await response.json()`; сохраняется для совместимости и удобных JSON-стабов в тестах);
     - иначе (включая `application/proto` и `application/proto; ...`) — бинарное тело декодируется через `decodeGetUserStatusResponseProto(new Uint8Array(await response.arrayBuffer()))`;
   - номера полей protobuf ответа:
     - `GetUserStatusResponse`: `.1 = userStatus`;
     - `UserStatus`: `.5 = teamId`, `.7 = email`, `.13 = planStatus`, `.36 = userId`;
     - `PlanStatus`: `.1 = planInfo`, `.2 = planStart`, `.3 = planEnd`, `.14 = dailyQuotaRemainingPercent`, `.15 = weeklyQuotaRemainingPercent`, `.17 = dailyQuotaResetAtUnix`, `.18 = weeklyQuotaResetAtUnix`;
     - `PlanInfo`: `.2 = planName`, `.9 = monthlyPromptCredits`, `.10 = monthlyFlowCredits`, `.33 = devinInfo` (внутри `.4 = orgId`), `.35 = billingStrategy`, `.36 = hideDailyQuota`, `.37 = hideWeeklyQuota`.
4. **Классификация, диагностика Connect-ошибок и санитайзер (`parseConnectErrorResponse`, `sanitizeErrorMessage`):**
   - бинарник CLI не найден (`resolveExecutablePath(args.command) === null` в `plugins/bb-plugin-provider-devin/src/vendor/acp-bridge.js`) → `{ supported: true, usage: { status: "not_installed" } }`;
   - HTTP `401` / `403` → `{ supported: true, usage: { status: "expired" } }`;
   - **JSON-тело ошибок Connect (`parseConnectErrorResponse` [new]):** даже при исходящем `Content-Type: application/proto` ошибки Connect-сервера приходят JSON-телом `{"code":"...","message":"..."}`. Для неуспешного ответа (`!response.ok`, кроме уже обработанных `401`/`403`) хелпер ошибки разбирает JSON-тело (при `Content-Type`, содержащем `application/json`, или пустом `Content-Type`, с безопасным `try/catch`) и возвращает `{ isUnauthenticated, detail }`:
     - при `isUnauthenticated === true` (`code === "unauthenticated"` / `"UNAUTHENTICATED"` / `16`) → `{ supported: true, usage: { status: "expired" } }`;
     - иначе при непустом `detail` (сформированном из непустых после `trim()` `code` и/или `message`: `"<code> <message>"`, если непусты оба поля, либо единственное непустое поле без лишних пробелов) → `{ supported: true, usage: { status: "error", message: sanitizeErrorMessage("Devin usage request failed (HTTP <status>: <detail>).", apiKey), planLabel: null, accountEmail: null } }` (при обоих непустых полях строка до санитизации: `"Devin usage request failed (HTTP <status>: <code> <message>)."`);
     - иначе (не-JSON тело, пустое тело, ошибка разбора JSON или пустые `code` и `message`) → `{ supported: true, usage: { status: "error", message: sanitizeErrorMessage("Devin usage request failed (HTTP <status>).", apiKey), planLabel: null, accountEmail: null } }`;
   - сетевые сбои, таймаут либо успешный ответ без `userStatus` → `{ supported: true, usage: { status: "error", message, planLabel: null, accountEmail: null } }`, где `message` проходит через `sanitizeErrorMessage`;
   - **Санитайзер `sanitizeErrorMessage(errorOrMessage, apiKey)`:**
     - заменяет все вхождения активного `apiKey` и `encodeURIComponent(apiKey)` на `[redacted]`;
     - удаляет query-строки и фрагменты из URL;
     - в регулярном выражении для пар/заголовков `authorization`, `windsurf_api_key`, `api_key` (с разделителями `:` и `=`, без учёта регистра) расширяет префикс схемы с `(?:bearer\s+)?` до `(?:(?:bearer|basic)\s+)?`, маскируя целиком `Authorization: Basic <любой секрет>`, `Authorization: Bearer <любой секрет>`, `windsurf_api_key=<секрет>`, `api_key=<секрет>` в `<ключ>=[redacted]` (имя ключа/заголовка может остаться, схема и значение секрета — никогда).

### 12.3. Нормализация идентичности, тарифа и окон (`normalizeDevinUserStatus`)

Функция `normalizeDevinUserStatus(raw)` [new] строит каноническую структуру `ok` для `provider/usage`, совместимую со строгими схемами `providerUsageSchema` и `providerUsageWindowSchema` в `@get-bb/plugin-sdk@0.6.132` (`plugins/bb-plugin-provider-devin/src/vendor/acp-bridge.js`):

1. **Ключ идентичности (`accountKey`):**
   - формат: `cognition:devin:<scopeId>:<userId>`;
   - `userId` — непустой `user_status.user_id` (`userId`); если `userId` пуст или отсутствует, `accountKey = null`;
   - `scopeId = encodeURIComponent(orgId || teamId || "personal")`, где `orgId = plan_info.devin_info.org_id`, `teamId = user_status.team_id`;
   - `primary_org_id` и `api_url` **не используются** (одинаковы у разных личных аккаунтов); email, имя и токены в ключ не входят.
2. **Тариф и почта:**
   - сначала вычисляется `trimmed = typeof planName === "string" ? planName.trim() : ""`;
   - `planLabel` — нормализованный `trimmed`: известные тарифы `Free`, `Pro`, `Max`, `Teams`, `Enterprise`, для прочих непустых строк — первая буква заглавная; пустая или пробельная строка → `null`;
   - `plan = trimmed ? { id: trimmed.toLowerCase(), multiplier: null } : null`;
   - `accountEmail` — строка, проходящая `/^[^\s@]+@[^\s@]+\.[^\s@]+$/`, иначе `null` (`providerUsageSchema` требует `z.string().email().nullable()`).
3. **Окна квот (`windows`):**
   - для каждого окна вычисляется `usedPercent` в отрезке `[0, 100]` (для квотных окон с процентом остатка: `usedPercent = clamp(100 - remainingPercent, 0, 100)`), `resetsAt` — ISO-строка или `null`, детерминированный непустой `id`, `kind` (`"daily" | "weekly" | "custom"`), `label` и `model` (`string | null`);
   - ключ `cost` включается в объект окна `readDevinUsage` **только** при конечном `limitUsdCents >= 1` (и целых неотрицательных `usedUsdCents`), а при отсутствии стоимости ключ `cost` **опускается** (`providerUsageWindowSchema` объявляет `cost` как `.optional()`, не `.nullable()`; при публикации через `provider-usage.v1` в `server.ts` передаётся `w.cost ?? null`);
   - **безопасная проверка сентинела «без лимита» (`18446744073709551615` / `uint64::MAX` / `-1`):** поскольку `18446744073709551615` превышает `Number.MAX_SAFE_INTEGER` и теряет точность при приведении к `Number`, проверка выполняется без потери точности — для строк и `BigInt` через точное сравнение (`"18446744073709551615"`, `"-1"`, `18446744073709551615n`, `< 0n`), а для `number` через порог `>= Number.MAX_SAFE_INTEGER` (а также `<= 0` или `!Number.isFinite(...)`); любое такое значение трактуется как «без лимита» и окон не создаёт;
   - **разбор `planEnd`:** дата сброса цикла поддерживает оба представления `google.protobuf.Timestamp` — объект `{ seconds }` (бинарный protobuf / объектный JSON с `seconds > 0` → `new Date(Number(seconds) * 1000).toISOString()`) и ISO-8601 строку ProtoJSON (валидируемую и нормализуемую в ISO-строку); при отсутствии или невалидности → `null`.
   - Порядок построения и детерминированные `id` окон:
     1. **`Daily limit`** (`id: "daily"`, `kind: "daily"`, `model: null`) — строится, если активен квотный режим (`billingStrategy === 2` / `"BILLING_STRATEGY_QUOTA"`, либо `dailyQuotaResetAtUnix > 0`, либо `dailyQuotaRemainingPercent !== undefined`), `hideDailyQuota !== true` и (`dailyQuotaResetAtUnix > 0` или `dailyQuotaRemainingPercent !== undefined`), с `usedPercent = clamp(100 - remainingPercent, 0, 100)`. На `Max` сервер выставляет `hideDailyQuota = true` — дневное окно не строится. **Ловушка Proto3:** при остатке `0%` поле `dailyQuotaRemainingPercent` опускается на проводе и в ProtoJSON при `dailyQuotaResetAtUnix > 0`; отсутствующий процент в таком случае трактуется как `0%` остатка → `usedPercent = 100`.
     2. **`Weekly limit`** (`id: "weekly"`, `kind: "weekly"`, `model: null`) — строится по тем же правилам по `hideWeeklyQuota`, `weeklyQuotaRemainingPercent` и `weeklyQuotaResetAtUnix` (включая `usedPercent = clamp(100 - remainingPercent, 0, 100)` и правило Proto3 для опущенного процента при `weeklyQuotaResetAtUnix > 0` → `usedPercent = 100`).
     3. **`Billing cycle` / `ACU limit`** (`id: "billing-cycle"` / `id: "acu-limit"`, `kind: "custom"`, `model: null`) — если задан конечный не-сентинельный `dollarsLimit > 0`, строится окно `Billing cycle` с `cost: { usedUsdCents, limitUsdCents }` и сбросом по `planEnd` (`{ seconds }` или ISO-строка); иначе если задан конечный не-сентинельный `acuLimit > 0`, строится окно `ACU limit` с `usedPercent = clamp(acuConsumed / acuLimit * 100, 0, 100)` и сбросом по `planEnd`.
     4. **`Extra usage`** (`id: "extra-usage"`, `kind: "custom"`, `model: null`) — при `topUpStatus.topUpEnabled === true` и конечном не-сентинельном `monthlyTopUpAmount > 0` строится окно `Extra usage` с долей `topUpSpent / monthlyTopUpAmount` и сбросом по `planEnd` (`{ seconds }` или ISO-строка). Поле `overageBalanceMicros` без верхнего лимита как полоса **не рендерится** (иначе искажает расчёт худшего окна машины и индикатор вкладки).
     5. **Модельные окна** (`id: "model:<kind>:<slug>"`, где `<kind>` — `"daily"` | `"weekly"`, а `<slug>` — детерминированный непустой slug очищенного имени модели в нижнем регистре; `label`: `Daily · <Model>` с `kind: "daily"` / `Weekly · <Model>` с `kind: "weekly"`, поле `model: cleanDevinModelLabel(name)`) — если в ответе присутствуют модельные или групповые квоты с конечным процентом и `hideQuota !== true`, строятся окна с именем, пропущенным через `cleanDevinModelLabel(name)` [new]. `cleanDevinModelLabel` заменяет `/\bSWE-2\.1\s+Medium\b/giu` на `"SWE-2.1"`: строка `"SWE-2.1 Medium"` никогда не попадает ни в `label`, ни в `model` ([ADR-0047](../adr/0047-devin-swe-2-1-subagents.md)). При нормализации в `bb-plugin-usage-pro` функция `normalizeUsageMeasurement` (`plugins/bb-plugin-usage-pro/dist/provider-usage-base.js`, не изменяется) для `kind: "daily"` с непустым `model` переписывает `label` в `Daily limit · <Model>` (для `kind: "weekly"` — в `Weekly · <Model>`); оба варианта переводятся в `formatWindowLabel` ([`usage-account-display.md`](usage-account-display.md) §8 п. 3).
     6. **Кредитный фолбэк** (`Prompt credits` с `id: "prompt-credits"` / `Flow credits` с `id: "flow-credits"`, `kind: "custom"`, `model: null`) — добавляется **только** при `windows.length === 0` и конечном не-сентинельном `monthlyPromptCredits > 0` для `Prompt credits` (и аналогично `monthlyFlowCredits > 0` для `Flow credits`).

### 12.4. Встраивание в диалект и публикация `provider-usage.v1`

1. **Диалект и вендорный мост:**
   - в `plugins/bb-plugin-provider-devin/src/devin-dialect.js` добавляется `DEVIN_ACP_MAINTENANCE` [new] = `{ loginCommand: "devin auth login", readAccount: readDevinAccount, readUsage: readDevinUsage }` (без `installer`), подключаемый в `DEVIN_ACP_DIALECT.maintenance`;
   - в `plugins/bb-plugin-provider-devin/scripts/vendor-acp-bridge.mjs`:
     - добавляется верхнеуровневый импорт `{ readDevinAccount, readDevinUsage }` из `../devin-usage.mjs` рядом с `resolveDevinBin`;
     - **патч проверок установщика в вендорном мосте:** в исходном `@get-bb/plugin-sdk` (`plugins/bb-plugin-provider-devin/src/vendor/acp-bridge.js`) функция `healthResult` вычисляет `maintained = args.maintenance !== void 0` (что выставляет `canInstall: true` и `canUpdate: true` при наличии `maintenance` без `installer`), а `getAcpProviderInstallationStatus` и `buildAcpProviderInstallationRun` проверяют `args.maintenance !== void 0` / `args.maintenance === void 0` и вызывают `args.maintenance.installer()`, падая с `TypeError`. Скрипт `scripts/vendor-acp-bridge.mjs` заменяет эти три проверки на `typeof args.maintenance?.installer === "function"` (и `!== "function"` в `buildAcpProviderInstallationRun`): для `DEVIN_ACP_MAINTENANCE` без `installer` флаги `canInstall` и `canUpdate` в `provider/health` остаются `false` (при сохранённом `loginCommand: "devin auth login"`), а вызовы `provider/installation/status` (`installAction: null`) и `provider/installation/run` (`{ available: false, message }`) не падают;
     - `plugins/bb-plugin-provider-devin/src/vendor/acp-bridge.js` пересобирается командой `npm run vendor`;
   - в `plugins/bb-plugin-provider-devin/scripts/devin-dialect.test.mjs` при вычислении `plugins/bb-plugin-provider-devin/src/devin-dialect.js` через `new Function` передаются тестовые заглушки `readDevinAccount` и `readDevinUsage`;
   - поскольку `getAcpProviderUsage` и `getAcpProviderHealth` в `plugins/bb-plugin-provider-devin/src/vendor/acp-bridge.js` вызывают `readUsage()` и `readAccount()` без аргументов:
     - `readDevinUsage(options?)` по умолчанию читает `process.env`, `process.platform`, `homedir()`, глобальный `fetch` и `resolveDevinBin()`, принимая `options` для изолированных тестов;
     - `readDevinAccount(options?)` по умолчанию читает только локальные `process.env`, `process.platform`, `homedir()` и файловую систему (без `fetch` и сетевых запросов), принимая `options` для изолированных тестов.
2. **Серверная часть и `provider-usage.v1` (`plugins/bb-plugin-provider-devin/server.ts`):**
   - в `bb.providers.register` выставляется `maintenance: { health: true, usage: true, installation: false }`;
   - в `plugins/bb-plugin-provider-devin/server.ts` объявляется и экспортируется собственный Zod-контракт `devinUsageSourceRpcContract` [new] (через `defineRpcContract` для `"provider-usage.v1.listResources"` и `"provider-usage.v1.getResource"`), полностью идентичный схемам `usageResourceListSchema` / `usageMeasurementSchema` из `plugins/bb-plugin-usage-pro/dist/provider-usage-base.js` (~15120–15194), без кросс-импорта `dist` пакета `bb-plugin-usage-pro` (в `usage-pro` эти схемы не экспортируются);
   - функция `registerDevinUsageSource` [new] регистрирует discoverable RPC `provider-usage.v1.listResources` и `provider-usage.v1.getResource` по контракту `devinUsageSourceRpcContract`:
     - **`listResources`:** собирает кандидатов инвентаря по `bb.sdk.hosts.list()` (пропуская `host.type === "ephemeral"`) × `bb.sdk.providers.list({ hostId, capability: "usage" })` для `pluginId === "provider-devin" && id === "acp-devin"` без сетевых запросов к Devin и без вызовов `bb.sdk.system.usageLimits` (контракт `provider-usage.v1` остаётся дешёвым и детерминированным).
       - **Фильтр публикации (PLUG-502):** ресурс `<hostId>:acp-devin` включается в ответ `listResources`, **только если** выполняется условие `entry.hostStatus === "connected" || lastObservedAt.has(entry.resourceId)`:
         - отключённый хост (`hostStatus !== "connected"`), по ресурсу которого в текущем процессе плагина не было ни одного успешного (`status === "ok"`) наблюдения (`!lastObservedAt.has(entry.resourceId)`, в том числе если хост ранее был подключён и возвращал только `unauthenticated` / `not_installed` / `expired` / `error`, после чего отключился), **не публикуется** — в `bb-plugin-usage-pro` не создаются пустые или ошибочные карточки Devin для офлайн-машин без наблюдений;
         - отключённый хост (`hostStatus !== "connected"`), по ресурсу которого в текущем процессе уже было хотя бы одно успешное наблюдение (`lastObservedAt.has(entry.resourceId)`), **остаётся в списке** с сохранённым `accountKey` (`lastKnownAccountKey.get(entry.resourceId) ?? null`), чтобы карточка общей квоты в `bb-plugin-usage-pro` сохраняла привязку машины;
         - подключённый хост (`hostStatus === "connected"`) публикуется всегда, как прежде — независимо от наличия прошлых наблюдений и текущего статуса (включая `unauthenticated`, так как это полезная диагностика);
       - **Срок жизни карт наблюдений (осознанное поведение):** карты `okCache`, `lastKnownAccountKey` и `lastObservedAt` живут только в памяти процесса плагина и сбрасываются при перезагрузке `provider-devin` или перезапуске сервера BB (без персистентности на диске). После перезагрузки отключённый хост, по которому в новом процессе ещё не было успешного наблюдения, остаётся скрытым в `listResources` до подключения хоста;
       - возвращает `{ resources }` (верхнеуровневый `label` для хост-источника опускается), где каждый опубликованный ресурс содержит:
         - `id` — стабильный непустой идентификатор по `[hostId, "acp-devin"]`;
         - `providerId: "acp-devin"`;
         - `label` — обязательная непустая строка (например, `displayName || "Devin"`);
         - `accountKey` — `null` либо последний известный канонический ключ этого ресурса (`cognition:devin:<scopeId>:<userId>`);
         - `scope: { kind: "host", hostId, hostName }`.
     - **`getResource({ resourceId, refresh })`:** работает поверх того же опубликованного инвентаря (`entry.hostStatus === "connected" || lastObservedAt.has(entry.resourceId)`) и возвращает объект измерения верхнего уровня **`{ accountKey, observedAt, usage }`** (с `accountKey` строго на верхнем уровне, поскольку `bb-plugin-usage-pro` читает `measurement.accountKey` для дедупликации):
       - если ресурс отсутствует в текущем `listResources` — либо хост/провайдер исчезли из инвентаря BB, либо хост отключён (`hostStatus !== "connected"`) и не имеет ни одного успешного наблюдения в этом процессе (`!lastObservedAt.has(resourceId)`, PLUG-502) — очищает `okCache`, `lastKnownAccountKey` и `lastObservedAt` для `resourceId` и завершает RPC ошибкой `new Error("Usage resource no longer exists.")` по контракту `provider-usage.v1` (потребитель перечитывает `listResources`);
       - если ресурс опубликован в `listResources` и хост отключён (`hostStatus !== "connected"`, то есть `lastObservedAt.has(resourceId) === true`) — сбрасывает `okCache` для `resourceId` и локализует ошибку в возвращаемом измерении `{ accountKey, observedAt, usage: { status: "error", message: 'Host "<hostName>" is disconnected.', plan: null, accountEmail: null, planLabel: null } }` с сохранёнными `lastKnownAccountKey` (либо `null`, если у успешного наблюдения `userId` был пуст) и `lastObservedAt`, без падения RPC и без вызова `bb.sdk.system.usageLimits`;
       - для подключённого хоста фактический опрос выполняется вызовом `bb.sdk.system.usageLimits({ hostId, providerId: "acp-devin", refresh })` (как в встроенных `provider-acp` / `provider-codex`), который маршрутизирует запрос в `provider/usage` на целевом хосте;
       - параллельные запросы к одному `resourceId` объединяются in-flight дедупликацией;
       - успешное измерение (`status === "ok"`) кэшируется на `60_000` мс при `refresh === false` и перечитывается при `refresh === true`;
       - при успешном опросе (`status === "ok"`) обновляется `lastObservedAt` (`observedAt`, целый epoch мс; `null`, если успешных опросов не было) и запоминается последний известный `accountKey` ресурса в `lastKnownAccountKey` (при `status === "ok"` с `accountKey === null` он сбрасывается в `null`; при не-`ok` `lastObservedAt` не обновляется и сохраняется последний известный `accountKey` или `null`);
       - при адаптации ответа `bb.sdk.system.usageLimits({ hostId, providerId: "acp-devin", refresh })` к выходной схеме `devinUsageSourceRpcContract` (идентичной `usageMeasurementSchema`):
         - `accountKey` передаётся на верхнем уровне `{ accountKey, observedAt, usage }`;
         - все ветки статуса в `usage` несут поля `plan` (`{ id, multiplier } | null`), `accountEmail` (`string | null`), `planLabel` (`string | null`);
         - каждое окно в `usage.windows` имеет детерминированный непустой `id` (`"daily"`, `"weekly"`, `"billing-cycle"`, `"acu-limit"`, `"extra-usage"`, `"model:<kind>:<slug>"`, `"prompt-credits"`, `"flow-credits"`), `kind` (`"daily" | "weekly" | "custom"`), `label`, `usedPercent`, `resetsAt`, `model: w.model ?? null` и `cost: w.cost ?? null` (для модельных окон с `kind: "daily"` последующую перепись `label` в `Daily limit · <Model>` в `normalizeUsageMeasurement` покрывает `formatWindowLabel` по [`usage-account-display.md`](usage-account-display.md) §8 п. 3).
   - **Проверка `bb-plugin-usage-pro` (PLUG-502):** по `plugins/bb-plugin-usage-pro/dist/provider-usage-base.js` и `plugins/bb-plugin-usage-pro/app.bundle.js` подтверждено, что `bb-plugin-usage-pro` получает карточки `acp-devin` **исключительно** через discoverable RPC `provider-usage.v1` плагина `bb-plugin-provider-devin` (`bb.sdk.providers.list()` используется только для метаданных отображения, локальных фолбэк-сборщиков для Devin нет). Дублирующий фильтр и изменения кода в `bb-plugin-usage-pro` не требуются. Поскольку `bb-plugin-usage-pro` держит в памяти снимки `machineSnapshots` по ранее успешно опрошенным машинам ([`usage-pro-all-machines.md`](usage-pro-all-machines.md) §4, §4.1), при выкладке PLUG-502 перезагружаются оба плагина — `provider-devin` и `usage-pro`.
3. **Тесты:** модульные и интеграционные тесты вынесены в `plugins/bb-plugin-provider-devin/scripts/devin-usage.test.mjs` и подключены в скрипт `"test"` файла `plugins/bb-plugin-provider-devin/package.json` (без запуска реального `devin` CLI и без чтения реального `credentials.toml`, строго на фикстурах с низкоэнтропийными синтетическими значениями и DI-стабах `fetch`/`fs`; матрицы приёмки — [`docs/specs/acceptance/PLUG-496.md`](acceptance/PLUG-496.md), [`docs/specs/acceptance/PLUG-497.md`](acceptance/PLUG-497.md), [`docs/specs/acceptance/PLUG-499.md`](acceptance/PLUG-499.md) и [`docs/specs/acceptance/PLUG-502.md`](acceptance/PLUG-502.md)).

### Новые сущности

- `docs/adr/0067-devin-usage-tracking.md`, `docs/specs/acceptance/PLUG-496.md`, `docs/specs/acceptance/PLUG-497.md`, `docs/specs/acceptance/PLUG-499.md`, `docs/specs/acceptance/PLUG-502.md` [new]
- `plugins/bb-plugin-provider-devin/src/devin-usage.mjs`: `resolveDevinCredentialsPath`, `parseDevinCredentialsToml`, `cleanDevinModelLabel`, `encodeGetUserStatusRequestProto`, `decodeGetUserStatusResponseProto`, `parseConnectErrorResponse` [new], `sanitizeErrorMessage`, `fetchDevinUserStatus`, `normalizeDevinUserStatus`, `readDevinUsage`, `readDevinAccount`, `BB_DEVIN_CREDENTIALS_PATH`, `../devin-usage.mjs`
- `plugins/bb-plugin-provider-devin/src/devin-dialect.js`: `DEVIN_ACP_MAINTENANCE`
- `plugins/bb-plugin-provider-devin/server.ts`: `devinUsageSourceRpcContract`, `registerDevinUsageSource`
- `plugins/bb-plugin-provider-devin/scripts/devin-usage.test.mjs`
- Протокольные поля, тарифы и константы `SeatManagementService/GetUserStatus` и `credentials.toml` (внешний wire-контракт и формат учётных данных Devin): `GetUserStatus`, `GetUserStatusRequest`, `GetUserStatusResponse`, `Metadata`, `exa.codeium_common_pb.Metadata`, `UserStatus`, `PlanStatus`, `PlanInfo`, `Teams`, `chisel`, `Connect-Protocol-Version`, `api_key`, `windsurf_api_key`, `api_server_url`, `devin_api_url`, `devin_webapp_host`, `org_id`, `team_id`, `user_id`, `primary_org_id`, `api_url`, `ide_name`, `extension_version`, `locale`, `os`, `ide_version`, `extension_name`, `ideName`, `extensionVersion`, `ideVersion`, `extensionName`, `credit_multiplier`, `hide_daily_quota`, `hide_weekly_quota`, `daily_quota_remaining_percent`, `weekly_quota_remaining_percent`, `daily_quota_reset_at_unix`, `weekly_quota_reset_at_unix`, `billing_strategy`, `dollars_limit`, `acu_limit`, `acu_consumed`, `top_up_status`, `top_up_enabled`, `monthly_top_up_amount`, `top_up_spent`, `overage_balance_micros`, `monthly_prompt_credits`, `monthly_flow_credits`, `plan_info`, `devin_info`, `plan_end`, `user_status`, `userStatus`, `teamId`, `planStatus`, `planInfo`, `planStart`, `planEnd`, `dailyQuotaRemainingPercent`, `weeklyQuotaRemainingPercent`, `dailyQuotaResetAtUnix`, `weeklyQuotaResetAtUnix`, `monthlyPromptCredits`, `monthlyFlowCredits`, `devinInfo`, `orgId`, `billingStrategy`, `hideDailyQuota`, `hideWeeklyQuota`, `dollarsLimit`, `acuLimit`, `acuConsumed`, `topUpStatus`, `topUpEnabled`, `monthlyTopUpAmount`, `topUpSpent`, `overageBalanceMicros`, `hideQuota`, `scopeId`, `machineWorstPct`, `credentials.toml`, `XDG_DATA_HOME`, `LOCALAPPDATA`, `APPDATA`, `BILLING_STRATEGY_QUOTA`

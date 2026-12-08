# ADR-0068: Штатный канал связи `orchestrator_tell` между архитектором и координатором с ленивым автосозданием координатора проекта (`PLUG-510`)

- **Статус:** Принято
- **Дата:** 2026-12-08
- **Связанная спецификация:** [docs/specs/orchestrator.md §6, §13, §18.5, §30, §39](../specs/orchestrator.md) (r34.43), [docs/specs/orchestrator-keepalive.md §36.1, §36.4, §36.12](../specs/orchestrator-keepalive.md) (r36.3)

## Контекст

Инструкции роли `architect` (`role.body.architect`, `role.auto.architect`) предписывают передавать утверждённые задачи, архитектурные решения и разборы эскалаций напрямую координатору проекта, а координатору требуется структурированный обратный канал к архитектору. До `PLUG-510` в `bb-plugin-orchestrator` отсутствовал штатный MCP-инструмент и CLI-команда для такой межагентной передачи:

1. **Ошибки угадывания сырого `bb thread tell`:** модели пытались вызывать низкоуровневый CLI без точной схемы — передавали позиционный `"-"` вместо `--message-file -` или неверный режим доставки, вследствие чего в тред адресата уходило односимвольное сообщение `"-"`, а простаивающий координатор не просыпался при внешнем коде возврата `0`.
2. **Отсутствие координатора в новом проекте:** при старте работы из чата `architect` в проекте ещё может не быть живого неархивного треда с ролью `orchestrator`. Ручное создание пустых чатов координатора при каждом открытии архитектора замусоривает сайдбар пользователя, а молчаливый сбой передачи блокирует передачу утверждённой работы.
3. **Четыре скрытых ловушки `originPluginId === "orchestrator"` в ролях и `keepAlive`:** любой тред, созданный плагином через `bb.sdk.threads.spawn`, получает от ядра BB маркер `originPluginId = "orchestrator"`. Существующие ветки `decideRole`, `effectiveRoleId`/`migratePluginThreadRoles`, `isVisibleRootDto` и `ownerThreadIsLive` трактуют такой тред как делегированного воркера (`executor`) либо как устаревший плагинный тред (`none`) и исключают его из `keepAlive` и маршрутизации уведомлений.

## Решение

### 1. Единый модуль `plugins/bb-plugin-orchestrator/src/tell.ts` [new], MCP, CLI, RBAC и валидация

- Вынести бизнес-логику передачи в чистый тестируемый модуль `plugins/bb-plugin-orchestrator/src/tell.ts` [new] (`runOrchestratorTell` [new], `validateTellMessage` [new]), одинаково вызываемый из MCP-инструмента `orchestrator_tell` [new] и CLI `bb orchestrator tell <orchestrator|architect> (--message <text> | --message-file <path|->) [--thread <threadId>] [--json]` в `plugins/bb-plugin-orchestrator/server.ts`.
- Расширить `ROLES.orchestrator.tools` (`plugins/bb-plugin-orchestrator/src/roles.ts`) и `COORDINATOR_TOOLS` (`plugins/bb-plugin-orchestrator/src/agent-config.ts`) до **7** инструментов, добавив `"orchestrator_tell"` [new]; выдать `ROLES.architect.tools = ["orchestrator_tell"]` [new] (инструменты правки кода, раздачи, слияния, помощников и KB архитектору не выдаются).
- Обеспечить строгий runtime-RBAC в `runOrchestratorTell` [new]:
  - отсутствие `callerThreadId` → `OrchestratorError("caller-unknown", ...)` [new];
  - доступ только для локальных корневых ролей `architect` и `orchestrator` (`callerRoleRow.source !== "delegate"`, отсутствие в `delegations` и `helpers`), иначе → `permission-denied`;
  - отсутствие `callerDto.projectId` → `project-unknown` [new];
  - отправка самому себе (`targetThreadId === callerThreadId`) → `self-target` [new].
- В `validateTellMessage(raw)` [new] жёстко отклонять (`invalid-message` [new]) пустые, пробельные, односимвольные сообщения, а также `"-"` и `"--"`; в CLI отклонять голый позиционный `"-"`.
- Обновить системные инструкции `role.body.architect`, `role.auto.architect` и `role.body.orchestrator` (RU/EN) с явным указанием `orchestrator_tell` [new] / `bb orchestrator tell`, соблюдая лимит `ROLE_INSTRUCTIONS_MAX = 2500` (для `orchestrator` — одной строкой ≤ 130 символов) и не добавляя запрещённые слова (`push`, `in_review`, `--author`).

### 2. Разрешение адресата в проекте и ленивое автосоздание координатора

- Поиск адресата ограничен строго `callerProjectId`:
  - явный `targetThreadId` проверяется на живость/видимость/корневую принадлежность (`target-not-live` [new]), совпадение проекта (`project-mismatch` [new]) и локальной не-делегированной роли (`role-mismatch` [new]);
  - автопоиск обходит кандидатов по приоритету: `last_owner_thread_id` (если роль совпадает с `targetRole`), затем для `orchestrator` — `alertActiveCoordinatorThreadIds` и `orchestratorThreadIds` (`decided_at DESC`), для `architect` — `listThreadRoles({ role: "architect" })` (`decided_at DESC`), отбрасывая делегированные, скрытые, дочерние, архивные, удалённые и чужепроектные треды.
- **Ленивое автосоздание** выполняется **только** для `callerRole === "architect" && targetRole === "orchestrator"` при отсутствии явного `targetThreadId` и живого координатора в проекте:
  - простое открытие/ведение чата архитектора без вызова `orchestrator_tell` [new] создаёт **0** тредов координатора;
  - для `targetRole === "architect"` автосоздания нет — при отсутствии живого архитектора возвращается `OrchestratorError("target-not-found", ...)` [new];
  - параллельные вызовы сериализуются по `projectId` через in-memory замок `coordinatorCreateLocks` [new] (`Map<string, Promise<unknown>>`), исключая создание двух координаторов-дубликатов;
  - `threads.spawn` получает `visibility: "visible"`, локализованный заголовок `t("tell.coordinatorTitle")` [new] (`"Оркестратор"` / `"Orchestrator"`), унаследованные от треда архитектора `providerId`/`model`/`reasoningLevel`, `permissionMode: "full"` и **само отформатированное сообщение в `prompt`** без последующего повторного `threads.send` (т.к. `threads.spawn` в BB SDK немедленно запускает первый ход до возврата `spawned.id`).

### 3. Закрытие 4 ловушек `originPluginId === "orchestrator"` и выбор `source = "owner"` без table-rebuild миграции

1. **Ловушка А (`decideRole`, `plugins/bb-plugin-orchestrator/src/roles.ts`):** так как синхронный хук `message.dispatch` срабатывает внутри `threads.spawn` до возврата `spawned.id`, в ветке `originPluginId === "orchestrator"` при `!facts.parentThreadId`, отсутствии записи помощника/активного делегирования и заголовке `isAutoCoordinatorTitle(facts.title)` [new] (`"Оркестратор"` / `"Orchestrator"` / `"coordinator"`) возвращается `"orchestrator"`, а не `"executor"`.
2. **Ловушка Б (`effectiveRoleId` и `migratePluginThreadRoles`, `plugins/bb-plugin-orchestrator/src/agent-config.ts`):** `effectiveRoleId` не сбрасывает `roleId === "orchestrator"` в `NO_ROLE`, если `facts.originPluginId === "orchestrator"`, `facts.parentThreadId == null`, нет записи в `delegations`/`helpers` и `roleSourceByThreadId?.(facts.threadId) !== "delegate"` [new]. В `migratePluginThreadRoles` аналогично защищаются корневые не-делегированные треды с `pluginId === "orchestrator"`.
3. **Ловушка В (запись `thread_roles` с `source = "owner"` без table-rebuild миграции):** в схеме SQLite (`plugins/bb-plugin-orchestrator/src/store.ts:339, 917`) таблица `thread_roles` защищена ограничением `CHECK (source IN ('hook','delegate','owner'))`, а тип `ThreadRoleSource = "hook" | "delegate" | "owner"`. Вместо рискованной table-rebuild миграции `thread_roles` ради отдельного литерала `'tell'` сразу после возврата `spawned.id` плагин записывает:
   - `store.setThreadRole(spawned.id, "orchestrator", "owner")` — источник `"owner"` не равен `"delegate"` и не равен `"hook"`, поэтому `resolveLocalRootRole` распознаёт видимого корневого координатора, `migratePluginThreadRoles` (выбирающий `source: "hook"`) не трогает строку, а схема SQLite не требует миграции;
   - `threads.updatePluginMetadata?.({ threadId: spawned.id, pluginId: "orchestrator", set: { role: "orchestrator" } }).catch(() => {})` — синхронизирует UI-бейдж роли;
   - машинное событие `"orchestrator.tell"` [new] в `EVENT_KINDS` (`plugins/bb-plugin-orchestrator/src/events.ts`) с флагом `created: true` аудирует факт ленивого автосоздания.
4. **Ловушка Г (`isVisibleRootDto` в `plugins/bb-plugin-orchestrator/src/keepalive.ts` и `ownerThreadIsLive` / `message.dispatched` в `plugins/bb-plugin-orchestrator/server.ts`):** сигнатура `isVisibleRootDto(dto, opts?)` получает опцию `opts?: { allowOwnRootOrchestrator?: boolean }` [new]. Флаг передаётся как `true` строго при подтверждённой локальной не-делегированной роли `orchestrator` (`resolveLocalRootRole(store, threadId) === "orchestrator"`). Автосозданный координатор полноценно обслуживается `keepAlive` и маршрутизацией карточек владельца, тогда как скрытые/дочерние/делегированные треды, не-координаторские роли с `originPluginId === "orchestrator"` и треды чужих плагинов остаются строго отсечёнными.

### 4. Гарантированная доставка, совместимость с `PLUG-509` и верификация пробуждения

- Сообщение оформляется с шапкой `[orchestrator:tell from=@thread:<callerThreadId> role=<callerRole>]\n\n<trimmed>`:
  - начинается с `"[orchestrator"` → `isRealOwnerDispatchedEntry` и `isHumanTurnRequest` не сдвигают `last_owner_thread_id` и `last_human_turn_at`;
  - не начинается с `"[orchestrator:keepalive]"` → `isRealRequest === true`, поэтому спящий (`asleep`) координатор просыпается в `mode = "warm"`.
- При вызове от `orchestrator` фиксируется продуктивное действие `watchdog.markCoordinatorAction(callerThreadId)`.
- Для существующего треда (`created === false`) используется `threads.send({ threadId, mode: "queue-if-active", input: [{ type: "text", text: formattedMessage, mentions: [] }] })`.
- После доставки состояние перечитывается через `threads.get` (с 1–2 короткими повторами при переходном `pending`/`idle`); если тред остался `status === "idle"` и `(queuedMessageCount ?? 0) === 0` — возвращается явная ошибка `OrchestratorError("tell-wake-failed", ...)` [new]. При подтверждённом пробуждении пишется событие `"orchestrator.tell"` [new] и возвращается `{ ok: true, targetThreadId, targetRole, created, status }`.

## Отвергнутые варианты

1. **Документировать сырой `bb thread tell` в промптах вместо нового инструмента.** Отвергнуто: не решает угадывание флагов/односимвольного `"-"`, не обеспечивает проектный RBAC, не создаёт координатора лениво и не верифицирует пробуждение треда после доставки.
2. **Эгер-создание координатора при открытии чата `architect`.** Отвергнуто: создаёт пустые ненужные чаты координатора в сайдбаре при обычных вопросно-ответных консультациях с архитектором.
3. **Table-rebuild миграция SQLite таблицы `thread_roles` ради добавления `source = 'tell'`.** Отвергнуто: пересоздание таблицы с переносом живых строк несёт лишний операционный риск при нулевой функциональной выгоде — существующий `source = "owner"` полностью удовлетворяет инварианту «не `delegate` и не `hook`», а факт автосоздания однозначно фиксируется событием `"orchestrator.tell"` с `created: true`.
4. **Двойная доставка (`threads.spawn` с пустым/служебным промптом + последующий `threads.send`).** Отвергнуто: `threads.spawn` в BB SDK сразу запускает ход по `prompt`, поэтому дополнительный `send` создавал бы лишний ход или гонку дублирования.
5. **Симметричное автосоздание треда `architect` при `targetRole: "architect"`.** Отвергнуто: тред архитектора — осознанная точка входа владельца на сильной модели; при его отсутствии координатор обязан получить явный `target-not-found` [new], а не скрыто порождать новый чат архитектора.

## Последствия

- Архитектор и координатор получают детерминированный, проверяемый схемой и защищённый RBAC канал связи без угадывания низкоуровневых флагов CLI.
- Первый вызов `orchestrator_tell` от архитектора в проекте без координатора автоматически поднимает один видимый корневой тред координатора с полным набором 7 инструментов, корректным UI-бейджем и обслуживанием в `keepAlive`; параллельные вызовы не создают дубликатов.
- Схема SQLite не меняется (0 новых миграций).
- 14 существующих тестов, проверяющих прежнее число инструментов координатора (`6` вместо `7`), легитимно обновляются по матрице §31.5 в [docs/specs/acceptance/PLUG-510.md](../specs/acceptance/PLUG-510.md).

## Новые сущности

- `plugins/bb-plugin-orchestrator/src/tell.ts` [new]: `runOrchestratorTell` [new], `validateTellMessage` [new], `coordinatorCreateLocks` [new], `TellRole` [new], `TellInput` [new], `TellDeps` [new], `TellResult` [new];
- `orchestrator_tell` [new] (инструмент MCP, `ROLES.orchestrator.tools`, `ROLES.architect.tools`, `COORDINATOR_TOOLS`);
- `isAutoCoordinatorTitle` [new] (`plugins/bb-plugin-orchestrator/src/roles.ts`);
- `roleSourceByThreadId` [new], `helperByThreadId` [new] (`ExecutorProbes` в `plugins/bb-plugin-orchestrator/src/agent-config.ts`);
- `allowOwnRootOrchestrator` [new] (`isVisibleRootDto` в `plugins/bb-plugin-orchestrator/src/keepalive.ts`);
- `"orchestrator.tell"` [new] (`EVENT_KINDS` в `plugins/bb-plugin-orchestrator/src/events.ts`);
- `caller-unknown` [new], `project-unknown` [new], `self-target` [new], `invalid-message` [new], `target-not-live` [new], `project-mismatch` [new], `role-mismatch` [new], `target-not-found` [new], `tell-wake-failed` [new] (коды `OrchestratorError`);
- `tell.coordinatorTitle` [new], `tell.sent` [new], `tell.createdAndSent` [new], `tool.tell` [new], `tool.tellInstr` [new], `cli.helpTell` [new], `cli.tellUsage` [new] (ключи i18n в `plugins/bb-plugin-orchestrator/src/i18n/ru.ts` и `plugins/bb-plugin-orchestrator/src/i18n/en.ts`);
- `plugins/bb-plugin-orchestrator/tests/tell.test.ts` [new].

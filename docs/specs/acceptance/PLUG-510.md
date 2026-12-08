# Договор приёмки — `orchestrator`: штатный канал связи `orchestrator_tell` между архитектором и координатором с ленивым автосозданием координатора проекта (`PLUG-510`)

- **Вид работы:** добавление штатного межагентного канала связи (`orchestrator_tell` [new] + `bb orchestrator tell`) между локальными корневыми ролями `architect` и `orchestrator` с ленивым автосозданием видимого корневого координатора проекта (нормативные документы обновлены до кода, ревизия `docs/specs/orchestrator.md` — `34.43`, `docs/specs/orchestrator-keepalive.md` — `36.3`, [ADR-0068](../../adr/0068-orchestrator-tell.md)).
- **Нормативный текст:** `docs/specs/orchestrator.md` (шапка `34.43`, строка статуса, §6, §13.1, §18.5, §30, §39), `docs/specs/orchestrator-keepalive.md` (шапка `36.3`, §36.1 п.2, §36.4, §36.12 п.49), `docs/adr/0068-orchestrator-tell.md`.
- **Область кода:** `plugins/bb-plugin-orchestrator/src/tell.ts` [new], `plugins/bb-plugin-orchestrator/server.ts`, `plugins/bb-plugin-orchestrator/src/roles.ts`, `plugins/bb-plugin-orchestrator/src/agent-config.ts`, `plugins/bb-plugin-orchestrator/src/keepalive.ts`, `plugins/bb-plugin-orchestrator/src/events.ts`, `plugins/bb-plugin-orchestrator/src/i18n/ru.ts`, `plugins/bb-plugin-orchestrator/src/i18n/en.ts`, `plugins/bb-plugin-orchestrator/tests/tell.test.ts` [new], `plugins/bb-plugin-orchestrator/tests/agent-config.test.ts`, `plugins/bb-plugin-orchestrator/tests/cli.test.ts`, `plugins/bb-plugin-orchestrator/tests/roles.test.ts`, `plugins/bb-plugin-orchestrator/tests/keepalive.test.ts`.
- **Миграция SQLite:** **не требуется** — используется существующее ограничение `CHECK (source IN ('hook','delegate','owner'))` таблицы `thread_roles` (`plugins/bb-plugin-orchestrator/src/store.ts:339, 917`) с записью `store.setThreadRole(spawned.id, "orchestrator", "owner")` для автосозданного корневого координатора и аудитом через событие `"orchestrator.tell"` [new] (`created: true`).

## Критерии приёмки (`P1..P6`)

| № | Пункт | Файл и имя теста | Ожидание |
|---|---|---|---|
| P1 | **RBAC и валидация сообщений:** (1) MCP `orchestrator_tell` [new] и CLI `bb orchestrator tell` допускают только локальные корневые роли `architect` и `orchestrator` (без `source === "delegate"` и без записей в `delegations`/`helpers`); (2) вызовы от `executor`, `auditor`, `release-auditor`, `researcher`, `helper`, `none`, треда без роли, делегированного `--level architect` (`source === "delegate"`), строки `delegations` или `helpers` отклоняются с `permission-denied`; отсутствие `callerThreadId` → `caller-unknown` [new], пустой `projectId` → `project-unknown` [new]; (3) `validateTellMessage` [new] и CLI отклоняют пустые, пробельные, односимвольные (`"a"`), `"-"` и `"--"` сообщения (включая голый позиционный `"-"`) с `invalid-message` [new] / `invalid-args`; (4) отправка самому себе (`targetThreadId === callerThreadId`) → `self-target` [new], явный `targetThreadId` другого проекта (`proj-b` vs `proj-a`) → `project-mismatch` [new], архивный/удалённый/скрытый/дочерний `targetThreadId` → `target-not-live` [new], несоответствующая роль → `role-mismatch` [new] | `plugins/bb-plugin-orchestrator/tests/tell.test.ts` [new]: `PLUG-510 (P1) orchestrator_tell enforces RBAC, project isolation and rejects empty/single-char/dash messages` | `ok` |
| P2 | **Доставка в существующий живой тред проекта и верификация пробуждения:** (1) `architect` (`t-arch`) → существующий живой `orchestrator` (`t-coord`) в `proj-a` и обратно `orchestrator` → `architect` (через MCP и CLI `--message` / `--message-file -`): `created === false`, `threads.send` вызывается с `mode: "queue-if-active"` и текстом `[orchestrator:tell from=@thread:t-arch role=architect]\n\n<msg>`, подтверждается `status === "active" \|\| status === "starting" \|\| queuedMessageCount > 0`, пишется событие `"orchestrator.tell"` [new] в `events`, вызывается `watchdog.markCoordinatorAction` при вызове координатором, возвращается `{ ok: true, targetThreadId, targetRole, created: false, status }`; (2) архивные, удалённые, скрытые, дочерние и чужепроектные кандидаты пропускаются при автопоиске; приоритет `last_owner_thread_id` соблюдается; (3) если после `threads.send` и коротких повторов `threads.get` целевой тред остался `status === "idle"` с `queuedMessageCount === 0` — выбрасывается `OrchestratorError("tell-wake-failed", ...)` [new] | `plugins/bb-plugin-orchestrator/tests/tell.test.ts` [new]: `PLUG-510 (P2) delivers to live project peer with queue-if-active, verifies wake and fails with tell-wake-failed if thread stays idle` | `ok` |
| P3 | **Ленивое автосоздание координатора и закрытие 4 ловушек `originPluginId === "orchestrator"`:** (1) открытие и обычный диалог владельца с `architect` без вызова `orchestrator_tell` [new] создаёт **0** тредов координатора; (2) первый вызов `orchestrator_tell` [new] от `architect` к `orchestrator` в `proj-a` без живого координатора создаёт ровно **1** видимый корневой тред (`title`: `"Оркестратор"` / `"Orchestrator"`, `visibility: "visible"`, `parentThreadId: null`, `permissionMode: "full"`, унаследованные `providerId`/`model`/`reasoningLevel`, `prompt` содержит шапку и текст, `threads.send` повторно **не** вызывается, `created === true`), записывает `thread_roles(role = "orchestrator", source = "owner")` и обновляет `pluginMetadata.role = "orchestrator"`, пишет событие `"orchestrator.tell"` [new] с `created: true`; (3) созданный тред с `originPluginId === "orchestrator"` получает роль `"orchestrator"` в `decideRole` (хук внутри `spawn`), сохраняет роль `"orchestrator"` и все **7** инструментов в `buildAgentConfiguration` / `effectiveRoleId` и не сбрасывается `migratePluginThreadRoles`, а также проходит `isVisibleRootDto(dto, { allowOwnRootOrchestrator: true })` [new] в `keepAlive` и `ownerThreadIsLive`; (4) два параллельных вызова `orchestrator_tell` [new] в пустом проекте сериализуются через `coordinatorCreateLocks` [new] и создают ровно **1** координатор (второй получает `created: false`); (5) вызов с `targetRole: "architect"` без живого архитектора в проекте возвращает `target-not-found` [new] с **0** вызовов `threads.spawn` | `plugins/bb-plugin-orchestrator/tests/tell.test.ts` [new]: `PLUG-510 (P3) lazily spawns single visible root coordinator with all 4 originPluginId safeguards and never auto-spawns architect` | `ok` |
| P4 | **Совместимость с `PLUG-509` (`last_owner_thread_id`, `last_human_turn_at`, пробуждение `asleep`):** (1) доставка `[orchestrator:tell from=@thread:t-arch role=architect]` не перезаписывает `last_owner_thread_id` и `last_owner_message_at` в `plugin_meta` (`isRealOwnerDispatchedEntry === false`) и не сдвигает `keepalive_state.last_human_turn_at` (`isHumanTurnRequest === false`); (2) приход `[orchestrator:tell ...]` в спящий (`mode = "asleep"`) координатор распознаётся `isRealRequest === true` и штатно будит его в `mode = "warm"` (`keepalive.wake`, `reason: "turn"`); (3) автосозданный корневой координатор (`originPluginId: "orchestrator"`, `role = "orchestrator"`, `source = "owner"`) штатно обслуживается `KeepAliveService` на профиле `"prov-alpha"`, при этом не-координаторские роли с `originPluginId: "orchestrator"` и делегированные/скрытые/дочерние треды по-прежнему отсекаются | `plugins/bb-plugin-orchestrator/tests/keepalive.test.ts`: `PLUG-510 (P4) orchestrator_tell wakes asleep coordinator without shifting last_human_turn_at or last_owner_thread_id and auto-spawned root coordinator passes keepAlive` | `ok` |
| P5 | **Системные инструкции, инструменты ролей и бюджет `ROLE_INSTRUCTIONS_MAX <= 2500`:** в RU и EN (`approvalMode = "auto"`, `"manual"`, `undefined`): (1) `ROLES.orchestrator.tools` и `COORDINATOR_TOOLS` содержат 7 инструментов включая `"orchestrator_tell"` [new], `ROLES.architect.tools` строго равен `["orchestrator_tell"]` [new]; (2) `role.body.architect`, `role.auto.architect` и `role.body.orchestrator` явно предписывают `orchestrator_tell` [new] / `bb orchestrator tell` без угадывания сырого `bb thread tell`; (3) длина всех ролей `ROLE_IDS` во всех режимах `<= ROLE_INSTRUCTIONS_MAX` (`2500`, с запасом для `handoffPath`), сохранены все regex-инварианты `PLUG-455` и `PLUG-466` и отсутствуют запрещённые слова (`push`, `in_review`, `--author`) | `plugins/bb-plugin-orchestrator/tests/roles.test.ts`: `PLUG-510 (P5) architect and orchestrator instructions prescribe orchestrator_tell within 2500-char budget without forbidden words` | `ok` |
| P6 | **Регрессия, сборка, `boundaries`, Zero-Leak и синхронность спеки:** все новые тесты `P1–P5`, 14 обновлённых тестов матрицы §31.5, `plugins/bb-plugin-orchestrator/tests/boundaries.test.ts` и полный `npm test`, `npm run typecheck`, `npm run build` в `plugins/bb-plugin-orchestrator`, `scripts/check-changed-plugins.sh` зелёные; во всём диффе `0` реальных ID, имён хостов, домашних путей, секретов, имён провайдеров в `keepalive.ts` и трейлеров соавторства; `git diff --check <base>..HEAD` и `gitleaks git --log-opts="<base>..HEAD" --no-banner` чистые; ревизия `34.43` синхронна в строках 5 и 14 `docs/specs/orchestrator.md` | Команды в разделе «Как проверять» ниже | `ok` |

## Новые сущности

- `plugins/bb-plugin-orchestrator/src/tell.ts` [new] — чистый модуль канала `orchestrator_tell`: `runOrchestratorTell` [new], `validateTellMessage` [new], `coordinatorCreateLocks` [new], `TellRole` [new], `TellInput` [new], `TellDeps` [new], `TellResult` [new];
- `orchestrator_tell` [new] — MCP-инструмент (`plugins/bb-plugin-orchestrator/server.ts`), элемент `ROLES.orchestrator.tools` и `ROLES.architect.tools` (`plugins/bb-plugin-orchestrator/src/roles.ts`) и `COORDINATOR_TOOLS` (`plugins/bb-plugin-orchestrator/src/agent-config.ts`);
- `isAutoCoordinatorTitle` [new] — проверка заголовка автосоздаваемого видимого корневого координатора в `decideRole` (`plugins/bb-plugin-orchestrator/src/roles.ts`);
- `roleSourceByThreadId` [new], `helperByThreadId` [new] — необязательные пробы `ExecutorProbes` (`plugins/bb-plugin-orchestrator/src/agent-config.ts`, подключаются в `plugins/bb-plugin-orchestrator/server.ts`);
- `allowOwnRootOrchestrator` [new] — опция `isVisibleRootDto(dto, opts?)` (`plugins/bb-plugin-orchestrator/src/keepalive.ts`);
- `"orchestrator.tell"` [new] — вид события в `EVENT_KINDS` (`plugins/bb-plugin-orchestrator/src/events.ts`);
- `caller-unknown` [new], `project-unknown` [new], `self-target` [new], `invalid-message` [new], `target-not-live` [new], `project-mismatch` [new], `role-mismatch` [new], `target-not-found` [new], `tell-wake-failed` [new] — коды структурированных ошибок `OrchestratorError`;
- `tell.coordinatorTitle` [new], `tell.sent` [new], `tell.createdAndSent` [new], `tool.tell` [new], `tool.tellInstr` [new], `cli.helpTell` [new], `cli.tellUsage` [new] — ключи локализации (`plugins/bb-plugin-orchestrator/src/i18n/ru.ts`, `plugins/bb-plugin-orchestrator/src/i18n/en.ts`);
- `plugins/bb-plugin-orchestrator/tests/tell.test.ts` [new] — приёмочные и модульные тесты `PLUG-510`.

## Матрица легитимно обновляемых существующих тестов (§31.5)

При добавлении 7-го инструмента `"orchestrator_tell"` [new] в `ROLES.orchestrator.tools` и `COORDINATOR_TOOLS` (и 1-го инструмента в `ROLES.architect.tools`), без удаления и без ослабления исходных инвариантов разрешено обновить ровно следующие 14 существующих тестов в 3 файлах:

### 1. `plugins/bb-plugin-orchestrator/tests/agent-config.test.ts`

| № | Точное имя теста в `plugins/bb-plugin-orchestrator/tests/agent-config.test.ts` | Текущие строки | Что и зачем обновляется (без ослабления инвариантов) |
|---|---|---|---|
| 1 | `a root app thread is a coordinator: gets tools and the rule` | `34–52` (`38–45`) | Добавить `"orchestrator_tell"` в ожидаемый массив `config.tools` (7 инструментов) |
| 2 | `injectInstructions=false silences texts but keeps the tools` | `54–61` (`59`) | Обновить `assert.equal(config.tools.length, 6)` → `7` |
| 3 | `each executor marker alone is enough — one test per marker` | `125–169` (`168`) | Обновить `assert.equal(buildAgentConfiguration(clean, deps).tools.length, 6)` → `7` |
| 4 | `the fallback uses static facts only when probes throw` | `171–192` (`185`) | Обновить `assert.equal(fb.tools.length, 6)` → `7` |
| 5 | `a broken role read falls back to the static-facts result` | `210–228` (`224`) | Обновить `assert.equal(fb.tools.length, 6)` → `7` |
| 6 | `configure without a thread_roles row: fallback gives orchestrator texts` | `230–249` (`238`) | Обновить `assert.equal(config.tools.length, 6)` → `7` |
| 7 | `§16.7: invalid policy → role-less root thread gets only the setup skill` | `252–276` (`275`) | Обновить `assert.equal(ok.tools.length, 6)` → `7` |
| 8 | `§17.1 r26 (Б2): a handoff plugin thread keeps its orchestrator row` | `315–341` (`332–339`) | Добавить `"orchestrator_tell"` в ожидаемый массив `config.tools` (7 инструментов) |
| 9 | `§17.1 r26 (Б2): an unrecorded handoff thread is a coordinator by static facts` | `343–355` (`354`) | Обновить `assert.equal(config.tools.length, 6)` → `7` |

### 2. `plugins/bb-plugin-orchestrator/tests/cli.test.ts`

| № | Точное имя теста в `plugins/bb-plugin-orchestrator/tests/cli.test.ts` | Текущие строки | Что и зачем обновляется (без ослабления инвариантов) |
|---|---|---|---|
| 10 | `configure wires the registered tools for a coordinator thread` | `226–243` (`233–240`) | Добавить `"orchestrator_tell"` в отсортированный список `resolved.tools.map((t) => t.name).sort()` (7 инструментов) |
| 11 | `§18.6: userThreadPlugins — empty default denies, explicit list allows` | `2205–2222` (`2221`) | Обновить `assert.equal(res2.tools.length, 6)` → `7` |

### 3. `plugins/bb-plugin-orchestrator/tests/roles.test.ts`

| № | Точное имя теста в `plugins/bb-plugin-orchestrator/tests/roles.test.ts` | Текущие строки | Что и зачем обновляется (без ослабления инвариантов) |
|---|---|---|---|
| 12 | `§25: setThreadRole writes source=owner + role.manual; next configure gives orchestrator tools` | `485–529` (`528`) | Обновить `assert.equal(config.tools.length, 6)` → `7` |
| 13 | `injectInstructions=false: no texts for any role, tools stay` | `705–729` (`719`) | Обновить `assert.equal(orch.tools.length, 6)` → `7` |
| 14 | `a role row beats the fallback markers in both directions` | `731–762` (`760`) | Обновить `assert.equal(orch.tools.length, 6)` → `7` |

Проверено по коду тестов: `plugins/bb-plugin-orchestrator/tests/events.test.ts` и `plugins/bb-plugin-orchestrator/tests/i18n.test.ts` не содержат жёстких счётчиков `EVENT_KINDS` или ключей локализации, а тест `plugins/bb-plugin-orchestrator/tests/keepalive.test.ts` (строки `2046–2052`) проверяет `originPluginId: "orchestrator"` на ролях `none` и `executor`, которые при `allowOwnRootOrchestrator` по-прежнему отклоняются — правки в этих тестах не требуются. Все остальные существующие тесты плагина не ослабляются и не удаляются.

## Как проверять

Размеченного блока команд для узла `checks` в договоре нет намеренно (в корне репозитория нет `package.json`; команды запускаются из каталога плагина).

Из `plugins/bb-plugin-orchestrator`:

```text
npm run typecheck
npm run build
node --experimental-strip-types --import ./tests/register-hooks.ts --test tests/tell.test.ts tests/agent-config.test.ts tests/cli.test.ts tests/roles.test.ts tests/keepalive.test.ts tests/boundaries.test.ts
npm test
```

Из корня репозитория (проверка диапазона коммитов выкладки, где `<base>` — `origin/main` или базовый коммит ветки):

```text
scripts/check-changed-plugins.sh
git diff --check <base>..HEAD
gitleaks git --log-opts="<base>..HEAD" --no-banner
```

Все названные тесты `P1–P5`, 14 обновлённых тестов матрицы §31.5 и весь остальной набор `npm test` должны присутствовать в выводе со статусом `ok` (упавших и пропущенных нет); `npm run typecheck`, `npm run build`, `scripts/check-changed-plugins.sh`, `git diff --check <base>..HEAD` и `gitleaks git --log-opts="<base>..HEAD" --no-banner` — код возврата `0`.

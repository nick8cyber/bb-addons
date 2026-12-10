# Договор приёмки — `orchestrator`: наследование роли при `bb handoff` и автоперевод координатора при исчерпании квоты провайдера (PLUG-523)

- **Вид работы:** смена поведения. Нормативный текст обновлён до кода: `docs/specs/orchestrator.md` — ревизия `34.49`.
- **Нормативный текст:** `docs/specs/orchestrator.md` §2 (правило валидации 10), §2.4 «Автоперевод координатора: блок `coordinatorFailover`», §5.7 «Автоперевод корневого координатора и архитектора при исчерпании квоты», §13.2 п.2 (ветка преемника `bb handoff`), §13.6 «Наследование роли при передаче сессии `bb handoff`».
- **ADR:** [ADR-0074](../../adr/0074-orchestrator-handoff-role-and-coordinator-failover.md).
- **Область кода:**
  - `plugins/bb-plugin-orchestrator/src/roles.ts` — ветка преемника в `decideRole`, `handoffSourceFromInput` и `HANDOFF_ATTACHMENT_NAME_RE` [new], пробы `handoffSource` и обратный вызов `recordInherited` [new] в `handleMessageDispatch`;
  - `plugins/bb-plugin-orchestrator/server.ts` — подключение проб и `recordInherited` к хуку `message.dispatch`, `resolveHandoffRole` [new] на событиях `message.dispatched` и `thread.active`, проводка `onCoordinatorFailed` [new] в сторож;
  - `plugins/bb-plugin-orchestrator/src/agent-config.ts` — исключение для преемника в `effectiveRoleId` (проба `handoffInherited` [new] в `ExecutorProbes`) и пропуск в `migratePluginThreadRoles`;
  - `plugins/bb-plugin-orchestrator/src/policy.ts` — `Policy.coordinatorFailover` и `CoordinatorFailoverConfig` [new], валидация блока в `parsePolicy`;
  - `plugins/bb-plugin-orchestrator/src/watchdog.ts` — `onCoordinatorFailed`, `isCoordinatorQuotaError`, `COORDINATOR_QUOTA_PATTERNS` [new], поле `providerId` в `WatchdogThreadDto` [new], вызовы из `onThreadFailed`, `onTurnFailed` и прохода сверки;
  - `plugins/bb-plugin-orchestrator/src/store.ts` — `metaSetIfAbsent`, `countCoordinatorFailovers`, `rebindCoordinator` [new], миграция `thread_facts.project_id` [new], запись проекта в `noteThreadSeen`;
  - `plugins/bb-plugin-orchestrator/src/events.ts` — `coordinator.failover` и `coordinator.failover_blocked` в `EVENT_KINDS`;
  - `plugins/bb-plugin-orchestrator/src/i18n/ru.ts`, `plugins/bb-plugin-orchestrator/src/i18n/en.ts` — ключи `pol.coordFailoverPublic` и `wd.coordFailoverInstructions` [new] и тексты push-уведомлений о блокировке перевода.
- **Область тестов:** `plugins/bb-plugin-orchestrator/tests/roles.test.ts`, `plugins/bb-plugin-orchestrator/tests/tell.test.ts`, `plugins/bb-plugin-orchestrator/tests/policy.test.ts`, `plugins/bb-plugin-orchestrator/tests/watchdog.coordinator-failover.test.ts` [new]; регрессия — `plugins/bb-plugin-orchestrator/tests/watchdog.test.ts`, `plugins/bb-plugin-orchestrator/tests/coordinator-watchdog.test.ts`.
- **Вне области:** плагин `handoff` и ядро BB (формат вложения и истории `bb handoff list` используется как есть), перевыпуск исполнителей по цепочкам уровней (§5.4), перевод на другую машину (`--machine`), правки других плагинов.

## Контракт изменения

1. **Источник передачи (§13.6 п.1–п.2).** Для треда с `originPluginId === "handoff"` и `parentThreadId == null` источник ищется по порядку: `sourceThreadId`; синхронно в хуке — ровно одно вложение `localFile` с именем `handoff-<sourceThreadId>-<ms>.md` в `input` первого сообщения; асинхронно — запись `bb handoff list --json` с `targetThreadId`, равным треду, и `at` в пределах 10 минут от `createdAt` преемника.
2. **Инвариант безопасности (§13.6 п.3).** Наследование только от локального корневого треда того же проекта со строкой `thread_roles`, у которой `source !== "delegate"`; источник не тред делегирования и не помощник; роли `helper` и `release-auditor` не наследуются; в хуке проект источника — из `thread_facts.project_id` [new], нет записи — решение ждёт асинхронного пути.
3. **Запись роли (§13.6 п.4–п.6).** `store.setThreadRole(thread.id, inheritedRole, "owner")`, отметка `plugin_meta` `handoff_role:<threadId>` [new], событие журнала `role.inherited` [new]; асинхронный путь дополнительно пишет `threads.updatePluginMetadata`. Повторная запись той же роли ничего не меняет. `effectiveRoleId` и `migratePluginThreadRoles` не переписывают унаследованную роль на `none`.
4. **Ошибки доразрешения (§13.6 п.5).** Исключение, код ≠ 0, таймаут 10 с или неразбираемый JSON у `bb handoff list` после 3 попыток роль не повышают; ставится отметка с `via: "unresolved"`. Расхождение источника из истории с источником из вложения отзывает наследование (событие `role.inherit_revoked` [new]).
5. **Блок политики (§2.4, правило валидации 10).** `enabled` (по умолчанию `false`), `chain` из 1–8 кандидатов `{ provider, model?, effort? }`, `cooldownMinutes` 1–1440 (30), `maxFailoversPerHour` 1–10 (2); `public`-провайдер без явно повышенного маршрута — ошибка `pol.coordFailoverPublic` [new]; любая ошибка блока — ошибка политики.
6. **Автоперевод (§5.7).** Только корневой видимый неархивный тред `orchestrator`/`architect` (не делегирование, не помощник, `source !== "delegate"`) в `status = "error"`, упавший после `coord_failover_epoch` [new], с квотной ошибкой по `isCoordinatorQuotaError` [new]. Замок `coord_failover:<threadId>` [new] в памяти и SQLite; часовой лимит по (`projectId`, роль); выбор первого кандидата с другим провайдером, без удержания `route_holds` и с доверием не `public`; удержание упавшего провайдера на `cooldownMinutes`; вызов `bb handoff <failedThreadId> --to <provider> [--model <model>] [--effort <effort>] --workspace reuse --instructions <text>`; подтверждение по `bb handoff list --json`; шаги п.7 §5.7 по порядку: роль, перепривязка, перенос детей, архив, событие `coordinator.failover` [new].

## Критерии приёмки (`C1..C6`)

| № | Пункт | Файл и проверка | Ожидание |
|---|---|---|---|
| C1 | **Наследование роли при `handoff` (§13.6):** видимый корневой тред с `originPluginId: "handoff"`, `sourceThreadId: null`, `parentThreadId: null` и вложением `handoff-<источник>-<ms>.md`, источник которого — локальный корневой `orchestrator` (и отдельно `architect`) того же проекта, получает роль источника при `defaultRole = "executor"` и при пустом `userThreadPlugins` — запись `source = "owner"`, отметка `handoff_role:<threadId>`, событие `role.inherited`. Тот же результат даёт асинхронный путь по записи `bb handoff list --json` (подставной `bbCli`) без вложения. Преемник-`orchestrator` проходит ворота `orchestrator_tell`, `delegate` и `release` (`isCoordinator`), `effectiveRoleId` не переписывает роль на `none`; повторное доразрешение ничего не меняет | `plugins/bb-plugin-orchestrator/tests/roles.test.ts`: новые тесты `PLUG-523 (C1) …` для `decideRole`, `handleMessageDispatch`, `handoffSourceFromInput` [new], `effectiveRoleId`; `plugins/bb-plugin-orchestrator/tests/tell.test.ts`: `PLUG-523 (C1) handoff successor passes orchestrator_tell` [new] | `ok` |
| C2 | **Без повышения (§13.6 п.3, п.5):** источник с `source === "delegate"`, тред делегирования, помощник, источник другого проекта, источник с родителем, роль `helper` или `release-auditor` — наследования нет, роль по прежнему правилу §13.2 (`none` или `defaultRole`). Ошибка, таймаут или неразбираемый JSON `bb handoff list` — роль не повышается, отметка `via: "unresolved"`; запись истории с другим источником отзывает наследование по вложению (`role.inherit_revoked`) | `plugins/bb-plugin-orchestrator/tests/roles.test.ts`: тесты `PLUG-523 (C2) …` [new] | `ok` |
| C3 | **Валидация `coordinatorFailover` (§2.4):** валидный блок из примера §2.4 загружается с умолчаниями `cooldownMinutes = 30` и `maxFailoversPerHour = 2`; ошибки политики с путём: кандидат `acp-opencode` или неизвестный провайдер (`pol.coordFailoverPublic` [new]), `cooldownMinutes` 0, 1441 или дробь, `maxFailoversPerHour` 0 или 11, пустая `chain` при `enabled: true`, неизвестный `effort`, лишний ключ кандидата, повтор пары (`provider`, `model`); кандидат на `public`-провайдере с явно повышенным маршрутом того же провайдера проходит | `plugins/bb-plugin-orchestrator/tests/policy.test.ts`: тесты `PLUG-523 (C3) …` [new] | `ok` |
| C4 | **Автоперевод при квоте (§5.7):** корневой `orchestrator` в `status = "error"` с текстом `weekly usage quota has been exhausted` (и отдельно `resource_exhausted`, и типизированной категорией `rate-limit`) — ровно один вызов `bb handoff <failed> --to agy --model gemini-4-neon --effort high --workspace reuse --instructions …` (первый кандидат с другим провайдером и без удержания; кандидат с провайдером упавшего треда и кандидат под удержанием пропускаются); преемник из `bb handoff list --json` получает `orchestrator` с `source = "owner"`; незавершённые `delegations`, `releases`, `helpers`, `task_queue` и живые `coordinator_worktrees` перепривязаны, завершённые и доставленные не тронуты; дети переведены `bb thread update --parent-thread` до `threads.archive` упавшего треда; удержание `coordinator-failover:<провайдер>` поставлено; одно событие `coordinator.failover` с полями §5.7 п.7.5. Второе событие `thread.failed` и перезапуск сторожа с замком `handing-off` повторного `bb handoff` не вызывают | `plugins/bb-plugin-orchestrator/tests/watchdog.coordinator-failover.test.ts` [new]: тесты `PLUG-523 (C4) …` с подставными `bbCli`, `threads` и `providerRetry` | `ok` |
| C5 | **Без петли спавна (§5.7 п.3, п.5, п.6):** не-квотные ошибки (`failed`, текст без шаблонов квоты), тред с ролью `executor`, скрытый или дочерний тред, тред с `source = "delegate"`, тред, упавший до `coord_failover_epoch`, выключенный или отсутствующий блок — ни одного вызова `bb handoff`, событий и замка. Превышение `maxFailoversPerHour` для (`projectId`, роль) — ни одного `bb handoff`, ровно одно событие `coordinator.failover_blocked` с `reason: "hourly-limit"` и одно push-уведомление; повторные отказы того же треда событий не добавляют. Нет подходящего кандидата или все вызовы не удались — `coordinator.failover_blocked` (`no-candidate`, `handoff-failed`), упавший тред не архивирован | `plugins/bb-plugin-orchestrator/tests/watchdog.coordinator-failover.test.ts` [new]: тесты `PLUG-523 (C5) …` | `ok` |
| C6 | **Документы, регрессия и гигиена публичного репозитория:** обновлён `docs/specs/orchestrator.md` (r34.49), добавлены `docs/adr/0074-orchestrator-handoff-role-and-coordinator-failover.md` [new] и этот договор; полный набор тестов и проверка типов плагина проходят; в документах, коде и тестах нет внутренних имён хостов, домашних путей, идентификаторов тредов, проектов и хостов, трейлеров соавторства | `npm test` и `npm run typecheck` в `plugins/bb-plugin-orchestrator`; `git diff --check`, `gitleaks` (раздел «Как проверять») | код `0`, `0` находок |

## Новые сущности

- `plugins/bb-plugin-orchestrator/tests/watchdog.coordinator-failover.test.ts` [new] — тесты C4 и C5.
- `plugins/bb-plugin-orchestrator/src/roles.ts`: `handoffSourceFromInput`, `HANDOFF_ATTACHMENT_NAME_RE`, проба `handoffSource` в `RoleDecisionProbes`, обратный вызов `recordInherited` [new].
- `plugins/bb-plugin-orchestrator/server.ts`: `resolveHandoffRole` [new].
- `plugins/bb-plugin-orchestrator/src/agent-config.ts`: проба `handoffInherited` в `ExecutorProbes` [new].
- `plugins/bb-plugin-orchestrator/src/policy.ts`: `coordinatorFailover`, `CoordinatorFailoverConfig`, `cooldownMinutes`, `maxFailoversPerHour` [new].
- `plugins/bb-plugin-orchestrator/src/watchdog.ts`: `onCoordinatorFailed`, `isCoordinatorQuotaError`, `COORDINATOR_QUOTA_PATTERNS`, `coordFailoverInFlight`, поле `providerId` в `WatchdogThreadDto` [new].
- `plugins/bb-plugin-orchestrator/src/store.ts`: `metaSetIfAbsent`, `countCoordinatorFailovers`, `rebindCoordinator`, столбец `thread_facts.project_id` [new].
- Ключи `plugin_meta`: `coord_failover:<threadId>`, `coord_failover_epoch`, `handoff_role:<threadId>` [new]; квотная группа удержания `coordinator-failover:<provider>` [new].
- События: `coordinator.failover`, `coordinator.failover_blocked` (в `EVENT_KINDS`), `role.inherited`, `role.inherit_revoked` (журнал) [new].
- Ключи каталога: `pol.coordFailoverPublic`, `wd.coordFailoverInstructions` [new] (RU и EN).
- Документы: `docs/adr/0074-orchestrator-handoff-role-and-coordinator-failover.md` [new] и `docs/specs/acceptance/PLUG-523.md` [new] (этот договор).

Новых таблиц БД, настроек плагина и кодов отказа CLI нет.

## Как проверять

Размеченного блока команд для узла `checks` в договоре нет намеренно (в корне репозитория нет `package.json`; команды запускаются из каталога плагина).

Из `plugins/bb-plugin-orchestrator`:

```text
npm run typecheck
node --experimental-strip-types --import ./tests/register-hooks.ts --test tests/roles.test.ts
node --experimental-strip-types --import ./tests/register-hooks.ts --test tests/tell.test.ts
node --experimental-strip-types --import ./tests/register-hooks.ts --test tests/policy.test.ts
node --experimental-strip-types --import ./tests/register-hooks.ts --test tests/watchdog.coordinator-failover.test.ts
npm test
```

Из корня репозитория (где `<base>` — `origin/main` или базовый коммит ветки):

```text
git diff --check <base>..HEAD
gitleaks git --log-opts="<base>..HEAD" --no-banner
```

Ожидание: тесты `C1–C5` и все существующие наборы проходят со статусом `ok`; `npm run typecheck`, `git diff --check` и `gitleaks` возвращают код `0`.

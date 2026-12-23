# Договор приёмки — orchestrator: полное отцепление треда при снятии роли и передача работы новому координатору (PLUG-553)

- **Вид работы:** правка плагина `plugins/bb-plugin-orchestrator/` (будильник, маршрутизация, доставка, перенос работы) и навыков координатора.
- **Нормативный текст:** [docs/specs/orchestrator.md](../orchestrator.md) — ревизия `34.65`, §43.1–§43.8, §5.7 п.6 шаг 5 и п.7.4 (снятие роли вместо архива), §13.6 пп. 8, 9, 11; ссылки §19.3 п.9, §25 пп. 3, 5, §35.7 п.6, §36 п.5. [docs/specs/orchestrator-keepalive.md](../orchestrator-keepalive.md) — ревизия `36.6`, §36.1 п.2 правило 1а, §36.14.
- **ADR:** [ADR-0092](../../adr/0092-orchestrator-role-removal-detach-and-rebind.md); частично заменяет [ADR-0074](../../adr/0074-orchestrator-handoff-role-and-coordinator-failover.md).
- **Область кода (этап кода):**
  - `plugins/bb-plugin-orchestrator/src/store.ts` — `isRoleDetached`, `roleExplicitlyRemoved`, `detachedCoordinatorIds` [new]; фильтр отцепленных в `alertActiveCoordinatorThreadIds`, `projectCoordinatorThreadIds`, `coordinatorThreadIdsByRecency`, `latestCoordinatorThreadIdForProject`; область у `rebindCoordinator` [changed];
  - `plugins/bb-plugin-orchestrator/src/keepalive.ts` — `onRoleRemoved` [new], правило 1а в `resolveLocalRootRole`;
  - `plugins/bb-plugin-orchestrator/server.ts` — `afterRoleWrite`, `rebindProjectCoordinatorWork`, `RebindOutcome` [new]; `last_owner_thread_id` в обработчике сообщения владельца и в `resolveAlertThreadId`; вызов в RPC `setThreadRole`; проход после старта;
  - `plugins/bb-plugin-orchestrator/src/watchdog.ts` (`notifyCoordinator`, `deliverResult`, `coordinatorPass`, сверка привязки §16.5, перевыпуск §5.4), `src/merge.ts` (`notifyCoordinator`), `src/release.ts` (`deliverReleaseNotice`), `src/helper.ts` (`callerSend`, `runRoleSet` → `afterRoleWrite`), `src/role-cli.ts` (ветка владельца → `afterRoleWrite`), `src/tell.ts` (`last_owner_thread_id`), узел `run-queue`;
  - `plugins/bb-plugin-orchestrator/src/watchdog.ts`, автоперевод §5.7: шаг 5 уборки промежуточного треда и шаг п.7.4 — снятие роли (`setRoleManual(…, "none", "watchdog", "delegate")`, `updatePluginMetadata` с `remove: ["role", "rolePack"]`, `WatchdogDeps.afterRoleWrite` [new] с `actor: "failover"`) вместо `threads.archive`; метод `WatchdogThreads.archive` удаляется [removed]; событие `coordinator.failover` — `detached`, `liveChildren` вместо `archived`; `server.ts` — `watchdogThreads` без `archive`, передача `afterRoleWrite` сторожу;
  - `plugins/bb-plugin-orchestrator/src/events.ts` — `coordinator.rebind` [new]; `src/i18n/ru.ts`, `src/i18n/en.ts` — `rebind.summary`, `wd.coordFailoverChildrenLeft` [new], `wd.coordFailoverArchiveDeferred` [removed];
  - `plugins/bb-plugin-orchestrator/skills/orchestrator-coordinator/SKILL.md`, `skills/orchestrator-coordinator-ru/SKILL.md` — п.15 дословно по §43.5 п.2;
  - тесты — новые кейсы по §43.7 и §36.14 п.4; закоммиченная сборка плагина по обычному порядку проекта.
- **Не менять:** тексты ролей и `ROLE_INSTRUCTIONS_MAX`; отказ `role-active` в `runRoleSet`; поведение `rebindCoordinator` без области (§5.7); остальную логику перевода при исчерпании квоты (ворота, замки, эпоха, выбор кандидата, `bb handoff`, перепривязка п.7.2, перевод детей п.7.3, цепочка `coordinatorLineage`); схему БД (миграций нет); настройки.
- **Правки существующих тестов — закрытый перечень:**
  1. ожидание §25 п.5 «`orchestrator → none` при активной раздаче → итог доставлен» — теперь по §43.7 п.3;
  2. в `plugins/bb-plugin-orchestrator/tests/watchdog.coordinator-failover.test.ts` — только ожидания архива (вызовы `threads.archive`, поле `archived`, `reason: "live-children"`, push `wd.coordFailoverArchiveDeferred`) меняются на снятие роли по §43.7 п.5, в тестах `PLUG-523 (C4) rebinds open work, preserves child notifications and archives after moving children`, `PLUG-523 (C4) returns the interim copy before archive and tries the next trusted provider`, `PLUG-523 (C4/C5) recovers a confirmed handing-off record without a fresh handoff or a second archive`, `PLUG-523 (C4/C5) waits to archive if a child notification mode cannot be read`, `PLUG-523 (C5) failed retry cancellation, stop or intermediate cleanup prevents unsafe handoff`; названия тестов можно привести к новому поведению.
  Остальные существующие тесты не меняются.

## Контракт изменения

1. **И1 — будильник** (§43.2, keepalive §36.14): `onRoleRemoved` переводит строку в сон без сжатия; правило 1а держит явно разжалованный тред вне прогрева до возврата роли; `none` от хука и преемник `handoff` прогреваются как раньше.
2. **И2 — доставка** (§43.3): отцепленный тред не возвращается ни одной выборкой и `last_owner_thread_id`; все перечисленные отправки молча пропускаются без закрытия отметок; новые дочерние треды не порождаются; финалы исполнителей в режиме `off`.
3. **И3 — перенос** (§43.4): `rebindProjectCoordinatorWork` при `orchestrator → none`, назначении `orchestrator` и после старта; ровно один кандидат — перенос в одной транзакции, перевод помощников, одна строка `rebind.summary`, событие `coordinator.rebind`; иначе — только событие.
4. **И4 — без архива** (§43.5 п.2): ни снятие роли, ни перенос, ни автоперевод при квоте не вызывают `threads.archive`; упавший и промежуточный треды автоперевода остаются видимыми, теряют роль (`none`, источник `delegate`) и отцепляются по И1–И2 (§5.7 п.6 шаг 5, п.7.4, §43.7 п.5); п.15 в обоих навыках.

## Приёмка

- Регрессионный тест на каждый инвариант — §43.7 пп. 1–6 и keepalive §36.14 п.4.
- `npm test`, `tsc --noEmit`, `NODE_ENV=test bash scripts/check-changed-plugins.sh` зелёные; Zero-Leak чист.

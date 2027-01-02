# Приёмка PLUG-658. Мгновенная плашка роли без мигания, каскада RPC и лишнего чтения тредов

Релиз плагина `orchestrator`. Нормативный текст — [orchestrator.md](../orchestrator.md) r34.100, §65 (пометки — §25 п.7, §29.2 п.2). Новый ADR не требуется: схема SQLite, `rpcContract` и архитектурные границы не меняются; задача локально оптимизирует клиентский кэш/эффекты в `app.tsx` и чтение `thread_facts` в `server.ts`. При расхождении этого договора со спекой верна спека.

> [!WARNING]
> Код по этому договору не начинается, пока спека не прошла `spec_review`.

## Требования задачи

| № | Требование | Где решено | Проверки |
|---|---|---|---|
| 1 | Клиентский кэш `Map` + `localStorage` (`bb.orchestrator.roleCache.v1` [new], LRU до 500, 9 полей), синхронная инициализация за 0 мс, нейтральное `loadingRole` [new] («…») вместо ложного `DEFAULT_ROLE` в `thread`, отдельный ключ `new:${projectId ?? "*"}` для `new-thread` | §65.2 | T1–T8 |
| 2 | Разделение `useEffect` в `RoleApprovalMenu` на 2 независимых эффекта без `effectivePid`/`role` в зависимостях, `taskConfirmationMode` только при `base === "executor"` и `!loadingRole` | §65.3 | T9–T13 |
| 3 | Синхронный быстрый путь `threadRole` и `projectApprovalMode` на сервере через `store.threadFacts` с сохранением в `store.noteThreadSeen` при промахе | §65.4 | T14–T17 |

## База и границы этапов

База — `origin/main` (a6f62b07).

### Этап `spec`: только `docs/**`

- `docs/specs/orchestrator.md` — r34.100, §65 и перекрёстные пометки в §25, §29.2;
- `docs/specs/acceptance/PLUG-658.md` [new] — этот договор;
- новый ADR не создаётся.

### Этап `code`: только `plugins/bb-plugin-orchestrator/`, 0 правок в `docs/**`

| Файл | Что меняется |
|---|---|
| `plugins/bb-plugin-orchestrator/src/role-cache.ts` [new] | Модульный кэш `Map<string, CachedRoleEntry>` + синхронизация с `localStorage` (`bb.orchestrator.roleCache.v1`), LRU до 500 записей, безопасный `try/catch`, `roleCacheKey`, `readRoleCache`, `writeRoleCache`, `patchRoleCache`, `clearRoleCache`, `createRoleCache` |
| `plugins/bb-plugin-orchestrator/app.tsx` | Синхронная инициализация состояния `RoleApprovalMenu` из кэша или `loadingRole = true` («…») в `thread`, разделение монолитного `useEffect` на 2 независимых эффекта, обновление кэша на `threadRole`/`pendingRole`/`setThreadRole`/`setPendingRole`/режимных RPC/`switchMode`, сброс `serverWorkGraph` только при фактическом изменении настроек |
| `plugins/bb-plugin-orchestrator/server.ts` | Быстрый синхронный путь через `store.threadFacts` и сохранение через `store.noteThreadSeen` в `threadRole` и `projectApprovalMode` |
| `plugins/bb-plugin-orchestrator/tests/helpers/app-slots.ts` | Поддержка `composer.customize`, `useComposer` со сменой `scope`, ленивого `useState`, cleanup `useEffect` и pass-through заглушек `@radix-ui/react-dropdown-menu` |
| `plugins/bb-plugin-orchestrator/tests/role-menu-cache.test.ts` [new] | Юнит-тесты T1–T17 |

## Контракт

1. **Ни одного кадра с чужой или ложной ролью в `thread`.** При попадании в кэш плашка рисует роль закэшированного треда синхронно (0 мс) до разрешения промиса `threadRole`. При промахе кэша в `scope.kind === "thread"` плашка показывает `"…"` без значка режима и без галочки выбора; `DEFAULT_ROLE` (`"executor"`) в `scope.kind === "thread"` не подставляется никогда.
2. **Ошибки не загрязняют кэш.** При ошибке первого чтения `threadRole` и провале ретрая через 1 с на холодном треде плашка показывает `"none"`, но запись в `Map` и `localStorage` не создаётся; на тёплом треде (SWR) провал обоих запросов сохраняет прежнюю закэшированную роль.
3. **`new-thread` кэшируется отдельно.** Ключ `new:${projectId ?? "*"}` не пересекается с `threadId`; `DEFAULT_ROLE` допустим только при промахе кэша в `new-thread`.
4. **Безопасная и ограниченная персистентность.** Ключ `bb.orchestrator.roleCache.v1`, LRU-потолок 500 записей, 9 полей `CachedRoleEntry`, `try/catch` вокруг `localStorage` (недоступность, переполнение квоты QuotaExceededError, запрет SecurityError, битый JSON не ломают in-memory `Map` и UI).
5. **Строго два эффекта без самоперезапуска.**
   - Эффект 1: `[isThread, threadId, projectId, roleRefresh]` → ровно 1 вызов `threadRole` (или `pendingRole`) и 1 вызов `availableRoles` на смену чата.
   - Эффект 2: `[isThread, threadId, projectId, loadingRole, base, rawWorkGraph, rawWorkGraphProjects, rawProjectConfigs]` (без `effectivePid` и `role`), работает только при `!loadingRole`; `taskConfirmationMode` вызывается только при `base === "executor"`.
6. **Ноль лишних `bb.sdk.threads.get` на сервере.**
   - `threadRole`: если `store.threadFacts(threadId) !== undefined` — 0 вызовов `bb.sdk.threads.get` и мгновенный возврат `roleRpc.threadRole(input)`. Вызов `roleThreadFacts` допустим только при `role === "orchestrator"` и `known === undefined`, с сохранением DTO через `store.noteThreadSeen`.
   - `projectApprovalMode`: при `!pid && input?.threadId` сначала берётся `store.threadFacts(threadId)?.projectId ?? undefined`; `bb.sdk.threads.get` вызывается только при отсутствии `projectId` в `thread_facts`, с сохранением результата в `store.noteThreadSeen` (без затирания уже известного `parentThreadId`).
7. **Совместимость без правок старых тестов.** Инварианты `PLUG-539 (CR4)` (`plugins/bb-plugin-orchestrator/tests/role-packs.test.ts`) и `PLUG-533 (W2)` (`plugins/bb-plugin-orchestrator/tests/project-config-wave2.test.ts`) в `app.tsx` сохраняются.
8. **Сборка UI-бандла.** Поскольку изменяется `app.tsx`, на этапе `code` выполняется `npm run build` в `plugins/bb-plugin-orchestrator/`.

## Матрица критериев и тестов (T1–T17)

Все идентификаторы и имена синтетические (`thr-demo-*`, `proj-demo-*`, `DEMO-1`). Клиентские тесты монтируют настоящий компонент `RoleApprovalMenu` из `plugins/bb-plugin-orchestrator/app.tsx` (с управляемыми deferred-промисами RPC и фейковым `localStorage` без реальных пауз; для ретрая через 1 с используются `ctx.mock.timers`), серверные тесты используют `createFakePluginHost` + `createPlugin` из `plugins/bb-plugin-orchestrator/server.ts`.

### Часть 1. Клиентский кэш `Map` + `localStorage` и нейтральная загрузка (`plugins/bb-plugin-orchestrator/tests/role-menu-cache.test.ts` [new])

| № | Дано | Ожидание |
|---|---|---|
| T1 | В кэше есть `thr-demo-a` (`orchestrator`, `mode: "manual"`, `serverWorkGraph: "strict"`) и `thr-demo-b` (`auditor`); промис `threadRole` намеренно не разрешён (pending). а) Первое монтирование `RoleApprovalMenu` на `thr-demo-a`; б) переключение `scope` того же экземпляра с `thr-demo-a` на `thr-demo-b`; в) фоновый `threadRole` для `thr-demo-b` позже возвращает `researcher` | а) До разрешения `threadRole` кнопка сразу показывает «Оркестратор» и `👤` (0 мс, ни кадра с «Исполнитель» или «…»). б) На первом же рендере после смены `threadId` кнопка показывает «Аудитор» без значка режима (0 кадров с «Оркестратор» или «Исполнитель»). в) После ответа SWR кнопка обновляется на «Ресерчер», запись в `Map` и `localStorage` обновлена |
| T2 | Холодный тред `thr-demo-cold` отсутствует в `Map` и `localStorage`; `threadRole` в состоянии pending, затем возвращает `{ role: "orchestrator", base: "orchestrator" }`, а `projectApprovalMode` возвращает `{ mode: "auto", workGraph: "strict", projectId: "proj-demo-1" }` | До ответа `threadRole`: текст кнопки `"…"`, `title === "…"`, нет «Исполнитель», нет «Без плагина», нет значков `✅`/`👤`, секции «Одобрение» нет, ни один пункт меню не отмечен `✓`. После ответов: «Оркестратор» + `✅`, в `Map` и `localStorage["bb.orchestrator.roleCache.v1"]` сохранены все 9 полей (`role`, `base`, `packView`, `lockedLabel`, `mode`, `taskKey`, `serverWorkGraph`, `resolvedProjectId`, `updatedAt`) |
| T3 | Холодный тред `thr-demo-err`: а) первый `threadRole` и ретрай через 1 с оба падают; б) первый падает, ретрай через 1 с возвращает `architect`; в) тёплый тред `thr-demo-warm` (в кэше `orchestrator`) — оба SWR-запроса падают | а) Пока идёт ретрай — `"…"`; после провала ретрая — «Без плагина» (`none`), в `Map` и `localStorage` записи для `thr-demo-err` **нет** (повторное открытие снова начинает с `"…"`). б) После ретрая показывается «Архитектор», запись сохранена в `Map` и `localStorage`. в) На экране остаётся «Оркестратор», в `Map` и `localStorage` роль не перезаписана на `none` |
| T4 | Тред `thr-demo-sw`: а) выбор роли `auditor` в меню → успешный `setThreadRole` (пока последующий `threadRole` от `roleRefresh` ещё pending); б) выбор роли `orchestrator` → `setThreadRole` падает с ошибкой | а) Сразу после успеха `setThreadRole` состояние и `Map` + `localStorage` обновлены на `auditor` (прежние `mode`/`taskKey` от старого `base` очищены), и запущен `roleRefresh`. б) Состояние и кэш не меняются, в меню показан текст ошибки `roleError` |
| T5 | `scope.kind === "new-thread"`: а) промах кэша для `proj-demo-1`; б) выбор `orchestrator` (`setPendingRole`) и повторное открытие `new-thread` с `proj-demo-1`, с `proj-demo-2` и с `projectId: null` | а) При промахе в `new-thread` разрешён `DEFAULT_ROLE` («Исполнитель»). б) В `localStorage` ключи разделены как `new:proj-demo-1`, `new:proj-demo-2`, `new:*` и не пересекаются с ключами `threadId`; повторное открытие `new:proj-demo-1` синхронно показывает «Оркестратор» |
| T6 | LRU и персистентность: записано 500 записей (`thr-demo-0`…`thr-demo-499`), затем прочитана `thr-demo-0` (hit), затем записана `thr-demo-500`; далее создан свежий экземпляр кэша поверх того же `localStorage` | Размер `Map` и `localStorage` ровно 500; вытеснена `thr-demo-1` (самая старая неиспользованная), а `thr-demo-0` и `thr-demo-500` сохранились; новый экземпляр после гидрации восстанавливает все 9 полей и порядок LRU |
| T7 | Устойчивость к сбоям `localStorage`: а) `localStorage === undefined`; б) `getItem` бросает SecurityError, `setItem` бросает QuotaExceededError; в) в `localStorage` лежит битый JSON `"{broken"`, а также массив с одной валидной и одной битой записью | Ни один сценарий не бросает исключения; в (а) и (б) in-memory `Map` продолжает кэшировать и отдавать роли синхронно; в (в) битая запись пропущена, валидная загружена |
| T8 | Спецроли и настройки: а) `threadRole` возвращает `helper` (невыбираемая роль) и `pack:custom-coord` (`base: "orchestrator"`, `rolePackRev: 7`, `rolePackActive: true`, `rolePackName: "Координатор+"`); б) монтирование тёплого треда с `serverWorkGraph: "strict"` без смены настроек, затем смена `values.workGraph` | а) Обе роли кэшируются (`lockedLabel` / `packView`), синхронно восстанавливаются без мигания, у `helper` `base === "helper"` и `hasApproval === false` (`taskConfirmationMode` = 0). б) При монтировании без смены настроек закэшированный `serverWorkGraph` не затирается; при реальной смене `values.workGraph` он сбрасывается и перечитывается с сервера |

### Часть 2. Устранение тройного каскада RPC (`plugins/bb-plugin-orchestrator/tests/role-menu-cache.test.ts` [new])

| № | Дано | Ожидание |
|---|---|---|
| T9 | Холодный клик по `thr-demo-coord` (`orchestrator`); `projectApprovalMode` возвращает новый `projectId: "proj-demo-resolved"` (вызывает `setResolvedProjectId`) | Счётчики после полного завершения всех промисов: `threadRole = 1`, `availableRoles = 1`, `projectApprovalMode = 1`, `taskConfirmationMode = 0`. Повторного круга RPC после `setResolvedProjectId` нет |
| T10 | Тёплый клик по закэшированному `thr-demo-coord` (`orchestrator`); `threadRole` подтверждает `orchestrator`, `projectApprovalMode` возвращает новый `projectId` | Синхронный рендер «Оркестратор» до ответа `threadRole`; счётчики: `threadRole = 1`, `availableRoles = 1`, `projectApprovalMode = 1`, `taskConfirmationMode = 0` |
| T11 | Холодный и тёплый клик по `thr-demo-exec` (`executor`); `taskConfirmationMode` возвращает `{ taskKey: "DEMO-1", mode: "manual", workGraph: "strict", projectId: "proj-demo-1" }` | В обоих случаях: `threadRole = 1`, `availableRoles = 1`, `taskConfirmationMode = 1`, `projectApprovalMode = 0`; после `setResolvedProjectId` дополнительных RPC нет |
| T12 | а) Холодные клики по тредам с `base` ∈ `{ "none", "auditor", "researcher", "architect", "helper" }`; б) переключение в одном экземпляре с тёплого `thr-demo-exec` (`executor`) на холодный `thr-demo-new` (`threadRole` pending) | а) Для каждой роли: `threadRole = 1`, `availableRoles = 1`, `taskConfirmationMode = 0`, `projectApprovalMode = 1`. б) Пока `threadRole` для `thr-demo-new` не ответил (`loadingRole = true`), вызовов `taskConfirmationMode` для `thr-demo-new` ровно **0** |
| T13 | а) Открыт `thr-demo-coord` (`orchestrator`), затем меняются `values.projectConfigs` / `values.workGraph`; б) быстрое переключение `thr-demo-slow → thr-demo-fast`, где `threadRole(thr-demo-slow)` разрешается позже `threadRole(thr-demo-fast)` | а) Перезапускается только Эффект 2 (`projectApprovalMode` +1); `threadRole` и `availableRoles` не вызываются повторно (+0). б) Поздний ответ `thr-demo-slow` отброшен (`alive = false`), на экране и в кэше `thr-demo-fast` остаётся роль `thr-demo-fast` |

### Часть 3. Серверный быстрый путь `threadRole` и `projectApprovalMode` (`plugins/bb-plugin-orchestrator/tests/role-menu-cache.test.ts` [new])

| № | Дано | Ожидание |
|---|---|---|
| T14 | `store.noteThreadSeen` уже содержит записи: корневой `thr-demo-root` (`orchestrator`, `projectId: "proj-demo-1"`, `parentThreadId: null`), дочерний `thr-demo-child` (сырой `orchestrator`, `parentThreadId: "thr-demo-root"`), и `thr-demo-exec` (`executor`). Вызывается RPC `threadRole` для каждого | `bb.sdk.threads.get` вызван **0** раз для всех трёх; `thr-demo-root` возвращает `orchestrator`, `thr-demo-child` возвращает `none` (анти-матрёшка §9 работает синхронно из SQLite), `thr-demo-exec` возвращает `executor` |
| T15 | `thread_facts` не содержит треда (`known === undefined`): а) `thr-demo-c1` (`orchestrator`, корневой) и `thr-demo-c2` (`orchestrator`, дочерний с `parentThreadId: "thr-demo-p"` в DTO) — два последовательных вызова `threadRole` на каждый; б) `thr-demo-e` (`executor`) и `thr-demo-u` (без роли); в) `thr-demo-fail` (`orchestrator`, `bb.sdk.threads.get` бросает ошибку) | а) На первом вызове ровно **1** `bb.sdk.threads.get`, факты сохранены в `store.threadFacts` (`projectId`, `parentThreadId`), `thr-demo-c1 → orchestrator`, `thr-demo-c2 → none`; на втором вызове **0** вызовов `bb.sdk.threads.get` и те же ответы. б) **0** вызовов `bb.sdk.threads.get`. в) Без исключения, возвращён результат из SQLite, `store.threadFacts("thr-demo-fail")` остаётся `undefined` |
| T16 | RPC `projectApprovalMode({ threadId })` без `projectId`: а) `thread_facts` уже содержит `projectId: "proj-demo-1"`; б) `thread_facts` не содержит треда, DTO возвращает `{ projectId: "proj-demo-1", parentThreadId: null }` — два последовательных вызова; в) в `thread_facts` уже есть `{ projectId: null, parentThreadId: "thr-demo-parent" }`, DTO возвращает `{ projectId: "proj-demo-2" }` (без поля `parentThreadId`); г) `bb.sdk.threads.get` бросает ошибку | а) **0** вызовов `bb.sdk.threads.get`, возвращён режим проекта `proj-demo-1`. б) На первом вызове ровно **1** `bb.sdk.threads.get`, запись сохранена в `store.threadFacts`, на втором вызове **0** вызовов `bb.sdk.threads.get`. в) `projectId` сохранён как `"proj-demo-2"`, существующий `parentThreadId: "thr-demo-parent"` в `thread_facts` не затёрт. г) Без исключения, `store.threadFacts` не испорчен, возвращено глобальное поведение с `projectId: null` |
| T17 | RPC `projectApprovalMode({ projectId: "proj-demo-1", threadId: "thr-demo-any" })` и `projectApprovalMode({ projectId: "proj-demo-1" })` | **0** вызовов `bb.sdk.threads.get`, возвращается эффективный режим `proj-demo-1` (поведение прежнее) |

## Проверки реализации

- T1–T17 зелёные. T1, T2, T9, T14, T16 а на базе без правок обязаны падать.
- **0 правок в существующих тестах:** `plugins/bb-plugin-orchestrator/tests/role-packs.test.ts` (`PLUG-539 (CR4)`), `plugins/bb-plugin-orchestrator/tests/project-config-wave2.test.ts` (`PLUG-533 (W2)`), `plugins/bb-plugin-orchestrator/tests/roles.test.ts` и остальные тесты проходят без изменения их ожиданий.
- В `plugins/bb-plugin-orchestrator/`: `npx tsc --noEmit`, `npm test`, `npm run build`.
- Из корня репозитория: `NODE_ENV=test bash scripts/check-changed-plugins.sh origin/main`, `git diff --check`, проверка Zero-Leak.
- `git diff --name-only origin/main` этапа `code` не содержит `docs/**`.

## Проверки этапа `spec`

- `verifySpecReferences` от `origin/main` — без непомеченных отсутствующих файлов/символов;
- `node scripts/check-docs-emails.mjs`, `git diff --check`, Zero-Leak по добавленным строкам;
- проверка `header-merge.ts` / `verifyAdditiveHeaderLineMerge` на строке `revision: 34.100 (...)`;
- в `git diff --name-only origin/main` ровно два файла: `docs/specs/orchestrator.md` и `docs/specs/acceptance/PLUG-658.md`.

## Приёмка на стенде

Выполняет координатор после выкладки, итог — комментарием в задачу.

1. Переключение между уже открывавшимися чатами (`orchestrator`, `executor`, `none`) показывает правильную роль мгновенно без кадра «Исполнитель» и без мигания значка режима.
2. Открытие нового, ещё не закэшированного треда показывает `"…"` без ложного «Исполнитель» до ответа `threadRole`.
3. В DevTools / сетевых вызовах один клик по чату делает 1 вызов `threadRole`, 1 вызов `availableRoles` и 1 вызов `projectApprovalMode` (или `taskConfirmationMode` для `executor`), без повторных кругов.

## Вне объёма

- Серверный быстрый путь `taskConfirmationMode`.
- Изменения ядра BB (`useComposer()` API) и других плагинов.
- Изменение схемы SQLite (`MIGRATIONS`) и контракта `rpcContract`.

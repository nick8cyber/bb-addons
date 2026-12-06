# ADR-0066: Защита `worktree create`, запрет советов спавна тредов-клонов и откат при сбое (`PLUG-495`)

- **Статус:** Принято
- **Дата:** 2026-12-06
- **Связанная спецификация:** [docs/specs/orchestrator.md §6, §13.5, §16.9, §35.8, §35.9](../specs/orchestrator.md) (r34.39)

## Контекст

Эксплуатационный разбор (обезличенно) выявил цепочку из четырёх сцепленных дефектов в агентских подсказках и CLI-команде `bb orchestrator worktree create`:

1. **Подмена понятия в промптах, навыках и `post-checkout`:** системный промпт координатора (`instr.flowDirect`), оба файла `SKILL.md` (RU/EN) и подсказка `post-checkout` / `checkoutNotice` (`chk.ownCopyOrchestrator`) предлагали уже запущенному агенту-координатору команду `bb orchestrator worktree create` («своя копия: `bb orchestrator worktree create`»), в том числе при `coordinatorWorktrees: "off"`. Агент воспринимал команду как создание git-каталога для своей сессии, тогда как фактически она спавнит новый **видимый корневой чат** с заголовком `"coordinator"` в боковой панели пользователя.
2. **Отсутствие гейта `coordinatorWorktrees` и защиты от агентского вызова:** обработчик `worktree create` в `plugins/bb-plugin-orchestrator/server.ts` не проверял `currentSettings.coordinatorWorktrees === "on"` и, напротив, требовал `ctx.threadId` вызывающего треда, разрешая агентам порождать новые видимые корневые чаты даже при выключенной функции.
3. **Несовпадение вложенного репозитория и `projectId`:** когда терминал находился во вложенном git-репозитории внутри зонтичного проекта, `resolveWorktreeContext` брал `repoRoot` и `baseSha` из вложенного репозитория, а в `threads.spawn` уходил `projectId` зонтичного проекта с другим корнем репозитория. Provisioning падал с `invalid reference`, оставляя битый видимый тред `"coordinator"` в статусе ошибки.
4. **Ложный `spawn-failed` на `0 мс` при асинхронном provisioning и отсутствие отката:** по контракту BB SDK при создании `managed-worktree` вызов `threads.spawn` возвращает `id` треда сразу, а `environmentId` ещё равен `null` (среда выделяется асинхронно). Проверка `if (!threadId || !envId)` в `createCoordinatorWorktree` (`plugins/bb-plugin-orchestrator/src/coordinator-worktrees.ts`) немедленно бросала `wt.spawnNoThread` («тред координатора не был создан») без остановки и архивации созданного треда; агент повторял команду и плодил видимые чаты-клоны.

## Решения

1. **Удаление рекомендации `bb orchestrator worktree create` из всех агентских поверхностей:**
   - В `instr.flowDirect` (`plugins/bb-plugin-orchestrator/src/i18n/ru.ts`, `plugins/bb-plugin-orchestrator/src/i18n/en.ts`, сборка через `generateRoutingRule` в `plugins/bb-plugin-orchestrator/src/instructions.ts`), обоих навыках координатора (`plugins/bb-plugin-orchestrator/skills/orchestrator-coordinator-ru/SKILL.md`, `plugins/bb-plugin-orchestrator/skills/orchestrator-coordinator/SKILL.md`) и `chk.ownCopyOrchestrator` (`checkoutNotice` в `plugins/bb-plugin-orchestrator/server.ts`) совет вызывать `bb orchestrator worktree create` убирается безусловно (и при `coordinatorWorktrees: "off"`, и при `"on"`).
   - Вместо этого агенту-координатору даётся явное правило: не переключать ветки в общей копии проекта, а проверки, слияние и выкладку вести штатными командами `delegate` / `merge` / `release`.

2. **Двухступенчатый гейт на входе `bb orchestrator worktree create` (`coordinator-worktrees-disabled` → `owner-only`):**
   - Первым гейтом после проверки подкоманды проверяется настройка: при `currentSettings.coordinatorWorktrees !== "on"` команда немедленно отказывает с кодом `coordinator-worktrees-disabled` [new] до любых обращений к git и BB SDK.
   - Вторым гейтом проверяется субъект вызова: при наличии `ctx.threadId` или `process.env.BB_THREAD_ID` команда отказывает с `permission-denied` (`owner-only`), чтобы ни один агент ни при каких настройках не мог плодить видимые корневые чаты. Прежняя проверка `if (!ctx.threadId) throw no-caller-thread` удаляется.
   - Владелец вызывает команду из терминала с явным `--project <id>` или из каталога проекта (автоопределение единственного проекта по совпадению канонического `cwd` с `projectRepoPath` на текущем `hostId`).

3. **Предварительная сверка канонического корня репозитория с `projectId` (`project-repo-mismatch`):**
   - До `git check-ref-format`, `git fetch` и `threads.spawn` плагин асинхронно канонизирует локальный путь целевого `projectId` (`projectRepoPath` + `fs.promises.realpath`) и сверяет его с `resolveGitWorktreeRoot(cmdRunner, ctx.cwd ?? process.cwd())`.
   - Если `cwd` находится внутри другого git-репозитория (включая вложенный репозиторий внутри зонтичного проекта — как git-зонтика, так и обычного каталога) либо зонд `cwd` завершился ошибкой — возвращается `project-repo-mismatch` [new] до спавна и без создания треда.
   - Отсутствие локального пути проекта или сбой `bb.sdk.projects.list()` обрабатывается fail-closed (`no-repo`) без фоллбэка на `cwd`. Все git-операции (`check-ref-format`, `fetch`, `rev-parse`) идут строго в подтверждённом каноническом корне проекта.

4. **Двухфазное асинхронное ожидание и гарантированный best-effort откат в `createCoordinatorWorktree`:**
   - Проверка `wt.spawnNoThread` срабатывает только при `!threadId`.
   - Сразу после получения `threadId` весь дальнейший поток (Фаза 1: ожидание `environmentId` через `getThread` [new] в пределах общего `deadline = now() + timeoutMs`; Фаза 2: ожидание `showEnvironment` → `ready` в пределах того же `deadline`; чтение git-метаданных; вызов `register`) оборачивается в единый `try/catch`.
   - На Фазе 1 терминальный сбой треда (`archivedAt`, `deletedAt`, `status === "error" | "failed"`, подтверждённый `null`) проверяется **раньше** извлечения `environmentId`, чтобы упавший при provisioning тред сразу прерывал ожидание с `env-gone`.
   - При любом исключении внутри `try` выполняется `cleanupSpawnedThread` [new]: best-effort `stopThread` [new] (`bb.sdk.threads.stop`) и затем `archiveThread` [new] (`bb.sdk.threads.archive`), каждый в собственном `try/catch` (сбой `stopThread` не отменяет `archiveThread`), с последующим пробросом исходного структурированного `OrchestratorError` и его `details: { threadId, envId? }`.

## Рассмотренные альтернативы

- **Оставить `worktree create` доступным агенту-координатору при `coordinatorWorktrees: "on"`.** Отклонено: запущенный агент не способен переселиться в новый тред; вызов изнутри чата всегда порождает неуправляемый видимый клон в интерфейсе владельца.
- **Проверять `owner-only` раньше `coordinator-worktrees-disabled`.** Отклонено: при значении по умолчанию `"off"` диагностика `coordinator-worktrees-disabled` сразу и однозначно объясняет причину блокировки; при `"on"` агентский вызов гарантированно останавливается гейтом `permission-denied: owner-only`.
- **Оставлять созданный тред при сбое provisioning ради ручной диагностики.** Отклонено: именно оставление упавших и зависших тредов создало мусорные видимые чаты `"coordinator"` в списке диалогов пользователя; идентификаторы `threadId`/`envId` сохраняются в `error.details` для логов и CLI `--json`, а сам тред останавливается и архивируется.

## Последствия

- Агенты-координаторы больше не получают вредную инструкцию вызывать `worktree create` и не могут породить видимые корневые чаты-клоны ни при `coordinatorWorktrees: "off"`, ни при `"on"`.
- Несовпадение вложенного репозитория и `projectId` отсекается до `git fetch` и `threads.spawn` с понятным кодом `project-repo-mismatch`.
- Асинхронный provisioning (`environmentId === null` после `spawn`) отрабатывает штатно без ложного `spawn-failed`, а любой сбой после создания треда не оставляет живых видимых тредов-сирот.
- Существующие тесты старого контракта (`plugins/bb-plugin-orchestrator/tests/checkout-notice.test.ts:4491-4520`, `plugins/bb-plugin-orchestrator/tests/instructions.test.ts:143,161`, `plugins/bb-plugin-orchestrator/tests/skills.test.ts:124`, `plugins/bb-plugin-orchestrator/tests/coordinator-worktrees.test.ts:985-1015`, `plugins/bb-plugin-orchestrator/tests/cli.test.ts:293-539`) легитимно обновляются под новый контракт (§35.9 п.5).

## New Entities

- `CoordinatorThreadSnapshot` [new] (`plugins/bb-plugin-orchestrator/src/coordinator-worktrees.ts`)
- `getThread` [new], `stopThread` [new], `archiveThread` [new] (поля `CoordinatorWorktreeCreateDeps` в `plugins/bb-plugin-orchestrator/src/coordinator-worktrees.ts`)
- `cleanupSpawnedThread` [new] (`plugins/bb-plugin-orchestrator/src/coordinator-worktrees.ts`)
- `coordinator-worktrees-disabled` [new], `project-repo-mismatch` [new] (коды ошибок `OrchestratorError`)
- `cli.worktreeDisabled` [new], `cli.worktreeDisabledHint` [new], `cli.worktreeProjectInvalid` [new], `cli.worktreeRepoMismatch` [new], `cli.worktreeRepoMismatchHint` [new], `wt.spawnNoEnv` [new], `wt.spawnNoEnvHint` [new] (ключи локализации в `plugins/bb-plugin-orchestrator/src/i18n/ru.ts` и `plugins/bb-plugin-orchestrator/src/i18n/en.ts`)

# ADR-0056: Шесть защит координатора оркестратора для режимов `shadow`/`off` и `strict` (`PLUG-442`)

- **Статус:** Принято
- **Дата:** 2026-12-05
- **Связанная спецификация:** [docs/specs/orchestrator.md §35.8](../specs/orchestrator.md) (r34.37)

## Контекст

На практике координаторы в режимах `shadow`/`off` и `workGraph: strict` сталкивались с шестью системными точками путаницы:
1. Ручное угадывание флагов `--kind spec_review --base-sha <base> --from <head>` при ревью спецификации (в том числе в узле `spec_review`).
2. Плейсхолдеры `<KEY>`/`<base>`/`<head>`/`<sha>` или неисполняемые команды (`--level spec_review`) в отказах `spec-gate` и цикла правки спецификации.
3. Отсутствие готового режимно-зависимого следующего шага в итоге `spec_review` и отсутствие CLI-команды для просмотра состояния задачи графа (`task_queue`).
4. Неясная адресация в `checkout-notice` при переключении общей копии проекта (без подсказки своей копии источнику и без явного отделения фактологического уведомления для `callers`).
5. Отсутствие в `generateRoutingRule` и навыках `SKILL.md` раздельного регламента для классического `shadow`/`off` и графового `workGraph: strict`.
6. Возможность исполнителя уровня/роли `spec` сдать коммит с кодовыми файлами (`isCodePath`), который засчитывался как завершённая спека.

## Решения

1. **Автораспознавание `spec_review` и его строгая изоляция от кодового гейта выкладки (`src/delegate.ts`, `src/release.ts`):**
   - При `delegate --level review` (без явного `--kind review`) и для node-derived `spec_review` (`taskRow.node === "spec_review"` без `--base-sha`) вводится единый вывод `head` с приоритетом `(headSha | from) > continueFrom > HEAD` (при сохранении отказа §31.9 `spec-head-mismatch` для конфликтующих `headSha` и `from`) и упорядоченных кандидатов `base` (явный `--base-sha`, иначе `pre_spec_amend_sha` → кодовый `result_sha` → `storedContract.spec_sha` → `merge-base`).
   - Для явного/node-derived `spec_review` неудача вывода по-прежнему даёт жёсткий отказ `spec-review-invalid-range` (§31.9 / PLUG-461); для неявного `delegate --level review` нечистый/кодовый диапазон тихо оставляет раздачу обычным `kind = "review"`.
   - **Ключевой инвариант безопасности выкладки:** поскольку `spec_review` проверяет только документы в своём диапазоне, аудиторская раздача с `kind === "spec_review"` (или `level === "spec_review"`) **никогда не засчитывается** как кодовое ревью в `acceptTask`, `reviewGate` и `okReviewOn` (`src/release.ts`), если публикуемый дифф ветки содержит кодовые файлы (`isCodePath`) либо у задачи есть кодовый заход. Кодовые ветки обязаны иметь отдельное ревью кода (`kind !== "spec_review"`). Для чисто документных задач без кодовых файлов `spec_review` допустим.

2. **Реальные SHA в отказах `spec-gate` и режиме `specAmendContractPendingError` (`src/spec-gate.ts`, `src/workgraph.ts`):**
   - Все ветки отказа подставляют реальные ключ задачи и вычисленные SHA, а `specAmendContractPendingError` формирует исполняемую команду `--level review --kind spec_review` для `shadow`/`off` и графовый путь (`status` / условный `reject`) без прямого `delegate` для `strict`.

3. **Режимно-зависимый следующий шаг в `deliverResult` и CLI `bb orchestrator status <KEY>` (`src/watchdog.ts`, `server.ts`):**
   - Итог `spec_review` добавляет компактный следующий шаг (включая случай `bbCarried === true` без дублирования тела отчёта): в `shadow`/`off` — прямые команды `delegate`; в `strict` — без прямых `delegate`, с учётом маршрута (`reject` только для `feature` в `spec_review/running` ниже потолка `maxReviewRounds`), нейтральной формулировкой на потолке и явным указанием, что выход из `blocked` через `resume` — действие владельца.
   - CLI `bb orchestrator status <KEY>` возвращает состояние задачи из `task_queue` (`route`, `node`, `status`, `spec_review_rounds`, `code_review_rounds`, `confirmation_mode`), активную делегацию и выкладки (при сохранении прежнего контракта `status` без ключа).

4. **Разделение адресации `checkout-notice` (`server.ts`, `hooks/post-checkout`, дополнение к [ADR-0051](0051-orchestrator-project-scoped-alert-routing.md)):**
   - Тред-источник получает роль-зависимую подсказку `ownCopyHint` (`CheckoutNoticeResult.ownCopyHint` + `stderr` хука) с отдельной копией `sourceOwnCopy` (`null`, если путь совпадает с переключённой `copy`; `bb orchestrator worktree create` предлагается только роли `orchestrator`).
   - Родительские `callers` получают строго фактологическую формулировку без команд и императивов.
   - `ownerThread` дополнительно отсеивает треды с не-`orchestrator` ролью в `thread_roles` или конфликтующим `projectId` в рамках одного вызова `threads.get`.

5. **Двухрежимные инструкции и навыки (`src/instructions.ts`, `skills/orchestrator-coordinator*.md`):**
   - `generateRoutingRule(policy, t, { workGraphMode })` (в пределах `ROUTING_RULE_MAX = 1500`) и оба `SKILL.md` (RU/EN) дают отдельный регламент для `shadow`/`off` (3 команды + запрет переключения общей копии) и `workGraph: strict` (`enqueue`/`run-queue`, блокировка прямых команд с явной оговоркой про узкое восстановление `delegate --level spec` по §31.9 п.5 / §32.1 п.1, команды `status <KEY>`, `reroute`, `reject`, `resume`).

6. **Расширение `LevelRole` и защита роли/уровня `spec` от коммита кода (`src/policy.ts`, `src/delegate.ts`, `src/watchdog.ts`, `hooks/pre-commit`):**
   - `LevelRole` допускает опциональное значение `"spec"` при сохранении умолчания `levelRole(policy, "spec") === "executor"` ради обратной совместимости; предикат `isSpecLevel(policy, levelName)` определяет спековый уровень и записывает `specOnly: true` в `attach`.
   - Сторож в `evaluateIdle` (до `running → done`) переводит раздачу уровня/роли `spec` с `isCodePath` в диффе раунда в `failed` (без `done`, без `result_sha`, без `autoFallback`, с `setup_error: spec-code-violation`); `hooks/pre-commit` дополнительно отклоняет такие коммиты на этапе индексации.

## Последствия

- Координаторы получают однозначные исполняемые подсказки в обоих режимах без ручного подбора флагов и без риска нарушить ограничения `strict`.
- Автораспознавание `spec_review` не может ослабить кодовый гейт `release.ts`: непроверенный код под документным хвостом гарантированно блокируется выкладкой.
- Все существующие контракты (`levelRole`, `spec-head-mismatch`, `PLUG-457` с одним `threads.get`, узкое исключение восстановления `strict`, лимит `ROUTING_RULE_MAX = 1500`) сохраняются без регрессий.

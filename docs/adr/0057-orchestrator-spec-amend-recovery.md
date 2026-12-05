# ADR-0057: Защита от невалидной базы пост-кодовой правки спеки и штатное восстановление (`PLUG-480`)

- **Статус:** Принято
- **Дата:** 2026-12-05
- **Связанная спецификация:** [docs/specs/orchestrator.md §31.9, §35.9](../specs/orchestrator.md) (r34.38), дополнение к [ADR-0055](0055-orchestrator-post-code-spec-amend-and-review-round-cap.md)

## Контекст

Механизм пост-кодовой правки спецификации ([ADR-0055](0055-orchestrator-post-code-spec-amend-and-review-round-cap.md)) предполагал, что при входе в узел `spec` после сданного кода `task_queue.result_sha` заполнен актуальной кодовой вершиной, а передаваемый в `shadow`-режиме `continue_from` при `--from <sha>` является продолжением этого кода и потомком прежнего договора `previous_spec_sha` (`S1`).

На практике при recovery / replant (перепостановка, повторное открытие или сброс строки очереди) возникает расхождение: `task_queue.result_sha` становится `NULL`, тогда как в таблице `delegations` сохраняется завершённый (`status = "done"`) результат кодового исполнителя `C`, являющийся доказуемым потомком `S1`. При запуске `delegate <KEY> --level spec --from <M>` (где `M` — свежая ветка `main`, не потомок `S1`, например для чистой документной перепаковки):

1. `applyShadowSpecAmendLifecycle` (`src/shadow-reconcile.ts`) без ancestry-проверки записывал `payload.pre_spec_amend_sha = M` и `previous_spec_sha = S1`. В `strict`-режиме `beginSpecAmend` (`src/workgraph.ts`) опирался только на `task.result_sha` и игнорировал завершённые кодовые делегирования.
2. Последующий `spec_review` обязан использовать `baseSha = pre_spec_amend_sha`, но `computeSpecDriftPaths(S1, M)` возвращает `not-ancestor` и отклоняет раздачу до создания (`spec-review-invalid-range`).
3. Задача остаётся заблокированной в `spec/running`: `reject --target spec` из `spec/running` недоступен, `delegate --level spec --from C` отклоняется по `spec-amend-base-mismatch` относительно `M`, вход в `spec_review` невозможен, а `resume` из `blocked` и `dequeue` недоступны координатору (и `dequeue` разрушителен).
4. Дополнительно при переименовании или замене ADR в `spec_review` net diff в `inspectSpecReviewRange` (`git diff --name-only` без `--no-renames`) скрывает удалённый путь старого ADR, из-за чего `reviewedContractPaths` считает старый ADR неучтённым изменённым документом из `carry-forward` и отклоняет материализацию нового договора по `drift`.

## Решения

1. **Запрет открытия пост-кодового цикла правки на недоказанной базе (`src/spec-gate.ts`, `src/delegate.ts`, `src/shadow-reconcile.ts`, `src/workgraph.ts`, `server.ts`):**
   - Вводится единое разрешение проверенной кодовой вершины `findVerifiedCodeTip`: при пустом `task_queue.result_sha` поиск проверяет `payload.spec_amended_sha`, `task_queue.result_sha`, `payload.result_sha` и завершённые (`status = "done"`) кодовые делегирования (`roleForLevel === "executor" && !isSpecLevel`), выбирая самый свежий 40-hex коммит `C`, который разрешается в git-объект и доказуемо является потомком `previous_spec_sha` (`git merge-base --is-ancestor S1 C`).
   - `observeShadowDelegate` (`server.ts`) выполняет git-проверку до вызова `shadowObserveDelegate`/`shadowFollow`: не потомок `S1` (например, `M` из `--from M`) **никогда** не записывается в `pre_spec_amend_sha`.
   - В `runDelegate` (`src/delegate.ts`) при уровне/роли `spec`, наличии базового договора `S1` и доказанного кодового итога `C` явный `--from M` (не потомок `S1`) и `--fresh` отклоняются до `store.insert` ошибкой `spec-amend-base-mismatch` с готовой командой `--from <C>`.
   - В `applySpecAmendLifecycleToPayload` (`src/workgraph.ts`) открытие цикла использует `findVerifiedCodeTip`, а не только `task.result_sha`.

2. **Детерминированное неразрушающее восстановление застрявших задач (`recoverSpecAmendState` и `bb orchestrator recover-spec-amend <KEY>`):**
   - Проверка `pre_spec_amend_sha` против `S1` различает три исхода: валидный потомок `S1` (no-op / `already-valid`), ошибка или таймаут git (`git-error` — **fail-closed**, цикл не сбрасывается и не перезаписывается) и доказанно невалидная база (`not-a-commit` или `not-ancestor`).
   - При доказанно невалидном `pre_spec_amend_sha`:
     - если найден доказанный кодовый потомок `C` от `S1` (`outcome = "recovered"`): атомарно обновляются `payload.pre_spec_amend_sha = C`, восстанавливается `task_queue.result_sha = C` (если пуст), чистятся устаревшие ошибки/вердикты `spec_review`/`spec_gate`, в `spec_amend_history` и `task_transitions` пишется аудируемое событие `spec-amend-base-recovered` с прежним ошибочным значением;
     - если ни одного потомка `C` не существует (`outcome = "reset"`): поля открытого цикла очищаются (`clearSpecAmendCycleFields` без `spec_amended_sha`), сохраняются `task_spec_contracts` (в `shadow` договор остаётся; в `strict` отозванный договор остаётся отозванным до прохождения `spec_review`), и в `spec_amend_history` + `task_transitions` пишется аудируемое событие `spec-amend-cycle-reset`.
   - Восстановление вызывается как явно командой `bb orchestrator recover-spec-amend <KEY>` (доступна владельцу и координатору задачи, защищена `task-busy` и запрещена в `off`), так и автоматически при очередных вызовах `runDelegate` (`spec` / `spec_review` / `review`), `advanceActiveTask` (`spec` / `spec_review`) и `runApprove` (`owner_gate` `pre_code`). В read-only проверках гейта (`verifySpecBeforeCodeGate`, `autoSpecReviewHint`) запись в БД не выполняется — используется только вычисленная эффективная база для подсказки.

3. **Поддержка переименования и замены ADR без ложного `drift` (`src/spec-gate.ts`, `src/workgraph.ts`):**
   - Net diff в `inspectSpecReviewRange` выполняется с флагом `--no-renames` (`git diff --name-only --no-renames baseSha headSha`), как и в `git log`, `computeSpecDriftPaths` и `contractPathState`.
   - Благодаря этому при замене или переименовании ADR поверх корректной базы `C` (содержащей старый ADR) в `specPaths` попадают оба пути (удалённый старый и новый); `reviewedContractPaths` исключает удалённый старый путь из `carry-forward` (как уже попавший в `reviewed`) и фиксирует только новый ADR (или `""` при чистом удалении), а `materializeSpecReviewContractOnVerdict` синхронизирует `payload.adr_path`.

## Отклонённые альтернативы

1. **Ослабить `computeSpecDriftPaths` или разрешить `spec_review` при `not-ancestor`.** Снимает защиту от несанкционированного дрейфа и позволяет подменить принятую спецификацию несвязанной веткой без истории `S1`.
2. **Разрешить `reject --target spec` из `spec/running` или открыть `dequeue` координатору.** `reject` из `spec` в `spec` не чинит битый `pre_spec_amend_sha` и не восстанавливает `C`, а `dequeue` отменяет задачу и архивирует ветку.
3. **Сбрасывать `pre_spec_amend_sha` при любом ненулевом ответе git (включая таймаут).** Нарушает инвариант fail-closed (§31.4): временный сбой git мог бы уничтожить открытый цикл правки.
4. **Правка SQLite вручную как штатный регламент.** Неаудируемо, подвержено ошибкам операторов и не устраняет первопричину в `shadow-reconcile`/`delegate`.

## Последствия

- Инциденты формы PLUG-453 не могут быть созданы заново при пустом `task_queue.result_sha`, а уже застрявшие задачи выходят из тупика штатно без правки SQLite и без `dequeue`.
- Все существующие защиты (`inspectSpecReviewRange`, `computeSpecDriftPaths`, `reviewedContractPaths`, `merge-base --is-ancestor` для замены договора, `spec_review` не засчитывается за кодовое ревью) сохраняются в полном объёме.
- Переименование и замена ADR в пост-кодовой правке штатно материализуют обновлённый `task_spec_contracts` без ложного отказа `drift`.

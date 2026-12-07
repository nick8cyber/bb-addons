# ADR-0059: Защита от невалидной базы пост-кодовой правки спеки и штатное восстановление (`PLUG-480`)

- **Статус:** Принято
- **Дата:** 2026-12-05
- **Связанная спецификация:** нормативно — [docs/specs/orchestrator-graph.md §31.9, подраздел «Восстановление цикла правки при потерянной кодовой вершине (PLUG-480)»](../specs/orchestrator-graph.md); кратко — [docs/specs/orchestrator.md §31.9 п. 9, §35.10](../specs/orchestrator.md) (r34.38); дополнение к [ADR-0055](0055-orchestrator-post-code-spec-amend-and-review-round-cap.md)

## Контекст

Механизм пост-кодовой правки спецификации ([ADR-0055](0055-orchestrator-post-code-spec-amend-and-review-round-cap.md)) предполагал, что при входе в узел `spec` после сданного кода `task_queue.result_sha` заполнен актуальной кодовой вершиной, а передаваемый в `shadow`-режиме `continue_from` при `--from <sha>` является продолжением этого кода и потомком прежнего договора `previous_spec_sha` (`S1`).

На практике при recovery / replant (перепостановка, повторное открытие или сброс строки очереди) возникает расхождение: `task_queue.result_sha` становится `NULL`, тогда как в таблице `delegations` сохраняется завершённый (`status = "done"`) результат кодового исполнителя `C`, являющийся доказуемым потомком `S1`. При запуске `delegate <KEY> --level spec --from <M>` (где `M` — свежая ветка `main`, не потомок `S1`, например для чистой документной перепаковки):

1. `applyShadowSpecAmendLifecycle` (`src/shadow-reconcile.ts`) без ancestry-проверки записывал `payload.pre_spec_amend_sha = M` и `previous_spec_sha = S1`. В `strict`-режиме `beginSpecAmend` (`src/workgraph.ts`) опирался только на `task.result_sha` и игнорировал завершённые кодовые делегирования.
2. Последующий `spec_review` обязан использовать `baseSha = pre_spec_amend_sha`, но `computeSpecDriftPaths(S1, M)` возвращает `not-ancestor` и отклоняет раздачу до создания (`spec-review-invalid-range`).
3. Задача остаётся заблокированной в `spec/running`: `reject --target spec` из `spec/running` недоступен, `delegate --level spec --from C` отклоняется по `spec-amend-base-mismatch` относительно `M`, вход в `spec_review` невозможен, а `resume` из `blocked` и `dequeue` недоступны координатору (и `dequeue` разрушителен).
4. Дополнительно при переименовании или замене ADR в `spec_review` net diff в `inspectSpecReviewRange` (`git diff --name-only` без `--no-renames`) скрывает удалённый путь старого ADR, из-за чего `reviewedContractPaths` считает старый ADR неучтённым изменённым документом из `carry-forward` и отклоняет материализацию нового договора по `drift`.

## Решения

1. **Доказанная кодовая вершина — максимум по предкам (`findVerifiedCodeTip`, `src/spec-gate.ts`).** Кандидаты — `payload.spec_amended_sha`, `task_queue.result_sha`, `payload.result_sha` и `result_sha` завершённых (`status = "done"`) делегаций исполнителя кодового уровня (до 20 новейших). Каждый обязан разрешаться в коммит и быть потомком `S1`. Выбирается кандидат, содержащий все остальные; приоритет источника и время решения не принимают, поэтому устаревший `spec_amended_sha = A` не перекрывает более новый код `C2`-потомок, даже при `result_sha = NULL`. Расходящиеся кандидаты → отказ `ambiguous` без изменений; выход — явный аудируемый выбор `recover-spec-amend <KEY> --code-tip <sha>` из перечисленных кандидатов. Ошибка или таймаут git → `git-error` (fail-closed).

2. **База цикла связана с кодом, а не только с договором.** `pre_spec_amend_sha` при открытии цикла — ровно `C`; база `M` считается допустимой, только если она `C` или чистый docs-потомок `C` (минимум `git merge-base --is-ancestor C M`). Потомка одного `S1` недостаточно: свежая `main`, содержащая `S1`, но не `C`, отклоняется и при открытии, и при проверке уже открытого цикла. Открытие в `strict` (`beginSpecAmend` получает `C`, вычисленную до CAS в `runRejectInner`, `runResume`, `advanceActiveTask`), в `shadow` (`observeShadowDelegate` передаёт `C` в `shadowFollow`; `continue_from` базой цикла не бывает) и в `runDelegate --level spec` (`--from` — только `C` или его чистый docs-потомок, `--fresh` запрещён; отказ `spec-amend-base-mismatch` до `store.insert`) подчиняется этому правилу.

3. **Неразрушающее восстановление (`recoverSpecAmendState`, `bb orchestrator recover-spec-amend <KEY> [--code-tip <sha>]` и RPC).** Невалидная база при найденной `C` → `recovered` (`pre = C`, пустой `result_sha = C`, событие `spec-amend-base-recovered`); кода нет → `reset` (поля цикла очищаются, договор не трогается, событие `spec-amend-cycle-reset`); допустимая база → `already-valid`; нет цикла → `not-active`. Запись — одна CAS-транзакция на текущем узле и статусе, без смены узла, ветки и договора, без `dequeue` и без правки SQLite вручную. Команда доступна владельцу и координатору задачи; то же восстановление автоматически выполняют `delegate`, `run-queue` и `approve`, а гейт и теневой проход только вычисляют исход.

4. **Однозначный следующий шаг (`specAmendNextStep`).** Ревью спеки предлагается, только если последний коммит писателя `S2` — чистый docs-потомок восстановленной базы (`inspectSpecReviewRange(C, S2).ok`); иначе — переписывание спеки от `C` (`shadow` и `strict` на `spec` — `delegate --level spec --from <C>`; `strict` на `spec_review` — `reject --target spec` по правилу 83, затем та же раздача). Этим же источником пользуются отказы `runDelegate` после автовосстановления, поэтому ошибочный `S2` поверх неродственной `M` не предлагается в ревью повторно и цикл `not-ancestor` не возникает.

5. **Нормативный контракт — в графовом документе.** Как и для PLUG-432, программный контракт PLUG-480 записан в `orchestrator-graph.md` §31.9 и синхронно отражён в уточнениях `beginSpecAmend`, `runRejectInner`, подсказок гейта, раздачи и следования зеркала §32.5.2; `orchestrator.md` §35.10 — краткое изложение.

6. **Переименование и замена ADR без ложного `drift`.** Net diff `inspectSpecReviewRange` выполняется с `--no-renames`, как `git log`, `computeSpecDriftPaths` и `contractPathState`: при замене ADR поверх базы `C`, содержащей старый ADR, ревью видит удалённый старый и новый путь, `reviewedContractPaths` не переносит удалённый путь, договор получает новый `adr_path` (или пустой при чистом удалении), `payload.adr_path` синхронизируется.

## Отклонённые альтернативы

1. **Ослабить `computeSpecDriftPaths` или разрешить `spec_review` при `not-ancestor`.** Снимает защиту от несанкционированного дрейфа и позволяет подменить принятую спецификацию несвязанной веткой без истории `S1`.
2. **Разрешить `reject --target spec` из `spec/running` или открыть `dequeue` координатору.** `reject` из `spec` в `spec` не чинит битый `pre_spec_amend_sha` и не восстанавливает `C`, а `dequeue` отменяет задачу и архивирует ветку.
3. **Проверять базу только предком от `S1` или выбирать вершину по фиксированному приоритету источников.** Первое пропускает `main` с `S1`, но без кода задачи; второе возвращает устаревший `spec_amended_sha`, когда есть более новый код. Оба варианта снова теряют реализацию.
4. **Молча выбирать при расходящихся кандидатах по времени завершения.** Время не доказывает, что выбранная вершина содержит остальной код; явный аудируемый выбор безопаснее.
5. **Сбрасывать `pre_spec_amend_sha` при любом ненулевом ответе git (включая таймаут).** Нарушает инвариант fail-closed (§31.4): временный сбой git мог бы уничтожить открытый цикл правки.
6. **Правка SQLite вручную как штатный регламент.** Неаудируемо, подвержено ошибкам операторов и не устраняет первопричину в `shadow-reconcile`/`delegate`.

## Последствия

- Инциденты формы PLUG-453 не могут быть созданы заново при пустом `task_queue.result_sha`, а уже застрявшие задачи выходят из тупика штатно без правки SQLite и без `dequeue`, с однозначной следующей командой.
- Добавляется новая команда и RPC `recover-spec-amend`, отказ `spec-amend-code-tip-ambiguous` и поле `payload.spec_amend_code_tip`; поиск вершины стоит не больше `2n` вызовов git на кандидатов (n ≤ 23) плюс проверки фильтра.
- Все существующие защиты (`inspectSpecReviewRange`, `computeSpecDriftPaths`, `reviewedContractPaths`, `merge-base --is-ancestor` для замены договора, `spec_review` не засчитывается за кодовое ревью) сохраняются в полном объёме.
- Переименование и замена ADR в пост-кодовой правке штатно материализуют обновлённый `task_spec_contracts` без ложного отказа `drift`.

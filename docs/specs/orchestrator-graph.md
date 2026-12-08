---
title: Orchestrator — граф задачи и очередь кодом (Work Graphs)
status: approved
updated: 2026-12-07
revision: 34.38 (r34.38 / PLUG-480 — восстановление цикла правки спецификации при потерянной кодовой вершине ([ADR-0059](../adr/0059-orchestrator-spec-amend-recovery.md)): §31.9 подраздел «Восстановление цикла правки при потерянной кодовой вершине (PLUG-480)» — `findVerifiedCodeTip` с выбором максимума по предкам и отказом `ambiguous`, база цикла всегда равна доказанной вершине `C` (минимум `git merge-base --is-ancestor C <base>`), открытие без невалидной базы в `strict`/`shadow`/`delegate`, неразрушающее `recover-spec-amend` с аудитом, детерминированный следующий шаг `specAmendNextStep`, `--no-renames` в net diff ревью спеки; уточнены `beginSpecAmend`, `runRejectInner`, подсказки П1–П2, раздача и §32.5.2, тест 21 в §32.5.8; r34.30 / PLUG-432 — штатная правка спецификации после кода в `approvalMode=auto` и настраиваемый потолок кругов доработки ([ADR-0055](../adr/0055-orchestrator-post-code-spec-amend-and-review-round-cap.md)): §28.1 — формат вердиктов с необязательным `target`, новые правила 85–87 (возврат в `spec` из `review`, `design_check` и явным `reject --target spec` из `checks`/`review`/`design_check`), перевод `fix` с принятой спекой в `feature` на месте, потолок `maxReviewRounds` (по умолчанию 6) вместо жёстких 3 кругов при сохранении 3 для `check_attempts` и `release_attempts`; §31.9 — подраздел «Правка спецификации после кода» (запись правки в `payload`, база писателя `pre_spec_amend_sha`, ревью чистого docs-диапазона и полного диффа `driftPaths`, сохранение `previous_spec_sha` против обнуления договора `revokeSpecContractApproval`, пропуск TDD, сдача кода без коммитов, подсказки П1–П4); §32.5 — пробы и пути сверки для возврата в `spec` после кода, потолок из политики, этап вердикта по `attach.kind`; r34.29 / PLUG-466 — разграничение штатного конвейера shadow/off и движка run-queue strict в §27 и §31.3, удаление нереализованного поля checks.allowedRunners в пользу встроенного DEFAULT_ALLOWED_RUNNERS только для strict, усиление role.auto.architect RU+EN запретом выносить технические мелочи/раннеры в вопросы владельцу; r34.28 / PLUG-461 — §31.9: запрет тихой подмены явного spec_review на обычный review с жёстким отказом spec-review-invalid-range до записи в БД и спавна, детальный результат inspectSpecReviewRange, сопутствующие некодовые документы isCompanionDocPath рядом с нормативной спекой/ADR включая корневые/модульные и индексные README без записи их в spec_path/adr_path, точная диагностика с обоими SHA и готовым hint без approve в verifyReleaseDocumentsGate; r34.27 / PLUG-449 — снятие ошибочной пометки «статус done» у Zero-Leak Sandbox в §32.4 п.6, поэтапный статус PLUG-449 → PLUG-459 → PLUG-460; r34.26 / PLUG-457, ADR-0051 — согласование показа интерактивной карточки смены критических настроек вне меню в §29.8 и §32.3 с требованием живого неархивного адресата orchestrator §35.7; r34.25 / PLUG-456 — поддержка настраиваемого каталога контрактов приёмки acceptanceDir в настройках проекта (дефолт docs/specs/acceptance, нормализация без .. и ведущего /), spec-gate формирует путь ${acceptanceDir}/${normKey}.md, route-limits распознаёт docs/specs/acceptance/, .bb/acceptance/ и acceptanceDir через isAcceptanceContractPath в isTestFile и checkRouteLimits, §31.2, §31.7, §31.9; r34.24 / PLUG-447 — сторож координаторов в shadow не вычитает задачи очереди (только strict по проекту записи), теневой проход вызывает гейт спеки только на чтение и с базой из ветки задачи §32.5.9, фиксация договора при одобрении ревью спеки §31.9: занятие события verdict_event_at, асинхронные git-проверки, запись договора отдельной транзакцией с отметкой spec_contract_at по delegation_id; база теневого прохода — ref, разрешённый вызывающим кодом по порядку §32.5.9 п. 3, пустой baseSha — not_run без отката на origin/main, baseBranchName выбранной базы в гейт; §32.5.7 ограничен теневым проходом, тест сравнивает с delegate --from <ветка задачи>; пустой t.branch и неопределённая базовая ветка проекта задачи на узле start — not_run с detail task-branch-unresolved, без подстановки main; r34.23 / PLUG-441 — вынос правил форматирования путей и приоритета причин за кавычки сообщений в §31.9 п.3; r34.22 / PLUG-441 — сужение пункта приёмки до проверенного теста с кодом, приоритет показа кода в подсказке; r34.21 / PLUG-441 — уточнение обоснования --fresh вне strict и 3 причин смешанного диапазона в §31.9 п.3; r34.20 / PLUG-441 — синхронизация §31.9 п.3; r34.16 / PLUG-441 заход 11 — исключение strict для шага 2 восстановления: прямой delegate --level spec разрешён только при node=spec, status=running и без активного делегирования (§32.1 п.1, §31.9 п.5), next_command в тред координатора при ownerReject, база ветки spec штатным продолжением, названия проверок spec-gate вместо номеров строк; r34.15 / PLUG-441 заход 9 — двухшаговое восстановление после отказа spec-gate: reject --target spec очищает вердикт spec_review и выводит готовую команду delegate --level spec, без диспетчера узлов; r34.14 / PLUG-441 заход 7 — strict feature recovery через graph-allowed reject --target spec, preflight spec-gate до CAS spec_review→code; r34.13 / PLUG-441 — отказ гейта спеки при автоодобрении: точные причины без упоминания approve и владельца, готовая команда delegate --level review --kind spec_review с реальными SHA и ключом задачи в auto, порядок вычисления SHA и подсказка создания спеки при baseSha === headSha, распространение на все ветки spec-gate.ts, сохранение approve для manual, синхронизация §31.9 с orchestrator.md; r34.12 / PLUG-426 — смена маршрута на месте командой reroute, §29.9, ADR-0032; r34.11 / PLUG-403 — трекер следует за фактом, §32.7; r34.10 — действия по закрытым записям §32.5.4 п. 3, одна строка task-not-enqueued; r34.9 / PLUG-400 — уровень high, §32.6; r34.8 / PLUG-398 — наблюдатель-сверка shadow §32.5, ADR-0041; r34.7 / PLUG-389 — единая проверка «спека до кода» (§31.9, ADR-0032), флаг specBeforeCode в политике и проекте, приоритет разрешения и согласование с кодом; r34.6 — вынос раздела графа задач в отдельный документ спеки по замечанию 7 архитектора, PLUG-315, ADR-0037, PLUG-361)
---

# Граф задачи и очередь кодом (Work Graphs)

Расширение [спеки оркестратора](orchestrator.md) (§27–§32). Документ регламентирует детерминированное продвижение задач через граф состояний, таблицы `task_queue` / `task_transitions`, конвейер `run-queue`, роли архитектора, договоры приёмки и машинные проверки.

> [!NOTE] Нормативный статус документа
> Настоящий документ содержит полный нормативный текст разделов §§27–32 спецификации оркестратора (вынос по замечанию 7 архитектора, PLUG-315, ADR-0037). Документ полностью синхронизирован со спецификацией [orchestrator.md](orchestrator.md).

## 27. Ревизия 34: очередь и граф задачи кодом (18.11, слово владельца; аудит координатора §3, §5–§7)

> [!NOTE] Граница режимов `strict` vs `shadow`/`off` (r34.29, `PLUG-466`)
> Автоматическое управление переходами `run-queue`, машинный узел `checks` и встроенный белый список раннеров `DEFAULT_ALLOWED_RUNNERS` (§31.3) применяются **исключительно** в режиме `workGraph: "strict"`. В штатном конвейере `shadow` / `off` исполнители и выкладка запускают тесты обычными командами проекта (`npm test`, `node --test`, `pytest`, `release.checks`) без ограничений `DEFAULT_ALLOWED_RUNNERS` (при этом гейт спеки §31.9 в `shadow` действует, а путь `${acceptanceDir}/<KEY>.md` используется для `run-queue` в `strict` либо как запасной путь договора приёмки в `spec-gate.ts` при отсутствии `spec_path`, не требуя прогона через `DEFAULT_ALLOWED_RUNNERS`). В режиме `approvalMode=auto` системная инструкция `role.auto.architect` (`src/i18n/ru.ts`, `src/i18n/en.ts`, в пределах `ROLE_INSTRUCTIONS_MAX = 2500`) прямо запрещает выносить тестовые раннеры, настройки конвейера и технические развилки в «вопросы владельцу».

Аудит координатора за 16–18.11 (материалы аудита координатора в KB `projects/bb-orchestrator-work-graphs-plan.md` и проект `projects/bb-orchestrator-graph-architecture.md`) выявил коренную проблему: «задачу ведёт модель, а не код». Координатор, ведущий задачи в контексте треда, терял поручения владельца при ротации контекста, простаивал часами и подгонял спеки под готовый код (PLUG-293). Спецификация r34 переворачивает управление: **задачу ведёт код сервиса очереди, агенты выполняют работу строго внутри изолированных узлов и сдают детерминированные доказательства**.

Восемь уроков аудита координатора разложены по механизмам:
- Урок 1 (будильник на каждом рабочем узле задачи, молчание — событие) → §28.2.
- Урок 2 (очередь в БД, отложить можно только явной записью «отложено владельцем») → §27.1.
- Урок 3 (договор приёмки до кода пишет архитектор, изменение исполнителем запрещено) → §31.
- Урок 4 (тест связи «роль → уровень → маршрут → живая раздача» при валидации политики) → §2.3, §21.6, §27.3.
- Урок 5 (три исхода везде: прошло, упало, не запускалось; «не запускалось» — не проход) → §31.3.
- Урок 6 (потолок кругов ревью: не больше `maxReviewRounds` кругов — поле политики, по умолчанию 6 (PLUG-432; до r34.30 (`orchestrator.md` r34.36) — ровно 3), дальше статус `blocked` и эскалация владельцу; попытки проверок `check_attempts` и выкладки `release_attempts` — по-прежнему 3) → §28.1.
- Урок 7 (задачу ведёт код, а не координатор; вопрос агента или ход без артефакта/вердикта не является сдачей узла) → §28.1.
- Урок 8 (защита от накопленной истории: любой новый сторож или уведомитель при первом запуске не действует на прошлое, сверка с фактом до напоминания, предел неактивности координатора 24ч) → §5.6.

### 27.1 Состояние — в базе: `task_queue` и `task_transitions`

Плагин оркестратора хранит состояние конвейера задач в SQLite:

```sql
CREATE TABLE IF NOT EXISTS task_queue (
  task_key TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  coordinator_thread_id TEXT NOT NULL,
  route TEXT NOT NULL CHECK(route IN ('feature', 'fix', 'docs', 'simple', 'research')),
  level TEXT NOT NULL CHECK(level IN ('complex', 'high', 'medium', 'simple', 'spec', 'research', 'architect')),
  node TEXT NOT NULL CHECK(node IN (
    'start', 'design', 'spec', 'spec_review', 'owner_gate', 'code', 'checks',
    'review', 'design_check', 'release', 'research'
  )),
  status TEXT NOT NULL CHECK(status IN (
    'queued', 'running', 'waiting_approval', 'waiting_release_note',
    'pr_open', 'blocked', 'stalled', 'deferred', 'done', 'cancelled'
  )),
  priority INTEGER NOT NULL DEFAULT 100,
  depends_on TEXT DEFAULT NULL,
  confirmation_mode TEXT NOT NULL DEFAULT 'manual' CHECK(confirmation_mode IN ('auto', 'manual')),
  branch TEXT DEFAULT NULL,
  interaction_id TEXT DEFAULT NULL,
  spec_sha TEXT DEFAULT NULL,
  acceptance_sha TEXT DEFAULT NULL,
  result_sha TEXT DEFAULT NULL,
  release_note TEXT DEFAULT NULL,
  spec_attempts INTEGER NOT NULL DEFAULT 0,
  spec_review_rounds INTEGER NOT NULL DEFAULT 0,
  code_attempts INTEGER NOT NULL DEFAULT 0,
  check_attempts INTEGER NOT NULL DEFAULT 0,
  code_review_rounds INTEGER NOT NULL DEFAULT 0,
  design_check_rounds INTEGER NOT NULL DEFAULT 0,
  release_attempts INTEGER NOT NULL DEFAULT 0,
  entered_at INTEGER NOT NULL,
  deadline_at INTEGER DEFAULT NULL,
  node_alarm_at INTEGER DEFAULT NULL,
  deferred_by TEXT DEFAULT NULL,
  deferred_reason TEXT DEFAULT NULL,
  payload TEXT DEFAULT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS task_transitions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_key TEXT NOT NULL,
  from_node TEXT NOT NULL,
  to_node TEXT NOT NULL,
  from_status TEXT NOT NULL,
  to_status TEXT NOT NULL,
  actor TEXT NOT NULL,
  reason TEXT NOT NULL,
  payload TEXT DEFAULT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_task_transitions_task ON task_transitions(task_key, created_at);
```

- **Аудит переходов и служебные маркеры:** в таблице `task_transitions` фиксируются все переходы графа задач, включая записи наблюдателя-сверки с акторами `shadow:adopt`, `shadow:follow`, `shadow:sync` (§32.5). Для служебных записей аудита внеочередных ручных действий координатора по задачам, не поставленным в очередь (в режиме `shadow`, §32), в колонки `from_node`, `to_node`, `from_status`, `to_status` записываются строковые маркеры `'none'`, удовлетворяющие ограничению схемы `NOT NULL`, а тип команды и признак `event: "manual_command"` передаются внутри объекта `payload`.

- **Формирование имени функциональной ветки `branch` (§27.1):** для маршрутов с кодом и документацией (`feature`, `fix`, `docs`, `simple`) имя ветки формируется детерминированно как `bb/<KEY>-<slug>`, где `<KEY>` — ключ задачи в нижнем регистре (например `plug-308`), а `<slug>` — нормализованный префикс названия задачи (латиница, цифры и дефисы в нижнем регистре, длина до 30 символов, без повторяющихся/хвостовых дефисов; если название задачи опущено или не содержит латинских символов — slug формируется по названию маршрута: `feature`, `fix`, `docs`, `simple`). Для маршрута `research` функциональная ветка не создаётся и колонка `branch` остаётся `NULL` (исследования проводятся без веток и без кода). Имя фиксируется в колонке `task_queue.branch` при начальной постановке `enqueue` и сохраняется неизменным на всём жизненном цикле задачи (при повторных вызовах `enqueue` переиспользование существующей ветки строго ведётся по сохранённому `task_queue.branch`).

1. **Единая модель (узел и статус):** текущий этап графа хранится в поле `node` (строго 11 рабочих узлов), а операционное состояние задачи — в поле `status`. Состояния `stalled`, `blocked`, `deferred`, `waiting_approval`, `waiting_release_note`, `pr_open` являются значениями поля `status`, сохраняя текущий рабочий узел `node` (например, `node = 'release', status = 'stalled'`).
2. **Атомарность переходов и защита от гонок:** функция перехода выполняет CAS-обновление (compare-and-swap) в одной транзакции SQLite:
   `UPDATE task_queue SET node = :toNode, status = :toStatus, updated_at = :now WHERE task_key = :taskKey AND node = :expectedFromNode AND status = :expectedFromStatus`.
   Если запись изменилась параллельным тактом, переход безопасно пропускается без повторной раздачи.
3. **Очередь и зависимости:** задачи в статусе `queued` выбираются сервисом `run-queue` по порядку `priority DESC, created_at ASC`. Если у задачи заполнено поле `depends_on` (JSON-массив ключей), задача не берётся в работу до тех пор, пока все задачи из `depends_on` не перейдут в статус `done`.
4. **Откладывание задачи (`defer`):** задача переводится в статус `deferred` исключительно по решению владельца с фиксацией `deferred_by = "owner"` и `deferred_reason`. Агенты (включая координатора) не вправе откладывать задачи.

### 27.2 Граф задачи и маршруты

Граф содержит 11 рабочих узлов (`start`, `design`, `spec`, `spec_review`, `owner_gate`, `code`, `checks`, `review`, `design_check`, `release`, `research`).

Маршруты выполнения в зависимости от режима подтверждения `confirmation_mode`:
- **`feature` (полный конвейер со сменой поведения/архитектуры):**
  - в режиме `manual` (режим «сам», Б1): `start → design → spec → spec_review → owner_gate (pre_code: спека) → code → checks → review → design_check → owner_gate (pre_release: выкладка) → release → done` (решение владельца 15.11: владелец одобряет спецификацию перед кодом и выкладку перед релизом на всех маршрутах);
  - в режиме `auto` («авто»): `start → design → spec → spec_review → code → checks → review → design_check → release → done` (узел `owner_gate` опускается, конвейер работает автономно до завершения задачи (`done`)).
- **`fix` (исправление без изменения спецификации и архитектуры):**
  - в режиме `manual` (режим «сам», Б1): `start → owner_gate (pre_code: договор) → code → checks → review → owner_gate (pre_release: выкладка) → release → done` (шлюз согласования договора перед кодом и шлюз перед выкладкой);
  - в режиме `auto` («авто», Б3): `start → code → checks → review → release → done` (автономный конвейер до завершения задачи (`done`) без блокировки на старте; соблюдение границ проверяется машиной на узле `code` по §31.7 с автовозвратом в `design` при выходе за рамки).
- **`simple` (механические правки, тесты):**
  - в режиме `manual` (режим «сам», Б1): `start → owner_gate (pre_code: договор) → code → checks → review → owner_gate (pre_release: выкладка) → release → done`;
  - в режиме `auto` («авто», Б3): `start → code → checks → review → release → done` (автономный конвейер до завершения задачи (`done`) с машинной проверкой соблюдения рамок маршрута при сдаче кода).
- **`docs` (только документация и спецификации):**
  - в режиме `manual` (режим «сам», Б1): `start → spec → spec_review → owner_gate (pre_release: выкладка) → release → done` (шлюз владельца перед выкладкой документации);
  - в режиме `auto` («авто»): `start → spec → spec_review → release → done` (автономный конвейер до завершения задачи (`done`) с машинной сверкой ссылок на кодовую базу по §31.6).
- **`research` (исследование и сбор данных):**
  - `start → research → done` (уровень `research`, без кода, без ревью, без выкладки).

При постановке задачи `enqueue` параметр `--level` задаёт уровень цепочки для узла реализации кода (`complex`, `high`, `medium`, `simple`) либо узла документации (`spec` для маршрута `docs`) или исследования (`research` для маршрута `research`). На маршрутах с кодом (`feature`, `fix`, `simple`) уровень ОБЯЗАН иметь роль `executor`. Попытка указать `--level spec` или `--level architect` для маршрутов с кодом отклоняется с ошибкой `invalid-level: узел code требует уровня с инструментами написания кода (роль executor)`. Узлы `design` и `design_check` ВСЕГДА выполняются ролью `architect` независимо от `--level` задачи.

### 27.3 Тест связи цепочки раздачи (урок 4 аудита)

Проверка целостности цепочки «роль → уровень → маршрут → живая раздача» выполняется при вызове `policy validate` и при старте сервиса `run-queue`:
1. **Связь «роль → уровень»:** каждая используемая роль (`architect`, `executor`, `auditor`, `researcher`) обязана иметь соответствующий уровень в `levels`:
   - `role: "architect"` требует наличия уровня с ролью `architect` (по умолчанию `architect`);
   - Писатель спек конвейера требует уровня `spec`;
   - Роль `researcher` требует уровня `research`;
   - Аудиторы ревью берутся из карты `reviewByLevel` (при отсутствии явного сопоставления для `spec` используется базовый уровень `review`).
2. **Связь «уровень → маршрут»:** каждый уровень в `levels` обязан иметь непустой массив `chain`, все маршруты которого объявлены в `routes` политики.
3. **Связь «маршрут → пресет»:** каждый маршрут обязан ссылаться на реально существующий пресет в `bb tasks preset show`.
4. **Режим совместимости:**
   - При `workGraph: "off"` отсутствие уровней `spec`, `research` или `architect` трактуется как неблокирующее предупреждение `policy-warning: <name>-missing` (действующая политика r33 остаётся валидной);
   - При `workGraph ≠ "off"` любая оборванная связь для используемых маршрутов блокирует валидацию с ошибкой `policy-invalid: <name>-missing`.

## 28. Ревизия 34: конвейер и сервис `run-queue`

### 28.1 Полная матрица переходов «Маршрут × Узел × Событие → Следующий Узел / Новый Статус»

**Вершина выкладки, рабочая копия и синхронизация функциональной ветки:**
Перед запуском шага 1 выкладки (`node = 'release'`) сервис `run-queue` выполняет атомарное fast-forward обновление функциональной ветки `<branch>` (хранимой в `task_queue.branch`, по умолчанию `bb/<KEY>-<slug>`) до проверенной вершины конвейера через `git update-ref refs/heads/<branch> <new_sha> <old_sha>` с предварительной проверкой `git merge-base --is-ancestor <old_sha> <new_sha>`:
- Для маршрутов с кодом (`feature`, `fix`, `simple`): публикуемой вершиной является `result_sha` (содержит коммит договора `acceptance_sha` и коммит спеки `spec_sha` в своей истории git по правилам вершины §17.3);
- Для маршрута `docs`: публикуемой вершиной является `spec_sha` (договор `acceptance_sha = NULL`);
- Рабочая копия для шагов 2 (синк-слияние) и 3 (проверки проекта): используется выделенная служебная копия выкладки `wt/release/<KEY>` на detached HEAD публикуемого коммита (`git worktree add --detach wt/release/<KEY> <publish_sha>`), что исключает коллизии веток с копиями исполнителей. При повторных попытках копия переиспользуется (`git clean -fdx`, `git checkout --detach`), а после публикации или при переходе в `blocked`/`stalled` удаляется (`git worktree remove --force`);
- Синхронизация при доработке в PR-режиме (доработка замечаний в открытом PR `pr.changes_requested`, `resume` после `pr.closed`, либо отказ push на шаге 6): если удалённая ветка существует, сервис `run-queue` создаёт временную служебную копию `wt/sync/<KEY>` на detached HEAD (`git worktree add --detach wt/sync/<KEY> refs/heads/<branch>`) и выполняет `git fetch origin refs/heads/<branch>`. Если локальная ветка актуальна — синк завершается; если удалённая ветка опережает локальную fast-forward — выполняется `git merge --ff-only` и атомарный `git update-ref refs/heads/<branch> <ff_sha> <old_sha>`; при расхождении веток конвейер в `wt/sync/<KEY>` автоматически делает слияние `git merge --no-ff origin/<branch>`, продвигает ветку через `git update-ref ... <merge_sha> <old_sha>`, сохраняет хэш коммита в `task_queue.payload.pipeline_shas` (с переносом в `releases.pipeline_shas` при выкладке) и удаляет `wt/sync/<KEY>`. При конфликте копия сохраняется (`payload.conflict_worktree = "wt/sync/<KEY>"`), фиксируются `payload.sync_old_sha` и `payload.sync_remote_sha`, а задача переводится в `stalled: diverged-remote` (конфликт разрешается коммитом в `wt/sync/<KEY>` координатором или владельцем, после чего `resume <KEY>` проверяет отсутствие `MERGE_HEAD`, чистоту дерева и происхождение от обоих сохранённых SHA, заносит коммит слияния в `payload.pipeline_shas`, сдвигает ветку с проверкой `sync_old_sha` и удаляет копию). Исполнитель получает новую рабочую копию `wt/<KEY>-<round>` от актуальной вершины `<branch>` (`from: refs/heads/<branch>`). Отказ push на шаге 6 относится к событию отказа выкладки матрицы §28.1 (инкремент `release_attempts`, при < 3 возврат в `code` для маршрутов с кодом либо в `spec` для `docs`, при ≥ 3 → `blocked`).
Выкладка выполняется от ветки `<branch>` с `head_sha = <sha>`, гарантируя попадание и неизменяемого договора приёмки, и утверждённой спецификации, и проверенного кода в удалённую цель (`origin/<target>`) либо Pull Request.

**Формат вердиктов и цель возврата (PLUG-432).** Ревью кода (узел `review`) заканчивается строкой JSON `{"verdict":"OK"|"CHANGES","blockers":<n>,"target"?:"code"|"spec"}`, архитектурная проверка (`design_check`) — `{"verdict":"OK"|"CHANGES","blockers":<n>,"target"?:"code"|"design"|"spec"}`. Поле `target` необязательно, по умолчанию `"code"`. Цель `"spec"` возвращает задачу на правку спецификации после кода (правила 85–87, §31.9 «Правка спецификации после кода»). Потолок кругов доработки — поле политики `maxReviewRounds` (целое 1..20, по умолчанию `DEFAULT_MAX_REVIEW_ROUNDS = 6`, §2); счётчики `check_attempts` и `release_attempts` сохраняют потолок 3 (`MAX_CHECK_ATTEMPTS`, `MAX_RELEASE_ATTEMPTS`) и настройкой не меняются. Правило «раунд ≥ N → `blocked`» означает: блокирует N-й отрицательный исход, доработок N−1.

| Маршрут | Текущий узел (`node`) | Исполнитель / Механизм | Событие / Исход | Следующий узел (`node`) | Новый статус (`status`) | Доказательство / Действие |
|---|---|---|---|---|---|---|
| `feature` | `start` | `run-queue` | Задача взята в работу из очереди | `design` | `running` | Создание ветки `task_queue.branch` от `origin/<mergeBaseBranch>` (при наличии чистой ветки — переиспользование) |
| `docs` | `start` | `run-queue` | Задача взята в работу из очереди | `spec` | `running` | Создание ветки `task_queue.branch` от `origin/<mergeBaseBranch>`. Поле `acceptance_sha = NULL` |
| `fix`, `simple` | `start` | `run-queue` | Задача взята при `mode: manual` (постановка человеком или агентом) | `owner_gate` | `waiting_approval` | Создание ветки `task_queue.branch`. Плагин коммитит договор `acceptance_sha` из `payload.acceptance_text`. Установка `payload.gate_stage = 'pre_code'`. Уведомление владельцу |
| `fix`, `simple` | `start` | `run-queue` | Задача взята при `mode: auto` (постановка человеком или агентом, Б3) | `code` | `running` | Создание ветки `task_queue.branch`. Плагин коммитит договор `acceptance_sha` из `payload.acceptance_text`. Раздача `code` с `--from <acceptance_sha>` (автономный конвейер без блокировки на старте; границы маршрута проверяются машиной при сдаче кода по §31.7) |
| `feature`, `fix`, `docs`, `simple` | `start` | `run-queue` | Ветка `task_queue.branch` уже существует и содержит коммиты вне `origin/<mergeBaseBranch>` | `start` | `stalled` | Зависание `stalled: branch-exists: ветка <branch> уже существует и содержит коммиты; проверь состояние ветки или выполни dequeue`. Оповещение координатора/владельца |
| `research` | `start` | `run-queue` | Задача взята в работу из очереди | `research` | `running` | Раздача задачи исследователю (без ветки и без кода) |
| `feature` | `design` | `architect` (роль `architect`) | Сдан текст договора приёмки и архитектурное решение | `spec` | `running` | Процесс плагина через git plumbing коммитит `docs/specs/acceptance/<KEY>.md` в ветку задачи под автором из git-конфига (`acceptance_sha`). Раздача `spec` идёт строго с `--from <acceptance_sha>` |
| `feature` | `design` | `architect` | Сбой / таймаут / квота / отмена | `design` | `running` (перевыпуск) / `stalled` | Перевыпуск по цепочке уровня `architect`; при исчерпании — `stalled` |
| `feature` | `design` | `architect` | Ход завершился вопросом / без структурированного отчёта (урок 7) | `design` | `running` | Узел остаётся в работе, повторный nudge исполнительскому треду |
| `feature` | `spec` | `spec` (роль `executor`) | Сдан коммит спецификаций, договор `acceptance/<KEY>.md` не затронут, сверка ссылок пройдена (§31.6, Б7, r34.2) | `spec_review` | `running` | Проверка `git diff --name-only`: изменения строго в `docs/`, `*.md`, diff договора пуст. Машинная сверка путей и символов спецификации с кодом (§31.6, r34.2). Исполнитель всегда читает и коммитит в git (никакой сдачи текстом). Фиксация `spec_sha`. Раздача ревью с `--from <spec_sha>` При пост-кодовой правке спеки (§31.9, «Правка спецификации после кода», PLUG-432; в `payload` есть `pre_spec_amend_sha`) `git diff` считается от `pre_spec_amend_sha`, а не от базовой ветки; ревью раздаётся с `--base-sha <pre_spec_amend_sha> --from <spec_sha>`. |
| `docs` | `spec` | `spec` (роль `executor`) | Сдан коммит документации, сверка ссылок пройдена (§31.6, Б7, r34.2) | `spec_review` | `running` | Раздача `spec` идёт от ветки задачи (без проверки договора). Машинная сверка путей и символов по §31.6 (r34.2). Исполнитель читает и коммитит в git. Фиксация `spec_sha`. Раздача ревью с `--from <spec_sha>` |
| `feature`, `docs` | `spec` | `spec` | Спецификация ссылается на непомеченные несуществующие файлы или символы в кодовой базе (§31.6, Б7, r34.2) | `spec` | `running` | Отказ захода: `spec-refused: invalid-codebase-reference`. Инкремент `spec_attempts` (при ≥ `maxReviewRounds` (по умолчанию 6) → `blocked`). Возврат писателю спек с отчётом машинной проверки ссылок до траты токенов аудитора |
| `feature` | `spec` | `spec` | Писатель спек изменил или удалил `docs/specs/acceptance/<KEY>.md` | `spec` | `running` | Отказ захода: `spec-refused: acceptance-contract-modified` (урок 3). Инкремент `spec_attempts` (при ≥ `maxReviewRounds` (по умолчанию 6) → `blocked`) |
| `feature`, `docs` | `spec` | `spec` | Сбой / таймаут / квота / отмена | `spec` | `running` (перевыпуск) / `stalled` | Перевыпуск по цепочке уровня `spec`; при исчерпании — `stalled` |
| `feature`, `docs` | `spec` | `spec` | Ход завершился вопросом / коммит затрагивает файлы вне docs | `spec` | `running` | Инкремент `spec_attempts` (при ≥ `maxReviewRounds` (по умолчанию 6) → `blocked`). Возврат в работу с ошибкой При пост-кодовой правке спеки (PLUG-432) «вне docs» проверяется по диапазону `pre_spec_amend_sha..spec_sha` (`inspectSpecReviewRange`, отказ `blocking-paths`): код или посторонние файлы в коммите правки — это же правило. |
| `feature` | `spec_review` | `reviewByLevel["spec"]` (по умолч. `review`) | `verdict: OK, blockers: 0` при `mode: manual` | `owner_gate` | `waiting_approval` | Шлюз согласования спецификации перед кодом (Б1). Установка `payload.gate_stage = 'pre_code'`. Плагин создаёт `PluginInteractionRequest` (уведомление и кнопки) владельцу с `spec_sha` и `acceptance_sha` |
| `feature` | `spec_review` | `reviewByLevel["spec"]` | `verdict: OK, blockers: 0` при `mode: auto` | `code` | `running` | Автопереход к реализации кода: раздача узла `code` строго с `--from <spec_sha>` (спека не теряется!) При пост-кодовой правке спеки (PLUG-432, в `payload` есть `pre_spec_amend_sha`) предпроверка TDD Fail-First (`runTddFailFirstVerification`) не запускается: поля `tdd_*` и `checks_run.tdd` остаются от первого прохода, к причине перехода добавляется `[tdd: skipped_spec_amend]`; раздача `code` с `--from <spec_sha>`. |
| `docs` | `spec_review` | `reviewByLevel["spec"]` | `verdict: OK, blockers: 0` при `mode: manual` | `owner_gate` | `waiting_approval` | Шлюз владельца перед выкладкой документации (Б1). Установка `payload.gate_stage = 'pre_release'`. Плагин создаёт `PluginInteractionRequest` владельцу с `spec_sha` |
| `docs` | `spec_review` | `reviewByLevel["spec"]` | `verdict: OK, blockers: 0` при `mode: auto` | `release` | `running` | Автопереход к выкладке документации с `--from <spec_sha>` |
| `feature`, `docs` | `spec_review` | `reviewByLevel["spec"]` | Замечания (`CHANGES`/`blockers>0`): инкремент `spec_review_rounds += 1`, раунд < `maxReviewRounds` (по умолчанию 6) | `spec` | `running` | Новый заход писателя спек с замечаниями аудитора. Со 2-го круга (раунд ≥ 1) аудитор проверяет СТРОГО только блокеры прошлого круга (Б6) |
| `feature`, `docs` | `spec_review` | `reviewByLevel["spec"]` | Замечания (`CHANGES`/`blockers>0`): инкремент `spec_review_rounds += 1`, раунд ≥ `maxReviewRounds` (Б6) | `spec` / `design` (`running`, в `auto` при 1-м impasse) / `spec_review` (`blocked`) | `running` / `blocked` | Потолок `maxReviewRounds` кругов, по умолчанию 6 (урок 6, Б6): автоматическая консультация архитектора. В режиме `auto` при 1-й блокировке рекомендация архитектора (`target: spec|design`) исполняется один раз автоматически (`payload.architect_auto_applied = true`, сброс счётчиков). При 2-м тупике либо в `manual` → `blocked`, эскалация владельцу со сводкой в `task_queue.payload` |
| `feature`, `docs` | `spec_review` | `reviewByLevel["spec"]` | Сбой / таймаут / квота / отмена ревьюера | `spec_review` | `running` (перевыпуск) / `stalled` | Перевыпуск по цепочке уровня ревью; при исчерпании — `stalled` |
| `feature`, `docs` | `spec_review` | `reviewByLevel["spec"]` | Ход завершился вопросом / без JSON-вердикта (урок 7) | `spec_review` | `running` | Узел в работе, повторный nudge ревьюеру с требованием вердикта |
| `feature`, `fix`, `simple` | `owner_gate` (`gate_stage: 'pre_code'`) | Владелец (человек, без `BB_THREAD_ID`) | Одобрено владельцем через UI плагина (кнопка `[Одобрить]`, Б2) / команду CLI `approve <KEY>` | `code` | `running` | Разблокировка конвейера для написания кода. Раздача `code`: для feature строго с `--from <spec_sha>`, для fix/simple строго с `--from <acceptance_sha>`. При наличии `BB_THREAD_ID` отказ `permission-denied: owner-only` При пост-кодовой правке спеки (PLUG-432) для `feature` договор пишется до закрытия цикла правки (пути правки ∪ `driftPaths`, §31.9), предпроверка TDD Fail-First не запускается (`[tdd: skipped_spec_amend]`; запускается, если в цикле был заход `design`), раздача `code` с `--from <spec_sha>` (правленой редакции). |
| `feature`, `fix`, `simple`, `docs` | `owner_gate` (`gate_stage: 'pre_release'`) | Владелец (человек, без `BB_THREAD_ID`) | Одобрено владельцем через UI плагина (кнопка `[Одобрить]`, Б2) / команду CLI `approve <KEY>` | `release` | `running` | Разблокировка публикации перед релизом (Б1). Запуск шага 1 конвейера публикации `release`. При наличии `BB_THREAD_ID` отказ `permission-denied: owner-only` |
| `feature` | `owner_gate` (`gate_stage: 'pre_code'`) | Владелец (человек, без `BB_THREAD_ID`) | Возвращено владельцем через UI (кнопка `[Вернуть]`, Б2) / `reject [--target spec|design] [--reason "<причина>"]` | `spec` / `design` | `running` | Возврат на доработку спеки или дизайна. Цель по умолчанию (если `--target` опущен): `spec`. Сброс счётчиков: при target spec сбрасываются `spec_attempts = 0`, `spec_review_rounds = 0`; при target design сбрасываются все последующие счётчики (`design_check_rounds = 0`, `spec_attempts = 0`, `spec_review_rounds = 0`, `code_attempts = 0`, `check_attempts = 0`, `code_review_rounds = 0`, `release_attempts = 0`). Цели `code` или `release` на шлюзе pre_code запрещены: отказ `target-invalid: cannot reject to code or release at pre_code gate`. При наличии `BB_THREAD_ID` отказ `permission-denied: owner-only` |
| `fix`, `simple` | `owner_gate` (`gate_stage: 'pre_code'`) | Владелец (человек, без `BB_THREAD_ID`) | Отклонено владельцем: `reject --reason "<причина>"` (строго без `--target`) при шлюзе договора | `owner_gate` | `deferred` | Отклонение договора приёмки владельцем (§31.5). Задача переходит в статус `deferred` на узле `owner_gate` в ожидании нового договора (`enqueue --acceptance`) или отмены (`dequeue`). Указание любого `--target` запрещено: отказ `target-invalid: reject at contract gate does not take --target; update contract via enqueue --acceptance or dequeue`. При наличии `BB_THREAD_ID` отказ `permission-denied: owner-only` |
| `feature`, `fix`, `simple`, `docs` | `owner_gate` (`gate_stage: 'pre_release'`) | Владелец (человек, без `BB_THREAD_ID`) | Возвращено владельцем через UI (кнопка `[Вернуть]`, Б2) / `reject [--target <node>] [--reason "<причина>"]` | Допустимый узел возврата (`code`, `spec`, `design`) | `running` | Возврат на доработку перед выкладкой. Цель по умолчанию при отсутствии `--target`: `code` для feature/fix/simple, `spec` для docs. Явные допустимые цели строго по маршруту: feature — `code`, `spec`, `design`; fix — `code` либо `spec` (`spec` — только при принятой спеке: маршрут переводится в `feature` на месте, как правило 32, и открывается запись правки §31.9, PLUG-432); simple — строго `code`; docs — строго `spec`. Сброс счётчиков: при target design сбрасываются все счётчики (`design_check_rounds = 0`, `spec_attempts = 0`, `spec_review_rounds = 0`, `code_attempts = 0`, `check_attempts = 0`, `code_review_rounds = 0`, `release_attempts = 0`); при target spec сбрасываются `spec_attempts = 0`, `spec_review_rounds = 0`, `code_attempts = 0`, `check_attempts = 0`, `code_review_rounds = 0`, `design_check_rounds = 0`, `release_attempts = 0`; при target code сбрасываются `code_attempts = 0`, `check_attempts = 0`, `code_review_rounds = 0`, `design_check_rounds = 0`, `release_attempts = 0`. Указание `--target release` либо цели вне маршрута отклоняется с ошибкой `target-invalid: <причина>`. При наличии `BB_THREAD_ID` отказ `permission-denied: owner-only` |
| `fix`, `simple` | `owner_gate` (`gate_stage: 'pre_code'`) | Только Владелец (человек, без `BB_THREAD_ID`) | `enqueue <KEY> --acceptance <файл|текст>` при статусе `waiting_approval` или `deferred` | `owner_gate` | `waiting_approval` | Обновление договора приёмки владельцем (§31.5). Плагин коммитит `docs/specs/acceptance/<KEY>.md` через git plumbing под автором из git-конфига, фиксирует `acceptance_sha = <new_sha>` и оставляет/переводит задачу в `waiting_approval` для проверки и одобрения. При вызове на шлюзе выкладки (`gate_stage: 'pre_release'`) отказ `acceptance-contract-immutable: cannot update acceptance contract at pre_release gate; return task to design/spec or dequeue`. (Для маршрута `feature` изменение договора выполняется исключительно через `reject --target design`). При наличии `BB_THREAD_ID` отказ `permission-denied: owner-only` |
| `feature`, `fix`, `simple`, `docs` | `owner_gate` | Владелец (человек, без `BB_THREAD_ID`) | Отложено владельцем через UI (кнопка `[Отложить]`, Б2) / `defer` | `owner_gate` | `deferred` | Запись `deferred_by = "owner"`. При наличии `BB_THREAD_ID` отказ `permission-denied: owner-only` |
| `feature`, `fix`, `simple`, `docs` | `owner_gate` | `run-queue` | Таймаут карточки взаимодействия / рестарт сервера | `owner_gate` | `waiting_approval` | Автоматический перевыпуск `PluginInteractionRequest`; постоянный статус в UI без повторных напоминаний (r34.5) |
| `fix`, `simple` | `code` | Уровень задачи | Сдан коммит кода, но обнаружен выход за рамки маршрута (§31.7, Б3, r34.2) | `design` | `running` | Машинный контроль маршрута (Б3, r34.2): затронуты пути спек, миграций, публичных API или нетто-дифф без тестов превысил лимиты проекта `routeLimits` (по умолчанию >3 файлов, >150 строк). Автоматический перевод задачи на маршрут `feature` (`task.route = 'feature'`, сброс счётчиков), передача архитектору на redesign |
| `feature`, `fix`, `simple` | `code` | Уровень задачи (`complex`/`high`/`medium`/`simple`) | Сдан коммит кода (`done`, чистая копия, `commits > 0`), рамки соблюдены, договор не изменён | `checks` | `running` | Фиксация `result_sha`. Проверка: diff `acceptance_sha..result_sha -- docs/specs/acceptance/<KEY>.md` пуст. Счётчик `check_attempts` не сбрасывается при каждой сдаче (накапливается до порога 3 отказов проверок) После принятой правки спеки (PLUG-432, в `payload` есть `spec_amended_sha`) первый заход `code` может сдаться без новых коммитов (событие `code_delivered` с `specAmended: true`): `result_sha = spec_amended_sha`. Сдача, результат которой не содержит `spec_amended_sha`, идёт по правилу 35 с причиной `code-refused: result does not contain amended spec <sha>`. |
| `feature`, `fix`, `simple` | `code` | Уровень задачи | Исполнитель изменил `docs/specs/acceptance/<KEY>.md` (§31.5) | `code` | `running` | Отказ захода: `acceptance-contract-tampered`. Инкремент `code_attempts` (при ≥ `maxReviewRounds` (по умолчанию 6) → `blocked`) |
| `feature`, `fix`, `simple` | `code` | Уровень задачи | Сдача со статусом done без коммитов (урок 7) | `code` | `running` | Отказ приёмки (если не `no_code`), инкремент `code_attempts` (при ≥ `maxReviewRounds` (по умолчанию 6) → `blocked`), повтор с требованием коммита При `specAmended: true` (сдача без коммитов первого захода после принятой правки спеки, PLUG-432) правило не срабатывает — переход по правилу 33. |
| `feature`, `fix`, `simple` | `code` | Уровень задачи | Сбой / таймаут / квота / отмена исполнителя | `code` | `running` (перевыпуск) / `stalled` | Перевыпуск по цепочке уровня задачи; при исчерпании — `stalled` |
| `feature`, `fix`, `simple` | `code` | Уровень задачи | Ход завершился вопросом / без сдачи артефакта | `code` | `running` | Узел остаётся в работе, повторный nudge исполнителя |
| `feature`, `fix`, `simple` | `code` | Координатор / Владелец | Ручной возврат при статусе `running` или `stalled`: `reject --target code --reason "..."` | `code` | `running` | Возврат на доработку кода с передачей причины. При статусе `blocked` или `deferred` вызов `reject` строго запрещён: вывод из `blocked` разрешён исключительно владельцу через команду `resume` |
| `feature`, `fix`, `simple` | `checks` | Машина (тестовый раннер в рабочей копии задачи) | Все тесты проекта и договора прошли (`exit 0`) | `review` | `running` | Автопереход к аудиту кода. Счётчик `check_attempts` успешно сброшен в 0 (токены ревьюера не тратятся на битый код) |
| `feature`, `fix`, `simple` | `checks` | Машина | Ошибка тестов (`exit ≠ 0`): инкремент `check_attempts += 1`, попыток < 3 (потолок 3, настройкой `maxReviewRounds` не меняется) | `code` | `running` | Возврат исполнителю кода с выводом ошибки тестов |
| `feature`, `fix`, `simple` | `checks` | Машина | Ошибка тестов (`exit ≠ 0`): инкремент `check_attempts += 1`, попыток ≥ 3 (Б6; потолок 3, настройкой `maxReviewRounds` не меняется) | `code` / `design` (`running`, в `auto` при 1-м impasse) / `checks` (`blocked`) | `running` / `blocked` | Потолок 3 попыток проверок (урок 6, Б6): консультация архитектора. В `auto` при 1-й блокировке рекомендация исполняется автоматически один раз (`payload.architect_auto_applied = true`). При 2-м тупике либо в `manual` → `blocked`, эскалация владельцу со сводкой в `task_queue.payload` |
| `feature`, `fix`, `simple` | `checks` | Машина | Исход «не запускалось» (таймаут, запрещённая команда §23/§31.3) | `checks` | `stalled` | Закон «неизвестное — не ноль»: проверка не пройдена, остановка |
| `feature` | `review` | `reviewByLevel[task.level]` (роль `auditor`) | `verdict: OK, blockers: 0` для `feature` | `design_check` | `running` | Автопереход к архитектурной валидации |
| `fix`, `simple` | `review` | `reviewByLevel[task.level]` | `verdict: OK, blockers: 0` при `mode: manual` (Б1) | `owner_gate` | `waiting_approval` | Шлюз владельца перед выкладкой (Б1). Установка `payload.gate_stage = 'pre_release'`. Плагин создаёт `PluginInteractionRequest` владельцу с `result_sha` и `acceptance_sha` |
| `fix`, `simple` | `review` | `reviewByLevel[task.level]` | `verdict: OK, blockers: 0` при `mode: auto` | `release` | `running` | Автопереход к конвейеру выкладки |
| `feature`, `fix`, `simple` | `review` | `reviewByLevel[task.level]` | Замечания (`CHANGES`), `target` не задан или `"code"`: инкремент `code_review_rounds += 1`, раунд < `maxReviewRounds` (по умолчанию 6) | `code` | `running` | Новый заход исполнителя кода с замечаниями аудитора. Со 2-го круга (раунд ≥ 1) аудитор проверяет СТРОГО только блокеры прошлого круга (Б6) Не срабатывает при `target:"spec"` на `feature` и на `fix` с принятой спекой — переход по правилу 85 (PLUG-432). Для `simple` и `fix` без принятой спеки `target:"spec"` трактуется как `code` с пометкой в `reason`. |
| `feature`, `fix`, `simple` | `review` | `reviewByLevel[task.level]` | Замечания (`CHANGES`, при любом `target`): инкремент `code_review_rounds += 1`, раунд ≥ `maxReviewRounds` (Б6) | `code` / `design` (`running`, в `auto` при 1-м impasse) / `review` (`blocked`) | `running` / `blocked` | Потолок `maxReviewRounds` кругов, по умолчанию 6 (урок 6, Б6): автоматическая консультация архитектора. В `auto` при 1-й блокировке рекомендация архитектора (`target: code|design`) исполняется один раз автоматически (`payload.architect_auto_applied = true`, сброс счётчиков). При 2-м тупике либо в `manual` → `blocked`, эскалация владельцу (`task.blocked`) со сводкой в `task_queue.payload` |
| `feature`, `fix`, `simple` | `review` | `reviewByLevel[task.level]` | Сбой / таймаут / квота / отмена ревьюера | `review` | `running` (перевыпуск) / `stalled` | Перевыпуск по цепочке уровня ревью; при исчерпании — `stalled` |
| `feature`, `fix`, `simple` | `review` | `reviewByLevel[task.level]` | Ход завершился вопросом / без JSON-вердикта (урок 7) | `review` | `running` | Повторный nudge ревьюеру с требованием вердикта |
| `feature` | `design_check` | `architect` (роль `architect`) | `verdict: OK, blockers: 0` при `mode: manual` (Б1) | `owner_gate` | `waiting_approval` | Шлюз владельца перед выкладкой (Б1). Архитектура и договор приёмки подтверждены. Установка `payload.gate_stage = 'pre_release'`. Плагин создаёт `PluginInteractionRequest` владельцу с `result_sha` и `acceptance_sha` |
| `feature` | `design_check` | `architect` (роль `architect`) | `verdict: OK, blockers: 0` при `mode: auto` | `release` | `running` | Архитектура и договор приёмки подтверждены, автопереход к выкладке |
| `feature` | `design_check` | `architect` | Замечания (`target: "code"`): инкремент `design_check_rounds += 1`, раунд < `maxReviewRounds` (по умолчанию 6) | `code` | `running` | Возврат исполнителю кода с замечаниями архитектора При `target:"spec"` не срабатывает — переход по правилу 86 (PLUG-432). |
| `feature` | `design_check` | `architect` | Замечания (`target: "design"`): инкремент `design_check_rounds += 1`, раунд < `maxReviewRounds` (по умолчанию 6) | `design` | `running` | Возврат архитектору на redesign с замечаниями архитектора. Сбрасываются счётчики последующих этапов спецификации и кода: `spec_attempts = 0`, `spec_review_rounds = 0`, `code_attempts = 0`, `check_attempts = 0`, `code_review_rounds = 0` (поскольку спецификация и код будут перерабатываться под новый дизайн с нуля) |
| `feature` | `design_check` | `architect` | Замечания по архитектуре (при любом `target`): инкремент `design_check_rounds += 1`, раунд ≥ `maxReviewRounds` (Б6) | `code` / `design` (`running`, в `auto` при 1-м impasse) / `design_check` (`blocked`) | `running` / `blocked` | Потолок `maxReviewRounds` кругов, по умолчанию 6 (урок 6, Б6): консультация архитектора. В `auto` при 1-й блокировке рекомендация исполняется автоматически один раз (`payload.architect_auto_applied = true`). При 2-м тупике либо в `manual` → `blocked`, эскалация владельцу со сводкой разногласий в `task_queue.payload` |
| `feature` | `design_check` | `architect` | Сбой / таймаут / квота / отмена архитектора | `design_check` | `running` (перевыпуск) / `stalled` | Перевыпуск по цепочке уровня `architect`; при исчерпании — `stalled` |
| `feature` | `design_check` | `architect` | Ход завершился вопросом / без JSON-вердикта (урок 7) | `design_check` | `running` | Повторный nudge архитектору с требованием вердикта |
| `*` (push-режим) | `release` | Конвейер release (§2, роль `orchestrator`) | Публикация успешна (`published`) | `release` | `done` | Автоочистка копий `taskCleanup`, закрытие задачи в трекере |
| `*` (pr-режим) | `release` | Конвейер release | PR успешно открыт (`published`) | `release` | `pr_open` | Переход в ожидание слияния PR |
| `*` (pr-режим) | `release` | Webhook / Polling PR | PR слит в целевую ветку (`pr.merged`) | `release` | `done` | Автоочистка копий `taskCleanup`, закрытие задачи в трекере |
| `feature`, `fix`, `simple` (pr-режим) | `release` | Webhook / Polling PR | Замечания ревью в PR (`pr.changes_requested`) при статусе `pr_open` | `code` | `running` | Доработка замечаний ревью кода в открытом PR. Синхронизация ветки `<branch>` через служебную копию `wt/sync/<KEY>` (fast-forward или автослияние в `payload.pipeline_shas`), полный сброс счётчиков цикла доработки: `code_attempts = 0`, `check_attempts = 0`, `code_review_rounds = 0`, `design_check_rounds = 0`, `release_attempts = 0`, раздача исполнителя кода от актуальной вершины ветки `<branch>` |
| `docs` (pr-режим) | `release` | Webhook / Polling PR | Замечания ревью в PR (`pr.changes_requested`) при статусе `pr_open` | `spec` | `running` | Доработка документации по замечаниям ревью в открытом PR. Синхронизация ветки `<branch>` через служебную копию `wt/sync/<KEY>`, сброс счётчиков: `spec_attempts = 0`, `spec_review_rounds = 0`, `release_attempts = 0`, раздача писателя спек от актуальной вершины ветки `<branch>` |
| `*` (pr-режим) | `release` | Webhook / Polling PR | PR закрыт без слияния (`pr.closed`) | `release` | `stalled` | Запись `pr_closed`, ожидание решения владельца (в течение 72 ч следит за переоткрытием; `resume` опрашивает PR, `resume --reopen` переоткрывает PR) |
| `feature`, `fix`, `simple` (pr-режим) | `release` | Только Владелец (человек, без `BB_THREAD_ID`) | `resume <KEY> --target code` при статусе `stalled` (причина `pr_closed`) | `code` | `running` | Возобновление работы после закрытия PR. Разрешено исключительно владельцу (при наличии `BB_THREAD_ID` отказ `permission-denied: owner-only`). Сбрасываются счётчики: `code_attempts = 0`, `check_attempts = 0`, `code_review_rounds = 0`, `design_check_rounds = 0`, `release_attempts = 0`. Синхронизация ветки и раздача исполнителя кода от актуальной вершины ветки `<branch>` |
| `docs` (pr-режим) | `release` | Только Владелец (человек, без `BB_THREAD_ID`) | `resume <KEY> --target spec` при статусе `stalled` (причина `pr_closed`) | `spec` | `running` | Возобновление работы над документацией после закрытия PR. Разрешено исключительно владельцу (при наличии `BB_THREAD_ID` отказ `permission-denied: owner-only`). Сбрасываются счётчики: `spec_attempts = 0`, `spec_review_rounds = 0`, `release_attempts = 0`. Синхронизация ветки и раздача писателя спек от актуальной вершины ветки `<branch>` |
| `*` | `release` | Конвейер release | Отказ `release-refused: uncommitted-kb` | `release` | `stalled` | Ожидание очистки KB координатором |
| `*` | `release` | Конвейер release | Отказ `release-refused: unmerged-ui` | `release` | `stalled` | Ожидание слияния зависимости или `--force-drop-unmerged` |
| `*` | `release` | Конвейер release | Пустая заметка при `requireNote: true` | `release` | `waiting_release_note` | Ожидание заметки релиза от координатора/владельца |
| `feature`, `fix`, `simple` | `release` | Конвейер release | Отказ шагов 3/4, `conflict`, аудит-код `REJECT`: инкремент `release_attempts += 1`, попыток < 3 (потолок 3, настройкой `maxReviewRounds` не меняется) | `code` | `running` | Возврат в `code` от вершины ветки `<branch>` с текстом отказа выкладки |
| `feature`, `fix`, `simple` | `release` | Конвейер release | Отказ выкладки: инкремент `release_attempts += 1`, попыток ≥ 3 (Б6; потолок 3, настройкой `maxReviewRounds` не меняется) | `release` / `code` / `design` (`running`, в `auto` при 1-м impasse) / `release` (`blocked`) | `running` / `blocked` | Потолок 3 попыток выкладки (урок 6, Б6): автоматическая консультация архитектора. В режиме `auto` при 1-й блокировке рекомендация архитектора (`target: release|code|design`) исполняется один раз автоматически (`payload.architect_auto_applied = true`, сброс счётчиков). При 2-м тупике либо в `manual` → `blocked`, эскалация владельцу со сводкой в `task_queue.payload` |
| `docs` | `release` | Конвейер release | Отказ шага 5 аудит-спека `REJECT` или сбой выкладки docs: инкремент `release_attempts += 1`, попыток < 3 (потолок 3, настройкой `maxReviewRounds` не меняется) | `spec` | `running` | Возврат в `spec` от вершины ветки `<branch>` с текстом находок аудита |
| `docs` | `release` | Конвейер release | Отказ выкладки docs: инкремент `release_attempts += 1`, попыток ≥ 3 (Б6; потолок 3, настройкой `maxReviewRounds` не меняется) | `release` / `spec` (`running`, в `auto` при 1-м impasse) / `release` (`blocked`) | `running` / `blocked` | Потолок 3 попыток выкладки docs (урок 6, Б6): автоматическая консультация архитектора. В режиме `auto` при 1-й блокировке рекомендация архитектора (`target: release|spec`) исполняется один раз автоматически (`payload.architect_auto_applied = true`, сброс счётчиков). При 2-м тупике либо в `manual` → `blocked`, эскалация владельцу со сводкой в `task_queue.payload` |
| `*` | `release` | Конвейер release | Сбой выполнения скрипта выкладки | `release` | `stalled` | Оповещение координатора об ошибке выкладки |
| `*` | `release` | Координатор / Владелец | Передана заметка: `bb orchestrator release-note <KEY> "..."` строго при статусе `waiting_release_note` | `release` | `running` | Перезапуск шага 1 выкладки с указанной заметкой. При любом ином статусе задачи команда отклоняется с ошибкой `invalid-status: task is not waiting for release note (current: node=<node>, status=<status>)` |
| `*` | `[любой узел]` | Координатор / Владелец | `resume <KEY>` при статусе `stalled` (без `--target`; устранена причина: снят лимит, очистка KB, слияние UI, разрешён конфликт `diverged-remote`) | Текущий узел (`node`) | `running` | Снятие состояния зависания, повторный запуск этапа узла. Для `diverged-remote` плагин перед возобновлением верифицирует завершение слияния в `wt/sync/<KEY>` (отсутствие `MERGE_HEAD`, чистое дерево, потомок обеих сохранённых вершин `payload.sync_old_sha` и `payload.sync_remote_sha`; при нарушении — отказ `sync-unresolved`), заносит коммит слияния в `payload.pipeline_shas`, обновляет ветку через `git update-ref refs/heads/<branch> <HEAD_sha> <payload.sync_old_sha>` и удаляет `wt/sync/<KEY>`. Счётчики раундов blocked не сбрасываются. (Переходы с `--target code` или `--target spec` из `release/stalled` после `pr_closed` оформлены отдельными строками выше и разрешены строго владельцу) |
| `*` | `[любой узел]` | Только Владелец (человек, без `BB_THREAD_ID`) | `dequeue <KEY> [--reason "<причина>"]` при статусе `status ∉ ('done', 'cancelled')` | Текущий узел (`node`) | `cancelled` | Снятие задачи с очереди графа владельцем. Немедленная остановка активных тредов задачи; если по задаче был создан PR (включая статусы `pr_open` или `code/running` при доработке замечаний в PR), открытый PR закрывается через API провайдера (`gh pr close`) с комментарием об отмене; если выполнялась выкладка (`node = release`), конвейер прерывается до шага публикации; если функциональная ветка задана (`branch IS NOT NULL`): при наличии локальной ветки `refs/heads/<branch>` плагин архивирует её в тег `refs/tags/archive/<KEY>-cancelled-<ts>` и удаляет (`git branch -D <branch>`); если ветка существует в origin (`git ls-remote --heads origin refs/heads/<branch>` не пуст), плагин выполняет `git fetch origin refs/heads/<branch>`, и если локальной ветки не было либо origin опережает/разошёлся с локальной — архивирует вершину origin в тег `refs/tags/archive/<KEY>-remote-cancelled-<ts>`, после чего удаляет ветку в origin (`git push origin --delete <branch>`); если `branch IS NULL` (задача снята до старта или маршрут `research`) либо ветка отсутствует и локально, и в origin, операции с git пропускаются; временные служебные копии (`wt/release/<KEY>`, `wt/sync/<KEY>`) удаляются (`worktree remove --force`); статус переводится в `cancelled`, фиксация `cancelled_reason` в `task_queue.payload`. При наличии `BB_THREAD_ID` отказ `permission-denied: owner-only` |
| `*` | `[любой узел]` | Только Владелец (человек, без `BB_THREAD_ID`) | `resume <KEY> [--target spec|design|code|release]` при статусе `blocked` | Допустимый узел маршрута | `running` | Возобновление задачи владельцем. Общее правило: сбрасываются счётчики всех узлов от целевого до узла блокировки включительно: при target design сбрасываются все счётчики (`design_check_rounds = 0`, `spec_attempts = 0`, `spec_review_rounds = 0`, `code_attempts = 0`, `check_attempts = 0`, `code_review_rounds = 0`, `release_attempts = 0`); при target spec сбрасываются `spec_attempts = 0`, `spec_review_rounds = 0`, `code_attempts = 0`, `check_attempts = 0`, `code_review_rounds = 0`, `design_check_rounds = 0`, `release_attempts = 0`; при target code сбрасываются `code_attempts = 0`, `check_attempts = 0`, `code_review_rounds = 0`, `design_check_rounds = 0`, `release_attempts = 0`; при target release сбрасывается `release_attempts = 0`. Цель `--target release` разрешена СТРОГО только при условии, что задача была заблокирована непосредственно на узле `release` (при вызове `--target release` из блокировки на checks, review или design_check возвращается ошибка `target-invalid: cannot resume to release from unreviewed or unverified code`). Цель по умолчанию — заблокированный узел (для checks/review — `code`, для spec_review — `spec`, для design_check — `design`, для release — `release`). Допустимые цели строго по маршруту: feature — `code`, `spec`, `design`, `release`; fix/simple — строго `code`, `release` (для `fix` с принятой спекой допустима также цель `spec`: маршрут переводится в `feature` на месте, как правило 32, и открывается запись правки §31.9, PLUG-432); docs — строго `spec`, `release`. Попытка указать узел вне маршрута отклоняется `target-invalid`. При наличии `BB_THREAD_ID` отказ `permission-denied: owner-only`. В цикле правки спеки (PLUG-432, §31.9): цель `design` или `spec` — цикл продолжается, поля правки сохраняются; цель `code` — прерванный выход (`abortSpecAmend`): прежний договор восстанавливается из `previous_spec_sha` с новым `approval_id` владельца, сохраняется `spec_amend_aborted_base_sha = pre_spec_amend_sha`, `spec_amended_sha` не пишется |
| `*` | `[любой узел]` | Только Владелец (человек, без `BB_THREAD_ID`) | `resume <KEY>` при статусе `deferred` | Текущий узел (`node`) | `running` / `waiting_approval` | Возобновление работы владельцем. При наличии `BB_THREAD_ID` отказ `permission-denied: owner-only` |
| `research` | `research` | `research` (роль `researcher`) | Отчёт сдан (`status: done`) | `research` | `done` | Сохранение отчёта в базу/KB, закрытие задачи |
| `research` | `research` | `research` | Сбой / таймаут / квота / отмена исследователя | `research` | `running` (перевыпуск) / `stalled` | Перевыпуск по цепочке уровня `research`; при исчерпании — `stalled` |
| `research` | `research` | `research` | Ход завершился вопросом / без отчёта (урок 7) | `research` | `running` | Узел в работе, повторный nudge исследователю |
| `feature` | `spec_review` | Машина (предпроверка TDD Fail-First) | Договор приёмки тривиален / без падающих тестов (`acceptance_vacuous`, r34.5) | `design` | `running` | Возврат архитектору на redesign договора приёмки. Инкремент `design_check_rounds` (при ≥ `maxReviewRounds` (по умолчанию 6) → `blocked`) |
| `fix`, `simple` | `start, owner_gate` (статусы `queued`, `running`, `waiting_approval`, `deferred`) | Машина (предпроверка TDD Fail-First) | Договор приёмки тривиален / без падающих тестов (`acceptance_vacuous`, r34.5) | `owner_gate` | `waiting_approval` | Остановка перед кодом: договор приёмки на fix/simple уже полностью зелёный на базовом коммите. Инкремент `check_attempts` (при ≥ 3 → `blocked`; потолок 3, настройкой `maxReviewRounds` не меняется). `payload.gate_stage = 'pre_code'`, `payload.vacuous_contract = true`. Сброс `deferred_by`/`deferred_reason`. Запрос владельцу на обновление договора через `enqueue --acceptance` |
| `feature` | `spec_review` (`running`) | Координатор своей задачи / Владелец | `reject <KEY> --target spec --reason <причина>` (`spec_review_reject`, r34.14) | `spec` | `running` | Штатное восстановление после отказа spec-gate: устаревший вердикт `spec_review` (`spec_review_verdict`, `spec_review_blockers`) и диагностика `spec_gate_*` очищаются, сохранённое принятие спецификации отзывается, вывод готовой команды шага 2 `bb orchestrator delegate <KEY> --level spec` (исполнителя запускает координатор этой командой, §31.9 п.5, r34.15; в `strict` команда пропускается по исключению восстановления узла `spec`, §32.1 п.1, r34.16) |
| `feature`, `fix` (при принятой спеке) | `code` (`running`, `stalled`) | Координатор своей задачи / Владелец | `reject <KEY> --target spec --reason <причина>` (`code_reject` с `target=spec`, r34.14) | `spec` | `running` | Восстановление ложного или дефектного `code/running`, когда принятие спецификации недоказано: возврат в `spec`, очистка устаревшего вердикта `spec_review` (`spec_review_verdict`, `spec_review_blockers`) и `spec_gate_*`, отзыв принятия, вывод готовой команды шага 2 `bb orchestrator delegate <KEY> --level spec` (исполнителя запускает координатор этой командой, §31.9 п.5, r34.15; в `strict` команда пропускается по исключению восстановления узла `spec`, §32.1 п.1, r34.16) Если у задачи есть сданный код (настоящий `result_sha`), переход открывает цикл пост-кодовой правки спеки (§31.9, «Правка спецификации после кода», PLUG-432): запись правки в `payload` (`pre_spec_amend_sha = result_sha`), команда шага 2 — `bb orchestrator delegate <KEY> --level spec --from <pre_spec_amend_sha>` с подставленным SHA; для `fix` — `route = feature`. При статусе `blocked` или `deferred` `reject` запрещён (вывод — только `resume` владельца); при `waiting_approval` возврат — только владельцем (строки 26/28). |
| `feature`, `fix` (при принятой спеке) | `review` (`running`) | `reviewByLevel[task.level]` | Замечания (`CHANGES`/`blockers>0`) с `target:"spec"`: инкремент `code_review_rounds += 1`, раунд < `maxReviewRounds` (по умолчанию 6) | `spec` | `running` | Возврат на правку спецификации после кода (PLUG-432, `rule-85-review-changes-spec` [new]). Сброс `spec_attempts = 0`, `spec_review_rounds = 0`, `code_attempts = 0`, `check_attempts = 0`. Запись правки (§31.9, «Правка спецификации после кода»): `pre_spec_amend_sha = result_sha`, `previous_spec_sha` — прежняя принятая редакция, отзыв принятия; `result_sha` и `acceptance_sha` сохраняются. Для `fix` — `route = feature` на месте (как правило 32). Писатель спеки стартует с `--from <pre_spec_amend_sha>`. На потолке — правило 47 |
| `feature` | `design_check` (`running`) | `architect` | Замечания (`CHANGES`) с `target:"spec"`: инкремент `design_check_rounds += 1`, раунд < `maxReviewRounds` (по умолчанию 6) | `spec` | `running` | Возврат на правку спецификации после кода (PLUG-432, `rule-86-feature-design-check-changes-spec` [new]). Сброс `spec_attempts = 0`, `spec_review_rounds = 0`, `code_attempts = 0`, `check_attempts = 0`, `code_review_rounds = 0`. Запись правки (§31.9, «Правка спецификации после кода»). Писатель спеки стартует с `--from <pre_spec_amend_sha>`. На потолке — правило 54 |
| `feature`, `fix` (при принятой спеке) | `checks`, `review`, `design_check` (`running`, `stalled`) | Координатор своей задачи / Владелец | `reject <KEY> --target spec --reason <причина>` (`post_code_reject` [new]) | `spec` | `running` | Явный возврат на правку спецификации после кода (PLUG-432, `rule-87-post-code-reject-spec` [new]). Счётчики не меняются. Запись правки (§31.9, «Правка спецификации после кода»); для `fix` — `route = feature` на месте (как правило 32). Вывод готовой команды шага 2 `bb orchestrator delegate <KEY> --level spec --from <pre_spec_amend_sha>` с подставленным SHA (в JSON — `next_command`). Чужой вызывающий — отказ `permission-denied: owner-or-coordinator-only`; цель не `spec` — `target-invalid`; `fix` без принятой спеки — `target-invalid: target spec not allowed for route fix without accepted spec`; `simple` — отказ `target-invalid`; активное делегирование задачи — отказ `task-busy` с готовой командой `bb orchestrator cancel <id>`. При статусе `blocked` или `deferred` `reject` запрещён (вывод — только `resume` владельца); при `waiting_approval` возврат — только владельцем (строки 26/28) |

### 28.2 Сервис `run-queue`, лимиты и будильник узла

1. **Сервис и CLI:** Конвейер `run-queue` работает как постоянная фоновая служба внутри процесса плагина оркестратора. Команда CLI `bb orchestrator run-queue` выполняет ровно один такт проверки и продвижения очереди (`--once`, по умолчанию).
2. **Лимит параллельности (`maxActiveTasks`):** Настройка проекта `orchestrator.maxActiveTasks` (целое число, по умолчанию 1). Сервис берёт новую задачу из очереди (`queued`) только пока число задач в статусе `status = 'running'` строго меньше `maxActiveTasks`. Задачи в пассивных состояниях ожидания (`waiting_approval`, `waiting_release_note`, `pr_open`, `deferred`, `blocked`, `stalled`, `cancelled`) слот активного параллелизма не занимают. Если исполнитель в статусе `stalled` завершает работу (`done`), переход в `running` выполняется с учётом `maxActiveTasks` (при нехватке слотов задача ожидает освобождения в очереди).
3. **Конфигурация узлов (`node_policy`):** Объект конфигурации в политике проекта:
   `node_policy: { [nodeName]: { timeout_seconds: number, max_retries: number, level?: string } }`.
   Умолчания при отсутствии явной записи: `timeout_seconds = 3600`, `max_retries = 3`.
4. **Механизм эскалации архитектору при блокировке (урок 6 аудита, уточнения r34.1, Б6):**
   - **Правило со 2-го круга ревью (Б6):** начиная со второго круга (`spec_review_rounds ≥ 1` или `code_review_rounds ≥ 1`), аудитор проверяет **СТРОГО ТОЛЬКО блокеры, зафиксированные на предыдущем круге**. Запрещается предъявлять новые блокирующие замечания к частям спецификации или кода, которые не менялись со времени прошлого круга. Новые соображения оформляются исключительно как неблокирующие предложения.
   - **Авто-исполнение рекомендации архитектора при 1-й блокировке (Б6):**
     При достижении потолка на узлах `spec_review`, `review`, `checks`, `design_check` или `release` (кругов доработки — `maxReviewRounds`, по умолчанию 6; попыток `checks` и `release` — 3; PLUG-432) задача переходит в фазу разрешения тупика. Сервис `run-queue` формирует сводку разногласий в `task_queue.payload` и автоматически запрашивает разовую консультацию уровня `architect` (роль `architect`, `tools: []`):
     «Задача <KEY> заблокирована после <N> кругов замечаний/отказов (`N` — сработавший потолок). Изучи сводку разногласий в payload и дай рекомендацию: целесообразен ли возврат в code, spec, design, повтор выкладки release, смягчение договора или эскалация владельцу (отказ от фичи)».
     Консультация архитектора — это короткий служебный запрос без инструментов (`tools: []`), выполняемый в контексте задачи, и **НЕ занимает слот параллельности `maxActiveTasks`** (не задерживает продвижение активных задач в очереди).
     - **В режиме `auto` («авто»):** если это первая блокировка задачи (`payload.architect_auto_applied` не установлен) и архитектор вернул чёткую рекомендацию с указанием целевого узла из допустимого подмножества для текущего узла и маршрута:
       * при блокировке на `spec_review`: допустимы `spec`, `design` (для `feature`) либо строго `spec` (для `docs`);
       * при блокировке на `checks` или `review`: допустимы `code`, `design` (для `feature`) либо строго `code` (для `fix`, `simple`);
       * при блокировке на `design_check`: допустимы `code`, `design`;
       * при блокировке на `release`: допустимы `release` (повтор публикации), `code`, `design` (для `feature`), строго `release`, `code` (для `fix`, `simple`), строго `release`, `spec` (для `docs`).
       Если архитектор указал цель вне допустимого подмножества узла и маршрута (например, `target: release` при сбое проверок на `checks`, либо `target: design` на маршруте `fix`), рекомендация считается **неприменимой**, авто-исполнение отклоняется, и задача штатно переводится в статус `blocked` с эскалацией владельцу.
       При валидной допустимой цели рекомендация **автоматически исполняется ровно один раз кодом конвейера**:
       - задача переводится в целевой узел со статусом `running`;
       - сбрасываются счётчики последующих этапов от целевого узла строго по правилам `resume` матрицы §28.1: при `target: release` сбрасывается `release_attempts = 0`; при `target: code` сбрасываются `code_attempts = 0`, `check_attempts = 0`, `code_review_rounds = 0`, `design_check_rounds = 0`, `release_attempts = 0`; при `target: spec` сбрасываются `spec_attempts = 0`, `spec_review_rounds = 0`, `code_attempts = 0`, `check_attempts = 0`, `code_review_rounds = 0`, `design_check_rounds = 0`, `release_attempts = 0`; при `target: design` сбрасываются все 7 счётчиков (`design_check_rounds = 0`, `spec_attempts = 0`, `spec_review_rounds = 0`, `code_attempts = 0`, `check_attempts = 0`, `code_review_rounds = 0`, `release_attempts = 0`);
       - в `task_queue.payload` фиксируется флаг `architect_auto_applied = true` и текст рекомендации.
     - **В режиме `manual` («сам»), либо при 2-м тупике (если `payload.architect_auto_applied === true`), либо при отсутствии применимой рекомендации архитектора:** задача переводится в статус `blocked`, эскалируется владельцу (`task.blocked`) со сводкой в `task_queue.payload`, и дальнейшее продвижение разрешается исключительно владельцем через команду `bb orchestrator resume <KEY> [--target ...]`, кнопки UI (Б2) либо `bb orchestrator defer <KEY>`.

5. **Будильник узла (`node_alarm_at`):**
   - Будильник узла взводится **ТОЛЬКО на активных рабочих узлах**: `design`, `spec`, `spec_review`, `code`, `checks`, `review`, `design_check`, `release`, `research`.
   - Пассивные состояния ожидания (`owner_gate`, `waiting_release_note`, `pr_open`, `deferred`, `blocked`, `done`, `stalled`, `cancelled`) будильник **НЕ взводят** (задача вправе ждать решения человека или слияния PR).
   - **Лимит выполнения при живом исполнителе:** если тред исполнителя находится в активном выполнении хода (`thread.status === 'running'`), будильник не переводит задачу в `stalled` до истечения предельного лимита времени выполнения хода (по умолчанию 3× `timeout_seconds`, т.е. 3 часа) либо срабатывания сторожа зависаний §5 (отсутствие активности дольше `firstResponseSeconds`). По истечении предельного времени тред останавливается и задача переводится в `stalled`.
   - **Сброс будильника:** Сбрасывается и пересчитывается **СТРОГО** при получении доказательства, относящегося **непосредственно к этой задаче и текущему узлу**:
     1) Новый коммит в ветке задачи `<branch>` (хранимой в `task_queue.branch`) от исполнителя узла;
     2) Запись вердикта ревью для коммита этой задачи;
     3) Успешный переход задачи в следующий узел.
   - Фоновые такты сервиса `run-queue`, действия над другими задачами (`enqueue`/`transition` других задач) и сообщения тредов без артефактов **НЕ СБРАСЫВАЮТ** будильник узла!
   - При срабатывании будильника: первое срабатывание — повторный пинг исполнителя узла; второе срабатывание (2× timeout) — перевод задачи в статус `stalled` и оповещение координатора/владельца.
   - Сторож координатора (§5.6) будит координатора только тогда, когда задача перешла в статус `blocked`, `stalled` или `waiting_release_note`, требующий вмешательства. В штатном режиме исполнения координатор остаётся в покое.

## 29. Ревизия 34: режимы одобрения (`approvalMode`)

Режим подтверждения перехода задаётся полем `confirmation_mode` в таблице `task_queue` (`CHECK(confirmation_mode IN ('auto', 'manual'))`).

1. **Режимы:**
   - **`auto` («авто»):** Полная автономность конвейера. Конвейер работает непрерывно до полного завершения задачи (`done`) без пауз на человека. Переходы между узлами происходят автоматически по доказательствам машинного конвейера (сдача спеки → ревью спеки → при `OK` сразу переход к коду и раздаче исполнителю с `--from <spec_sha>` для feature или `--from <acceptance_sha>` для fix/simple → проверки `checks` → ревью кода → `design_check` → выкладка `release` → `done`).
   - **`manual` (режим «сам», решение владельца 15.11, Б1):** Владелец одобряет ТОЛЬКО спецификацию/договор и выкладку на всех маршрутах. Шлюз владельца `owner_gate` активируется:
     - на маршруте `feature`: дважды — после `spec_review` (согласование спеки перед кодом, `payload.gate_stage = 'pre_code'`) и после `design_check` (перед выкладкой `release`, `payload.gate_stage = 'pre_release'`);
     - на маршрутах `fix` и `simple`: дважды — при `start` (проверка договора перед кодом, `payload.gate_stage = 'pre_code'`) и после `review` (перед выкладкой `release`, `payload.gate_stage = 'pre_release'`);
     - на маршруте `docs`: один раз — после `spec_review` (перед выкладкой документации `release`, `payload.gate_stage = 'pre_release'`).
     При входе в `owner_gate` задача получает статус `waiting_approval` и отметку этапа в `payload.gate_stage` (`'pre_code'` либо `'pre_release'`). Владелец получает уведомление:
     - на шлюзе перед кодом (`gate_stage: 'pre_code'`): ссылка на договор приёмки (`acceptance_sha`), коммит спецификации (`spec_sha` для `feature`), маршрут и уровень;
     - на шлюзе перед выкладкой (`gate_stage: 'pre_release'`): проверяемый коммит готового результата (`result_sha` для маршрутов с кодом, либо `spec_sha` для `docs`), ссылка на неизменяемый договор приёмки (`acceptance_sha`), краткая сводка диффа и пройденных проверок/ревью.
     Переход в `code` (при `pre_code`) или в `release` (при `pre_release`) разрешается ТОЛЬКО решением владельца.

2. **Интерфейс: единый компактный селектор роли и режима одобрения (решение владельца 20.11, меню роли):**
   - **Компактный элемент в строке поля ввода:** Вместо раздельных элементов «подпись Роль + список + тумблер» плагин занимает в строке поля ввода ровно один компактный элемент — кнопку-меню. Подпись «Роль» отсутствует, ширина элемента не превышает стандартный размер селектора роли. На кнопке отображается название текущей роли и значок режима одобрения (`✅` для авто, `👤` для ручного режима), если режим применим.
   - **Составное выпадающее меню:** По нажатию на кнопку открывается меню, состоящее из двух независимых секций:
     1) **«Роль»:** список доступных ролей треда, галочкой отмечена активная роль;
     2) **Разделитель и секция «Одобрение»:** пункты `✅ Авто` и `👤 Сам`, галочкой отмечен текущий режим подтверждения.
     Выбор в одной части не сбрасывает режим в другой, и наоборот.
   - **Условия отображения режима одобрения:** Секция «Одобрение» в меню и значок режима (`✅`/`👤`) на кнопке отображаются ТОЛЬКО при включённом графе задач (`workGraph` в режиме `shadow` или `strict`, не `off`) и ТОЛЬКО у тредов с ролью `orchestrator` или `executor`. Для роли `auditor`, `researcher`, `none` либо при выключенном графе (`workGraph: off`) секция одобрения отсутствует и значок на кнопке не показывается (чтобы не вводить в заблуждение недействующей кнопкой).
   - **Доступность и реализация:** Меню строится на базе готового компонента меню BB UI (без самописных выпадающих списков с нуля), поддерживает открытие и навигацию на мобильных экранах (360–430px) и с клавиатуры.
   - **Область действия переключения режима:**
     * в окне чата конкретной задачи (тред исполнителя с привязанной задачей `<KEY>`): переключает `confirmation_mode` **ТОЛЬКО этой конкретной задачи** в `task_queue` (`UPDATE task_queue SET confirmation_mode = ? WHERE task_key = ?`) и **НЕ затрагивает** проектную настройку;
     * в окне чата координатора (`orchestrator`): обновляет проектную настройку `orchestrator.approvalMode` (действует как значение по умолчанию для всех вновь создаваемых задач).
   - **Кнопки действий владельца в UI:** Каждое действие владельца представлено нативной интерактивной кнопкой в карточке задачи, панели очереди задач и в карточке запроса подтверждения `PluginInteractionRequest`:
     - `[ Одобрить ]` — переход к написанию кода либо к выкладке (`bb orchestrator approve <KEY>`);
     - `[ Вернуть ]` — вызов модального окна выбора целевого узла возврата (`spec`, `design`, `code`) и ввода причины (`bb orchestrator reject <KEY>`);
     - `[ Отложить ]` — модальное окно ввода причины (`bb orchestrator defer <KEY> --reason ...`);
     - `[ Возобновить ]` — модальное окно выбора целевого узла при блокировке (`bb orchestrator resume <KEY> --target ...`);
     - `[ Снять с очереди ]` — подтверждение отмены (`bb orchestrator dequeue <KEY>`).
   - Кнопки отправляют RPC с категорией `kind: 'client'`, исключая необходимость ручной работы в терминале при штатном взаимодействии.

3. **Старшинство настроек и разрешение режима:**
   1) При постановке человеком (`enqueue` без `BB_THREAD_ID`): явный флаг `--mode auto|manual`, либо переключение в меню роли владельца в UI окна чата;
   2) Если владелец явно установил проектную настройку `orchestrator.approvalMode` (`auto` или `manual`, §18.7), она применяется ко всем задачам проекта (и при постановке агентом, и при постановке человеком без явного флага);
   3) Если настройка `orchestrator.approvalMode` не задана явно (значение по умолчанию `null`):
      - при постановке человеком без флага: по умолчанию `manual` для `feature`, `auto` для `fix`, `simple`, `docs`, `research`;
      - при постановке агентом (`enqueue` с `BB_THREAD_ID`, где флаг `--mode` запрещён правилом owner-only): режим вычисляется автоматически по маршруту — `manual` для `feature`, и `auto` для облегчённых маршрутов `fix`, `simple`, `docs`, `research` (сохраняя автономность конвейера Б3 с обязательным машинным контролем соблюдения рамок маршрута при сдаче кода по §31.7).
   При постановке задачи команда `bb orchestrator enqueue` вычисляет значение `confirmation_mode` строго по правилам разрешения 1–3 и явно записывает вычисленное значение в колонку `task_queue.confirmation_mode`. Значение `DEFAULT 'manual'` в схеме SQLite (§27.1) служит лишь защитным фолбэком на случай прямых/неполных вставок и не подавляет маршрутный дефолт `auto`.

4. **Единое строгое правило «только владелец» (согласованно с §23 п.3, PLUG-360):**
   - Любой вызов команд управления очередью и критических настроек, требующих человеческого решения:
     - `bb orchestrator approve <KEY> [--comment <текст>]`
     - `bb orchestrator defer <KEY> --reason <причина>`
     - `bb orchestrator dequeue <KEY> [--reason <причина>]`
     - передача параметра `--acceptance` в `bb orchestrator enqueue`
     - `bb orchestrator resume <KEY>` (при статусе `blocked` или `deferred`)
     - `bb orchestrator reject <KEY>` (на узле `owner_gate`)
     - передача флага `--mode` в `bb orchestrator enqueue`
     выполненный при наличии переменной окружения `BB_THREAD_ID` (независимо от объявленной роли в треде: `orchestrator`, `helper`, `executor`, `auditor`, `researcher`, `architect`, `release-auditor` или при отсутствии роли), **СТРОГО ОТКЛОНЯЕТСЯ** кодом плагина с ошибкой `permission-denied: owner-only (команды управления очередью и подтверждениями разрешены исключительно владельцу)`.
   - **Выбор режима в меню из окна треда разрешён:** селектор роли и режима одобрения расположен в поле ввода внутри треда. Вызов RPC из меню (`setProjectApprovalMode`, `setTaskConfirmationMode`) выполняется от имени интерфейса владельца и разрешён; команды смены режимов и одобрения отсутствуют в наборе инструментов агентов, поэтому агент не может вызвать их через схемы инструментов.
   - Честная фиксация границы платформы (строго по аналогии с §23.3, PLUG-360):
     В локальной однопользовательской ОС субпроцессы агентов работают под той же учётной записью пользователя ОС, поэтому агент технически может попытаться вызвать команду CLI напрямую (`env -u BB_THREAD_ID bb orchestrator approve ...` или `bb plugin config orchestrator set ...`). При `settings.onChange` платформа BB не передаёт идентификатор треда и не различает инициатора (терминал, агент, UI).
     Поэтому защита критических настроек строится на совокупности мер:
     1) Команды управления очередью и смены режимов (`approve`, `defer`, `setProjectApprovalMode`) отсутствуют в наборе инструментов этих ролей (у ролей `executor`, `auditor`, `researcher`, `architect` нет этих инструментов в схемах `tools: []`, а также они не предоставляются координатору: координатор не одобряет задачи и не меняет глобальный режим за владельца — слово владельца 18.11);
     2) Проверка контекста процессов: отказ CLI-команд при наличии `BB_THREAD_ID` в переменных окружения;
     3) Карточка уведомления (`PluginInteractionRequest`) используется исключительно как форма отображения и принятия решений для владельца; программные ответы агентов игнорируются плагином;
     4) Машинная запись и карточка владельцу (PLUG-360): плагин считает «своей» только смену, пришедшую из его собственного интерактивного меню (перед записью настройки меню выставляет короткоживущую метку/токен намерения); любая другая смена критических настроек (`workGraph`, `workGraphProjects`, `approvalMode`) фиксируется машинным событием в таблице `events` (`kind = 'setting.changed'`, данные события `{ setting, oldValue, newValue, timestamp, source: 'outside_menu' }`) и записью в журнале `command_runs` (`source = 'setting.change'`, `name = 'setting:<setting>'`, `stdin` с `{ event: 'setting.changed', setting, oldValue, newValue, timestamp, source: 'outside_menu' }`), и при наличии живого (неархивного, неудалённого) треда-адресата ([orchestrator §35.7](orchestrator.md#357-адресная-маршрутизация-checkout-notice-и-resolvealertthreadid-plug-457-r3430-adr-0051); без живого адресата запись события сохраняется всегда, а показ карточки пропускается с предупреждением в журнале) немедленно создаёт интерактивную карточку владельцу `PluginInteractionRequest` с двумя кнопками: «Оставить» и «Вернуть прежнее значение». Никаких команд в терминале для владельца не требуется.

5. **Защита от занижения маршрута без ломки автономности (Б3):**
   - Задачи `fix`, `simple`, `docs`, поставленные агентом (получающие режим `auto` по умолчанию маршрута или из `orchestrator.approvalMode`), выполняются полностью автономно до завершения задачи (`done`) без блокирующей ручной паузы на старте (сохраняя принцип «поставил задачу, конвейер работает до сдачи/релиза»).
   - Защита обеспечивается **машинной проверкой соблюдения границ маршрута при сдаче кода (§31.7, Б3, r34.2)**: если исполнитель на маршруте `fix` или `simple` затронул спецификации (пути `orchestrator.routeLimits.specPaths`), миграции/схемы БД (`migrationPaths`), публичные интерфейсы/CLI (`apiPaths`) или превысил лимиты нетто-диффа без тестов (`maxFiles`, `maxLines`, по умолчанию >3 файлов, >150 строк), сдача кода автоматически бракуется машиной, и задача переводится на маршрут `feature` в узел `design` (перепроектирование архитектором), исключая незаметное протаскивание архитектурных правок под видом простых задач.

### 29.9 Смена маршрута на месте: `reroute` (PLUG-426)

Случай PLUG-414: задача встала как `fix` без договора, гейт §31.9 законно отказал, а сменить маршрут мог только владелец (`dequeue` + `enqueue`). `reroute` меняет маршрут на более строгий одной записью SQLite, без разрушающих операций. Правило §29 п.4 (`dequeue`, `enqueue`, `approve`, `--acceptance`, `--mode` — только владелец) и строка `dequeue` §28.1 не меняются.

1. **Вход:** `bb orchestrator reroute <KEY> --route feature --reason "<текст>" [--json]` и RPC `reroute` с тем же обработчиком (`taskKey`, `route`, `reason`, `callerThreadId`; у CLI `callerThreadId` = `BB_THREAD_ID`). Инструментом агента не выдаётся; навык `orchestrator-coordinator` получает строку о команде. До транзакции: пустой `--reason` → `reason-required`, нет записи `task_queue` → `task-not-found`, режим проекта `off` → `graph-disabled`.
2. **Условия** — по порядку, в одной транзакции `BEGIN IMMEDIATE`; первое невыполненное даёт код отказа:
   - а) у `callerThreadId` есть строка `thread_roles` с `role = 'orchestrator'` (запасной критерий §3 без строки `thread_roles`, роль в промпте и вызов без `BB_THREAD_ID` не в счёт, §13.2) → `not-coordinator`;
   - б) `task_queue.coordinator_thread_id = callerThreadId` → `foreign-coordinator`;
   - в) `task_queue.confirmation_mode = 'auto'` → `manual-mode`;
   - г) текущий `route IN ('fix', 'simple')`, целевой — только `feature` (маршрут только строже: гейты добавляются, не снимаются) → `route-not-allowed`;
   - д) **раздачи на узле `code` не было** по всей истории ключа (включая заходы до прошлых `dequeue`): нет строки `delegations` по `task_key` с `level IN ('complex', 'high', 'medium', 'simple')` в любом статусе (в том числе `cancelled`, `failed`, `reissued`) и нет записи `task_transitions` с `to_node = 'code'` → `code-dispatched`. Раздачи уровней `spec`, `research`, `architect` и ревью не считаются;
   - е) по `task_key` нет строк `releases` в любом статусе и записей `task_transitions` с `to_status = 'pr_open'` → `released`;
   - ж) нет строки `delegations` по `task_key` в статусе `dispatching` или `running` → `task-busy` (координатор сначала делает обычный `cancel`, §6);
   - з) в `strict`: `node = 'start'` и `status IN ('queued', 'stalled')`; в `shadow`: `status NOT IN ('done', 'cancelled')` → `not-at-start`. Задачу в `blocked`/`deferred` возвращает только владелец (§29 п.4).

   Отказ: `permission-denied: owner-only (§29.9: <код>)`; задача, `task_transitions` и уведомления не меняются.
3. **Действие — только SQLite**, CAS по прочитанному в той же транзакции (§27.1 п.2): `UPDATE task_queue SET route = 'feature', updated_at = :now` (в `strict` ещё `status = 'queued'`) `WHERE task_key = :k AND route = :route AND node = :node AND status = :status AND created_at = :createdAt`. `branch`, `level`, `created_at`, `confirmation_mode`, артефакты, счётчики и `payload` не меняются; в `shadow` узел и статус не трогаются (зеркало идёт за фактом, §32.5). Изменено 0 строк — откат и отказ по перечитанному состоянию (второй параллельный `reroute` получает `route-not-allowed`).
4. **Без внешних действий:** команда не вызывает Git (`cmdRunner`), `threads.stop`, `prProvider`, `origin` и `run-queue`. Дальше задачу ведёт `run-queue` по §28 штатным путём `feature` в `auto`: `start → design → spec → spec_review → code` с гейтом §31.9.
5. **Журнал:** в той же транзакции строка `task_transitions`: `from_node = to_node = node`, `from_status`/`to_status` — фактические, `actor = 'coordinator:auto'`, `reason = 'coordinator-auto:reroute:<fix|simple>→feature:<причина>'`, `payload` = `{event: "coordinator_auto", command: "reroute", from_route, to_route, caller_thread_id}`. После фиксации — одна строка владельцу без кнопок (не `PluginInteractionRequest`): «PLUG-414: маршрут fix → feature, координатор (§29.9): <причина>». Сбой доставки пишется в лог и действие не откатывает.
6. **Приёмка** (настоящие CLI и RPC, §19.7): успех в `strict` (`start/queued`, `route = 'feature'`) и в `shadow` (узел и статус прежние); каждый код отказа п.1–п.2 — отдельным тестом без изменений задачи, журнала и уведомлений; повтор на `feature` → `route-not-allowed`; из двух параллельных `reroute` проходит ровно один; подставные `cmdRunner`, `threads.stop`, `prProvider` — 0 вызовов; после `reroute` PLUG-414 проходит гейт §31.9 штатным путём `feature` без владельца.

## 30. Ревизия 34: роль и уровень `architect`

Слово владельца 18.11: сильная модель проектного уровня (например, Opus 5.5 / Gemini 3.8 Pro) проектирует на старте и валидирует в конце; оркестратор ведёт операционную работу.

1. **Роль `architect`:** встроенная (`LevelRole`: `executor`, `auditor`, `researcher`, `architect`). Текст роли (en/ru, ≤ 2500): «Ты — архитектор. Проектируешь на старте и перепроверяешь в конце: архитектура решения, спека верхнего уровня, договор приёмки (§31), а также проводишь разовые консультации при эскалациях и блокировках задач (§28.2 п.4). Код не пишешь, файлы не коммитишь, работу не раздаёшь, не выкладываешь, помощников не зовёшь. Итог — текстом: решения и договор приёмки (узел `design`), вердикт по архитектуре и договору (узел `design_check`; последней строкой JSON `{"verdict":"OK"|"CHANGES","blockers":N,"target":"code"|"design"}`), либо рекомендация владельцу при эскалации». Инструментов изменения кода и раздачи у архитектора нет (`tools: []`).
2. **Уровень `architect` в политике:** `role: "architect"`. Цепочка маршрутов задаётся владельцем в локальной политике (например, `architect-primary` → `architect-fallback`).
3. **Узлы архитектора:**
   - `design` (до кода, маршрут `feature`): архитектор получает задачу и контекст, возвращает архитектурное решение и текст договора приёмки (§31);
   - `design_check` (перед выкладкой): архитектор проверяет готовый результат против архитектуры и покрытия договора приёмки; вердикт — строгий JSON `{"verdict":"OK"|"CHANGES","blockers":N,"target":"code"|"design"}`.
4. **Пропуск для простых задач:** маршруты `fix`, `docs`, `simple`, `research` пропускают узлы `design` и `design_check` (сильная модель не расходуется на механические правки).

## 31. Ревизия 34: договор приёмки до кода и машинные проверки (`checks`)

Урок аудита: PLUG-293 — критерий «готово» плавал, спека росла под код (17 отказов аудита). Договор приёмки пишется **до кода** на узле `design` архитектором (§30); на маршрутах без `design` (`fix`, `simple`) — задаётся параметром `--acceptance <файл|текст>` при постановке задачи `enqueue`, либо формируется из настроенных команд проверок проекта `checks.commands`. Если при постановке `fix`/`simple` не переданы ни `--acceptance`, ни `checks.commands`, постановка задачи отклоняется с ошибкой `acceptance-missing: укажи --acceptance или настрой checks.commands проекта`.

1. **Состав договора:** список проверяемых пунктов; у каждого — явная команда верификации (тесты проекта, вызовы CLI) и ожидаемый результат.
2. **Фиксация коммитом (`acceptance_sha`) и изоляция:**
   - Имя функциональной ветки задачи фиксируется при постановке в очередь `enqueue` в колонке `task_queue.branch` (`bb/<KEY>-<slug>`, §27.1; для `research` — `NULL`). При старте задачи сервис `run-queue` создаёт эту ветку от `origin/<mergeBaseBranch>` (если ветка уже существует чистой — переиспользует её; если содержит сторонние коммиты — `stalled: branch-exists`).
   - На узле `design` архитектор возвращает текст договора приёмки. Внутренний процесс плагина через git plumbing (`git hash-object`, `git mktree`, `git commit-tree`) напрямую создаёт коммит с файлом `${acceptanceDir}/<KEY>.md` (по умолчанию `docs/specs/acceptance/<KEY>.md`, либо проектный каталог `acceptanceDir`, §31.9) в функциональной ветке `task_queue.branch` под автором из git-конфига репозитория (`user.name`/`user.email`) без создания рабочих копий и без срабатывания агентских pre-commit хуков. SHA этого коммита сохраняется в `task_queue.acceptance_sha`.
   - На маршрутах `fix` и `simple` сервис плагина аналогично коммитит договор при старте задачи (`start`) из сохранённого `task_queue.payload.acceptance_text` (или из `checks.commands`) до запуска узла `code`. Значение `spec_sha = NULL`.
   - На маршруте `docs` узел `spec` раздаётся непосредственно от ветки задачи (договор приёмки не используется, `acceptance_sha = NULL`).
   - На маршруте `feature` узел `spec` раздаётся строго с параметром `from: <acceptance_sha>`. Проверка сдачи узла `spec` верифицирует, что файл договора приёмки `${acceptanceDir}/<KEY>.md` не изменён (`git diff acceptance_sha..HEAD -- ${acceptanceDir}/<KEY>.md` пуст). Писатель спек коммитит документацию поверх договора (`spec_sha`).
   - Раздача узла `code`:
     - Для маршрута `feature`: раздаётся строго с параметром `from: <spec_sha>`. Изолированная копия исполнителя гарантированно содержит и неизменяемый договор приёмки (в истории коммитов), и утверждённую спецификацию.
     - Для маршрутов `fix` и `simple`: раздаётся строго с параметром `from: <acceptance_sha>`. Изолированная копия исполнителя содержит неизменяемый договор приёмки в ветке задачи.
   - Защита от подмены договора (§31.5): при завершении захода исполнителя кода плагин проверяет `git diff <acceptance_sha>..<result_sha> -- ${acceptanceDir}/<KEY>.md`. Любая модификация договора исполнителем приводит к отклонению захода: `acceptance-contract-tampered: исполнитель изменил договор приёмки`.
3. **Безопасность выполнения на машинном узле `checks` (только `workGraph: "strict"` / `run-queue`, r34.29, `PLUG-466`):**
   - **Область действия:** правила настоящего пункта и встроенный список `DEFAULT_ALLOWED_RUNNERS` (`src/workgraph.ts`) применяются **исключительно** машинным узлом `checks` движка `run-queue` в режиме `workGraph: "strict"`. В штатном конвейере `shadow` / `off` исполнители и выкладка запускают тесты обычными командами проекта (`npm test`, `node --test`, `pytest`, `release.checks`) без ограничений `DEFAULT_ALLOWED_RUNNERS`.
   - Команды проверок запускаются в изолированной рабочей копии задачи текущего захода исполнителя `wt/<KEY>-<round>` (сокращённо `wt/<KEY>`).
   - Машина считывает договор строго из коммита `acceptance_sha`: `git show <acceptance_sha>:${acceptanceDir}/<KEY>.md` (с учётом настроенного каталога приёмки `acceptanceDir`).
   - В целях предотвращения выполнения непроверенного кода (§23) машина запускает ТОЛЬКО:
     1) Команды проверок проекта из настройки `checks.commands` / `testCommand`, предварительно одобренные владельцем по §23;
     2) Команды верификации договора приёмки, если соблюдено хотя бы одно условие:
        - задача находится в режиме `manual` и договор был подтверждён владельцем на шлюзе `owner_gate` (коммит `acceptance_sha`);
        - либо команда соответствует встроенному списку `DEFAULT_ALLOWED_RUNNERS` в `src/workgraph.ts` (`["npm test", "npm run test", "npm run test:*", "npm run lint", "pytest", "cargo test", "go test ./..."]`; поля `checks.allowedRunners` в `policy` не существует).
   - **Правила передачи аргументов и запуск:**
     - Запуск команд раннеров производится строго массивом аргументов (`shell: false`).
     - Команда обязана начинаться с разрешённого префикса из `DEFAULT_ALLOWED_RUNNERS`.
     - Дополнительные аргументы допускаются ТОЛЬКО для фильтрации и параметров тестов (например, `-k <паттерн>`, `-v`, `--filter <имя>`, `--bail`, `--ci`, `--coverage`, `pytest -k ...`, `cargo test -- <имя_теста>`).
     - Любые флаги, допускающие запуск произвольного исполняемого файла или кода (например, `go test -exec ...`, `--import ...`, `-o ...`, `--pdb`, `--run-command`), любые утилиты скачивания и произвольного выполнения пакетов (`npx`, `npm exec`, `npm x`, `npm init`, `npm install`, `npm i`, `go run`, `go install`, `go get`, `cargo install`) и любые шелл-метасимволы (`&&`, `||`, `;`, `|`, `$()`, backticks) СТРОГО ЗАПРЕЩЕНЫ и отклоняются с ошибкой `checks-refused: forbidden-command` или `checks-refused: forbidden-flag`.
   - Произвольные неавторизованные команды отклоняются, переводя узел `checks` в исход «не запускалось» (`not_run`).
   - Честная фиксация границы безопасности на узле `checks` (по аналогии с §23.3, обновлено в r34.5 / ADR-0037, §34.3): запуск раннера (`npm test`, `pytest`, `cargo test`, `go test`) неизбежно исполняет код тестов и конфигурации из рабочего дерева (`package.json`, `conftest.py`, `build.rs`). Белый список раннеров отсекает произвольный шелл и скачивание внешних утилит (`curl|bash`, `npx`, `go run`). Для защиты хоста узел `checks`: (1) запускается в изолированной копии текущего захода задачи (`wt/<KEY>-<round>`, сокращённо `wt/<KEY>`); (2) формирует окружение строго по белому списку разрешённых системных переменных `checks.allowedEnvVars` (по умолчанию: `PATH`, `HOME`, `USER`, `LOGNAME`, `LANG`, `LC_ALL`, `LC_CTYPE`, `SHELL`, `TERM`, `TMPDIR`, `NODE_ENV`, `CI`; в `checks.extraEnvVars` переменные со словами `KEY`, `TOKEN`, `SECRET`, `PASSWORD`, `CREDENTIAL` строго запрещены); (3) ограничен настраиваемым тайм-аутом `checks.timeout_seconds` (по умолч. 600 с / 10 мин, диапазон 30…3600 с) с завершением по `SIGKILL`.
   - Если проверки упали (`exit ≠ 0`): задача возвращается исполнителю в узел `code` с выводом ошибки без траты токенов ревьюера. Ревьюер подключается только к зелёному коду.
4. **Закон трёх исходов каждого пункта:** «прошло», «упало», «не запускалось». «Не запускалось» не считается проходом («неизвестное — не ноль»). Пустой договор или все пункты «не запускалось» — проверка не пройдена.
5. **Защита и изменение договора приёмки:**
- Для маршрута `feature`: текст договора приёмки `${acceptanceDir}/<KEY>.md` (по умолчанию `docs/specs/acceptance/<KEY>.md`, либо проектный каталог `acceptanceDir`, §31.9) формируется и изменяется **исключительно архитектором** на узле `design` (при начальном проектировании, автоматическом возврате на redesign с узла `design_check` при замечаниях архитектора, либо по решению владельца через `reject --target design` / `resume --target design`).
- Для маршрутов `fix` и `simple`: начальный договор задаётся владельцем параметром `--acceptance <файл|текст>` при `enqueue` либо формируется из `checks.commands`. Если владелец на шлюзе `owner_gate` при `gate_stage = 'pre_code'` отклоняет договор (`reject --reason "<причина>"` строго без `--target`), задача переходит в статус `deferred`. Для изменения договора на `fix`/`simple` владелец вызывает команду обновления договора задачи `bb orchestrator enqueue <KEY> --acceptance <файл|текст>` (при нахождении задачи в статусе `waiting_approval` или `deferred` на узле `owner_gate` при `gate_stage = 'pre_code'`), либо снимает задачу с очереди командой `bb orchestrator dequeue <KEY>` и ставит её заново с новым договором через `bb orchestrator enqueue <KEY> --acceptance <файл|текст> [--force-reset-branch]`. Передача параметра `--acceptance` разрешена исключительно владельцу (при наличии `BB_THREAD_ID` отказ `permission-denied: owner-only`). Попытка вызвать `enqueue --acceptance` на шлюзе выкладки (`gate_stage = 'pre_release'`) отклоняется с ошибкой `acceptance-contract-immutable: cannot update acceptance contract at pre_release gate; return task to design/spec or dequeue`. При получении обновлённого договора процесс плагина через git plumbing коммитит обновлённый файл `${acceptanceDir}/<KEY>.md` в ветку задачи под автором из git-конфига репозитория, обновляет `acceptance_sha = <new_sha>` и оставляет/переводит задачу в статус `waiting_approval` на узле `owner_gate` для проверки и одобрения владельцем. Прямая ручная правка файлов в ветке в обход процесса плагина запрещена. (Для маршрута `feature` изменение договора приёмки через `enqueue --acceptance` запрещено: договор проектируется и изменяется исключительно архитектором на узле `design` через `reject --target design`).
- Писателю спеки на узле `spec` и исполнителю кода на узле `code` любая модификация или удаление договора приёмки СТРОГО ЗАПРЕЩЕНЫ и приводят к отказу захода (`spec-refused: acceptance-contract-modified` на спеке, `acceptance-contract-tampered` на коде) без смены узла, с инкрементом счётчика попыток этапа (при ≥ 3 → `blocked`).
6. **Машинная сверка спецификации перед ревью (Б7, r34.2):**
   До передачи коммита спецификации на узел `spec_review` плагин запускает автоматическую проверку спецификации против базового состояния кодовой базы (`origin/<mergeBaseBranch>`):
   1) Сверка спецификаций строго по дельте: проверка ссылок на кодовую базу анализирует ТОЛЬКО ДОБАВЛЕННЫЕ СТРОКИ коммита спецификации (`git diff -U0 $baseSha..$specSha -- docs/`, строки, начинающиеся с `+`, кроме `+++`). Предсуществующий текст спецификаций повторно не валидируется. Все непомеченные сущности в добавленных строках обязаны физически существовать на базовом коммите `$baseSha`.
   2) Сверка путей файлов: все пути к файлам репозитория, упоминаемые в добавленных строках спецификации (вне явного раздела новых сущностей `## Новые сущности / New Entities` или явных пометок `[new]`), обязаны физически существовать в дереве проекта на базовом коммите.
   3) Сверка символов и сущностей: для существующих файлов упоминаемые в добавленных строках имена функций, классов, методов, констант и типов обязаны физически присутствовать в тексте названного файла на базовом коммите (проверка прямым текстовым поиском подстроки/идентификатора в содержимом файла, без привязки к языку программирования, AST и package.json).
   4) Явная пометка нового: новые файлы, функции, классы, методы, константы и типы, которые предстоит создать в коде задачи, автор спецификации обязан явно пометить в тексте спеки: отдельным разделом `## Новые сущности / New Entities`, либо явной пометкой `[new]` у имени. Все сущности и пути в добавленных строках, НЕ помеченные как новые, подлежат обязательной сверке на физическое существование в кодовой базе базового коммита. Проверка непомеченных команд отдельно не производится (так как привязка к `package.json` и AST исключена); если упоминаемая функциональность привязана к исходному коду, она проверяется в нём текстовым поиском как символ.
   5) Универсальность проверки и закон трёх исходов (§31.4):
      - проверка полностью универсальна и не зависит от языка реализации проекта;
      - если проверка не смогла запуститься или завершилась системным сбоем (нет git, ошибка доступа, таймаут, сбой окружения) — фиксируется исход «не запускалось», что по §31.4 НЕ считается проходом («неизвестное — не ноль»), и сдача не допускается к ревью до устранения причины сбоя проверки;
      - если спецификация ссылается на непомеченные несуществующие файлы или символы: сдача отклоняется machine-side с ошибкой `spec-refused: invalid-codebase-reference` с возвратом писателю спек перечня некорректных ссылок до траты токенов аудитора (инкремент `spec_attempts`, при ≥ 3 → `blocked`).
   **Правило универсальности (слово владельца 18.11, Б7):** исполнитель оркестратора на узлах спецификации (`spec`) и написания кода (`code`) всегда читает из git и коммитит в git. Никакой «сдачи текстом» для кода и спецификаций в оркестраторе нет. Если провайдер не имеет нативных пишущих инструментов, адаптер записи и коммита реализуется внутри его собственного плагина провайдера. (Исключения: архитектор на узлах `design` и `design_check` сдаёт структурированный текст/JSON без коммита файлов по §30; исследователь на узле `research` сдаёт отчёт в базу/KB по §21).
7. **Машинная проверка соблюдения границ маршрута при сдаче кода (Б3, r34.2):**
   При сдаче кода на маршрутах `fix` и `simple` сервис `run-queue` выполняет автоматическую верификацию диффа `acceptance_sha..result_sha`:
   1) Запрет изменения спецификаций: ни один файл в путях спецификаций проекта не должен быть затронут (настройка проекта `orchestrator.routeLimits.specPaths`, по умолчанию: `["docs/specs/**", "docs/adr/**"]`, диалект glob-шаблонов §18.5). Сам контракт приёмки задачи (распознаваемый вспомогательной проверкой `isAcceptanceContractPath(filePath, acceptanceDir?)`: канонический путь `docs/specs/acceptance/`, альтернативный `.bb/acceptance/`, либо переданный проектный `acceptanceDir`) исключается из проверки защищённых путей спецификаций и не вызывает ложного срабатывания нарушения маршрута;
   2) Запрет изменения миграций и схем БД: ни один файл в путях миграций и схем БД не должен быть затронут (настройка проекта `orchestrator.routeLimits.migrationPaths`, по умолчанию: `["migrations/**", "schema.sql", "**/*.sql"]`, диалект glob-шаблонов §18.5);
   3) Запрет изменения публичных интерфейсов: публично экспортируемые команды CLI и API не должны быть модифицированы (настройка проекта `orchestrator.routeLimits.apiPaths`, по умолчанию: `["src/api/**", "src/cli/**"]`, диалект glob-шаблонов §18.5);
   4) Порог объёма изменений: суммарный diff не превышает лимитов проекта (настройки `orchestrator.routeLimits.maxFiles` — по умолчанию 3 изменённых файла, `orchestrator.routeLimits.maxLines` — по умолчанию 150 добавленных/удалённых строк кода).
      **Исключение тестовых файлов:** тестовые файлы (файлы, соответствующие маскам `tests/**`, `**/tests/**`, `**/*.test.*`, `**/*.spec.*`, `**/*_test.*`, `**/__tests__/**` по диалекту glob-шаблонов §18.5, где `*` сопоставляется внутри сегмента пути без `/`, а `**` покрывает произвольное число каталогов, а также контракты приёмки, удовлетворяющие `isAcceptanceContractPath`) **В ОБЪЁМ НЕ СЧИТАЮТСЯ** (не увеличивают счётчик изменённых файлов и строк для порога объёма правок).
   При нарушении любого критерия (затронуты защищённые пути либо превышен порог объёма нетто-кода без тестов): фиксируется событие `route_violation`, задача автоматически переводится на маршрут `feature` в узел `design` (`node = 'design', route = 'feature', status = 'running'`) с полным сбросом последующих счётчиков и фиксацией причины в `payload` (`route-violation: fix/simple task exceeded scope thresholds or touched specs/migrations/APIs`).
8. **Замечания ревью:** замечания аудиторов вне рамок договора приёмки оформляются как неблокирующие предложения и не раздувают круги ревью.

### 31.9 Единая проверка спецификации до запуска кода

Этот договор применяется к проектам, где действует порядок «спека до кода». Управление гейтом осуществляется через конфигурационный флаг `specBeforeCode`:
- **На уровне общей политики:** поле `specBeforeCode: boolean` в настройке плагина `policy` (§2, `Policy.specBeforeCode`).
- **На уровне проекта (per-project и defaults):** поле `specBeforeCode: boolean` в настройках выкладки `release.projects.<projectId>.specBeforeCode` и `release.defaults.specBeforeCode` ([orchestrator-release §6](orchestrator-release.md#6-настройка)).

**Приоритет разрешения флага (`isSpecBeforeCodeEnforced`):**
1. **Явный запрет (`false`):** если на любом уровне (внутренний параметр вызова `specBeforeCode: false`, настройка политики `policy.specBeforeCode: false`, либо эффективная настройка проекта `release.projects.<projectId>.specBeforeCode: false`, перекрывающая `release.defaults.specBeforeCode: false`) задано явное `false` — проверка отключается (`return false`).
2. **Явное включение (`true`):** иначе, если на любом уровне (внутренний параметр `specBeforeCode: true`, `policy.specBeforeCode: true`, либо эффективная настройка проекта `release.projects.<projectId>.specBeforeCode: true` / `release.defaults.specBeforeCode: true`) задано явное `true` — проверка обязательна (`return true`).
3. **Поведение по умолчанию (если нигде не задано):**
   - В режимах графа задач `shadow` и `strict` гейт по умолчанию **включён (`true`)** для всех проектов стенда.
   - В режиме `off` гейт по умолчанию **выключен (`false`)**.

Плагин вызывает одну и ту же проверку перед созданием или переводом треда в исполнителя кода. Она обязательна для `delegate` (CLI и RPC), `run-queue`, повторного запуска и перевыпуска через резервный маршрут. Режим `workGraph` управляет переходами графа. В том числе в `shadow` он не отключает проверку документации.

| Назначение задачи | Что должно быть принято до старта кода |
|---|---|
| Новое или изменённое поведение | Спецификация, описывающая новое поведение. Для изменения архитектуры также ADR с решением и границами. |
| Исправление в рамках существующего поведения | Ссылка на уже принятую спеку и пункт, который восстанавливает исправление. Если дефект требует изменить договор, задача возвращается на этап спеки. |
| Механическая работа без изменения поведения | Явное основание в договоре приёмки. Заявление проверяет ревью по фактическому диффу. Несовпадение останавливает продвижение к выкладке. |

Проверка привязана к проекту, ключу задачи и Git-контексту задачи. Плагин сохраняет путь каждого документа, SHA и идентификатор принятия в существующем процессе согласования. Перед первым запуском он проверяет наличие принятого документа в точной базе исполнителя. Для тех маршрутов, где требуется решение владельца, оно должно быть привязано к той же редакции. Пустая или недоступная ссылка, чужой репозиторий, отсутствующее решение и неизвестный тип работы приводят к отказу до запуска. Ошибка указывает, чего не хватает; ни тред исполнителя, ни резервная раздача не создаются. Уровень `simple`, пресет и повторная раздача сами по себе не меняют требования задачи.

При сдаче кода ревью сверяет фактическое изменение с заявленным назначением. Если работа вышла за рамки принятой спеки, координатор возвращает её на этап описания и согласования до следующего захода. При повторе с прежней областью проверку можно пройти по уже принятой редакции, если она сохранилась в базе. Перед выкладкой используется тот же сохранённый договор. [Гейт публикуемого SHA](orchestrator-release.md#проверка-принятых-документов)

**Приёмка.** Воспроизвести Favorite Models через CLI и RPC в `shadow` и через `run-queue`: задача меняет поведение, принятой спеки нет. Во всех вариантах нет вызова спавна. Повторить с `simple`, резервным маршрутом, чужим SHA и отсутствующим ADR при архитектурном изменении. Затем проверить положительный запуск с принятой спекой и обычное исправление по существующему пункту. В тесте гонки смена базы между подготовкой и спавном требует новой сверки. В тесте выкладки удаление или несогласованное изменение документа при сведении останавливает публикацию.

#### Настройка каталога контрактов приёмки (`acceptanceDir`)

По умолчанию контракты приёмки задач формируются и размещаются по пути `docs/specs/acceptance/<KEY>.md`. В проектах, где каталог `docs/specs/` строго валидируется продуктовыми проверками, линтерами документации и тестами, размещение временных тикетных контрактов приёмки в `docs/specs/` недопустимо и вызывает конфликты или ложные отказы проверок. Для таких проектов поддерживается настраиваемый каталог контрактов приёмки.

- **Схема и единое место настройки:**
  Настройка задаётся в конфигурации выкладки плагина `release` ([orchestrator-release §6](orchestrator-release.md#6-настройка)):
  - на уровне проекта: `release.projects.<projectId>.acceptanceDir?: string`;
  - на уровне значений по умолчанию: `release.defaults.acceptanceDir?: string`.
  В отличие от `workGraphProjects` (который предназначен строго для переопределения режима выполнения графа задач `off` / `shadow` / `strict`), секция `release.projects` является каноническим местом хранения проектных настроек документации (`docsMap`, `specBeforeCode`, `acceptanceDir`).
- **Формат и валидация:**
  - Значение `acceptanceDir` обязано быть относительным каталогом внутри репозитория (без ведущего слеша `/` и без компонентов обхода каталогов `..`).
  - Нормализация: завершающий слеш `/` удаляется при конкатенации пути файла; ведущие слеши отсекаются или отклоняются.
  - Безопасный откат: если задано невалидное значение (содержит `..`, является абсолютным путём либо не является непустой строкой), оно отбрасывается с автоматическим откатом к безопасному значению по умолчанию `docs/specs/acceptance`.
- **Поведение `spec-gate.ts`:**
  - Функция разрешения контракта приёмки (`resolveTaskSpecContract`) принимает опциональный параметр `acceptanceDir?: string` (с безопасной нормализацией и дефолтом `"docs/specs/acceptance"`) и формирует путь по умолчанию `${acceptanceDir}/${normKey}.md` (вместо жестко зашитого `docs/specs/acceptance/${normKey}.md`).
- **Поведение `route-limits.ts`:**
  - Вспомогательная функция `isAcceptanceContractPath(filePath: string, acceptanceDir?: string): boolean` распознаёт контракт приёмки по префиксам:
    1) канонический каталог по умолчанию: `docs/specs/acceptance/`;
    2) альтернативный каталог BB: `.bb/acceptance/`;
    3) явно переданный проектный каталог `acceptanceDir` (нормализованный с завершающим слешем `/`).
  - Функция `isTestFile(filePath, acceptanceDir?)` использует `isAcceptanceContractPath`, благодаря чему контракты приёмки (в `docs/specs/acceptance/`, `.bb/acceptance/` или кастомном `acceptanceDir`) классифицируются как тесты и исключаются из подсчёта объёма кода (`codeFiles`).
  - В `checkRouteLimits` пути, удовлетворяющие `isAcceptanceContractPath`, исключаются из проверки защищённых путей `touchedProtected`, что предотвращает ложные срабатывания `route-violation` для задач маршрутов `fix` и `simple`.

#### Привязка автоодобрения к ревью спеки

До запуска ревью плагин сохраняет назначение «ревью спецификации», ключ задачи, проект, идентичность Git-репозитория, полный SHA начала и полный SHA конца проверяемого диапазона и перечень документов. Положительный вердикт с нулём блокеров относится к этой записи и этому диапазону. Плагин проверяет наличие обоих Git-объектов в нужном репозитории и состав изменений проверенного диапазона. Для автоодобрения допускаются изменения согласованных документов. Коммиты с кодом в этом диапазоне исключают автоодобрение спеки, в том числе когда последний коммит меняет только документы.

Поля продолжения раздачи и передачи вложений обычно указывают на конец ревью. Плагин не использует их вместо записанного начала. Перебор текущих веток и родитель последнего коммита сами по себе не подтверждают объём, который получил аудитор. Для старой записи без достоверного диапазона плагин назначает ревью спеки с двумя точными SHA по действующему порядку. В `auto` его положительный результат создаёт запись принятия до запуска кода, включая ручную раздачу в `shadow`. В `manual` сохраняется решение владельца по той же версии. Для ранее выполненных задач действуют отдельные правила привязки артефакта к релизу.

**Приёмка.** Прогнать NET-46 через штатные создание ревью, запись вердикта, запись принятия и раздачу. Ревьюер и гейт используют зафиксированный диапазон даже после продвижения целевой ветки. Отдельный тест воспроизводит ветку с кодом в первом коммите и спекой в последнем. В этом случае обычное ревью кода не создаёт принятие. Тест отсутствующей базы подтверждает запрос ревью спеки с явным диапазоном и отсутствие спавна исполнителя до вердикта.

#### Подсказки и диагностика гейта спеки при автоодобрении (PLUG-441)

Слово владельца 28.11.2026 (решение архитектора по случаю NET-61): при автоодобрении (`approvalMode=auto`) координатор не должен приходить к владельцу за ручным подтверждением. Отказ гейта спеки обязан давать исчерпывающую диагностику причины и готовую команду для продвижения конвейера.

1. **Запрет упоминания `approve` и владельца в режиме `auto`:**
   В режиме `approvalMode=auto` диагностическое сообщение ошибки (`message`) и текст подсказки (`hint`) **ни при каких условиях не упоминают команду `approve`, одобрение спецификации через команду `approve` или обращение к владельцу**. Команда `approve` доступна исключительно владельцу; упоминание её в подсказках координатору в режиме `auto` провоцирует ложное прерывание автономной работы и несанкционированные эскалации к человеку.
   Упоминание команды `approve` владельца («Одобри спецификацию через команду approve до запуска кода», `bb orchestrator approve <KEY>`) остаётся **строго и только для режима `approvalMode=manual`**.

2. **Единая диагностика причин отказа (квалификация ошибки во всех ветках `spec-gate.ts`):**
   При отказе гейта сообщение ошибки обязано однозначно называть одну из четырёх причин во всех ветках проверок `src/spec-gate.ts` (включая отсутствие контракта, пустой/отозванный `approvalId`, старое ревью без доказанного диапазона и дрейф спецификации после принятия):
   - **а) Ревью спеки отсутствует:** по задаче нет ни одной завершённой записи ревью спецификации для целевого коммита функциональной ветки задачи (задача меняет кодовую базу, но принятая спецификация отсутствует; либо запись о принятии отсутствует/отозвана в базе `task_spec_contracts`: финальный отказ «принятая спецификация или договор приёмки отсутствует» в `verifySpecBeforeCodeGate`, проверка привязки принятия — пустой `contract.approvalId` или без префикса `appr:`, проверка записи `task_spec_contracts` — пустой или отозванный `storedContract.approval_id`). Если найдена старая запись ревью без доказанного базового коммита (проверка доказанного диапазона ревью `reviewToCheckProven` в `verifySpecBeforeCodeGate`), отказ явно указывает: для старой записи ревью без доказанного базового коммита требуется назначить ревью спецификации с явным диапазоном SHA (`baseSha` и `headSha`) до запуска кода. Тексты вида «approvalId отсутствует или неверный формат: undefined» запрещены.
   - **б) Последнее ревью было обычным ревью кода:** последнее завершённое ревью по задаче было раздачей любого вида без `kind === 'spec_review'` (например, обычное ревью кода `kind=review` или иное ревью без метки спецификации). Сообщение ошибки обязано явно включать идентификатор этой раздачи (`delegationId`), например: `последнее ревью по задаче <KEY> было обычным ревью кода (делегирование <id>, kind=review), требуется ревью спецификации (kind=spec_review)`.
   - **в) Последнее ревью спеки вернуло CHANGES:** последнее ревью спецификации (`kind === 'spec_review'`) завершилось отрицательным вердиктом или наличием блокеров. Сообщение ошибки обязано явно включать идентификатор этой раздачи (`delegationId`) и число блокеров `N` с безопасным выводом (0 при отсутствии блокеров или если поле не определено, `blockers ?? 0`), например: `последнее ревью спецификации (делегирование <id>) вернуло вердикт CHANGES (<N> блокеров)`.
   - **г) Спецификация изменилась после одобрения (дрейф спеки):** редакция спецификации в ветке разошлась с редакцией, на которую было получено одобрение (`apprSha !== targetSha` / `contract.specSha !== currentBaseSha` / ненулевой diff `specDiff.exitCode !== 0` между принятым `contract.specSha` и текущей базой `currentBaseSha`: проверка дрейфа спецификаций `git diff --quiet <contract.specSha> <currentBaseSha> -- <spec>` после сверки базы с подготовленной и повторная проверка дрейфа после поиска пункта спецификации `contract.specSection`). Сообщение ошибки обязано явно включать оба SHA (хэш одобренной ревизии `apprSha` / `contract.specSha` и текущий хэш спецификации ветки задачи `targetSha` / `currentBaseSha`), например: `спецификация <sp> в базовом коммите <currentBaseSha> была изменена по сравнению с принятой версией (<contract.specSha>)`.

3. **Готовая команда без плейсхолдеров в подсказке (`hint`) в режиме `auto`:**
   Во всех ветках отказа (а–г) в режиме `auto` плагин формирует в поле `hint` готовую команду без плейсхолдеров, угловых скобок или незаполненных аргументов:
   - **Порядок определения `headSha`:**
     1) явный параметр `--from` / `targetSha` (если передан в вызов проверки);
     2) сохранённый хэш спецификации `task_queue.spec_sha` из очереди задач;
     3) вершина функциональной ветки задачи в Git (`refs/heads/<task_queue.branch>`).
   - **Вычисление `baseSha`:**
     `baseSha` вычисляется через `git merge-base <baseRef> <headSha>`, где `<baseRef>` — базовая ветка проекта (`origin/<mergeBaseBranch>` или `origin/main`).
   - **Случай отсутствия коммитов спеки или невозможности вычислить SHA:**
     Если `baseSha === headSha` (в ветке задачи ещё нет отдельных коммитов со спецификацией, ветка указывает на базовую ветку) либо вычислить SHA невозможно (ветка задачи ещё не создана локально или коммиты не найдены в репозитории), подсказка формирует готовую команду без плейсхолдеров и без `approve`/владельца:
     ```bash
     сначала создай коммит спецификации: bb orchestrator delegate <KEY> --level spec
     ```
     где `<KEY>` — реальный ключ задачи (например `PLUG-441` или `NET-61`).
   - **Случай смешанного диапазона (в диапазоне `mergeBaseSha..headSha` есть код или файлы вне спецификации):**
     Если `inspectSpecReviewRange` обнаруживает, что проверяемый диапазон содержит изменения кода либо посторонние файлы вне документации/спецификаций, ревью спецификации по нему не может создать принятие (§31.9 п.1: для автоодобрения требуются только согласованные документы). В этом случае плагин формирует диагностическое сообщение с указанием конкретной причины:
     1) `диапазон <baseSha>..<headSha> содержит изменения кода (<файлы>); ревью спецификации по нему не создаст принятие. Подготовь отдельный диапазон только со спецификацией от базовой ветки: bb orchestrator delegate <KEY> --level spec --fresh`;
     2) `диапазон <baseSha>..<headSha> содержит файлы вне спецификации (<файлы>); ревью спецификации по нему не создаст принятие. Подготовь отдельный диапазон только со спецификацией от базовой ветки: bb orchestrator delegate <KEY> --level spec --fresh`;
     3) `диапазон <baseSha>..<headSha> не является доказанным диапазоном спецификации; ревью спецификации по нему не создаст принятие. Подготовь отдельный диапазон только со спецификацией от базовой ветки: bb orchestrator delegate <KEY> --level spec --fresh`.

     Причина выбирается по приоритету: код → файлы вне спеки → недоказанный диапазон. В скобках показываются не более 3 путей; если путей больше, после них ставится `, …`.

     **Область действия и обоснование `--fresh`:**
     Эта подсказка формируется исключительно вне режима `strict` (в `strict` действует строгое двухшаговое восстановление п. 5 через `reject --target spec`, возвращающее координатору готовую команду продолжения без `--fresh`). Вне `strict` (в режимах `shadow` и `off`) флаг `--fresh` необходим для полной изоляции новой спецификации от кодовых правок при отсутствии отдельного коммита договора приёмки в ветке задачи (для задач, поставленных без `--acceptance`, либо при ручных раздачах); если же в задаче зафиксирован договор приёмки (`task_queue.acceptance_sha`), координатор запускает спецификацию продолжением от договора приёмки (`--from <acceptance_sha>`), не теряя его коммит. **Уточнение PLUG-432:** подсказка с `--fresh` выдаётся только когда у задачи нет сданного кода (нет настоящего `task.result_sha` и нет завершённого делегирования исполнителя кодового уровня с `result_sha`); при сданном коде действуют подсказки П1–П2 подраздела «Правка спецификации после кода (PLUG-432)» ниже — `--fresh` потерял бы историю кода.

   - **Штатный случай (коммиты спеки присутствуют, `baseSha !== headSha`):**
     Плагин подставляет фактические 40-символьные хэши и ключ задачи:
     ```bash
     bb orchestrator delegate <KEY> --level review --kind spec_review --base-sha <baseSha> --from <headSha>
     ```
     где `<KEY>`, `<baseSha>`, `<headSha>` — реальные значения. Команда готова к немедленному исполнению координатором в один шаг.

4. **Режим `approvalMode=manual`:**
   В режиме `manual` при отсутствии одобрения гейт выдаёт подсказку с указанием на команду владельца: «Одобри спецификацию через команду approve до запуска кода» (`bb orchestrator approve <KEY>`).


5. **Восстановление strict/feature после отказа на переходе `spec_review → code` (заход 7):**
   В режиме `strict` подсказка гейта строится по фактическому состоянию задачи, а не одной общей строкой. Для `fix/simple` на `start/queued` сохраняется проверенная команда `reroute → feature` (§29.9). Для `feature`, когда отказ произошёл на `spec_review/running` перед запуском кода либо когда задача уже числится в ложном `code/running` без делегирования исполнителя, подсказка обязана содержать готовую graph-allowed команду без плейсхолдеров:
   ```bash
   bb orchestrator reject <KEY> --target spec --reason spec-review-missing
   ```
   где `<KEY>` — реальный ключ задачи, а reason — машинный slug фактической причины отказа (например `spec-review-missing`, `spec-review-not-proven`, `spec-review-changes`, `spec-drift-after-acceptance`, `spec-approval-missing`; при неизвестной причине `spec-gate-requires-spec-revision`). Команда разрешена координатору своей задачи и владельцу. Восстановление двухшаговое (заход 9): в production нет диспетчера узлов графа, поэтому `reject` сам исполнителя не запускает.
   - **Шаг 1** — `bb orchestrator reject <KEY> --target spec --reason <slug>` (CLI и RPC `ownerReject`) переводит `feature` в `spec/running` (и из `spec_review`, и из `code`), очищает устаревший вердикт `spec_review` (`spec_review_verdict` и `spec_review_blockers`), сбрасывает `spec_gate_error` и `spec_gate_hint`, отзывает сохранённый контракт в `task_spec_contracts` и выводит координатору готовую команду шага 2 с реальным ключом задачи, без плейсхолдеров:
     ```text
     задача <KEY> возвращена в узел spec (причина: <reason>); запусти спецификацию: bb orchestrator delegate <KEY> --level spec
     ```
     В JSON-ответе (`--json`, RPC) та же команда — в поле `next_command`. При возврате владельцем через RPC `ownerReject` (кнопка в UI) та же строка с готовой командой шага 2 дополнительно отправляется в тред координатора задачи (`pushToThread`): иначе координатор не увидит ответ RPC.
   - **Шаг 2** — координатор запускает узел `spec` подсказанной командой `bb orchestrator delegate <KEY> --level spec`.
     - **Разрешение в `strict`.** Это единственный прямой `delegate`, который режим `strict` пропускает для задачи из `task_queue` (исключение восстановления узла `spec`, §32.1 п.1). Прямой вызов `delegate <KEY> --level spec` (CLI и инструмент/RPC `orchestrator_delegate`) разрешён исключительно при одновременном выполнении трёх условий: задача в `task_queue` стоит в `node = 'spec'`, `status = 'running'`, и у задачи нет активного делегирования (записи в `dispatching` или `running`). Не выполнено любое условие — прежний отказ `graph-managed` по §32.1 п.1. Любой другой уровень (`--level review`, `high`, `medium` и т.д.), в том числе `--kind spec_review`, а также `--level spec` на любом другом узле или статусе, в `strict` по-прежнему отклоняются `graph-managed`.
     - **База ветки.** Команда шага 2 не содержит `--from`: база берётся штатным продолжением задачи (orchestrator §4.1, «Доработка — новый заход») — с `result_sha` последнего захода задачи, в истории которого уже есть коммит договора `acceptance_sha` и прошлые коммиты спецификации. Если у задачи нет прошлого захода с `result_sha`, раздача `spec` идёт с `--from <acceptance_sha>`, как в строке `design → spec` §28.1. Флаг `--fresh` к команде шага 2 не добавляется: без продолжения ветки коммит договора приёмки был бы потерян. **Уточнение PLUG-432:** если `reject --target spec` открыл цикл пост-кодовой правки (у задачи есть сданный код), команда шага 2 содержит явную базу: `bb orchestrator delegate <KEY> --level spec --from <pre_spec_amend_sha>` с подставленным SHA; исключение `strict` для `delegate --level spec` на `spec/running` действует и с `--from`.

   Переход `spec_review → code` фиксируется только после успешной проверки гейта: при отказе CAS-переход не выполняется, задача не остаётся в ложном `code/running`, `spec_gate_error` и `spec_gate_hint` сохраняются в `payload`, координатору отправляется та же подсказка, а в `shadow` отказ фиксируется в `shadow_eval`.

**Приёмка.**
1. Проверка отказов гейта спеки в `approvalMode=auto` отдельными тестами:
   - тест подсказки смешанного диапазона (`tests/spec-before-code-gate.test.ts`): проверяет выдачу подсказки для диапазона с кодом и командой `delegate <KEY> --level spec --fresh` вне strict;
   - случай (а): ревью спеки нет / старое ревью без доказанного диапазона / пустой `approvalId` — отказ квалифицирует отсутствие ревью спеки, подсказка содержит готовую команду `bb orchestrator delegate ...` с подставленными реальными ключом задачи, baseSha и headSha (либо `сначала создай коммит спецификации: bb orchestrator delegate <KEY> --level spec` при `baseSha === headSha`), без плейсхолдеров и без слова `approve`/«владелец»;
   - случай (б): последнее ревью было обычным (любое без `kind === 'spec_review'`) — отказ содержит идентификатор раздачи и указывает, что ревью было обычным; подсказка содержит готовую команду без плейсхолдеров и без `approve`;
   - случай (в): ревью вернуло `CHANGES` — отказ содержит идентификатор раздачи и безопасное число блокеров `N` (0 при отсутствии); подсказка содержит готовую команду без плейсхолдеров и без `approve`;
   - случай (г): спека изменилась после ревью (`apprSha != targetSha` / дрейф `contract.specSha` относительно `currentBaseSha`) — отказ указывает оба SHA; подсказка содержит готовую команду без плейсхолдеров и без `approve`;
   - случай отсутствия коммитов спеки (`baseSha === headSha` или невозможности вычисления SHA) — подсказка формирует `сначала создай коммит спецификации: bb orchestrator delegate <KEY> --level spec` без плейсхолдеров и без `approve`.
2. Проверка режима `approvalMode=manual`: при отсутствии одобрения подсказка содержит прямое указание на команду `approve` владельца.
3. Проверка двухшагового восстановления (п.5) через production CLI `bb orchestrator reject <KEY> --target spec --reason <slug>` (не прямым вызовом `runReject` с подставным диспетчером): из `spec_review/running` и из `code/running` задача переходит в `spec/running`, в `payload` нет `spec_review_verdict`, `spec_review_blockers`, `spec_gate_error`, `spec_gate_hint`, контракт в `task_spec_contracts` отозван, вывод содержит готовую команду `bb orchestrator delegate <KEY> --level spec` с реальным ключом задачи. Сквозная проверка шага 2 в `strict`: после `reject --target spec` выполнение выведенной команды (CLI и инструмент `orchestrator_delegate`) проходит проверку графа `assertGraphAllowsDirectAction` и создаёт делегирование уровня `spec`. В том же `strict` отказ `graph-managed` сохраняется: для `delegate <KEY>` другого уровня на `spec/running`; для `delegate <KEY> --level spec` на другом узле или статусе (например `spec_review/running`, `code/running`); для повторного `delegate <KEY> --level spec` на `spec/running`, пока у задачи есть делегирование в `dispatching` или `running`. Для возврата владельцем через RPC `ownerReject` проверяется, что строка с командой шага 2 пришла в тред координатора.
4. Машинная причина дрейфа спецификации после принятия классифицируется как `spec-drift-after-acceptance`; одно сообщение отказа называет одну причину (случай (г) с обоими SHA — без упоминания отсутствия ревью).
#### Фиксация договора при одобрении ревью спеки (r34.24, PLUG-447)

**Зачем.** До этой ревизии принятие по ревью спеки создавалось лениво — внутри гейта при следующей раздаче кода (или на теневом проходе, §32.5.9). Между вердиктом и раздачей договора в `task_spec_contracts` не было: отчёты и теневой проход видели «спека не принята», а запись создавалась тем вызовом гейта, который случился первым, — с его базой, а не с проверенной аудитором редакцией.

1. **Когда.** Делегирование ревью спеки переходит в `done` с прочитанным вердиктом `OK` и `blockers = 0` (одобрение, APPROVE). Ревью спеки — раздача с видом `spec_review` в записи вложений (`attach.kind = "spec_review"`) и доказанным диапазоном: `baseSha`, `headSha`, репозиторий (подраздел выше). Фиксация идёт тремя шагами, а не одной транзакцией с событием (git-проверки асинхронны, §24.1, и внутри транзакции SQLite не выполняются):
   1) **занятие события** — штатная транзакция `review.verdict` ставит отметку `delegations.verdict_event_at` (`UPDATE … WHERE id = ? AND verdict_event_at IS NULL`); фиксацию договора запускает только тот вызов, который занял событие. Оживлённый и повторно завершённый тред событие второй раз не занимает и фиксацию не запускает;
   2) **асинхронные git-проверки** п. 2 — вне транзакции, без блокировки event loop;
   3) **запись договора отдельной транзакцией** с отметкой однократности по `delegation_id`. Перед записью выполняется асинхронная проверка предка (`git merge-base --is-ancestor`), если у задачи уже есть договор с другим `spec_sha`. Порядок внутри транзакции: сначала заново читаются договор задачи и отметка отзыва и проверяются правила п. 4, включая сверку fingerprint прочитанной строки договора (при расхождении транзакция откатывается с повтором проверки предка); запись запрещена (договор с `approval_id` на тот же `spec_sha` или отзыв позже завершения ревью) — транзакция откатывается, отметка не ставится, договор не меняется. Только при разрешённой записи ставится `delegations.spec_contract_at` [new] (`UPDATE … WHERE id = ? AND spec_contract_at IS NULL`; 0 изменённых строк — договор этим делегированием уже записан, транзакция завершается без записи) и пишутся `task_spec_contracts` и поля `task_queue` (п. 3). Отметка `spec_contract_at` ставится только при записи договора: проверки п. 2 не прошли или запись запрещена по п. 4 — отметки нет, договор остаётся за гейтом (п. 7) или за решением человека (п. 4).
   Сбой процесса между шагами 1 и 3 оставляет событие занятым без договора; повторно фиксация по этому вердикту не запускается, договор создаёт гейт при раздаче кода (п. 7).
2. **Условия.** Гейт §31.9 для проекта задачи включён (`isSpecBeforeCodeEnforced`); эффективный режим одобрения задачи — `auto` (порядок §32.5.7); оба Git-объекта диапазона есть в репозитории задачи, и в диапазоне только согласованные документы — коммиты с кодом исключают фиксацию так же, как автоодобрение. Любая из проверок не выполнилась или не смогла выполниться (нет git, нет объекта, таймаут) — договор не пишется, в журнал плагина уходит предупреждение с ключом задачи и причиной; неизвестное — не ноль (§31.4), договор остаётся за гейтом при раздаче кода.
3. **Что записывается** (`saveSpecContract`, одна строка на задачу):
   - `kind` — из уже записанного договора задачи, иначе `behavior_change`;
   - `spec_path` — документы `docs/specs/` из диапазона, `adr_path` — документы `docs/adr/` из диапазона, `is_architectural = 1`, если в диапазоне есть ADR;
   - `spec_sha = headSha` (редакция, которую проверил аудитор), `prepared_base_sha = baseSha`;
   - `approval_id` — в формате одобрения `approve`: `appr:<project_id>:<KEY>:<spec_sha>:<now>`; `project_id` — проект задачи.
   Вместе с договором обновляются `task_queue.spec_sha` и `payload.approval_id`/`payload.spec_sha`/`payload.spec_path` записи очереди, если она есть (как делает гейт при записи принятия).
4. **Не перезаписывает решение человека и проверяет предка.** Если у задачи уже есть договор с `approval_id` на тот же `spec_sha` — ничего не меняется. Если одобрение задачи отозвано (`revokeSpecContractApproval`) позже, чем завершилось это ревью, — фиксация не выполняется (то же правило, что у гейта). Договор с другим `spec_sha` заменяется только если старый `spec_sha` является предком нового проверяемого `headSha` (`git merge-base --is-ancestor`); если старый коммит не предок нового, замена отклоняется. Так как проверка предка выполняется асинхронно вне транзакции, в транзакции записи проверяется совпадение fingerprint прочитанной строки договора (`spec_sha`, `approval_id`, `updated_at`); при изменении строки за время git-проверки транзакция откатывается и цикл повторяется для свежего договора.
5. **`manual`.** Положительное ревью спеки договор не одобряет: одобрение даёт только владелец командой `approve` (§31.9, §32.5.2). Фиксации нет, строка `task_spec_contracts` не создаётся и не меняется.
6. **Режимы графа.** Фиксация — следствие настоящего события (вердикта ревью), а не вычисления, поэтому выполняется одинаково в `shadow` и `strict`, на пути `run-queue` и при ручной раздаче. Теневой проход §32.5.9 её не выполняет и не повторяет; он читает уже записанный договор.
7. **Ленивое создание в гейте сохраняется** как запасной путь для ревью, завершившихся до выкладки этой ревизии, и для случаев п. 2, когда фиксация не смогла выполниться. Задним числом старые ревью не обрабатываются (урок 8, §5.6).

**Приёмка (через настоящие входы, §19.7):**
1. `auto`: ревью спеки с доказанным диапазоном (`baseSha`, `headSha`) завершилось `{"verdict":"OK","blockers":0}` → сразу после перехода в `done`, до любой раздачи кода, в `task_spec_contracts` одна строка: `spec_sha = headSha`, `prepared_base_sha = baseSha`, `approval_id` задан, `spec_path` — документы диапазона; следующий `delegate` кода проходит гейт без создания новой записи (`updated_at` не меняется).
2. Вердикт `CHANGES` или `OK` с `blockers > 0` → строк не прибавилось.
3. `manual` → строки нет; `delegate` кода отклоняется гейтом до `approve`.
4. Диапазон с коммитом кода (код в первом коммите, спека в последнем) → строки нет.
5. Оживление и повторное завершение того же треда ревью → вторая запись не делается (`spec_contract_at` того же `delegation_id` уже стоит, `updated_at` договора не меняется); одобрение, отозванное после вердикта, не восстанавливается.
6. Событие `review.verdict` записано, а git-проверки п. 2 ещё идут (подменённый медленный git) → в `task_spec_contracts` строки нет, транзакция события уже завершена; после проверок строка появляется одна, `spec_contract_at` задан.
7. Замена договора проверяет предка: если у задачи есть договор с `spec_sha = C1`, а новое ревью завершилось для `C2`, договор обновляется на `C2` только при `git merge-base --is-ancestor C1 C2`. При несовпадении предка договор остаётся на `C1`, `spec_contract_at` не ставится. При изменении строки договора во время git-проверки происходит откат и повтор сверки с актуальным договором.

#### Защита `spec_review`, сопутствующие некодовые документы и диагностика дрейфа выкладки (r34.28, PLUG-461)

Синхронизировано с [orchestrator.md §31.9](orchestrator.md#защита-spec_review-сопутствующие-некодовые-документы-и-диагностика-дрейфа-выкладки-r3432-plug-461):

1. **Запрет тихой подмены явного `spec_review` на обычный `review` (`src/delegate.ts`, `src/spec-gate.ts`):**
   - При явном запросе ревью спецификации (`params.kind === "spec_review"`, `level === "spec_review"` или раздача уровня ревью `isReview` на узле `taskRow?.node === "spec_review"` — обычная раздача кода на узле `spec_review` в `shadow` не блокируется) плагин никогда не сбрасывает признак `spec_review` и не превращает раздачу в `kind: "review"`.
   - При отсутствии/неразрешимости `baseSha`, `headSha` или `repoIdentity` либо отказе `inspectSpecReviewRange(cmd, repoRoot, specBaseSha, specHeadSha)` раздача отклоняется **до `store.insert` и до спавна треда** ошибкой `OrchestratorError("spec-review-invalid-range", message, hint)` с детальной причиной `reason: "not-ancestor" | "blocking-paths" | "no-spec-files" | "empty-diff" | "git-error"` (`blockingPaths`, `codePaths`) и без упоминания `approve`/владельца в `approvalMode=auto`.
2. **Сопутствующие некодовые документы (`isCompanionDocPath`, `src/spec-gate.ts`):**
   - `isDocOrSpecPath(p)` по-прежнему возвращает `true` только для нормативных спецификаций и ADR (исключая `readme*`, `contributing*`, `license*`, `changelog*`).
   - Экспортируемый `isCompanionDocPath(p)` распознаёт некодовые сопроводительные документы (`README*`, `CHANGELOG*`, `CONTRIBUTING*`, `LICENSE*` и некодовые `.md`/`.markdown`/`.txt`/`.rst`/`.adoc` при `!isDocOrSpecPath(p)` и `!isCodePath(p)`), включая как корневые/модульные (`macos/README.md`, `win/README.md`), так и индексные (`docs/adr/README.md`, `docs/specs/README.md`, `docs/spec/README.md`).
   - В `inspectSpecReviewRange` такие файлы попадают в `companionDocPaths` (ни в `specPaths`, ни в `blockingPaths`). Диапазон валиден при `blockingPaths.length === 0 && specPaths.length > 0`; коммит только сопутствующих `README*`/`CHANGELOG*` без нормативной спеки/ADR отклоняется с `no-spec-files`. В `task_spec_contracts` (`spec_path`, `adr_path`) записываются строго нормативные `specPaths` из проверенного диапазона Git; при обновлении существующего договора неизменённые прежние `spec_path`/`adr_path` переносятся только при подтверждении Git (при дрейфе, удалении или ошибке/таймауте Git вне диапазона перезапись fail-closed отменяется с сохранением прежнего договора).
3. **Точная диагностика и готовый `hint` в `verifyReleaseDocumentsGate` (`src/spec-gate.ts`, `src/release.ts`):**
   - При дрейфе спеки/ADR между `contract.specSha` и `publishedSha` ошибка `spec-gate-violation` включает оба SHA.
   - В `approvalMode=auto` (пробрасывается через `VerifyReleaseDocumentsInput.approvalMode` из `release.ts`) формируется готовый `hint` без плейсхолдеров и без `approve`: в `strict` (`workGraphMode === "strict"`, где прямой `delegate --kind spec_review` запрещён `graph-managed` по §32.1 п.1, а отказ выкладки возвращает задачу по §28.1) для `feature` подсказка указывает после возврата конвейером в `code/running` выполнить разрешённую §28.1 / §31.9 п.5 команду `bb orchestrator reject <KEY> --target spec --reason spec-drift-after-acceptance`, для `docs` — штатный возврат конвейера в `spec/running`, для `fix`/`simple` (без узла `spec`) — откат несогласованных правок спеки/ADR из ветки (при смешанном дрейфе с перечислением до 3 файлов кода); вне `strict` (`off`/`shadow`) при наличии чистого документационного хвоста `docBaseSha..publishedSha` (где `git diff --quiet contract.specSha docBaseSha -- <trackedSpecAndAdrFiles>` равен 0 и `inspectSpecReviewRange(docBaseSha, publishedSha).ok === true`) выдаётся `bb orchestrator delegate <KEY> --level review --kind spec_review --base-sha <docBaseSha> --from <publishedSha>`, иначе перечисляются смешанные файлы кода и `bb orchestrator delegate <KEY> --level spec`. В `manual` сохраняется указание на `approve`.
4. **Приёмка:** тесты на отказ `spec-review-invalid-range` до `store.insert`/спавна, сквозной сценарий OpenSwitcher (`docs/SPEC.md` + `macos/README.md` + `win/README.md` вне `strict`), сценарий OmniFlow (`docs/adr/0012-example.md` + `docs/spec/example.md` + `docs/adr/README.md`, без попадания `README.md` в `adr_path`/`spec_path`, и отказ на коммите только `docs/adr/README.md`), смешанный дрейф спеки с кодом вне `strict` и `strict`-ветки `verifyReleaseDocumentsGate` по маршрутам (`feature` с выполнением `reject --target spec` из `code/running`, `docs`, `fix`/`simple`).

#### Правка спецификации после кода (PLUG-432)

Решение — [ADR-0055](../adr/0055-orchestrator-post-code-spec-amend-and-review-round-cap.md). Синхронно с [orchestrator.md §31.9](orchestrator.md#правка-спецификации-после-кода-plug-432) (там — краткое изложение и ссылка сюда; нормативный программный контракт — этот подраздел).

**Зачем.** В `approvalMode=auto` ревью кода или архитектурная проверка нередко показывают, что неверна спецификация, а не код. До r34.30 штатного пути «код → правка спеки → ревью спеки → код» не было: матрица §28.1 не знала переходов из `code`/`checks`/`review`/`design_check` в `spec`; узел `spec` сравнивал сдачу с базовой веткой и видел уже сданный код как «файлы вне docs»; подсказки гейта предлагали `--fresh` и теряли историю кода; перенос путей договора (`reviewedContractPaths`) отказывал по `drift`, если кодовый коммит задел файл спеки; наблюдатель-сверка (§32.5) считал такой возврат `matrix-violation`. Кроме того, `revokeSpecContractApproval` обнуляет `spec_sha` договора и задачи: после отзыва прежняя принятая редакция терялась, проверка предка и перенос путей не выполнялись, и файл, изменённый смешанным коммитом, молча выпадал из договора.

**Принцип.** Правка спеки после кода — отдельный чистый docs-коммит `new_spec_sha` поверх текущей кодовой вершины `result_sha`. История кода не переписывается; запрет кода в диапазоне ревью спеки (`inspectSpecReviewRange`) не ослабляется.

```text
old_spec_sha ── код ── … ── result_sha (= pre_spec_amend_sha) ── docs ── new_spec_sha ── (код) ── result_sha'
   принятая         кодовые коммиты (могут задеть         чистый docs-диапазон   заход code
   редакция         файл спеки — «смешанный коммит»)      ревью спеки            (может быть пустым)
```

##### 1. Входы в цикл правки (§28.1)

1. Вердикт ревью кода `{"verdict":"CHANGES",…,"target":"spec"}` — правило 85 (`feature`; `fix` — при принятой спеке).
2. Вердикт `design_check` `{"verdict":"CHANGES",…,"target":"spec"}` — правило 86 (`feature`).
3. Явный `bb orchestrator reject <KEY> --target spec --reason <причина>` координатора своей задачи или владельца: из `code` (`running`, `stalled`) — правило 84; из `checks`, `review`, `design_check` (`running`, `stalled`) — правило 87 (событие `post_code_reject` [new]); со шлюза `owner_gate` (`pre_release`) — правило 28; из `blocked` — `resume --target spec` владельца (правило 76).

«Принятая спека» (`hasSpecPath`) — непустой `task_spec_contracts.spec_path` или `payload.spec_path`. Единый источник — `resolveHasSpecPath(store, task): boolean` [new] (`src/spec-gate.ts`): `true`, если в строке договора задачи `task_spec_contracts.spec_path` непуст (отзыв договора пути не стирает, п. 4.1 этого подраздела), иначе — если непуст `payload.spec_path`. Его вызывают все места, передающие `hasSpecPath` в матрицу: `advanceActiveTask`, `runReject`, `runResume`, `runApprove`, `delegate` (`src/workgraph.ts`, `src/delegate.ts`) и наблюдатель-сверка `classifyShadowAction` (`src/shadow-reconcile.ts`, §32.5.3); своё вычисление по одному `payload.spec_path` запрещено. `canAmendSpec(input) = route === "feature" || (route === "fix" && hasSpecPath === true)`. Маршрут `fix` с принятой спекой при входе в `spec` переводится в `feature` на месте (как правило 32: `setPayload.route_escalated = "feature"`, `updates.route = "feature"`). `simple` и `fix` без принятой спеки в `spec` не возвращаются: `target:"spec"` в вердикте трактуется как `code` с пометкой в `reason`, явный `reject --target spec` отклоняется `target-invalid`.

Цикл правки открывается, только если у задачи есть сданный код — доказанная кодовая вершина `C` (`findVerifiedCodeTip`, подраздел PLUG-480 п. 1: настоящий `result_sha`, `spec_amended_sha` или завершённая кодовая делегация — потомок принятой редакции, максимум по предкам), и `pre_spec_amend_sha` всегда равен `C` (PLUG-480 п. 2). Без сданного кода (докодовая пересдача, правила 83/84 до первой сдачи) действует прежний порядок PLUG-441 п. 5.

##### 2. Матрица — `src/transition-matrix.ts`

```ts
export const DEFAULT_MAX_REVIEW_ROUNDS = 6;   // [new]
export const MAX_CHECK_ATTEMPTS = 3;          // [new] правила 40, 41, 82
export const MAX_RELEASE_ATTEMPTS = 3;        // [new] правила 68–71
interface TransitionInput { /* … */ maxRounds?: number; hasSpecPath?: boolean }   // [new] поля
// review_verdict:        target?: "code" | "spec"                 [new] поле
// design_check_verdict:  target?: "code" | "design" | "spec"      [расширено: "spec"]
// code_delivered:        specAmended?: boolean                     [new] поле
// { type: "post_code_reject"; reason: string; target?: TaskNode; isOwnerOrCoordinator?: boolean }   [new] событие
```

1. `maxRounds` отсутствует или вне 1..20 → 6. Сравнение прежнее: `следующий_счётчик >= maxRounds` → `blocked`, то есть `N` — номер отрицательного исхода, который блокирует; доработок `N−1`. Потолок применяется в правилах 12, 13, 15, 20, 21, 34, 35, 46, 47, 52, 53, 54, 81 и в новых 85, 86. Правила 40, 41, 82 (`check_attempts`) и 68–71 (`release_attempts`) используют `MAX_CHECK_ATTEMPTS`/`MAX_RELEASE_ATTEMPTS` = 3 при любом `maxRounds`.
2. Строки `reason` формируются через `${max}`: при `maxRounds: 3` тексты совпадают с прежними.
3. Правило 46: `target === "spec" && canAmendSpec` → `null` (переход по правилу 85). Правило 52: `target === "spec"` → `null` (правило 86). Правила 47 и 54 срабатывают на потолке при любом `target`.
4. `rule-85-review-changes-spec` [new], `rule-86-feature-design-check-changes-spec` [new], `rule-87-post-code-reject-spec` [new] — по таблице §28.1. Действие: `{ retryDispatch: true, dispatchNode: "spec", setPayload: { spec_amend_origin: "review_verdict" | "design_check_verdict" | "reject", …(route === "fix" ? { route_escalated: "feature" } : {}) } }`.
5. Правила 84 и 87: `isOwnerOrCoordinator === false` → `permission-denied: owner-or-coordinator-only`; `target !== "spec"` → `target-invalid`; `fix` без `hasSpecPath` → `target-invalid: target spec not allowed for route fix without accepted spec`.
6. Правила 28 и 76: `fix` + `target: "spec"` + `hasSpecPath` → `spec` с `route_escalated`; без `hasSpecPath` — как раньше.
7. Правило 33: `commits <= 0` допустим при `specAmended === true`; правило 35 в этом случае возвращает `null`.
8. `id` и `rowNumber` правил 1–84 не меняются; всего правил 87.

##### 3. Запись правки — `src/workgraph.ts`

Поля `payload` [new]: `pre_spec_amend_sha`, `previous_spec_sha`, `spec_amend_origin`, `spec_amend_from_node`, `spec_amend_started_at`, `spec_amend_cycles`, `spec_amend_design_pass`, `spec_amended_sha`, `spec_amend_aborted_base_sha`, `spec_amend_history` (не больше 10 записей).

**`beginSpecAmend`** [new] выполняется в той же CAS-транзакции, что и любой переход с `toNode === "spec"`, если вызывающий передал доказанную кодовую вершину `verifiedCodeTip` (вычислена `findVerifiedCodeTip` до CAS, подраздел PLUG-480 п. 3.1; отказы `git-error` и `spec-amend-code-tip-ambiguous` — там же). Места вызова: `runRejectInner` (узлы `code`, `checks`, `review`, `design_check`, `owner_gate`), `runResume` (правило 76), ветки `review` и `design_check` в `advanceActiveTask`.
1. Если `pre_spec_amend_sha` уже есть — не трогать (повторный вход того же цикла: правило 13, правило 20, возврат со шлюза, `design → spec` после правил 26, 81 или `resume --target design`).
2. `pre_spec_amend_sha = verifiedCodeTip` (r34.38, PLUG-480 п. 1.6: максимум по предкам среди `spec_amended_sha`, `result_sha` и завершённых кодовых делегаций; вторая правка подряд до новой сдачи кода по-прежнему стартует от прошлой правки, если более нового кода-потомка нет). Прежнее правило r34.30 «`spec_amended_sha ?? result_sha`» отменено.
3. `previous_spec_sha = task_spec_contracts.spec_sha ?? task.spec_sha ?? payload.spec_sha` — читается **до** отзыва. Это закрывает дыру `revokeSpecContractApproval`: прежняя принятая редакция сохраняется для проверки предка и расчёта дрейфа.
4. `spec_amend_origin`, `spec_amend_from_node`, `spec_amend_started_at` заполняются; `spec_amend_cycles += 1`.
5. Удаляются `spec_review_verdict`, `spec_review_blockers`, `spec_gate_error`, `spec_gate_hint`, `review_verdict`, `review_blockers`, `design_check_verdict`, `design_check_blockers`, `design_check_target`, `spec_done`, `code_done`, `spec_amend_aborted_base_sha`.
6. После CAS — `revokeSpecContractApproval` (как правила 83/84). `result_sha` и `acceptance_sha` сохраняются.
7. `route_escalated === "feature"` → `updates.route = "feature"`.

**Выходы из цикла правки.** Цикл правки открыт, пока в `payload` есть `pre_spec_amend_sha`. Каждый переход в цикле относится ровно к одному классу (решение принимается в той же CAS-транзакции, что и переход):
1. **Продолжение** — вход в `spec` (включая правило 13 — `spec → spec` при правке договора приёмки писателем спеки, правило 20 и т.д.), `spec_review`, `owner_gate` (`pre_code`) или `design`, а также статус `blocked`/`stalled`/`deferred` на этих узлах. Поля цикла (`pre_spec_amend_sha`, `previous_spec_sha`, `spec_amend_origin`, `spec_amend_from_node`, `spec_amend_started_at`) **не очищаются**. Фактический переход в `design` (`toNode === "design"`: правило 26 со шлюза `pre_code`, правило 76 `resume --target design` из `blocked`, правило 81 `acceptance_vacuous` при повторном TDD) цикл не закрывает: следующий `design → spec` идёт поверх `pre_spec_amend_sha` (§31.9 п. 6.1), сданный код не считается «файлами вне docs» (правило 15 сравнивает только `pre_spec_amend_sha..specSha`), а при фактическом входе `toNode === "design"` ставится `payload.spec_amend_design_pass = true` [new] (правило 13 ведёт `spec → spec` и `spec_amend_design_pass` **не** ставит).
2. **Принятый выход** — вход в `code` по правилу 17 (`spec_review OK`, `auto`) или по правилу 24 (`approve` владельца на `owner_gate` `pre_code`, `manual`), когда договор нового цикла записан: `task.spec_sha` задан, равен `spec_sha` строки договора, и `pre_spec_amend_sha` — его предок. Только здесь вызывается `finishSpecAmend`.
3. **Прерванный выход** — выход из открытого цикла правки без принятия новой редакции: `resume --target code` владельца из `blocked` на `spec`/`spec_review` (правило 76), `dequeue` (правило 75), а также защитно любой иной внештатный выход из узлов цикла. Вызывается `abortSpecAmend`.

**`finishSpecAmend`** [new] (только принятый выход): запись в `spec_amend_history` (`pre_sha`, `previous_spec_sha`, `spec_sha`, `at`, `outcome: "accepted"`), `spec_amended_sha = task.spec_sha`, затем удаление `pre_spec_amend_sha`, `previous_spec_sha`, `spec_amend_origin`, `spec_amend_from_node`, `spec_amend_started_at`, `spec_amend_design_pass`, `spec_amend_aborted_base_sha`.

**`abortSpecAmend(store, taskKey, actor)`** [new] (прерванный выход; правка не принята, её отменил владелец):
1. Если `previous_spec_sha` задан — восстановить прежний договор **до** очистки полей: `task_spec_contracts.spec_sha = previous_spec_sha`, пути `spec_path`/`adr_path` — прежние из строки договора (отзыв их не стирает), `approval_id = appr:<project>:<KEY>:<previous_spec_sha>:<now>` с владельцем `resume` (или `dequeue`) в роли утвердившего; `task.spec_sha = previous_spec_sha`. Если `previous_spec_sha` нет (договора до правки не было) — договор остаётся отозванным.
2. Сохранить базу возврата для следующего захода кода: `payload.spec_amend_aborted_base_sha = pre_spec_amend_sha` [new] (если переход ведёт в `code`, а не в `dequeue`).
3. Запись в `spec_amend_history` (`pre_sha`, `previous_spec_sha`, `spec_sha: null`, `at`, `outcome: "aborted"`, `actor`).
4. Удаление полей цикла (`pre_spec_amend_sha`, `previous_spec_sha`, `spec_amend_origin`, `spec_amend_from_node`, `spec_amend_started_at`, `spec_amend_design_pass`; поле `spec_amend_aborted_base_sha`, записанное на шаге 2 для перехода в `code`, **не удаляется** и сохраняется до первой принятой сдачи кода); `spec_amended_sha` **не пишется** — следующая сдача `code` идёт по обычным правилам 33/35, без `specAmended`.
5. **База следующего запуска `code` после `abortSpecAmend`:** при наличии `payload.spec_amend_aborted_base_sha` следующий запуск узла `code` (как через `run-queue`, так и через `delegate` без явного `--from`) стартует строго с `--from <spec_amend_aborted_base_sha>` (= `pre_spec_amend_sha`), игнорируя отменённые `spec`-коммиты прерванного цикла правки — отклонённый docs-коммит не попадает в ветку кода и не вызывает `drift` / отказ гейта. После первой принятой сдачи `code` (при переходе из `code` в `checks`) поле `spec_amend_aborted_base_sha` удаляется из `payload`.

**`runRejectInner`.** Новая ветка для `checks`/`review`/`design_check`: статус только `running`/`stalled`; вызывающий — владелец или координатор своей задачи; `target` обязателен и равен `spec`; есть активное делегирование (`store.hasActiveDelegation`) → отказ `task-busy` с готовой командой `bb orchestrator cancel <id>`. Ветка `code`: цель `spec` разрешена и для `fix` при `hasSpecPath`. При `blocked`/`deferred` `reject` по-прежнему запрещён (только `resume` владельца); при `waiting_approval` — только владелец (правила 26/28). Для цели `spec` до CAS вычисляется `findVerifiedCodeTip` (PLUG-480 п. 3.1): `git-error` → отказ `git-error`, `ambiguous` → `spec-amend-code-tip-ambiguous`, переход не выполняется.

**`specRecoveryNextStep(taskKey, reason, preSha?)`.** При `preSha` команда шага 2 — `bb orchestrator delegate <KEY> --level spec --from <pre_spec_amend_sha>` с подставленным SHA (вывод CLI и поле `next_command`). После восстановления базы (`recover-spec-amend`, автовосстановление) следующий шаг даёт только `specAmendNextStep` (PLUG-480 п. 5).

**Узел `spec`, сдача при `pre_spec_amend_sha`:**
- нет нового коммита (`specSha === pre`) или `pre` не предок `specSha` → как «нет отчёта» (nudge);
- `inspectSpecReviewRange(pre, specSha)`: не `ok` по `blocking-paths` → `filesOutsideDocs = true` (правило 15, инкремент `spec_attempts`); `git-error` → ждать следующего такта;
- `spec_path`/`adr_path` в `payload` — объединение прежних и найденных в диапазоне;
- `checkAcceptanceTampered` и `verifySpecReferences` — без изменений (правка договора приёмки писателем спеки — правило 13: возврат `spec → spec`, `spec_attempts += 1`, цикл правки продолжается без установки `spec_amend_design_pass`).

**Узел `spec_review`, вердикт `OK` при `pre_spec_amend_sha`.** Предпроверка TDD (`runTddFailFirstVerification`) не запускается: поля `tdd_*` и `checks_run.tdd` остаются от первого прохода, к причине перехода добавляется `[tdd: skipped_spec_amend]`; признак `acceptance_vacuous` не ставится. Исключение: при `payload.spec_amend_design_pass = true` (в цикле был заход `design`, договор приёмки мог измениться) предпроверка TDD выполняется как в первом проходе. Гейт §31.9 перед CAS — как раньше.

**Узел `review`.** В событие `review_verdict` передаётся `target` из разбора вердикта (`"spec"` либо `"code"`). **Узел `design_check`.** `target` расширен до `"spec"`.

**Узел `code`, сдача при `spec_amended_sha`:**
- у сдачи нет `result_sha` → `resultSha = spec_amended_sha`;
- `resultSha` не потомок `spec_amended_sha` → событие без `specAmended` с `commits: 0` (правило 35, причина `code-refused: result does not contain amended spec <sha>`);
- иначе `specAmended: true` (правило 33 допускает сдачу без новых коммитов);
- после перехода в `checks` — удалить `spec_amended_sha`.

**Прочее.** `parseVerdictDetailsFromText` принимает `target: "spec"`; тексты nudge показывают новый формат вердикта; все вызовы `resolveTransition` получают `maxRounds: resolveMaxReviewRounds(policy)` и `hasSpecPath` (в `runReject`/`runResume`/`runApprove` — новое необязательное `deps.policy`).

##### 4. Гейт и дрейф — `src/spec-gate.ts`

```ts
export function resolveSpecContractBaseline(store, taskKey):   // [new]
  { specSha: string; specPath?: string | null; adrPath?: string | null; source: "contract" | "amend-payload" } | null;
export async function computeSpecDriftPaths(cmd, repoRoot, contractBaseSha, rangeBaseSha):   // [new]
  Promise<{ ok: true; paths: string[] } | { ok: false; reason: "not-ancestor" | "git-error" }>;
```

1. **База договора.** `task_spec_contracts.spec_sha`; иначе `payload.previous_spec_sha`, но только пока в `payload` есть `pre_spec_amend_sha` (`source: "amend-payload"`). Пути — из строки договора (отзыв их не стирает). Без цикла правки (докодовая пересдача) поведение прежнее.
2. **`driftPaths`** — нормативные (`isDocOrSpecPath`) файлы из `git diff --name-only --no-renames <contractBaseSha> <rangeBaseSha>`, то есть файлы спеки и ADR, изменённые кодовыми коммитами после принятой редакции. Равные SHA → пусто. Таймаут или ошибка git → `git-error` (неизвестное — не ноль).
3. **`inspectSpecReviewRange` не меняется:** код и посторонние файлы в диапазоне ревью спеки запрещены по-прежнему.
4. **`reviewedContractPaths(paths, cmd, cwd, headSha, baseline, review?: { baseSha; contractBaseSha?; driftPaths? })`** — общая для `materializeSpecReviewContractOnVerdict` и `findAcceptedSpecReview`:
   1) `R = paths`; если `review.contractBaseSha` равен `baseline.specSha` — `R ∪= review.driftPaths`;
   2) `driftNow = computeSpecDriftPaths(baseline.specSha, review.baseSha)`: `git-error` → отказ `git-error`; `not-ancestor` → шаг пропускается (решает существующая проверка предка);
   3) `driftNow \ R` непусто → `{ ok: false, reason: "drift", paths }`, прежний договор сохраняется;
   4) прежние пути договора вне `R` переносятся только при доказанной неизменности `baseline.specSha..headSha` (как раньше);
   5) итог: `spec_path`/`adr_path` = `R` ∪ перенесённые; файлы, отсутствующие в `headSha`, не включаются.
   Блокировка `drift` снимается **только** ревью, у которого в записи раздачи есть `driftPaths` (полный дифф документов проверен ревьюером) и `contractBaseSha` совпадает с базой договора. Старое ревью без `driftPaths` при том же дрейфе договор не меняет (`drift`).
5. **Инварианты записи договора сохраняются:** диапазон ревью чистый; `baseline.specSha` — предок `headSha`, иначе замена отклоняется; отзыв позже ревью не восстанавливается; `spec_sha = headSha`, `prepared_base_sha = baseSha`, `approval_id = appr:<project>:<KEY>:<headSha>:<now>`. Если `payload.route_escalated === "feature"` и прежний `kind = bugfix` — записывается `behavior_change`.
6. **`manual`.** После `spec_review OK` в цикле правки задача уходит на `owner_gate` (`pre_code`, правило 16); договор появляется только после `approve` владельца. `runApprove` на `owner_gate` (`pre_code`) при `pre_spec_amend_sha` записывает договор **до** `finishSpecAmend` (база `resolveSpecContractBaseline` с `source: "amend-payload"` доступна, только пока поля цикла не очищены):
   1) `baseline = resolveSpecContractBaseline(store, KEY)`; `headSha = task.spec_sha` (вершина правки, принятая последним `spec_review OK`);
   2) `driftNow = computeSpecDriftPaths(baseline.specSha, pre_spec_amend_sha)`; `amendPaths` — нормативные (`isDocOrSpecPath`) файлы `git diff --name-only --no-renames <pre_spec_amend_sha> <headSha>`;
   3) `R = amendPaths ∪ driftNow.paths`; пути вызываются через `reviewedContractPaths(R, cmd, cwd, headSha, baseline, { baseSha: pre_spec_amend_sha, contractBaseSha: baseline.specSha, driftPaths: driftNow.paths })` — то есть `drift` на `approve` не блокирует: явное одобрение владельца утверждает итоговую редакцию, а задетые смешанным коммитом нормативные файлы входят в `spec_path`/`adr_path`. Карточка шлюза перечисляет `driftPaths` (владелец видит, что утверждает);
   4) запись договора — по инвариантам п. 5 (`spec_sha = headSha`, `prepared_base_sha = pre_spec_amend_sha`, `approval_id` от владельца); `git-error` или `not-ancestor` → отказ `approve` с причиной, договор и шлюз не меняются (статус `waiting_approval`);
   5) только после записи договора — переход по правилу 24 в `code` и `finishSpecAmend`.

##### 5. Подсказки гейта (`auto`: без плейсхолдеров, без `approve` и владельца)

«Сданный код есть» = `findVerifiedCodeTip` вернул `sha = C` (PLUG-480 п. 1); `git-error` → отказ гейта, `ambiguous` → подсказка PLUG-480 п. 5.6. `H` — вершина по порядку PLUG-441 п. 3. В открытом цикле правки с восстановленной или допустимой базой подсказка П1/П2 совпадает с `specAmendNextStep` (PLUG-480 п. 5).
- **П1** — есть чистый docs-хвост поверх кода: `bb orchestrator delegate <KEY> --level review --kind spec_review --base-sha <T> --from <H>`. `T` = `pre_spec_amend_sha`, если `inspectSpecReviewRange(T, H).ok`; иначе самый ранний коммит цепочки first-parent от базы договора, для которого диапазон до `H` чистый.
- **П2** — сданный код есть, docs-хвоста нет: `сначала создай коммит спецификации поверх кода: bb orchestrator delegate <KEY> --level spec --from <H>`.
- **П3** — сданного кода нет: прежняя подсказка с `--fresh` (PLUG-441 п. 3).
- **П4** — `strict`: `bb orchestrator reject <KEY> --target spec --reason <slug>` для `feature` и `fix` с принятой спекой на `code`/`checks`/`review`/`design_check`; новые slug — `review-target-spec`, `design-check-target-spec`.

Все SHA и ключ — настоящие значения. В `manual` сохраняется указание на `approve` (PLUG-441 п. 4).

**`verifyReleaseDocumentsGate`** (уточняет п. 3 подраздела PLUG-461): проверки не меняются. `findReleaseDocTailBase` больше не требует неизменности документов до кандидата — дрейф документов покрывают `driftPaths` ревью правки. Подсказка вне `strict`: есть docs-хвост → П1 с `<publishedSha>` в роли `H`; нет → `bb orchestrator delegate <KEY> --level spec --from <publishedSha>`. В `strict` для `fix` с принятой спекой — та же команда `reject --target spec`, что для `feature`; для `simple` — прежнее «откати правки». **`src/release.ts`** — только проброс: вызов `verifyReleaseDocumentsGate` остаётся с `approvalMode` и `workGraphMode`, новых проверок нет. Инвариант «`contract.specSha` — предок публикуемого коммита» уже гарантирует, что после принятой правки нельзя выложить вершину без docs-коммита правки.

##### 6. Раздача — `src/delegate.ts`

1. **`--level spec` при `pre_spec_amend_sha`** — база писателя `resolveSpecAmendBase(store, cmd, repoRoot, task, fromSha?)` [new] (`src/delegate.ts`). Обозначим `pre = pre_spec_amend_sha`. SHA `X` **допустим** как база, если `X === pre` либо (`pre` — предок `X` и `inspectSpecReviewRange(pre, X).ok === true`), то есть `X` — чистый docs-потомок `pre`:
   1) `--from <X>`: `X` допустим → база `X` (второй и следующие заходы писателя строятся поверх прошлой редакции, например v2 поверх v1 после `CHANGES` от `spec_review`); иначе (не потомок `pre` либо в `pre..X` есть код или посторонние файлы) → отказ `spec-amend-base-mismatch` [new];
   2) без `--from`: база — `result_sha` последнего завершённого делегирования уровня `spec` этой задачи, созданного после `spec_amend_started_at`, если он допустим; иначе (такого нет; либо после правила 15 в его правку попал код) — `pre`;
   3) `--fresh` → отказ `spec-amend-base-mismatch` всегда;
   4) ошибка или таймаут git в проверке предка или диапазона → отказ `spec-amend-base-mismatch` с причиной `git-error` (неизвестное — не «допустим»), раздача не создаётся.
   Отказ — **до `store.insert`**, с готовой командой `bb orchestrator delegate <KEY> --level spec --from <B>`, где `B` — база из шага 2 с подставленным SHA. Перед шагами 1)–4) выполняется автовосстановление `recoverSpecAmendState` (PLUG-480 п. 6.2). Без открытого цикла, при принятой редакции и доказанной кодовой вершине `C` действует проверка открытия PLUG-480 п. 3.3 (`--from` — только `C` или его чистый docs-потомок). Исключение `strict` для `delegate --level spec` на `spec/running` (PLUG-441 п. 5) действует и с `--from`.
2. **`--kind spec_review`:** до сравнения баз — автовосстановление `recoverSpecAmendState` (PLUG-480 п. 6.2); после `inspectSpecReviewRange` — при `pre_spec_amend_sha` и `baseSha !== pre_spec_amend_sha` отказ `spec-review-invalid-range` (причина `amend-base-mismatch`, готовая команда из `specAmendNextStep`, PLUG-480 п. 5) **до `store.insert`**. Затем `resolveSpecContractBaseline` + `computeSpecDriftPaths(baseline, baseSha)`; `git-error` → отказ `spec-review-invalid-range`. В запись вложений (`attach`) добавляются `contractBaseSha` и `driftPaths`.
3. **Промпт ревьюера** при непустом `driftPaths`: «Принятая редакция: `<contractBaseSha>`. Дополнительно проверь полный дифф документов, изменённых кодовыми коммитами после принятия: `git diff <contractBaseSha> <headSha> -- <driftPaths>`» (с подставленными значениями).
4. Гейт перед раздачей кода — без изменений; подсказки — п. 5.
5. **Раздача `code` после `abortSpecAmend`:** если в `payload` задачи есть `spec_amend_aborted_base_sha` и явный `--from` не передан, база `continue_from` для кодовой раздачи (как из `run-queue`, так и из `delegate`) принудительно берётся равной `spec_amend_aborted_base_sha` (= `pre_spec_amend_sha`), игнорируя отменённые `spec`-коммиты прерванного цикла; после первой принятой сдачи `code` (при переходе `code → checks`) `spec_amend_aborted_base_sha` удаляется из `payload`.

##### 7. Политика — `src/policy.ts`

`interface Policy { /* … */ maxReviewRounds?: number }`, `resolveMaxReviewRounds(policy?: Policy | null): number` [new]. Допустимо: `typeof v === "number" && Number.isInteger(v) && 1 <= v <= 20`. Иначе (строка, дробь, 0, 21, `null`, `true`) — `warn("maxReviewRounds", t("pol.maxReviewRoundsInvalid"))` [new ключ каталога `src/i18n/en.ts` и `src/i18n/ru.ts`, по соглашению ключей валидатора политики `pol.*`; en: «maxReviewRounds must be an integer between 1 and 20; using default 6», ru: «maxReviewRounds должен быть целым числом от 1 до 20; действует значение по умолчанию 6»; захардкоженная строка в `src/policy.ts` запрещена], поле не попадает в политику, действует 6; политика остаётся валидной. Значение читается на каждом переходе, без снимка в задаче. Подробно — [orchestrator.md §2, правило 9](orchestrator.md#2-политика).

##### 8. Смежные файлы

- `src/watchdog.ts`, `src/store.ts`: `target` в событии `review.verdict` (аддитивно).
- `src/instructions.ts`, `src/i18n`: формат вердикта с `target` в текстах ролей аудитора и архитектора ([orchestrator.md §16.7, §19.2](orchestrator.md#167-вердикт-ревьюера-и-роль-по-умолчанию-выкладка-3-4)).
- `src/shadow-reconcile.ts` — §32.5.2, §32.5.3.
- Существующие тесты под новый потолок — утверждения не меняются, меняются только числа правил и входной потолок:
  - `tests/transition-matrix.test.ts`: все 6 вхождений числа 84 → 87 — заголовок и `TRANSITION_TABLE.length` теста паритета с таблицей `orchestrator-graph.md` (строки «contains exactly 84 rules», `assert.equal(TRANSITION_TABLE.length, 84)`), граница `rowNumber <= 84` разбора строк, заголовок и `allRuleIds.size` теста покрытия, `exercisedRuleIds.size` и текст его сообщения; в покрытие добавить вызовы правил 85–87. В существующие проверки границы кругов (счётчик 2 → `blocked`) добавить `maxRounds: 3`.
  - Сквозные тесты, проверяющие потолок 3 через реальные входы (`runRunQueue`, `advanceActiveTask`, CLI), — в их тестовую политику (`deps.policy` / объект политики фикстуры) добавить `maxReviewRounds: 3`: `tests/workgraph.test.ts` (правило 81, `design_check_rounds = 3` → `blocked`; фикстуры со счётчиками `code_attempts: 3`, `spec_attempts: 3`), `tests/workgraph-rehearsal.test.ts` (сценарий «0 коммитов → `code_attempts` до 3 → `blocked`»), `tests/workgraph-e2e.test.ts` (круги `CHANGES` ревью кода до 3, подмена договора приёмки до 3, сдача без коммитов до 3), `tests/workgraph-architect.test.ts` (`spec_attempts` до 3 → `blocked`). Сценарии `check_attempts` и `release_attempts` (потолок 3 при любом `maxReviewRounds`) политики не требуют.
- В `strict` раздачу `spec_review` и `code` ведёт `run-queue`; прямой `delegate` разрешён только для `--level spec` на `spec/running`.
- Действие матрицы `escalateArchitect` в `src/` не исполняется (авто-консультация архитектора при 1-м тупике описана в §28.2 п. 4, но не реализована); этот подраздел на неё не опирается: на потолке задача уходит в `blocked`.

##### 9. Приёмка (обязательные тесты, через настоящие входы §19.7)

**Матрица (`tests/transition-matrix.test.ts`):**
1. 87 правил, паритет числа строк с `orchestrator-graph.md`, покрытие всех `ruleId`.
2. Правило 85: `feature` и `fix` с `hasSpecPath`; счётчики и сбросы; на потолке — правило 47.
3. `fix` без `hasSpecPath` и `simple` с `target:"spec"` → правило 46 (`code`).
4. Правило 86: `target:"spec"` → `spec`; `target:"code"`/`"design"` — прежние 52/53; на потолке — 54.
5. Правило 87: три узла × `running`/`stalled`; чужой вызывающий → `permission-denied`; `target ≠ spec` → `target-invalid`; `simple` → отказ.
6. Потолок: без `maxRounds` блокировка на 6-м отрицательном исходе для правил 12, 13, 15, 21, 34, 35, 47, 54, 81; `maxRounds: 1` — на первом; `check_attempts` и `release_attempts` — на 3-м при любом `maxRounds`.
7. Правило 33 при `specAmended` и `commits: 0` → `checks`; без флага → правило 35.

**Жизненный цикл (CLI/RPC):**
1. `reject --target spec` из `review/running` (`auto`, координатор): `spec/running`, в `payload` `pre_spec_amend_sha = result_sha`, `previous_spec_sha` = прежний `spec_sha`, договор отозван, вывод и `next_command` с `--from <result_sha>`.
2. То же из `checks`, `design_check`, `code`; `blocked`/`deferred` → `invalid-status`; активное делегирование → `task-busy`.
3. `manual`: после `spec_review OK` — `owner_gate` (`pre_code`), договор появляется только после `approve`; после `approve` `spec_path`/`adr_path` договора = нормативные файлы правки `pre_spec_amend_sha..spec_sha` ∪ `driftPaths(previous_spec_sha, pre_spec_amend_sha)` ∪ перенесённые прежние пути, `spec_sha` = вершина правки, поля цикла очищены, `spec_amended_sha` записан; при таймауте git `approve` отклонён и договор не записан.
4. Полный круг `review(CHANGES, spec) → spec → spec_review(OK) → code → checks → review`: история кода цела (`result_sha` — предок `new_spec_sha`), `spec_sha = new_spec_sha`, новый `approval_id`, TDD не запускался, `acceptance_vacuous` нет.
5. Сдача `code` без коммитов после правки → `checks`, `result_sha = new_spec_sha`; сдача не от правленой спеки → правило 35.
6. Писатель спеки добавил код в правку → правило 15, `spec_attempts += 1`.
7. База писателя в цикле правки (п. 6.1): после `spec_review CHANGES` повторный `delegate --level spec` без `--from` стартует от `result_sha` первой редакции v1 (v2 строится поверх v1), так же `--from <v1>`; `--fresh`, `--from <sha не потомок pre_spec_amend_sha>` и `--from <потомок со смешанным кодом>` → `spec-amend-base-mismatch` до `store.insert`, в отказе команда с подставленной базой; после правила 15 (в правку попал код) база без `--from` откатывается к `pre_spec_amend_sha`.
8. `fix` с принятой спекой: после возврата `route = feature`, `kind` договора `behavior_change`, лимиты маршрута не срабатывают на docs-коммит.
9. Вторая правка подряд до новой сдачи кода: `pre_spec_amend_sha` = `spec_amended_sha`; при более новой завершённой кодовой делегации-потомке — её `result_sha` (PLUG-480, приёмка п. 2).
10. Правка договора приёмки писателем спеки в цикле правки → правило 13 (`spec → spec`, `spec_attempts += 1`, поля цикла сохраняются, `spec_amend_design_pass` НЕ ставится).
11. `owner_gate` (`pre_code`) → `design` по правилу 26, `resume --target design` из `blocked` по правилу 76 и `acceptance_vacuous` → `design` по правилу 81 в цикле правки: поля цикла сохранены, `spec_amended_sha` не записан, `spec_amend_design_pass = true`; следующий `design → spec` со сдачей docs-коммита поверх `pre_spec_amend_sha` не даёт правила 15; `spec_review OK` после этого запускает предпроверку TDD.
12. `resume --target code` из `blocked` на `spec`/`spec_review` в цикле правки: договор восстановлен (`spec_sha = previous_spec_sha`, прежние пути, новый `approval_id` от владельца), записан `spec_amend_aborted_base_sha = pre_spec_amend_sha`, поля цикла очищены, `spec_amended_sha` не записан, запись истории `outcome: "aborted"`; следующий запуск `code` без явного `--from` стартует с `continue_from = pre_spec_amend_sha` (игнорируя отклонённый docs-коммит писателя спеки), проходит `spec-gate` / `verifyReleaseDocumentsGate` без `drift`, а после принятой сдачи `code` поле `spec_amend_aborted_base_sha` очищается; сдача `code` без коммитов → правило 35. Без `previous_spec_sha` договор остаётся отозванным.

**Гейт и дрейф (`tests/spec-before-code-gate.test.ts` и соседние):**
1. Смешанный коммит задел файл договора, правка его не трогает: `attach.driftPaths` содержит файл, промпт называет команду полного диффа, после `OK` договор обновлён, файл в `spec_path`.
2. Старое ревью без `driftPaths` при том же дрейфе → договор прежний, причина `drift`.
3. Смешанный коммит задел нормативный файл вне договора → он в `driftPaths` и после принятия в договоре.
4. Диапазон ревью с кодом → `spec-review-invalid-range` до `store.insert` (запрет не ослаблен).
5. Новый `headSha` не потомок прежней редакции → замена отклонена.
6. Таймаут git при расчёте дрейфа → отказ, договор не меняется.
7. Отозванный договор + цикл правки: база из `previous_spec_sha`; без цикла правки (докодовая пересдача) поведение прежнее.
8. Подсказки П1–П4 с настоящими SHA, без плейсхолдеров и без `approve` в `auto`; `--fresh` только без сданного кода.
9. Выкладка: дрейф после правки не срабатывает; вершина без docs-коммита правки отклоняется; подсказка с `--from <publishedSha>`.

**Наблюдатель-сверка (`tests/shadow-reconcile*.test.ts`)** — §32.5.8, тесты 12–21 (тест 21 — PLUG-480).

**Политика (`tests/policy*.test.ts`):** нет поля → 6; 1 и 20 принимаются; 0, 21, 2.5, `"6"`, `null`, `true` → предупреждение и 6, политика валидна; смена значения действует на следующий переход.

#### Восстановление цикла правки при потерянной кодовой вершине (PLUG-480)

Решение — [ADR-0059](../adr/0059-orchestrator-spec-amend-recovery.md), дополнение к подразделу «Правка спецификации после кода (PLUG-432)» выше. Синхронно с [orchestrator.md §35.10](orchestrator.md) (там — краткое изложение и ссылка сюда). **Нормативный программный контракт — этот подраздел**; при расхождении с `orchestrator.md` действует он. Пункты ниже уточняют подраздел PLUG-432 там, где он опирался только на `task.result_sha`.

**Зачем.** После recovery / replant строки очереди `task_queue.result_sha` бывает `NULL`, хотя в `delegations` лежит завершённый кодовый итог `C` — потомок принятой редакции `S1`. Тогда `delegate --level spec --from <M>` от свежей `main` открывал цикл с `pre_spec_amend_sha = M`; `spec_review` обязан брать `baseSha = pre_spec_amend_sha`, `computeSpecDriftPaths(S1, M)` давал `not-ancestor`, ревью не раздавалось, а штатного выхода из `spec/running` не было (форма PLUG-453).

Обозначения: `S1` — базовая редакция договора; `C` — доказанная кодовая вершина задачи; `M` — база, записанная или предложенная как `pre_spec_amend_sha`; `S2` — коммит писателя спеки в цикле; `pre` — текущий `payload.pre_spec_amend_sha`. «`X` — чистый docs-потомок `Y`» = `X === Y` либо (`git merge-base --is-ancestor Y X` даёт `0` и `inspectSpecReviewRange(Y, X).ok === true`).

##### 1. Доказанная кодовая вершина — `findVerifiedCodeTip` (`src/spec-gate.ts`) [new]

```ts
export async function findVerifiedCodeTip(
  store: DelegationStore, cmd: CmdRunner, repoRoot: string,
  task: TaskQueueRow, policy: Policy | null | undefined,
  opts?: { baselineSha?: string | null },
): Promise<
  | { ok: true; sha: string; source: CodeTipSource; delegationId?: number; candidates: string[] }
  | { ok: true; sha: null; candidates: [] }                       // сданного кода нет
  | { ok: false; reason: "git-error"; detail: string }
  | { ok: false; reason: "ambiguous"; candidates: string[] }       // расходящиеся вершины
>;
type CodeTipSource = "spec_amended_sha" | "result_sha" | "payload.result_sha" | "delegation";
```

Зависимости без цикла импортов: проверка «настоящий SHA» (`isRealResultSha`, сейчас приватная в `src/workgraph.ts`) переносится в `src/spec-gate.ts` и экспортируется оттуда, `workgraph.ts` импортирует её; роль уровня — `levelRole` (`src/shadow-reconcile.ts`), признак уровня спеки — `isSpecLevel` (`src/policy.ts`). `spec-gate.ts` не импортирует `workgraph.ts`.

1. **`S1` (`baselineSha`).** Если не передан — первый реальный 40-hex SHA из `task_spec_contracts.spec_sha`, `payload.previous_spec_sha`, `task.spec_sha`, `payload.spec_sha` (синтетические `sha-*` не берутся). Нет ни одного — фильтр предка пропускается.
2. **Кандидаты** (все сразу, без приоритета, дубли по SHA схлопываются, источник — первый по порядку перечисления):
   1) `payload.spec_amended_sha` (40 hex, не `sha-code-*`);
   2) `task.result_sha`, если `isRealResultSha`;
   3) `payload.result_sha`, если `isRealResultSha`;
   4) `result_sha` строк `store.delegationsByTask(KEY)` со `status === "done"`, `levelRole(row.level, policy) === "executor"`, `!isSpecLevel(policy, row.level)` и 40-hex `result_sha` — не больше 20 новейших по `(finished_at ?? updated_at) DESC, id DESC`.
3. **Фильтр.** Для каждого кандидата `k`: `git rev-parse --verify <k>^{commit}` (нет объекта → кандидат выбрасывается); при известном `S1` — `git merge-base --is-ancestor <S1> <k>` (`0` — остаётся, `1` — выбрасывается: код до принятой редакции вершиной правки не бывает). Таймаут, системная ошибка или иной код выхода в любой проверке → `{ ok: false, reason: "git-error" }` (**fail-closed**: неизвестное не равно «не предок» и не равно «нет кода»).
4. **Явный выбор при расхождении.** Если в `payload.spec_amend_code_tip` записан выбор (`{ sha, rejected: string[], chosen_by, at }`, п. 4.4) и `sha` прошёл фильтр — кандидаты из `rejected`, не являющиеся предками `sha`, выбрасываются. Новые кандидаты (не из `rejected`) участвуют на общих основаниях.
5. **Выбор максимума (детерминированно, без опоры на приоритет источника или время).** Кандидатов не осталось → `{ ok: true, sha: null }`. Иначе:
   1) упорядочить оставшихся по `(finished_at ?? updated_at) DESC, id DESC` для делегирований, payload-кандидаты — после них в порядке п. 2;
   2) `T` = первый; для каждого следующего `k`: если `--is-ancestor <T> <k>` = `0`, то `T = k`;
   3) проверка: каждый кандидат `k ≠ T` обязан дать `--is-ancestor <k> <T>` = `0`. Да — `{ ok: true, sha: T, source, delegationId?, candidates }`. Нет — `{ ok: false, reason: "ambiguous", candidates: [T, …кандидаты, не являющиеся предками T] }`.
   Если единственный максимум существует, шаг 2 гарантированно приходит к нему (каждый кандидат — его предок), поэтому результат не зависит от порядка; шаги 2–3 — не больше `2n` вызовов git.
6. **Следствие для второй правки подряд.** Прежнее правило «`pre_spec_amend_sha = spec_amended_sha ?? result_sha`» заменяется максимумом п. 5: `spec_amended_sha = A` выигрывает, только если более новый код — его предок; завершённая кодовая делегация `C2`, потомок `A`, выигрывает у `A` даже при `result_sha = NULL`. В `shadow` `spec_amended_sha` после следующей сдачи кода не очищается — это безопасно, он остаётся одним из кандидатов.

##### 2. Допустимая база цикла (`isAdmissibleAmendBase`, `src/spec-gate.ts`) [new]

`M` допустим как `pre_spec_amend_sha` тогда и только тогда, когда `findVerifiedCodeTip` вернул `sha = C` и `M` — чистый docs-потомок `C`. Отсюда минимум `git merge-base --is-ancestor <C> <M>`; одного `--is-ancestor <S1> <M>` недостаточно: `M`, содержащий `S1`, но не `C` (например, `S1` влит в `main`, а `C` живёт только в ветке задачи), **не** допустим. Без `C` (`sha: null`) цикл после кода не открывается (докодовый порядок PLUG-441 п. 5); уже открытый цикл без `C` проверяется по п. 4.2.

**При открытии цикла всегда пишется `pre_spec_amend_sha = C`** (а не переданный `--from`). Чистый docs-потомок `X` от `C`, переданный в `--from`, остаётся базой **писателя** (`resolveSpecAmendBase` уже допускает чистых docs-потомков `pre`, подраздел PLUG-432 п. 6.1), но не базой ревью.

##### 3. Открытие цикла без невалидной базы

1. **`strict` — `beginSpecAmend` / `applySpecAmendLifecycleToPayload` (`src/workgraph.ts`).** Новый аргумент `verifiedCodeTip?: string | null`. Цикл открывается при `toNode === "spec"`, отсутствии `pre` и `verifiedCodeTip` — 40-hex SHA; тогда `pre_spec_amend_sha = verifiedCodeTip` (п. 2 подраздела PLUG-432 «`spec_amended_sha ?? result_sha`» больше не применяется). Все боевые места вызова вычисляют `findVerifiedCodeTip` **до** CAS и передают итог:
   - `runRejectInner` (узлы `code`, `checks`, `review`, `design_check`, `owner_gate` `pre_release`, цель `spec`) и `runResume` (правило 76, цель `spec`): `git-error` → отказ `git-error` без перехода; `ambiguous` → отказ `spec-amend-code-tip-ambiguous` [new] без перехода, в ответе кандидаты и команды п. 4.4; `sha: null` → переход по матрице без открытия цикла (как раньше без `result_sha`).
   - `advanceActiveTask`, ветки `review` (правило 85) и `design_check` (правило 86): `git-error` → `return false` (ждать следующего такта `run-queue`), `ambiguous` → без перехода, `payload.spec_gate_error = "spec-amend-code-tip-ambiguous"`, `spec_gate_hint` — команды п. 4.4; `sha: null` → переход без цикла.
   Значение `undefined` допустимо только в модульных тестах чистой функции и сохраняет поведение r34.30; боевой вызов без аргумента — дефект.
2. **`shadow` — `observeShadowDelegate` (`server.ts`) → `shadowObserveDelegate` → `shadowFollow` → `applyShadowSpecAmendLifecycle` (`src/shadow-reconcile.ts`).** Перед синхронным `shadowObserveDelegate` для уровня спеки (`isSpecLevel`), узла задачи не `spec` и отсутствия `pre` сервер вычисляет `findVerifiedCodeTip` и передаёт `verifiedCodeTip` в опциях. Синхронная функция открывает цикл **только** с `pre_spec_amend_sha = verifiedCodeTip`; `continue_from` делегирования базой цикла не становится никогда. `git-error`/`ambiguous`/`sha: null` → цикл не открывается, зеркало следует узлу как раньше, в `task_transitions` пишется `reason: "spec-amend-open-skipped:<git-error|ambiguous|no-code>"`. Без опции (синхронные модульные тесты) — запасной путь: `task.result_sha`, если `isRealShadowResultSha`, иначе цикл не открывается.
3. **`runDelegate` (`src/delegate.ts`), `--level spec` при отсутствии `pre`, наличии `S1` и `C`** (проверка — до `store.insert` и без спавна):
   - `--from <X>`: `X` разрешается в коммит и является чистым docs-потомком `C` → раздача от `X` (цикл откроется с `pre = C`); иначе (в том числе `M` — потомок `S1`, но не `C`) → `spec-amend-base-mismatch` с командой `bb orchestrator delegate <KEY> --level spec --from <C>`;
   - `--fresh` → тот же отказ;
   - без `--from`: `continuePoint`, который не является чистым docs-потомком `C`, заменяется на `C`;
   - `git-error` при поиске `C` или проверке `X` → `spec-amend-base-mismatch` с причиной `git-error`; `ambiguous` → `spec-amend-code-tip-ambiguous` с командами п. 4.4.
   Без `C` (`sha: null`) `--from` и `--fresh` работают по докодовым правилам PLUG-441.

##### 4. Восстановление застрявшей задачи — `recoverSpecAmendState` (`src/workgraph.ts`) [new]

```ts
export async function recoverSpecAmendState(deps, task, opts: {
  actor: string; codeTip?: string; dryRun?: boolean;
}): Promise<
  | { ok: true; outcome: "already-valid" | "recovered" | "reset" | "not-active" | "code-tip-selected";
      preSpecAmendSha?: string; task: TaskQueueRow; nextCommand?: string; nextStep: string }
  | { ok: false; reason: "git-error" | "spec-amend-code-tip-ambiguous" | "code-tip-invalid";
      candidates?: string[]; nextCommand?: string; nextStep: string }
>;
```

1. **Нет `pre`** → `not-active` (без записи), кроме случая `codeTip` (п. 4.4).
2. **Проверка `pre = M`.** `tip = findVerifiedCodeTip(...)`:
   - `git-error` → `{ ok: false, reason: "git-error" }`, ни `task_queue`, ни `payload` не меняются;
   - `ambiguous` и нет `codeTip` → `{ ok: false, reason: "spec-amend-code-tip-ambiguous", candidates }`, ничего не меняется;
   - `tip.sha = C`: `M` допустим по п. 2 (`M` — чистый docs-потомок `C`; проверки git с `git-error` → fail-closed) → `already-valid`, без записи. `M` — предок `C` (устаревшая вершина), неродственный `C` или не коммит → исход `recovered`;
   - `tip.sha = null`: `M` — коммит и (при известном `S1`) потомок `S1` → `already-valid` (наследие без кода); иначе → исход `reset`.
3. **Запись** — одна CAS-транзакция `store.transitionTask({ expectedNode: task.node, expectedStatus: task.status, toNode: task.node, toStatus: task.status, actor, reason, updates })` с `updates.entered_at = task.entered_at` (самопереход не перезапускает таймеры узла); проигрыш CAS → `invalid-status` (повторить по свежему состоянию). Узел, статус, ветка задачи и договор не меняются, `dequeue` не вызывается.
   - **`recovered`:** `payload.pre_spec_amend_sha = C`; при отсутствии `previous_spec_sha` и известном `S1` — `previous_spec_sha = S1`; удаляются `spec_review_verdict`, `spec_review_blockers`, `spec_gate_error`, `spec_gate_hint`; `updates.result_sha = C`, если `task.result_sha` не `isRealResultSha`; в `spec_amend_history` (не больше 10) — `{ pre_sha: C, replaced_invalid_pre_sha: M, previous_spec_sha, spec_sha: null, at, outcome: "recovered", actor }`; `reason: "spec-amend-base-recovered"`, `task_transitions.payload` — `{ event: "spec_amend_recovered", invalid_pre_spec_amend_sha: M, recovered_pre_spec_amend_sha: C, previous_spec_sha, invalid_reason }`.
   - **`reset`:** запись истории `{ pre_sha: M, previous_spec_sha, spec_sha: null, at, outcome: "reset", reason, actor }`; `clearSpecAmendCycleFields(payload)` и удаление `spec_gate_error`, `spec_gate_hint`, `spec_review_verdict`, `spec_review_blockers` **без** записи `spec_amended_sha`; договор не трогается (в `shadow` действующий `S1` сохраняется; в `strict` отозванный договор остаётся отозванным до штатного `spec_review`); `reason: "spec-amend-cycle-reset"`.
4. **Явный выбор вершины при `ambiguous` (`codeTip`).** `codeTip` обязан быть одним из `candidates` последнего `ambiguous`-ответа, пересчитанного в этом же вызове; иначе `code-tip-invalid`. Тогда в той же CAS-записи — `payload.spec_amend_code_tip = { sha: codeTip, rejected: candidates \ {codeTip}, chosen_by: actor, at }`, `reason: "spec-amend-code-tip-selected"`, `updates.result_sha = codeTip`, если `task.result_sha` не `isRealResultSha`; затем повторная проверка п. 2 уже с выбранной вершиной (при открытом цикле — `recovered`/`already-valid` в той же транзакции, без открытого — исход `code-tip-selected`).
5. **`dryRun`** (read-only потребители п. 6) — вычисление исхода и эффективной базы без записи.

##### 5. Следующий шаг — `specAmendNextStep` (`src/workgraph.ts`) [new]

Единственный источник `nextCommand`/`nextStep` для `recover-spec-amend`, отказов `runDelegate` после автовосстановления (п. 6) и подсказок гейта в цикле правки. Готовые команды — с настоящими ключом и SHA.

1. **Кандидат правки `S2`** — `result_sha` новейшей завершённой делегации уровня спеки (`isSpecLevel`) этой задачи с `created_at >= spec_amend_started_at` (нет поля — `0`) и `result_sha !== pre`. `S2` **годен**, если `S2` — чистый docs-потомок `pre` (п. 2 обозначений), то есть `inspectSpecReviewRange(pre, S2).ok`. `git-error` в проверке трактуется как «не годен» — путь переписывания всегда допустим, потому что `--from <pre>` проходит `resolveSpecAmendBase` (`X === pre`).
2. **Исходы `recovered` и `already-valid`:**

   | Режим, узел | `S2` годен | `S2` нет или не годен |
   |---|---|---|
   | `shadow` (любой узел цикла) | `bb orchestrator delegate <KEY> --level review --kind spec_review --base-sha <pre> --from <S2>` | `bb orchestrator delegate <KEY> --level spec --from <pre>` |
   | `strict`, `spec` | `bb orchestrator run-queue` (ветка `case "spec"` принимает `S2` против восстановленного `pre`) | `bb orchestrator delegate <KEY> --level spec --from <pre>` (исключение PLUG-441 п. 5) |
   | `strict`, `spec_review` | `bb orchestrator run-queue` | `bb orchestrator reject <KEY> --target spec --reason spec-amend-base-recovered` (правило 83; цикл продолжается, `pre` сохраняется), `nextStep` называет второй шаг `delegate <KEY> --level spec --from <pre>` |
   | `strict`, иной узел или статус | `nextCommand` нет; `nextStep`: база восстановлена, узел продолжает штатный порядок (`blocked` — `resume` владельца), `bb orchestrator status <KEY>` | то же |

   Так ошибочный `S2` поверх неродственной `M` (форма PLUG-453) после восстановления никогда не предлагается в ревью повторно: `inspectSpecReviewRange(C, S2)` не `ok`, предлагается переписывание от `C`.
3. **`reset`:** `shadow` и `strict` на `spec` — `bb orchestrator delegate <KEY> --level spec` (докодовое продолжение без `--from`); `strict` на `spec_review` — `bb orchestrator run-queue`; иначе — как последняя строка таблицы.
4. **`not-active`:** `nextCommand` нет; `nextStep` — «цикл правки не открыт, восстанавливать нечего; узел `<node>/<status>`».
5. **`code-tip-selected`:** `shadow` — `bb orchestrator delegate <KEY> --level spec --from <C>`; `strict` — подсказка П4 подраздела PLUG-432 (`reject <KEY> --target spec …`) для узлов `code`/`checks`/`review`/`design_check`, иначе последняя строка таблицы.
6. **Отказы:** `git-error` → `nextCommand = bb orchestrator recover-spec-amend <KEY>` (повтор); `spec-amend-code-tip-ambiguous` → `nextCommand` нет, `nextStep` перечисляет кандидатов (новейшие первыми) с командой `bb orchestrator recover-spec-amend <KEY> --code-tip <sha>` для каждого — выбор делает координатор или владелец, исход аудируется (п. 4.4).

##### 6. Точки вызова

1. **CLI и RPC `recover-spec-amend`** [new] — `bb orchestrator recover-spec-amend <KEY> [--code-tip <sha>] [--json]`, RPC `recover-spec-amend` с тем же обработчиком `runRecoverSpecAmend` (`server.ts`, по образцу `reroute` §29.9): `workGraphMode === "off"` → `graph-disabled`; вызывающий — владелец (без `BB_THREAD_ID`) или координатор задачи (`callerThreadId === task.coordinator_thread_id`), иначе `permission-denied: owner-or-coordinator-only`; активное делегирование (`store.hasActiveDelegation`) → `task-busy` с `bb orchestrator cancel <id>`. Вывод: исход, прежняя и новая база, `nextCommand`, `nextStep` (п. 5).
2. **Автовосстановление** (`recoverSpecAmendState` с `actor` вызывающего пути, до проверки базы):
   - `runDelegate`: `isSpecLevel` — до `resolveSpecAmendBase`; `--kind spec_review` и автораспознанный `spec_review` (§35.8 п. 1) — до сравнения `baseSha` с `pre` и `computeSpecDriftPaths`. Если после восстановления явный `--base-sha` не равен новой `pre`, отказ `spec-review-invalid-range` (причина `amend-base-mismatch`) несёт `nextCommand` из `specAmendNextStep` — никогда не повтор прежней `M`. Отказ `ok: false` восстановления (`git-error`, `ambiguous`) → раздача отклоняется с тем же кодом до `store.insert`.
   - `advanceActiveTask` (`run-queue`), ветки `case "spec"` и `case "spec_review"`: `git-error` → `return false`; `ambiguous` → `spec_gate_error`/`spec_gate_hint` без перехода. Теневой проход `run-queue` (§32.5.9) вызывает восстановление только с `dryRun` и ничего не пишет.
   - `runApprove`, `owner_gate` (`pre_code`) при `pre`: до `computeSpecDriftPaths`; `ok: false` → отказ `approve` с причиной, шлюз и договор не меняются.
   - `runRejectInner` и `runResume` восстановление не вызывают: при открытом цикле `pre` не перезаписывается (п. 1 `beginSpecAmend`), невалидный `pre` чинится следующим `delegate`/`run-queue`/`recover-spec-amend`.
3. **Read-only потребители** — `verifySpecBeforeCodeGate`, `autoSpecReviewHint` (`src/spec-gate.ts`): только `dryRun`, SQLite не меняется (§32.5.9); подсказка — из `specAmendNextStep` по эффективной базе; `git-error` → отказ гейта.

##### 7. Сохранённые защиты и ADR

1. `inspectSpecReviewRange`, `computeSpecDriftPaths`, `reviewedContractPaths`, проверка предка при замене договора (`materializeSpecReviewContractOnVerdict`, `findAcceptedSpecReview`), перенос прежних путей через `contractPathState` и незачёт `spec_review` как кодового ревью (§35.8 п. 1) — **без изменений**. Восстановление меняет только `pre` (и пустой `result_sha`), не диапазоны и не правила.
2. Net diff `inspectSpecReviewRange` — `git diff --name-only --no-renames <baseSha> <headSha>` (как `git log --no-merges --no-renames`, `computeSpecDriftPaths`, `contractPathState`): при переименовании или замене ADR поверх базы `C`, содержащей старый ADR, в `specPaths` попадают оба пути; `reviewedContractPaths` не переносит удалённый старый путь, договор получает новый ADR (или `adr_path = ""` при чистом удалении); `materializeSpecReviewContractOnVerdict` синхронизирует `payload.adr_path`; узел `spec` пишет в `payload` только пути, существующие в `specSha`.

##### 8. Приёмка (через настоящие входы §19.7)

**Вершина и база (`tests/spec-gate*.test.ts`):**
1. Форма PLUG-453: `S1`, завершённая кодовая делегация `C` (потомок `S1`), `result_sha = NULL` → `findVerifiedCodeTip = C`, `source: "delegation"`.
2. `spec_amended_sha = A` + более новая завершённая делегация `C2` (потомок `A`) + `result_sha = NULL` → `C2`; обратный порядок (`C` — предок `A`) → `A`.
3. Расходящиеся `A` и `C2` → `ambiguous` с обоими кандидатами; после `recover-spec-amend --code-tip <C2>` → `C2`, запись `spec-amend-code-tip-selected`; `--code-tip` не из кандидатов → `code-tip-invalid`.
4. Кандидат до `S1` (не потомок) выбрасывается; таймаут git в любой проверке → `git-error`.
5. `S1` — предок `M`, `C` — не предок `M` → `M` не допустим (п. 2): ни как база открытия, ни как `already-valid`.

**Открытие (`tests/delegate.test.ts`, `tests/shadow-reconcile.test.ts`, `tests/workgraph.test.ts`):**
6. Форма PLUG-453, `delegate --level spec --from <M>` от неродственной `main` и от `main`, содержащей `S1`, но не `C` → `spec-amend-base-mismatch` до `store.insert` с `--from <C>`; `--from <C>` и `--from <чистый docs-потомок C>` проходят, цикл открыт с `pre = C`; `spec_review` от `C` материализует договор; циклического `spec-review-invalid-range` нет.
7. `shadow`: наблюдение делегации с `continue_from = M` пишет `pre = C`, не `M`; при `git-error` — `spec-amend-open-skipped:git-error`, цикл не открыт.
8. `strict`: `reject --target spec` из `review` при `result_sha = NULL` и завершённой кодовой делегации `C` → `pre = C`; при `ambiguous` — отказ без перехода.

**Восстановление (`tests/workgraph.test.ts`, `tests/cli.test.ts`):**
9. Застрявшая строка (`spec/running`, `result_sha = NULL`, `pre = M` неродственный, `previous_spec_sha = S1`, делегация `C`) → `recover-spec-amend` (CLI и RPC), а также автоматически `delegate --level spec`, `delegate --level review --kind spec_review`, `run-queue`: `pre = C`, `result_sha = C`, `spec-amend-base-recovered` в `task_transitions` и истории, `entered_at` прежний, `dequeue` не вызывается.
10. То же с `pre = M`, где `M` — потомок `S1`, но не `C` → `recovered` (не `already-valid`).
11. Ошибочный `S2` поверх `M` уже есть: `nextCommand` = `delegate <KEY> --level spec --from <C>` (не `spec_review`); явный `spec_review --base-sha <M> --from <S2>` после автовосстановления → отказ с той же командой. Годный `S2` поверх `C` → `nextCommand` = `spec_review --base-sha <C> --from <S2>`.
12. `strict`: на `spec` — `run-queue` / `delegate --level spec --from <C>` по таблице п. 5; на `spec_review` с негодным `S2` — `reject <KEY> --target spec --reason spec-amend-base-recovered`, после него `delegate --level spec --from <C>` проходит.
13. Нет `C` → `reset` (`spec-amend-cycle-reset`, договор `S1` цел), `nextCommand` = `delegate <KEY> --level spec`; валидный цикл → `already-valid` без записи; нет цикла → `not-active` без `nextCommand`; `git-error` → без записи, `nextCommand` = повтор; чужой тред → `permission-denied`; активная делегация → `task-busy`; `off` → `graph-disabled`.

**Защиты (`tests/spec-before-code-gate.test.ts`):**
14. Код в `C..S2` → `spec-review-invalid-range` (`blocking-paths`); непокрытый `driftPaths` в `S1..C` → `drift`; изменённый carry-forward документ → отказ; `S2` не потомок `S1` → замена договора отклонена.
15. `git mv` старого ADR в новый поверх `C` (высокая схожесть) → оба пути в `specPaths`, договор с новым `adr_path`; чистое удаление → `adr_path = ""`.

## 32. Ревизия 34: порядок реализации и режимы графа задач

Сначала журнал и очередь в базе, затем репетиция пути с подставными агентами, и только затем живые прогоны.

### 32.1 Режимы работы графа задач (off, shadow, strict)

Управление графом регулируется настройкой режима `workGraph`:
- **`off` (по умолчанию):** полная совместимость с r33. Очередь `task_queue` не ведётся, команды `delegate`, `merge`, `release` работают в классическом ручном режиме координатора. Наблюдатель в проектах с режимом `off` полностью отключён и не производит никаких записей в базу данных (правило абсолютного молчания, §32.2).
- **`shadow` (пассивный режим аудита и зеркалирования, Б4):** таблицы `task_queue` и `task_transitions` ведутся, команды очереди `enqueue`, `dequeue`, `defer`, `reject`, `resume`, `approve`, `reroute` (§29.9), `release-note`, `run-queue` функционируют. Прямые вызовы команд `delegate`, `merge`, `release` не блокируются и выполняются в штатном режиме.
  Scope зеркалирования:
  - Для задач, зарегистрированных в `task_queue`: каждое ручное действие координатора (`delegate`, `merge`, `release`) зеркалируется в `task_transitions` (с актором `shadow:coordinator` / `shadow:machine`), а конвейер графа параллельно вычисляет и протоколирует в `task_queue.payload.shadow_eval`:
    1) `would_allow: delegate` / `would_reject: invalid_node`: соответствует ли раздача координатора текущему узлу графа;
    2) `would_transition: { from_node, to_node, event }`: какой машинный переход выполнил бы граф при автоматическом продвижении;
    3) `would_reject: { reason }`: какие действия исполнителя или координатора граф забраковал бы (например, сдача без коммита, изменение договора приёмки, нарушение рамок маршрута `fix`, пропуск тестов `checks`, отсутствие ревью);
    4) `would_allow: release` / `would_block: { reason }`: допустил бы граф выкладку релиза или заблокировал бы её по гейтам готовности.
  - Для ручных вызовов `delegate`, `merge`, `release` по задачам, **НЕ зарегистрированным в `task_queue`** (строго для проектов, находящихся в режиме `shadow`): первый ручной `delegate` принимает задачу в очередь по §32.5.1 (PLUG-398). Если приём невозможен (нет ключа задачи трекера, проект не определён), плагин не создаёт запись в `task_queue`, но логирует в аудит `task_transitions` служебную запись о внеочередном действии (с маркерами `'none'` в NOT NULL колонках схемы, §27.1): `actor: "shadow:coordinator"`, `from_node: "none"`, `to_node: "none"`, `from_status: "none"`, `to_status: "none"`, `reason: "task-not-enqueued"`, `payload: JSON({ event: "manual_command", command, would_reject: "graph-required" })`.
  Для задач в очереди после оценки зеркало следует в фактический узел (§32.5.2), конечные статусы синхронизируются с трекером (§32.5.4), а готовность проекта к `strict` определяется отчётом сверки (§32.5.5).
- **`strict` (строгий режим графа задач):** закон «задачу ведёт код, а не агент». Любая задача проекта обязана управляться через граф:
  1) Прямые вызовы команд `bb orchestrator delegate <KEY>`, `bb orchestrator merge <KEY>` (включая `merge <delegationId>`, где проверяется задача раздачи) и `bb orchestrator release <KEY>` вне сервиса `run-queue` **СТРОГО БЛОКИРУЮТСЯ**:
     - если задача `<KEY>` отсутствует в `task_queue`: отказ `graph-required: задача <KEY> не зарегистрирована в очереди графа; поставь задачу через bb orchestrator enqueue <KEY>`;
     - если задача `<KEY>` зарегистрирована в `task_queue` со статусом `done`: прямой вызов запрещён, отказ `graph-managed: задача <KEY> завершена (done); для повторной доработки выполни bb orchestrator enqueue <KEY>`;
     - если задача `<KEY>` зарегистрирована в `task_queue` со статусом, отличным от `done`: отказ `graph-managed: задача <KEY> управляется графом (текущее состояние: node=<node>, status=<status>). Прямой вызов запрещён; продвижение выполняется конвейером run-queue`.
     (Исключение: локальные помощники координатора `orchestrator_helper` по §19.1 не требуют задачи в трекере и выполняются вне очереди).
     (Исключение восстановления узла `spec`, r34.16: прямой `delegate <KEY> --level spec` (CLI и инструмент/RPC `orchestrator_delegate`) разрешён исключительно при одновременном выполнении условий: задача в `task_queue` стоит в `node = 'spec'`, `status = 'running'` и у задачи нет активного делегирования (`dispatching`/`running`). Это шаг 2 двухшагового восстановления после отказа spec-gate (§31.9 п.5): в production нет диспетчера узлов графа, и без исключения задача после `reject --target spec` осталась бы в тупике. Другие уровни и `--level spec` на других узлах и статусах отклоняются `graph-managed`; на `merge` и `release` исключение не распространяется).
  2) Постановка и повторная постановка в очередь (`enqueue <KEY> [--force-reset-branch]`):
     - Если задача с ключом `<KEY>` уже существует в `task_queue` в активном статусе (например, `running`, `queued`, `blocked`, `stalled`): повторный вызов `enqueue <KEY>` немедленно отклоняется с ошибкой `task-already-enqueued: задача <KEY> уже находится в очереди (текущее состояние: node=<node>, status=<status>); повторная постановка допустима только после завершения (status=done) либо отмены (status=cancelled)`. (Исключение: обновление договора приёмки через `enqueue <KEY> --acceptance <файл|текст>` владельцем для маршрутов `fix` и `simple` при нахождении в `waiting_approval` или `deferred` на узле `owner_gate` по §31.5; для маршрута `feature` изменение договора через `enqueue --acceptance` отклоняется с ошибкой `acceptance-contract-immutable: для маршрута feature договор формируется и изменяется исключительно архитектором на узле design через reject --target design`).
     - Синхронная проверка чистоты имени функциональной ветки (для новой задачи и для повторной постановки из `done`/`cancelled`):
       * Для маршрута `research` ветка не создаётся (`branch = NULL`), проверка git пропускается.
       * Для маршрутов с кодом и документацией:
         - при повторной постановке задачи из `done` или `cancelled`: плагин проверяет и сбрасывает СТРОГО сохранённое имя функциональной ветки `task_queue.branch` (если `branch IS NULL`, имя вычисляется по §27.1 и записывается в `branch`);
         - при начальной постановке новой задачи: имя `<branch>` вычисляется по правилам §27.1 (`bb/<KEY>-<slug>`).
       * Проверка наличия ветки: сервис проверяет наличие локальной ветки `refs/heads/<branch>` и удалённой ветки в origin (`git ls-remote --heads origin refs/heads/<branch>`).
         - Если ветка отсутствует и локально, и в origin (ветка ещё не существовала или была штатно удалена): проверка пропускается, имя `<branch>` фиксируется в `task_queue.branch`, а сама ветка создаётся заново при старте конвейера.
         - Если ветка существует локально или в origin: перед проверкой плагин выполняет `git fetch origin refs/heads/<branch>` (если ветка есть в origin). Выполняется синхронная проверка на вливание в целевую ветку `origin/<mergeBaseBranch>` ДЛЯ ОБЕИХ существующих вершин (локальной и origin):
           - Слияние считается подтверждённым, если для каждой существующей вершины (`HEAD` локальной ветки и `origin/<branch>`) выполняется `git merge-base --is-ancestor <sha> origin/<mergeBaseBranch>` ЛИБО при наличии влитого Pull Request по этой ветке (поиск PR в API провайдера по имени ветки `head: <branch>` или по сохранённому `task_queue.payload.pr_number`) со статусом `pullRequest.merged === true`: проверяемая вершина `<sha>` строго совпадает со слитой вершиной PR (`sha === pullRequest.headRefOid`) или является её предком (`git merge-base --is-ancestor <sha> pullRequest.headRefOid` истинно). Если на локальной ветке или в origin есть коммиты поверх слитого PR, слияние НЕ считается подтверждённым (защита от потери коммитов, добавленных после слияния PR). Закрытие PR без слияния или удаление ветки в origin признаком слияния НЕ ЯВЛЯЮТСЯ.
           - Если слияние подтверждено: плагин синхронно удаляет старую ветку при её наличии (локально `git branch -D <branch>`, в origin `git push origin --delete <branch>`, если удалённая ветка ещё существует).
           - Если слияние НЕ подтверждено у любой из существующих вершин:
             + если флаг `--force-reset-branch` НЕ указан: команда `enqueue` немедленно завершается с ошибкой (`exitCode ≠ 0`): `unmerged-branch-exists: прошлая ветка задачи <branch> не влита в целевую ветку; укажи флаг --force-reset-branch для принудительного архивирования и пересоздания`. Запись в SQLite НЕ ИЗМЕНЯЕТСЯ (для новой задачи запись не создаётся; для существующей — остаётся в статусе `done` или `cancelled`), задача в очередь НЕ ставится;
             + если флаг `--force-reset-branch` указан: плагин синхронно архивирует существующие вершины:
               1) если существует локальная ветка — архивирует её в тег `refs/tags/archive/<KEY>-force-reset-<ts>` и удаляет (`git branch -D <branch>`);
               2) если существует ветка в origin: если локальной ветки не было, либо origin опережает/разошёлся с локальной — архивирует вершину origin в тег `refs/tags/archive/<KEY>-remote-force-reset-<ts>`; затем удаляет ветку в origin (`git push origin --delete <branch>`).
     - Создание или обновление записи в SQLite при успешном `enqueue`:
       * для новой задачи: создаётся запись со статусом `queued`, узлом `start`, `branch = <branch>` (для `research` — `NULL`), `confirmation_mode` записывается строго вычисленный по правилам разрешения §29.3, аргументами CLI и нулевыми счётчиками; если передан флаг `--release-note "<текст>"`, значение записывается в `task_queue.release_note`; если передан флаг `--acceptance <файл|текст>`, текст договора сохраняется в `task_queue.payload.acceptance_text`;
       * для повторной постановки (`done` или `cancelled`): поля конфигурации (`route`, `level`, `priority`, `depends_on`), а также `confirmation_mode` (вычисленный по правилам разрешения §29.3) обновляются из переданных аргументов CLI; поля артефактов и состояния (`spec_sha`, `acceptance_sha`, `result_sha`, `interaction_id`, `node_alarm_at`, `deadline_at`, отметки `deferred_*`) сбрасываются в `NULL`; колонка `branch` сохраняет прежнее имя функциональной ветки задачи; поле `release_note` устанавливается из флага `--release-note` (или `NULL`, если не передан); в `payload` сохраняется `acceptance_text` из флага `--acceptance` (или `NULL`), остальные служебные поля `payload` сбрасываются; все 7 счётчиков попыток сбрасываются в 0; статус переводится в `queued`, узел в `start`, обновляются `entered_at`, `created_at`, `updated_at`.
     - Взятие задачи сервисом `run-queue` на узле `start`:
       * если функциональная ветка `<branch>` отсутствует локально: создаётся чистая ветка от `origin/<mergeBaseBranch>` (`git branch <branch> origin/<mergeBaseBranch>`);
       * если ветка `<branch>` уже существует локально: если `refs/heads/<branch>` равна `origin/<mergeBaseBranch>` или является её предком (ветка создана конвейером и ещё не модифицировалась): ветка переиспользуется;
       * если ветка уже существует и содержит коммиты, не являющиеся предками `origin/<mergeBaseBranch>`: конвейер переводит задачу в статус `stalled: branch-exists: ветка <branch> уже существует и содержит коммиты; проверь состояние ветки или выполни dequeue`.
     - Команды очереди в строгом режиме: управление задачами графа выполняется через набор команд `bb orchestrator`: `enqueue`, `dequeue`, `defer`, `reject`, `resume`, `approve`, `reroute` (§29.9), `release-note`, `run-queue`.
  3) Выкладка задачи (шаг 1 [orchestrator-release](orchestrator-release.md)) допускается исключительно при условии, что задача зарегистрирована в `task_queue` и её состояние строго равно `node = 'release', status = 'running'`.
  4) Координатор освобождается от ручной диспетчеризации — задача продвигается детерминированным конвейером по машинным доказательствам.

### 32.2 Режим графа задач на уровне проекта (PLUG-361)

Режим проекта задаёт продвижение задач по графу. Выделение рабочих копий и веток для параллельных координаторов одного проекта описано в [orchestrator §13.5](orchestrator.md#135-рабочая-копия-координатора) и действует независимо от режима графа.

Установка строгого режима `strict` глобально на весь стенд блокирует работу сторонних проектов, чьи координаторы ведут задачи по классической схеме без очереди (например, задачи проекта `NET`, где прямая раздача получала бы `would_reject: graph-required`). Для безопасной поэтапной эксплуатации стенда режим работы графа настраивается гранулярно на уровне каждого проекта.

1. **Иерархия настроек и наследование (единственный источник режима проекта):**
   - **Глобальный режим плагина (`workGraph`):** базовое значение настроек плагина (`'off' | 'shadow' | 'strict'`, по умолчанию `'off'`). Служит общесистемным значением по умолчанию для любого проекта стенда, у которого отсутствует индивидуальная настройка.
   - **Проектные переопределения (`workGraphProjects`):** JSON-словарь сопоставления идентификаторов проектов BB с режимами (`{ [projectId: string]: 'off' | 'shadow' | 'strict' }`), настраиваемый в конфигурации плагина. Это **единственный источник режима проекта** (вариант с хранением режима в `.bb/policy.json` исключён, так как файл репозитория доступен агентам для коммита и позволил бы агенту самостоятельно переключать режим).
   - **Функция разрешения режима (`resolveWorkGraphMode(projectId?: string | null)`):**
     1) Если передан валидный `projectId`, проверяется наличие переопределения в `workGraphProjects[projectId]`. При наличии валидного значения (`'off'`, `'shadow'`, `'strict'`) возвращается оно.
     2) Если переопределение для проекта отсутствует — возвращается глобальное значение настройки `workGraph` плагина (по умолчанию `'off'`).
     3) Если `projectId` не передан или не может быть вычислен по контексту задачи: возвращается глобальное значение `workGraph` плагина (по умолчанию `'off'`).

2. **Порядок определения проекта задачи (Task Project Resolution):**
   Для определения `projectId` задачи проверка выполняется строго по порядку:
   1) **Очередь графа (`task_queue`):** колонка `project_id` (или поле в `payload.project_id`), если задача зарегистрирована в очереди;
   2) **Делегирование (`delegations`):** колонка `project_id` из таблицы `delegations` по активному или последнему завершённому делегированию задачи;
   3) **Трекер задач (`tracker`):** запрос метаданных задачи через API трекера задач BB (`bb tasks` / `tracker.getTask(key)`), возвращающий `task.projectId`.
   Если `projectId` не удалось определить ни по одному из источников 1–3:
   - применяется глобальный режим `workGraph` плагина (по умолчанию `'off'`);
   - в журнал плагина логируется предупреждение: `orchestrator: task <KEY> project undetermined; falling back to global workGraph mode (<mode>)`.

3. **Поведение наблюдателя (`shadow`) при `workGraph: 'off'` в проекте:**
   - **Правило абсолютного молчания наблюдателя:** Для любого проекта, эффективный режим которого равен `'off'`, наблюдатель **НЕ ПИШЕТ НИЧЕГО** (полная тишина).
   - В таблицы `task_transitions` и `task_queue` не добавляется никаких записей (включая служебные строки о внеочередных действиях `none` / `task-not-enqueued`), конвейер `shadow_eval` не вызывается. Накладные расходы на аудит для проектов вне графа строго равны нулю.
   - Зеркалирование действий координатора (`recordShadowAction`) выполняется **ТОЛЬКО** для задач тех проектов, чей режим явно разрешён в `'shadow'`.

4. **Изоляция проектов в `strict` (невлияние на другие проекты стенда):**
   - Нахождение одного проекта в режиме `strict` (например, `proj_a`) **СТРОГО НЕ ВЛИЯЕТ** на операции координаторов и агентов других проектов стенда.
   - Функция контроля `assertGraphAllowsDirectAction` перед проверкой определяет `projectId` задачи по порядку п. 2 и запрашивает эффективный режим через `resolveWorkGraphMode(projectId)`.
   - Если проект задачи находится в `'off'`: прямой вызов `delegate`, `merge`, `release` выполняется штатно по классическому процессу r33 без проверки очереди и без отказа `graph-required`.
   - Если проект задачи находится в `'shadow'`: прямой вызов выполняется штатно и зеркалируется в `task_transitions`.
   - Блокирующий отказ `graph-required` (или `graph-managed`) генерируется **ИСКЛЮЧИТЕЛЬНО** для задач тех проектов, чей режим разрешён в `'strict'`.

5. **Обязательные тесты изоляции проектов:**
   1) **Тест молчания наблюдателя при `off`:** Прямая раздача (`delegate`), слияние (`merge`) или выкладка (`release`) по задаче проекта с `workGraph: 'off'` (даже если на том же стенде другой проект переведён в `shadow` или `strict`) оставляет таблицу `task_transitions` без изменений (0 новых строк, наблюдатель молчит).
   2) **Тест невлияния проекта в `strict` на другие проекты:** Стенд настроен с проектом `A` (`workGraph: 'strict'`) и проектом `B` (`workGraph: 'off'`). Прямой вызов `bb orchestrator delegate` по задаче проекта `B` без постановки в очередь завершается успешно, в то время как вызов по задаче проекта `A` немедленно отклоняется с ошибкой `graph-required`.
   3) **Тест задачи с неопределённым проектом:** Задача, чей проект не определён ни в очереди, ни в делегированиях, ни в трекере, разрешает режим из глобального `workGraph` плагина и записывает предупреждающую строку в журнал.

### 32.3 Защита критических настроек графа и режима одобрения (PLUG-360)

Настройки `workGraph`, `workGraphProjects` и `approvalMode` управляют конвейером исполнения и шлюзами человека. Плагин обеспечивает защиту критических настроек без необоснованных предположений об окружении:

1. **Разграничение прав доступа (owner-only):** Изменение настроек `workGraph`, `workGraphProjects` и `approvalMode` разрешено **исключительно владельцу** (человеку) из интерактивного интерфейса чата (селектор в композере, карточки `PluginInteractionRequest`) либо из терминала при отсутствии активного треда агента (переменная окружения `BB_THREAD_ID` отсутствует).
2. **Разрешение меню владельца в окне треда:** Выбор режима одобрения в меню плагина из окна треда разрешён (интерфейсный вызов из окна чата владельца). Прямая смена режима графа в настройках плагина классифицируется как смена вне меню (`source: 'outside_menu'`: событие пишется всегда, а карточка показывается при наличии живого неархивного адресата по §35.7), а возврат прежнего значения кнопкой карточки выставляет метку меню (`source: 'menu'`) и не открывает повторную карточку. Команды смены режимов (`setProjectApprovalMode`, `setTaskConfirmationMode`) отсутствуют в наборе инструментов агентов, поэтому меню владельца работает беспрепятственно.
3. **Детекция смены настроек (своя смена vs смена вне меню):**
   - При `settings.onChange` платформа BB не передаёт `threadId` и не различает инициатора (терминал, агент, UI). Плагин не делает ложных утверждений об агенте в аудите;
   - «Своей» плагин считает только смену, пришедшую из его собственного интерактивного меню: перед записью настройки меню выставляет короткоживущую метку/токен намерения (TTL 5–10 с);
   - Любая другая смена критических настроек (`workGraph`, `workGraphProjects`, `approvalMode`) классифицируется как смена вне меню (`source: 'outside_menu'`).
4. **Машинная запись и карточка владельцу (без терминальных команд):**
   - **Машинная запись в журнал:** В журнал пишется **каждая** смена трёх настроек (`workGraph`, `workGraphProjects`, `approvalMode`), а не только смена вне меню. Плагин фиксирует структурированное машинное событие в таблице `events` с полями `{ setting, oldValue, newValue, timestamp, source }`, где `source`: `'menu'` или `'outside_menu'`, и логирует в `command_runs`. (Причина: вызов из меню и прямой вызов того же RPC из командной строки плагин не различает; запись в журнале должна остаться в обоих случаях).
   - **Карточка владельцу в интерфейсе:** Карточка владельцу `PluginInteractionRequest` создаётся **только** для смены вне меню (`source: 'outside_menu'`) и при наличии живого (неархивного, неудалённого) треда-адресата ([orchestrator §35.7](orchestrator.md#357-адресная-маршрутизация-checkout-notice-и-resolvealertthreadid-plug-457-r3430-adr-0051); при отсутствии живого адресата машинная запись в `events`/`command_runs` сохраняется всегда, а попытка показа карточки завершается предупреждением в журнале) с текстом: «⚠️ Настройка <setting> оркестратора изменена вне меню плагина (было: <oldValue>, стало: <newValue>)» и ровно двумя интерактивными кнопками:
     - `[ Оставить ]` — подтверждает новое значение настройки и закрывает карточку;
     - `[ Вернуть прежнее значение ]` — возвращает значение `oldValue` в настройки плагина и закрывает карточку.
   Никаких команд в терминале для владельца не требуется.
5. **Обязательные тесты защиты:**
   1) **Тест меню владельца:** Настоящий интерфейсный вызов из меню окна треда (`setProjectApprovalMode`, `setTaskConfirmationMode`) успешно изменяет режим проекта (`orchestrator.approvalMode`) и режим задачи (`confirmation_mode` в `task_queue`).
   2) **Тест смены вне меню:** Изменение настройки плагина без предварительной метки меню фиксирует событие в таблице `events` с `source: 'outside_menu'` и создаёт карточку с двумя кнопками при наличии живого координатора (а при отсутствии живых координаторов сохраняет событие и логирует предупреждение без показа карточки).
   3) **Тест записи в журнал с `source` в обоих случаях:** Проверяется фиксация машинного события в `events` с `source: 'menu'` при смене из меню и `source: 'outside_menu'` при смене вне меню.
   4) **Тест кнопки возврата:** Нажатие кнопки `[ Вернуть прежнее значение ]` восстанавливает `oldValue` в настройках плагина.
   5) **Тест кнопки подтверждения:** Нажатие кнопки `[ Оставить ]` сохраняет новое значение настройки.
   6) **Тест CLI-защиты:** Попытка прямого вызова команды смены настроек из процесса с `BB_THREAD_ID` отклоняется с `permission-denied: owner-only`.

### 32.4 Порядок реализации (конспект agent-work-graphs)

Код реализуется срезами за флагом `workGraph`:

- **5а** — таблицы `task_queue`, `task_transitions`, функция перехода, команды CLI `enqueue`, `dequeue`, `defer`, `reject`, `resume`, `approve`, `release-note`, `run-queue` в пассивном режиме (`shadow`); тесты схемы и переходов (`PLUG-309`, статус done).
- **5б** — конвейер `run-queue`: автопереходы по матрице §28.1 и Б5 чистая функция `resolveTransition` с таблицей переходов как данные и тестами на каждую строку матрицы (`PLUG-312`, статус done).
- **Спека r34.1** — закрытие блокеров архитектора Б1–Б4, Б6, Б7 (только документы).
- **5в** — репетиция всего пути с подставными агентами через настоящие входы (как §19.7): сквозной прогон всех уровней (`spec`, `research`, `architect`, `review`, `complex`) с верификацией живой раздачи («вычислено, но не подключено»), честный путь `start → done`, ошибающийся исполнитель, попытка пропустить шаг, падение тестов на `checks`; каждый отказ проверяется за секунды, до живых прогонов (`PLUG-336`, статус done).
- **5г** — автопереходы конвейера `run-queue` и будильник узлов за флагом `strict`: автозапуск `checks` → `review` → `design_check` → `release`, автоэскалация по потолку 3 кругов в `blocked` (`PLUG-341`, статус done).
- **5д** — уровень `spec`, роль `architect`, узлы `design` и `design_check`, автофиксация договора приёмки в `docs/specs/acceptance/<KEY>.md` (`PLUG-343`, статус done).
- **5е** — режим одобрения `approvalMode` (`auto` / `manual`), меню роли и режима ✅/👤 в окне чата, кнопки действий владельца в UI, карточка согласования через `PluginInteractionRequest` (`PLUG-344`, статус done).
- **Zero-Leak Sandbox** — изоляция данных и Snapshot Sandbox для публичных моделей (§33, ADR-0035). **Статус: поэтапная реализация (`PLUG-449` → `PLUG-459` → `PLUG-460`).** Задачи `PLUG-345`, `PLUG-365`, `PLUG-366`, `PLUG-367` закрыты коммитами только в `docs/`; прежняя пометка «статус done» здесь была ошибочной (снята по `PLUG-449`). Временная блокировка public-маршрутов на конфиденциальных проектах (§33.0) вводится в `PLUG-449` и снимается после реализации DLP/Egress (`PLUG-459`) и Snapshot Sandbox (`PLUG-460`).
- **Архитектурная очистка провайдеров** — удаление `packet.ts` и `tools: false`, обобщенные алиасы политики (§20, `PLUG-316`, ADR-0036, статус done).
- **Неблокирующие улучшения архитектуры** — 7 замечаний архитектора к r34 (§34, `PLUG-315`, ADR-0037, статус in_progress).
- **5ж — наблюдатель-сверка** (§32.5, `PLUG-398`): приём ручных раздач в очередь, продвижение зеркала, классы вердикта, синхронизация с трекером, `shadow-report`, переопределения режима со сроком, один гейт спеки на обоих путях. Пилот `strict` — после критерия §32.5.5 и слова владельца.
- **Сверка установленной сборки плагина** (§24.3, 20.11, решение архитектора) — машинная проверка соответствия артефактов `dist/` коду коммита (`MATCH`, `STALE_BUILD`, `MISSING_BUILD`). Определение статуса «выложено»: задача считается выложенной ТОЛЬКО когда изменения влиты в `main`, собраны (`bb plugin build`), перезагружены (`bb plugin reload`) и проверены на соответствие на стенде.

Живые прогоны — только после репетиции: первая задача полного маршрута в режиме `manual` на одном проекте, затем остальные. Приёмка — повтор провалов аудита: каждая попытка отклониться от графа получает отказ кода.


### 32.5 Наблюдатель-сверка: продвижение зеркала, приём задач в очередь и вердикт готовности к `strict` (PLUG-398, 23.11, решение архитектора по слову владельца)

**Зачем.** Наблюдение `shadow` с 20.11 19:11 по 23.11 21:00 UTC (510 записей `task_transitions`) не ответило на вопрос «совпадает ли ручная работа координаторов с графом»:
- 491 запись (96%) — `task-not-enqueued`: действия по задачам вне очереди, сравнивать не с чем;
- 19 зеркал по 7 задачам в очереди — 19/19 `would_reject` (`invalid_node`, `node-not-release`): зеркало не продвигает узел, поэтому каждая задача навсегда остаётся на `start`, и любой следующий шаг для графа «не тот узел»;
- `run-queue` в `shadow_eval` взял бы заново со `start` уже закрытые в трекере задачи (SMK-20/21/23/24, NET-46) и заблокировал бы отменённую PLUG-393.

Раздел заменяет пассивное зеркало (§32.1, «Scope зеркалирования») на сверку, дающую измеримый вердикт. Правила `strict` (§32.1) и изоляция проектов (§32.2) не меняются.

#### 32.5.1 Приём задачи в очередь при ручной раздаче (только `shadow`)

1. В проекте с эффективным режимом `shadow` первый ручной `delegate` по задаче трекера, которой нет в `task_queue`, **создаёт** запись очереди (приём, `adopt`). Полное молчание (0 записей очереди и 0 строк `task_transitions`, включая `task-not-enqueued`) — для `orchestrator_helper` и `release-audit`; запись `task-not-enqueued` без приёма — для раздач без ключа задачи трекера или с неопределённым проектом (п. 6). Никогда не принимаются и не зеркалируются:
   - `orchestrator_helper` (§19.1);
   - раздачи уровня `release-audit`: это служебный шаг конвейера выкладки, его исход учитывается строкой `release <KEY>` таблицы §32.5.2;
   - любые раздачи без ключа задачи трекера.
2. Поля принятой записи:
   - `project_id` — по порядку §32.2 п. 2; `coordinator_thread_id` — тред, выполнивший `delegate`; `priority = 100`; `payload.origin = "shadow-adopt"`, `payload.adopted_delegation_id`;
   - `route` — из `payload.route` трекера; если его нет — по первой принятой раздаче: уровень `research` → `research`; уровни `complex`/`high`/`medium`/`spec`/`architect` → `feature`; уровень `simple` → `simple`; раздача уровня ревью с видом `spec_review` → `docs`, если все пути её диапазона в `docs/` или `*.md` и задача помечена `no_code`, иначе `feature`; ревью кода → по уровню, найденному обратным поиском `reviewByLevel` (`complex`/`high`/`medium` → `feature`, `simple` → `simple`), без совпадения → `feature`;
   - `level` — уровень раздачи; если первая принятая раздача — ревью, `level` берётся обратным поиском по `reviewByLevel` политики; если уровню ревью соответствуют несколько исполнительских уровней, берётся старший по порядку `complex` > `high` > `medium` > `simple` (при политике 24.11: `review` → `complex`, `review-medium` → `medium`, `review-simple` → `simple`); при отсутствии совпадения — `complex`. Значение всегда входит в CHECK §27.1; для `route = feature` допустимы любые уровни из CHECK, включая `spec` и `architect` (уровень описывает первую раздачу, а не весь маршрут);
   - `confirmation_mode` — по §29.3; `branch` — фактическая ветка раздачи, для `route = research` — `NULL` (§27.1).
3. Узел и статус записи сразу выставляются по таблице §32.5.2 для этой раздачи (а не `start/queued`). Принятая задача **никогда не берётся** `run-queue` в `shadow`: конвейер в `shadow` только вычисляет `shadow_eval` (§32.1). По той же причине приём в очередь **не снимает задачу с сторожа координатора**: её этапы по-прежнему ведёт координатор, и завершение её раздач будит его по общим правилам. Из ожидания сторожа вычитаются только записи проектов с эффективным режимом `strict`, режим считается по `project_id` записи ([orchestrator §5.6 п. 1, «Исключение для задач графа»](orchestrator.md#56-сторож-координатора-r3311-plug-305-уточнения-r341-plug-317), PLUG-447).
4. Запись `task_transitions`: `actor = "shadow:adopt"`, `from_node = "none"`, `from_status = "none"`, `to_node`/`to_status` — по п. 3, `reason = "shadow-adopt:<command>"`. Класс вердикта (§32.5.3) приём не получает.
5. В `strict` приёма нет: отказ `graph-required` по §32.1 сохраняется. В `off` — правило абсолютного молчания §32.2 п. 3.
6. Служебная запись `task-not-enqueued` (§32.1) после выкладки §32.5 пишется только для ручных `merge`/`release` по задаче вне очереди и для раздач без ключа задачи трекера или с неопределённым проектом — **ровно одна строка на одно действие** (проверка до действия и наблюдение после не дублируют её); пробные запуски (`merge --dry-run`) записей не создают. Записи до момента выкладки §32.5 — история, в метрики отчёта §32.5.5 не входят.

#### 32.5.2 Продвижение зеркала вслед за фактом

Каждое ручное действие по задаче в очереди (`shadow`) обрабатывается в одной транзакции в два шага:

1. **Оценка** — класс §32.5.3 против **текущего** состояния записи, результат пишется в `task_transitions.payload.verdict`.
2. **Следование** — запись переводится в фактический узел и статус (CAS по §27.1 п. 2, `actor = "shadow:follow"`, `reason = "shadow-follow:<command>"`). Счётчики кругов (`spec_review_rounds`, `code_review_rounds`, `design_check_rounds`, `code_attempts`) инкрементируются по правилам §28.1, чтобы сверялся и потолок кругов `maxReviewRounds` из политики (по умолчанию 6; `release_attempts` — 3; PLUG-432).

У записи хранится признак `payload.mirror.dispatched` — было ли уже действие исполнения в текущем узле с момента входа в него. Только `approve` (вход в узел без исполнения) сбрасывает признак в `false`. Любой `delegate` и любой `merge` ставят его в `true`.

Сопоставление «ручное действие → фактический узел/статус»:

| Ручное действие | Условие | Фактический узел | Статус |
|---|---|---|---|
| `delegate` уровня `architect` | — | `design` | `running` |
| `delegate` уровня `spec` | — | `spec` | `running` |
| `delegate` уровня `research` | — | `research` | `running` |
| `delegate` уровня ревью, вид `spec_review` (§31.9) | — | `spec_review` | `running` |
| `delegate` уровня с ролью `executor` (`complex`/`high`/`medium`/`simple`) | — | `code` | `running` |
| `delegate` уровня ревью, вид ревью кода | — | `review` | `running` |
| `approve <KEY>` (одобрение до кода) | `route` ∈ {`feature`, `fix`, `simple`} и текущий узел ∈ {`start`, `design`, `spec`, `spec_review`} | `code` | `running` |
| `approve <KEY>` (одобрение до выкладки) | `route = docs` и текущий узел ∈ {`spec`, `spec_review`}; либо `route` ∈ {`feature`, `fix`, `simple`} и текущий узел ∈ {`code`, `checks`, `review`, `design_check`} | `release` | `running` |
| `merge <KEY>` | — | `release` | `running` |
| `release <KEY>`, исход `published` | — | `release` | `done` |

Зеркало никогда не входит в узел `owner_gate`: в ручном потоке ожидание одобрения — не шаг, а пауза между действиями. Поэтому `payload.gate_stage` у принятых задач не ведётся, а вид одобрения определяется строками `approve` выше. `approve` в `shadow` сохраняет своё штатное действие (запись одобрения для гейта §31.9 и договора приёмки); узел двигает только следование зеркала, отдельного перехода `run-queue` нет.

Исходы `release <KEY>`, отличные от `published` (`auditing`, `pr_open`, отказ выкладки), — события конвейера выкладки: узел остаётся `release`, статус `pr_open` для открытого PR, иначе `running`; отказ выкладки инкрементирует `release_attempts` по §28.1; класса они не получают.

События без действия координатора — итог ревью (`OK`/`CHANGES`), перевыпуск сторожем (`reissue_of`), сдача исполнителя — узел не двигают и класса не получают. Они обновляют `payload.mirror.last_verdict` — объект с последним вердиктом по каждому этапу ревью (`{ "spec_review": …, "review": …, "design_check": … }`, значение `OK` при `blockers = 0`, иначе `CHANGES`) — и счётчики кругов. Вход зеркала в `spec`/`code` после `CHANGES` сбрасывает вердикт соответствующего этапа.

**Следование в `spec` после кода (PLUG-432, §31.9 «Правка спецификации после кода»).** `delegate` уровня `spec` при текущем узле `code`, `checks`, `review`, `design_check` или `release` (маршрут `feature`; `fix` — при принятой спеке) открывает в зеркале цикл правки (`shadowFollow`):
- `payload.pre_spec_amend_sha` = доказанная кодовая вершина `C`, вычисленная `observeShadowDelegate` через `findVerifiedCodeTip` и переданная в `shadowFollow` (r34.38, §31.9 подраздел PLUG-480 п. 3.2); `continue_from` делегирования базой цикла не становится; без `C` (`git-error`, `ambiguous`, нет кода) цикл не открывается, в `task_transitions` — `spec-amend-open-skipped:<причина>`; `payload.previous_spec_sha` — из договора `task_spec_contracts`;
- сбрасываются `payload.mirror.last_verdict.spec_review`, `.review` и `.design_check`;
- для `fix` — `route = feature` и `payload.route_escalated = "feature"`;
- отзыва договора зеркало не делает (это действие только боевого `reject`, §31.9);
- выходы из цикла — те же классы, что в §31.9 п. 3 «Выходы из цикла правки»: вход зеркала в `spec`, `spec_review`, `owner_gate` (`pre_code`) или `design` (включая `resume --target design`) — продолжение, поля цикла не очищаются; принятый выход — раздача кода после `last_verdict.spec_review = OK` (`auto`) или после `approve` до кода (`manual`): запись истории `outcome: "accepted"` и `spec_amended_sha` = `spec_sha` договора, поля цикла очищаются; прерванный выход (`resume --target code`, `dequeue` и защитно иной внештатный выход) — запись истории `outcome: "aborted"`, поля цикла очищаются без `spec_amended_sha`; договор зеркало не восстанавливает и не пишет (это действие только боевого пути, §31.9).

#### 32.5.3 Классы вердикта сверки

Класс считается **по событию графа**, а не по равенству узлов. Правила проверяются по порядку, первое совпавшее даёт класс:

| № | Класс | Условие |
|---|---|---|
| 1 | `unmapped` | действие не сопоставлено ни одной строке таблицы §32.5.2 |
| 2 | `skip` | нарушено одно из правил пропуска ниже |
| 3 | `match` | в матрице §28.1 для `route` и `confirmation_mode` задачи есть переход из текущего узла в фактический **с учётом машинных узлов**: узлы `checks` и `design_check` между ними считаются пройденными и дают отдельный класс `graph-only` (п. 5); узел `owner_gate` между ними допускается только для действия `approve` (оно и есть прохождение шлюза) |
| 4 | `match` | раздача в текущий узел при `payload.mirror.dispatched = false`: это та раздача, которую граф сам делает при входе в узел (например, раздача кода после `approve`) |
| 4а | `match` | `merge <KEY>` при `node = release`, `status = running`, `payload.mirror.dispatched = false`: первый шаг выкладки после входа в узел (признак ставится в `true`) |
| 4б | `match` | `release <KEY> published` при `node = release`, `status = running`: завершение узла выкладки |
| 5 | `graph-only` | дополнительная строка с тем же `transition_id` для каждого машинного узла (`checks`, `design_check`), который граф прошёл бы между текущим и фактическим узлом; в ручном потоке их некому выполнить, это не ошибка координатора |
| 6 | `repeat` | раздача в текущий узел (или повторный `merge` в узле `release`) при `payload.mirror.dispatched = true`: повторный заход или ручной повтор ревью; допустимо, пока счётчик круга не превысил потолок `maxReviewRounds` из политики (по умолчанию 6; для `release_attempts` — 3; иначе `skip` с деталью `round-cap-exceeded`) |

Правила пропуска (`skip`). Правила 2 и 4 (шлюз владельца) действуют только при `confirmation_mode = manual`; остальные — при любом режиме:

1. раздача кода в `feature`, когда `payload.mirror.last_verdict` этапа `spec_review` не равен `OK, blockers: 0` → ожидался `spec_review`;
2. раздача кода в `feature`/`fix`/`simple` без предшествующего `approve` до кода → ожидался `owner_gate` (`pre_code`); при `auto` то же действие — `match`;
3. `merge` в `feature`/`fix`/`simple`, когда последний вердикт ревью кода не `OK, blockers: 0` → ожидался `review`;
4. `merge` или `release` без предшествующего `approve` до выкладки → ожидался `owner_gate` (`pre_release`); при `auto` — `match`;
5. `approve`, когда последний вердикт ревью текущего этапа не `OK, blockers: 0` → деталь `approve-without-accepted-review`. Исключение: одобрение до кода на `fix`/`simple` из узла `start` — у этих маршрутов перед шлюзом нет этапа ревью (§27.2, §28.1), такое `approve` — `match` по правилу 3;
6. превышен потолок кругов (`round-cap-exceeded`): `maxReviewRounds` из политики (по умолчанию 6), для `release_attempts` — 3 (PLUG-432);
7. **замыкающее правило:** действие сопоставлено таблице §32.5.2, но не подошло ни под правила 1–6 пропуска, ни под `match` (правила 3, 4, 4а, 4б), ни под `repeat` (правило 6 таблицы классов) — `skip` с ожидаемым узлом из матрицы §28.1 для текущего узла, маршрута и режима (деталь `matrix-violation`). Действие без класса невозможно.

Каждое `skip` и `unmapped` хранит `payload.verdict_detail` с ожидаемым узлом, фактическим узлом и id делегирования.

**Возврат в `spec` после кода в сверке (PLUG-432, `src/shadow-reconcile.ts`).** Чтобы переходы `code`/`checks`/`review`/`design_check` → `spec` → `spec_review` классифицировались как `match`, а не `skip` с деталью `matrix-violation`:
1. **Новые `PROBES`** (все `success: false`): `review_verdict CHANGES target:"spec"`, `design_check_verdict CHANGES target:"spec"`, `code_reject target:"spec"`, `post_code_reject target:"spec"`, `release_failed_checks_conflict_reject`.
2. **`matrixEdges(route, mode, hasSpecPath)`** — ключ кэша включает `hasSpecPath`; `classifyShadowAction` вычисляет его тем же единым способом, что основной путь (§31.9 п. 1): `resolveHasSpecPath(store, task)` — непустой `task_spec_contracts.spec_path` из таблицы договоров **или** `payload.spec_path`.
3. **`findMatrixPath`:** рёбра `reject` без вердикта допустимы только первым шагом пути; в цикле правки (в `payload` есть `pre_spec_amend_sha`) узел `code` проходится как машинный (строка `graph-only`) — раздача ревью кода сразу после `spec_review OK` даёт `match`; после отказа выкладки допустима пара `release → code → spec`.
4. **`roundCapExceeded(…, maxRounds)`:** все проверки `>= 3` заменены на `>= maxRounds` (`resolveMaxReviewRounds(policy)`), кроме `release_attempts` (3); добавлены пути `review → spec` при `last_verdict.review === "CHANGES"` и `design_check → spec`.
5. **`shadowObserveStoreEvent`:** этап вердикта определяется сначала по `attach.kind` раздачи (`spec_review` / `review`) и только при его отсутствии — по текущему узлу. Иначе запоздавший вердикт ревью кода, пришедший во время правки (узел `spec`), записался бы как вердикт ревью спеки.
6. `simple` и `fix` без принятой спеки: `delegate spec` из пост-кодового узла по-прежнему `skip` (`matrix-violation`, правило пропуска 7).

Пример (`feature`, `manual`): раздача `spec` (`match` 4) → раздача ревью спеки (`match` 3: `spec → spec_review`) → ревью спеки OK (событие) → `approve` (`match` 3: `spec_review → owner_gate → code`) → раздача кода (`match` 4, узел уже `code`, `dispatched = false`) → раздача ревью кода (`match` 3 и `graph-only` для `checks`) → ревью OK (событие) → `approve` до выкладки (`match` 3: `review → design_check → owner_gate → release` и `graph-only` для `design_check`) → `merge` (`match` 4а) → `release published` (`match` 4б). Тот же поток в `auto` без обоих `approve`: раздача кода после ревью спеки OK — `match` 3 (`spec_review → code`), `merge` после ревью кода OK — `match` 3 (`review → design_check → release`) и `graph-only` для `design_check`.

#### 32.5.4 Синхронизация конечных статусов

1. На каждом такте `run-queue`, на проходе `reconcile` (§7) и перед построением отчёта §32.5.5 плагин сверяет каждую незакрытую запись очереди `shadow`-проекта со статусом задачи в трекере:
   - трекер `done` → запись `status = 'done'`, узел без изменений;
   - трекер `canceled`/`cancelled` → `status = 'cancelled'`;
   - запись `task_transitions`: `actor = "shadow:sync"`, `reason = "tracker-terminal:<status>"`.
2. В `shadow` `run-queue` не вычисляет `would_transition` для записей, у которых задача в трекере закрыта. Закрытая задача не может быть «взята заново со `start`».
3. **Действие по закрытой записи** (`status` ∈ {`done`, `cancelled`}) решается по трекеру — он источник правды:
   - задача в трекере **открыта** (доработка): `delegate` переоткрывает запись — `status` и узел выставляются по таблице §32.5.2, счётчики кругов и `payload.mirror` сбрасываются как при повторной постановке из `done` (§32.1, `enqueue`), строка `shadow:adopt` с `reason = "shadow-reopen:<command>"`; класс вердикта не присваивается;
   - задача в трекере **закрыта**: запись не меняется, пишется одна строка `task_transitions` с `actor = "shadow:coordinator"`, маркерами `'none'` и `reason = "closed-task-action"` (`payload.command`, id делегирования). Отчёт §32.5.5 выводит такие строки отдельным счётчиком; в долю готовности они не входят, но каждое должно быть разобрано, как `skip`;
   - `approve`, `merge`, `release` по закрытой записи запись не переоткрывают ни в каком случае (только `closed-task-action`).
4. При первом запуске версии с этим разделом плагин пишет событие `shadow-reconcile-started` с меткой времени, и существующие записи очереди проходят синхронизацию п. 1 один раз (урок 8: новое правило не создаёт напоминаний и раздач по прошлому). Записи, оставшиеся открытыми, остаются как есть, их узел не реконструируется задним числом.

#### 32.5.5 Отчёт сверки и критерий готовности к `strict`

1. Команда `bb orchestrator shadow-report [--project <id>] [--since <iso>] [--json]`: по каждому проекту — число задач, полных циклов (`spec_review` → `release done` либо `code` → `release done`), количество и доля каждого класса §32.5.3, доля служебных `task-not-enqueued`, список всех `skip` и `unmapped` с деталями. По умолчанию `--since` равно метке однократной стартовой синхронизации §32.5.4 п. 4 (событие `shadow-reconcile-started` в `events`). Первым шагом команда выполняет синхронизацию §32.5.4 (пишет только строки `shadow:sync`); больше ничего не меняет. В отчёт входят и все действующие переопределения `workGraphProjects`: строковые (бессрочные) помечаются `permanent`, объектные — с `until` и `reason`.
2. **Проект готов к `strict`**, когда в окне не короче 48 часов одновременно:
   - не меньше 3 полных циклов;
   - `unmapped = 0`;
   - доля `task-not-enqueued` ≤ 5% от всех ручных действий;
   - доля по первичным вердиктам действий координатора `(match + repeat) / (match + repeat + skip + unmapped)` ≥ 90%, и **каждое** `skip` разобрано: ошибка координатора (исправлена в процессе) или ошибка графа (заведена задача, исправлена и выложена). Строки `graph-only` в доле не участвуют и выводятся отдельным счётчиком машинных узлов.
3. Переключение проекта в `strict` — только слово владельца (§32.3). Отчёт — доказательство для этого решения, а не автоматический переключатель.
4. Порядок пилота: сначала проект смоук-задач и плагинов (ключи `SMK`, `PLUG`), остальные проекты — по своим отчётам.

#### 32.5.6 Временные переопределения режима со сроком

1. Значение в `workGraphProjects` допускает объект вместо строки: `{ "mode": "off" | "shadow" | "strict", "until": "<ISO-8601 UTC>", "reason": "<текст>" }`. Строковое значение сохраняет прежний смысл (бессрочно).
2. Пока `now < until`, `resolveWorkGraphMode` возвращает `mode`. После `until` переопределение игнорируется (режим наследуется по §32.2 п. 1), плагин удаляет ключ проекта из `workGraphProjects` через собственное меню-намерение (`source: 'menu'`, §32.3 п. 3), пишет штатное событие смены настройки §32.3 п. 4 (`setting = workGraphProjects`, `source: 'menu'`, `reason: 'override-expired'`) и отправляет координатору проекта сообщение с прежним и новым режимом.
3. Объект без `until` или с невалидной датой — невалидное значение: плагин логирует предупреждение и наследует режим по §32.2 п. 1, как для невалидной строки.
4. Срок переопределения `off` — не больше 24 часов. Значение с `until` дальше 24 часов от момента записи обрезается до 24 часов с предупреждением в журнале.

#### 32.5.7 Один гейт спеки на обоих путях

Гейт §31.9 вызывается с одинаковыми входами на пути `run-queue` и на прямом `delegate`: эффективный `approvalMode` (порядок: `confirmation_mode` задачи → проектный `approvalMode` → глобальный `approvalMode` → политика), ревизия запускаемой базы (`targetSha`) и выбор **последнего** принятого ревью, покрывающего эту базу. Обязательный тест параметризован по двум путям: одна и та же задача, одни и те же ревью — одинаковый исход и один и тот же `spec_sha` в договоре (регрессия GH-684, PLUG-397).

Теневой проход `run-queue` (вычисление `shadow_eval`) вызывает тот же гейт с теми же правилами исхода, но только на чтение и с базой из ветки задачи — §32.5.9. **На теневом проходе** ревизия запускаемой базы — вершина ветки задачи (до её создания — `origin/<mergeBaseBranch>` проекта задачи, §32.5.9 п. 3), а не базовая ветка пресета или проекта по умолчанию. На пути `run-queue` в `strict` и на прямом `delegate` база выбирается как раньше — по §31 п. 2 и параметру `--from`; это правило их не меняет.

В параметризованном тесте теневой путь сравнивается не с `delegate` без параметров, а с `delegate --from <ветка задачи>` (на узле `start` — `--from origin/<mergeBaseBranch>` проекта задачи): та же задача, те же ревью — одинаковые `outcome` и `spec_sha` (у теневого пути — в `shadow_eval.spec_gate.would_save_contract`, у `delegate` — в строке `task_spec_contracts`).

#### 32.5.8 Обязательные тесты (через настоящие входы, §19.7)

1. **Приём:** `shadow`, задача вне очереди, `delegate` уровня `medium` → одна запись очереди с `node = 'code'`, `status = 'running'`, `payload.origin = 'shadow-adopt'`; одна строка `shadow:adopt`; `run-queue --once` не делает ни одной раздачи.
2. **Следование и `match` (`manual`):** `feature`: `spec` → ревью спеки OK → `approve` → код → ревью кода OK → `approve` до выкладки → `merge` → `release published`. Классы строго как в примере §32.5.3: только `match` и две строки `graph-only` (`checks`, `design_check`); в конце `node = 'release'`, `status = 'done'`.
2а. **Следование (`auto`):** тот же поток без обоих `approve` → только `match` и `graph-only` (`checks`, `design_check`).
2б. **`docs` (`manual`):** `spec` → ревью спеки OK → `approve` → `release published` → `approve` ведёт в `release` (не в `code`), все шаги `match`.
2в. **Пропуск одобрения до выкладки:** `feature` в `manual`, `merge` после ревью кода OK без второго `approve` → `skip` с ожидаемым `owner_gate` (`pre_release`).
2г. **`repeat` и потолок:** раздача кода, затем повторная раздача кода в узле `code` (`dispatched = true`) → `repeat`; после `CHANGES` ревью кода (зеркало в `review`) раздача кода — `match` 3 (`review → code`); при `maxReviewRounds: 3` четвёртый круг ревью кода → `skip` `round-cap-exceeded` (прежнее поведение); без поля в политике (умолчание 6) — седьмой круг.
2д. **`research` и `release-audit`:** `delegate` уровня `research` с ключом задачи → приём с `route = research`, `branch = NULL`, `node = research`; `delegate` уровня `release-audit` → 0 записей очереди и 0 строк `shadow:*`.
3. **`skip`:** `feature`, код раздан без принятого ревью спеки → вердикт `skip` с ожидаемым `spec_review`; запись всё равно следует в `code`.
4. **Синхронизация:** задача `done` в трекере при записи `start/queued` → после такта `status = 'done'`, строка `shadow:sync`, `shadow_eval` без `would_transition`.
5. **Срок переопределения:** `{ "mode": "off", "until": now+1s }` → до срока `off`, после — наследуемый режим, ключ удалён, событие смены настройки с `reason: 'override-expired'`, сообщение координатору; `until` = now+48h обрезается до 24h.
6. **Отчёт:** на фикстуре из тестов 1–4 `shadow-report --json` возвращает точные числа по классам и список `skip`.
7. **`off` молчит:** все сценарии 1–5 в проекте `off` дают 0 строк `task_transitions` и 0 записей очереди (§32.2 п. 5.1).
8. **Сторож координаторов в `shadow` (PLUG-447):** после сценария 1 раздача уровня `medium` завершается `done` без вливания, координатор простаивает дольше `coordinatorIdleMinutes` → настоящий такт `coordinatorPass` отправляет координатору напоминание с ключом задачи; в проекте `strict` тот же сценарий напоминания не даёт. Полный набор — [orchestrator §5.6 п. 8, тесты 17–18](orchestrator.md#56-сторож-координатора-r3311-plug-305-уточнения-r341-plug-317).
9. **Теневой проход не меняет боевую таблицу (§32.5.9):** проект в `shadow`, режим одобрения `auto`; задачи в узлах `start` и `code`; у задачи в `code` есть принятое ревью спеки с доказанным диапазоном, но нет строки в `task_spec_contracts` (то есть гейт создал бы договор). Снимок всех строк и столбцов `task_spec_contracts`, а также `task_queue.spec_sha` и `task_queue.payload` без ключа `shadow_eval` до `run-queue --once` и после — побайтно совпадают; `shadow_eval.spec_gate.would_save_contract` заполнен (`spec_sha` = конец диапазона ревью). Контроль: тот же набор в `strict` перед раздачей кода создаёт строку договора. Второй вариант: у задачи есть договор с `approval_id`, а гейт на теневом проходе отклоняет раздачу — строка договора и `approval_id` не меняются и не отзываются.
10. **База из ветки задачи (§32.5.9 п. 3):** задача `shadow` в узле `code`, ветка задачи содержит принятую спеку, а `origin/main` — нет → `spec_gate.outcome = "pass"`, `spec_gate.base.source = "task-branch"`, `spec_gate.base.sha` = вершина ветки задачи; ни одного разрешения `origin/main` в журнале git-вызовов прохода. Ветки нет на узле `start` → база `origin/<mergeBaseBranch>` проекта задачи (проект с базовой веткой `dev` — `origin/dev`), `source = "merge-base-branch"`. Ветки нет на узле `code` → `spec_gate.outcome = "not_run"`, `detail = "task-branch-unresolved"`, `would_reject` не пишется. Пустой `task_queue.branch` (`NULL` и `""`) на узлах `start` и `code` → `not_run`, `detail = "task-branch-unresolved"`, гейт не вызван. Ветки нет на узле `start`, а у проекта задачи базовая ветка не задана (или запись без `project_id`) → `not_run`, `detail = "task-branch-unresolved"`, ни одного разрешения `origin/main`. Ветка выбрана, но её вершина не разрешается в коммит при вызове `resolveSpecGateBase` (подменённый git отказывает на `rev-parse` ветки) → `outcome = "not_run"`, `detail = "base-unresolved"`, гейт не вызван, ни одного разрешения `origin/main` и `origin/<baseBranch>` пресета; `verifySpecBeforeCodeGate` в случаях с проходом получает `baseBranchName` = ветка задачи (или `mergeBaseBranch` на `start`).
11. **Фиксация договора по ревью спеки:** приёмка [§31.9, «Фиксация договора при одобрении ревью спеки»](#фиксация-договора-при-одобрении-ревью-спеки-r3424-plug-447), тесты 1–6, в `shadow` и `strict`.
12. **Возврат в `spec` после кода (PLUG-432):** `delegate spec` из `code`, `checks`, `review`, `design_check` → `match`, не `skip` по правилу 7.
13. **Цикл правки:** `spec → spec_review → code` и `spec_review(OK) → review` (минуя `code`) в цикле правки → `match`, `code` — строка `graph_only`.
14. **Без права на правку:** `simple`, `fix` без принятой спеки → `skip` по правилу 7.
15. **`fix` со спекой:** после `delegate spec` в записи `route = feature`.
16. **Потолок из политики:** `code_review_rounds >= maxRounds` → `skip` по правилу 6; при `maxReviewRounds: 3` поведение прежнее.
17. **Этап вердикта по `attach.kind`:** вердикт ревью кода, пришедший при узле `spec`, пишется в `last_verdict.review`.
18. **После отказа выкладки:** `delegate spec` → `match`.
19. **Выходы цикла в зеркале:** вход в `design` (`resume --target design`, возврат со шлюза) поля цикла не очищает; раздача кода после `last_verdict.spec_review = OK` пишет `spec_amended_sha` и историю `accepted`; `resume --target code` из `blocked` очищает поля без `spec_amended_sha` (история `aborted`).
20. **`hasSpecPath` из договора:** `fix`, у которого `spec_path` есть только в `task_spec_contracts` (в `payload` нет), — `delegate spec` из пост-кодового узла → `match` (единый источник `resolveHasSpecPath`).
21. **Открытие цикла правки в зеркале (PLUG-480, §31.9 подраздел PLUG-480 п. 3.2):** `delegate spec` из `review` при `result_sha = NULL`, завершённой кодовой делегации `C` и `continue_from = M` (неродственная `main` или `main` с `S1`, но без `C`) → класс `match`, `pre_spec_amend_sha = C`; при `git-error` поиска вершины — цикл не открыт, `spec-amend-open-skipped:git-error`.

#### 32.5.9 Теневой проход только читает: гейт спеки без записи и база из ветки задачи (PLUG-447)

**Зачем.** Аудит 28.11.2026: проход `run-queue`, вычисляющий `shadow_eval`, вызывал гейт §31.9 так же, как боевая раздача. Гейт при этом (1) записывал и перезаписывал договоры в боевой таблице `task_spec_contracts` и поля принятия в `task_queue` — вычисление «что сделал бы граф» меняло то, по чему решают настоящие раздачи и выкладка; (2) считал базу от базовой ветки пресета или проекта (на стенде — `origin/main`), а не от ветки задачи, поэтому видел спеку не той редакции и давал ложные `spec-gate-violation` (или ложный проход) в `shadow_eval`.

1. **Что такое теневой проход.** Вычисление `shadow_eval` в `run-queue` для записей очереди проектов с эффективным режимом `shadow` (§32.1): оценка поставленных в очередь (`queued`) и активных записей. Следование зеркала §32.5.2, синхронизация §32.5.4 и запись `shadow_eval` — не часть этого правила: это штатные записи `shadow`.
2. **Гейт только на чтение (`readOnly` [new]).** Теневой проход вызывает `verifySpecBeforeCodeGate` с признаком `readOnly: true` [new]. При нём гейт:
   - не вызывает `saveSpecContract` и `revokeSpecContractApproval` и ничего не пишет в `task_spec_contracts`;
   - не вызывает `updateTask`: `task_queue.spec_sha`, `payload.approval_id`, `payload.spec_sha`, `payload.spec_path` не меняются;
   - договор, который он записал бы, строит в памяти и использует до конца вычисления — исход тот же, что дал бы боевой вызов на той же базе.
   Единственная запись теневого прохода по гейту — объект `shadow_eval.spec_gate` [new]:
   `{ "outcome": "pass" | "reject" | "not_run", "detail": "<код отказа или причины not_run>", "base": { "ref": "<разрешённый ref>", "sha": "<40 hex>", "source": "task-branch" | "merge-base-branch" }, "would_save_contract": { "kind", "spec_path", "spec_sha", "adr_path" } }` — `would_save_contract` только когда боевой вызов записал бы договор. При `outcome = "reject"` как и раньше пишутся `would_reject: "spec-gate-violation"` и `would_block`.
   Настоящие действия в `shadow` пишут договор как раньше: ручной `delegate` (гейт без `readOnly`), `approve`, фиксация по ревью спеки (§31.9). `readOnly` — только для вычисления.
3. **База — реальная ветка задачи.** Ref базы выбирает **вызывающий код теневого прохода** (не `resolveSpecGateBase` и не гейт) по порядку 1)–3) ниже и передаёт в `resolveSpecGateBase` в параметре `from` уже разрешённое значение — имя ref, существование которого проверено на этом шаге. Базовая ветка пресета или проекта по умолчанию (на стенде — `origin/main`) для выбора базы не используется. Порядок:
   1) `task_queue.branch` задан и разрешается: сначала локальный ref `<branch>`, затем `origin/<branch>` → база = его вершина, `source = "task-branch"`. Для принятых задач это фактическая ветка ручной раздачи (§32.5.1 п. 2);
   2) ветка задана (непустая строка), но ещё не создана, и запись на узле `start` (ветку создаст старт задачи от `origin/<mergeBaseBranch>`, §31 п. 2) → база `origin/<mergeBaseBranch>`, `source = "merge-base-branch"`. `mergeBaseBranch` берётся **только у проекта задачи** — из `resolveTaskRepoContext` по `task_queue.project_id`. Подстановка `main` (или базовой ветки пресета, общего `repoRoot` прохода, другого проекта) по умолчанию запрещена: у записи нет проекта, контекст проекта не вычислился, у проекта не задана базовая ветка или `origin/<mergeBaseBranch>` не разрешается → гейт не вызывается, `spec_gate.outcome = "not_run"`, `detail = "task-branch-unresolved"`, как в случае 3);
   3) иначе — пустой `t.branch` (`task_queue.branch IS NULL` или пустая строка; на любом узле, включая `start`), ветка не разрешилась на узле после `start`, нет репозитория задачи → гейт не вызывается, `spec_gate.outcome = "not_run"`, `detail = "task-branch-unresolved"`. По закону трёх исходов (§31.4) это не проход, но и не отказ: `would_reject` и `would_block` не пишутся, в отчёте §32.5.5 такие записи выводятся отдельным счётчиком.
   Репозиторий и проект берутся из `resolveTaskRepoContext` задачи; общий `repoRoot` прохода — только если контекста задачи нет.
   **Без неявного отката.** Если `resolveSpecGateBase` вернул пустой `baseSha` (ref из `from` не разрешился в коммит — например, ветку удалили между выбором и разрешением, или git недоступен), гейт не запускается: `spec_gate.outcome = "not_run"`, `detail = "base-unresolved"` [new], `would_reject` и `would_block` не пишутся. Повторное разрешение без `from`, подстановка `origin/<baseBranch>` пресета, проекта или политики и `origin/main` запрещены — ни в вызывающем коде, ни в `resolveSpecGateBase` при заданном `from`.
   **Имя базы в гейт.** В `verifySpecBeforeCodeGate` передаётся `baseBranchName` выбранной базы: в случае 1) — ветка задачи (`<branch>` без `origin/`), в случае 2) — `mergeBaseBranch` проекта задачи. `baseBranchName` из `resolveSpecGateBase`, вычисленный по пресету, на теневом проходе не используется. В `spec_gate.base.ref` пишется разрешённый ref (`<branch>`, `origin/<branch>` или `origin/<mergeBaseBranch>`).
4. **Режимы.** В `strict` правило не действует: боевая раздача пишет договор как раньше и стартует от базы по §31 п. 2. В `off` теневого прохода нет (§32.2).

### 32.6 Уровни исполнения: четыре уровня сложности (24.11, слово владельца)

1. Исполнительские уровни кода: `complex` (редкий, дорогие модели с малыми лимитами), `high`, `medium`, `simple` (постоянные, почти безлимитные модели). Координатор раздаёт большинство задач в `high`/`medium`/`simple`; `complex` — только крупные многофайловые фичи, миграции, большой рефакторинг, поиск причин сложных сбоев. Цепочки моделей задаёт только политика плагина (§2).
2. `task_queue.level` допускает `high` (§27.1). Существующая база мигрирует пересборкой таблицы с новым CHECK в одной транзакции, данные и индексы сохраняются; миграция идемпотентна.
3. `enqueue --level` принимает `complex|high|medium|simple|spec|research`; `architect` остаётся в CHECK и в `validLevels` только для записей узла `design`, через `enqueue --level` не ставится; проверки маршрутов (§27.2) для `high` такие же, как для `medium` (в том числе маршрут `docs` разрешён).
4. Уровень `spec` (писатель спек) обслуживается только сильными моделями; его цепочка — в политике.
5. Обязательные тесты: миграция базы со строками старого CHECK сохраняет все записи и принимает `level = 'high'`; `enqueue --level high` и приём §32.5.1 раздачи уровня `high` создают запись без ошибки CHECK; обратный поиск при нескольких совпадениях выбирает старший уровень.

### 32.7 Трекер следует за фактом (PLUG-403, 24.11, решение архитектора, [ADR-0044](../adr/0044-orchestrator-tracker-follows-fact.md))

**Зачем.** 24.11 около 30 задач PLUG годами «висели» в `in_review`/`in_progress`, хотя были выложены или брошены. Наблюдатель-сверка (§32.5.4) берёт закрытие из трекера, поэтому неверный трекер делает отчёт готовности к `strict` ложным. Плагин до этой ревизии статусы трекера не менял.

1. **Плагин сам обновляет статус задачи трекера по машинным событиям** (`bb tasks update <KEY> --status …` или API трекера), только для задач с ключом трекера, во всех режимах графа, кроме проектов с `off`:
   - первая раздача исполнителю (`delegate` уровня с ролью `executor`, `spec`, `architect`, `research`) при статусе `backlog`/`todo` → `in_progress`;
   - первая раздача ревью кода или спеки при статусе `in_progress` → `in_review`;
   - `release <KEY>` с исходом `published` (или `merged-upstream`) → `done`;
   - `research`-раздача сдана (`done`) без кода и задача уровня `research` → `done`.
   Статусы `done`/`canceled`, выставленные человеком, плагин не трогает. Переоткрытие закрытой задачи плагин не делает (это решение человека, §32.5.4 п. 3).
2. **Сверка трекера с основной веткой** — на проходе `reconcile` (§7) не чаще раза в час на проект: для каждой задачи в `in_progress`/`in_review` с делегированиями плагина:
   - если её итог влит в основную ветку (у делегирования `merged_sha` — предок `origin/<base>`, либо есть запись выкладки `published`) → `done`;
   - если за 72 ч нет ни одной раздачи, ни живой ветки, ни открытого PR → сообщение координатору проекта «задача <KEY> без движения 72 ч: закрыть или продолжить?» один раз на задачу (урок 8: на прошлое при первом запуске не действует, только задачи с активностью после выкладки §32.7).
3. **Журнал:** каждое изменение статуса — событие `tracker.sync` в `events` с `{ taskKey, from, to, reason, evidence }` (`evidence` — id делегирования, `merged_sha` или id выкладки). Без доказательства статус не меняется.
4. **Разовая сверка** существующих задач по п. 2 выполняется командой `bb orchestrator reconcile --tracker [--project <id>] [--dry-run]` по слову координатора, не автоматически при старте.
5. **Обязательные тесты:** раздача по задаче `backlog` → `in_progress` и событие; ревью → `in_review`; `release published` → `done`; влитый `merged_sha` при `in_review` → `done` на проходе сверки; задача, закрытая человеком, не меняется; проект в `off` — 0 изменений; `--dry-run` ничего не пишет.

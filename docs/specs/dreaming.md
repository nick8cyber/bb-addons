---
title: BB Dreaming — консолидация памяти и базы знаний (Pre-Scanner, 3-Gate Scheduler, синтез, Apply/Undo, UI и коннектор оркестратора)
status: approved
date: 2026-12-17
updated: 2026-12-17
revision: 1.4 (2026-12-17, PLUG-545, ADR-0085 — в элемент verdicts[] и схему orchestratorWorkerOutputSchema §14.2 п.2 добавлено поле delegationId для однозначного заполнения delegationIds[] карточки role_pack.checklist_hint, добавлена ссылка на договор приёмки Волны 2 PLUG-545); 1.3 (2026-12-17, PLUG-542, ADR-0085 — ADR получил номер 0085 (прежний номер занят параллельной задачей), чтение базы оркестратора вынесено в короткоживущий дочерний процесс READONLY_ORCH_QUERY_SCRIPT, запрет загрузки node:sqlite и better-sqlite3 в процессе bb-server с проверкой по AST, предел фазы А 1000 мс вместо 10 мс); 1.2 (2026-12-17, PLUG-542, ADR-0085 — раздельные diversity и recency для memory.promote и карточек гигиены с базой HYGIENE_RECENCY_BASE, реальный формат review.verdict оркестратора с REJECT и CHANGES и чтением ответа ревьюера после закрытия базы, scope пакета по role_pack_rev и индекс delegations_task_id_idx, цепочка experimental_dataDir, сигнатура providers.models, теги кэша RPC и experimental_useRpcQuery, слияние themes_json с темой коннектора); 1.1 (2026-12-17, PLUG-542, ADR-0085 — режимы автоприменения applyMode со статусом auto_applied, откат сна целиком, Смысловой инспектор снов с themes_json, semantic_title, before_text и after_text); 1.0 (2026-12-17, PLUG-542, ADR-0085 — первоначальная полная спецификация Волны 1 и Волны 2)
adr: ../adr/0085-dreaming-plugin-architecture.md
---

# BB Dreaming (`bb-plugin-dreaming`)

Нормативный текст плагина обеих волн. Решения и отвергнутые варианты — [ADR-0085](../adr/0085-dreaming-plugin-architecture.md). Договоры приёмки: Волна 1 — [PLUG-542](acceptance/PLUG-542.md), Волна 2 — [PLUG-545](acceptance/PLUG-545.md) [new]. Ссылки «§N» — на разделы этого документа. Все сущности, которых нет в репозитории на базе, помечены `[new]` и перечислены в разделе «Новые сущности».

**Зачем.** Память агентов (`bb memory`) и файловая база знаний со временем портятся: битые пути, дубли, относительные даты, невынесенные выводы из тредов. Плагин ночью находит дефекты детерминированно, при наличии повода просит модель предложить исправления, сгруппированные по смысловым темам. В режиме по умолчанию «Умный автопилот» обычные правки незакреплённой памяти применяются сразу с бэкапом, а правки базы знаний и споры с закреплёнными правилами ждут решения владельца в инбоксе. Любую применённую правку или весь сон целиком можно откатить одним действием. Плагин не меняет плагин оркестратора и не пишет в контракты проекта.

## 0. Термины и разделение на волны

- **Прогон** — одна запись `dream_runs` [new]: Ступень 1 и, если нужно, Ступень 2 для одной области (§0.1).
- **Сигнал** — детерминированная находка Ступени 1 (§5).
- **Карточка** — предложение изменения, запись `dream_proposals` [new] (§8).
- **Тема** — смысловой кластер прогона из `dream_runs.themes_json` [new]: что ревизовалось, что подтверждено или пересмотрено по свежим тредам и ADR, какой одноразовый шум отсеян и почему (§7.4). Каждая карточка привязана к одной теме своего прогона.
- **Автоприменение** — применение карточки самим плагином в конце полного прогона по настройке `applyMode` [new]; итоговый статус `auto_applied` [new] (§9.6).
- **Корень базы знаний** — абсолютный каталог из настройки `knowledgeRoots` [new] (§2).
- **Контракты** — `AGENTS.md`, `CLAUDE.md`, `ROLE.md` в любом подкаталоге, `docs/specs/**`, `docs/adr/**`, `.bb/orchestrator/**`: читаются как эталон истины и никогда не меняются плагином (§10).

### 0.1. Область прогона

Прогон привязан к проекту BB (`projectId`). В область входят записи памяти этого проекта и глобальные записи (`scope: "global"`), корни базы знаний, контракты из основной рабочей копии проекта (источник проекта с `isDefault: true` из `bb.sdk.projects.get`) и треды проекта. Глобальные записи могут быть целью карточек любого прогона; конфликт двух прогонов по одной записи решает проверка `expectedVersion` (§9).

### 0.2. Волны

| Волна | Состав | Приёмка |
|---|---|---|
| 1 (PLUG-542) | §1–§13, §15, §16: манифест, настройки, хранилище (включая темы и тексты «До/После» для инспектора), Ступени 1–2, гейты, карточки, Apply/Undo, автоприменение `applyMode`, откат сна целиком, Path Guard, RPC, CLI, скилл | D1–D6, D10 |
| 2 (PLUG-545) | §14: `app.tsx` со Смысловым инспектором снов, коннектор оркестратора, генератор `role_pack.checklist_hint` | D7–D10 |

## 1. Манифест, нейминг, структура

1. **Пакет.** `plugins/bb-plugin-dreaming/package.json` [new]. Идентификатор плагина BB выводится из имени пакета без префикса `bb-plugin-` (так же, как у `bb-plugin-housekeeping` → `housekeeping`), поэтому отдельного поля идентификатора нет: имя пакета `bb-plugin-dreaming` даёт идентификатор `dreaming`.

```json
{
  "name": "bb-plugin-dreaming",
  "version": "0.1.0",
  "type": "module",
  "private": true,
  "description": "BB Dreaming: nightly consolidation of bb memory and knowledge base with an undoable inbox.",
  "engines": { "bb": ">=0.48", "bbPluginSdk": ">=0.6.132" },
  "bb": {
    "name": "BB Dreaming",
    "description": "Nightly consolidation of bb memory and knowledge base with an undoable inbox.",
    "branding": { "icon": "Moon" },
    "server": "./server.ts",
    "skills": ["skills"]
  },
  "scripts": {
    "build": "bb plugin build",
    "typecheck": "tsc --noEmit",
    "test": "node --experimental-strip-types --import ./tests/ts-resolver.mjs --test tests/*.test.ts"
  },
  "dependencies": { "zod": "^4.5.4" },
  "devDependencies": {
    "@get-bb/plugin-sdk": "0.6.132",
    "@types/better-sqlite3": "^7.6.13",
    "@types/node": "^22.0.0",
    "better-sqlite3": "^12.11.1",
    "typescript": "^5.7.0"
  }
}
```

   Волна 2 добавляет `"app": "./app.tsx"` в блок `bb` и зависимости разработки `react`, `react-dom`, `@types/react`, `@types/react-dom` тех же версий, что у `plugins/bb-plugin-tasks-pro`.
2. **CLI** — `bb dreaming` (§12), **иконка** — `Moon`, **название** — `BB Dreaming` в навигации, настройках и справке.
3. **Структура Волны 1:**

```text
plugins/bb-plugin-dreaming/            [new]
├── package.json, package-lock.json, tsconfig.json, README.md, .gitignore
├── server.ts                          фабрика плагина: настройки, миграции, расписание, RPC, CLI
├── dist/                              результат `bb plugin build`, коммитится
├── skills/dreaming/SKILL.md
├── src/
│   ├── settings.ts                    схема и разбор настроек (§2)
│   ├── store.ts                       миграции, доступ к таблицам, ротация, DREAMS.md (§3)
│   ├── memory-client.ts               RPC `memory` и `bb memory add` (§4)
│   ├── scanner.ts                     Ступень 1 (§5)
│   ├── gates.ts                       3-Gate Scheduler и single-flight (§6)
│   ├── synthesizer.ts                 Ступень 2 (§7)
│   ├── proposals.ts                   Zod-схемы карточек, скоринг, пост-валидатор (§7.6, §8)
│   ├── path-guard.ts                  Hard Path Guard (§10)
│   ├── apply.ts                       Apply/Undo (§9)
│   ├── rpc.ts                         контракт RPC (§11)
│   └── cli.ts                         CLI (§12)
└── tests/                             `node --test`, `tests/ts-resolver.mjs` как у housekeeping
```

   `tsconfig.json` — как у `plugins/bb-plugin-housekeeping` (`strict`, `moduleResolution: "bundler"`, `noEmit`, `include`: `server.ts`, `src`, `tests`); Волна 2 добавляет `app.tsx`, `jsx: "react-jsx"` и `lib` с `DOM`.
4. **Границы.** Ни одного импорта из `plugins/bb-plugin-orchestrator/` и других плагинов; серверный код использует только асинхронные функции `node:fs/promises` (синхронные обходы ФС запрещены, тест границ `tests/boundaries.test.ts` [new] ищет `readFileSync`, `readdirSync`, `lstatSync`, `statSync`, `existsSync` в `server.ts` и `src/`).
   **Ни одного драйвера SQLite в процессе `bb-server`.** В `server.ts` и `src/**` нет загрузки модулей `node:sqlite`, `sqlite` и `better-sqlite3` ни в одной форме: статический `import` или `export … from`, `require(…)`, динамический `import(…)`, `process.getBuiltinModule(…)`, вызов функции из `createRequire(…)`. Разрешены только `import type` (стирается при сборке; так типизируется `bb.storage.database()`) и строковая константа `READONLY_ORCH_QUERY_SCRIPT` [new] (§14.2 п.2), которая исполняется только в дочернем процессе. Причина — POSIX-блокировки `fcntl` общие для всего процесса (§14.2 п.2, ADR-0085 альтернатива 8). Тест границ проверяет правило по AST компилятора TypeScript (`typescript` уже в зависимостях разработки), а не поиском подстроки: текст `require("node:sqlite")` внутри строкового литерала вызовом не является и правило не нарушает. Волна 2 добавляет проверку загрузки: отдельный дочерний процесс теста регистрирует `module.registerHooks` [new — API Node вне репозитория] с хуком `resolve`, который бросает ошибку на этих спецификаторах, когда `context.parentURL` лежит в `server.ts` или `src/`; затем импортирует `server.ts` и все `src/**/*.ts` и делает полный проход коннектора на фикстуре — хук не срабатывает (на Node 22.24 хук видит и `require`, и `import()` модуля `node:sqlite`). Фикстуры в `tests/` пользуются `node:sqlite` и `better-sqlite3` свободно.

## 2. Настройки

Схема — один вызов `bb.settings.define` (SDK принимает только скаляры `string`, `boolean`, `number`, `select`, `project`). Значения читаются на каждом тике и при каждом прогоне (`get()`), изменения ловит `onChange`. Ошибка разбора отдельной настройки не роняет плагин: значение заменяется значением по умолчанию с записью `settings-invalid` [new] в дневник (§3.5).

| Ключ | Тип | По умолчанию | Смысл |
|---|---|---|---|
| `scheduleEnabled` [new] | `boolean` | `false` | Включает прогоны по расписанию (§6). Выключено при поставке |
| `applyMode` [new] | `select`: `smart-auto`, `full-auto`, `manual` | `"smart-auto"` | Режим автоприменения карточек в конце полного прогона (§9.6): `smart-auto` — «Умный автопилот», `full-auto` — плюс `kb.patch`, `manual` — всё ждёт решения владельца |
| `projectIds` [new] | `string`, многострочная | `""` | Проекты для расписания, по одному `projectId` в строке; пусто — все проекты из `bb.sdk.projects.list` |
| `knowledgeRoots` [new] | `string`, многострочная | `""` | Корни базы знаний, по одному абсолютному пути в строке (пример: `/srv/knowledge-base`). Пусто — файловая часть и `kb.patch` выключены |
| `dreamsExportPath` [new] | `string` | `""` | Путь экспорта `DREAMS.md` внутри одного из корней; пусто — экспорт выключен (§3.6) |
| `synthProviderId` [new] | `string` | `"agy"` | Провайдер синтеза |
| `synthModel` [new] | `string` | `"gemini-4-neon"` | Модель синтеза |
| `synthReasoningLevel` [new] | `string` | `"high"` | Уровень рассуждения |
| `synthServiceTier` [new] | `string` | `"default"` | Уровень обслуживания |
| `synthTimeoutMinutes` [new] | `number` | `30` | Предел ожидания треда синтеза, `5..120` |
| `promptBudgetTokens` [new] | `number` | `900000` | Бюджет промпта в окне 1M, `100000..950000` |
| `minScore` [new] | `number` | `55` | Порог итоговой оценки карточки, `0..100` |
| `timeGateHours` [new] | `number` | `48` | Time Gate, часы |
| `activityMinThreads` [new] | `number` | `5` | Activity Gate, минимум новых тредов |
| `activityMinDays` [new] | `number` | `2` | Activity Gate, минимум разных календарных дней |
| `quietMinutes` [new] | `number` | `30` | Quiet Gate, минуты тишины |
| `windowStart` [new] | `string` | `"02:00"` | Начало окна, местное время сервера, `HH:MM` |
| `windowEnd` [new] | `string` | `"06:00"` | Конец окна (не включительно); окно через полночь допустимо |
| `scanClaudeMemory` [new] | `boolean` | `false` | Включает односторонний скан `.claude/**/memory/*.md` (§5.7) |
| `claudeMemoryRoots` [new] | `string`, многострочная | `""` | Дополнительные корни этого скана (пример: `/workspace/project`); основная рабочая копия проекта сканируется всегда, когда скан включён |

Четыре настройки `synth*` вместе — значение модели синтеза `{ providerId: "agy", model: "gemini-4-neon", reasoningLevel: "high", serviceTier: "default" }`; его можно перенастроить на любую модель BB (в Волне 2 — через `experimental_ProviderModelPicker`, §14.1). Разбор многострочных настроек — `parseLines` [new]: обрезка пробелов, пустые строки и строки с `#` в начале пропускаются, дубликаты убираются. Корень базы знаний принимается, только если путь абсолютный, существует, является каталогом (не символической ссылкой) и сам не попадает под Path Guard (§10 п.4); отвергнутый корень пишет `knowledge-root-rejected` [new] в дневник.

## 3. Хранилище

### 3.1. База и миграции

База плагина — `const db = bb.storage.database();` (SQLite плагина, режим WAL). Миграции — `bb.storage.migrate(db, DREAM_MIGRATIONS)` [new] при старте фабрики: индекс элемента массива — номер миграции, массив только дополняется. Каждый элемент — одна SQL-инструкция. Ревизия 1.1 правит `[0]` и `[3]` на месте и добавляет `[10]`: до первой выкладки Волны 1 миграции ни на одной базе не применялись; после выкладки изменения схемы — только новыми элементами.

```sql
-- DREAM_MIGRATIONS[0]
CREATE TABLE dream_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL,
  run_trigger TEXT NOT NULL CHECK (run_trigger IN ('schedule','manual')),
  mode TEXT NOT NULL CHECK (mode IN ('scan-only','full')),
  status TEXT NOT NULL CHECK (status IN ('running','succeeded','skipped','failed')),
  skip_reason TEXT,
  apply_mode TEXT NOT NULL CHECK (apply_mode IN ('smart-auto','full-auto','manual')),
  gates_json TEXT NOT NULL DEFAULT '{}',
  signals_json TEXT NOT NULL DEFAULT '[]',
  themes_json TEXT NOT NULL DEFAULT '[]',
  signal_count INTEGER NOT NULL DEFAULT 0,
  new_thread_count INTEGER NOT NULL DEFAULT 0,
  synth_thread_id TEXT,
  synth_provider_id TEXT,
  synth_model TEXT,
  synth_permission_mode TEXT,
  prompt_tokens_est INTEGER,
  proposal_count INTEGER NOT NULL DEFAULT 0,
  auto_applied_count INTEGER NOT NULL DEFAULT 0,
  dropped_count INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  started_at INTEGER NOT NULL,
  finished_at INTEGER
)
-- DREAM_MIGRATIONS[1]
CREATE INDEX dream_runs_project_started_idx ON dream_runs(project_id, started_at DESC)
-- DREAM_MIGRATIONS[2]  single-flight: не больше одной строки 'running'
CREATE UNIQUE INDEX dream_runs_running_idx ON dream_runs(status) WHERE status = 'running'
-- DREAM_MIGRATIONS[3]
CREATE TABLE dream_proposals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER NOT NULL REFERENCES dream_runs(id),
  project_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('memory.merge','memory.update','memory.prune',
    'memory.promote','kb.patch','pinned.conflict','role_pack.checklist_hint')),
  status TEXT NOT NULL CHECK (status IN ('pending','auto_applied','applied','rejected',
    'undone','stale','failed')),
  semantic_title TEXT NOT NULL,
  theme_id TEXT NOT NULL,
  rationale TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  before_json TEXT NOT NULL,
  after_json TEXT NOT NULL,
  before_text TEXT NOT NULL,
  after_text TEXT NOT NULL,
  signals_json TEXT NOT NULL,
  score INTEGER NOT NULL CHECK (score BETWEEN 0 AND 100),
  evidence_refs_json TEXT NOT NULL DEFAULT '[]',
  fingerprint TEXT NOT NULL,
  error TEXT,
  created_at INTEGER NOT NULL,
  decided_at INTEGER,
  undone_at INTEGER
)
-- DREAM_MIGRATIONS[4]
CREATE INDEX dream_proposals_status_idx ON dream_proposals(status, created_at DESC)
-- DREAM_MIGRATIONS[5]  одна ожидающая карточка на один отпечаток
CREATE UNIQUE INDEX dream_proposals_pending_fp_idx ON dream_proposals(fingerprint) WHERE status = 'pending'
-- DREAM_MIGRATIONS[6]
CREATE TABLE dream_backups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  proposal_id INTEGER NOT NULL REFERENCES dream_proposals(id),
  run_id INTEGER NOT NULL REFERENCES dream_runs(id),
  step INTEGER NOT NULL,
  target_kind TEXT NOT NULL CHECK (target_kind IN ('memory','file')),
  target_ref TEXT NOT NULL,
  op TEXT NOT NULL CHECK (op IN ('update','delete','create')),
  before_json TEXT,
  after_json TEXT,
  before_content TEXT,
  before_sha256 TEXT,
  after_sha256 TEXT,
  restored_ref TEXT,
  created_at INTEGER NOT NULL,
  restored_at INTEGER
)
-- DREAM_MIGRATIONS[7]
CREATE INDEX dream_backups_proposal_idx ON dream_backups(proposal_id, step)
-- DREAM_MIGRATIONS[8]
CREATE TABLE dream_diary (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER REFERENCES dream_runs(id),
  proposal_id INTEGER REFERENCES dream_proposals(id),
  event TEXT NOT NULL,
  level TEXT NOT NULL CHECK (level IN ('info','warn','error')),
  message TEXT NOT NULL,
  data_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
)
-- DREAM_MIGRATIONS[9]
CREATE INDEX dream_diary_created_idx ON dream_diary(created_at DESC)
-- DREAM_MIGRATIONS[10]  инспектор и откат сна целиком: карточки прогона по порядку
CREATE INDEX dream_proposals_run_idx ON dream_proposals(run_id, id)
```

Время — миллисекунды эпохи (`Date.now()`). JSON-колонки пишутся `JSON.stringify` и читаются через Zod-схемы §7.4 и §8; нечитаемая строка карточки получает статус `failed` с ошибкой `corrupt-row` [new] и не применяется.

### 3.2. `dream_runs`

`status`: `running` → `succeeded` | `skipped` | `failed`. `run_trigger` [new] — `schedule` или `manual`. `skip_reason` [new] — один из `gates-closed`, `locked`, `no-signals`, `disabled`. `apply_mode` [new] — значение `applyMode` на момент старта прогона; именно оно, а не текущая настройка, решает автоприменение карточек этого прогона (§9.6). `gates_json` — снимок §6.4. `signals_json` — сигналы Ступени 1 (не больше 2000, лишние обрезаются с отметкой `truncated: true`). `themes_json` [new] — массив тем `DreamTheme[]` [new] после пост-валидации (§7.4, §7.6 п.0); у прогонов `scan-only`, `skipped` и упавших до разбора ответа — `[]`. В Волне 2 полный прогон ставит первой тему коннектора оркестратора `role-pack-review-hints`, если коннектор дал карточки; она сохраняется и при пропущенной Ступени 2, и при 0 тем от модели, а в `scan-only` не появляется (§14.2 п.6). `dropped_count` — карточки, отброшенные пост-валидатором (§7.6). `auto_applied_count` [new] — карточки прогона, получившие `auto_applied` (§9.6); отмена позже не уменьшает счётчик. **Восстановление лока:** при старте фабрики и на каждом тике строка `running` старше `synthTimeoutMinutes + 15` минут переводится в `failed` с ошибкой `stale-lock` [new]; затем её тред синтеза (если записан) получает `stop` и `archive` (ошибки только в журнал).

### 3.3. `dream_proposals`

Статусы и переходы:

| Из | В | Кто |
|---|---|---|
| — | `pending` | синтез (§7.7) |
| `pending` | `auto_applied` [new] | `autoApplyRun` [new] при успехе (§9.6) |
| `pending` | `applied` | `applyProposal` [new] при успехе по действию владельца |
| `pending` | `stale` | `applyProposal` (владелец или автоприменение): версия памяти или `sha256` файла не совпали, имя для `memory.promote` занято |
| `pending` | `failed` | `applyProposal` (владелец или автоприменение): ошибка RPC/CLI/ФС после компенсации (§9.4) |
| `pending` | `rejected` | `rejectProposal` [new] |
| `applied`, `auto_applied` | `undone` | `undoProposal` [new] или `undoRun` [new] при успехе (§9.3, §9.7) |

**Смысловые поля** (есть у каждой карточки любого статуса, отдаются RPC `getProposal`, `getRun` и CLI `--json`):

- `semantic_title` [new] — человеческий заголовок сути смыслового сдвига («Порядок ревью теперь задаёт политика плагина, а не память»), а не тип операции; 1..120 символов.
- `theme_id` [new] — `themeId` темы из `dream_runs.themes_json` того же прогона.
- `rationale` — развёрнутое объяснение: какое противоречие найдено или какое правило выкристаллизовалось и почему изменение верно.
- `evidence_refs_json` [new] — массив `EvidenceRef` (§7.4) после пост-валидации: треды, пути статей базы знаний и контрактов (ADR, спеки), `id` записей памяти, сигналы — с цитатами; UI делает их кликабельными (§14.1).
- `before_text` [new] и `after_text` [new] — полный текст «До» и «После» для построчного диффа; строит плагин, не модель (`renderProposalTexts` [new], §7.7). `payload_json`, `before_json` и `after_json` остаются машинными снимками для применения и отмены.

`fingerprint` — `sha256` канонической JSON-записи `{ kind, targets, change }` (ключи по алфавиту; `targets` — отсортированные `id` памяти или канонические пути, `change` — нормализованная полезная нагрузка без текстовых пояснений). Повтор отпечатка уже ожидающей карточки не вставляется (индекс `dream_proposals_pending_fp_idx`), карточка учитывается в `dropped_count` с причиной `duplicate`.

### 3.4. `dream_backups` и ротация

Одно применение карточки пишет одну или несколько строк (`step` — порядок шагов §9). Для памяти: `before_json` / `after_json` — полные `MemoryRecord` (у `op = 'create'` `before_json = NULL`, у `op = 'delete'` `after_json = NULL`). Для файлов: `target_ref` — канонический путь, `before_content` и `before_sha256` (у `op = 'create'` — `NULL`), `after_sha256`. `restored_ref` — новый `id` записи, созданной при отмене удаления.

**Ротация** (`rotateBackups` [new], после каждого успешного применения, в одной транзакции): **бэкап** — все строки одной карточки. Хранятся бэкапы не больше 50 последних применённых карточек (статусы `applied` и `auto_applied` считаются вместе; один прогон даёт не больше 50 карточек, поэтому свежий сон всегда откатывается целиком) и только из 20 последних прогонов, у которых есть бэкапы; остальные строки удаляются целиком по карточке. Отмена карточки без бэкапа отказывает `backup-expired` [new].

### 3.5. `dream_diary`

Журнал событий для `bb dreaming diary` и вкладки «Diary» (Волна 2). Закрытый список `event`: `run-started`, `run-skipped`, `run-finished`, `run-failed`, `scan-finished`, `synth-spawned`, `synth-finished`, `synth-cleanup-failed`, `proposal-created`, `proposal-dropped`, `proposal-applied`, `proposal-auto-applied`, `auto-apply-skipped`, `proposal-stale`, `proposal-failed`, `proposal-rejected`, `proposal-undone`, `undo-failed`, `run-undone`, `run-undo-partial`, `theme-source-dropped`, `export-written`, `export-refused`, `settings-invalid`, `knowledge-root-rejected`, `synth-workspace-changed` [new — весь список]. Хранение — 90 дней или 5000 последних строк, что меньше; чистка после каждого прогона. В `message` и `data_json` не пишутся содержимое записей памяти и файлов целиком (только `id`, имена, пути и хеши).

### 3.6. Экспорт `DREAMS.md` с anti-wipe проверкой

`exportDreamsMd` [new] запускается после каждого прогона и после каждого `apply`/`undo`, если задан `dreamsExportPath`. Содержимое: первая строка — маркер `<!-- bb-dreaming:export v1 -->`, затем сводка последних 20 прогонов (дата, проект, статус, режим `apply_mode`, число сигналов, карточек и автоприменённых карточек, заголовки тем) и список карточек за 30 дней (статус, тип, `semantic_title`, оценка). Тексты памяти, `before_text` и `after_text` в экспорт не попадают.

Anti-wipe (любой отказ — событие `export-refused` с причиной, файл не трогается):

1. Путь абсолютный и лежит внутри одного из корней; для этого корня и относительного пути выполняются правила Path Guard §10 п.1–4 (п.5 к экспорту не применяется), имя файла — ровно `DREAMS.md`; иначе `export-path-rejected`.
2. Если файл существует и его первая строка не маркер — `export-foreign-file`: чужой файл плагин не перезаписывает.
3. Если существующий файл больше 1 КиБ, а новое содержимое меньше половины его размера — `export-would-wipe`.
4. Запись — временный файл в том же каталоге и `rename`.

## 4. Внешние контракты

### 4.1. RPC встроенного плагина `memory`

Вызовы — `bb.sdk.plugins.callRpc({ pluginId: "memory", method, input, outputSchema })`; `outputSchema` — собственные Zod-схемы плагина в `src/memory-client.ts`, совпадающие со схемами владельца (проверены по встроенному плагину `memory` версии `0.2.0`):

```ts
// MemoryRecord [new] — строгий объект
{ id: string; scope: "global" | "project"; projectId: string | null; name: string;
  summary: string; details: string;
  kind: "fact" | "preference" | "decision" | "procedure" | "episode" | "reference";
  tags: string[]; importance: number /* 0..100 */; pinned: boolean;
  sourceThreadId: string | null; writeReason: string;
  version: number; createdAt: number; updatedAt: number }

listMemories   input: null
               output: { memories: MemoryRecord[] }          // все проекты и global
updateMemory   input: { id, expectedVersion, summary, details, kind, tags, importance, pinned } // все поля обязательны
               output: { memory: MemoryRecord }
deleteMemory   input: { id, expectedVersion }
               output: { deleted: { id: string; version: number } }
```

Правила: `updateMemory` всегда получает полный набор полей (неизменённые копируются из свежего снимка); удаление у владельца мягкое. Ошибка конфликта версии и ошибка «не найдено» от владельца приводят к статусу `stale`, любая другая ошибка RPC — к `failed` (§9.4).

### 4.2. Создание записи — `bb memory add`

`createMemory` [new] вызывает `execFile("bb", args, { env, timeout: 60_000 })` строго массивом аргументов без shell:

```ts
const args = ["memory", "add", "--scope", scope, "--name", name, "--summary", summary,
  "--details", details, "--reason", reason, "--kind", kind,
  ...(tags.length ? ["--tag", tags.join(",")] : []),
  "--importance", String(importance), ...(pinned ? ["--pinned"] : []), "--json"];
const env = { ...process.env, ...(projectId ? { BB_PROJECT_ID: projectId } : {}) };
```

Ограничения CLI владельца проверяются до вызова: `name` — `^[a-z0-9][a-z0-9._-]{0,79}$`, `summary` ≤ 400, `details` ≤ 16000, `reason` ≤ 500 символов, не больше 20 тегов в нижнем регистре, `importance` — целое `0..100`. Созданная запись находится повторным `listMemories` по тройке `(scope, projectId, name)`; формат stdout команды не разбирается. `--pinned` ставится только при восстановлении закреплённой записи (§9.3); `memory.promote` закреплённых записей не создаёт.

### 4.3. Треды и проекты

Используются только методы SDK `0.6.132`: `bb.sdk.projects.list`, `bb.sdk.projects.get` (поле `sources[].path` при `isDefault: true`), `bb.sdk.threads.list` (фильтры `projectId`, `archived`, `includeHidden`, `limit`, `offset`; поля `createdAt`, `updatedAt`, `parentThreadId`, `originPluginId`), `bb.sdk.threads.listRunning`, `bb.sdk.threads.output`, `bb.sdk.providers.models`, `bb.sdk.threads.spawn`, `bb.sdk.threads.wait`, `bb.sdk.threads.stop`, `bb.sdk.threads.archive`.

## 5. Ступень 1 — Pre-Scanner (`src/scanner.ts`)

`runPreScan(ctx)` [new] — 0 токенов, только чтение. Возвращает `{ signals: DreamSignal[]; memories: MemoryRecord[]; contracts: ContractDoc[]; knowledgeFiles: KnowledgeFile[] }` [new].

```ts
// DreamSignal [new]
{ code: SignalCode; scope: "memory" | "kb" | "claude"; ref: string; projectId: string | null;
  detail: string; evidence?: string }
```

Закрытый список `code` [new]: `memory.broken-path`, `kb.broken-link`, `kb.broken-wikilink`, `memory.stale-relative-date`, `kb.stale-relative-date`, `memory.duplicate-name`, `memory.duplicate-tags`, `claude.orphan-memory`.

### 5.1. Источники

1. **Память** — `listMemories`; в область прогона попадают записи `projectId === <проект прогона>` и `scope === "global"`.
2. **Корни базы знаний** — обход `readdir` с `lstat` (символические ссылки не открываются и не обходятся), только файлы `*.md`, пропуск каталогов `.git`, `node_modules`; не больше 5000 файлов и 1 МиБ на файл (сверх — пропуск с отметкой в сводке сканирования).
3. **Контракты** — из основной рабочей копии проекта: список файлов `git -C <root> ls-tree -r --name-only -z HEAD`, отбор по §10 п.4, чтение с диска; не больше 64 КиБ на файл. Контракты не порождают сигналов сами по себе и передаются в Ступень 2 как эталон истины.

### 5.2. Проверка путей (`memory.broken-path`)

Из `summary` и `details` записи извлекаются токены путей (`extractPathTokens` [new]): абсолютные пути и относительные с `/` и расширением файла, в обратных кавычках или отдельными словами; URL и токены с `*`, `<`, `>` пропускаются. Путь битый, если он отсутствует **и** на диске (`lstat` относительно основной рабочей копии проекта для относительных путей), **и** в дереве `HEAD` (`git ls-tree -r --name-only -z HEAD`, один вызов на корень за прогон, кэш в памяти, таймаут 10 с). `git fetch` и любые команды, меняющие репозиторий, не вызываются; окружение `git` очищается от `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`, `GIT_COMMON_DIR`, `GIT_OBJECT_DIRECTORY`. Абсолютные пути проверяются только на диске.

### 5.3. Битые ссылки (`kb.broken-link`, `kb.broken-wikilink`)

1. Markdown-ссылки `[текст](цель)` в файлах корней: проверяются только относительные цели без схемы (`http:`, `https:`, `mailto:` пропускаются); якорь `#…` отбрасывается; цель разрешается от каталога файла и должна существовать внутри того же корня.
2. `[[Имя]]`, `[[Имя|подпись]]`, `[[Имя#раздел]]`: ссылка жива, если в корне есть файл с базовым именем `Имя.md` (без учёта регистра).

### 5.4. Относительные даты (`memory.stale-relative-date`, `kb.stale-relative-date`)

Словарь `RELATIVE_DATE_PATTERNS` [new] (целые слова, без учёта регистра): «сегодня», «вчера», «завтра», «сейчас», «на этой неделе», «на прошлой неделе», «в этом месяце», `today`, `yesterday`, `tomorrow`, `this week`, `last week`, `this month`, `right now`. Сигнал — если фраза найдена, а запись не обновлялась больше 7 дней (`updatedAt` памяти, `mtime` файла).

### 5.5. Дубли (`memory.duplicate-name`, `memory.duplicate-tags`)

1. Имена совпадают после нормализации (нижний регистр, удаление `-`, `_`, `.`) у записей разных областей или проектов в пределах области прогона.
2. Записи одного `kind` с не меньше чем 3 тегами и коэффициентом Жаккара наборов тегов не меньше `0.8`.
`ref` сигнала — `id` записей через запятую в порядке возрастания.

### 5.6. Контракты как эталон истины

Ступень 1 не сравнивает смысл записей с контрактами; противоречия ищет Ступень 2 по переданным выдержкам. Контрактные файлы ни на одном этапе не являются целью записи (§10).

### 5.7. Осиротевшие `.claude/**/memory/*.md` (`claude.orphan-memory`)

Только при `scanClaudeMemory: true`. Корни — основная рабочая копия проекта и `claudeMemoryRoots`. Файл сирота, если нет записи памяти в области прогона, чьё `name` совпадает с базовым именем файла после нормализации §5.5 или чьи `summary`/`details` содержат его первый заголовок. Скан односторонний: файлы только читаются, никогда не меняются и не удаляются.

## 6. 3-Gate Scheduler (`src/gates.ts`)

### 6.1. Регистрация

`bb.background.schedule("dream-sweep", DREAM_SWEEP_CRON, tick)` [new]; `DREAM_SWEEP_CRON = "*/15 * * * *"` (местное время сервера). Расписание регистрируется всегда; `tick` сначала читает настройки и при `scheduleEnabled === false` сразу возвращается без записей в базу и без вызовов SDK.

### 6.2. Гейты

`evaluateGates(projectId, now, deps)` [new] возвращает снимок §6.4. Прогон по расписанию стартует, только если открыты все три:

1. **Time Gate:** с `finished_at` последнего прогона проекта со статусом `succeeded` и режимом `full` прошло не меньше `timeGateHours` (48 ч). Нет такого прогона — гейт открыт.
2. **Activity Gate:** с той же отметки (нет её — за последние `timeGateHours`) в проекте создано не меньше `activityMinThreads` (5) тредов минимум в `activityMinDays` (2) разных местных календарных днях. Считаются корневые и дочерние треды, включая архивные и скрытые, кроме созданных этим плагином (`originPluginId === "dreaming"` или `id` из `dream_runs.synth_thread_id`). Список — страницы `bb.sdk.threads.list({ projectId, archived, includeHidden: true, limit: 200, offset })` для `archived: false` и `archived: true`, не больше 2000 тредов на проект.
3. **Quiet & Window Gate:** местное время в окне `[windowStart, windowEnd)`; в проекте нет работающих тредов (ответ `bb.sdk.threads.listRunning` — пары `{ id, hostId }` без проекта, поэтому `id` пересекаются со списком тредов проекта из п.2; треды плагина не считаются); максимальный `updatedAt` тредов проекта не позже `now − quietMinutes` (30 мин).

### 6.3. Тик и single-flight

1. Выбор проекта: из `projectIds` (пусто — все проекты) берутся проекты, у которых открыты все три гейта; из них — проект с самым старым последним успешным прогоном (без прогона — первым). За один тик — не больше одного прогона.
2. Лок: вставка строки `dream_runs` со статусом `running` в транзакции. Нарушение индекса `dream_runs_running_idx` означает, что прогон уже идёт: тик завершается без записи (ручной запуск в этом случае отвечает `locked`, §12).
3. **Пропуск LLM:** если на тике расписания Ступень 1 дала 0 сигналов и `new_thread_count === 0`, прогон завершается статусом `skipped` с `skip_reason = 'no-signals'`, Ступень 2 не запускается.
4. Автоприменение (§9.6) выполняется внутри лока, после записи карточек и до перевода строки в конечный статус.
5. Лок снимается переводом строки в конечный статус в блоке `finally`.

### 6.4. Снимок гейтов

```ts
// GateSnapshot [new]
{ time: { open: boolean; lastSuccessAt: number | null; hoursSince: number | null };
  activity: { open: boolean; newThreads: number; distinctDays: number };
  quiet: { open: boolean; inWindow: boolean; runningThreads: number; lastActivityAt: number | null };
  open: boolean }
```

Ручной запуск (`bb dreaming run`, RPC `startRun` [new]) гейты не проверяет, но берёт тот же лок и пишет снимок для справки.

## 7. Ступень 2 — Semantic Synthesis (`src/synthesizer.ts`)

### 7.1. Сборка промпта

`buildSynthesisPrompt(input, budgetTokens)` [new]. Оценка токенов — `Math.ceil(utf8Bytes / 4)`. Части в порядке приоритета:

1. Инструкция и JSON-схема ответа (§7.4) — фиксированный текст; требование отвечать **одним** JSON-объектом без markdown, не вызывать инструменты и не менять файлы. Инструкция требует сначала выделить смысловые темы прогона (`themes`) — что ревизовалось, что подтверждено или пересмотрено по свежим тредам и ADR, какой одноразовый шум осознанно отсеян и почему, — затем привязать каждую карточку к теме (`themeId`) и дать ей заголовок сути смыслового сдвига (`semanticTitle`), а не название операции.
2. Сигналы Ступени 1 — все.
3. Записи памяти области — все, с `id`, `version`, `pinned`, `scope`, `name`, `kind`, `tags`, `summary`, `details`.
4. Контракты — выдержки, не больше 25% бюджета: `AGENTS.md`, `CLAUDE.md`, затем ADR (новые первыми), затем спеки.
5. Дайджесты новых тредов проекта с прошлого успешного прогона — не больше 50: `threadId`, `title`, `createdAt`, `parentThreadId`, последний ответ из `bb.sdk.threads.output` (обрезка до 4 КиБ).
6. Файлы базы знаний — сначала упомянутые в сигналах, затем по убыванию `mtime`, до исчерпания бюджета.

Если части 1–3 не помещаются в `promptBudgetTokens`, прогон завершается `failed` с ошибкой `prompt-over-budget` [new]. Каждому файлу базы знаний, попавшему в промпт, плагин до запуска треда считает `sha256` (снимок `promptFileHashes` [new]); пути в промпте — относительные к корню с номером корня.

### 7.2. Режим прав

`resolveSynthPermissionMode` [new] вызывает `bb.sdk.providers.models({ projectId, providerId })` и выбирает первый из `SYNTH_PERMISSION_MODE_PREFERENCE = ["readonly", "accept-edits"]` [new], который есть в `capabilities.permissionModes` провайдера (значение берётся из каталога, а не из списка, как у Advisor).

Сигнатура по `.d.ts` SDK `0.6.132`: `models(args?: ProviderModelsArgs): Promise<ProviderModelsResult>`, где `ProviderModelsResult = SystemExecutionOptionsResponse`. `ProviderModelsArgs` — ровно один из трёх вариантов: `{ environmentId }` (без `hostId` и `projectId`), `{ hostId, projectId? }` (без `environmentId`) или `{ projectId? }` (без `environmentId` и `hostId`); к любому добавляются необязательные `providerId`, `preferCached`, `signal`. Плагин использует третий вариант `{ projectId, providerId }`: у треда синтеза ещё нет окружения, а `hostId` плагин не выбирает. Других полей в аргументах нет. Список режимов — `res.providers.find((p) => p.id === providerId)?.capabilities.permissionModes`; провайдер не найден или `available === false` — каталог считается недоступным (ниже). В `.d.ts` `0.6.132` перечисление `permissionModes` содержит только `accept-edits`, `auto`, `full`; `readonly` стоит в списке предпочтений первым на случай более нового хоста и сравнивается как строка, поэтому на хосте `0.6.132` выбор фактически — `accept-edits`. Режимы `auto` и `full` не используются никогда. Каталог недоступен — пробуются оба значения по порядку при `spawn`, отказ узкого режима переходит к следующему. Ни один не подошёл — `failed` с ошибкой `synth-permission-unavailable` [new]. Выбранный режим пишется в `synth_permission_mode`.

### 7.3. Запуск и гарантированная уборка

```ts
let threadId: string | null = null;
try {
  const thread = await bb.sdk.threads.spawn({
    projectId,
    environment: { type: "project-default" },
    providerId, model, reasoningLevel, serviceTier,
    permissionMode,                       // §7.2
    visibility: "hidden",
    title: `BB Dreaming · synthesis #${runId}`,
    prompt,
    pluginMetadata: { dreamRunId: runId },
  });
  threadId = thread.id;                   // сразу в dream_runs.synth_thread_id
  await waitForIdle(threadId, synthTimeoutMinutes * 60_000);   // §7.3 п.1
  const { output } = await bb.sdk.threads.output({ threadId });
  return parseSynthesisOutput(output);    // §7.5
} finally {
  if (threadId) {
    await bb.sdk.threads.stop({ threadId }).catch(logCleanup);
    await bb.sdk.threads.archive({ threadId }).catch(logCleanup);
  }
}
```

1. `waitForIdle` [new] ждёт кусками: `bb.sdk.threads.wait({ threadId, status: "idle", timeoutMs: 60_000 })`; истечение куска (вызов отклоняется) ведёт к `bb.sdk.threads.get({ threadId })`: статус `error` — прогон `failed` с ошибкой `synth-error` [new], иначе следующий кусок; общий предел `synthTimeoutMinutes` исчерпан — `synth-timeout` [new].
2. Поля `spawn` проверены по `ThreadSpawnArgs` SDK `0.6.132` (`CreateThreadRequest` без `input`/`origin`): `projectId`, `environment` (`{ type: "project-default" }`), `providerId`, `model`, `reasoningLevel`, `serviceTier`, `permissionMode`, `visibility` (`"hidden" | "visible"`), `title`, `prompt`, `pluginMetadata`. Тип `permissionMode` в SDK `0.6.132` перечисляет только `accept-edits`, `auto`, `full`; значение `readonly` берётся из каталога провайдера (§7.2).
3. `logCleanup` пишет событие `synth-cleanup-failed` и не меняет исход прогона. `output === null` — `synth-empty-output` [new].

После завершения треда плагин пересчитывает `sha256` файлов из `promptFileHashes`; расхождение пишет `synth-workspace-changed` (уровень `warn`) — карточки `kb.patch` по изменённым файлам при применении всё равно станут `stale` (§9.2).

### 7.4. Схема ответа

`synthesisResponseSchema` [new] (Zod, все объекты `.strict()`):

```ts
{ version: 1, themes: DreamTheme[] /* 0..20 */, proposals: ProposalDraft[] /* не больше 50 */ }

DreamTheme   = { themeId: string /* ^[a-z0-9][a-z0-9-]{0,39}$, уникален в ответе */;
                 title: string /* 1..120 */;
                 meaningSummary: string /* 1..2000: что ревизовалось, что подтверждено или
                   пересмотрено по свежим тредам и ADR, какой одноразовый шум отсеян и почему */;
                 sourceThreadIds: string[] /* 0..20 */; sourceDocPaths: string[] /* 0..20 */ }
EvidenceRef  = { type: "thread" | "memory" | "file" | "signal"; ref: string; quote?: string /* ≤ 500 */ }
ModelSignals = { relevance: int 0..100; consolidation: int 0..100; richness: int 0..100 }
Common       = { themeId: string /* themeId одной из themes */;
                 semanticTitle: string /* 1..120 */; rationale: string /* 1..2000 */;
                 signals: ModelSignals; evidenceRefs: EvidenceRef[] /* 1..20 */ }

ProposalDraft = Common & (
  | { kind: "memory.merge";   keepId; mergeIds: string[] /* 1..10 */; summary; details; tags; kindOf?; importance? }
  | { kind: "memory.update";  memoryId; summary?; details?; kindOf?; tags?; importance? } // хотя бы одно поле
  | { kind: "memory.prune";   memoryId }
  | { kind: "memory.promote"; scope: "project" | "global"; name; summary; details; kindOf; tags; importance; reason }
  | { kind: "kb.patch";       root: int; path: string; mode: "edit"; edits: { find: string; replace: string }[] /* 1..20 */ }
  | { kind: "kb.patch";       root: int; path: string; mode: "create"; content: string /* ≤ 256 КиБ */ }
)
```

`kindOf` — вид записи памяти (`fact`, …, `reference`); поле названо так, чтобы не конфликтовать с дискриминатором. `DreamTheme`, `themeId`, `semanticTitle`, `meaningSummary`, `sourceThreadIds`, `sourceDocPaths` [new]. Тема без карточек допустима: она фиксирует, что смысл пересмотрен и подтверждён без изменений или что найденное отсеяно как шум. `sourceDocPaths` и `ref` у `EvidenceRef` типа `file` — пути ровно в том виде, как они даны в промпте (§7.1: номер корня и относительный путь для базы знаний, путь от основной рабочей копии для контрактов). Модель не может предложить `pinned.conflict` и `role_pack.checklist_hint`: первый создаёт пост-валидатор (§7.6 п.4), второй — коннектор Волны 2 (§14.2).

### 7.5. Разбор

`parseSynthesisOutput` [new]: из ответа берётся первый JSON-объект верхнего уровня (допускается обёртка в блок кода), `JSON.parse`, затем `synthesisResponseSchema.safeParse`. Ошибка — прогон `failed` с ошибкой `synth-invalid-json` [new] или `synth-schema-mismatch` [new] (первые 3 проблемы Zod в `error`), карточки не создаются.

### 7.6. Скоринг и пост-валидатор

`validateDrafts(drafts, ctx)` [new] детерминированно обрабатывает каждый черновик; отброшенный пишет `proposal-dropped` с причиной и увеличивает `dropped_count`.

0. **Темы** (`validateThemes` [new], до черновиков). Повтор `themeId` в ответе — прогон `failed` с ошибкой `synth-schema-mismatch`. Из `sourceThreadIds` убираются `id`, которых нет в дайджестах §7.1 п.5, и тред синтеза; из `sourceDocPaths` — пути, которых не было в промпте; каждое удаление пишет `theme-source-dropped` (уровень `warn`), тема при этом остаётся. Пути приводятся к хранимому виду: `kb:<rootPath>/<relPath>` [new] для базы знаний (канонический корень вместо номера) и `contract:<relPath>` [new] для контрактов; так же приводится `ref` у `EvidenceRef` типа `file` в черновиках. Черновик с `themeId`, которого нет в `themes`, отбрасывается с причиной `unknown-theme` [new].
1. **Ссылки на память.** Каждый `id` есть в снимке области; иначе `unknown-memory`. `mergeIds` не содержит `keepId` и повторов.
2. **Ограничения владельца памяти** (§4.2) для всех текстовых полей; иначе `memory-limits`.
3. **`memory.promote`.** Не меньше 2 независимых `threadId` в `evidenceRefs` типа `thread`: разные значения, оба из дайджестов §7.1 п.5, ни один не тред синтеза и не связаны напрямую через `parentThreadId`. Иначе `promote-evidence`. Имя не занято в целевой области; иначе `name-taken`.
4. **Защита `[pinned]`.**
   - `memory.prune` закреплённой записи: если для неё есть сигнал `memory.broken-path` или `evidenceRefs` ссылается на контрактный файл — черновик превращается в `pinned.conflict` с `conflictType` `broken-path` или `contract-contradiction` и пустым предложением правки (карточка требует решения владельца); иначе `pinned-protected`.
   - `memory.merge`: закреплённая запись может быть только `keepId`; в `mergeIds` — `pinned-protected`.
   - `memory.update` закреплённой записи всегда превращается в `pinned.conflict` с теми же изменениями в `suggested`.
   - Превращённая карточка сохраняет `themeId`, `semanticTitle`, `rationale` и `evidenceRefs` черновика.
5. **Hard Path Guard** (§10) для `kb.patch`: при отказе — `path-guard:<причина>`. Для `mode: "edit"` каждая строка `find` встречается в текущем файле ровно один раз; иначе `patch-mismatch`. Плагин сам вычисляет новое содержимое, `beforeSha256`, `afterSha256` и единый diff (`unifiedPatch`) для UI. Для `mode: "create"` файл не существует; иначе `create-exists`. Номер корня `root` из черновика (номер в списке корней промпта) плагин заменяет каноническим `rootPath`: порядок настроек может измениться до применения.
6. **Скоринг** (`scoreProposal` [new]). Три сигнала даёт модель, три считает плагин по `evidenceRefs`. `frequency` одинакова для всех типов, `diversity` и `recency` считаются по-разному для `memory.promote` (вывод нового правила из тредов) и для карточек гигиены — всех остальных типов (`memory.merge`, `memory.update`, `memory.prune`, `kb.patch`, `pinned.conflict`, `role_pack.checklist_hint`), чьё доказательство — сам дефект, а не свежая активность:
   - `frequency = min(100, 20 × число разных ссылок)` — все типы.
   - **`memory.promote`:** `diversity = min(100, 34 × число разных threadId)`; `recency = round(100 × exp(−ageDays / 14))`, `ageDays` — возраст самого свежего доказательства (тред `createdAt`, запись `updatedAt`, файл `mtime`); без датированных доказательств — `0`.
   - **Карточки гигиены:** `diversity = min(100, 34 × число разных пар (type, ref) в evidenceRefs)`. `recency`: если среди `evidenceRefs` есть ссылка типа `signal` (сигнал Ступени 1 текущего прогона) или ссылка типа `file` на контракт (хранимый вид `contract:<relPath>`, §7.6 п.0), доказательство актуально, `ageDays = 0` и `recency = 100`; иначе `recency = max(HYGIENE_RECENCY_BASE, round(100 × exp(−ageDays / 14)))` [new] с `HYGIENE_RECENCY_BASE = 70` [new] и `ageDays` по тем же датам, что у `memory.promote`. Поэтому карточка гигиены, у которой в доказательствах только старые записи памяти или файлы базы знаний без тредов и сигналов (например, смысловой `memory.merge` двух старых дублей), получает нейтральную базу `recency = 70`, а добавление доказательства никогда не понижает оценку.
   - `score = round(0.30·relevance + 0.24·frequency + 0.15·diversity + 0.15·recency + 0.10·consolidation + 0.06·richness)` — итоговая оценка (`score_total` в формулировках задачи), колонка `score`.
   `score < minScore` — `below-threshold`. Шесть сигналов пишутся в `signals_json`. Порог автоприменения `memory.promote` (`AUTO_PROMOTE_MIN_SCORE = 75` [new], §9.6) от `minScore` не зависит.

   **Контрольные значения** (модельные сигналы `relevance 60`, `consolidation 50`, `richness 40`; запись памяти не обновлялась 60 дней, свежих тредов нет, `minScore = 55`):

   | Карточка | `evidenceRefs` | `frequency` | `diversity` | `recency` | `score` |
   |---|---|---|---|---|---|
   | `memory.prune` записи с битым путём | `memory:mem_example01`, `signal:memory.broken-path` | 40 | 68 | 100 | 60 |
   | `memory.update` по контракту | `memory:mem_example01`, `file:contract:AGENTS.md` | 40 | 68 | 100 | 60 |
   | смысловой `memory.merge` двух старых дублей | `memory:mem_example01`, `memory:mem_example02` | 40 | 68 | 70 | 56 |

   По формуле `memory.promote` тот же `memory.merge` дал бы `diversity 0`, `recency 1` и `score 35` (`below-threshold`): отдельная формула гигиены нужна, чтобы старые дефекты не отбрасывались за отсутствие свежих тредов.
7. **Дедуп** по `fingerprint` (§3.3).

### 7.7. Запись карточек

Прошедшие черновики пишутся в `dream_proposals` со статусом `pending` в одной транзакции вместе с `themes_json`, `proposal_count` и `dropped_count` прогона; прогон остаётся `running`. В Волне 2 в ту же транзакцию входят карточки коннектора оркестратора, а `themes_json` — слияние темы коннектора и тем Ступени 2 (§14.2 п.6). Затем выполняется автоприменение (§9.6), и только после него прогон получает `succeeded` с `auto_applied_count`. `before_json` — снимок «До» на момент синтеза (полные записи памяти или `{ path, sha256, content }` файла), `after_json` — «После» (ожидаемые записи или `{ path, sha256, content, unifiedPatch }`).

**Тексты «До/После»** (`renderProposalTexts` [new]) строятся из тех же снимков. Запись памяти выводится `renderMemoryText` [new]:

```text
# <name>  (<id>, v<version>)
scope: <scope> · kind: <kind> · importance: <importance> · pinned: <yes|no>
tags: <tag1>, <tag2>

<summary>

<details>
```

| `kind` | `before_text` | `after_text` |
|---|---|---|
| `memory.merge` | тексты **всех** сливаемых записей — `keepId`, затем `mergeIds` по порядку — с заголовками, через строку `---` | итоговая запись `keepId` |
| `memory.update` | запись до правки | запись после правки |
| `memory.prune` | удаляемая запись | пустая строка |
| `memory.promote` | пустая строка | создаваемая запись (без `id` и версии) |
| `kb.patch` | содержимое файла (`create` — пустая строка) | новое содержимое файла |
| `pinned.conflict` | закреплённая запись | запись с `suggested` (пустой `suggested` — тот же текст) |
| `role_pack.checklist_hint` | пустая строка | создаваемая запись памяти |

Единый diff для UI (`unifiedPatch`) сервер строит из `before_text` → `after_text` для всех типов карточек и отдаёт в `getProposal` (§11).

## 8. Типы карточек

Схемы полезной нагрузки — `proposalPayloadSchemas` [new] в `src/proposals.ts`; все семь типов есть в схеме и в CHECK-ограничении с Волны 1.

| `kind` | Полезная нагрузка | Применение (§9) | Отмена |
|---|---|---|---|
| `memory.merge` | `keepId`, `mergeIds[]`, итоговые `summary`, `details`, `tags`, `kind`, `importance`; версии всех записей | `updateMemory(keepId)`, затем `deleteMemory` каждой из `mergeIds` | восстановить `keepId`, пересоздать удалённые |
| `memory.update` | `memoryId`, `expectedVersion`, изменённые поля | `updateMemory` полным набором полей | `updateMemory` значениями «До» |
| `memory.prune` | `memoryId`, `expectedVersion` | `deleteMemory` | пересоздать запись |
| `memory.promote` | `scope`, `projectId`, `name`, `summary`, `details`, `kind`, `tags`, `importance`, `reason` | `bb memory add` (§4.2) | `deleteMemory` созданной записи |
| `kb.patch` | `rootPath` (канонический корень), `relPath`, `mode`, `beforeSha256`, `afterSha256`, `content` | запись файла (§9.2) | вернуть содержимое «До» или удалить созданный файл |
| `pinned.conflict` | `memoryId`, `expectedVersion`, `conflictType`, `contractRef?`, `suggested` (поля правки) | только по `id` с `allowPinned`: `updateMemory`, `pinned` остаётся `true`; пустой `suggested` — отказ `nothing-to-apply` [new] (карточку можно только отклонить) | `updateMemory` значениями «До» |
| `role_pack.checklist_hint` | `packId`, `scope`, `activeRev`, `hint`, `occurrences`, `taskKeys[]`, `delegationIds[]` | создать проектную запись памяти `kind: "procedure"`, тег `role-pack` (§4.2); оркестратор не меняется | `deleteMemory` созданной записи |

Генератор `role_pack.checklist_hint` — только коннектор Волны 2 (§14.2); в Волне 1 тип есть в схеме, применение и отмена покрыты тестами на фикстурной карточке.

## 9. Apply & Undo (`src/apply.ts`)

### 9.1. Общие правила

1. Все применения и отмены идут через один внутрипроцессный мьютекс (`applyMutex` [new]); прогон синтеза его не держит.
2. `applyProposal(id, { allowPinned, actor })`: карточка в статусе `pending`, иначе `not-pending` [new]; `pinned.conflict` без `allowPinned` — `pinned-confirmation-required` [new]. `actor` [new] — `owner` (CLI, RPC) или `auto` (§9.6); он влияет только на итоговый статус (`applied` или `auto_applied`) и событие дневника (`proposal-applied` или `proposal-auto-applied`): проверки, бэкап и компенсация одинаковы.
3. Перед любым изменением памяти — свежий `listMemories`. Версия каждой затронутой записи совпадает с `expectedVersion` из карточки; иначе карточка `stale`, изменений нет.
4. Каждый шаг пишет строку `dream_backups` **до** изменения (с `before_*`) и дополняет её `after_*` после успеха.
5. Успех — `applied` (или `auto_applied`), `decided_at`, событие, ротация (§3.4), экспорт (§3.6), `bb.rpc.experimental_invalidate(tags)` с тегами записи карточки из §11.1 (тот же вызов — после `stale`, `failed`, `rejected` и `undone`).

### 9.2. `kb.patch`

1. Путь заново проходит Path Guard (§10) — проверка при разборе не считается достаточной.
2. `edit`: файл читается, `sha256` совпадает с `beforeSha256`; иначе `stale`. Новое содержимое пишется во временный файл `.<имя>.dreaming-<случайное>.tmp` в том же каталоге, затем `rename` поверх цели. `sha256` записанного равен `afterSha256`.
3. `create`: запись `writeFile(path, content, { flag: "wx" })`; существующий файл — `stale`.
4. Временный файл удаляется в `finally`, если `rename` не случился.

### 9.3. Отмена

`undoProposal(id)`:

1. Карточка в статусе `applied` или `auto_applied`, бэкап на месте (иначе `not-applied` [new] или `backup-expired`). Отмена автоприменённой правки ничем не отличается от отмены применённой владельцем.
2. **Проверка «После»:** текущая версия каждой записи равна `after_json.version`, текущий `sha256` файла равен `after_sha256`, созданная запись существует. Иначе `undo-conflict` [new] без изменений: более поздние правки не затираются.
3. Шаги бэкапа откатываются в обратном порядке: `update` → `updateMemory` полями `before_json` с текущей версией; `delete` → `createMemory` с полями `before_json` (включая `pinned`), новый `id` пишется в `restored_ref`; если имя занято — повтор с именем `<name>-r<backupId>` (обрезка до 80 символов) и событие `warn`; `create` памяти → `deleteMemory`; файл `update` → временный файл и `rename` с `before_content`; файл `create` → удаление файла, только если его `sha256` равен `after_sha256`.
4. Успех — `undone`, `undone_at`, `restored_at` у строк бэкапа, событие `proposal-undone`, экспорт.

### 9.4. Частичный сбой

Если шаг применения падает после успешных предыдущих шагов, выполненные шаги откатываются по правилам §9.3 п.3, карточка получает `failed` с ошибкой; сбой отката пишет `undo-failed` (уровень `error`) с перечнем невосстановленных шагов в `data_json`.

### 9.5. Пакетное применение

`applyAll()` [new] (`apply --all`) обходит карточки `pending` по возрастанию `created_at` и вызывает `applyProposal` без `allowPinned`. Карточки `pinned.conflict` **всегда** пропускаются (`skipped: "pinned"`). Сочетание `--all` и `--allow-pinned` отклоняется ошибкой использования `allow-pinned-requires-id` [new]. Результат — список `{ id, outcome }`; ошибка одной карточки не останавливает остальные. `applyAll` трогает только `pending`: карточки `auto_applied` уже применены.

### 9.6. Автоприменение (`applyMode`)

`autoApplyRun(runId)` [new] вызывается в конце **полного** прогона (по расписанию или ручного `bb dreaming run` без `--scan-only`) после записи карточек (§7.7) и до снятия лока (§6.3 п.4–5). Прогон `scan-only` синтеза не запускает, карточек не создаёт и автоприменение не вызывает никогда.

Режим берётся из `dream_runs.apply_mode` прогона. Право карточки на автоприменение — `isAutoApplicable(card, mode)` [new]:

| Тип карточки | `smart-auto` (по умолчанию) | `full-auto` | `manual` |
|---|---|---|---|
| `memory.merge`, `memory.update`, `memory.prune` | да, если все затронутые записи `pinned: false` | да, то же условие | нет |
| `memory.promote` | да, если `score ≥ AUTO_PROMOTE_MIN_SCORE` (75) и не меньше 2 независимых `threadId` (§7.6 п.3) | да, то же условие | нет |
| `kb.patch` | нет | да, внутри принятых `knowledgeRoots` (Path Guard §10, `sha256`, бэкап — как при ручном применении) | нет |
| `pinned.conflict`, `role_pack.checklist_hint` | нет | нет | нет |

Правила:

1. Карточки обходятся по возрастанию `id` через `applyMutex`; каждая подходящая идёт в `applyProposal(id, { allowPinned: false, actor: "auto" })` со всеми проверками §9.1–§9.2: свежий `listMemories`, `expectedVersion`, `sha256`, бэкап до изменения, компенсация частичного сбоя. Итог карточки — `auto_applied`, `stale` или `failed`; неподходящие остаются `pending`.
2. **Повторная проверка закрепления.** Если по свежему `listMemories` хоть одна затронутая запись стала `pinned: true`, карточка не применяется и остаётся `pending`; событие `auto-apply-skipped` с причиной `pinned` [new].
3. **Не повторять отменённое.** Карточка, чей `fingerprint` совпадает с карточкой в статусе `rejected` или `undone` любого прошлого прогона, остаётся `pending`; событие `auto-apply-skipped` с причиной `previously-reverted` [new].
4. Ошибка одной карточки не останавливает остальные. Непредвиденное исключение самого `autoApplyRun` переводит прогон в `failed` (уже применённые карточки остаются `auto_applied` и откатываются §9.7).
5. Бейдж и счётчик `pendingCount` (§11, §14.1) считают **только** `pending`: автоприменённые правки их не увеличивают.

### 9.7. Откат сна целиком

`undoRun(runId)` [new] собирает карточки прогона в статусах `applied` и `auto_applied` и отменяет их по одной через `undoProposal` в **обратном** порядке применения (`decided_at` по убыванию, при равенстве — `id` по убыванию). Ошибка одной карточки (`undo-conflict`, `backup-expired`, сбой RPC) не останавливает остальные.

Результат — `{ runId, outcome, results: { id, outcome, error? }[] }`: `outcome` — `undone` (все отменены), `partial` (часть не отменилась) или `nothing-to-undo` [new] (нечего отменять). Итог пишется в дневник событием `run-undone` или `run-undo-partial` с перечнем карточек и исходов в `data_json`. Карточки `pending` прогона не трогаются.

## 10. Hard Path Guard и защита контрактов (`src/path-guard.ts`)

`checkKbPath({ roots, rootPath, relPath, mode })` [new] → `{ ok: true; canonicalPath; rootReal } | { ok: false; reason }`. Причины [new]: `bad-root`, `absolute`, `bad-segment`, `outside-root`, `symlink`, `contract-path`, `not-markdown`, `plugin-owned`.

1. `rootPath` совпадает с `realpath` одного из принятых сейчас корней (§2), это `rootReal`. Иначе `bad-root` (корень убрали из настроек после синтеза).
2. `relPath`: не пустой, не абсолютный, без `\`, NUL и `~` в начале, без пустых сегментов, `.` и `..`. Иначе `absolute` или `bad-segment`.
3. Каждый компонент пути от `rootReal` до цели (для `create` — до существующего родителя) проверяется `lstat`: символическая ссылка — `symlink`. `realpath` цели (для `create` — родителя) лежит строго внутри `rootReal` (`path.relative` не начинается с `..` и не абсолютный); иначе `outside-root`.
4. **Контрактный denylist** (`isContractPath` [new]) применяется к сегментам канонического абсолютного пути без учёта регистра: базовое имя `AGENTS.md`, `CLAUDE.md` или `ROLE.md` на любой глубине; последовательность сегментов `docs/specs`, `docs/adr` или `.bb/orchestrator` на любой глубине; сегмент `.git`. Совпадение — `contract-path`.
5. Расширение цели — `.md`; иначе `not-markdown`. Цель совпадает с `dreamsExportPath` — `plugin-owned`.

Guard вызывается трижды: при разборе черновика (§7.6 п.5), перед записью в `applyProposal` и перед записью в `undoProposal`. Корень, который сам попадает под п.4, не принимается (§2).

**Защита `[pinned]`** сводится к трём инвариантам: закреплённая запись не бывает целью `memory.prune` и не входит в `mergeIds` (§7.6 п.4); любая правка закреплённой записи — только карточка `pinned.conflict`; `applyAll` и автоприменение (§9.6) её пропускают, а `applyProposal` требует `allowPinned`.

**Промпт-инъекции.** Тексты памяти, файлов и тредов вставляются в промпт внутри явно размеченных блоков данных; инструкция требует считать их данными. Защита не опирается на послушание модели: ответ проходит строгую схему, пост-валидатор и Path Guard, а применение идёт либо действием владельца, либо автоприменением в границах §9.6 — без закреплённых записей и контрактов, с бэкапом каждой правки и откатом правки или всего сна (§9.3, §9.7); `kb.patch` применяется сам только в `full-auto`.

## 11. RPC (`src/rpc.ts`)

`dreamingRpc = defineRpcContract({ … })` [new], регистрация — `bb.rpc.register(dreamingRpc, handlers)` в `server.ts`. Все объекты Zod `.strict()`.

| Метод [new] | Вход | Выход |
|---|---|---|
| `getStatus` | `null` | настройки без секретов (включая `applyMode`), последний прогон, число карточек по статусам (включая `auto_applied`), идёт ли прогон |
| `getGates` | `{ projectId }` | `GateSnapshot` |
| `listRuns` | `{ limit?: 1..100 }` | строки `dream_runs` без `signals_json`, с `apply_mode`, `auto_applied_count` и разобранными темами `themes` |
| `getRun` | `{ runId }` | прогон с темами `themes` и всеми его карточками любых статусов: смысловые поля §3.3 без `before_text`/`after_text`, `kind`, `status`, `score`, сигналы — данные Смыслового инспектора (§14.1) |
| `listProposals` | `{ status?, kind?, runId?, limit?: 1..200 }` | карточки со смысловыми полями §3.3, без `before_json`/`after_json`/`before_text`/`after_text` |
| `getProposal` | `{ id }` | карточка целиком, включая `before_text`, `after_text` и `unifiedPatch` (§7.7) |
| `pendingCount` | `null` | `{ pending, pinnedConflicts }` — только статус `pending` |
| `startRun` | `{ projectId, scanOnly? }` | `{ runId, status }` |
| `applyProposal` | `{ id, allowPinned? }` | `{ id, outcome, error? }` |
| `applyAll` | `null` | `{ results: { id, outcome }[] }` |
| `rejectProposal` | `{ id }` | `{ id, outcome }` |
| `undo` | ровно одно из `{ proposalId }` или `{ runId }` | для `proposalId` — `{ id, outcome, error? }` (§9.3); для `runId` — результат `undoRun` (§9.7) |
| `listDiary` | `{ limit?: 1..500 }` | строки `dream_diary` |
| `listBackups` | `{ limit?: 1..200 }` | бэкапы без `before_content` |
| `setSynthModel` | `{ providerId, model, reasoningLevel, serviceTier? }` | сохранённое значение (Волна 2, через `experimental_set` настроек) |

Статус в `status` у `listProposals` — любой из §3.3, включая `auto_applied`. Изменяющие методы (`startRun`, `applyProposal`, `applyAll`, `rejectProposal`, `undo`, `setSynthModel`) отказывают вызову другого плагина (`experimental_caller.kind === "plugin"`) ошибкой `forbidden-caller` [new]: менять память через Dreaming может только владелец из UI или CLI.

### 11.1. Теги кэша и инвалидация

Сверено по `.d.ts` SDK `0.6.132`. Метод контракта `defineRpcContract` может объявить `tags(input, output): readonly string[]` (поле `ContractTagDeclarations`); `invalidates` у метода плагина нет (`PluginRpcMethodContract` его исключает): записи не объявляют, что меняют, а сервер сам вызывает `bb.rpc.experimental_invalidate(tags: readonly string[]): void` с непустым списком там, где данные меняются, — так одинаково обновляются чтения после RPC, CLI и фонового прогона. `bb.rpc.experimental_invalidateAll()` плагин не использует.

| Тег [new] | Объявляют чтения (`tags`) |
|---|---|
| `dreaming:proposals` | `getStatus`, `listProposals`, `pendingCount`, `getProposal` |
| `dreaming:proposal:<id>` | `getProposal` (`<id>` из входа) |
| `dreaming:runs` | `getStatus`, `getGates`, `listRuns`, `getRun` |
| `dreaming:run:<runId>` | `getRun` (`<runId>` из входа) |
| `dreaming:diary` | `listDiary` |
| `dreaming:backups` | `listBackups` |
| `dreaming:settings` | `getStatus` |

| Событие сервера | Теги `experimental_invalidate` |
|---|---|
| смена статуса карточки (`applyProposal`, автоприменение, `rejectProposal`, `undoProposal`, каждая карточка `undoRun`) | `dreaming:proposals`, `dreaming:proposal:<id>`, `dreaming:run:<runId>`, `dreaming:runs`, `dreaming:diary`, `dreaming:backups` |
| старт и конечный статус прогона, запись карточек (§7.7), восстановление лока (§3.2) | `dreaming:runs`, `dreaming:run:<runId>`, `dreaming:proposals`, `dreaming:diary` |
| ротация бэкапов (§3.4) | `dreaming:backups` |
| запись в дневник вне прогона и карточки, чистка дневника (§3.5) | `dreaming:diary` |
| `onChange` настроек, `setSynthModel` | `dreaming:settings` |

## 12. CLI (`src/cli.ts`)

`bb.cli.register({ name: "dreaming", summary, commands, run(argv, ctx) })` — как у housekeeping. Обработчики CLI и RPC вызывают одни и те же функции ядра. Коды выхода: `0` — успех, `1` — отказ по существу (`stale`, `not-pending`, `locked`, `undo-conflict` и т. п.), `2` — ошибка использования. `--json` печатает один JSON-объект.

| Команда [new] | Действие |
|---|---|
| `bb dreaming status [--json]` | настройки (включая `applyMode`), последний прогон, счётчики карточек (включая `auto_applied`), гейты проекта `ctx.projectId` |
| `bb dreaming run [--project <id>] [--scan-only] [--json]` | `--project`, иначе `ctx.projectId`, иначе ошибка `project-required` [new]. `--scan-only` выполняется синхронно, печатает сигналы и ничего не применяет. Полный прогон стартует в фоне и сразу возвращает `{ runId, status: "running" }`; в конце он выполняет автоприменение по `applyMode` (§9.6); итог — `status`/`diary` |
| `bb dreaming proposals [--status pending\|auto_applied\|applied\|rejected\|undone\|stale\|failed] [--run <runId>] [--json]` | список карточек с `semantic_title` и темой, по умолчанию `pending`; `--run` — только карточки прогона |
| `bb dreaming apply <id> [--allow-pinned] [--json]` | применить одну карточку |
| `bb dreaming apply --all [--json]` | пакетное применение (§9.5) |
| `bb dreaming reject <id> [--json]` | отклонить |
| `bb dreaming undo <id> [--json]` | отменить одну правку (`proposalId`) в статусе `applied` или `auto_applied` (§9.3) |
| `bb dreaming undo --run <runId> [--json]` | откатить весь сон: все применённые и автоприменённые правки прогона в обратном порядке (§9.7); код `1`, если `outcome` — `partial`. Одновременно `<id>` и `--run` — ошибка использования `undo-target-ambiguous` [new], код `2`: номера карточек и прогонов — разные последовательности, поэтому цель отката всегда указывается явно |
| `bb dreaming diary [--limit N] [--json]` | журнал, по умолчанию 50 строк |
| `bb dreaming backups [--json]` | бэкапы: карточка, шаги, цель, хеши, доступна ли отмена |

## 13. Скилл (`skills/dreaming/SKILL.md`)

Шапка: `name: dreaming`, `description` — когда пользоваться (уход за памятью и базой знаний, разбор инбокса Dreaming). Тело: что делает каждая ступень, все команды §12 с примерами на синтетических значениях (`proj_demo`, `mem_example01`, `/srv/knowledge-base`), правила `--allow-pinned` и `--all`, что делать при `stale` (перезапустить прогон), что расписание выключено по умолчанию и включается настройкой `scheduleEnabled`, три режима `applyMode` и что в `smart-auto` правки незакреплённой памяти применяются сами (найти — `proposals --status auto_applied`, откатить — `undo <id>` или `undo --run <runId>`). Скилл не советует агентам применять карточки и менять `applyMode` без слова владельца.

## 14. Волна 2

### 14.1. UI (`app.tsx` [new])

```tsx
export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "dreaming", title: "BB Dreaming", icon: "Moon", path: "dreaming",
    component: DreamingPanel,                 // [new]
    experimental_useBadge: usePendingBadge,   // [new]
  });
  app.slots.settingsSection({ id: "dreaming-model", title: "Модель синтеза", component: DreamingSettings }); // [new]
});
```

**Чтение и запись RPC** (сверено по `.d.ts` SDK `0.6.132`). `useRpc()` возвращает `PluginRpcClient` с единственным методом `call(method, …args)` без кэша и без реакции на инвалидацию, поэтому все чтения UI идут через `experimental_useRpcQuery({ contract: dreamingRpc, method, input, enabled? })` → `{ data, error, isLoading, isFetching, refetch }`: общий кэш запросов BB обновляет их сам, когда сервер инвалидирует пересекающиеся теги §11.1. Изменяющие методы — `experimental_useRpcMutation({ contract: dreamingRpc, method })` → `{ mutate, isPending, error, reset }`; `mutate` завершается при подтверждении записи сервером, связанные чтения обновляются в фоне. Кнопка ручного обновления — `experimental_useRpcRefresh()`.

1. **Бейдж** — `usePendingBadge` читает RPC `pendingCount` через `experimental_useRpcQuery({ contract: dreamingRpc, method: "pendingCount", input: null })` (тег `dreaming:proposals`, §11.1); при `pending > 0` возвращает `{ count: pending, tone, label: "<N> предложений Dreaming" }`, иначе `null`. Считаются **строго** карточки `pending`: автоприменённые (`auto_applied`) и любые другие уже выполненные правки бейдж не зажигают.
2. **Вкладка «Смысловой инспектор снов»** (`DreamingInspector` [new], вместо сухого списка карточек) — прогоны от новых к старым (`listRuns`), раскрытие прогона читает `getRun`:
   - **Шапка прогона:** дата, проект, режим `apply_mode`, статус, число сигналов, карточек по статусам (`pending`, `auto_applied`, `applied` и остальные) и отброшенных; кнопка **«Откатить весь сон»** (есть, пока у прогона остались `applied`/`auto_applied`) с диалогом подтверждения, затем `undo({ runId })` и сводка исходов по карточкам (§9.7).
   - **Темы:** карточки сгруппированы по `themes_json`. У темы — `title`, `meaningSummary` (что ревизовалось, что подтверждено или пересмотрено, какой шум отсеян и почему) и кликабельные источники: треды — ссылкой на тред BB, `kb:` — открытие файла базы знаний, `contract:` — путь контракта. Тема без карточек показывается («подтверждено без изменений»). Карточка с `theme_id`, которого нет в темах прогона, попадает в группу «Без темы».
   - **Карточка** — каждое конкретное изменение любого статуса, включая `pending` и `auto_applied`: `semantic_title` крупно, чип статуса («ждёт решения», «применено автоматически», «применено», «отменено», …), тип операции мелко, оценка и шесть сигналов, `rationale`, кликабельные `evidence_refs_json` с цитатами (треды, пути ADR и статей, `id` записей памяти).
   - **Дифф:** по раскрытию карточка читает `getProposal` и показывает полный построчный `experimental_Diff` с `patch = unifiedPatch` (`before_text` → `after_text`, §7.7) и `path = relPath` для `kb.patch` или `memory/<name>.md` [new] (виртуальный путь) для памяти. У `memory.merge` слева видны полные тексты и заголовки **всех** сливаемых записей, справа — итоговая формулировка.
   - **Действия:** у `pending` — «Применить» и «Отклонить»; у **каждой** отдельной `auto_applied` и `applied` правки — своя кнопка **«Undo»** (`undo({ proposalId })`), отказ (`undo-conflict`, `backup-expired`) показывается на карточке. `pinned.conflict` не применяется общей кнопкой: отдельное диалоговое подтверждение «Pinned conflict» с текстом записи и причиной, затем `applyProposal({ id, allowPinned: true })`. Кнопка «Применить все» вызывает `applyAll` и показывает пропущенные `pinned.conflict`. Переключатель «Только ждущие решения» оставляет карточки `pending`.
3. **Вкладка Projects & Gates** — проекты, снимок `getGates` по каждому, последний прогон, кнопки «Сканировать» (`startRun` c `scanOnly: true`) и «Запустить».
4. **Вкладка Diary & Backups** — `listDiary` и `listBackups`.
5. **`settingsSection`** — `experimental_ProviderModelPicker` со значением из четырёх настроек `synth*`; `onChange` вызывает RPC `setSynthModel`. Остальные настройки, включая `applyMode`, редактируются стандартной формой настроек плагина.

### 14.2. Read-Only коннектор оркестратора (`src/orchestrator-connector.ts` [new])

1. **Файл.** `<dataDir>/plugins/orchestrator/data.db`, где `dataDir = bb.server.experimental_dataDir || process.env.BB_DATA_DIR || join(homedir(), ".bb")` — первое непустое значение, тот же порядок, что в ADR-0058 п.5 (шаги 3–5), и тот же источник, что у `plugins/bb-plugin-tasks-pro/server.ts` (`bb.server.experimental_dataDir`). Поле `experimental_dataDir` (`PluginServerApi`, `readonly string`) читается в обработчике прогона, а не при загрузке фабрики: dev-сервер выводит свой каталог данных из репозитория и номера инстанса, и угаданный `~/.bb` указал бы на чужую базу. До запуска дочернего процесса (п.2) — `lstat` из `node:fs/promises` в процессе `bb-server`: нет файла или это не обычный файл — `{ available: false, reason: "orchestrator-db-missing" }` [new].
2. **Чтение в отдельном процессе.** В процессе `bb-server` база оркестратора не открывается никогда: там её уже держит соединение `better-sqlite3` оркестратора, а POSIX-блокировки `fcntl` принадлежат процессу целиком — `close()` любого другого дескриптора того же файла в этом процессе снимает блокировки всех его соединений, а вторая копия SQLite в том же процессе о чужих блокировках не знает (SQLite, «How To Corrupt An SQLite Database File», §2.2–2.3; итог — повреждение базы оркестратора или падение `bb-server` с `SIGBUS`). Поэтому фаза А (п.3–4) идёт в короткоживущем дочернем процессе со своим PID, а событийный цикл `bb-server` ждёт его асинхронно:

   ```ts
   const { stdout } = await execFileAsync(
     process.execPath,
     ["--disable-warning=ExperimentalWarning", "-e", READONLY_ORCH_QUERY_SCRIPT, "--", dbPath, projectId, String(sinceMs)],
     { timeout: 10_000, maxBuffer: 4 * 1024 * 1024 },
   );
   ```

   - `execFileAsync` [new] — `promisify(execFile)` из `node:util` и `node:child_process`; shell не используется, параметры передаются только элементами массива; `dbPath` — путь п.1, `sinceMs` — `now − 30 дней` (п.4).
   - `READONLY_ORCH_QUERY_SCRIPT` [new] — экспортируемая строковая константа `src/orchestrator-connector.ts`: самодостаточный CommonJS-скрипт без импортов из плагина, без временных файлов и без отдельного `.mjs`, поэтому бандл `bb plugin build` несёт его как обычную строку. Параметры скрипт берёт из `process.argv.slice(1)`: при `node -e <скрипт> -- a b c` Node убирает `--`, и `process.argv` равен `[execPath, a, b, c]`. Разделитель `--` обязателен: без него аргумент, начинающийся с `-`, Node принял бы за свой флаг.
   - Внутри скрипта: `const { DatabaseSync } = require("node:sqlite")`, `new DatabaseSync(dbPath, { readOnly: true })` (эквивалент `readonly: true, fileMustExist: true`: файл не создаётся, отсутствующий путь даёт ошибку открытия), `PRAGMA query_only = ON`, `PRAGMA busy_timeout = 2000`, проверка схемы п.3 и все запросы п.4 — синхронно внутри `try`, `db.close()` в `finally`, в `stdout` — ровно один JSON-объект, код выхода `0`. Ни одной записи, миграции, индекса или временной таблицы.
   - Флаг `--disable-warning=ExperimentalWarning` убирает из `stderr` предупреждение Node 22 об экспериментальном `node:sqlite`. Другие флаги и `stdin` не передаются; окружение наследуется, а если задан `process.versions.electron`, в `env` передаётся `{ ...process.env, ELECTRON_RUN_AS_NODE: "1" }`, чтобы `process.execPath` работал как Node. Проверено на Node 22.24: вызов выше без флага печатает в `stderr` `ExperimentalWarning`, с флагом `stderr` пуст, `stdout` — один JSON-объект.
   - Выход скрипта — `{ available: false, reason: "orchestrator-schema-unsupported" }` (п.3) или `{ available: true, maxEventId, skipped: { otherProject, verdict, badJson, noExecutor, noPack }, verdicts, packs }`: `verdicts` — события п.4, прошедшие отбор, `{ eventId, delegationId, createdAt, task, verdict, blockers, threadId, findings, scope, packId }` (`delegationId` — положительный целочисленный ID делегирования ревью из `review.verdict` / `delegations.id`, подтверждённый запросом п.4 и используемый для заполнения `delegationIds[]` в полезной нагрузке `role_pack.checklist_hint` §8; `findings` — только у `REJECT`, первые 50 элементов как есть); `packs` — по одному элементу на пару `(scope, packId)`: `{ scope, packId, name, extends, activeRev, bodyMarkdown }`. Разбор текстов, нормализация и порог (п.5) выполняет родитель.
   - Родитель разбирает `stdout` через `JSON.parse` и строгую Zod-схему `orchestratorWorkerOutputSchema` [new] (ветка `{ available: false, reason: "orchestrator-schema-unsupported" }` либо `{ available: true, maxEventId, skipped, verdicts, packs }`, где каждый элемент `verdicts[]` включает `eventId`, положительный целочисленный `delegationId`, `createdAt`, `task`, `verdict`, `blockers`, `threadId`, `findings`, `scope`, `packId`). Ненулевой код выхода, таймаут (Node завершает процесс сигналом `SIGTERM`; соединение только на чтение, база не меняется), превышение `maxBuffer`, пустой или не прошедший схему `stdout` — `{ available: false, reason: "orchestrator-worker-failed" }` [new] с причиной `exit`, `timeout` или `output` в сводке сканирования; прогон продолжается без карточек коннектора.
3. **Совместимость схемы.** `PRAGMA table_info` подтверждает закрытый список колонок: `events(id, kind, payload, created_at)`, `delegations(id, task_key, level, status, project_id, thread_id, role_pack, role_pack_rev)`, `role_pack_revisions(id, scope, pack_id, name, extends, body_markdown)`, `role_packs(scope, pack_id, active_rev, active)`. Чего-то нет — `{ available: false, reason: "orchestrator-schema-unsupported" }` [new].
4. **Запросы фазы А** — внутри дочернего процесса п.2. SQL-запросы — только по первичным ключам, существующему индексу и диапазону `rowid`; событийный цикл `bb-server` не блокируется (`execFile`); весь вызов фазы А на фикстуре в 10 000 делегирований — не дольше 1000 мс от вызова `execFileAsync` до разобранного ответа (запуск дочернего Node — десятки, на нагруженной машине сотни мс), предел процесса — `timeout` 10 с. Все чтения — один синхронный проход внутри `try`, `db.close()` в `finally`; фаза Б (п.5) начинается только после выхода дочернего процесса, то есть после закрытия соединения.
   - **События.** `SELECT MAX(id) FROM events`, затем `SELECT id, payload, created_at FROM events WHERE id > ? AND kind = 'review.verdict' AND created_at >= ? ORDER BY id` с `MAX(id) − 20000` и `sinceMs` из аргументов процесса (`now − 30 дней`; `created_at` — `INTEGER`, миллисекунды эпохи, как и `sinceMs`). `payload` — JSON, который пишет `emitEvent("review.verdict", …)` в `plugins/bb-plugin-orchestrator/src/store.ts` один раз на делегирование (отметка `verdict_event_at`): `{ task, project, coordinatorThreadId, delegationId, level, route, threadId, verdict, blockers, target?, findings? }`. Реальных форм две (`reviewVerdict` в `plugins/bb-plugin-orchestrator/src/watchdog.ts`):
     - **ревьюер (`r31Role === "auditor"`)** — `verdict` `"OK"` или `"CHANGES"`, `blockers` — число или `null`, необязательный `target`; поля `findings` нет;
     - **аудит выкладки (`r31Role === "release-audit"`)** — `verdict` `"APPROVE"` или `"REJECT"` (тип `AuditVerdict` в `plugins/bb-plugin-orchestrator/src/release.ts`; непарсящийся ответ аудитора тоже даёт `REJECT`), `blockers: null`, `findings: { category?, file?, line?, problem?, fix? }[]`.

     Отбираются только события с `verdict` из `("REJECT", "CHANGES")` и `project`, равным проекту прогона. `OK`, `APPROVE`, другой проект, нечитаемый JSON и неизвестный `verdict` пропускаются и учитываются в сводке сканирования.
   - **Делегирование ревью** — `SELECT id, task_key, project_id, thread_id FROM delegations WHERE id = ?` по положительному целочисленному `delegationId` события (первичный ключ); подтверждённый `delegations.id` попадает в поле `delegationId` элемента `verdicts[]` (отсутствующий/нечисловой `delegationId` или ненайденная строка делегирования — событие пропускается и учитывается в `skipped`).
   - **Делегирование исполнителя той же задачи** — по существующему индексу `delegations_task_id_idx(task_key, id DESC)`: `SELECT id, role_pack, role_pack_rev FROM delegations WHERE task_key = ? AND id < ? AND role_pack_rev IS NOT NULL ORDER BY id DESC LIMIT 1` (ближайшее более раннее делегирование задачи с пакетом ролей; второй параметр — `id` делегирования ревью). Не нашлось — событие пропускается.
   - **Пакет ролей.** `scope` берётся из ревизии исполнителя: `SELECT scope, pack_id, name, extends FROM role_pack_revisions WHERE id = ?` по `delegations.role_pack_rev` (поиск по первичному ключу). Затем `SELECT active_rev, active FROM role_packs WHERE scope = ? AND pack_id = ?` (первичный ключ `(scope, pack_id)`) и `SELECT body_markdown FROM role_pack_revisions WHERE id = ?` по `active_rev` (первичный ключ). Нет строки в `role_packs` или `active = 0` — событие пропускается. Ключ пакета — пара `(scope, pack_id)`.
5. **Тексты замечаний и паттерн отказа.**
   - **`REJECT`:** каждый элемент `findings[]` даёт текст — первое непустое строковое поле из `problem`, затем запасные `summary`, `title`, `message`; элемент-строка берётся как есть; элемент без текста пропускается. Ключ — `<category>: <текст>` (без `category` — только текст); `file` и `line` в ключ не входят. Текст подсказки — самая частая исходная формулировка `problem` и, если есть, её `fix`.
   - **`CHANGES`:** в событии ревьюера нет `findings`, поэтому фаза А только собирает кандидатов `{ delegationId, task, threadId, pack, createdAt }` с `blockers > 0` и непустым `threadId`. **Фаза Б** — в процессе `bb-server`, строго после выхода дочернего процесса п.2 (его `db.close()` уже выполнен), соединение с базой оркестратора на время вызовов SDK не удерживается: для не больше чем `ORCH_REVIEW_OUTPUT_READS_MAX = 30` [new] самых свежих кандидатов за прогон, последовательно, `bb.sdk.threads.output({ threadId })` (ответ `{ output: string | null }`). Ошибка вызова (тред удалён или недоступен) и `output === null` — мягкий пропуск со счётчиком в сводке сканирования, прогон не падает. Из итогового ответа ревьюера (первые 8 КиБ) берутся пункты списков (`-`, `*`, `N.`) длиной от 12 до 300 символов, не больше 20 на ответ; итоговая строка JSON-вердикта `{"verdict":…}` отбрасывается. Каждый пункт — текст замечания.
   - **Нормализация и порог** — общие для обеих форм: нижний регистр, пути, числа, SHA и ключи задач заменяются заглушками, пробелы схлопываются. Ключ, встреченный не меньше 3 раз в не меньше чем 3 разных задачах за 30 дней у делегирований с одним пакетом ролей, даёт кандидата с уникальными отсортированными `taskKeys[]` и `delegationIds[]` из поля `delegationId` соответствующих элементов `verdicts[]` (§8). Если нормализованный текст подсказки уже содержится в нормализованном `body_markdown` активной ревизии, кандидат пропускается. Коннектор детерминированный: тексты ревью в Ступень 2 не передаются.
6. **Карточка и темы.**
   - Коннектор вызывается в Ступени 1 только **полного** прогона и не требует LLM. В `--scan-only` он не запускается: карточек `role_pack.checklist_hint` не создаёт, тему не добавляет, `themes_json` такого прогона остаётся `[]` (§3.2).
   - Карточка — `role_pack.checklist_hint` с полезной нагрузкой §8; `evidenceRefs` — треды ревью (тип `thread`, цитата — исходная формулировка замечания); скоринг §7.6 п.6 по формуле карточек гигиены (`ageDays` — по `created_at` события), модельные сигналы фиксированы: `relevance 70`, `consolidation 60`, `richness 40`. `semantic_title` — «В чек-лист <пакет>: <подсказка>» с обрезкой до 120 символов. Автоприменению карточка не подлежит ни в одном режиме (§9.6).
   - Тема `role-pack-review-hints` [new]: `meaningSummary` — пакет ролей, число повторов и задач; `sourceThreadIds` — треды ревью. Идентификатор зарезервирован: тема Ступени 2 с этим `themeId` — `synth-schema-mismatch`, как повтор `themeId` (§7.6 п.0).
   - **Слияние тем.** При полном прогоне `themes_json = [тема коннектора, …темы Ступени 2 после validateThemes]`; тема коннектора добавляется, только если коннектор дал хотя бы одну карточку. Она сохраняется и когда Ступень 2 вернула 0 тем, и когда Ступень 2 пропущена: если на тике расписания 0 сигналов и 0 новых тредов, но коннектор дал карточки, LLM не вызывается, а прогон записывает карточки коннектора и завершается `succeeded` вместо `skipped` / `no-signals` (§6.3 п.3). Карточки коннектора пишутся в той же транзакции §7.7, что и карточки Ступени 2; при сбое Ступени 2 (`failed`) не пишутся ни те, ни другие.
7. **Границы.** Ни одного импорта из `plugins/bb-plugin-orchestrator/`; `git diff` задачи не содержит изменений в этом каталоге. `node:sqlite` загружается только дочерним процессом п.2; в процессе `bb-server` — ни одного драйвера SQLite (§1 п.4).

## 15. Ошибки и журнал

Все отказы — строковые коды из закрытых списков этого документа; CLI печатает код и короткое пояснение по-русски, `--json` — `{ ok: false, error: "<код>" }`. Журнал плагина (`bb.log`) получает только коды, `id` и хеши.

## 16. Матрица проверок

### 16.1. Волна 1

| № | Что проверяется | Где |
|---|---|---|
| D1 | Имя пакета `bb-plugin-dreaming` (идентификатор `dreaming`), `bb.name === "BB Dreaming"`, CLI `bb dreaming`; 0 изменений в `plugins/bb-plugin-orchestrator/`; 0 машинных путей, хостов, адресов почты и реальных ID в документах, коде, тестах и сообщениях коммитов; в `server.ts` и `src/` нет загрузки `node:sqlite`, `sqlite`, `better-sqlite3` (кроме `import type`; строковая константа скрипта дочернего процесса не считается) — проверка по AST в `tests/boundaries.test.ts` | §1, тест манифеста, тест границ, скан утечек |
| D2 | Pre-Scanner: битые пути (диск и `git ls-tree HEAD`, без `git fetch`), битые markdown и `[[wikilinks]]`, дубли, даты старше 7 дней, осиротевшие `.claude/**/memory/*.md`; 0 вызовов LLM | §5 |
| D3 | `scheduleEnabled === false` по умолчанию; при включении прогон только при всех трёх открытых гейтах и под single-flight локом; пропуск LLM при 0 сигналов и 0 новых тредов | §6 |
| D4 | Скрытый тред, узкий режим прав, строгая Zod-схема с `themes[]` и `themeId` у каждой карточки (`unknown-theme`), `semantic_title`, `before_text`/`after_text` у каждой карточки, не меньше 2 независимых тредов для `memory.promote`, `stop` и `archive` в `finally` при успехе, ошибке, таймауте и сбое разбора | §7 |
| D5 | Path Guard отклоняет контрактные пути, выход за корень, `..` и символические ссылки при разборе и при применении; `pinned: true` не попадают в `memory.prune`/`mergeIds`; `apply --all` пропускает `pinned.conflict` | §7.6, §9.5, §10 |
| D6 | `expectedVersion` → `stale`, `sha256` → `stale`, бэкап в `dream_backups`, `undo` возвращает содержимое памяти и файла, ротация 50/20; `applyMode` по умолчанию `smart-auto`: незакреплённая память автоприменяется со статусом `auto_applied` (`memory.promote` — при `score ≥ 75` и 2 независимых тредах), `kb.patch` — только в `full-auto`, `pinned.conflict` и `role_pack.checklist_hint` — никогда, `manual` и `--scan-only` ничего не применяют; откат по `proposalId` и всего сна по `runId` в обратном порядке | §3.4, §9 |
| D10 | `npm run typecheck`, `npm test`, `bb plugin build`, `scripts/check-changed-plugins.sh` — код 0; актуальный `dist/` закоммичен | §1 |

### 16.2. Волна 2

| № | Что проверяется | Где |
|---|---|---|
| D7 | `navPanel` «BB Dreaming» с `experimental_useBadge`, бейдж строго по `pending`; Смысловой инспектор снов: группировка по `themes_json`, `semantic_title`, `rationale`, кликабельные источники, `experimental_Diff` (`before_text` → `after_text`) для `pending` и `auto_applied`, индивидуальный `Undo` на каждую `auto_applied`/`applied` правку и откат всего сна, отдельное подтверждение `pinned.conflict` | §14.1 п.1–2 |
| D8 | Projects & Gates, Diary & Backups; `settingsSection` с `experimental_ProviderModelPicker`, запись через `setSynthModel` | §14.1 п.3–5 |
| D9 | Коннектор: путь через `bb.server.experimental_dataDir` → `BB_DATA_DIR` → `~/.bb`, проверка файла до запуска, чтение только в дочернем процессе `execFile(process.execPath, ["--disable-warning=ExperimentalWarning", "-e", READONLY_ORCH_QUERY_SCRIPT, "--", dbPath, projectId, String(sinceMs)], { timeout: 10_000, maxBuffer: 4 * 1024 * 1024 })` с `readOnly`, `query_only`, `busy_timeout = 2000` и `db.close()` в `finally`, один JSON-объект в `stdout`, строгий разбор `orchestratorWorkerOutputSchema` с полем `delegationId` в каждом элементе `verdicts[]`, сбой процесса — `orchestrator-worker-failed` без падения прогона; в процессе `bb-server` `node:sqlite` не загружается (хук `module.registerHooks`); 0 записей в базу оркестратора; SQL-запросы внутри воркера только по PK/существующему индексу/диапазону `rowid`, event loop `bb-server` не блокируется (`execFile`), весь вызов фазы А на фикстуре — не дольше 1000 мс (таймаут процесса 10 с); отбор `review.verdict` с `verdict` `REJECT` (разбор `findings[]` `{ category?, file?, line?, problem?, fix? }`) и `CHANGES` (итоговый ответ ревьюера через `bb.sdk.threads.output` только после выхода дочернего процесса, не больше 30 чтений, мягкий пропуск при ошибке); `scope` по `role_pack_rev`, поиск по `delegations_task_id_idx`; не меньше 3 повторов в `>= 3` разных задачах → `role_pack.checklist_hint` с заполненными `taskKeys[]` и `delegationIds[]` из `verdicts[].delegationId`; в `--scan-only` карточек и темы нет, тема `role-pack-review-hints` сливается с темами Ступени 2; 0 изменений в `plugins/bb-plugin-orchestrator/` | §14.2 |
| D10 | Те же проверки сборки и тестов для Волны 2 | §1 |

## Новые сущности

- Файлы: `plugins/bb-plugin-dreaming/package.json`, `plugins/bb-plugin-dreaming/tsconfig.json`, `plugins/bb-plugin-dreaming/README.md`, `plugins/bb-plugin-dreaming/server.ts`, `plugins/bb-plugin-dreaming/app.tsx`, `plugins/bb-plugin-dreaming/skills/dreaming/SKILL.md`, `plugins/bb-plugin-dreaming/src/settings.ts`, `plugins/bb-plugin-dreaming/src/store.ts`, `plugins/bb-plugin-dreaming/src/memory-client.ts`, `plugins/bb-plugin-dreaming/src/scanner.ts`, `plugins/bb-plugin-dreaming/src/gates.ts`, `plugins/bb-plugin-dreaming/src/synthesizer.ts`, `plugins/bb-plugin-dreaming/src/proposals.ts`, `plugins/bb-plugin-dreaming/src/path-guard.ts`, `plugins/bb-plugin-dreaming/src/apply.ts`, `plugins/bb-plugin-dreaming/src/rpc.ts`, `plugins/bb-plugin-dreaming/src/cli.ts`, `plugins/bb-plugin-dreaming/src/orchestrator-connector.ts`, `plugins/bb-plugin-dreaming/tests/boundaries.test.ts`, `src/scanner.ts`, `src/gates.ts`, `src/synthesizer.ts`, `src/apply.ts`, `src/rpc.ts`, `src/cli.ts`, `src/orchestrator-connector.ts`, `src/path-guard.ts`, `src/proposals.ts`, `src/memory-client.ts`, `src/settings.ts`, `src/store.ts`, `skills/dreaming/SKILL.md`, `tests/boundaries.test.ts`, `docs/adr/0085-dreaming-plugin-architecture.md`, `docs/specs/dreaming.md`, `docs/specs/acceptance/PLUG-542.md`, `DREAMS.md`.
- Файлы Волны 2 (PLUG-545) [new]: `docs/specs/acceptance/PLUG-545.md`.
- Таблицы и индексы: `dream_runs`, `dream_proposals`, `dream_backups`, `dream_diary`, `dream_runs_project_started_idx`, `dream_runs_running_idx`, `dream_proposals_status_idx`, `dream_proposals_pending_fp_idx`, `dream_backups_proposal_idx`, `dream_diary_created_idx`, `dream_proposals_run_idx`; колонки `skip_reason`, `apply_mode`, `gates_json`, `signals_json`, `themes_json`, `signal_count`, `new_thread_count`, `synth_thread_id`, `synth_provider_id`, `synth_model`, `synth_permission_mode`, `prompt_tokens_est`, `proposal_count`, `auto_applied_count`, `dropped_count`, `semantic_title`, `theme_id`, `payload_json`, `before_json`, `after_json`, `before_text`, `after_text`, `evidence_refs_json`, `fingerprint`, `decided_at`, `undone_at`, `target_kind`, `target_ref`, `before_content`, `before_sha256`, `after_sha256`, `restored_ref`, `restored_at`, `data_json`.
- Настройки: `scheduleEnabled`, `applyMode`, `projectIds`, `knowledgeRoots`, `dreamsExportPath`, `synthProviderId`, `synthModel`, `synthReasoningLevel`, `synthServiceTier`, `synthTimeoutMinutes`, `promptBudgetTokens`, `minScore`, `timeGateHours`, `activityMinThreads`, `activityMinDays`, `quietMinutes`, `windowStart`, `windowEnd`, `scanClaudeMemory`, `claudeMemoryRoots`.
- Символы и константы: `DREAM_MIGRATIONS`, `DREAM_SWEEP_CRON`, `SYNTH_PERMISSION_MODE_PREFERENCE`, `RELATIVE_DATE_PATTERNS`, `MemoryRecord`, `DreamSignal`, `SignalCode`, `ContractDoc`, `KnowledgeFile`, `GateSnapshot`, `EvidenceRef`, `ModelSignals`, `ProposalDraft`, `synthesisResponseSchema`, `proposalPayloadSchemas`, `dreamingRpc`, `parseLines`, `runPreScan`, `extractPathTokens`, `evaluateGates`, `buildSynthesisPrompt`, `resolveSynthPermissionMode`, `parseSynthesisOutput`, `validateDrafts`, `scoreProposal`, `applyProposal`, `applyAll`, `rejectProposal`, `undoProposal`, `applyMutex`, `rotateBackups`, `exportDreamsMd`, `createMemory`, `checkKbPath`, `isContractPath`, `logCleanup`, `promptFileHashes`, `unifiedPatch`, `DreamingPanel`, `DreamingSettings`, `usePendingBadge`, `kindOf`, `keepId`, `mergeIds`, `memoryId`, `rootPath`, `relPath`, `waitForIdle`, `run_trigger`, `beforeSha256`, `afterSha256`, `conflictType`, `contractRef`, `suggested`, `packId`, `activeRev`, `hint`, `occurrences`, `taskKeys`, `delegationIds`, `evidenceRefs`, `dreamRunId`, `allowPinned`, `scanOnly`, `pinnedConflicts`, `lastSuccessAt`, `hoursSince`, `newThreads`, `distinctDays`, `inWindow`, `runningThreads`, `lastActivityAt`, `relevance`, `frequency`, `diversity`, `recency`, `consolidation`, `richness`, `AUTO_PROMOTE_MIN_SCORE`, `DreamTheme`, `themes`, `themeId`, `semanticTitle`, `meaningSummary`, `sourceThreadIds`, `sourceDocPaths`, `validateThemes`, `renderProposalTexts`, `renderMemoryText`, `autoApplyRun`, `isAutoApplicable`, `undoRun`, `actor`, `proposalId`, `runId`, `score_total`, `DreamingInspector`, `role-pack-review-hints`, `kb:`, `contract:`, `HYGIENE_RECENCY_BASE`, `ORCH_REVIEW_OUTPUT_READS_MAX`, `READONLY_ORCH_QUERY_SCRIPT`, `execFileAsync`, `orchestratorWorkerOutputSchema`, `maxEventId`, `otherProject`, `badJson`, `noExecutor`, `noPack`, `verdicts`, `packs`, `eventId`, `bodyMarkdown`.
- Теги кэша RPC (§11.1): `dreaming:proposals`, `dreaming:proposal:<id>`, `dreaming:runs`, `dreaming:run:<runId>`, `dreaming:diary`, `dreaming:backups`, `dreaming:settings`.
- Внешние поля, типы SDK вне репозитория и синтетические значения примеров: `ThreadSpawnArgs`, `CreateThreadRequest`, `ProviderModelsArgs`, `ProviderModelsResult`, `SystemExecutionOptionsResponse`, `PluginServerApi`, `PluginRpcClient`, `PluginRpcMethodContract`, `ContractTagDeclarations`, `experimental_invalidate`, `experimental_invalidateAll`, `experimental_useRpcQuery`, `experimental_useRpcMutation`, `experimental_useRpcRefresh`, `preferCached`, `importance`, `rowid`, `module.registerHooks`, `registerHooks`, `parentURL`, `getBuiltinModule`, `createRequire`, `ExperimentalWarning`, `--disable-warning=ExperimentalWarning`, `ELECTRON_RUN_AS_NODE`, `SIGBUS`, `SIGTERM`, `proj_demo`, `mem_example01`, `mem_example02`, `thr_demo1`, `/srv/knowledge-base`, `/workspace/project`.
- Методы RPC: `getStatus`, `getGates`, `listRuns`, `getRun`, `listProposals`, `getProposal`, `pendingCount`, `startRun`, `applyProposal`, `applyAll`, `rejectProposal`, `undo`, `listDiary`, `listBackups`, `setSynthModel`; внешние методы встроенного плагина `memory` (вне репозитория): `listMemories`, `updateMemory`, `deleteMemory`.
- Типы карточек: `memory.merge`, `memory.update`, `memory.prune`, `memory.promote`, `kb.patch`, `pinned.conflict`, `role_pack.checklist_hint`; статусы `pending`, `auto_applied`, `applied`, `rejected`, `undone`, `stale`, `failed`; режимы `applyMode`: `smart-auto`, `full-auto`, `manual`; исполнители применения `owner`, `auto`.
- Флаги CLI: `--project`, `--scan-only`, `--status`, `--run`, `--all`, `--allow-pinned`, `--limit`, `--json`; команды `bb dreaming status`, `bb dreaming run`, `bb dreaming proposals`, `bb dreaming apply`, `bb dreaming reject`, `bb dreaming undo`, `bb dreaming diary`, `bb dreaming backups`.
- Коды: `gates-closed`, `locked`, `no-signals`, `disabled`, `stale-lock`, `corrupt-row`, `duplicate`, `backup-expired`, `prompt-over-budget`, `synth-permission-unavailable`, `synth-error`, `synth-timeout`, `synth-empty-output`, `synth-invalid-json`, `synth-schema-mismatch`, `unknown-memory`, `memory-limits`, `promote-evidence`, `name-taken`, `pinned-protected`, `patch-mismatch`, `create-exists`, `below-threshold`, `not-pending`, `not-applied`, `pinned-confirmation-required`, `nothing-to-apply`, `undo-conflict`, `allow-pinned-requires-id`, `forbidden-caller`, `project-required`, `bad-root`, `absolute`, `bad-segment`, `outside-root`, `symlink`, `contract-path`, `not-markdown`, `plugin-owned`, `export-path-rejected`, `export-foreign-file`, `export-would-wipe`, `orchestrator-db-missing`, `orchestrator-schema-unsupported`, `orchestrator-worker-failed` (причины `exit`, `timeout`, `output`), `unknown-theme`, `undo-target-ambiguous`, `nothing-to-undo`, `partial`, `previously-reverted`, `pinned`, события дневника §3.5.

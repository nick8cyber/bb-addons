# Договор приёмки — `orchestrator-keepalive`: Л2 строго в окне тишины `[due, cold)` и тёплое сжатие всех видимых родительских тредов сайдбара (PLUG-504)

- **Вид работы:** изменение поведения + расширение охвата `keepAlive` (нормативные документы обновлены до кода).
- **Нормативный текст:** `docs/specs/orchestrator-keepalive.md` (§36.1, §36.2, §36.3, §36.4, §36.5 п.3, §36.6, §36.8, §36.9, §36.11, §36.12), `docs/specs/orchestrator.md` (§36), `docs/adr/0057-orchestrator-keepalive.md` (п.2, п.8 и дополнение `PLUG-504`).
- **Область кода:** `plugins/bb-plugin-orchestrator/src/keepalive.ts`, `plugins/bb-plugin-orchestrator/server.ts`, `plugins/bb-plugin-orchestrator/tests/keepalive.test.ts` (миграция SQLite не требуется: колонка `keepalive_state.role TEXT NOT NULL` без `CHECK`).

## Критерии приёмки (`P1..P6`)

| № | Пункт | Файл и имя теста | Ожидание |
|---|---|---|---|
| P1 | **Окно тишины `[due, cold)` без хардкода минут и защита живого диалога:** профили `45/5` (`due = 40 мин`, `cold = 45 мин`) и `60/10` (`due = 50 мин`, `cold = 60 мин`) с неуказанным `compactAtTokens` (дефолт `700000` в `parseCacheProfiles`), открытая работа, контекст `750000`: (а) на `5 с`, `1 мин`, `39:59` (для `45/5`) и `49:59` (для `60/10`), включая `turn/completed` со `status: "interrupted"`, — **0** вызовов `compact` и **0** `send`; (б) ровно на `due` (`40 мин` / `50 мин`) — ровно **1** вызов `compact` (`reason: "size"`, `mode = "warm"`, без повторного сжатия на тот же `turnEnd`); (в) при `now ≥ cold` (`45 мин` / `60 мин`) без предварительного прохода в `[due, cold)` — **0** вызовов `compact`, `keepalive.skip` (`reason: "cache-expired"`) | `plugins/bb-plugin-orchestrator/tests/keepalive.test.ts`: `PLUG-504 (P1) L2 size compaction fires strictly in [due, cold) without hardcoded minutes and ignores interrupted turns before due` | `ok` |
| P2 | **Все видимые родительские треды Класса Б:** все 5 вариантов (`executor` с `source="owner"`, `auditor` с `source="hook"`, `researcher` с `source="hook"`, `none` с `source="hook"` и видимый корневой тред без строки в `thread_roles`): (а) до `onThreadIdle` `keepAlivePass` их не трогает; (б) после `onThreadIdle` при включённом `keepAlive` и наличии ключа провайдера в принятой `cacheProfiles` тред появляется в `keepalive_state` (`mode = "warm"`); (в) до `due` (даже при `800000` токенов) — **0** сжатий и **0** пингов; (г) в `[due, cold)` (и отдельно на ступени 1 Л1 при `88%` до `due`) — ровно **1** тёплое сжатие (`reason: "no-open-work"` в `[due, cold)` либо `reason: "limit"` на Л1), `mode = "asleep"`, **0** `threads.send`; (д) при сбросе окна лимита до `5%` спящий тред Класса Б с `sleep_reason = "limit"` **не получает Л3** (`0` `threads.send`, остаётся `asleep`, не инициирует `usageLimits`); (е) на следующем ходе владельца (`client/turn/requested` + `turn/completed` + `onThreadIdle`) просыпается в `mode = "warm"` (`keepalive.wake`, `reason: "turn"`) и в следующем окне `[due, cold)` снова сжимается перед сном | `plugins/bb-plugin-orchestrator/tests/keepalive.test.ts`: `PLUG-504 (P2) visible root Class B threads compact once before sleep without pings or L3 and wake on next owner turn` | `ok` |
| P3 | **Жёсткий отсев 7 негативных признаков дочерних/скрытых/плагинных тредов (`resolveLocalRootRole` [new] + `isVisibleRootDto` [new]):** каждый из 7 признаков проверяется по отдельности при вызове `onThreadIdle` и `keepAlivePass` в `[due, cold)` с контекстом `800000`: (1) `visibility: "hidden"`; (2) `parentThreadId: "t-parent"`; (3) `sourceThreadId: "t-src"`; (4) `originPluginId: "orchestrator"`; (5) `thread_roles.source === "delegate"` (включая `role = "architect"` с `source = "delegate"`); (6) строка в `delegations` (`thread_id`); (7) строка в `helpers` (`thread_id`). Для всех 7 — **0** `compact`, **0** `send`, запись в `keepalive_state` отсутствует; если запись была создана ранее до появления негативного признака — она удаляется через `keepAliveDelete` | `plugins/bb-plugin-orchestrator/tests/keepalive.test.ts`: `PLUG-504 (P3) all 7 child, hidden, delegated, helper and plugin-originated thread traits are strictly rejected` | `ok` |
| P4 | **Защита бюджета 20 чтений `threads.context()`, `O(active warm threads)` и уборка `onThreadGone` [new]:** в `thread_roles` записаны `300` исторических строк `none` (`source = "hook"`) + в `keepalive_state` лежат `50` спящих (`mode = "asleep"`, `compact_requested_at = null`) видимых тредов `none` + `1` тёплый координатор: (а) за проход `keepAlivePass` для `300` исторических и `50` спящих тредов выполняется **0** вызовов `threads.get()` и **0** вызовов `threads.context()`, а тёплый координатор получает свой слот бюджета и пинг на первом же проходе; (б) при равенстве `context_checked_at` порядок кандидатов `orchestrator → architect → Класс Б`; (в) архивация/удаление треда через `onThreadGone` (`thread.archived` / `thread.deleted`) немедленно удаляет его строку из `keepalive_state`; (г) `keepAliveUsageRefresh` не опрашивает `usageLimits` ради спящих тредов Класса Б (в т.ч. с `sleep_reason = "limit"`) | `plugins/bb-plugin-orchestrator/tests/keepalive.test.ts`: `PLUG-504 (P4) historical and asleep Class B threads spend zero get/context calls and onThreadGone removes state` | `ok` |
| P5 | **Регрессия, типизация и сборка `bb-plugin-orchestrator`:** все существующие тесты `plugins/bb-plugin-orchestrator/tests/keepalive.test.ts` (с учётом строго 5 легитимных обновлений из матрицы §31.5 ниже без ослабления инвариантов), `plugins/bb-plugin-orchestrator/tests/boundaries.test.ts`, `npm run typecheck` и `npm run build` в `plugins/bb-plugin-orchestrator` зелёные | Команды в разделе «Как проверять» ниже | `ok` |
| P6 | **Гигиена публичного репозитория:** в `plugins/bb-plugin-orchestrator/src/keepalive.ts` нет подстрок имён провайдеров (существующий тест-grep §36.12 п.5); во всём диффе (`docs/` и `plugins/`) ноль реальных ID тредов/проектов/хостов, имён машин стенда, домашних путей, секретов и трейлеров соавторства; `git diff --check` и `gitleaks` чистые | Команды `git diff --check` и `gitleaks` ниже | `ok` |

## Новые сущности

- `resolveLocalRootRole` [new] — локальный 0-SDK фильтр видимой корневой роли в `plugins/bb-plugin-orchestrator/src/keepalive.ts`;
- `isVisibleRootDto` [new] — проверка DTO видимого родительского треда (`archivedAt`, `deletedAt`, `visibility`, `parentThreadId`, `sourceThreadId`, `originPluginId`) в `plugins/bb-plugin-orchestrator/src/keepalive.ts`;
- `onThreadGone` [new] — обработчик `KeepAliveService.onThreadGone(thread)` в `plugins/bb-plugin-orchestrator/src/keepalive.ts`, подключаемый к `thread.archived` и `thread.deleted` в `plugins/bb-plugin-orchestrator/server.ts`.

## Матрица легитимно обновляемых существующих тестов (§31.5)

В `plugins/bb-plugin-orchestrator/tests/keepalive.test.ts` разрешено обновить **ровно 5 существующих тестов** строго в соответствии с новым нормативным контрактом PLUG-504, без удаления и ослабления исходных инвариантов:

| № | Точное имя теста в `plugins/bb-plugin-orchestrator/tests/keepalive.test.ts` | Текущие строки | Что и зачем обновляется (без ослабления инвариантов) |
|---|---|---|---|
| 1 | `§36.2 settings and profiles: defaults, precedence, invalid entries` | `201–219` | Явно проверить, что профиль `p` без поля `compactAtTokens` получает дефолт **`700000`** (вместо прежнего `300000`). Все прежние проверки приоритета, `null` и невалидных записей сохраняются |
| 2 | `§36.4 disabled, small context, busy thread and wrong role do nothing` | `248–271` | Уточнить третью часть сценария (строки `264–270`): делегированный исполнитель (`setThreadRole("worker", "executor", "delegate")` и/или `parentThreadId: "coord"` / `visibility: "hidden"`) даёт 0 действий даже после `onThreadIdle`, а служебная роль вне белого списка (`helper` / `release-auditor`) также даёт 0 действий (видимый корневой `executor` с `source: "owner"` после PLUG-504 относится к Классу Б и проверяется в P2) |
| 3 | `§36.4 L2 size compaction is once per turn end and does not sleep` | `426–437` | Добавить открытую задачу координатору (`store.insertTask`), проверить **0** сжатий на `10 * MIN` и `54 * MIN` (`now < due`, включая вариант со `status: "interrupted"` в `turn/completed`), ровно **1** сжатие `reason: "size"` на `55 * MIN` (`now === due`, `< cold`) с сохранением `mode === "warm"`, и **0** повторных сжатий на тот же `turnEnd` |
| 4 | `review #4853: Rule 14 skips repeat compact when last_compact_turn_end === turnEnd and thread.idle tracks latest owner turn` | `598–633` (блок `598–614`) | Сохранить исходный инвариант теста («правило сна не шлёт повторный `/compact`, если `last_compact_turn_end === turnEnd`»): на `T0` у `"coord"` есть открытая задача → на `10 * MIN` `compacts.length === 0`; на `55 * MIN` (`due`) срабатывает Л2 (`compacts.length === 1`, `last_compact_turn_end === T0`, `mode === "warm"`); на `56 * MIN` (`< cold`) задача закрыта (`!openWork`) → срабатывает правило сна `no-open-work`, видит `last_compact_turn_end === T0` и **не** вызывает `/compact` повторно (`compacts.length === 1`, `compactRequested: false`, `mode === "asleep"`). Вторая часть (`wakeCtx`, строки `616–632`) остаётся без изменений |
| 5 | `§36.12 (26,30,36,37,38,39) compaction correlation, negative outcomes, paginated journal, live service tail, episode close` | `1038–1227` (`ctx`: `1040–1083`, `epCtx`: `1107–1132`, `pCtx`: `1135–1167`) | В трёх подтестах (`ctx`, `epCtx`, `pCtx`), где Л2 запускалось на `10 * MIN` без открытой задачи (для проверки корреляции `/compact`, служебного хвоста `Y-tail`, закрытия эпизода и постраничного чтения `>50` событий), добавить открытую задачу координатору (`store.insertTask` для `epCtx` и `pCtx`; в `ctx` задача уже есть) и перенести запуск Л2 с `10 * MIN` на `55 * MIN` (`due` для профиля `60/5`), а в `ctx` выполнить проверку последующего пинга внутри `[due, cold)` (например на `57 * MIN`, пока `< cold = 60 * MIN`), сохранив 1-в-1 все проверки `R-live`, `Y-tail`, `episode_pre_seq`, `A-owner`/`B-compact` и 8 негативных вариантов |

Все остальные существующие тесты `plugins/bb-plugin-orchestrator/tests/keepalive.test.ts` (вне этих 5 пунктов) не ослабляются и не удаляются.

## Как проверять

Размеченного блока команд для узла `checks` в договоре нет намеренно (в корне репозитория нет `package.json`; команды запускаются из каталога плагина).

Из `plugins/bb-plugin-orchestrator`:

```text
npm run typecheck
npm run build
node --experimental-strip-types --import ./tests/register-hooks.ts --test tests/keepalive.test.ts
node --experimental-strip-types --import ./tests/register-hooks.ts --test tests/boundaries.test.ts
```

Из корня репозитория:

```text
git diff --check
gitleaks git --staged --no-banner
```

Все названные тесты `P1–P4`, 5 обновлённых тестов матрицы §31.5 и все остальные тесты `plugins/bb-plugin-orchestrator/tests/keepalive.test.ts` и `plugins/bb-plugin-orchestrator/tests/boundaries.test.ts` должны присутствовать в выводе со статусом `ok` (упавших и пропущенных нет); `npm run typecheck`, `npm run build`, `git diff --check` и `gitleaks` — код возврата `0`.

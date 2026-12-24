# Договор приёмки — `orchestrator`: двухфазный прогрев `keepAlive` для всех видимых корневых тредов (PLUG-529)

> [!NOTE]
> Этот договор фиксирует поведение на момент PLUG-529. Действующие проверки пингов и сжатия после PLUG-568 (переключатели прогрева по ролям, §36.2а) описаны в [§36.12, тесты 50–51](../orchestrator-keepalive.md#3612-договор-приёмки-тесты-через-настоящие-входы-время-подставное).

- **Вид работы:** смена поведения. Нормативный текст обновлён до кода: `docs/specs/orchestrator-keepalive.md` — ревизия `36.5`, `docs/specs/orchestrator.md` — ревизия `34.50`.
- **Нормативный текст:** `docs/specs/orchestrator-keepalive.md` §36.1 п.1 (Класс А, Класс Б, п.1а — двухфазный цикл), §36.3 (активная сессия), §36.4 (термины `isHumanTurnRequest`, `recentHumanSession`, `effectiveLastEvent`; схема переходов; правила 3, 5, 13, 14, 15, 16; следствия), §36.5 (сводка Класса Б, п.3 — `onThreadIdle` Класса Б, «Непрочитанность»), §36.9 (`last_human_turn_at`), §36.11 «Изменения PLUG-529», §36.12 (тесты 3, 44, 46, 47, 50); `docs/specs/orchestrator.md` §36 пп.1–3.
- **ADR:** [ADR-0075](../../adr/0075-orchestrator-keepalive-warm-all-visible-roots.md) (пересматривает пункт [ADR-0057](../../adr/0057-orchestrator-keepalive.md) о Классе Б).
- **Область кода:**
  - `plugins/bb-plugin-orchestrator/src/keepalive.ts` — четыре точки, где снимается фильтр по классу:
    - `ensureState` — чтение последних `client/turn/requested` для `initialHumanTurnAt` без обёртки `if (isClassARole(role))`;
    - `keepAlivePass`, правило 13 — `recentHumanSession` без `classA &&`; причина сна `maxWarm ? "max-warm" : "no-open-work"` для всех ролей; `openWork` остаётся `classA ? keepAliveOpenWork(...) : false`; комментарий правила 14 — «все тёплые видимые корневые треды с `activeSession`»;
    - `onThreadIdle` — `humanReals = reals.filter((ev) => this.isHumanTurnRequest(ev, state!))` без условия `classA`;
    - `onThreadIdle` — `markRead` и сброс `ping_in_flight = 0`, `was_read = 0`, `ping_changed = 0`, `keepalive_ping_trigger:<threadId> = ""` без обёртки `if (classA)`.
- **Не менять:** построение кандидатов на тике (из `thread_roles` — только `orchestrator` и `architect`); быстрый пропуск спящего Класса Б до `threads.get()`/`threads.context()` и запрет Л3 для Класса Б; `keepAliveDelete` для остывших и беспрофильных строк Класса Б; отбор `activeStates` в `keepAliveUsageRefresh`; синхронное обновление `last_human_turn_at` на `message.dispatched` в `plugins/bb-plugin-orchestrator/server.ts` (только Класс А); схему БД, настройки, события и каталоги i18n.
- **Область тестов:** `plugins/bb-plugin-orchestrator/tests/keepalive.test.ts` — пересмотр тестов `PLUG-504 (P2) …` (тест 44), `PLUG-509 (P4) …` (тест 46), `PLUG-509 (P5) …` (тест 47) под двухфазный контракт и новые тесты `PLUG-529 (K1) …` — `PLUG-529 (K4) …` [new] (тест 50); регрессия — весь набор `plugins/bb-plugin-orchestrator/tests/*.test.ts`.
- **Вне области:** правила Л1 (обе ступени) и Л3, расчёт `turnEnd` и закрытие собственного сжатия (§36.8), настройки `keepAlive` и `cacheProfiles` и их карточка (§36.2), сторож §5.6, другие плагины и ядро BB.

## Контракт изменения

1. **Двухфазный цикл для всех видимых корневых тредов (§36.1 п.1а, §36.4 правило 13).** Для любого треда, прошедшего `resolveLocalRootRole` + `isVisibleRootDto`: `recentHumanSession = last_human_turn_at != null && now − last_human_turn_at < maxWarmHours · 3 600 000`; `activeSession = openWork || recentHumanSession` (у Класса Б `openWork === false`); в окне `[due, cold)` при `activeSession && !maxWarm` — Фаза 1 (правила 14–16: Л2 или тёплый пинг), иначе — Фаза 2 (одно `threads.compact` при `compactOnSleep !== false` и `last_compact_turn_end !== turnEnd`, затем `asleep` с `sleep_reason = maxWarm ? "max-warm" : "no-open-work"`). Ступень 1 Л1 (правило 12а) и барьер `now < due` (правило 12) не меняются.
2. **Человеческий ход у Класса Б (§36.4 точки а и б, §36.5 п.3).** `ensureState` при первой ленивой регистрации Класса Б в `onThreadIdle` записывает `last_human_turn_at` из последних `client/turn/requested` с `createdAt >= keepalive_installed_at` по предикату `isHumanTurnRequest` (нет такого — `NULL`); на последующих `onThreadIdle` (в `warm` и при пробуждении из `asleep`) `last_human_turn_at = max(прежнее, createdAt последнего человеческого хода)`. Системные `[orchestrator…]`, межагентные `[bb message from thread:…]` и `[orchestrator:tell …]`, ручной `/compact`, ходы с `senderThreadId` или `initiator !== "user"` и сами пинги `last_human_turn_at` не сдвигают.
3. **Конец хода пинга у Класса Б (§36.5 п.3, «Непрочитанность»).** В `mode = "warm"` после обновления полей: при `ping_in_flight = 1`, `was_read = 1`, `ping_changed = 0` и `keepalive_ping_trigger:<threadId> === "warm"` — `threads.markRead`; затем одной записью `ping_in_flight = 0`, `was_read = 0`, `ping_changed = 0` и очистка `keepalive_ping_trigger:<threadId>`. `last_human_turn_at` и `last_event_at` ход пинга не сдвигает.
4. **Неприкосновенность отсева и бюджета (§36.1 п.2, §36.6 пп.1–3).** Класс Б по-прежнему регистрируется только в `onThreadIdle` и только при профиле провайдера; на тиках исторические строки `thread_roles` вне Класса А не сканируются; спящий Класс Б (`compact_requested_at = null`) не вызывает `threads.get()`, `threads.context()` и `usageLimits`; Л3 у Класса Б нет; строка Класса Б удаляется на `cache-expired`, при потере профиля и предиката.

## Критерии приёмки (`K1..K5`)

| № | Пункт | Файл и проверка | Ожидание |
|---|---|---|---|
| K1 | **Фаза 1 — прогрев всех 5 вариантов Класса Б в пределах `maxWarmHours` (§36.1 п.1а, §36.4 правило 13, §36.5 п.3; тест 50):** для `executor` (`source = "owner"`), `auditor`, `researcher`, `none` (`source = "hook"`) и видимого корневого треда без строки в `thread_roles` с настоящим человеческим ходом (`client/turn/requested` владельца + `turn/completed` + `onThreadIdle`, в том числе на первом ходе при отсутствии строки) — `ensureState` сразу записывает `last_human_turn_at`; на серии границ `[due, cold)` внутри `maxWarmHours` (профиль `45/5`, `maxWarmHours: 3`: около `40, 80, 120, 160 мин`; профиль `60/5`, `maxWarmHours: 12`: `55, 110, … мин`) ровно по `1` тёплому пингу `[orchestrator:keepalive]` со строкой «изменений нет», `0` вызовов `threads.compact` при контексте `< compactAtTokens`, `mode === "warm"`; завершение хода каждого пинга в `onThreadIdle` вызывает `threads.markRead` у треда, прочитанного до пинга (и не вызывает у непрочитанного), сбрасывает `ping_in_flight = 0` и не сдвигает `last_human_turn_at` и `last_event_at`; пока флаг взведён, повторного `send` нет | `plugins/bb-plugin-orchestrator/tests/keepalive.test.ts`: `PLUG-529 (K1) …` [new] | `ok` |
| K2 | **Фаза 2 — тёплое сжатие и сон строго после `maxWarmHours` (§36.4 правило 13; тест 50):** для тех же тредов на первом окне `[due, cold)`, где `now − effectiveLastEvent ≥ maxWarmHours · 3 600 000` (после человеческого хода — только пинги), — `0` пингов, ровно `1` `threads.compact` (при `compactOnSleep !== false`), `mode = "asleep"`, `sleep_reason === "max-warm"`, события `keepalive.compact` и `keepalive.sleep` с `reason: "max-warm"`; следующий настоящий ход владельца будит тред (`keepalive.wake`, `reason: "turn"`, `mode = "warm"`), обновляет `last_human_turn_at`, и на следующей границе `due` снова приходит тёплый пинг. Пересмотренный тест 44: после пробуждения ходом владельца в новом окне `[due, cold)` — пинг, а не сжатие | `plugins/bb-plugin-orchestrator/tests/keepalive.test.ts`: `PLUG-529 (K2) …` [new], пересмотренный `PLUG-504 (P2) …` | `ok` |
| K3 | **Нет человеческого хода, Л2 и железная гарантия (§36.4 правила 13–14; тесты 44, 47, 50):** тред Класса Б без человеческого хода после `keepalive_installed_at` (только `turn/completed`, системный или межагентный запрос — `last_human_turn_at IS NULL`) на первой границе `[due, cold)` сразу сжимается и засыпает с `sleep_reason === "no-open-work"` (`0` пингов); при активной человеческой сессии (`now − last_human_turn_at < maxWarmHours`) и контексте `≥ compactAtTokens` в `[due, cold)` срабатывает Л2 (`reason: "size"`, `mode` остаётся `"warm"`, без повторного сжатия на тот же `turnEnd`, на следующем тике до `cold` — пинг); при `compactAtTokens: null, compactOnSleep: false` — `0` вызовов `threads.compact` во всех сценариях Класса А и Класса Б, включая Фазу 1 и сон `max-warm` (`compactRequested: false`). Тред Класса А со свежим человеческим ходом и без задач по-прежнему получает пинги до `maxWarmHours` и засыпает с `max-warm` (тест 46) | `plugins/bb-plugin-orchestrator/tests/keepalive.test.ts`: `PLUG-529 (K3) …` [new], пересмотренные `PLUG-504 (P2) …`, `PLUG-509 (P4) …`, `PLUG-509 (P5) …` | `ok` |
| K4 | **Отсев и бюджет 20 чтений `threads.context()` не меняются (§36.1 п.2, §36.6 пп.1–3; тест 45):** каждый из 7 негативных признаков (`visibility: "hidden"`, `parentThreadId`, `sourceThreadId`, чужой `originPluginId`, `thread_roles.source === "delegate"`, строка в `delegations`, строка в `helpers`) даёт `0` строк в `keepalive_state`, `0` `send`, `0` `compact` (в том числе с человеческим ходом в журнале); 300 исторических строк `none` в `thread_roles` до `onThreadIdle` и 50 спящих тредов Класса Б (`mode = "asleep"`, `compact_requested_at = null`) тратят `0` вызовов `threads.get()` и `0` `threads.context()` и не инициируют опрос `usageLimits`; спящий тред Класса Б с `sleep_reason = "limit"` после сброса окна лимита Л3 не получает (`0` `send`) | `plugins/bb-plugin-orchestrator/tests/keepalive.test.ts`: существующие `PLUG-504 (P3) …`, `PLUG-504 (P4) …` без ослабления проверок и `PLUG-529 (K4) …` [new] | `ok` |
| K5 | **Полная проверка и гигиена публичного репозитория:** `npm run typecheck` и полный набор тестов плагина (`NODE_ENV=test`) проходят; в `plugins/bb-plugin-orchestrator/src/keepalive.ts` и в добавленных строках `src/**` нет имён провайдеров и моделей (тест-grep теста 5); `spec_review` и ревью кода — `OK`, аудит выкладки — одобрение; в документах, коде и тестах нет внутренних имён хостов, IP-адресов, портов, домашних путей, идентификаторов тредов и проектов, трейлеров соавторства | `npm run typecheck` и `npm test` в `plugins/bb-plugin-orchestrator`; `git diff --check`, `gitleaks` (раздел «Как проверять») | код `0`, `0` находок |

После выкладки в основную ветку (не проверка исполнителя): уведомить архитектора и раскатать сборку плагина на все стенды.

## Новые сущности

Нет: новых функций, полей, колонок, миграций, настроек, событий, ключей `plugin_meta` и каталогов i18n задача не добавляет. Колонка `keepalive_state.last_human_turn_at` (миграция 77, PLUG-509) теперь заполняется и у Класса Б.

- Документы: `docs/adr/0075-orchestrator-keepalive-warm-all-visible-roots.md` [new] и `docs/specs/acceptance/PLUG-529.md` [new] (этот договор).

## Как проверять

Размеченного блока команд для узла `checks` в договоре нет намеренно (в корне репозитория нет `package.json`; команды запускаются из каталога плагина).

Из `plugins/bb-plugin-orchestrator`:

```text
npm run typecheck
NODE_ENV=test node --experimental-strip-types --import ./tests/register-hooks.ts --test tests/keepalive.test.ts
NODE_ENV=test npm test
```

Из корня репозитория (где `<base>` — `origin/main` или базовый коммит ветки):

```text
git diff --check <base>..HEAD
gitleaks git --log-opts="<base>..HEAD" --no-banner
```

Ожидание: тесты `K1–K4` и все существующие наборы проходят со статусом `ok`; `npm run typecheck`, `git diff --check` и `gitleaks` возвращают код `0`.

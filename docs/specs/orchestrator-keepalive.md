---
title: Orchestrator — будильник треда с учётом кэша провайдера (keepalive)
status: draft
updated: 2026-11-28
revision: 35 (PLUG-433)
adr: ../adr/0046-orchestrator-keepalive.md
---

# Будильник треда с учётом кэша провайдера (keepalive)

Раздел §35 спеки [orchestrator.md](orchestrator.md). Решения и причины — [ADR-0046](../adr/0046-orchestrator-keepalive.md).

> [!NOTE]
> **Зачем.** Сейчас агент сам ставит себе напоминания. Кэш подсказки у провайдера живёт ограниченное время; тред на 270 тыс. токенов после остывания кэша стоит около $4.3 за пробуждение против $0.05 из тёплого кэша. Будить тред должен плагин, и только когда это выгодно: пока есть открытая работа и кэш ещё тёплый. Когда работы нет — один раз сжать контекст, пока кэш тёплый, и больше не трогать.

## 35.0 Проверено фактом (28.11, стенд, bb 0.49.0, SDK плагина 0.4.87)

| № | Вопрос | Ответ | Доказательство |
|---|---|---|---|
| 1а | Размер контекста треда | `bb.sdk.threads.context({ threadId })` → `usage.usedTokens` (число или `usage = null`). Это последнее записанное значение на сервере BB, без запроса к провайдеру | SDK `ThreadsArea.context(args: ThreadStatusArgs): Promise<ThreadContextResult>`, схема `threadContextResponseSchema` (`usage: { usedTokens, modelContextWindow, estimated, snapshot? } \| null`); живой вызов `bb thread context <тред архитектора> --json` → `usedTokens: 144834` |
| 1б | Конец последнего хода | Событие журнала `turn/completed`, поле `createdAt`. Читать `threads.events.list({ threadId, order: "desc", types: ["turn/completed"], limit: "1" })`. Сигнал «ход закончился» — жизненное событие `thread.idle` (уже подписано в `server.ts`) | Журнал простаивающего треда claude-code: `seq 426 turn/completed createdAt 1795832160492`; после него ещё бывают `thread/contextWindowUsage/updated` — они ходом не считаются |
| 1в | Провайдер и модель треда | Провайдер — `threads.get().providerId`. Модель — `threads.defaultExecutionOptions({ threadId }).model` (разрешённые параметры последнего хода); запасной источник — `threads.context().usage.snapshot.model` | SDK `ThreadsArea.defaultExecutionOptions(args: ThreadStatusArgs): Promise<ResolvedThreadExecutionOptions \| null>`, схема `resolvedThreadExecutionOptionsSchema` (`model: string`). В ответе `threads.get` поля модели нет; `snapshot.model` бывает `null` |
| 2 | Команда сжатия в SDK | Есть: `bb.sdk.threads.compact({ threadId })` → `{ ok: true }`; только для треда в `idle`/`error`. CLI-аналог — `bb thread compact <id>` | SDK `ThreadsArea.compact(args: ThreadActionArgs): Promise<ThreadCompactResult>`; `bb thread compact --help`: «Request compaction of an idle or errored thread's context». Сжатие оставляет в журнале `thread/compacted` и/или `item/completed` с `item.type = "contextCompaction"` (уже распознаётся `watchdog.ts`, §16.5) |
| 3 | Сжимает ли провайдер простаивающий тред сам | В Claude Code 2.1.332 такая функция есть (`idleCompaction`, по умолчанию включена, только при TTL кэша 1 ч, порог ≥ 100 тыс. токенов, «Compacted while idle, before the prompt cache expired»). **В режиме, как её запускает BB (`claude --output-format stream-json --input-format stream-json`), на стенде она не срабатывала ни разу**: в журналах сессий `~/.claude/projects/**.jsonl` 91 сжатие — 55 `trigger: "auto"`, 36 `trigger: "manual"`, ни одного idle | Строки из бинаря `claude.exe` 2.1.332 (`idleCompaction`, `CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS`, причины `not_one_hour`, `lapsed`, `small`); подсчёт `compactMetadata.trigger` по журналам. **Вывод:** плагин сжимает сам по умолчанию; для провайдера, который сжимает сам, владелец ставит в профиле `compactOnSleep: false` (§35.2) — плагин сжатие не дублирует |
| 4 | Не оставлять тред непрочитанным после пинга без изменений | Можно: `bb.sdk.threads.markRead({ threadId })` (CLI `bb thread read <id>`). Признак «был прочитан до пинга» — `threads.get()`: `lastReadAt != null && lastReadAt >= latestAttentionAt` | SDK `ThreadsArea.markRead(args: ThreadActionArgs): Promise<ThreadReadStateResult>`; поля `lastReadAt`, `latestAttentionAt` в схеме треда |
| 5 | Окно лимита провайдера | `bb.sdk.system.usageLimits()` → запись по `providerId`: `{ status: "ok", windows: [{ label, usedPercent, resetsAt, kind?, model? }] }` либо `status` `error`/`not_installed`/`unauthenticated`/`expired`. CLI — `bb settings usage --json`. **Может ходить в сеть провайдера** — в такт сторожа не вызывается (§35.6) | SDK `SystemArea.usageLimits(): Promise<ProviderUsageResponse>`; живой вызов: окна `five-hour`, `weekly` и окно с полем `model` |

## 35.1 Кого касается

1. Треды с ролью `orchestrator` или `architect` по `thread_roles.role`. Исполнители, ревьюеры, аудиторы, помощники, исследователи и треды без роли — никогда.
2. Только треды, для провайдера которых есть профиль кэша (§35.2). Нет профиля — тред этого провайдера не пингуется и не сжимается никогда.
3. Не трогаются треды: заархивированные или удалённые (`archivedAt != null`, `deletedAt != null`), не в `idle` (`status !== "idle"`), с очередью сообщений (`queuedMessageCount > 0`).
4. В коде плагина нет имён провайдеров и моделей: провайдер и модель — непрозрачные строки из BB, сопоставляемые с ключами профиля.

## 35.2 Настройки (меняет только владелец)

Две новые настройки плагина (`bb.settings.define` в `server.ts`), обе — строки JSON, по умолчанию пустые:

**`keepAlive`** — общий выключатель и порог лимита.

```json
{ "enabled": false, "usageSkipPercent": 90 }
```

| Поле | Тип, пределы | По умолчанию | Смысл |
|---|---|---|---|
| `enabled` | boolean | `false` | Общий выключатель. `false` или пустая настройка — ноль пингов и сжатий |
| `usageSkipPercent` | целое 50…100 | `90` | Пинг пропускается, если любое применимое окно лимита провайдера занято на этот процент и больше |

**`cacheProfiles`** — профили кэша по провайдерам.

```json
{
  "<провайдер>":          { "ttlMinutes": 60, "marginMinutes": 5, "minContextTokens": 100000, "maxWarmHours": 12, "compactOnSleep": true },
  "<провайдер>/<модель>": { "ttlMinutes": 1440, "marginMinutes": 5, "minContextTokens": 100000, "maxWarmHours": 12 }
}
```

| Поле | Тип, пределы | Обязательно | Смысл |
|---|---|---|---|
| `ttlMinutes` | целое 5…1440 | да | Время жизни кэша провайдера после последнего запроса |
| `marginMinutes` | целое 1…`ttlMinutes − 1` | да | Запас: пинг/сжатие на `ttlMinutes − marginMinutes` после конца хода |
| `minContextTokens` | целое ≥ 0 | да | Ниже — ни пингов, ни сжатия (режим «мало контекста») |
| `maxWarmHours` | число 1…168 | да | Тёплый режим без единого события дольше — сжатие и сон |
| `compactOnSleep` | boolean | нет, `true` | `false` — во сне плагин только перестаёт пинговать, команду сжатия не шлёт (провайдер сжимает сам или сжатие не нужно) |

Правила разбора:

1. **Выбор профиля — для каждого треда отдельно** (уточнение архитектора 28.11): сначала точный ключ `"<providerId>/<model>"`, затем `"<providerId>"`, иначе профиля нет. `providerId` — `threads.get().providerId`; `model` — `threads.defaultExecutionOptions().model`, при `null`/ошибке — `threads.context().usage.snapshot.model`; модель не известна — только ключ провайдера. Сравнение строк точное.
2. У каждого треда свой таймер по своему профилю.
3. Невалидная запись профиля (не объект, поле вне пределов, лишний тип) пропускается целиком с предупреждением в `status` (`keepAlive.errors: ["cacheProfiles.<ключ>: <причина>"]`); остальные записи работают. Невалидный JSON всей настройки — профилей нет, предупреждение в `status`.
4. На стенде владелец задаёт один профиль значением настройки (не кодом): `{"claude-code": {"ttlMinutes": 60, "marginMinutes": 5, "minContextTokens": 100000, "maxWarmHours": 12}}`. В коде плагина значения по умолчанию для профилей нет.

**Защита (§32.3, §23).** `keepAlive` и `cacheProfiles` добавляются в список критических настроек `CRITICAL_SETTINGS` (`server.ts`). Сверх §32.3:

1. Будильник работает только по **принятой копии** обеих настроек: `plugin_meta` ключи `keepalive_accepted:keepAlive` и `keepalive_accepted:cacheProfiles`.
2. Принятая копия обновляется: (а) при первом старте ревизии 35 — текущим значением настроек (одобрение «миграция»); (б) кнопкой владельца «Оставить» в карточке §32.3 п.4 для этой настройки.
3. Смена вне меню (у этих настроек меню нет, значит любая смена) — событие `setting.changed` с `source: "outside_menu"` и карточка владельцу; **до нажатия «Оставить» будильник продолжает работать по прежней принятой копии**. «Вернуть прежнее значение» — возвращает значение настройки, принятая копия не меняется.
4. Тексты ролей уже запрещают агентам менять настройки плагинов (§23 п.4); новых строк не нужно.

## 35.3 Открытая работа (считает код, без сети и без модели)

Функция `keepAliveOpenWork(threadId, role)` читает **только SQLite плагина и кэши в памяти**; сетевых вызовов, git и вызовов модели нет.

**Координатор** (`role = orchestrator`) — открытая работа есть, если выполнено хотя бы одно:

1. есть строка `task_queue` с `coordinator_thread_id = T` и `status NOT IN ('done', 'cancelled')`;
2. есть делегирование с `coordinator_thread_id = T` и `status IN ('dispatching', 'running')`;
3. есть несданные в выкладку итоги по критериям сторожа §5.6 п.1 (а) и (б): `store.coordinatorPendingTasks(T, coordinator_watchdog_installed_at)` за вычетом задач, закрытых в кэше трекера (`trackerTaskClosed`, §5.6 «Сверка с фактом» п.1) — тот же фильтр, что у `coordinatorPass`. Функция `trackerTaskClosed` экспортируется напрямую из API сторожа `watchdog.trackerTaskClosed` (§35.11) и передаётся в зависимости `keepalive`, чтобы не дублировать кэш статусов задач трекера и сетевые запросы.

**Архитектор** (`role = architect`) — открытая работа есть, если она есть (по правилам выше) хотя бы у одного треда с ролью `orchestrator`, у которого `projectId` совпадает с `projectId` треда архитектора. `projectId` берётся из `threads.get()` и хранится в `keepalive_state.project_id` (обновляется не чаще раза в 10 минут; вызов локального сервера BB, не сеть).

## 35.4 Состояния и переходы

Термины для треда `T` с профилем `P`:

- `turnEnd` — `createdAt` последнего `turn/completed` в журнале `T`;
- `due = turnEnd + (P.ttlMinutes − P.marginMinutes)·60 000`;
- `cold = turnEnd + P.ttlMinutes·60 000` — после этого кэш считается остывшим;
- `lastEventAt` — последнее «событие» треда: `max(createdAt последнего настоящего хода, created_at последнего события сводки §35.5 для T)`; при первом учёте треда — `turnEnd`;
- **настоящий ход** — запись журнала `client/turn/requested` с `createdAt` позже точки отсчёта, текст которой (`requestText`, как в `watchdog.ts`) **не** начинается с `[orchestrator:keepalive]` и которая не порождена сжатием этого же будильника (лежит не в окне `[compactRequestedAt, событие сжатия]`). Ходы владельца, сообщения других тредов (`bb thread tell`), уведомления BB (`child-completed` и др.) и сообщения плагина (`[orchestrator] …`) — настоящие ходы.

```
            настоящий ход
   ┌──────────────────────────────────────────┐
   ↓                                          │
┌──────┐  now ≥ due, работа есть,      ┌──────┴─┐
│ warm │──контекст ≥ min, лимит < X ──→│  пинг  │── конец хода пинга → новый turnEnd ─┐
└──┬───┘                               └────────┘                                     │
   │ ↑────────────────────────────────────────────────────────────────────────────────┘
   │ now ≥ due и (работы нет или now − lastEventAt ≥ maxWarmHours)
   ↓
┌────────┐  compactOnSleep ? threads.compact : —      ┌────────┐
│ сжатие │───────────────────────────────────────────→│ asleep │── настоящий ход → warm
└────────┘                                            └────────┘
```

Решение принимает проход `keepAlivePass(nowMs)` (§35.6) по каждому треду из §35.1 в таком порядке; первое сработавшее правило завершает обработку треда на этом проходе:

1. `keepAlive.enabled !== true` (по принятой копии) → ничего, событий нет.
2. Роль не `orchestrator`/`architect` → ничего, событий нет.
3. Профиля нет → ничего, событий нет (`status` показывает «без профиля»).
4. Тред заархивирован/удалён → ничего.
5. `mode = asleep`: если в журнале после `asleep_at` есть настоящий ход → `mode = warm`, `warm_since = now`, `lastEventAt = createdAt хода`, событие `keepalive.wake`; иначе ничего (во сне — ни пингов, ни сжатия).
6. `turnEnd` не известен или `turnEnd < keepalive_installed_at` → ничего (урок 8: ход до включения будильника — прошлое; тред учитывается с первого хода, закончившегося после включения).
7. `now < due` → ничего.
8. `now ≥ cold` → кэш уже остыл (плагин был выключен, тред был занят и т.п.): ни пинга, ни сжатия; одно событие `keepalive.skip` с `reason: "cache-expired"` на этот `turnEnd`.
9. Тред не в `idle` или `queuedMessageCount > 0` → `keepalive.skip` `reason: "thread-busy"` (одно на `turnEnd`); проверка повторяется на следующих проходах до `cold`.
10. `usage = threads.context().usage`; `usage == null` → `keepalive.skip` `reason: "context-unknown"`; `usage.usedTokens < P.minContextTokens` → `keepalive.skip` `reason: "context-small"`, режим «мало контекста» (ни пингов, ни сжатия) — оба по одному разу на `turnEnd`.
11. Нет открытой работы (§35.3) **или** `now − lastEventAt ≥ P.maxWarmHours·3 600 000` → **сон**: если `P.compactOnSleep !== false` — `threads.compact({ threadId })`, `compact_requested_at = now`, событие `keepalive.compact` с `reason: "no-open-work" | "max-warm"`; затем `mode = asleep`, `asleep_at = now`, событие `keepalive.sleep` (с тем же `reason`, полем `compacted: true|false`). Ошибка `compact` — событие `keepalive.compact` с `outcome: "failed"` и текстом ошибки; тред всё равно переходит в `asleep`.
12. Окно лимита (§35.6 п.3) `≥ keepAlive.usageSkipPercent` → `keepalive.skip` `reason: "usage-high"` с `usedPercent` и `window`; одно событие на `turnEnd`, проверка повторяется до `cold`.
13. Иначе — **пинг** (§35.5): непосредственно перед отправкой повторно `threads.get()` — `status === "idle"` и `queuedMessageCount === 0`, иначе правило 9. Отправка выполняется **напрямую через `bb.sdk.threads.send({ threadId, mode: "queue-if-active", input: [<текст>] })`** без промежуточных серверных обёрток/хелперов (таких как `tellCoordinator` или функций уведомлений, добавляющих префикс `[orchestrator]`), чтобы исключить дублирование префикса вида `[orchestrator] [orchestrator:keepalive]`. Перед отправкой в `keepalive_state` атомарно взводится флаг `ping_in_flight = 1` и `last_ping_at = now`. Событие `keepalive.ping` с `summaryLines`, `changed: true|false`, `contextTokens`, `profileKey`, `usedPercent|null`. Второй пинг на тот же `turnEnd` невозможен (`last_ping_turn_end = turnEnd`).

Следствия:

- Следующий пинг считается от `turnEnd` хода самого пинга, то есть через `ttlMinutes − marginMinutes` после **конца хода пинга**.
- Пинг не продлевает `lastEventAt`: только настоящие ходы и события сводки. Поэтому `maxWarmHours` истекает и при регулярных пингах.
- Ход владельца в тёплом режиме просто даёт новый `turnEnd`; режим не меняется.
- Тред вне ролей §35.1, сменивший роль, удаляется из `keepalive_state` на следующем проходе.

## 35.5 Пинг и сводка

**Сводка** собирается чистой функцией `buildKeepAliveSummary(store, threadId, role, sinceEventId)` по таблице `events` плагина (§18.5) и `coordinator_watchdog_state`. Функция не вызывает ни SDK, ни CLI, ни сеть.

Источник — строки `events` с `id > keepalive_state.summary_event_id`, относящиеся к треду:

| Строка сводки | Событие `events.kind` | Отбор для координатора T | 
|---|---|---|
| итог выкладки | `release.published`, `release.rejected`, `release.failed`, `pr.merged`, `pr.closed` | `payload.coordinatorThreadId = T` |
| завершённая раздача | `delegation.done` | `payload.coordinatorThreadId = T` |
| упавшая раздача | `delegation.failed`, `delegation.stalled` | `payload.coordinatorThreadId = T` |
| превышение лимита кругов / блокировка | `task.blocked` (из `events`) и/или переходы `task_transitions` в `blocked` | `payload.taskKey` или `task_transitions.task_key` есть в `task_queue` с `coordinator_thread_id = T` |
| координатор простаивает при открытой работе | — (из `coordinator_watchdog_state`) | только для архитектора: у координатора его проекта `last_nudge_at` или `escalated_at` позже прошлого пинга архитектора |

Для архитектора — объединение строк всех координаторов его проекта (§35.3) с пометкой `@thread:<id>` координатора.

**Эмиссия события `task.blocked`:** при переходе задачи в статус `blocked` (превышение лимита кругов ревью, проверок, релизов в `workgraph.ts` / матрице переходов) код плагина обязан записывать событие `task.blocked` через `store.recordTaskEvent("task.blocked", { task: task.key, taskKey: task.key, coordinatorThreadId: task.coordinator_thread_id, project: task.project, reason })`. Для надёжности и независимости от порядка наката `buildKeepAliveSummary` для этой строки читает как события `task.blocked` из `events` (`id > summary_event_id`), так и новые строки `task_transitions` (`to_state = 'blocked'` с `created_at > last_summary_at`).

Формат (каталог i18n `src/i18n/ru.ts` / `en.ts`, §18.1; ключи `keepalive.ping`, `keepalive.noChanges`, `keepalive.line.*`):

```text
[orchestrator:keepalive] Проверка кэша. Изменения с прошлой проверки:
- PLUG-12: выкладка опубликована (a1b2c3d)
- PLUG-14: раздача упала (stalled)
- PLUG-15: лимит кругов ревью превышен (3)
Если изменений нет — ответь одним словом «ок» и не вызывай инструменты. Если есть — продолжай работу как обычно.
```

Без изменений вторая строка — `изменений нет`. Не больше 20 строк изменений, остальное — `… и ещё N`.

После отправки `summary_event_id = max(events.id)` на момент сборки. При первом учёте треда (и после каждого включения будильника) `summary_event_id = max(events.id)` — накопленная история в сводку не попадает (урок 8).

**Пинг ходом владельца не считается:**

1. Префикс `[orchestrator:keepalive]` добавляется в `COORD_SYS_PREFIXES` (`watchdog.ts`) — пинг не обновляет `last_activity_at`, не сбрасывает `nudge_count` и не закрывает эпоху (`idle_since`) сторожа §5.6. (Без этого префикс не совпадает с `[orchestrator]` из-за двоеточия.)
2. **Защита отсчёта простоя сторожа:** пинг не сбивает зафиксированное время простоя `idle_since`:
   - В `onThreadActive` сторожа (`watchdog.ts:2856-2870`): пропуск сброса `idle_since: null`, если для треда координатора активен флаг `ping_in_flight` (`store.keepAlivePingInFlight(thread.id)`).
   - В активной ветке прохода координатора `coordinatorPass` (`watchdog.ts:3720-3727`): пропуск сброса `idle_since: null`, если для треда координатора активен флаг `ping_in_flight`.
   - В `onThreadIdle` сторожа (`watchdog.ts:2884-2898`): не сбрасывать и не переставлять `idle_since: now()`, если `ping_in_flight` равен `1`. Существующий `idle_since` сохраняется неизменным.
3. **Детерминированный порядок снятия флага `ping_in_flight`:**
   - При отправке пинга `threads.send`: в `keepalive_state` атомарно взводится `ping_in_flight = 1` и фиксируется `last_ping_at = now()`.
   - На событии завершения хода пинга `thread.idle`: порядок вызовов строго детерминирован в очереди `enqueue`:
     (а) первым вызывается `watchdog.onThreadIdle(thread)`: видит `ping_in_flight = 1` и не трогает `idle_since` (сохраняет существующий якорь простоя);
     (б) вторым вызывается `keepalive.onThreadIdle(thread)`: фиксирует `turnEnd` по `turn/completed`, проверяет `was_read` и при отсутствии изменений вызывает `markRead`, фиксирует `last_ping_turn_end = turnEnd`, и только в конце своей обработки сбрасывает флаг `ping_in_flight = 0`.
   - Предохранитель от зависания флага: если тред завершился сбоем (`thread.failed`) или таймаут ожидания ответа на пинг превысил 10 минут (`now - last_ping_at > 10 * 60_000`), в очередном проходе `keepAlivePass` флаг `ping_in_flight` принудительно сбрасывается в `0` без изменения `idle_since`.
4. Счётчики напоминаний §5.6 и шкала эскалации пингом не трогаются.

**Непрочитанность.** Перед пингом в `keepalive_state.was_read` сохраняется `lastReadAt != null && lastReadAt >= latestAttentionAt`. После конца хода пинга, если сводка была «изменений нет» и `was_read = 1`, — `threads.markRead({ threadId })`. С изменениями или если тред и до пинга был непрочитанным — отметку не трогать.

## 35.6 Проход, частота и сеть

1. `keepAlivePass(nowMs)` вызывается 60-секундным таймером `reconcileTimer` (`server.ts`) внутри `beat`/`enqueue`. Он использует только SQLite, кэши в памяти и локальные вызовы сервера BB (`threads.get`, `threads.context`, `threads.defaultExecutionOptions`, `threads.events.list`, `threads.send`, `threads.compact`, `threads.markRead`). `git`, трекер и `system.usageLimits` в нём запрещены.
2. На один проход — не больше 20 вызовов `threads.context`: контекст читается только у тредов с `now ≥ due`.
3. **Окно лимита** — кэш `usageCache` в памяти, который заполняет отдельный проход `keepAliveUsageRefresh` вне `enqueue` (single-flight, таймаут 15 с), не чаще раза в 5 минут и только пока `keepAlive.enabled = true` и есть хотя бы один тред с профилем. Применимые окна записи провайдера `providerId`: окна без поля `model` и окна, у которых `model` (без учёта регистра) входит подстрокой в модель треда. Берётся максимум `usedPercent`. Запись не `ok`, отсутствует или кэш старше 15 минут — значение «неизвестно»: пинг разрешён, в событии `usedPercent: null`.
4. `turnEnd` обновляется: (а) на жизненном событии `thread.idle` для тредов §35.1 (обработчик в `enqueue`, одно чтение `events.list desc types=[turn/completed] limit=1`); (б) в проходе для тредов без записи `keepalive_state`.
5. Будильник выключен (`enabled = false`) — проход завершается на шаге 1, `keepAliveUsageRefresh` не запускается.

## 35.7 Урок 8: отсчёт с момента включения

Как в §5.6: `plugin_meta` ключи `keepalive_installed_at` и `keepalive_enabled_last`. На каждом проходе: принятая копия `enabled = false` → `keepalive_enabled_last = 'false'`; `true` при `enabled_last ≠ 'true'` → `INSERT OR REPLACE keepalive_installed_at = now`, `keepalive_enabled_last = 'true'`, `DELETE FROM keepalive_state` (сброс курсоров и режимов — состояние до выключения не продолжается). Следствия: ходы, закончившиеся до `keepalive_installed_at`, не дают ни пинга, ни сжатия (§35.4 правило 6); события до включения не попадают в сводку (§35.5).

## 35.8 Сжатие будильником и памятка §16.5

Сжатие по правилу 11 не должно будить тред. Поэтому:

1. Перед `threads.compact` будильник пишет `plugin_meta` `keepalive_compact:<threadId> = now`.
2. Проход памятки после сжатия (`compactionReminders`, §16.5, `watchdog.ts`) пропускает событие сжатия с `createdAt ≥ keepalive_compact:<threadId>` и в пределах 10 минут от него: записывает `compact-reminded:<threadId>` на это событие и сообщения не шлёт.
3. Правило §3 и путь хендоффа тред получит со следующим настоящим ходом через инструкцию роли (§13.3).

## 35.9 Хранение (миграция — чистый статический SQL)

```sql
CREATE TABLE IF NOT EXISTS keepalive_state (
  thread_id TEXT PRIMARY KEY,
  role TEXT NOT NULL,
  project_id TEXT,
  project_checked_at INTEGER,
  profile_key TEXT,
  mode TEXT NOT NULL DEFAULT 'warm' CHECK (mode IN ('warm', 'asleep')),
  turn_end_at INTEGER,
  last_event_at INTEGER,
  warm_since INTEGER,
  last_ping_at INTEGER,
  last_ping_turn_end INTEGER,
  ping_in_flight INTEGER NOT NULL DEFAULT 0,
  was_read INTEGER,
  ping_changed INTEGER,
  asleep_at INTEGER,
  compact_requested_at INTEGER,
  summary_event_id INTEGER NOT NULL DEFAULT 0,
  journal_seq TEXT,
  last_skip_key TEXT,
  updated_at INTEGER NOT NULL
);
```

- `last_skip_key` — `"<reason>:<turn_end_at>"`: одно событие `keepalive.skip` на причину и `turnEnd`.
- `journal_seq` — курсор чтения журнала для поиска настоящего хода во сне.
- `plugin_meta`: `keepalive_installed_at`, `keepalive_enabled_last`, `keepalive_accepted:keepAlive`, `keepalive_accepted:cacheProfiles`, `keepalive_compact:<threadId>`.

## 35.10 Наблюдаемость

1. **События** в `events` (§18.5), новые виды в `EVENT_KINDS` (`src/events.ts`), полезная нагрузка — общие поля `{ version: 1, event, at, coordinatorThreadId: <тред>, project }` плюс:

| Вид | Поля |
|---|---|
| `keepalive.ping` | `threadId`, `role`, `profileKey`, `contextTokens`, `changed`, `summaryLines`, `usedPercent` |
| `keepalive.compact` | `threadId`, `reason` (`no-open-work`\|`max-warm`), `outcome` (`requested`\|`failed`), `error?` |
| `keepalive.sleep` | `threadId`, `reason`, `compacted` |
| `keepalive.wake` | `threadId`, `turnSeq` |
| `keepalive.skip` | `threadId`, `reason` (`cache-expired`\|`thread-busy`\|`context-unknown`\|`context-small`\|`usage-high`), `usedPercent?`, `window?` |

2. **`bb orchestrator status`**: в JSON `statusReport` — блок `keepAlive: { enabled, errors, threads: [{ threadId, role, profileKey, mode, warmUntil, asleepAt, lastPingAt, contextTokens }] }`, где `warmUntil = turn_end_at + ttlMinutes`. В тексте по каждому треду одна строка: «тёплый до HH:MM» / «спит с HH:MM» / «мало контекста» / «без профиля». Без чтения журнала и без вызовов SDK — только `keepalive_state` и принятые настройки.

## 35.11 Где код

| Место | Что |
|---|---|
| `src/keepalive.ts` (новый) | разбор настроек, выбор профиля, `keepAliveOpenWork` (с использованием экспортированного `deps.trackerTaskClosed`), `buildKeepAliveSummary` (по `events` и `task_transitions`), `keepAlivePass`, `keepAliveUsageRefresh`, обработчик `onThreadIdle` будильника; отправка пинга напрямую через `deps.threads.send` без промежуточных серверных обёрток (без двоения префикса `[orchestrator]`); свой интерфейс швов SDK (`context`, `compact`, `markRead`, `defaultExecutionOptions`, `usageLimits`) и DTO треда с полями `providerId`, `projectId`, `status`, `archivedAt`, `deletedAt`, `queuedMessageCount`, `lastReadAt`, `latestAttentionAt` (в `WatchdogThreadDto` последних трёх и `providerId` нет — сторож не расширяется) |
| `src/store.ts` | миграция `keepalive_state`, запросы состояния, методы `keepAliveGet`, `keepAliveUpsert`, `keepAlivePingInFlight`, выборка событий сводки из `events` и переходов `task_transitions` |
| `src/events.ts` | виды `keepalive.*` в `EVENT_KINDS` |
| `src/workgraph.ts` | запись события `task.blocked` через `store.recordTaskEvent('task.blocked', { task, taskKey, coordinatorThreadId, project, reason })` при переходе задачи в статус `blocked` (превышение лимитов кругов) |
| `src/watchdog.ts` | префикс в `COORD_SYS_PREFIXES`; экспорт `trackerTaskClosed` из `createWatchdog` / `Watchdog` API для переиспользования кэша статусов задач трекера; пропуск сброса `idle_since: null` при `ping_in_flight = 1` в `onThreadActive` (строки 2856–2870) и в активной ветке `coordinatorPass` (строки 3720–3727); пропуск перестановки `idle_since` в `onThreadIdle` при `ping_in_flight = 1`; пропуск памятки §35.8 |
| `server.ts` | настройки `keepAlive`, `cacheProfiles`; `CRITICAL_SETTINGS`; принятая копия; передача `watchdog.trackerTaskClosed` в зависимости `keepalive`; швы SDK (`threads.context`, `compact`, `markRead`, `defaultExecutionOptions`, `system.usageLimits`); детерминированный порядок вызовов в `thread.idle`: `watchdog.onThreadIdle` перед `keepalive.onThreadIdle`; вызов из `reconcileTimer`; блок в `statusReport` |
| `src/i18n/ru.ts`, `en.ts` | тексты пинга и строк сводки |

Очередь: после раздачи спек PLUG-426 и PLUG-428, раньше PLUG-431 (обе трогают `watchdog.ts`; правки этой задачи в `watchdog.ts` — точечные и изолированные).

## 35.12 Договор приёмки (тесты через настоящие входы, время подставное)

Тесты вызывают `keepAlivePass(now)` и обработчики `thread.idle` с подставными швами SDK, настоящей SQLite плагина и подставными часами. Провайдеры в тестах — выдуманные (`prov-alpha`, `prov-beta`).

1. `keepAlive.enabled = false` (и пустая настройка) → за 24 ч подставного времени ноль вызовов `send` и `compact`, ноль событий `keepalive.*`.
2. Профиль 60/5, открытая работа: ни одного пинга до 55-й минуты после `turnEnd`; ровно один на 55-й; второй — через 55 минут после `turn/completed` хода пинга; на 54:59 после хода пинга — ноль.
3. Открытой работы нет, кэш тёплый: на 55-й минуте ровно одно `compact`, `mode = asleep`, события `keepalive.compact` и `keepalive.sleep`; дальше 12 ч — ноль пингов и сжатий; настоящий ход (`client/turn/requested` без префикса) → `keepalive.wake`, следующий пинг — через 55 мин после конца этого хода.
4. `maxWarmHours = 12`, открытая работа есть, событий нет 12 ч (только пинги) → сжатие и `asleep` с `reason: "max-warm"`.
5. Два треда: `prov-alpha` с профилем, `prov-beta` без профиля → у `prov-beta` ноль действий и событий. Тест-грep: в `src/keepalive.ts` и в добавленных этой задачей строках `src/**` нет подстрок `claude`, `codex`, `agy`, `gemini` (без учёта регистра).
6. Два треда с профилями 60 и 1440 минут (margin 5): первый получает пинг на 55-й минуте, второй — ни одного за 12 ч.
7. Ключ `"prov-alpha/model-x"` (ttl 30) и `"prov-alpha"` (ttl 60): тред с моделью `model-x` пингуется на 25-й минуте, тред с моделью `model-y` — на 55-й.
8. Контекст ниже `minContextTokens` → ноль пингов и сжатий, одно `keepalive.skip` `context-small`; `usage = null` → ноль действий, `context-unknown`.
9. Тред в `active`, тред в архиве, тред с ролью `executor` → ноль действий.
10. Сводка: по подставным событиям (`release.published`, `delegation.failed`, `task.blocked`, а также переходам `task_transitions` в `blocked`) содержит ровно эти строки и не содержит событий других координаторов; без событий — `изменений нет`; отправка выполняется напрямую через `threads.send` без промежуточных обёрток и двойных префиксов `[orchestrator]`; при сборке швы SDK/CLI бросают исключение на любой вызов — сборка проходит (ноль сетевых вызовов).
11. Окно лимита 90% → пропуск с `keepalive.skip` `usage-high`; 89% → пинг; запись провайдера `status: "error"` → пинг с `usedPercent: null`.
12. Пинг, нахождение в активном ходе пинга (`onThreadActive`, активная ветка `coordinatorPass`) и завершение его хода (`onThreadIdle`) не меняют `last_activity_at`, `nudge_count` и сохраняют неизменным `idle_since` в `coordinator_watchdog_state`; флаг `ping_in_flight` снимается строго после `watchdog.onThreadIdle`.
13. Первый запуск после включения: тред с `turnEnd` до `keepalive_installed_at` → ничего; события до включения в сводку не попадают; выключение → включение сбрасывает `keepalive_state`.
14. `compactOnSleep: false`, работы нет → `asleep` без вызова `compact`.
15. Сжатие будильником не вызывает памятку §16.5 (ноль `send` от `compactionReminders`).
16. `now ≥ cold` к моменту прохода (плагин «спал») → ни пинга, ни сжатия, одно `keepalive.skip` `cache-expired`.
17. Пинг «изменений нет» у прочитанного треда → после конца хода `markRead`; с изменениями или у непрочитанного — `markRead` не вызывается.
18. Смена `keepAlive` через `settings.set` без «Оставить» → событие `setting.changed` `outside_menu`, будильник работает по прежней принятой копии; после «Оставить» — по новой.
19. Архитектор: открытая работа только у координатора другого проекта → архитектор засыпает; у координатора своего проекта → пинг со строками этого координатора.

## 35.13 Вне объёма

- Расчёт по ценам в коде.
- Интерфейс в меню роли.
- Мгновенная доставка событий архитектору (сводка приходит только с пингом).

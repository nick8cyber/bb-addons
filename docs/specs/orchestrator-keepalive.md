---
title: Orchestrator — будильник треда с учётом кэша провайдера (keepalive)
status: approved
updated: 2026-12-05
revision: 36 (PLUG-433, r34.38)
adr: ../adr/0057-orchestrator-keepalive.md
---

# Будильник треда с учётом кэша провайдера (keepalive)

Раздел §36 спеки [orchestrator.md](orchestrator.md). Решения и причины — [ADR-0057](../adr/0057-orchestrator-keepalive.md).

> [!NOTE]
> **Зачем.** Сейчас агент сам ставит себе напоминания. Кэш подсказки у провайдера живёт ограниченное время; тред на 270 тыс. токенов после остывания кэша стоит около $4.3 за пробуждение против $0.05 из тёплого кэша. Будить тред должен плагин, и только когда это выгодно: пока есть открытая работа и кэш ещё тёплый. Когда работы нет — один раз сжать контекст, пока кэш тёплый, и больше не трогать. Когда окно лимита провайдера подходит к потолку — один раз сжать заранее, пока в окне есть запас (по умолчанию от 85%), а впритык к потолку (от 95%) не тратить ничего.

## 36.0 Проверено фактом (стенд BB, актуально для SDK 0.6.132)

| № | Вопрос | Ответ | Доказательство |
|---|---|---|---|
| 1а | Размер контекста треда | `bb.sdk.threads.context({ threadId })` → `usage.usedTokens` (число или `usage = null`). Это последнее записанное значение на сервере BB, без запроса к провайдеру | SDK `ThreadsArea.context(args: ThreadStatusArgs): Promise<ThreadContextResult>`, схема `threadContextResponseSchema` (`usage: { usedTokens, modelContextWindow, estimated, snapshot? } \| null`); живой вызов `bb thread context <тред архитектора> --json` → `usedTokens: 144834` |
| 1б | Конец последнего хода | Событие журнала `turn/completed`, поле `createdAt`. Читать `threads.events.list({ threadId, order: "desc", types: ["turn/completed"], limit: "1" })`. Сигнал «ход закончился» — жизненное событие `thread.idle` (уже подписано в `server.ts`) | Журнал простаивающего треда claude-code: `seq 426 turn/completed createdAt 1795832160492`; после него ещё бывают `thread/contextWindowUsage/updated` — они ходом не считаются |
| 1в | Провайдер и модель треда | Провайдер — `threads.get().providerId`. Модель — `threads.defaultExecutionOptions({ threadId }).model` (разрешённые параметры последнего хода); запасной источник — `threads.context().usage.snapshot.model` | SDK `ThreadsArea.defaultExecutionOptions(args: ThreadStatusArgs): Promise<ResolvedThreadExecutionOptions \| null>`, схема `resolvedThreadExecutionOptionsSchema` (`model: string`). В ответе `threads.get` поля модели нет; `usage.snapshot` необязателен (может отсутствовать), `model` внутри снимка — строка |
| 2 | Команда сжатия в SDK | Есть: `bb.sdk.threads.compact({ threadId })` → `{ ok: true }`; только для треда в `idle`/`error`. CLI-аналог — `bb thread compact <id>` | SDK `ThreadsArea.compact(args: ThreadActionArgs): Promise<ThreadCompactResult>`; `bb thread compact --help`: «Request compaction of an idle or errored thread's context». Сжатие оставляет в журнале `thread/compacted` и/или `item/completed` с `item.type = "contextCompaction"` (уже распознаётся `watchdog.ts`, §16.5). Вызов асинхронный (`bb guide thread-lifecycle`: «enqueues the same structured /compact turn»); ход сжатия связан с запросом `/compact` записью `turn/input/accepted` с `clientRequestId` = `requestId` запроса (§36.8) |
| 3 | Сжимает ли провайдер простаивающий тред сам | В Claude Code 2.1.332 такая функция есть (`idleCompaction`, по умолчанию включена, только при TTL кэша 1 ч, порог ≥ 100 тыс. токенов, «Compacted while idle, before the prompt cache expired»). **В режиме, как её запускает BB (`claude --output-format stream-json --input-format stream-json`), на стенде она не срабатывала ни разу**: в журналах сессий Claude Code 91 сжатие — 55 `trigger: "auto"`, 36 `trigger: "manual"`, ни одного idle | Строки из бинаря `claude` 2.1.332 (`idleCompaction`, `CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS`, причины `not_one_hour`, `lapsed`, `small`); подсчёт `compactMetadata.trigger` по журналам. **Вывод:** плагин сжимает сам по умолчанию; для провайдера, который сжимает сам, владелец ставит в профиле `compactOnSleep: false` (§36.2) — плагин сжатие не дублирует |
| 4 | Не оставлять тред непрочитанным после пинга без изменений | Можно: `bb.sdk.threads.markRead({ threadId })` (CLI `bb thread read <id>`). Признак «был прочитан до пинга» — `threads.get()`: `lastReadAt != null && lastReadAt >= latestAttentionAt` | SDK `ThreadsArea.markRead(args: ThreadActionArgs): Promise<ThreadReadStateResult>`; поля `lastReadAt`, `latestAttentionAt` в схеме треда |
| 5 | Окно лимита провайдера | `bb.sdk.system.usageLimits()` → запись по `providerId`: `{ status: "ok", windows: [{ label, usedPercent, resetsAt, kind?, model? }] }` либо `status` `error`/`not_installed`/`unauthenticated`/`expired`. CLI — `bb settings usage --json`. **Может ходить в сеть провайдера** — в такт сторожа не вызывается (§36.6) | SDK `SystemArea.usageLimits(): Promise<ProviderUsageResponse>`; живой вызов: окна `five-hour`, `weekly` и окно с полем `model` |
| 6 | Кэш Gemini / Antigravity (`providerId: "agy"`, плагин `provider-agy`, 05.12) | Gemini 4 использует только автоматический Implicit Prefix Caching (скидка 95%, промах 1.0× без штрафа на запись, trailing-окно ~2 050 токенов); реальный обрыв горячего кэша на бэкенде Antigravity наступает на **55–60 минутах** (0–45 мин: 80–100% warm; ≥ 55–60 мин: 0–1.6% warm), серверный кэш переживает перезапуск локального процесса `agy`. Плагин `provider-agy` (`providerId = "agy"`) **не репортит `promptCacheTtlMs`** (хотя репортит `cachedInputTokens`), поэтому `usage.compactionOfferAt` ядра BB для `agy` не срабатывает; отдельный устаревший `providerId = "acp-antigravity"` не является автоматическим алиасом — сопоставление ключей в `cacheProfiles` строго точное | Аудит `bb-plugin-provider-agy` + 619 чистых переходов телеметрии `agy` (контекст ≥ 40 тыс.). **Вывод:** `keepAlive` опирается на собственный таймер `cacheProfiles`; для `agy/gemini-4*` точка безубыточности пингов — 2.5–6 ч (`maxWarmHours: 12` убыточен), оптимум — короткий `maxWarmHours: 3` + горячее сжатие перед сном; для `agy/claude-*` и `gemini-2.5/3` пинги невыгодны (профиль не задаётся) |

## 36.1 Кого касается

1. Треды с ролью `orchestrator` или `architect` по `thread_roles.role`. Исполнители, ревьюеры, аудиторы, помощники, исследователи и треды без роли — никогда.
2. Действия (пинг, сжатие, сообщение после сброса лимита) — только у тредов, для провайдера которых есть профиль кэша (§36.2). Нет профиля — тред этого провайдера не пингуется и не сжимается никогда. **Запись `keepalive_state` при этом создаётся для каждого треда с ролью `orchestrator`/`architect`, в том числе без профиля** (`profile_key = NULL`): по ней архитектор находит координаторов своего проекта (`project_id`, §36.3), а `status` показывает «без профиля».
3. Не трогаются треды: заархивированные или удалённые (`archivedAt != null`, `deletedAt != null`), не в `idle` (`status !== "idle"`), с очередью сообщений (`queuedMessageCount > 0`).
4. В коде плагина нет имён провайдеров и моделей: провайдер и модель — непрозрачные строки из BB, сопоставляемые с ключами профиля.

## 36.2 Настройки (меняет только владелец)

Две новые настройки плагина (`bb.settings.define` в `server.ts`), обе — строки JSON, по умолчанию пустые:

**`keepAlive`** — общий выключатель и два порога окна лимита провайдера (двухступенчатая защита, решение владельца 05.12).

```json
{ "enabled": false, "limitCompactPercent": 85, "limitSkipPercent": 95 }
```

| Поле | Тип, пределы | По умолчанию | Смысл |
|---|---|---|---|
| `enabled` | boolean | `false` | Общий выключатель. `false`, пустая настройка или невалидный JSON — ноль пингов и сжатий (невалидный JSON — ещё и предупреждение `keepAlive: <причина>` в `status`) |
| `limitCompactPercent` | целое 50…99 или `null` | `85` | **Ступень 1 правила Л1 — упреждающее тёплое сжатие** (§36.4 правило 11б): `limitCompactPercent ≤ usageMax < limitSkipPercent` → пока кэш тёплый и в окне ещё есть запас, одно сжатие контекста (при `compactOnSleep !== false`) и сон `sleep_reason = "limit"`. `null` — ступень выключена (остаётся только пропуск) |
| `limitSkipPercent` | целое 50…100; при непустом `limitCompactPercent` строго `> limitCompactPercent` | `95`; при `limitCompactPercent === null` — `90` | **Ступень 2 правила Л1 — аварийный нулевой пропуск** (§36.4 правило 11а): `usageMax ≥ limitSkipPercent` → ни пинга, ни сжатия (даже `/compact` остатком окна не оплачивается), ноль запросов к провайдеру, событие `keepalive.skip` `reason: "limit"`; при `now ≥ due` — сон `sleep_reason = "limit"` без сжатия |

**Активный порог сна** — `sleepThreshold = limitCompactPercent ?? limitSkipPercent` (по умолчанию 85; при `limitCompactPercent: null` — `limitSkipPercent`, по умолчанию 90). От него считается пробуждение по Л3 (§36.4, «сброс окна»).

Разбор `keepAlive` (детерминированно, по порядку):

1. `enabled` не `true` — выключено.
2. `limitCompactPercent`: поле отсутствует — `85`; явный `null` — `null`; целое 50…99 — это значение; иначе — `85` и предупреждение `keepAlive.limitCompactPercent: <причина>` в `status`.
3. `limitSkipPercent`: поле отсутствует — зависимое умолчание (`95`, если итоговый `limitCompactPercent !== null`, иначе `90`); целое 50…100 — это значение; иначе — зависимое умолчание и предупреждение `keepAlive.limitSkipPercent: <причина>`.
4. **Отношение порогов:** если итоговый `limitCompactPercent !== null` и `limitSkipPercent ≤ limitCompactPercent` — оба поля получают умолчания владельца (`85` и `95`) и предупреждение `keepAlive.limitSkipPercent: must be > limitCompactPercent` в `status`. Невалидная пара порогов будильник не выключает и ни одну ступень не отменяет.

**`cacheProfiles`** — профили кэша по провайдерам.

```json
{
  "<провайдер>":          { "ttlMinutes": 60, "marginMinutes": 5, "minContextTokens": 100000, "maxWarmHours": 12, "compactAtTokens": 300000, "compactOnSleep": true },
  "<провайдер>/<модель>": { "ttlMinutes": 1440, "marginMinutes": 5, "minContextTokens": 100000, "maxWarmHours": 12 }
}
```

| Поле | Тип, пределы | Обязательно | Смысл |
|---|---|---|---|
| `ttlMinutes` | целое 5…1440 | да | Время жизни кэша провайдера после последнего запроса |
| `marginMinutes` | целое 1…`ttlMinutes − 1` | да | Запас: пинг/сжатие на `ttlMinutes − marginMinutes` после конца хода |
| `minContextTokens` | целое ≥ 0 | да | Ниже — ни пингов, ни сжатия (режим «мало контекста») |
| `maxWarmHours` | число 1…168 | да | Тёплый режим без единого события дольше — сжатие и сон |
| `compactAtTokens` | целое > `minContextTokens` или `null` | нет, `300000` | Правило Л2 (§36.4): контекст тёплого треда достиг этого размера — одно сжатие, тред остаётся в тёплом режиме. `null` — правило Л2 у этого профиля выключено |
| `compactOnSleep` | boolean | нет, `true` | `false` — при засыпании (правило 14 и ступень 1 правила Л1, правило 11б) плагин только перестаёт пинговать, команду сжатия не шлёт (провайдер сжимает сам или сжатие не нужно); сон по лимиту при этом сохраняется. На Л2 не влияет |

Правила разбора:

1. **Выбор профиля — для каждого треда отдельно** (уточнение архитектора 28.11): сначала точный ключ `"<providerId>/<model>"`, затем `"<providerId>"`, иначе профиля нет. `providerId` — `threads.get().providerId`; `model` — `threads.defaultExecutionOptions().model`, при `null`/ошибке — `threads.context().usage.snapshot.model`; модель не известна — только ключ провайдера. Сравнение строк точное.
2. У каждого треда свой таймер по своему профилю.
3. Невалидная запись профиля (не объект, поле вне пределов, лишний тип) пропускается целиком с предупреждением в `status` (`keepAlive.errors: ["cacheProfiles.<ключ>: <причина>"]`); остальные записи работают. Невалидный JSON всей настройки — профилей нет, предупреждение в `status`.
4. Примеры настройки `cacheProfiles` владельцем (только в документации/настройке, в коде плагина значений по умолчанию и имён провайдеров нет):
   - для часового кэша со штрафом на запись (`claude-code`): `{"claude-code": {"ttlMinutes": 60, "marginMinutes": 5, "minContextTokens": 100000, "maxWarmHours": 12, "compactAtTokens": 300000, "compactOnSleep": true}}`;
   - для implicit-кэша Gemini 4 через плагин `provider-agy` (`threads.get().providerId === "agy"`, см. §36.0 п.6): точный модельный ключ `"agy/<модель-gemini-4>": {"ttlMinutes": 45, "marginMinutes": 5, "minContextTokens": 150000, "maxWarmHours": 3, "compactOnSleep": true}` (при использовании отдельного `providerId` вроде `"acp-antigravity"` требуется отдельный ключ с точным `providerId`, т.к. автоалиасов нет; модели `agy/claude-*` и `gemini-2.5`/`gemini-3` в `cacheProfiles` не добавляются, чтобы исключить убыточные пинги; поднятие `idleProviderSessionTimeoutMinutes` с 30 до 60 имеет смысл только при включённом `keepAlive`).

**Защита (§32.3, §23).** `keepAlive` и `cacheProfiles` добавляются в список критических настроек `CRITICAL_SETTINGS` (`server.ts`). Сверх §32.3:

1. Будильник работает только по **принятой копии** обеих настроек: `plugin_meta` ключи `keepalive_accepted:keepAlive` и `keepalive_accepted:cacheProfiles`.
2. Принятая копия обновляется: (а) при первом старте ревизии 36 — текущим значением настроек (одобрение «миграция»); (б) кнопкой владельца «Оставить» в **актуальной** карточке этой настройки (п.5).
3. Смена вне меню (у этих настроек меню нет, значит любая смена) — событие `setting.changed` с `source: "outside_menu"` и карточка владельцу (п.5); **до нажатия «Оставить» будильник продолжает работать по прежней принятой копии**. «Вернуть прежнее значение» — возвращает значение настройки, принятая копия не меняется.
4. Тексты ролей уже запрещают агентам менять настройки плагинов (§23 п.4); новых строк не нужно.
5. **Карточка для `keepAlive` и `cacheProfiles` (уточнение §32.3 п.4 для длинных значений).** Заголовок `PluginInteractionRequest.title` в BB ограничен 160 символами, а уже один штатный профиль `cacheProfiles` — около 150 символов JSON, поэтому формат §32.3 п.4 «(было: …, стало: …)» в заголовке для этих настроек не применяется:
   - а) **заголовок** — короткий, без значений, не длиннее 160 символов в любой локали: ключ i18n `keepalive.settingCard.title` («⚠️ Настройка <setting> оркестратора изменена вне меню плагина — проверьте и подтвердите», `<setting>` — только имя настройки); тест проверяет длину заголовка ≤ 160 для обеих настроек и обеих локалей;
   - б) **значения** — только в `payload` и видимом теле карточки (рендерер `orchestrator-settings-alert`): `{ setting, oldValue, newValue, source: "outside_menu", revision, newValueHash }`; `oldValue`/`newValue` — полные строки JSON без усечения (тело карточки показывает их блоком кода с прокруткой);
   - в) **ревизия настройки** — `plugin_meta` ключ `keepalive_setting_rev:<setting>`: целое, увеличивается на 1 при каждом `settings.onChange` этой настройки (в том числе при возврате прежнего значения кнопкой карточки); `revision` в `payload` — значение после увеличения, `newValueHash` — SHA-256 строки `newValue`;
   - г) **ответ привязан к ревизии.** При нажатии «Оставить» или «Вернуть прежнее значение» плагин перечитывает текущую ревизию и текущее значение настройки и выполняет действие **только если** `payload.revision === keepalive_setting_rev:<setting>` **и** SHA-256 текущего значения `=== payload.newValueHash`. «Оставить» записывает в `keepalive_accepted:<setting>` именно текущее значение (равное `newValue` карточки), а не значение из `payload`;
   - д) **устаревший ответ отклоняется:** при любом несовпадении (после карточки настройку снова меняли) ни принятая копия, ни значение настройки не меняются; событие `setting.card_stale` `{ setting, cardRevision, currentRevision }`, а в ленте карточка закрывается описанием «устарела: настройку меняли после этой карточки» (`describeSubmission`). Решение владелец принимает в карточке последней правки — она создаётся на каждую смену вне меню.

## 36.3 Открытая работа (считает код, без сети и без модели)

Функция `keepAliveOpenWork(threadId, role)` читает **только SQLite плагина и кэши в памяти**; сетевых вызовов, git и вызовов модели нет.

**Координатор** (`role = orchestrator`) — открытая работа есть, если выполнено хотя бы одно:

1. есть строка `task_queue` с `coordinator_thread_id = T` и `status NOT IN ('done', 'cancelled')`;
2. есть делегирование с `coordinator_thread_id = T` и `status IN ('dispatching', 'running')`;
3. есть несданные в выкладку итоги по критериям сторожа §5.6 п.1 (а) и (б): `store.coordinatorPendingTasks(T, coordinator_watchdog_installed_at)` за вычетом задач, закрытых в кэше трекера (`trackerTaskClosed`, §5.6 «Сверка с фактом» п.1) — тот же фильтр, что у `coordinatorPass`. Функция `trackerTaskClosed` экспортируется напрямую из API сторожа `watchdog.trackerTaskClosed` (§36.11) и передаётся в зависимости `keepalive`, чтобы не дублировать кэш статусов задач трекера и сетевые запросы.

**Архитектор** (`role = architect`) — открытая работа есть, если она есть (по правилам выше) хотя бы у одного треда с ролью `orchestrator`, у которого `projectId` совпадает с `projectId` треда архитектора. `projectId` берётся из `threads.get()` и хранится в `keepalive_state.project_id` (обновляется не чаще раза в 10 минут; вызов локального сервера BB, не сеть). Запись есть у каждого координатора, в том числе без профиля кэша (§36.1 п.2), поэтому архитектор не засыпает при живой работе координатора, которого сам будильник не трогает. Координатор, у которого `project_id` ещё не прочитан, при проверке архитектора не учитывается до первого прохода, который его прочтёт.

## 36.4 Состояния и переходы

Термины для треда `T` с профилем `P`:

- `turnEnd` — `createdAt` последнего `turn/completed` в журнале `T`;
- `due = turnEnd + (P.ttlMinutes − P.marginMinutes)·60 000`;
- `cold = turnEnd + P.ttlMinutes·60 000` — после этого кэш считается остывшим; **тёплый кэш** — `now < cold`;
- `lastEventAt` — последнее «событие» треда: `max(createdAt последнего настоящего хода, created_at последнего события сводки §36.5 для T)`; при первом учёте треда — `turnEnd`;
- **настоящий ход** — запись журнала `client/turn/requested` с `createdAt` позже точки отсчёта, текст которой (`requestText`, как в `watchdog.ts`) **не** начинается с `[orchestrator:keepalive]` и которая не является записью-кандидатом собственного сжатия будильника (§36.8 п.2: пока маркеры сжатия открыты, это только записи `/compact` с упоминанием команды `compact` после `compact_pre_seq`; временного окна нет);
- **применимые окна** — окна записи `usageLimits` провайдера треда по правилу §36.6 п.3; **идентификатор окна** — `label`, а у окна с полем `model` — `label + "@" + model`;
- `usageMax` — максимум `usedPercent` применимых окон лимита провайдера треда из кэша `usageCache` (§36.6 п.3) вместе с идентификатором и `resetsAt` этого окна; кэш не `ok`, отсутствует или старше 15 минут — `usageMax` неизвестен;
- `sleepThreshold` — активный порог сна `limitCompactPercent ?? limitSkipPercent` по принятой копии `keepAlive` (§36.2; по умолчанию 85, при `limitCompactPercent: null` — `limitSkipPercent`, по умолчанию 90);
- **сброс окна** (для правила Л3) — свежий кэш (получен после `asleep_at`, не старше 15 минут, запись провайдера `ok`) и одновременно все три условия:
  1) `now ≥ sleep_resets_at`, если при засыпании `resetsAt` был известен (не был — условие опускается);
  2) окно `sleep_window` **присутствует** в свежей записи и занято строго меньше `sleepThreshold` (отсутствие окна, `usage == null` или запись не `ok` сбросом не считаются);
  3) **все остальные применимые окна** свежей записи тоже заняты строго меньше `sleepThreshold` — то есть свежий `usageMax < sleepThreshold`. Пример (по умолчанию `sleepThreshold = 85`): при засыпании `weekly` 95% (`sleep_window`) и `five-hour` 90%; позже `weekly` 10%, а `five-hour` 92% (или ровно 85%) — сброса нет, Л3 молчит; `five-hour` 84% — сброс.

```
               настоящий ход (а после сна по лимиту — ещё и Л3: сброс окна + открытая работа)
   ┌───────────────────────────────────────────────────────────────────────────┐
   ↓                                                                           │
┌──────┐  now ≥ due, работа есть, контекст ≥ min        ┌──────┐               │
│ warm │──────────────────────────────────────────────→│ пинг │── конец хода пинга → новый turnEnd ─┐
└┬──┬──┘                                                └──────┘                                     │
 │  │ ↑──────────────────────────────────────────────────────────────────────────────────────────────┘
 │  │ ↑ Л2: контекст ≥ compactAtTokens (тёплый кэш) → одно сжатие, режим не меняется
 │  │
 │  │ now ≥ due и (работы нет или now − lastEventAt ≥ maxWarmHours)        ┌────────┐
 │  └──────────────────── сжатие (если compactOnSleep) ──────────────────→│ asleep │
 │                                                                        └────────┘
 │ Л1 ступень 1: limitCompactPercent ≤ usageMax < limitSkipPercent              ↑ ↑
 ├──── сразу: одно тёплое сжатие (если compactOnSleep), причина limit ──────────┘ │
 │ Л1 ступень 2: usageMax ≥ limitSkipPercent и now ≥ due → пропуск БЕЗ сжатия      │
 └────────────────────── (ноль запросов к провайдеру), причина limit ─────────────┘
```

Решение принимает проход `keepAlivePass(nowMs)` (§36.6) по каждому треду из §36.1 в таком порядке; первое сработавшее правило завершает обработку треда на этом проходе:

1. `keepAlive.enabled !== true` (по принятой копии) → ничего, событий нет.
2. Роль не `orchestrator`/`architect` → ничего, событий нет.
3. Профиля нет → ничего, событий нет (запись `keepalive_state` с `profile_key = NULL` поддерживается для §36.3; `status` показывает «без профиля»).
4. Тред заархивирован/удалён → ничего.
5. **Пинг в полёте.** `ping_in_flight = 1` → тред на этом проходе пропускается: ни пинга, ни сжатия, ни сообщения Л3. Исключение — предохранитель от зависшего флага: если с `last_ping_at` прошло больше 10 минут **и** по свежему `threads.get()` тред в `idle` с `queuedMessageCount === 0` (ход пинга точно не идёт и не стоит в очереди), — флаг снимается (`ping_in_flight = 0`, `idle_since` сторожа не трогается), `turnEnd` перечитывается из журнала (§36.6 п.4), событие `keepalive.skip` `reason: "ping-stuck"`; обработка треда на этом проходе всё равно завершается. Сбой хода пинга (`thread.failed`) снимает флаг сразу, без ожидания 10 минут (§36.5 п.3).
6. `mode = asleep`:
   - а) в журнале после `asleep_at` есть настоящий ход → `mode = warm`, `warm_since = now`, `lastEventAt = createdAt хода`, `sleep_reason = NULL`, событие `keepalive.wake` `reason: "turn"`;
   - б) **Л3 (после сброса лимита):** `sleep_reason = 'limit'`, наступил сброс окна (все три условия термина «сброс окна»: и `sleep_window`, и все остальные применимые окна заняты строго меньше `sleepThreshold`), у треда есть открытая работа (§36.3), тред в `idle` с `queuedMessageCount === 0` и `last_limit_reset_sleep_at !== asleep_at` → одно сообщение со сводкой (§36.5, текст `keepalive.limitReset`), отправка по правилам финальной проверки и отправки п.16 (проверка `idle`/очереди/архива, неизменности `providerId`, сверка свежего `turn/completed` в журнале BB с решением, повторное чтение `keepalive_state` на `ping_in_flight === 0`, действующий режим `mode === 'asleep'` + `sleep_reason === 'limit'` и отдельный ключ дедупликации Л3 `last_limit_reset_sleep_at !== asleep_at` — независимый от `last_ping_turn_end`, чтобы сбой прежнего тёплого пинга до сна по Л1 не блокировал первую законную Л3; при любом расхождении — отмена отправки); **до `send`** одной записью в `keepalive_state` фиксируются `ping_in_flight = 1`, `last_ping_at = now` и `last_limit_reset_sleep_at = asleep_at` (при сбое `send` `ping_in_flight` сразу сбрасывается в `0`, а `last_limit_reset_sleep_at = asleep_at` остаётся, предотвращая повторную отправку Л3 для этого сна); затем при успешной отправке `mode = warm`, `warm_since = lastEventAt = now`, `sleep_reason = NULL`, события `keepalive.wake` `reason: "limit-reset"` и `keepalive.ping` `trigger: "limit-reset"`. Сброс окна без открытой работы — ничего, проверка повторяется на следующих проходах, пока тред спит с причиной `limit`;
   - в) иначе ничего (во сне — ни пингов, ни сжатия).
7. `turnEnd` не известен или `turnEnd < keepalive_installed_at` → ничего (урок 8: ход до включения будильника — прошлое; тред учитывается с первого хода, закончившегося после включения).
8. **Отсев остывших тредов до чтения снимка модели и проверка `now ≥ cold`:**
   - если `defaultExecutionOptions()` вернул `null` (и для определения модели потребовался бы запрос снимка `threads.context()`), **до запроса снимка** вычисляется `maxApplicableTtlMs` — максимум `ttlMinutes · 60 000` среди всех валидных ключей `cacheProfiles`, равных `<providerId>` либо имеющих префикс `<providerId>/`: если `now ≥ turnEnd + maxApplicableTtlMs`, тред заведомо остыл при любой модели — чтение `threads.context()` **не выполняется** (слот лимита 20 чтений §36.6 п.2 сохраняется для тёплых тредов), фиксируется `keepalive.skip` `reason: "cache-expired"` (одно на `turnEnd`);
   - после выбора профиля `P`: `now ≥ cold` → кэш уже остыл (плагин был выключен, тред был занят и т.п.): ни пинга, ни сжатия — ни по одному правилу, включая Л1 и Л2; одно событие `keepalive.skip` с `reason: "cache-expired"` на этот `turnEnd`. Уже остывший большой тред будильник не сжимает — известное ограничение §36.13.
9. Тред не в `idle` или `queuedMessageCount > 0` → ничего; если `now ≥ due` — `keepalive.skip` `reason: "thread-busy"` (одно на `turnEnd`). Проверка повторяется на следующих проходах до `cold`.
10. `usage = threads.context().usage`; `usage == null` → `keepalive.skip` `reason: "context-unknown"`; `usage.usedTokens < P.minContextTokens` → `keepalive.skip` `reason: "context-small"`, режим «мало контекста» (ни пингов, ни сжатия — ни по одному правилу) — оба по одному разу на `turnEnd`.
11. **Л1 (окно лимита провайдера, двухступенчатая защита — решение владельца 05.12).** `usageMax` неизвестен → правило не срабатывает, дальше правило 12. Иначе по принятой копии `keepAlive` (§36.2):
    - а) **Ступень 2 — аварийный нулевой пропуск:** `usageMax ≥ limitSkipPercent` (по умолчанию 95; при `limitCompactPercent: null` — 90) → на этом проходе **ни одного платного действия**: `threads.send` и `threads.compact` не вызываются — ни пинга (правило 16), ни упреждающего сжатия (11б), ни сжатия по Л2 (правило 12), ни сжатия при сне (правило 14); остаток окна впритык к потолку квоты не тратится даже на `/compact`. Пропуск записывается событием `keepalive.skip` `reason: "limit"` с `usedPercent` и `window` (одно на `turnEnd`, ключ `last_skip_key`). Открытая работа на пропуск не влияет. Дальше:
      - `now < due` → тред остаётся `warm`; если к следующему проходу окно опустится ниже `limitSkipPercent` — действуют ступень 1 и обычные правила 12–16;
      - `now ≥ due` (пинг пропущен) → `mode = asleep`, `asleep_at = now`, `sleep_reason = 'limit'`, `sleep_window` — идентификатор окна `usageMax`, `sleep_resets_at = resetsAt | NULL`, событие `keepalive.sleep` `reason: "limit"`, `stage: "skip"` с `usedPercent`, `window`, `compactRequested: false`. Дальше — тишина до настоящего хода или до Л3 (правило 6б); сжатия перед сном нет — кэш просто остывает.
    - б) **Ступень 1 — упреждающее тёплое сжатие:** `limitCompactPercent !== null` и `limitCompactPercent ≤ usageMax < limitSkipPercent` (по умолчанию `85 ≤ usageMax < 95`) → **сразу, не дожидаясь `due`** (кэш тёплый — правило 8, контекст не меньше `minContextTokens` — правило 10, тред `idle` без очереди — правило 9; открытая работа на решение не влияет):
      - если `P.compactOnSleep !== false` и `last_compact_turn_end ≠ turnEnd` — одно `threads.compact({ threadId })` (§36.8), `last_compact_turn_end = turnEnd`, событие `keepalive.compact` `reason: "limit"` с `contextTokens`, `usedPercent`, `window`; затем `mode = asleep`, `asleep_at = now`, `sleep_reason = 'limit'`, `sleep_window` — идентификатор окна `usageMax`, `sleep_resets_at = resetsAt | NULL`, событие `keepalive.sleep` `reason: "limit"`, `stage: "compact"`, `compactRequested: true` — запрос сжатия поставлен в очередь; факт сжатия фиксирует только `keepalive.compact` `outcome: "confirmed"` после положительного закрытия (§36.8 п.3); при ошибке вызова `compact` — `compactRequested: false`, §36.8 п.5;
      - если `P.compactOnSleep === false` (или на этот `turnEnd` сжатие уже выполнялось) — команда сжатия **не** шлётся, ноль запросов к провайдеру; сон по лимиту сохраняется: те же записи `mode = asleep`, `sleep_reason = 'limit'`, `sleep_window`, `sleep_resets_at` и событие `keepalive.sleep` `reason: "limit"`, `stage: "compact"`, `compactRequested: false`.
      Смысл ступени (требование владельца): не ждать упора окна в потолок — за 5 часов до сброса окна большой контекст (300–600 тыс. токенов) остынет несжатым и потребует дорогого холодного перечитывания; пока в окне есть запас (по умолчанию 5–15%), одно сжатие на тёплом кэше дешевле. Пинг после ступени 1 не отправляется: тред спит до настоящего хода или Л3.
    Ступени не пересекаются и проверяются по порядку а → б; при `usageMax < sleepThreshold` правило 11 не срабатывает, дальше правило 12.
12. **Л2 (размер):** `P.compactAtTokens != null`, `usage.usedTokens ≥ P.compactAtTokens` и `last_compact_turn_end ≠ turnEnd` → одно сжатие сейчас (`due` не ждётся; §36.8), `last_compact_turn_end = turnEnd`, событие `keepalive.compact` `reason: "size"` с `contextTokens`; `mode` остаётся `warm`, `turnEnd` и `lastEventAt` не меняются — дальше обычные правила (пинг на `due`, если контекст после сжатия не ниже `minContextTokens`). Не больше одного сжатия по Л2 на `turnEnd`, даже если `threads.context` ещё отдаёт размер до сжатия.
13. `now < due` → ничего.
14. Нет открытой работы (§36.3) **или** `now − lastEventAt ≥ P.maxWarmHours·3 600 000` → **сон**: если `P.compactOnSleep !== false` — `threads.compact({ threadId })` (§36.8), событие `keepalive.compact` с `reason: "no-open-work" | "max-warm"`; затем `mode = asleep`, `asleep_at = now`, `sleep_reason = reason`, событие `keepalive.sleep` (с тем же `reason`, полем `compactRequested: true|false` — `true` только если вызов `threads.compact` поставил запрос без исключения; результат сжатия — отдельным `keepalive.compact` `outcome: "confirmed" | "failed"`, §36.8).
15. `last_ping_turn_end = turnEnd` → ничего (на этот `turnEnd` пинг уже отправлялся — в том числе неудачно).
16. Иначе — **пинг** (§36.5):
    - а) **финальная проверка перед отправкой (единый шов для правила 16 и Л3 п.6б):**
      1) повторно вызывается `threads.get()`: тред должен быть не удалён, не в архиве, `status === "idle"`, `queuedMessageCount === 0`, **а `latest.providerId === initial.providerId`** (при смене `providerId` отправка отменяется без записи `ping_in_flight`/`last_ping_turn_end`, профиль перевыбирается на следующем проходе);
      2) сверка с журналом BB: читается свежий `turn/completed` (`threads.events.list({ threadId, order: "desc", types: ["turn/completed"], limit: "1" })`, с учётом подтверждённого собственного сжатия §36.8) — если появился более новый настоящий ход (`createdAt` отличается от `turnEnd`, по которому принято решение), отправка отменяется (новый `turn_end_at` обработает `onThreadIdle`/следующий проход);
      3) повторно читается строка `keepalive_state` из SQLite: проверяется `ping_in_flight === 0`, действующий режим (`mode === "warm"` для тёплого пинга; `mode === "asleep"` и `sleep_reason === "limit"` для Л3) и соответствующий ключ дедупликации (`last_ping_turn_end !== turnEnd` для тёплого пинга; `last_limit_reset_sleep_at !== asleep_at` для Л3) — при любом расхождении отправка отменяется;
    - б) **до вызова `send`** одной записью в `keepalive_state`: `ping_in_flight = 1`, `last_ping_at = now`, `last_ping_turn_end = turnEnd` (для тёплого пинга; для Л3 — `last_limit_reset_sleep_at = asleep_at`), `was_read`, `ping_changed`;
    - в) отправка — тем же швом, что у памятки §16.5 (`compactionReminders` в `watchdog.ts`): `deps.threads.send({ threadId, mode: "queue-if-active", input: [{ type: "text", text, mentions: [] }] })`, где `deps.threads.send` — `bb.sdk.threads.send` из `server.ts`. Текст целиком собирает `keepalive.ts` и начинается с `[orchestrator:keepalive]`; функции уведомлений плагина, добавляющие свой префикс `[orchestrator]`, не используются;
    - г) успех — событие `keepalive.ping` `outcome: "sent"` с `trigger: "warm"`, `summaryLines`, `changed`, `contextTokens`, `profileKey`, `usedPercent|null`;
    - д) **сбой `send`** (исключение) — сразу `ping_in_flight = 0` (якорь простоя `idle_since` сторожа больше не заморожен), событие `keepalive.ping` `outcome: "failed"` с `error`; `last_ping_turn_end` остаётся равным `turnEnd`, поэтому повторной отправки на этот `turnEnd` нет (правило 15): `send` мог доставить сообщение и бросить исключение на ответе — повтор дал бы двойной пинг. Курсоры сводки (§36.5) не сдвигаются — строки попадут в следующий пинг.

Защита от двойного пинга двойная: пока ход пинга не обработан `keepalive.onThreadIdle`, тред пропускается по правилу 5; и даже после снятия флага старый `turnEnd` закрыт правилом 15 до записи нового `turnEnd` из журнала.

Следствия:

- Следующий пинг считается от `turnEnd` хода самого пинга, то есть через `ttlMinutes − marginMinutes` после **конца хода пинга**.
- Пинг не продлевает `lastEventAt`: только настоящие ходы, события сводки и сообщение Л3. Поэтому `maxWarmHours` истекает и при регулярных пингах.
- Ход владельца в тёплом режиме просто даёт новый `turnEnd`; режим не меняется.
- Сон по лимиту (Л1) снимается настоящим ходом или правилом Л3; после пробуждения настоящим ходом при всё ещё высоком окне Л1 снова сработает на новый `turnEnd`: при `usageMax ≥ limitSkipPercent` — пропуск (одно `keepalive.skip` на `turnEnd`), при `limitCompactPercent ≤ usageMax < limitSkipPercent` — не больше одного сжатия на `turnEnd` (`last_compact_turn_end`) и сон; если после прошлого сжатия контекст меньше `minContextTokens`, правило 10 останавливает обработку раньше Л1.
- Ступень 2 Л1 никогда не тратит запрос к провайдеру: ни пинга, ни сжатия. Ступень 1 тратит не больше одного запроса `/compact` на `turnEnd` и только при `compactOnSleep !== false`.
- Тред вне ролей §36.1, сменивший роль, удаляется из `keepalive_state` на следующем проходе.

## 36.5 Пинг и сводка

**Сводка** собирается чистой функцией `buildKeepAliveSummary(store, threadId, role, cursors)` по таблицам `events` (§18.5) и `task_transitions` плагина и `coordinator_watchdog_state`. `cursors = { summaryEventId, summaryTransitionId, lastPingAt }` из `keepalive_state`. Функция не вызывает ни SDK, ни CLI, ни сеть.

Источники и курсоры:

- строки `events` с `id > keepalive_state.summary_event_id`;
- строки `task_transitions` с `id > keepalive_state.summary_transition_id` (курсор по `task_transitions.id`, AUTOINCREMENT; колонки таблицы — `from_status`/`to_status` в `store.ts`).

| Строка сводки | Источник | Отбор для координатора T |
|---|---|---|
| итог выкладки | `events.kind`: `release.published`, `release.rejected`, `release.failed`, `pr.merged`, `pr.closed` | `payload.coordinatorThreadId = T` |
| завершённая раздача | `events.kind`: `delegation.done` | `payload.coordinatorThreadId = T` |
| упавшая раздача | `events.kind`: `delegation.failed`, `delegation.stalled` | `payload.coordinatorThreadId = T` |
| превышение лимита кругов / блокировка | `events.kind = 'task.blocked'` и строки `task_transitions` с `to_status = 'blocked'` | `payload.taskKey` или `task_transitions.task_key` есть в `task_queue` с `coordinator_thread_id = T` |
| координатор простаивает при открытой работе | `coordinator_watchdog_state` | только для архитектора: у координатора его проекта `last_nudge_at` или `escalated_at` позже `keepalive_state.last_ping_at` архитектора (при первом пинге — позже `keepalive_installed_at`) |

Для архитектора — объединение строк всех координаторов его проекта (§36.3) с пометкой `@thread:<id>` координатора.

**Эмиссия события `task.blocked`:** при переходе задачи в статус `blocked` (превышение лимита кругов ревью, проверок, релизов в `workgraph.ts` / матрице переходов) код плагина обязан записывать событие `task.blocked` через `store.recordTaskEvent("task.blocked", { task: task.key, taskKey: task.key, coordinatorThreadId: task.coordinator_thread_id, project: task.project, reason })`. Для независимости от порядка наката `buildKeepAliveSummary` читает оба источника; **одна задача — одна строка «блокировка»**: событие `task.blocked` и переход `to_status = 'blocked'` той же задачи в одном окне сводки сливаются в одну строку (причина — из события, если оно есть, иначе `task_transitions.reason`).

Формат (каталог i18n `src/i18n/ru.ts` / `en.ts`, §18.1; ключи `keepalive.ping`, `keepalive.limitReset`, `keepalive.noChanges`, `keepalive.line.*`):

```text
[orchestrator:keepalive] Проверка кэша. Изменения с прошлой проверки:
- PLUG-12: выкладка опубликована (a1b2c3d)
- PLUG-14: раздача упала (stalled)
- PLUG-15: лимит кругов ревью превышен (3)
Если изменений нет — ответь одним словом «ок» и не вызывай инструменты. Если есть — продолжай работу как обычно.
```

Без изменений вторая строка — `изменений нет`. Не больше 20 строк изменений, остальное — `… и ещё N`.

Сообщение правила Л3 (`keepalive.limitReset`) — та же сводка с другим заголовком и концовкой:

```text
[orchestrator:keepalive] Окно лимита провайдера сбросилось. Изменения с прошлой проверки:
- …
Продолжай открытую работу.
```

**Курсоры.** Сводка собирается на шаге 16б/6б (до `send`) вместе с `max(events.id)` и `max(task_transitions.id)` на момент сборки. После **успешной** отправки `summary_event_id` и `summary_transition_id` получают эти значения; при сбое `send` курсоры не сдвигаются. При первом учёте треда (и после каждого включения будильника) `summary_event_id = max(events.id)`, `summary_transition_id = max(task_transitions.id)` — накопленная история в сводку не попадает (урок 8).

**Пинг ходом владельца не считается** (всё ниже относится и к сообщению Л3):

1. Префикс `[orchestrator:keepalive]` добавляется в `COORD_SYS_PREFIXES` (`watchdog.ts`) — пинг не обновляет `last_activity_at`, не сбрасывает `nudge_count` и не закрывает эпоху (`idle_since`) сторожа §5.6. (Без этого префикс не совпадает с `[orchestrator]` из-за двоеточия.)
2. **Защита отсчёта простоя сторожа:** пинг не сбивает зафиксированное время простоя `idle_since`:
   - в `onThreadActive` сторожа (`watchdog.ts`): пропуск сброса `idle_since: null`, если для треда координатора взведён флаг `ping_in_flight` (`store.keepAlivePingInFlight(thread.id)`);
   - в активной ветке прохода координатора `coordinatorPass` (`watchdog.ts`): пропуск сброса `idle_since: null` при взведённом `ping_in_flight`;
   - в `onThreadIdle` сторожа (`watchdog.ts`): не сбрасывать и не переставлять `idle_since: now()`, если `ping_in_flight = 1`. Существующий `idle_since` сохраняется неизменным.
3. **Флаг `ping_in_flight` — порядок взвода и снятия:**
   - взвод — §36.4 правило 16б: до `send`, одной записью с `last_ping_at` и `last_ping_turn_end`;
   - сбой `send` — снятие сразу (§36.4 правило 16д);
   - конец хода пинга, жизненное событие `thread.idle` — порядок в очереди `enqueue` строго детерминирован: (а) первым `watchdog.onThreadIdle(thread)` — видит `ping_in_flight = 1` и не трогает `idle_since`; (б) вторым `keepalive.onThreadIdle(thread)` — записывает `turn_end_at` по последнему `turn/completed` (это конец хода пинга; `last_ping_turn_end` уже записан при отправке и не меняется), при `ping_changed = 0` и `was_read = 1` вызывает `markRead`, и последним действием снимает `ping_in_flight = 0`;
   - сбой хода пинга, жизненное событие `thread.failed` — `keepalive.onThreadFailed(thread)` в `enqueue` снимает `ping_in_flight = 0` (без изменения `idle_since`) и, если `compact_requested_at != null`, закрывает собственное сжатие отрицательно (§36.8 п.4в);
   - зависший флаг — предохранитель §36.4 правило 5 (больше 10 минут с `last_ping_at` **и** тред в `idle` без очереди).
4. Счётчики напоминаний §5.6 и шкала эскалации пингом не трогаются.

**Непрочитанность.** Перед пингом в `keepalive_state.was_read` сохраняется `lastReadAt != null && lastReadAt >= latestAttentionAt`, в `ping_changed` — есть ли строки сводки. После конца хода пинга, если сводка была «изменений нет» и `was_read = 1`, — `threads.markRead({ threadId })`. С изменениями, после сообщения Л3 или если тред и до пинга был непрочитанным — отметку не трогать.

## 36.6 Проход, частота и сеть

1. `keepAlivePass(nowMs)` вызывается 60-секундным таймером `reconcileTimer` (`server.ts`) внутри `beat`/`enqueue`. Он использует только SQLite, кэши в памяти и локальные вызовы сервера BB (`threads.get`, `threads.context`, `threads.defaultExecutionOptions`, `threads.events.list`, `threads.send`, `threads.compact`, `threads.markRead`). `git`, трекер и `system.usageLimits` в нём запрещены.
2. На один проход — не больше 20 вызовов `threads.context`. Контекст читается только у тредов, дошедших до правила 10 §36.4 (тёплый кэш, `idle`, без очереди) — им нужен размер для Л1, Л2 и пинга. Заведомо остывшие треды, у которых истекли TTL всех применимых профилей их провайдера (§36.4 правило 8), отсеиваются **до** чтения снимка модели через `threads.context` и не расходуют бюджет 20 чтений. Не уместившиеся в 20 — на следующем проходе, первыми те, у кого `context_checked_at` (время фактического чтения) старше. Прочитанный размер сохраняется в `keepalive_state.context_tokens` для `status`.
3. **Окно лимита** — кэш `usageCache` в памяти, который заполняет отдельный проход `keepAliveUsageRefresh` вне `enqueue` (single-flight, таймаут 15 с), не чаще раза в 5 минут и только пока `keepAlive.enabled = true` и есть хотя бы один тред с профилем (в том числе спящий с причиной `limit` — ему кэш нужен для Л3). Применимые окна записи провайдера `providerId`: окна без поля `model` и окна, у которых `model` (без учёта регистра) входит подстрокой в модель треда. `usageMax` — максимум `usedPercent` применимых окон вместе с `label` и `resetsAt` этого окна. Запись не `ok`, отсутствует или кэш старше 15 минут — значение «неизвестно»: Л1 и Л3 не срабатывают, пинг разрешён, в событии `usedPercent: null`.
4. `turnEnd` обновляется: (а) на жизненном событии `thread.idle` для тредов §36.1 (обработчик в `enqueue`, одно чтение `events.list desc types=[turn/completed] limit=1`); (б) в проходе для тредов без записи `keepalive_state` и после снятия зависшего флага предохранителем (§36.4 правило 5).
5. Будильник выключен (`enabled = false`) — проход завершается на шаге 1, `keepAliveUsageRefresh` не запускается.

## 36.7 Урок 8: отсчёт с момента включения

Как в §5.6: `plugin_meta` ключи `keepalive_installed_at` и `keepalive_enabled_last`. На каждом проходе: принятая копия `enabled = false` → `keepalive_enabled_last = 'false'`; `true` при `enabled_last ≠ 'true'` → `INSERT OR REPLACE keepalive_installed_at = now`, `keepalive_enabled_last = 'true'`, `DELETE FROM keepalive_state` (сброс курсоров и режимов — состояние до выключения не продолжается). Следствия: ходы, закончившиеся до `keepalive_installed_at`, не дают ни пинга, ни сжатия (§36.4 правило 7); события и переходы задач до включения не попадают в сводку (§36.5, курсоры).

## 36.8 Сжатие будильником и памятка §16.5

Сжатие будильником (§36.4 правила 11б — ступень 1 Л1, 12 — Л2, 14 — сон; ступень 2 Л1 не сжимает никогда) не должно будить тред. `threads.compact` **асинхронен**: он только ставит в очередь структурированный ход `/compact` и возвращает `{ ok: true }`; результат виден только в журнале. Источник — расширенная справка жизненного цикла треда `bb guide thread-lifecycle` (BB 0.50.1): «`thread compact` enqueues the same structured /compact turn used by the composer. Follow the thread timeline for the eventual compaction result»; краткая `bb thread compact --help` говорит только «Request compaction of an idle or errored thread's context». Наблюдаемое подтверждение — записи журнала, разобранные ниже.

**Проверено фактом по журналу BB (05.12):** запрос сжатия — запись `client/turn/requested` (область `thread`) с собственным `requestId`, `input[0].text === "/compact"` и упоминанием `resource: { kind: "command", name: "compact", origin: "builtin" }`; поле `initiator` при этом `"user"` (по нему запрос сжатия от хода владельца не отличить). Связь запроса с ходом задаёт BB явно: в начале хода пишется `turn/input/accepted` с областью `turn` (`scope.turnId`) и полем `clientRequestId`, равным `requestId` принятого запроса (схема SDK 0.6.132: `clientRequestId: string`, `scope: { kind: "turn", turnId }`; живой журнал: `client/turn/requested requestId = R` → `turn/started` хода `X` → `turn/input/accepted { clientRequestId: R }` хода `X` → `thread/compacted` хода `X` → `turn/completed` хода `X` со `status: "completed"`). Итог хода — `turn/completed` того же `turnId` со `status: "completed" | "failed" | "interrupted"`; подтверждение сжатия — `thread/compacted` и/или `item/completed` с `item.type = "contextCompaction"` в области того же хода (`scope.turnId`). Порядок записей в журнале связью **не** считается: соседний ход владельца, автоматическое сжатие провайдера или чужая команда `/compact` могут оказаться «первыми после» запроса будильника.

1. **Запрос.** Перед `threads.compact` будильник фиксирует вершину журнала `compact_pre_seq` (`threads.events.list({ threadId, order: "desc", limit: "1" })` → `events[0]?.seq ?? 0`) и записывает `plugin_meta` `keepalive_compact:<threadId> = now`, `keepalive_state.compact_requested_at = now`, `compact_pre_seq = String(preSeq)`, `compact_request_id = NULL`, `compact_turn_id = NULL`.
2. **Привязка только по идентификаторам.** При обработке `onThreadIdle`/`onThreadFailed` и на проходе (пока `compact_requested_at != null`) журнал после `compact_pre_seq` читается **постранично** (`afterSeq`, обход страниц до исчерпания — не одна страница `limit = 10`):
   - **кандидат в собственный запрос** — запись `client/turn/requested` после `compact_pre_seq` с `input[0].text === "/compact"` и упоминанием `kind: "command"`, `name: "compact"`. Ровно один кандидат во всём прочитанном диапазоне → его `requestId` записывается в `compact_request_id`. Два и больше (например, владелец сам набрал `/compact` рядом с будильником) → связь не доказана: `compact_request_id = NULL`, `compact_turn_id = NULL` (если уже были записаны — сбрасываются), положительного закрытия не будет; маркеры остаются до отрицательного закрытия (п.4, на практике — таймаут). Ни одного кандидата → `compact_request_id` остаётся `NULL`; отсутствие запроса — не подтверждение;
   - **ход сжатия** — только ход из `turn/input/accepted`, у которого `clientRequestId === compact_request_id`: его `scope.turnId` → `compact_turn_id`. «Первый `turn/started` после запроса» ходом сжатия не считается; пока такой записи нет, `compact_turn_id = NULL`. Запрос владельца рядом с `/compact` привязку не меняет: его `turn/input/accepted` несёт другой `clientRequestId`;
   - **классификация настоящих ходов** без временного окна: пока маркеры открыты, настоящим ходом не считаются только записи-кандидаты `/compact` (по форме выше); **любой другой** `client/turn/requested` после `compact_pre_seq` (ход владельца, `tell`, уведомление), в том числе пришедший до закрытия сжатия, — настоящий ход. После закрытия маркеров (п.3–5) любая новая запись, включая `/compact` владельца, — настоящий ход.
3. **Положительное закрытие — только по явной связи:** подтверждение сжатия (`thread/compacted` или `item/completed` с `item.type = "contextCompaction"`) с `scope.turnId === compact_turn_id`, где `compact_turn_id` получен из `turn/input/accepted.clientRequestId === compact_request_id` (п.2). Не являются подтверждением: подтверждение в другом ходе (автоматическое сжатие провайдера в ходе владельца, чужой `/compact`), подтверждение с областью `thread` без `turnId`, «первое подтверждение после `compact_pre_seq`», подтверждение при `compact_turn_id = NULL`. Такие события маркеры не трогают. При положительном закрытии маркеры `compact_requested_at`, `compact_pre_seq`, `compact_request_id`, `compact_turn_id` очищаются (`NULL`), событие `keepalive.compact` `outcome: "confirmed"` — **только оно** фиксирует факт сжатия. Сохраняются `turn_end_at` и `last_event_at` последнего **настоящего** хода — собственный запрос и ход сжатия и прежние запросы до `compact_pre_seq` не сдвигают `turn_end_at` (поэтому `last_compact_turn_end` гарантированно защищает от повторного Л2 даже в длинном журнале).
4. **Отрицательное закрытие** — первое из событий, при котором положительного закрытия (п.3) нет:
   - а) `turn/completed` хода `compact_turn_id` со `status: "failed"` или `"interrupted"` → `error: "turn-failed" | "turn-interrupted"`;
   - б) `turn/completed` хода `compact_turn_id` со `status: "completed"`, но без подтверждения с `scope.turnId === compact_turn_id` → `error: "not-confirmed"`;
   - в) жизненное событие `thread.failed` при `compact_requested_at != null` (`keepalive.onThreadFailed`) → `error: "thread-failed"`;
   - г) запрос отклонён: `client/turn/rejected` с `requestId === compact_request_id` → `error: "rejected"` (отклонение другого запроса сжатие не закрывает);
   - д) **таймаут:** прошло 15 минут с `compact_requested_at`, а положительного закрытия и итогов а)–г) нет — в том числе когда запрос `/compact` не найден, кандидатов больше одного, `clientRequestId` ни у одного хода не совпал или подтверждения были только чужие → `error: "timeout"`.
   Действия при отрицательном закрытии: событие `keepalive.compact` `outcome: "failed"` с `error` и `reason` исходного сжатия; все четыре маркера очищаются (`NULL`) — окно собственного сжатия закрыто, и **следующий настоящий ход владельца будит спящий тред** по правилу 6а; запрос и ход сжатия настоящим ходом не считаются и `turn_end_at` не сдвигают. Повтора сжатия нет: сон остаётся сном (`keepalive.sleep` уже записан, кэш остывает), для Л2 и ступени 1 Л1 сохраняется `last_compact_turn_end = turnEnd`.
5. **Ошибка самого вызова `threads.compact`** (исключение, тред не `idle`/`error`): то же, что отрицательное закрытие (`error` — текст исключения): маркеры немедленно очищаются, при сне (правило 14 или ступень 1 Л1) тред всё равно переходит в `asleep` (`compactRequested: false`), при Л2 и ступени 1 Л1 `last_compact_turn_end` сохраняется равным `turnEnd`.
6. Проход памятки после сжатия (`compactionReminders`, §16.5) пропускает событие сжатия с `createdAt ≥ keepalive_compact:<threadId>` и в пределах 10 минут от него: записывает `compact-reminded:<threadId>` на это событие и сообщения не шлёт.
7. Правило §3 и путь хендоффа тред получит со следующим настоящим ходом через инструкцию роли (§13.3).

## 36.9 Хранение (миграция — чистый статический SQL)

```sql
CREATE TABLE IF NOT EXISTS keepalive_state (
  thread_id TEXT PRIMARY KEY,
  role TEXT NOT NULL,
  project_id TEXT,
  project_checked_at INTEGER,
  profile_key TEXT,
  mode TEXT NOT NULL DEFAULT 'warm' CHECK (mode IN ('warm', 'asleep')),
  sleep_reason TEXT CHECK (sleep_reason IS NULL OR sleep_reason IN ('no-open-work', 'max-warm', 'limit')),
  sleep_window TEXT,
  sleep_resets_at INTEGER,
  turn_end_at INTEGER,
  last_event_at INTEGER,
  warm_since INTEGER,
  last_ping_at INTEGER,
  last_ping_turn_end INTEGER,
  last_limit_reset_sleep_at INTEGER,
  ping_in_flight INTEGER NOT NULL DEFAULT 0,
  was_read INTEGER,
  ping_changed INTEGER,
  asleep_at INTEGER,
  compact_requested_at INTEGER,
  compact_pre_seq TEXT,
  compact_request_id TEXT,
  compact_turn_id TEXT,
  last_compact_turn_end INTEGER,
  context_tokens INTEGER,
  context_checked_at INTEGER,
  summary_event_id INTEGER NOT NULL DEFAULT 0,
  summary_transition_id INTEGER NOT NULL DEFAULT 0,
  journal_seq TEXT,
  last_skip_key TEXT,
  updated_at INTEGER NOT NULL
);
```

- `last_ping_turn_end` — `turnEnd`, по которому отправлен последний тёплый пинг (пишется до `send`, §36.4 правило 16б); `last_limit_reset_sleep_at` — `asleep_at` сна по лимиту, для которого уже отправлялось сообщение Л3 (пишется до `send`, §36.4 правило 6б, независимо от `last_ping_turn_end`); `last_compact_turn_end` — `turnEnd` последнего сжатия по Л2 или по ступени 1 Л1 (не больше одного такого сжатия на `turnEnd`); `compact_pre_seq` — позиция журнала до `threads.compact`; `compact_request_id` — `requestId` записи `/compact` собственного сжатия; `compact_turn_id` — `turnId` хода сжатия. Все четыре маркера сжатия (`compact_requested_at`, `compact_pre_seq`, `compact_request_id`, `compact_turn_id`) очищаются вместе при положительном или отрицательном закрытии сжатия и при ошибке вызова `compact` (§36.8 п.3–5).
- `summary_event_id` — курсор сводки по `events.id`; `summary_transition_id` — курсор сводки по `task_transitions.id` (§36.5).
- `sleep_reason`, `sleep_window`, `sleep_resets_at` — причина сна, идентификатор окна лимита (`label` или `label@model`) и время его сброса (Л3; сброс требует, чтобы и это окно, и все остальные применимые окна были строго ниже `sleepThreshold`, §36.4). `sleep_reason = 'limit'` ставят обе ступени Л1 (§36.4 правило 11).
- `last_skip_key` — `"<reason>:<turn_end_at>"`: одно событие `keepalive.skip` на причину и `turnEnd`.
- `journal_seq` — курсор чтения журнала для поиска настоящего хода во сне.
- `plugin_meta`: `keepalive_installed_at`, `keepalive_enabled_last`, `keepalive_accepted:keepAlive`, `keepalive_accepted:cacheProfiles`, `keepalive_setting_rev:keepAlive`, `keepalive_setting_rev:cacheProfiles` (ревизии настроек для карточки §36.2 п.5), `keepalive_compact:<threadId>`.

## 36.10 Наблюдаемость

1. **События** в `events` (§18.5), новые виды в `EVENT_KINDS` (`src/events.ts`), полезная нагрузка — общие поля `{ version: 1, event, at, coordinatorThreadId: <тред>, project }` плюс:

| Вид | Поля |
|---|---|
| `keepalive.ping` | `threadId`, `role`, `trigger` (`warm`\|`limit-reset`), `outcome` (`sent`\|`failed`), `error?`, `profileKey`, `contextTokens`, `changed`, `summaryLines`, `usedPercent` |
| `keepalive.compact` | `threadId`, `reason` (`no-open-work`\|`max-warm`\|`size`\|`limit`), `contextTokens`, `usedPercent?`, `window?` (для `limit`), `outcome` (`requested`\|`confirmed`\|`failed`; `confirmed` — только после положительного закрытия по связи `turn/input/accepted.clientRequestId === compact_request_id`, §36.8 п.3), `error?` (`turn-failed`\|`turn-interrupted`\|`not-confirmed`\|`thread-failed`\|`rejected`\|`timeout`\|текст исключения `compact`) |
| `keepalive.sleep` | `threadId`, `reason` (`no-open-work`\|`max-warm`\|`limit`), `compactRequested` (запрос сжатия поставлен; это **не** факт сжатия — факт только в `keepalive.compact` `outcome: "confirmed"`), `usedPercent?`, `window?`, `stage?` (`compact`\|`skip` — ступень Л1 для `limit`) |
| `keepalive.wake` | `threadId`, `reason` (`turn`\|`limit-reset`), `turnSeq?` |
| `keepalive.skip` | `threadId`, `reason` (`cache-expired`\|`thread-busy`\|`context-unknown`\|`context-small`\|`ping-stuck`\|`limit`), `usedPercent?`, `window?` (для `limit`) |
| `setting.card_stale` | `setting` (`keepAlive`\|`cacheProfiles`), `cardRevision`, `currentRevision`, `action` (`keep`\|`revert`) — ответ на устаревшую карточку отклонён (§36.2 п.5) |

2. **`bb orchestrator status`**: в JSON `statusReport` — блок `keepAlive: { enabled, limitCompactPercent, limitSkipPercent, errors, threads: [{ threadId, role, profileKey, mode, sleepReason, warmUntil, asleepAt, lastPingAt, contextTokens }] }`, где `warmUntil = turn_end_at + ttlMinutes`, а пороги — итоговые значения после разбора §36.2 (с зависимым умолчанием). В тексте по каждому треду одна строка: «тёплый до HH:MM» / «спит с HH:MM» / «спит до сброса лимита с HH:MM» / «мало контекста» / «без профиля». Без чтения журнала и без вызовов SDK — только `keepalive_state` и принятые настройки.

## 36.11 Где код

| Место | Что |
|---|---|
| `src/keepalive.ts` (новый) | разбор настроек, выбор профиля, `keepAliveOpenWork` (с использованием экспортированного `deps.trackerTaskClosed`), `buildKeepAliveSummary` (по `events` и `task_transitions`), `keepAlivePass` (правила §36.4, включая обе ступени Л1, Л2 и Л3), разбор порогов `limitCompactPercent`/`limitSkipPercent` с зависимым умолчанием и проверкой отношения (§36.2), `keepAliveUsageRefresh`, обработчики `onThreadIdle` и `onThreadFailed` будильника (включая положительное закрытие собственного сжатия только по связи `turn/input/accepted.clientRequestId === compact_request_id` → `compact_turn_id`, отрицательное закрытие и таймаут 15 минут, §36.8); отправка пинга и сообщения Л3 швом `deps.threads.send` с текстом, собранным целиком в `keepalive.ts` (как `compactionReminders` в `watchdog.ts`); свой интерфейс швов SDK (`send`, `context`, `compact`, `markRead`, `defaultExecutionOptions`, `usageLimits`) и DTO треда с полями `providerId`, `projectId`, `status`, `archivedAt`, `deletedAt`, `queuedMessageCount`, `lastReadAt`, `latestAttentionAt` (в `WatchdogThreadDto` последних трёх и `providerId` нет — сторож не расширяется) |
| `src/store.ts` | миграция `keepalive_state` (включая `last_limit_reset_sleep_at`, `compact_pre_seq`, `compact_request_id`, `compact_turn_id`), запросы состояния, методы `keepAliveGet`, `keepAliveUpsert`, `keepAlivePingInFlight`, выборка событий сводки из `events` (`id > summary_event_id`) и переходов `task_transitions` (`id > summary_transition_id`, `to_status = 'blocked'`) |
| `src/events.ts` | виды `keepalive.*` и `setting.card_stale` в `EVENT_KINDS` |
| `src/workgraph.ts` | запись события `task.blocked` через `store.recordTaskEvent('task.blocked', { task, taskKey, coordinatorThreadId, project, reason })` при переходе задачи в статус `blocked` (превышение лимитов кругов) |
| `src/watchdog.ts` | префикс в `COORD_SYS_PREFIXES`; экспорт `trackerTaskClosed` из `createWatchdog` / `Watchdog` API для переиспользования кэша статусов задач трекера; пропуск сброса `idle_since: null` при `ping_in_flight = 1` в `onThreadActive` и в активной ветке `coordinatorPass`; пропуск перестановки `idle_since` в `onThreadIdle` при `ping_in_flight = 1`; пропуск памятки §36.8 в `compactionReminders` |
| `server.ts` | настройки `keepAlive`, `cacheProfiles`; `CRITICAL_SETTINGS`; принятая копия; карточка §36.2 п.5 для этих двух настроек (короткий заголовок без значений, значения в `payload`, ревизия `keepalive_setting_rev:<setting>` и `newValueHash`, отказ устаревшего ответа) — формат карточки остальных критических настроек §32.3 не меняется; передача `watchdog.trackerTaskClosed` в зависимости `keepalive`; швы SDK (`threads.send`, `context`, `compact`, `markRead`, `defaultExecutionOptions`, `system.usageLimits`); детерминированный порядок вызовов в `thread.idle`: `watchdog.onThreadIdle` перед `keepalive.onThreadIdle`; `keepalive.onThreadFailed` на `thread.failed`; вызов из `reconcileTimer`; блок в `statusReport` |
| `src/i18n/ru.ts`, `en.ts` | тексты пинга, сообщения Л3, строк сводки и заголовка карточки `keepalive.settingCard.title` |

Очередь: после раздачи спек PLUG-426 и PLUG-428, раньше PLUG-431 (обе трогают `watchdog.ts`; правки этой задачи в `watchdog.ts` — точечные и изолированные).

## 36.12 Договор приёмки (тесты через настоящие входы, время подставное)

Тесты вызывают `keepAlivePass(now)` и обработчики `thread.idle`/`thread.failed` с подставными швами SDK, настоящей SQLite плагина и подставными часами. Провайдеры в тестах — выдуманные (`prov-alpha`, `prov-beta`). Если тест не говорит иное: профиль 60/5, `minContextTokens = 100000`, `compactAtTokens = 300000`, контекст 150 тыс., окно лимита 10%, `keepAlive` без полей порогов (итог: `limitCompactPercent = 85`, `limitSkipPercent = 95`, `sleepThreshold = 85`).

1. `keepAlive.enabled = false` (и пустая настройка, и невалидный JSON) → за 24 ч подставного времени ноль вызовов `send` и `compact`, ноль событий `keepalive.*`.
2. Профиль 60/5, открытая работа: ни одного пинга до 55-й минуты после `turnEnd`; ровно один на 55-й; второй — через 55 минут после `turn/completed` хода пинга; на 54:59 после хода пинга — ноль.
3. Открытой работы нет, кэш тёплый: на 55-й минуте ровно одно `compact`, `mode = asleep`, события `keepalive.compact` и `keepalive.sleep`; дальше 12 ч — ноль пингов и сжатий; настоящий ход (`client/turn/requested` без префикса) → `keepalive.wake` `reason: "turn"`, следующий пинг — через 55 мин после конца этого хода.
4. `maxWarmHours = 12`, открытая работа есть, событий нет 12 ч (только пинги) → сжатие и `asleep` с `reason: "max-warm"`.
5. Два треда: `prov-alpha` с профилем, `prov-beta` без профиля → у `prov-beta` ноль действий и событий (запись `keepalive_state` с `profile_key = NULL` есть). Тест-grep: в `src/keepalive.ts` и в добавленных этой задачей строках `src/**` нет подстрок `claude`, `codex`, `agy`, `gemini` (без учёта регистра).
6. Два треда с профилями 60 и 1440 минут (margin 5): первый получает пинг на 55-й минуте, второй — ни одного за 12 ч.
7. Ключ `"prov-alpha/model-x"` (ttl 30) и `"prov-alpha"` (ttl 60): тред с моделью `model-x` пингуется на 25-й минуте, тред с моделью `model-y` — на 55-й.
8. Контекст ниже `minContextTokens` → ноль пингов и сжатий (ни по одному правилу, в том числе при окне 90%), одно `keepalive.skip` `context-small`; `usage = null` → ноль действий, `context-unknown`.
9. Тред в `active`, тред в архиве, тред с ролью `executor` → ноль действий.
10. Сводка: по подставным событиям (`release.published`, `delegation.failed`, `task.blocked`, а также строкам `task_transitions` с `to_status = 'blocked'` и `id > summary_transition_id`) содержит ровно эти строки и не содержит событий других координаторов; событие `task.blocked` и переход в `blocked` одной задачи — одна строка; переходы с `id ≤ summary_transition_id` в сводку не попадают; без событий — `изменений нет`; текст `send` начинается ровно с одного префикса `[orchestrator:keepalive]` (без `[orchestrator] [orchestrator:keepalive]`); при сборке швы SDK/CLI бросают исключение на любой вызов — сборка проходит (ноль сетевых вызовов).
11. **Л1 — границы двух ступеней (умолчания 85/95).** Тёплый тред с открытой работой и контекстом 150 тыс., `compactOnSleep` не задан:
    - окно 84% → ступень 1 не срабатывает: до 55-й минуты ноль `send`/`compact`, на 55-й — пинг (`keepalive.ping` `usedPercent: 84`);
    - окно 85% → на первом же проходе после `turnEnd` (не дожидаясь `due`) ровно одно `compact`, событие `keepalive.compact` `reason: "limit"` с `usedPercent: 85` и `window`, `mode = asleep`, `sleep_reason = 'limit'`, `keepalive.sleep` `reason: "limit"`, `stage: "compact"`, `compactRequested: true` (без `compacted`); `keepalive.compact` `outcome: "confirmed"` появляется только после подставного хода с `turn/input/accepted.clientRequestId` = `requestId` запроса `/compact` и `thread/compacted` в этом ходе; дальше 12 ч при том же окне — ноль `send` и ноль `compact`;
    - окно 94% → то же, что при 85% (одно `compact`, сон `limit`);
    - окно 95% → **ноль вызовов к провайдеру**: до 55-й минуты — ноль `send` и ноль `compact`, одно `keepalive.skip` `reason: "limit"` с `usedPercent: 95` и `window`, `mode` остаётся `warm`; на 55-й минуте — ноль `send` и ноль `compact`, `mode = asleep`, `sleep_reason = 'limit'`, `keepalive.sleep` `reason: "limit"`, `stage: "skip"`, `compactRequested: false`; дальше до сброса окна — ноль пингов и ноль сжатий;
    - окно 95% и контекст 350 тыс. (Л2 сработал бы) → ноль `compact`; окно 95% и нет открытой работы на 55-й минуте → ноль `compact`, сон `limit` (`stage: "skip"`);
    - окно 85% и контекст 350 тыс. → ровно одно `compact` с `reason: "limit"` (не `size`), `last_compact_turn_end = turnEnd`;
    - два применимых окна 40% и 96% → ступень 2 (берётся максимум); 40% и 88% → ступень 1;
    - запись провайдера `status: "error"` или кэш старше 15 минут → Л1 не срабатывает ни одной ступенью, пинг на 55-й минуте с `usedPercent: null`;
    - контекст 90 тыс. (`< minContextTokens`) при окне 85% или 95% → ноль `compact` и ноль `send`, одно `keepalive.skip` `context-small` (тест 8).
12. **Л3.** Продолжение теста 11 (сон `limit` по любой ступени): кэш лимита показывает окно 5% после `sleep_resets_at` (других применимых окон ≥ 85% нет) → ровно одно сообщение `keepalive.limitReset` со сводкой, `mode = warm`, события `keepalive.wake` `reason: "limit-reset"` и `keepalive.ping` `trigger: "limit-reset"`; на следующих проходах до нового `turnEnd` — ни одного сообщения. Окно сна опустилось до 85% → сброса нет (порог строгий); до 84% → сброс. Сброс окна без открытой работы → ноль сообщений, тред спит; появилась открытая работа при сброшенном окне → одно сообщение.
13. **Л2.** Контекст 300 тыс. при окне 10%, открытая работа → одно `compact` `reason: "size"` сразу после конца хода, `mode` остаётся `warm`; `threads.context` продолжает отдавать 300 тыс. — второго сжатия на этот `turnEnd` нет; контекст после сжатия 150 тыс. → пинг на 55-й минуте (пинги продолжаются). `compactAtTokens: null` → Л2 не срабатывает.
14. **Холодный тред.** С конца хода прошло больше `ttlMinutes` (окно 90% и/или контекст 400 тыс.) → ни сжатия, ни пинга по Л1, Л2 и правилу 16; одно `keepalive.skip` `cache-expired`.
15. **Пинг в полёте.** После отправки пинга ход пинга завершён (`threads.get().status = "idle"`, `turn/completed` хода пинга есть), но `keepalive.onThreadIdle` ещё не вызван; несколько проходов `keepAlivePass` подряд → ноль повторных `send` (правила 5 и 15). Предохранитель: флаг взведён, 10:01 мин с `last_ping_at`, тред `idle` без очереди → флаг снят, `keepalive.skip` `ping-stuck`, на этом проходе `send` нет; флаг взведён 10:01 мин, тред `active` → флаг не снимается.
16. **Сбой `send`.** Шов `send` бросает исключение → `ping_in_flight = 0` сразу, событие `keepalive.ping` `outcome: "failed"`, курсоры сводки не сдвинуты; на следующих проходах на тот же `turnEnd` — ноль `send`; `idle_since` сторожа не заморожен. `thread.failed` хода пинга → флаг снят без ожидания.
17. Пинг, нахождение в активном ходе пинга (`onThreadActive`, активная ветка `coordinatorPass`) и завершение его хода (`onThreadIdle`) не меняют `last_activity_at`, `nudge_count` и сохраняют неизменным `idle_since` в `coordinator_watchdog_state`; флаг `ping_in_flight` снимается строго после `watchdog.onThreadIdle`.
18. Первый запуск после включения: тред с `turnEnd` до `keepalive_installed_at` → ничего; события и переходы задач до включения в сводку не попадают; выключение → включение сбрасывает `keepalive_state`.
19. `compactOnSleep: false`, работы нет → `asleep` без вызова `compact` (`compactRequested: false`, событий `keepalive.compact` нет). Профиль без `compactOnSleep`, работы нет → `keepalive.sleep` с `compactRequested: true` и `keepalive.compact` `outcome: "requested"`; ни одно событие не содержит `compacted: true`, пока нет положительного закрытия (§36.8 п.3).
20. Сжатие будильником (сон, Л2) не вызывает памятку §16.5 (ноль `send` от `compactionReminders`).
21. `now ≥ cold` к моменту прохода (плагин «спал») → ни пинга, ни сжатия, одно `keepalive.skip` `cache-expired`.
22. Пинг «изменений нет» у прочитанного треда → после конца хода `markRead`; с изменениями, после сообщения Л3 или у непрочитанного — `markRead` не вызывается.
23. Смена `keepAlive` через `settings.set` без «Оставить» → событие `setting.changed` `outside_menu`, будильник работает по прежней принятой копии; после «Оставить» — по новой.
24. Архитектор: открытая работа только у координатора другого проекта → архитектор засыпает; у координатора своего проекта → пинг со строками этого координатора; у координатора своего проекта **без профиля кэша** → архитектор не засыпает (запись координатора с `project_id` есть).
25. **Гонка перед отправкой и независимая дедупликация Л3 (блокер 1):** на втором `threads.get` (перед `send` для тёплого пинга или Л3) в журнал BB добавлены новый запрос владельца и `turn/completed`, либо в SQLite изменился `ping_in_flight = 1` / `mode` / ключ дедупликации → отправка отменяется (0 вызовов `send`), новый `turn_end_at` обрабатывается штатно без пинга в ту же миллисекунду. Отдельный тест ключа Л3 (`last_limit_reset_sleep_at`): после сбоя тёплого `send` (`last_ping_turn_end = turnEnd`) Л1 усыпляет тред с `asleep_at` → после сброса окна первая законная Л3 **отправляется** и записывает `last_limit_reset_sleep_at = asleep_at`; повторная Л3 для того же сна (в том числе после сбоя `send` Л3) не отправляется.
26. **Длинный журнал при Л2 и очистка маркеров при ошибке сжатия (блокер 2):** при первом Л2 (`journal_seq` пуст) в журнале >10 записей предыдущего хода; `compact_pre_seq` фиксируется до `threads.compact`; после него — запрос `client/turn/requested` `/compact` (`requestId = R`), ход `X` с `turn/input/accepted.clientRequestId = R` и `thread/compacted` (или `item/completed` `contextCompaction`) с `scope.turnId = X`, причём связанные записи лежат дальше первой страницы → постраничный обход находит `compact_request_id = R`, `compact_turn_id = X` и подтверждение, событие `keepalive.compact` `outcome: "confirmed"`, сохраняются `turn_end_at` и `last_event_at` последнего настоящего хода, и следующий проход при прежнем контексте 350 тыс. НЕ вызывает `compact` второй раз. **Вариант без запроса:** в журнале после `compact_pre_seq` нет `client/turn/requested` от сжатия, но есть `thread/compacted` (в любом ходе или с областью `thread`) → `outcome: "confirmed"` **нет**, маркеры на месте; на 15:00 → `keepalive.compact` `outcome: "failed"`, `error: "timeout"`, маркеры очищены; `last_compact_turn_end = turnEnd` сохраняется — повтора Л2 на этот `turnEnd` нет. Отдельный тест ошибки `threads.compact`: при сбое вызова `compact_requested_at` и `compact_pre_seq` немедленно очищаются (`NULL`), при этом для Л2 сохраняется `last_compact_turn_end = turnEnd` (повтора Л2 нет), а для сна последующий настоящий ход владельца немедленно будит спящий тред (`keepalive.wake`, `mode = warm`).
27. **Изоляция слотов чтения снимка от холодных тредов (блокер 3):** единственный модельный профиль `"prov-alpha/current"` (60 мин), `defaultExecutionOptions` возвращает `null`, 100 холодных тредов (`now ≥ turnEnd + 60m`) и 1 тёплый тред с открытой работой → холодные треды отсеиваются до `threads.context`, целевой тред получает пинг на первом же проходе (до истечения TTL), при сохранении ротации по `context_checked_at` среди тёплых тредов.
28. **Смена провайдера в финальном снимке (блокер 4):** первый `threads.get` вернул `prov-alpha` (есть профиль), финальный `threads.get` перед `send` вернул `prov-beta` (нет профиля или другой провайдер) → отправка отменяется (0 вызовов `send`), на следующем проходе профиль выбирается заново.
29. **Л3 при двух заполненных окнах (все окна строго ниже активного порога сна).** Умолчания (`sleepThreshold = 85`). Тред уснул по Л1: `weekly` 95% (`sleep_window`), `five-hour` 90%. Затем свежий кэш: `weekly` 10% после `sleep_resets_at`, `five-hour` 92% → ноль сообщений Л3, тред спит, `last_limit_reset_sleep_at` не записан; `weekly` 10%, `five-hour` 85% → ноль сообщений; `weekly` 84%, `five-hour` 84% → ровно одно сообщение `keepalive.limitReset`. Отдельно: окно `sleep_window` пропало из свежей записи при прочих окнах ниже порога → ноль сообщений. Модельное окно `label@model` треда 95% при общем `weekly` 10% → ноль сообщений. С `limitCompactPercent: null` (`sleepThreshold = 90`): тред уснул по ступени 2 при `weekly` 92%; затем `weekly` 89%, `five-hour` 89% → одно сообщение; `weekly` 89%, `five-hour` 90% → ноль.
30. **Отрицательное завершение асинхронного сжатия (сон по правилу 14, затем Л2).** Подставной журнал после `compact_pre_seq`: запись `client/turn/requested` `/compact` (упоминание `kind: "command"`, `name: "compact"`, свой `requestId = R`), `turn/started` хода `X`, `turn/input/accepted` хода `X` с `clientRequestId = R`, далее варианты:
    - а) `turn/completed` `status: "failed"` без подтверждения → событие `keepalive.compact` `outcome: "failed"`, `error: "turn-failed"`, все четыре маркера сжатия `NULL`; затем ход владельца (`client/turn/requested` без префикса) → `keepalive.wake` `reason: "turn"`, `mode = warm`;
    - б) то же со `status: "interrupted"` → `error: "turn-interrupted"`, ход владельца будит тред;
    - в) `turn/completed` `status: "completed"` без `thread/compacted`/`contextCompaction` → `error: "not-confirmed"`, ход владельца будит тред;
    - г) `thread.failed` до итога хода → `error: "thread-failed"`, маркеры очищены, ход владельца будит тред;
    - д) ни подтверждения, ни итога: на 14:59 после `compact_requested_at` маркеры на месте; на 15:00 → `error: "timeout"`, маркеры очищены, ход владельца будит тред;
    - е) ход владельца с **другим** `requestId` пришёл **до** закрытия сжатия (между запросом `/compact` и его `turn/completed`) → после закрытия (успешного или нет) тред просыпается: запрос владельца не считается запросом сжатия;
    - ж) для Л2 в вариантах а)–д): `last_compact_turn_end = turnEnd`, повторного `compact` на тот же `turnEnd` нет, запрос и ход `/compact` не сдвигают `turn_end_at`.
31. **Карточка длинного `cacheProfiles` и две правки подряд.** `cacheProfiles` со штатным профилем из §36.2 п.4 (JSON > 150 символов) и ещё двумя ключами меняется вне меню → карточка создаётся: `title` ≤ 160 символов (ru и en), не содержит ни `oldValue`, ни `newValue`; `payload` содержит полные `oldValue`, `newValue`, `revision`, `newValueHash`. «Оставить» → `keepalive_accepted:cacheProfiles` равна новому значению, будильник работает по ней. Две правки подряд A→B (карточка 1, `revision = n`), B→C (карточка 2, `revision = n+1`): «Оставить» в карточке 1 → отказ, `setting.card_stale`, принятая копия и значение настройки не меняются; «Вернуть прежнее значение» в карточке 1 → отказ, значение остаётся C; «Оставить» в карточке 2 → принятая копия = C. То же для `keepAlive`.
32. **`limitCompactPercent: null` и зависимое умолчание пропуска.** `keepAlive = {"enabled": true, "limitCompactPercent": null}` → `status` показывает `limitCompactPercent: null`, `limitSkipPercent: 90`, предупреждений нет; окно 89% → пинг на 55-й минуте, ни одного `compact` (ступень 1 выключена); окно 90% → ноль `send` и ноль `compact`, `keepalive.skip` `reason: "limit"`, на 55-й минуте сон `limit` (`stage: "skip"`, `compactRequested: false`). `{"enabled": true, "limitCompactPercent": null, "limitSkipPercent": 97}` → окно 96% → пинг; 97% → пропуск. `{"enabled": true}` → итог 85/95.
33. **Невалидные пороги.** Каждый вариант даёт предупреждение в `status.keepAlive.errors`, будильник продолжает работать:
    - `{"limitCompactPercent": 90, "limitSkipPercent": 90}` и `{"limitCompactPercent": 90, "limitSkipPercent": 80}` → итог `85/95`, предупреждение `keepAlive.limitSkipPercent: must be > limitCompactPercent`;
    - `{"limitCompactPercent": 96}` (умолчание пропуска 95 ≤ 96) → итог `85/95`, то же предупреждение;
    - `{"limitCompactPercent": 49}`, `{"limitCompactPercent": 100}`, `{"limitCompactPercent": 85.5}`, `{"limitCompactPercent": "85"}` → `limitCompactPercent = 85` и предупреждение `keepAlive.limitCompactPercent: …`;
    - `{"limitSkipPercent": 101}`, `{"limitSkipPercent": 49}` → зависимое умолчание (`95`) и предупреждение `keepAlive.limitSkipPercent: …`; `{"limitCompactPercent": null, "limitSkipPercent": 101}` → `90`;
    - поведение по итоговым порогам проверяется проходом: после `{"limitCompactPercent": 90, "limitSkipPercent": 80}` окно 85% → ступень 1 (одно `compact`), окно 95% → ступень 2 (ноль вызовов).
34. **`compactOnSleep: false` при ступени 1.** Профиль с `compactOnSleep: false`, окно 85% (и 94%) → ноль `compact` и ноль `send` (ноль запросов к провайдеру), `mode = asleep`, `sleep_reason = 'limit'`, `keepalive.sleep` `reason: "limit"`, `stage: "compact"`, `compactRequested: false`, событий `keepalive.compact` нет; дальше 12 ч — ноль пингов; Л3 после сброса всех окон ниже 85% → одно сообщение. Тот же профиль, окно 10%, контекст 350 тыс. → Л2 по-прежнему делает одно `compact` `reason: "size"`.
35. **Нулевой пропуск ступени 2 — без единого запроса к провайдеру.** Окно 95%, все швы SDK, способные породить ход провайдера (`threads.send`, `threads.compact`), бросают исключение при вызове; `system.usageLimits` в проходе не вызывается (кэш подставлен) → `keepAlivePass` на 0-й, 30-й, 55-й и 120-й минутах проходит без исключений: ноль вызовов `send`/`compact`, одно `keepalive.skip` `limit` на `turnEnd`, сон `limit` с 55-й минуты. После настоящего хода владельца при всё ещё 95% → тред просыпается (`keepalive.wake` `turn`), новый `turnEnd` даёт ещё одно `keepalive.skip` и ноль вызовов к провайдеру.
36. **Положительная связь по `clientRequestId` и запрос владельца рядом с `/compact`.** Подставной журнал после `compact_pre_seq`: `client/turn/requested` владельца (`requestId = O`), `client/turn/requested` `/compact` (`requestId = R`), `turn/started` хода `A`, `turn/input/accepted` хода `A` с `clientRequestId = O`, `turn/completed` хода `A`; `turn/started` хода `B`, `turn/input/accepted` хода `B` с `clientRequestId = R`, `thread/compacted` хода `B`, `turn/completed` хода `B` → `compact_request_id = R`, `compact_turn_id = B` (не `A`, хотя `A` — первый `turn/started` после запроса), одно `keepalive.compact` `outcome: "confirmed"`; запрос `O` — настоящий ход (`turn_end_at` = конец хода `A`, спящий тред просыпается). Тот же журнал с ходами в обратном порядке (`B` раньше `A`) даёт ту же привязку. Без записи `turn/input/accepted` с `clientRequestId = R` (ход `B` есть, связь не записана) → `compact_turn_id = NULL`, `confirmed` нет, на 15:00 — `error: "timeout"`.
37. **Чужое или автоматическое сжатие во временном окне не закрывает собственное.** Маркеры открыты (`compact_request_id = R`); в журнале после `compact_pre_seq`: ход владельца `A` (`turn/input/accepted.clientRequestId = O`) с `item/completed` `contextCompaction` (автосжатие провайдера) и `thread/compacted` хода `A`; отдельно `thread/compacted` с областью `thread` → ни одного `outcome: "confirmed"`, маркеры на месте, `compact_turn_id` не равен `A`. Затем ход `B` с `clientRequestId = R` и `thread/compacted` хода `B` → ровно одно `confirmed`. Вариант: ход `B` завершился `status: "completed"` без подтверждения в области `B` (подтверждение было только в ходе `A`) → `error: "not-confirmed"`. Вариант: `client/turn/rejected` с `requestId = O` → сжатие не закрывается; с `requestId = R` → `error: "rejected"`.
38. **Два кандидата `/compact` — связь не доказана.** После `compact_pre_seq` две записи `/compact` с упоминанием команды (`requestId = R1` от будильника и `R2` — владелец набрал `/compact` сам), каждая со своим ходом, `turn/input/accepted` и `thread/compacted` → `compact_request_id = NULL`, `compact_turn_id = NULL`, `confirmed` нет; ни одна из двух записей не считается настоящим ходом, а ход владельца без `/compact`, пришедший в это время, — настоящий; на 15:00 → `error: "timeout"`, маркеры очищены. Если второй кандидат появился уже после положительного закрытия по `R1` — закрытие остаётся в силе, `/compact` владельца после закрытия — настоящий ход.

## 36.13 Вне объёма и известные ограничения

- Расчёт по ценам в коде.
- Интерфейс в меню роли.
- Мгновенная доставка событий архитектору (сводка приходит только с пингом).
- **Известное ограничение: уже остывший большой тред плагин не сжимает.** Сжатие остывшего треда — полный холодный проход по контексту (та же цена, что пробуждение), поэтому правила §36.4 сжимают только при тёплом кэше (`now < cold`), а остывший тред лишь отмечают `keepalive.skip` `cache-expired`. Для таких тредов есть плагин `external-compact` (сжатие бесплатной Gemini в новый тред); его привязка к оркестратору — отдельная задача в backlog PLUG-436 (уровень medium), в объём PLUG-433 не входит и не начинается.

---
title: ADR-0072 — Подавление session.reset внутри открытого хода, защита пингов [orchestrator:keepalive] от ротации и ожидание короткого сброса квоты (≤ 15 мин) с сохранением контекста в provider-agy
status: accepted
updated: 2026-12-29
---

# ADR-0072: Подавление `session.reset` внутри открытого хода, защита пингов `[orchestrator:keepalive]` от ротации и ожидание короткого сброса квоты (`≤ 15 мин`) с сохранением контекста в `provider-agy`

- **Статус:** Принято
- **Обновлено:** 2026-12-29 (дополнения PLUG-621 и PLUG-622)
- **Связанная спецификация:** [docs/specs/provider-agy-acp.md §2.3 п. 17, §3, §7, §11 п. 12](../specs/provider-agy-acp.md) (ревизия 32)

## Контекст

При разборе боевого инцидента на долгоживущем треде `bb-plugin-provider-agy` (ACP-транспорт поверх `@get-bb/plugin-sdk/provider-bridge/acp`) выявлены три взаимосвязанных дефекта ротационного автомата `plugins/bb-plugin-provider-agy/src/acp-wrapper.ts`:

1. **Вечное зависание открытого хода BB после ротации в полёте (`session.reset` внутри `daemonTurnOpen === true`).**
   - Когда ход уже открыт на стороне демона BB (`turn.open` отправлен, `session.daemonTurnOpen === true`), а `agy acp` возвращает ошибку квоты/допуска, обёртка подавляет ошибочную границу и вызывает внутренний `synthThreadStart` на соседнем аккаунте пула, после чего ставит в очередь внутренний `handoff`-ход с `suppressOpen: true`.
   - Штатный мост `@get-bb/plugin-sdk/provider-bridge/acp` (`startAgentSession`) при каждом `thread/start` и `thread/resume` эмитит `{ kind: "session.reset" }`.
   - `processDeltaLine` (`case "session.reset"`) пересылал эту дельту наружу в ассемблер дельт `host-daemon` даже при `session.daemonTurnOpen === true` и одновременно очищал `session.recentAssistantText = ""` до сборки `[quota-rotation-handoff]`.
   - В `host-daemon` получение `session.reset` удаляет состояние ассемблера треда (`currentTurnId`), **не закрывая** уже открытый ход на сервере BB, а следующий `turn.open` реплея подавляется флагом `suppressOpen: true`. В результате весь ответ соседнего аккаунта попадает в `noTurnFallback` (`provider/unhandled`), его финальный `turn.boundary` отбрасывается ассемблером из-за отсутствия `currentTurnId`, и ход зависает в статусе «Работает» вплоть до ручной остановки.
2. **Разрушение контекста и кэша служебными пингами `[orchestrator:keepalive]`.**
   - Фоновые пинги прогрева кэша с префиксом `[orchestrator:keepalive]` отправляются исключительно для удержания тёплого prompt-кэша существующей сессии на её закреплённом аккаунте (`providerThreadId`).
   - При попадании такого пинга в короткое окно исчерпания 5-часового лимита ротационный автомат переводил тред на пустую сессию другого аккаунта (`session/replaced` с `contextLost: true`), уничтожая многомегабайтный контекст диалога ровно тем запросом, чья единственная цель — сохранить кэш этой сессии.
3. **Немедленная потеря контекста при коротком остатке до сброса 5-часового окна квоты.**
   - Даже на аккаунтах старшего тарифа интенсивная параллельная работа нескольких воркеров способна выбрать 5-часовой бакет за считаные минуты до его планового сброса (`Resets in 7m30s`).
   - Для треда, в котором уже накоплена история диалога, немедленная ротация на соседний аккаунт необратимо сбрасывает серверную историю `providerThreadId` (`contextLost: true`), хотя ожидание нескольких минут на том же аккаунте позволяет продолжить ту же самую сессию с полным контекстом.

## Решения

1. **Подавление `session.reset` при открытом ходе демона (`session.daemonTurnOpen === true`) и сохранение `recentAssistantText` для handoff/compaction.**
   - В `processDeltaLine` (`case "session.reset"`, `plugins/bb-plugin-provider-agy/src/acp-wrapper.ts`) дельта `{ kind: "session.reset" }` **не пересылается** наружу, пока `session.daemonTurnOpen === true` (ротация в полёте, повтор в той же сессии после короткого ожидания квоты, двухшаговый `compactFallback`). Вне открытого хода (`thread/start` и `thread/resume` между ходами) `session.reset` проходит штатно.
   - `session.recentAssistantText` не очищается на `session.reset`, пока активен один из внутренних переходов (`session.rotating`, `session.waitingSameSession`, `session.compact !== null`), и сбрасывается в `queueHandoffTurn` только **после** формирования текста `[quota-rotation-handoff]`.
2. **Запрет ротации для пингов `[orchestrator:keepalive]`.**
   - В `plugins/bb-plugin-provider-agy/src/recovery.ts` вводятся константа `ORCHESTRATOR_KEEPALIVE_PREFIX = "[orchestrator:keepalive]"` [new] и предикат `isKeepalivePrompt(prompt)` [new] (`prompt.trimStart().startsWith(ORCHESTRATOR_KEEPALIVE_PREFIX)`).
   - Если запрос с префиксом `[orchestrator:keepalive]` сталкивается с квотным отказом в полёте (`handleClassifiedError`, `cause === "quota"`) либо поступает на уже охлаждённый по квоте аккаунт (`handleTurnStart` — включая ветку после `reconcileCooledAccountViaUsage` — и `drainQueue`), обёртка фиксирует квотный кулдаун аккаунта (при отказе в полёте) и вызывает `skipKeepaliveOnQuota` [new]:
     - ротация на другой аккаунт **не выполняется**, `session/replaced` не эмитится, привязка `providerThreadId → accountLabel` остаётся неизменной;
     - ход штатно открывается (если отказ произошёл до `turn.open`), публикует `provider.warning` (`"Keepalive ping skipped during quota cooldown to preserve session context."`) и немедленно закрывается чистой границей `{ kind: "turn.boundary", status: "completed" }`.
3. **Ожидание короткого сброса квоты (`≤ 15 мин` по умолчанию) на том же аккаунте для тредов с историей (`hasConversationHistory`).**
   - Вводятся порог по умолчанию `DEFAULT_PRESERVE_CONTEXT_MAX_WAIT_MS = 900_000` (15 минут), функция `preserveContextMaxWaitMs(optionOverrideMs?)` [new] и форматтер `formatShortDuration(ms)` [new] в `plugins/bb-plugin-provider-agy/src/recovery.ts`, настройка плагина `preserveContextWaitMinutes` [new] (`default: 15`, `0` отключает) в `plugins/bb-plugin-provider-agy/server.ts` (`deriveProviderOptions` → `providerOptions.preserveContextMaxWaitMs`) и env-переопределение `AGY_PRESERVE_CONTEXT_MAX_WAIT_MS` [new] (приоритет над настройкой; `0` отключает).
   - В `WSession` (`plugins/bb-plugin-provider-agy/src/acp-wrapper.ts`) вводятся флаги `hasConversationHistory: boolean` [new] и `waitingSameSession: boolean` [new]:
     - `hasConversationHistory` становится `true` после первого успешно завершённого хода (`onTurnBoundary` со `status === "completed"`), при `thread/resume` на закреплённом аккаунте-владельце (`finishThreadResume`) и при `compactRestore`; сбрасывается в `false` при переходе на новую пустую беседу (`startRotation`, `resumeOnSibling`, `runCompactSeed`).
   - Когда обычный (не-keepalive) ход на треде **с историей** (`hasConversationHistory === true`, `providerThreadId !== null`, `compact === null`) встречает квотный кулдаун длительностью `waitMs <= preserveContextMaxWaitMs` (и в пределах `quotaRetryMaxWaitMs` / `quotaRetryMaxAttempts`), обёртка **не ротирует** тред на свободного сиблинга:
     - на `thread/resume` (`finishThreadResume`) сессия остаётся закреплённой за владельцем (`preserveShortQuotaOnResume`) вместо вызова `resumeOnSibling`;
     - на `turn/start` / `drainQueue` / отказе в полёте (`planRotation` → `"wait-preserve"`) вызывается `schedulePreserveContextWait` [new]: в открытый ход отправляется `provider.warning` (`"Quota resets in <Xm Ys> — waiting on <account> to preserve conversation context."`), взводится таймер `waitMs`, внешние ходы и `turn/steer` удерживаются в `session.queue`, по истечении таймера выполняется внутренний `thread/resume` **той же** `providerThreadId` на том же аккаунте и внутренний ход `same-session-replay` [new] с **исходным** текстом запроса пользователя (без обёртки `[quota-rotation-handoff]` и без `session/replaced`).
     - Если внутренний `thread/resume` после ожидания завершился ошибкой или бюджет автоповторов исчерпан, автомат безопасно деградирует в обычную ротацию `startRotation`.
     - Если во время ожидания пользователь нажимает Stop (`handleThreadStop`), открытый на стороне демона ход немедленно закрывается границей `{ kind: "turn.boundary", status: "interrupted" }` и таймер очищается.
   - На **первом ходе нового треда** (`hasConversationHistory === false`) либо при времени до сброса **свыше порога** (`waitMs > 15 мин` или отсутствие парсируемого срока сброса) ротация на свободный аккаунт пула выполняется **немедленно**, без ожидания.

## Рассмотренные альтернативы

- **Всегда ротировать на свободный аккаунт при любом 429, полагаясь на `[quota-rotation-handoff]`.** Отклонено: `agy acp` хранит историю разговора локально в SQLite-базе конкретного аккаунта; текстовый `handoff`-промпт передаёт лишь последние 4 КиБ ответа и `git diff --stat`, чего недостаточно для многочасовых сессий с десятками прочитанных файлов и решений, когда до сброса 5-часового окна остаётся несколько минут.
- **Ждать сброса квоты также на первом ходе нового треда.** Отклонено: пока в сессии нет ни одного завершённого хода (`hasConversationHistory === false`), терять нечего — немедленный переезд на свободного сиблинга даёт ответ за ~1 секунду вместо многоминутной паузы.
- **Отвечать ошибкой JSON-RPC на `[orchestrator:keepalive]` при кулдауне квоты.** Отклонено: ошибка хода помечает тред красным отказом и способна триггерить внешние ретраи; пропуск пинга с `provider.warning` и `turn.boundary (status: "completed")` честно фиксирует причину в таймлайне без поломки состояния треда и сессии.

## Последствия

- Исчезает класс вечных зависаний открытого хода при ротации в полёте, повторе на той же сессии и `compactFallback`: ассемблер дельт `host-daemon` сохраняет `currentTurnId` от единственного `turn.open` до финального `turn.boundary`, а частичный ответ модели до 429 сохраняется в `WHAT WAS ALREADY DONE` handoff-промпта.
- Фоновые пинги `[orchestrator:keepalive]` никогда не вызывают смену аккаунта и не сбрасывают контекст сессии.
- Долгоживущие треды переживают короткие (до 15 минут) окна до сброса 5-часового лимита без потери `providerThreadId` и серверного контекста, тогда как длинные окна (> 15 минут) и свежие треды без истории продолжают переключаться на свободные аккаунты мгновенно.

## New Entities

- `DEFAULT_PRESERVE_CONTEXT_MAX_WAIT_MS` [new], `preserveContextMaxWaitMs` [new], `ORCHESTRATOR_KEEPALIVE_PREFIX` [new], `isKeepalivePrompt` [new], `formatShortDuration` [new] (`plugins/bb-plugin-provider-agy/src/recovery.ts`)
- Настройка плагина `preserveContextWaitMinutes` [new] (`default: 15`) и поле `providerOptions.preserveContextMaxWaitMs` [new] (`plugins/bb-plugin-provider-agy/server.ts`)
- Переменная окружения `AGY_PRESERVE_CONTEXT_MAX_WAIT_MS` [new]
- Поля `WSession.waitingSameSession` [new], `WSession.hasConversationHistory` [new], тег внутреннего хода `"same-session-replay"` [new], план `"wait-preserve"` [new], функции `sessionPreserveContextMaxWaitMs` [new], `canWaitToPreserveContext` [new], `skipKeepaliveOnQuota` [new], `schedulePreserveContextWait` [new] (`plugins/bb-plugin-provider-agy/src/acp-wrapper.ts`)

## Дополнение 29.12 — повтор после охлаждения пула планирует только `provider-retry` (PLUG-621)

Решение от 2026-12-29. После квотного отказа тред мог замолчать насовсем. Ядро BB решает о повторе в момент закрытия хода, а обёртка закрывала ход раньше, чем сообщала срок окна; на ещё не открытый ход она отвечала ошибкой JSON-RPC, которую ядро не повторяет. Параллельно обёртка сама ждала до 55 мин по таймеру в памяти: без карточки в очереди и с потерей при перезапуске.

1. **У одного отказа один планировщик.** Обёртка ротирует и ждёт короткий сброс на живой сессии (решение 3). Когда охлаждён весь пул, она сразу отдаёт честный отказ, а ждёт и повторяет `provider-retry`. Исход `"wait"` и `scheduleWaitRetry` удаляются, в том числе при сжатии.
2. **Срок окна уходит раньше закрытия хода**, одним пакетом с ошибкой и границей. Границу обёртка создаёт сама: мост SDK после ошибки промпта её не шлёт.
3. **Квотный отказ до открытия хода — это ход, который открылся и упал, а не ошибка запроса.** Не-квотные отказы сохраняют `-32000`.
4. **`input.accepted` означает «промпт передан `agy`».** Для ожидания из решения 3 отметка переносится с начала ожидания на момент передачи. Иначе сбой после ожидания вернул бы `Please continue.` в разговор, где промпта нет.
5. **Кулдаун снимает только ход, начатый после его штампа.** Успех более раннего параллельного хода ничего не говорит о квоте, исчерпанной позже.
6. **Подтверждённый steer проверяется наравне с обычным ходом**, а повторный сбой после ожидания снова проходит классификацию. Граница такого сбоя удерживается, пока не выбран исход: сохранить один флаг открытого хода мало, наружу ход был бы уже закрыт.

**Последствия.** Ожидание видно в карточке очереди, переживает перезапуск и отменяется штатно. Взамен действуют пределы `provider-retry`: до 4 повторов и `maximumWait`, по умолчанию 6 ч. Ядро повторяет только последний запрос треда, поэтому из нескольких закрытых разом ходов сам вернётся один. `AGY_AUTO_RETRY_MAX` и `AGY_AUTO_RETRY_MAX_WAIT_MS` не удаляются, но на ACP ограничивают только короткое ожидание.

**Отклонено:** оставить ожидание в памяти и добавить к нему `provider.warning` — таймер всё равно теряется при перезапуске; слать `input.accepted` на каждый отказ — исходный промпт пропал бы; снимать кулдаун при любом успехе и полагаться на сверку с `/usage` — до сверки соседние треды успевают потерять сессию; отдельный ADR — это уточнение границы решения 3.

Новые поля: `WSession.unacceptedClientRequestId` [new], `WSession.turnStartedAtMs` [new] (`plugins/bb-plugin-provider-agy/src/acp-wrapper.ts`), `Turn.startedAtMs` [new] (`plugins/bb-plugin-provider-agy/src/provider-bridge.ts`), пятый параметр `turnStartedAtMs` [new] у `clearAccountGroupQuotaCooldown` (`plugins/bb-plugin-provider-agy/src/accounts.ts`). Контракт — [provider-agy-acp §2.3 п. 19](../specs/provider-agy-acp.md) (ревизия 37).

## Дополнение 29.12 (2) — на охлаждённом пуле `agy acp` не запускается до хода (PLUG-622)

Решение от 2026-12-29. После дополнения PLUG-621 ход на полностью охлаждённом пуле закрывается сразу, но процесс под него всё равно поднимался: `thread/resume` проигрывал `session/load`, `thread/start` открывал пустой разговор, и следующий ход получал отказ.

1. **Сессия без процесса — обычное состояние.** `thread/start` и `thread/resume` отвечают сразу, а `agy acp` запускает первый ход, который может выполниться. Таймера на открытие окна нет: повтор и так планирует `provider-retry`.
2. **Ленивый запуск идёт в той же `WSession`**, а не через пересоздание, как после сетевого сбоя рефреша: очередь, снимок лимитов и порядок ходов сохраняются.
3. **У нового треда временный id `agy-deferred-<uuid>`.** Ответить без id нельзя, а ошибка JSON-RPC лишила бы тред повтора. Настоящий id приходит при запуске. Обёртка обязана узнавать временный id в `thread/resume`: владельца у него нет.
4. **Новый тред переезжает без сводки.** Разговора ещё нет, поэтому сиблинг получает исходный промпт, а предупреждение о потере контекста было бы ложным.
5. **Отказ возвращает сессию владельцу.** Неудачная ротация не должна отвязать разговор от аккаунта, на котором он лежит.

**Последствия.** Недоступный бинарник или слёт входа на таком треде видны на первом выполнимом ходе, а не при открытии. Для кулдауна в пределах `preserveContextWaitMinutes` поведение прежнее.

**Отклонено:** таймер, поднимающий процесс в момент сброса, — он ожил бы и без хода и терялся бы при перезапуске; ошибка вместо ответа на `thread/start` — первый промпт пропал бы; переиспользование `offlineResumeError` — его путь пересоздаёт сессию; отдельный ADR — это продолжение решения 3 и дополнения PLUG-621.

Новые сущности: `WSession.deferredLaunch` [new], `launchDeferredSession` [new], `DEFERRED_THREAD_ID_PREFIX` [new] (`plugins/bb-plugin-provider-agy/src/acp-wrapper.ts`). Контракт — [provider-agy-acp §2.3 п. 20](../specs/provider-agy-acp.md) (ревизия 38).

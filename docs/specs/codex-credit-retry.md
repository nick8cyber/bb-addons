---
title: Codex — автоповтор структурированного workspace-limit отказа
status: approved
revision: "3 (PLUG-666 — точный resetsAtMs, очередь BB 0.52.1, удержание message.dispatch)"
updated: 2027-01-01
---

# Дополнение Provider usage (Pro)

`usage-pro` сам повторяет запрос Codex, отклонённый лимитом рабочего пространства ChatGPT. Ядро BB и встроенный `provider-retry` не меняются; отдельный плагин не создаётся; аккаунты, модели и маршрутизация не затрагиваются.

Договор приёмки ревизии 3 — [PLUG-666](acceptance/PLUG-666.md). При расхождении договора со спекой верна спека.

> [!IMPORTANT]
> Этап `code` ревизии 3 (`0.2.1 → 0.2.2`) стартует **строго поверх `origin/main` после `release` `PLUG-661` (`0.2.1`)**. До этого кодовые файлы плагина не меняются.

## 1. Корень сбоя, который закрывает ревизия 3

1. При 100 % 5-часового или недельного окна и нулевом балансе кредитов провайдер возвращает `rateLimits.kind = "credits"` с `reachedReason` `workspace_member_credits_depleted` или `workspace_credits_depleted`. При этом `rateLimits.windows` содержит точное время сброса. Встроенный `provider-retry` отбрасывает такой отказ (`kind !== "subscription-window"` → `not-resettable`), а `credit-retry.ts` не читал `windows` и не принимал второй код.
2. Прежний `queueBlocksRetry` отказывал `queue-takes-precedence` из-за обычных входящих сообщений в `state: "waiting"`, хотя BB 0.52.1 ставит `threads.retry` впереди них.
3. Новые сообщения после отказа уходили в ещё закрытое окно, сгорали и вытесняли ретрай (`waitingOn.kind = "superseded"`).

## 2. Какие отказы обрабатываются

### 2.1. `blockedWindowResetAtMs(rateLimits)` [new]

Чистая экспортируемая функция, результат `number | null`:

1. Берёт `rateLimits?.windows`; нет массива или он пуст — `null`.
2. Оставляет окна со `status === "blocked"`; если таких нет — все окна.
3. Из оставшихся берёт конечные `resetsAtMs > 0` и возвращает `Math.max(...)`; если их нет — `null`.

Если есть хотя бы одно окно `blocked`, но ни у одного из `blocked` нет годного `resetsAtMs`, результат — `null`: время незаблокированного окна вместо него не подставляется.

### 2.2. `isWorkspaceCreditFailure(event)`

`true` только при одновременном выполнении условий:

- `errorInfo.category === "rate-limit"`;
- `rateLimits.providerId === "codex"`, `rateLimits.status === "blocked"`, `rateLimits.kind === "credits"`;
- `reachedReason === "workspace_member_credits_depleted"` **или** (`typeof reachedReason === "string" && reachedReason.includes("credits_depleted") && blockedWindowResetAtMs(rateLimits) !== null`).

`workspace_credits_depleted` без времени сброса не повторяется. Текст ошибки и пользовательский текст не анализируются; прочие финансовые, авторизационные отказы и перегрузка не повторяются. Код отказа не доказывает денежное состояние подписки — описания плагина этого не заявляют.

## 3. Время повтора

### 3.1. Порядок решений в `turn.failed`

1. `disposed`, не подходит под §2.2 или тред уже обрабатывается — выход без записи.
2. Чтение KV-состояния; токен `requestId:attemptNumber` уже в `seen` — выход (отменённый ретрай не воскресает).
3. Проверка пула через `provider-retry.v1.availability`: ошибка RPC — `declined: "availability-error"`; ответ не `not-routed` — `declined: "pool-owned"`. Политика пула не обходится.
4. При `resetsAtMs > now` — запись закрытого окна (§5.1). Окно — факт о хосте, поэтому пишется независимо от того, будет ли поставлен ретрай (§3.2, §4).
5. `attemptNumber` вне `1..4` — `declined: "attempts-exhausted"`.
6. Вычисление `sendAt` (§3.2), включая `declined: "beyond-maximum-wait"`.
7. Двойная проверка треда и очереди (§4), затем `sdk.threads.retry` по `requestId`.

`now` снимается один раз и используется в шагах 4–6.

### 3.2. Вычисление `sendAt` при `1 <= attemptNumber <= 4`

`clamp01(x) = Math.max(0, Math.min(x, 1))`.

| Случай | `sendAt` | `last.reason` | Текст строки очереди |
|---|---|---|---|
| `resetsAtMs !== null && resetsAtMs > now` | `Math.max(resetsAtMs, now) + 15_000 + Math.floor(clamp01(random) * 30_000)` | `subscription-window-reset` | «Лимит окна Codex — автоповтор после сброса» |
| `resetsAtMs === null \|\| resetsAtMs <= now` | `now + [15, 30, 60, 120][attemptNumber - 1]` мин `+ Math.floor(clamp01(random) * 30_000)` | `workspace-member-credits` | «Временный отказ Codex — автоматический повтор» |

Экспорт `creditRetryAt(attemptNumber, now, random)` и `DELAYS_MINUTES` сохраняют сигнатуру и остаются лестницей второй строки.

**Предел ожидания** проверяется только в первом случае. Настройка `maximumWait` встроенного плагина читается вызовом `bb.sdk.plugins.getSettings?.({ pluginId: "provider-retry" })`, поле `values.maximumWait` (нет значения — `schema.maximumWait.default`):

| Значение | `maximumWaitMs` |
|---|---|
| `"6 hours"` | `21_600_000` |
| `"24 hours"` | `86_400_000` |
| `"No limit"` | `null` |
| метода нет, исключение, неизвестное значение | `null` (fail-open) |

`maximumWaitMs !== null && resetsAtMs - now > maximumWaitMs` → `declined: "beyond-maximum-wait"`. Равенство пределу допустимо.

Собственных `setTimeout` и опроса аккаунтов нет: время держит штатная долговечная очередь BB с отменой.

## 4. Совместимость с очередью BB 0.52.1

`queueBlocksRetry(queue, retryAt)` возвращает `true` (`declined: "queue-takes-precedence"`), если блокирует хотя бы одна строка. Правила применяются к строке сверху вниз, срабатывает первое подходящее:

| № | Строка | Блокирует |
|---|---|---|
| 1 | `payload.kind === "retry"`, `state === "failed_exhausted"` или `waitingOn?.kind === "superseded"` | нет (ретрай мёртв) |
| 2 | любой другой `payload.kind === "retry"` | да |
| 3 | `payload.kind` не `inline` или `groupWithNext === true` | да |
| 4 | `waitingOn?.kind` из `interaction`, `host-offline`, `app-update` | да |
| 5 | `state` из `queued`, `claimed`, `failed_retrying`, `failed_exhausted` | да |
| 6 | `state === "scheduled"`, `waitingOn?.kind` — `time` или `plugin`, конечный `sendAt > retryAt` | нет |
| 7 | `state === "waiting"`, `waitingOn?.kind` из `thread-busy`, `turn-starting`, `stopping`, `provisioning`, `plugin` | нет |
| 8 | всё остальное, включая `scheduled` с `sendAt === null`, `NaN` или `sendAt <= retryAt` и неизвестные состояния | да |

`scheduled` вместе с `plugin` в строке 6 — это отложенное пользователем сообщение, которое удержал хук (§5): BB хранит собственный `sendAt` строки отдельно от срока удержания.

Типы закреплённого SDK `0.6.49` не знают `app-update` и `superseded`, хотя ядро их присылает. Поэтому `waitingOn.kind` сравнивается как `string`; обновлять SDK ради этого не требуется.

Строки очереди не мутируются: текст, время и порядок чужих сообщений сохраняются. Прямо перед `threads.retry` тред и очередь перечитываются второй раз: асинхронная проверка пула не должна обойти появившийся ввод или ручную остановку. Тред обязан быть Codex, в `error`, не архивным и не удалённым. Ядро повторно проверяет актуальность запроса и единственность живого ретрая.

## 5. Удержание отправок в закрытое окно

### 5.1. Состояние окна

- **Ключ хоста `hostKey`:** `hostId` окружения треда. В хуке — `ctx.environment?.hostId ?? ctx.host?.id ?? "default"`; в событиях — `hostId` из `bb.sdk.environments.get` по `thread.environmentId`, а при `environmentId === null` или ошибке чтения — `"default"`.
- **Запись:** при отказе из §2.2 с `availability.kind === "not-routed"` и `resetsAtMs > now`: `blockedUntilMs = Math.max(prev ?? 0, resetsAtMs)` в памяти и в `bb.storage.kv` под ключом `"codex-window:" + hostKey`.
- **Чтение:** память; при первом обращении к `hostKey` после загрузки — KV. Опоздавшее чтение KV не перезаписывает более новое значение в памяти, в том числе очистку.
- **Истечение:** при `blockedUntilMs <= now` окна нет; запись удаляется по возможности.
- Ошибка KV при записи или удалении журналируется и не мешает ни ретраю, ни отправке. После `dispose` ничего не пишется.

### 5.2. Хук `message.dispatch`

> [!IMPORTANT]
> В SDK `0.6.49`, в `createFakePluginHost` и в ядре BB 0.52.1 этот API называется **`bb.experimental_hooks`**; свойства `bb.hooks` там нет. Проверка `typeof bb.hooks?.on` всегда дала бы `false`, и удержание молча не включилось бы. Ниже `hooks` — это `bb.experimental_hooks`.

Регистрация — только при `typeof hooks?.on === "function"` (старые стабы без хуков продолжают работать).

`{ action: "proceed" }` возвращается, если выполнено хотя бы одно (дешёвые проверки раньше сетевых):

1. плагин `disposed`;
2. `ctx.requestedExecution.providerId !== "codex"`;
3. `ctx.attempt !== "start-turn"` — `join-turn` не задерживается;
4. в `ctx.queuedMessages` есть строка с `payload.kind === "retry"`;
5. это первый проход ретрая, который ставит сам плагин (§5.3);
6. окна для `hostKey` нет или оно истекло;
7. тред идёт через пул: хотя бы один источник `provider-retry.v1.availability` ответил не `not-routed`;
8. проверка из п. 6 или 7 завершилась ошибкой либо не уложилась в срок.

Иначе:

```ts
{
  action: "wait",
  reason: "Лимит окна Codex до HH:MM UTC", // HH:MM — blockedUntilMs в UTC
  sendAt: blockedUntilMs + 45_000 + Math.floor(Math.random() * 15_000),
}
```

Удержанные сообщения выходят через 45–60 с после сброса, ретрай — через 15–45 с, то есть раньше них. `sendAt` — имя поля из SDK `0.6.49`; BB 0.52.1 читает `recheckAt ?? sendAt`, собственное время отложенного сообщения при этом не меняется.

**Отказоустойчивость.** Хук BB закрыт по отказу: исключение или превышение 10 секунд валит саму отправку, а проход идёт под общим замком сервера. Поэтому тело хука целиком в `try/catch` с ответом `proceed`, а на все вызовы RPC вместе отводится не больше 3 секунд (один общий `AbortSignal`). Без закрытого окна хук не делает ни одного вызова RPC.

**Запрос к пулу из хука.** Контракт требует `requestId`, которого у новой отправки ещё нет. Передаётся константа `"usage-pro:message-dispatch"`: тред без маршрута отвечает `not-routed` до сверки `requestId`, тред с маршрутом отвечает любым другим видом — этого достаточно.

### 5.3. Собственный ретрай не удерживается

`sdk.threads.retry` проходит `message.dispatch` **до** постановки в очередь, с `queuedMessages: []`. Правило 4 его на этом проходе не узнаёт. На время вызова `threads.retry` плагин держит `threadId` в наборе в памяти и снимает его в `finally`. Хук пропускает отправку, если `ctx.thread.id` в наборе, `ctx.initiator === "system"` и `ctx.queuedMessages` пуст. Дальше строка ждёт своего `sendAt` и при повторном проходе подпадает под правило 4.

### 5.4. Досрочное снятие

Подписка `bb.events.on("thread.idle", …)`. Окно `hostKey` очищается в памяти и KV, после чего вызывается `hooks?.recheck?.("message.dispatch")` (отказ промиса журналируется), если одновременно:

- плагин не `disposed`, `thread.providerId === "codex"`;
- `lastAssistantText` содержит непустой текст — ход завершился ответом;
- для `hostKey` есть окно и `now < blockedUntilMs`;
- тред не идёт через пул (все источники ответили `not-routed`): успех через пул ничего не говорит о локальном аккаунте. Ошибка проверки — окно остаётся.

`recheck` вызывается только после действительной очистки.

### 5.5. Известные границы

- Ручная «Отправить сейчас» обходит хук по устройству BB.
- `thread.idle` приходит и после ручной остановки; если к этому моменту есть непустой ответ, окно может сняться раньше. Следующий отказ поставит его снова.
- Тред, ещё ни разу не запускавшийся через пул, отвечает `not-routed` и при закрытом локальном окне будет удержан.
- При `beyond-maximum-wait` и `attempts-exhausted` ретрая нет, но новые отправки удерживаются до сброса: до него они всё равно получили бы отказ.

## 6. Дедупликация и диагностика

- Один `requestId:attemptNumber` обрабатывается один раз; успешное планирование хранится в KV, последние 32 токена. Повторная доставка после отмены или перезагрузки новый ретрай не создаёт.
- RPC `creditRetry.status` не меняет форму: `{ enabled, delaysMinutes, last }`. Новые значения `last.reason`: `subscription-window-reset`, `beyond-maximum-wait`.
- Исключение SDK при планировании даёт `declined: "scheduling-error"` и не оставляет прежний `scheduled` последним решением. Сбой записи диагностики после успешной постановки не выдаётся за отказ.
- Старые отказы при загрузке плагина не сканируются и не переигрываются, чужие запланированные продолжения не переносятся.

## 7. Сохранение существующего поведения

`dist/provider-usage-base.js`, сборщики лимитов, настройки, существующие RPC и фронтенд не меняются. Переключатель биллинга Claude ([usage-pro-claude-key-toggle.md](usage-pro-claude-key-toggle.md)) — отдельный контракт, ревизия 3 его не касается.

## 8. Проверки и запреты

> [!CAUTION]
> Запрещено на любом этапе, включая приёмку: вызывать живой `claudeKey.set`, изменять живой `~/.claude/settings.json`, вызывать живые ошибки моделей или неудачные запросы на бою, повторять ради теста чужие треды. Все проверки поведения — только на изолированном `createFakePluginHost`.

Обязательны шесть групп тестов и команды из [договора приёмки PLUG-666](acceptance/PLUG-666.md).

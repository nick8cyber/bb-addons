# Договор приёмки — `provider-agy`: групповые rate-limit блоки и явная группа отказа, этап Э1 пула v2 (`PLUG-XXX-E1`)

Черновик. Номер задачи назначает владелец репозитория. При назначении файл переименовывается в `PLUG-<номер>.md`.

- **Вид работы:** исправление дефектов текущего main (спецификация пула §9.3): блок квоты проверяется до разбора модели нового хода, `provider.rateLimits` всегда подписан как квота Gemini, единый флаг блока снимается успехом хода другой группы.
- **Нормативный текст:** `docs/specs/provider-agy-account-pool.md` (ревизия 6) — §4.1 (`effectiveGroup`, без parser и `/usage`), §6.1 пп. 1–2, §6.3 п. 7 (ветки ADR-0082 не меняются), §9.3.
- **ADR:** решение 3 [ADR-00XX](../../adr/00XX-provider-agy-account-pool-v2.md) (групповые квоты). Отдельный ADR не нужен: формат файлов, протоколы и настройки не меняются.
- **Область кода:**
  - `plugins/bb-plugin-provider-agy/src/acp-wrapper.ts` — `handleTurnStart` (модель и reasoning разбираются до проверки блока и кулдауна), `drainQueue` (модель головы очереди разбирается до раннего возврата), `emitRateLimits` (явная группа), `clearRateLimit`, состояние сессии `rateLimitBlocks` [new] вместо единого `rateLimitsBlocked`;
  - `plugins/bb-plugin-provider-agy/src/provider-bridge.ts` — `emitRateLimitBlocked` и `clearRateLimit` по группе, `rateLimitBlocks` [new];
  - `plugins/bb-plugin-provider-agy/src/pool-routing.ts` [new] — только `quotaGroupOfModel` [new] и `effectiveFailureGroup` [new] (§4.1). Квотный кулдаун по `effectiveGroup` ставится существующей `markAccountQuotaCooldown` из `accounts.ts` с семейством этой группы, сама `accounts.ts` не меняется.
- **Состав PR:** PR этапа — второе звено цепочки серии: он открывается поверх PR документов пула (спецификация, черновик ADR, договоры E1–E6, пометки в связанных ADR и `provider-agy-acp.md`), а сопровождающий переносит звенья в main по порядку (порядок подачи — блок в начале спецификации пула и её §9). Ограничения «Не менять» и «Вне области» относятся к собственному изменению этапа — коду и тестам плагина сверх предыдущего звена. Изменения в `docs/` в PR этапа — только документы серии из предыдущего звена.
- **Не менять:** `plugins/bb-plugin-provider-agy/src/accounts.ts`, схему `accounts-state.json` и overlay, выбор аккаунта (`pickAccount`), классификатор квотных текстов, бюджеты ожидания ADR-0072, шим, ветки [ADR-0082](../../adr/0082-provider-agy-session-init-auth-dead-and-offline-refresh.md): офлайн-ветка `offlineResumeError` в начале `handleTurnStart` остаётся первой, до разбора модели и проверок блока и кулдауна; `internalRefusalCauseOf`, `retryDaemonSessionParked`, `settleOfflineSessionInit` и `skipKeepaliveOnOfflineAuth` не меняются (спецификация пула §6.3 п. 7).
- **Область тестов:** `plugins/bb-plugin-provider-agy/harness-pool-routing.mjs` [new] (только тест группы), `plugins/bb-plugin-provider-agy/harness-acp-sessions.mjs` [new] и `plugins/bb-plugin-provider-agy/harness-stream-json-sessions.mjs` [new] (только сценарии групп без v2 и выключения); адаптации существующих харнессов main по спецификации пула §11.2 (этап Э1): `harness-quota-reconcile.mjs` — сценарий `audit/reset-parser-2hours-fe0f-and-installs-dir` (срок в `quotaCooldowns.gemini`) и сценарий 3 (`quotaMsg` в третьесторонней формулировке main со сроком 48 ч вместо текста по умолчанию `Individual quota`, который с этого этапа даёт группу `gemini`); `harness-installs.mjs` (набор `acp`) — адаптация (а): setup задаёт `AGY_PRESERVE_CONTEXT_MAX_WAIT_MS = "0"`, потому что сценарий «§11 п.6» на main не проходит из-за ожидания с сохранением контекста по ADR-0072; ожидаемые значения проверок обоих харнессов не меняются; регрессия — все харнессы §11.2.
- **Вне области:** хранилище v2, стратегии, допуск запуска, снимок `/usage`, RPC, CLI и UI (этапы Э2–Э6); новые формулировки квотных отказов.

## Контракт изменения

1. **Группа отказа (§4.1).** Принятый квотный отказ получает один `effectiveGroup`: однозначное поле группы, затем scope заголовка (`third-party` → `3p`, `individual` → `gemini`), затем группа модели отказавшей попытки, сохранённая при отправке. Подсказки в теле отказа не участвуют. Эта группа используется при постановке кулдауна, сверке `/usage`, поиске соседа и в событии.
2. **Модель до блока (§6.1 п. 1).** `handleTurnStart` разбирает `incoming.modelId` и reasoning до проверок `sessionAccountCooled`, `nearestCooldownEnd` и блока. Для idle-сессии эффективная модель применяется к `session.model` и `baseOptions` до этих проверок. Queued-ход проверяется по своей модели на голове очереди.
3. **Блоки по группам (§6.1 п. 1).** Оба транспорта хранят `rateLimitBlocks` с независимыми таймерами и generation. Снятие блока после сброса или успеха касается только своей группы. В direct/relay прежний clamp применяется к каждой группе отдельно.
4. **Событие (§6.1 п. 2).** `provider.rateLimits.windows[]` содержит обе группы (`providerKey` = группа) с подписями `Gemini quota` и `Claude / GPT (3P) quota`. Верхний `status` при отказе отражает `effectiveGroup`, при смене модели и разблокировании — пригодность текущей модели.

## Критерии приёмки (`H1..H5`)

Имена харнессов и тестов ниже совпадают с именами эталонной реализации (спецификация пула §9.5 п. 1). В эталоне эти тесты дополнительно проверяют v2 и выключение аккаунтов: на этапе Э1 переносится только часть, перечисленная в колонке «Пункт», а остальное добавляется на этапах Э3–Э4b.

| № | Пункт | Файл и проверка | Ожидание |
|---|---|---|---|
| H1 | **Группа отказа (§4.1):** `quotaGroupOfModel` относит `claude-*` и `gpt-*` к `3p`, нативные модели и отсутствие модели — к `gemini`. `effectiveFailureGroup` берёт явное поле, затем scope заголовка, затем группу попытки: заголовок `Individual quota` на запросе Claude даёт `gemini`, третьесторонний заголовок на запросе Gemini даёт `3p` (заголовки — в формулировках классификатора main, тексты agy 1.5.30 из теста эталона заменяются по спецификации пула §9.5 п. 2), заголовок без scope с подсказкой «перейти на Gemini» в теле даёт группу попытки | `harness-pool-routing.mjs`: тест «effectiveFailureGroup resolves explicit group, header scope, then attempt group» | `ok` |
| H2 | **Изоляция групп в ACP (§4.1, §6.1):** отказ 3P охлаждает только `quotaCooldowns["3p"]`, Gemini того же аккаунта свободен, и наоборот. Обратный mismatch: `Individual quota` на Claude охлаждает только `gemini` | `harness-acp-sessions.mjs`: тест «ACP group isolation, 3-account rotation, mismatch headers, and Claude->Gemini->Claude switch», части 1–2 без v2-фикстур | `ok` |
| H3 | **Claude→Gemini→Claude в пуле ACP (§6.1 пп. 1–2):** после отказа 3P событие `provider.rateLimits` показывает окно `3p` как `blocked`, а `gemini` как `allowed`. Ход на Gemini в том же треде выполняется, верхний `status` — `allowed`, окно `3p` остаётся `blocked`. Возврат на Claude до сброса снова видит блок 3P | тот же тест, часть «Claude->Gemini->Claude switch» | `ok` |
| H4 | **direct/relay в обоих транспортах (§6.1 п. 1):** в ACP и stream-json без пула Gemini работает при активном блоке 3P, Claude до сброса получает 429 `Rate limit`, окно `3p` остаётся `blocked` после успеха Gemini | `harness-acp-sessions.mjs`: тест «ACP disabled across resume, keepalive, queue, and direct/relay switch preserves 3p block», часть 2 (direct mode); `harness-stream-json-sessions.mjs`: тест «stream-json: direct/relay empty pool + Claude->Gemini->Claude preserves 3p block», часть Claude→Gemini→Claude | `ok` |
| H5 | **Зелёные проверки и гигиена:** `npm run typecheck`, `bb plugin build .` и все харнессы §11.2 (с адаптациями `harness-quota-reconcile.mjs` и `harness-installs.mjs` по §11.2, этап Э1, и с проверками ADR-0082 `auth-offline/*` и `authdead-init/*` в `harness-acp.mjs` без изменений) проходят; `scripts/check-changed-plugins.sh` зелёный; `gitleaks` — 0 находок; в документах, коде и тестах нет внутренних имён хостов, IP-адресов, портов, домашних путей, идентификаторов тредов и проектов стенда, трейлеров соавторства; `spec_review` и ревью кода — `OK` | раздел «Как проверять» | код `0`, `0` находок |

## Новые сущности

- `plugins/bb-plugin-provider-agy/src/pool-routing.ts` [new] с `quotaGroupOfModel` [new] и `effectiveFailureGroup` [new].
- `rateLimitBlocks` [new] — состояние сессии обоих транспортов.
- Харнессы `plugins/bb-plugin-provider-agy/harness-pool-routing.mjs` [new], `plugins/bb-plugin-provider-agy/harness-acp-sessions.mjs` [new], `plugins/bb-plugin-provider-agy/harness-stream-json-sessions.mjs` [new].
- Файл: `docs/specs/acceptance/PLUG-XXX-E1.md` [new] (этот договор).

Новых колонок, файлов состояния, настроек и событий нет. Меняются подписи окон в существующем `provider.rateLimits`.

## Как проверять

Размеченного блока команд для узла `checks` в договоре нет намеренно (команды запускаются из каталога плагина).

Из `plugins/bb-plugin-provider-agy`:

```text
npm run typecheck
bb plugin build .
node --test harness-pool-routing.mjs harness-acp-sessions.mjs harness-stream-json-sessions.mjs
node harness-quota-reconcile.mjs
node harness-installs.mjs
node harness-rotation.mjs
node harness-acp.mjs
node harness-pool.mjs
```

и остальные харнессы спецификации пула §11.2. Из корня репозитория:

```text
scripts/check-changed-plugins.sh <base>
git diff --check <base>..HEAD
gitleaks git --log-opts="<base>..HEAD" --no-banner
```

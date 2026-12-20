# Договор приёмки — `provider-agy`: допуск запуска на выключенном аккаунте в stream-json и пробах `agy models`, этап Э4b пула v2 (`PLUG-XXX-E4b`)

Черновик. Номер задачи назначает владелец репозитория. При назначении файл переименовывается в `PLUG-<номер>.md`.

- **Вид работы:** смена поведения откатного транспорта `AGY_TRANSPORT=stream-json` и проб `agy models` при выключенном аккаунте. Новых протоколов нет: используется барьер запуска на lock-файле из Э2, к нему добавляются подтверждение lease после запуска и барьер записи в stdin на том же lock-файле.
- **Нормативный текст:** `docs/specs/provider-agy-account-pool.md` (ревизия 6) — §3.1, «Локальные аккаунты спутника» (значения записи для барьеров); §3.3, разделы «Прямые вызовы `agy`» (stream-json и `agy models`; пробы `/usage` — этап Э5) и подтверждение lease после запуска; §5 п. 1 (кандидат ожидания); §6 (таблица: `agy models` и модельный каталог, включая края пула); §6.2; §6, «Ошибки транзакций пула вне обработчика запроса» (пробы `agy models`, п. 7); §9.4; §12 (Э2 — сущности, которые оживают на этом этапе).
- **ADR:** [ADR-00XX](../../adr/00XX-provider-agy-account-pool-v2.md), решение 4.
- **Область кода:** `plugins/bb-plugin-provider-agy/src/provider-bridge.ts` (spawn-gate перед созданием child, допуск перед каждой записью в stdin, в том числе из `drainPending` и retry; teardown и переезд очереди; ошибка resume), пробы `agy models` в `plugins/bb-plugin-provider-agy/src/acp-wrapper.ts` и `plugins/bb-plugin-provider-agy/src/provider-bridge.ts`, `plugins/bb-plugin-provider-agy/src/pool-state.ts` (подтверждение lease `verifyAccountSpawnLease` [new] и барьер записи `withAccountSendGate` [new]).
- **Не менять:** ранний ACK `turn/start`, формат дельт stream-json, механизм ретрая откатного транспорта, протокол шима ACP, ветки [ADR-0082](../../adr/0082-provider-agy-session-init-auth-dead-and-offline-refresh.md): перехват `auth-dead` на старте и пробуждении сессии и офлайн-ветка действуют только в ACP, и этот этап их не затрагивает (спецификация пула §6.3 п. 7).
- **Область тестов:** тест stream-json в `plugins/bb-plugin-provider-agy/harness-admission.mjs`, тест барьера очереди в `plugins/bb-plugin-provider-agy/harness-stream-json-sessions.mjs`, тест паузы допуска проб `agy models` в `plugins/bb-plugin-provider-agy/harness-admission.mjs` (см. H3), тесты проб `agy models` на краях пула (все включённые аккаунты припаркованы; пул полностью охлаждён) в `plugins/bb-plugin-provider-agy/harness-admission.mjs`, ACP и stream-json в одном тесте (см. H5); журнал запусков `AGY_FAKE_LAUNCHES` [new] стенда `fake-agy-acp.mjs` для H1 (спецификация пула §11.2, этап Э4b); регрессия — `harness.mjs`, `harness-pool.mjs`, `harness-errors.mjs`, `harness-artifact.mjs`, `harness-relay.mjs` и остальные харнессы §11.2.
- **Вне области:** пробы `/usage` и сверка ADR-0072 (Э5), RPC, CLI и UI (Э6).

## Контракт изменения

1. **Запуск (§3.3).** Каждый `spawn(agy)` от имени аккаунта в stream-json и в пробе `agy models` выполняется в транзакции `BEGIN IMMEDIATE` после проверки `enabled`, точного `enabledEpoch` и install. Попытка со старым epoch даёт 0 запусков даже после повторного включения.
2. **Отправка (§6.2).** ACK принимает запрос в FIFO, но не допускает передачу. Голова очереди проверяется перед каждой записью в child, включая уже запущенный idle child, `drainPending`, retry и пересборку.
3. **Выключенный владелец (§6.2).** Уже отправленный ход завершается. Неотправленные записи сохраняют порядок и идентификаторы и уходят к свободному соседу: новый child без старого `--conversation`, `session/replaced` с `contextLost: true`, новая identity и новый пин. Без соседа каждая запись получает `provider.error` с `AGY_ACCOUNT_DISABLED` и одну границу `failed`, снимок rate-limits не создаётся, resume возвращает `-32000` с `data.code`.
4. **Локальная метка спутника (§3.1, §3.3).** Spawn-gate stream-json и проб `agy models` строит запись метки тем же чтением состояния с локальным инвентарём, что и выбор: метка без записи в общем файле допускается с `enabled: true`, `enabledEpoch = 0` и установкой по умолчанию, архивная запись владельца проверяется по своим значениям.
5. **Пробы `agy models` на краях пула (§6, §9.4).** Проба без явной метки (каталожная проба ACP с холодным `session/new` за ней и список моделей stream-json) ведёт себя как в main 8bdfcd7a в обоих транспортах. Все включённые аккаунты припаркованы (остальные выключены) — проба идёт без аккаунта: через relay при настроенном relay (HOME и ключ relay), иначе напрямую без ключа relay; на припаркованных аккаунтах 0 запусков; такая проба не аккаунтная и spawn-gate не проходит. Пул полностью охлаждён — проба идёт на аккаунт, чьё окно откроется раньше всех, через spawn-gate, и не пропускается.
6. **Барьеры в `src/pool-state.ts` (спецификация пула §12).** Объявленный на этапе Э2 `withAccountSpawnGate` [new] (с внутренней проверкой `assertAttemptValidLocked` [new]) здесь впервые вызывается из рабочего кода: spawn-gate запуска stream-json и проб `agy models`. Этот этап вводит рядом с ним `verifyAccountSpawnLease` [new] (подтверждение lease после запуска stream-json и проб `agy models`, §3.3) и `withAccountSendGate` [new] (барьер записи в stdin stream-json, §6.2); оба проверяют попытку той же `assertAttemptValidLocked` [new]. В эталоне они лежат рядом с барьерами Э4a и при нарезке переносятся в этот этап. Отказ этих барьеров — код `AGY_ACCOUNT_DISABLED`, введённый на этапе Э2 и впервые задействованный на этапе Э4a.

7. **Ошибки транзакций пула в пробах `agy models` (§6, «Ошибки транзакций пула вне обработчика запроса»).** Проверка lease, чтение владельца и запись каталога выполняются в событии `close` дочернего процесса пробы. Сбой такой транзакции (`BUSY`, `IO_ERROR`) отбрасывает ответ пробы с записью в журнал и освобождает её место в очереди проб, а не бросает исключение из события процесса: в каталожной пробе ACP, в списке моделей ACP и в списке моделей stream-json. Очередь проб при сбое запуска одной пробы переходит к следующей, а ожидающие раунда освобождаются в конце каждого прохода очереди. Отдельного теста на этом этапе нет: нормальный путь не меняется.

## Критерии приёмки (`H1..H6`)

Имена харнессов и тестов в таблице совпадают с именами эталонной реализации (спецификация пула §9.5 п. 1).

| № | Пункт | Файл и проверка | Ожидание |
|---|---|---|---|
| H1 | **Spawn-gate stream-json (§3.3):** пауза перед допуском запуска, затем `disable → enable` — попытка со старым `enabledEpoch` отклонена с `AGY_ACCOUNT_DISABLED`, 0 запусков fake `agy` на этой метке и по транскрипту, и по журналу запусков стенда `AGY_FAKE_LAUNCHES` (запуск, который убила бы проверка lease до чтения ввода, тоже считается); `enabled` меняется только после того, как мост встал на паузу перед допуском этой метки | `harness-admission.mjs`: тест «Direct stream-json, agy models, and /usage admission gates + epoch bump rejection» (тело теста покрывает stream-json, пробы `agy models` — H3) | `ok` |
| H2 | **Барьер ACK→`stdin.write` (§6.2):** выключение владельца до завершения первого хода — queued-ходы 2 и 3 не пишутся в старый child, переезжают к соседу с сохранением FIFO и без ложного handoff; старый пин остаётся за старой identity, новый пин — за новой; минутная статистика соседа растёт на каждую фактическую отправку один раз. Без соседа: одна граница `failed`, `providerCode = "AGY_ACCOUNT_DISABLED"`, 0 снимков rate-limits, пин сохранён, resume возвращает `data.code = "AGY_ACCOUNT_DISABLED"` | `harness-stream-json-sessions.mjs`: тест «stream-json: ACK->stdin.write disabled barrier with sibling preserves FIFO without false handoff & updates routing stats once» | `ok` |
| H3 | **Пробы `agy models` (§3.3, §6):** выключенный аккаунт исключён из фоновых, ручных и каталожных проб; пауза перед допуском пробы с выключением в другом процессе даёт 0 запусков fake `agy`. | `harness-admission.mjs`: тест «agy models probes: a pause before admission with disable->enable rejects the old epoch with 0 fake agy runs (ACP catalog and stream-json model list)» (каталожная проба ACP и список моделей stream-json); `harness-pool.mjs`: сценарий main `models/priority-zero-never-polled` (фоновые пробы); `harness-admission.mjs`: тест «agy models probes: a manual model/list leaves a disabled account out (ACP per-account catalog and stream-json model list)» [new] (ручные пробы) | `ok` |
| H4 | **Локальная метка спутника (§3.1, §3.3):** на спутнике с общим файлом v2 при `AGY_TRANSPORT=stream-json` запуск на локальном HOME без записи в общем файле (`enabledEpoch = 0`, установка по умолчанию) и на HOME с архивной записью владельца с `enabled: true` допускается, fake `agy` запускается и получает ввод хода; на архивной записи, выключенной владельцем, — 0 запусков fake `agy` и `AGY_ACCOUNT_DISABLED` или переезд к соседу. Повторить для метки без записи при общем файле v1 | `harness-admission.mjs`: тест «satellite-local accounts are admitted on stream-json: no shared record (v1, v2) and an enabled archived record run the turn; a disabled archived record gets 0 launches» | `ok` |
| H5 | **Пробы `agy models` на краях пула (§6, §9.4, п. 5 контракта):** (1) все включённые аккаунты припаркованы (`auth-dead`): каталожная проба ACP и список моделей stream-json с настроенным relay идут в HOME relay с ключом relay, без relay — напрямую без ключа relay; 0 запусков fake `agy` на припаркованных аккаунтах; проба не пропускается; (2) пул полностью охлаждён: проба в обоих транспортах идёт на аккаунт, чьё окно откроется раньше всех, а не пропускается | `harness-admission.mjs`: тесты «agy models probes: a pool whose enabled accounts are all parked probes through the relay, or directly without one (ACP catalog and stream-json model list)» [new] и «agy models probes: a fully cooled pool still probes on the account whose window opens first (ACP cold catalog and stream-json model list)» [new] | `ok` |
| H6 | **Зелёные проверки и гигиена:** `npm run typecheck`, `bb plugin build .` и все харнессы §11.2 (включая проверки ADR-0082 `auth-offline/*` и `authdead-init/*` в `harness-acp.mjs` без изменений) проходят; `scripts/check-changed-plugins.sh` зелёный; `gitleaks` — 0 находок; в документах, коде и тестах нет внутренних имён хостов, IP-адресов, портов, домашних путей, идентификаторов тредов и проектов стенда, трейлеров соавторства; `spec_review` и ревью кода — `OK` | раздел «Как проверять» | код `0`, `0` находок |

## Новые сущности

- `verifyAccountSpawnLease` [new] и `withAccountSendGate` [new] в `src/pool-state.ts` (п. 6 контракта).
- Оживают сущности этапа Э2: `withAccountSpawnGate` [new], `assertAttemptValidLocked` [new] (п. 6 контракта, спецификация пула §12).
- Тестовые паузы допуска stream-json (`AGY_TEST_STREAM_JSON_SPAWN_PAUSE_FILE` [new] с отметкой точки паузы `AGY_TEST_STREAM_JSON_SPAWN_READY_FILE` [new], в файл пишется метка аккаунта) и пробы `agy models` (имя задаёт реализация) — только для харнессов.
- Журнал запусков стенда `AGY_FAKE_LAUNCHES` [new] в `fake-agy-acp.mjs` (спецификация пула §11.2, этап Э4b): строка `{home, pid, argv}` на каждый запуск, записанная до чтения ввода — только для харнессов.
- Файл: `docs/specs/acceptance/PLUG-XXX-E4b.md` [new] (этот договор).

Новых файлов состояния, настроек, событий и кодов нет: используются `AGY_ACCOUNT_DISABLED` и lock-файл из Э2 и Э4a.

## Как проверять

Размеченного блока команд для узла `checks` в договоре нет намеренно (команды запускаются из каталога плагина).

Из `plugins/bb-plugin-provider-agy`:

```text
npm run typecheck
bb plugin build .
node --test harness-admission.mjs harness-stream-json-sessions.mjs
node harness.mjs
node harness-pool.mjs
node harness-errors.mjs
node harness-artifact.mjs
node harness-relay.mjs
```

и остальные харнессы спецификации пула §11.2. Из корня репозитория:

```text
scripts/check-changed-plugins.sh <base>
git diff --check <base>..HEAD
gitleaks git --log-opts="<base>..HEAD" --no-banner
```

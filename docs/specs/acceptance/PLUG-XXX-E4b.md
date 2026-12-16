# Договор приёмки — `provider-agy`: допуск запуска на выключенном аккаунте в stream-json и пробах `agy models`, этап Э4b пула v2 (`PLUG-XXX-E4b`)

Черновик. Номер задачи назначает владелец репозитория. При назначении файл переименовывается в `PLUG-<номер>.md`.

- **Вид работы:** смена поведения откатного транспорта `AGY_TRANSPORT=stream-json` и проб `agy models` при выключенном аккаунте. Новых протоколов нет, используется барьер на lock-файле из Э2 и Э4a.
- **Нормативный текст:** `docs/specs/provider-agy-account-pool.md` (ревизия 5) — §3.1, «Локальные аккаунты спутника» (значения записи для барьеров); §3.3, разделы «Прямые вызовы `agy`» (stream-json и `agy models`; пробы `/usage` — этап Э5) и подтверждение lease после запуска; §6 (таблица: `agy models` и модельный каталог); §6.2.
- **ADR:** [ADR-00XX](../../adr/00XX-provider-agy-account-pool-v2.md), решение 4.
- **Область кода:** `plugins/bb-plugin-provider-agy/src/provider-bridge.ts` (spawn-gate перед созданием child, допуск перед каждой записью в stdin, в том числе из `drainPending` и retry; teardown и переезд очереди; ошибка resume), пробы `agy models` в `plugins/bb-plugin-provider-agy/src/acp-wrapper.ts` и `plugins/bb-plugin-provider-agy/src/provider-bridge.ts`.
- **Не менять:** ранний ACK `turn/start`, формат дельт stream-json, механизм ретрая откатного транспорта, протокол шима ACP.
- **Область тестов:** тест stream-json в `plugins/bb-plugin-provider-agy/harness-admission.mjs`, тест барьера очереди в `plugins/bb-plugin-provider-agy/harness-stream-json-sessions.mjs`, тест паузы допуска проб `agy models` в `plugins/bb-plugin-provider-agy/harness-admission.mjs` (см. H3); регрессия — `harness.mjs`, `harness-pool.mjs`, `harness-errors.mjs`, `harness-artifact.mjs`, `harness-relay.mjs` и остальные харнессы §11.2.
- **Вне области:** пробы `/usage` и сверка ADR-0072 (Э5), RPC, CLI и UI (Э6).

## Контракт изменения

1. **Запуск (§3.3).** Каждый `spawn(agy)` от имени аккаунта в stream-json и в пробе `agy models` выполняется в транзакции `BEGIN IMMEDIATE` после проверки `enabled`, точного `enabledEpoch` и install. Попытка со старым epoch даёт 0 запусков даже после повторного включения.
2. **Отправка (§6.2).** ACK принимает запрос в FIFO, но не допускает передачу. Голова очереди проверяется перед каждой записью в child, включая уже запущенный idle child, `drainPending`, retry и пересборку.
3. **Выключенный владелец (§6.2).** Уже отправленный ход завершается. Неотправленные записи сохраняют порядок и идентификаторы и уходят к свободному соседу: новый child без старого `--conversation`, `session/replaced` с `contextLost: true`, новая identity и новый пин. Без соседа каждая запись получает `provider.error` с `AGY_ACCOUNT_DISABLED` и одну границу `failed`, снимок rate-limits не создаётся, resume возвращает `-32000` с `data.code`.
4. **Локальная метка спутника (§3.1, §3.3).** Spawn-gate stream-json и проб `agy models` строит запись метки тем же чтением состояния с локальным инвентарём, что и выбор: метка без записи в общем файле допускается с `enabled: true`, `enabledEpoch = 0` и установкой по умолчанию, архивная запись владельца проверяется по своим значениям.

## Критерии приёмки (`H1..H5`)

Имена харнессов и тестов в таблице — целевые нейтральные имена. Соответствие именам эталонной реализации — таблица в §9.5 спецификации пула, остальные имена совпадают с эталоном.

| № | Пункт | Файл и проверка | Ожидание |
|---|---|---|---|
| H1 | **Spawn-gate stream-json (§3.3):** пауза перед допуском запуска, затем `disable → enable` — попытка со старым `enabledEpoch` отклонена с `AGY_ACCOUNT_DISABLED`, 0 запусков fake `agy` на этой метке | `harness-admission.mjs`: тест «Direct stream-json, agy models, and /usage admission gates + epoch bump rejection» (тело теста покрывает stream-json, пробы `agy models` — H3) | `ok` |
| H2 | **Барьер ACK→`stdin.write` (§6.2):** выключение владельца до завершения первого хода — queued-ходы 2 и 3 не пишутся в старый child, переезжают к соседу с сохранением FIFO и без ложного handoff; старый пин остаётся за старой identity, новый пин — за новой; минутная статистика соседа растёт на каждую фактическую отправку один раз. Без соседа: одна граница `failed`, `providerCode = "AGY_ACCOUNT_DISABLED"`, 0 снимков rate-limits, пин сохранён, resume возвращает `data.code = "AGY_ACCOUNT_DISABLED"` | `harness-stream-json-sessions.mjs`: тест «stream-json: ACK->stdin.write disabled barrier with sibling preserves FIFO without false handoff & updates routing stats once» | `ok` |
| H3 | **Пробы `agy models` (§3.3, §6):** выключенный аккаунт исключён из фоновых, ручных и каталожных проб; пауза перед допуском пробы с выключением в другом процессе даёт 0 запусков fake `agy`. | `harness-admission.mjs`: тест «agy models probes: a pause before admission with disable->enable rejects the old epoch with 0 fake agy runs (ACP catalog and stream-json model list)» (каталожная проба ACP и список моделей stream-json); `harness-pool.mjs`: сценарий main `models/priority-zero-never-polled` (фоновые пробы); исключение выключенного аккаунта из ручных проб — новая проверка, в эталоне отдельно не выделена | `ok` |
| H4 | **Локальная метка спутника (§3.1, §3.3):** на спутнике с общим файлом v2 при `AGY_TRANSPORT=stream-json` запуск на локальном HOME без записи в общем файле (`enabledEpoch = 0`, установка по умолчанию) и на HOME с архивной записью владельца с `enabled: true` допускается, fake `agy` запускается и получает ввод хода; на архивной записи, выключенной владельцем, — 0 запусков fake `agy` и `AGY_ACCOUNT_DISABLED` или переезд к соседу. Повторить для метки без записи при общем файле v1 | `harness-admission.mjs`: тест «satellite-local accounts are admitted on stream-json: no shared record (v1, v2) and an enabled archived record run the turn; a disabled archived record gets 0 launches» | `ok` |
| H5 | **Зелёные проверки и гигиена:** `npm run typecheck`, `bb plugin build .` и все харнессы §11.2 проходят; `scripts/check-changed-plugins.sh` зелёный; `gitleaks` — 0 находок; в документах, коде и тестах нет внутренних имён хостов, IP-адресов, портов, домашних путей, идентификаторов тредов и проектов стенда, трейлеров соавторства; `spec_review` и ревью кода — `OK` | раздел «Как проверять» | код `0`, `0` находок |

## Новые сущности

- Тестовые паузы допуска stream-json (`AGY_TEST_STREAM_JSON_SPAWN_PAUSE_FILE` [new]) и пробы `agy models` (имя задаёт реализация) — только для харнессов.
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

# Договор приёмки — `provider-agy`: RPC `agy-pool.v1`, CLI `bb provider-agy-pool`, раздел настроек и README, этап Э6 пула v2 (`PLUG-XXX-E6`)

Черновик. Номер задачи назначает владелец репозитория. При назначении файл переименовывается в `PLUG-<номер>.md`.

- **Вид работы:** новые поверхности управления (host entry, versioned RPC, CLI, раздел настроек) поверх операций хранилища Э2, выбора Э3 и опроса Э5. Тир и позиция — разные команды и поля. README дополняется: раздел «Account priority and pool tiers» остаётся в силе.
- **Нормативный текст:** `docs/specs/provider-agy-account-pool.md` (ревизия 5) — §3.1 п. 4 (первая административная запись) и «Локальные аккаунты спутника» (отображение и `READ_ONLY`), §7.1, §7.2, §8; приложение А (переносится в README).
- **ADR:** [ADR-00XX](../../adr/00XX-provider-agy-account-pool-v2.md), решение 6.
- **Область кода:** `plugins/bb-plugin-provider-agy/src/pool-contracts.ts` [new] (схемы Zod и типы API), `plugins/bb-plugin-provider-agy/src/pool-ops.ts` [new] (диспетчер операций host), `plugins/bb-plugin-provider-agy/src/rpc.ts` [new], `plugins/bb-plugin-provider-agy/src/cli.ts` [new], `plugins/bb-plugin-provider-agy/src/AgyAccountPoolSection.tsx` [new], `plugins/bb-plugin-provider-agy/host.ts` (default export host entry рядом с существующими экспортами), `plugins/bb-plugin-provider-agy/server.ts` (регистрация RPC и CLI), `plugins/bb-plugin-provider-agy/app.tsx` (второй раздел настроек рядом с `agy-safety`); документация — `plugins/bb-plugin-provider-agy/README.md` (дополнение раздела «Account priority and pool tiers», добавление аккаунта, таблица Layout, новый раздел пула) и раздел provider-agy корневого `README.md`.
- **Не менять:** экспорты bridge в `plugins/bb-plugin-provider-agy/host.ts` (включая повторные экспорты для харнессов), раздел `agy-safety` и его настройки, правила выбора, допуска и опроса Э2–Э5.
- **Область тестов:** `plugins/bb-plugin-provider-agy/harness-rpc-cli-ui.mjs` [new]; регрессия — все харнессы §11.2.
- **Вне области:** изменения встроенного Account Pooler и его команды `bb pool`, добавление аккаунта из UI, публикация и перезагрузка установленного плагина.

## Контракт изменения

1. **Host и RPC (§7.1).** Host entry SDK вычисляет соседний `bridge-data` из `experimental_paths.dataDir` и создаёт его до первого запуска моста. Методы `agy-pool.v1.*` по таблице §7.1 возвращают `Result<T>`. Выбор хоста: единственный подключённый, иначе `HOST_REQUIRED` или `HOST_UNAVAILABLE` без данных другого хоста. Мутации общей конфигурации на спутнике дают `READ_ONLY`. `expectedRevision` сравнивается в транзакции и при несовпадении даёт `STALE_REVISION`. Ответы не содержат stdout/stderr, токенов, путей учётных данных и proxy. `AccountView` несёт два независимых поля `position` и `tier`; позицию меняют `account.move` и `account.reorder`, тир — `account.setTier`. На спутнике локальные HOME без записи в общем файле или с архивной записью владельца возвращаются после канонического префикса с `localOnly: true` и позициями `N + 1…`; `tier` и `enabled` — из записи общего файла, иначе тир по умолчанию и `enabled: true`; административная команда к такой метке даёт `READ_ONLY` (не `ACCOUNT_NOT_FOUND`) с подсказкой добавить аккаунт на владельце. У владельца `localOnly` всегда `false`.
2. **Refresh (§7.1).** Задача создаётся на хосте и сразу возвращается. Повтор того же набора даёт ту же задачу, другой набор при занятом воркере — `BUSY`. Итоги читаются до 15 мин после завершения, затем `JOB_NOT_FOUND`.
3. **CLI (§7.2).** Подкоманды, включая `account move <label> <position>` и `account tier <label> <tier>`, и коды выхода по таблице §7.2: `0` — успех, `1` — доменная ошибка или неуспешный refresh, `2` — ошибка разбора SDK и `INVALID_ARGUMENT`. `config` без глагола равен `config get`, `--` отделяет метки с дефисом.
4. **Раздел настроек (§8).** **Antigravity Account Pool** (`agy-account-pool`) рядом с `agy-safety`: выбор машины, стратегия, порог, строки аккаунтов с позицией, отдельным полем тира, статусами и действиями, `expectedRevision` и повтор после `STALE_REVISION`, фоновое чтение status из кеша раз в 15 с. Клиентский код не импортирует файловый, spawn и credential код.
5. **README.** Раздел «Account priority and pool tiers» остаётся в силе: тиры, LRU внутри тира, резерв нижних тиров и тир по умолчанию описаны как стратегия по умолчанию `lru`. В нём меняется только `priority: 0` — теперь выключение задаёт `enabled` (с указанием миграции). Рядом добавляется описание позиции, стратегий-опций, порога, CLI, раздела настроек и требования к рантайму по приложению А спецификации пула. Таблица Layout перечисляет новые модули и харнессы.
6. **Фиксация миграции (§3.1 п. 4).** Первая мутация управления пулом на владельце через RPC, CLI или раздел настроек (`enable`, `disable`, `move`, `tier`, `reorder`, `config set`, `unpark`, `clear-cooldown`) фиксирует v2 мутацией хранилища Э2. Чтения (`status`, `account list`, `config get`) и `refresh` файл не мигрируют. README описывает, что до первого изменения файл остаётся в прежнем формате и откат копии не требует.

## Критерии приёмки (`H1..H9`)

Имена харнессов и тестов в таблице — целевые нейтральные имена. Соответствие именам эталонной реализации — таблица в §9.5 спецификации пула, остальные имена совпадают с эталоном.

| № | Пункт | Файл и проверка | Ожидание |
|---|---|---|---|
| H1 | **Изоляция клиента (§8):** исходники клиента и собранный бандл клиента (dist/app.js) не импортируют серверный, файловый, spawn и credential код | `harness-rpc-cli-ui.mjs`: тест «Client source and dist/app.js bundle have zero server/fs/spawn/credential imports» | `ok` |
| H2 | **Host entry и RPC (§7.1):** первый `status` до появления `bridge-data` создаёт каталог (`0700`) без записи `accounts-state.json`; выбор хоста (`HOST_REQUIRED` без утечки чужих id, автоматический выбор единственного подключённого, `HOST_UNAVAILABLE`); спутник только читает; приватность ответов; `STALE_REVISION` | `harness-rpc-cli-ui.mjs`: тест «Host entry + RPC: first status before bridge-data, host selection, satellite read-only, privacy & STALE_REVISION» | `ok` |
| H3 | **Задачи refresh (§7.1):** lease воркера на время партии, дедупликация и `BUSY`, итоги переживают остановку воркера, `JOB_NOT_FOUND` на границе 15 мин, восстановление после аварии | `harness-rpc-cli-ui.mjs`: тест «Host refresh job: worker retention lease, dedup/BUSY, survives worker stop, 15m JOB_NOT_FOUND, crash recovery» | `ok` |
| H4 | **CLI (§7.2):** все подкоманды, коды выхода 0/1/2, `--`, `config [get]`, код 1 при неуспешном refresh, отсутствие коллизии со встроенной командой `pool` | `harness-rpc-cli-ui.mjs`: тест «CLI bb provider-agy-pool: all subcommands, exit codes 0/1/2, --, config [get], refresh failure exit 1, coexistence» | `ok` |
| H5 | **Раздел настроек (§8):** дерево настроек, элементы управления и клавиатура, `STALE_REVISION` с повтором, отображение устаревших и неизвестных квот и окна `Other window`, сетевой вызов на каждое действие, путь UI → host → bridge без перезапуска | `harness-rpc-cli-ui.mjs`: тест «UI dist/app.js: renders settings tree, handles controls/keyboard/STALE_REVISION/stale quotas, and routes live bridge without restart» | `ok` |
| H6 | **Тир и позиция в API, CLI и UI (§7, §8):** `account move` / `account.move` и `account reorder` меняют только позиции, тиры всех аккаунтов прежние; `account tier` / `account.setTier` меняет только тир, позиции прежние, `routingRevision` растёт; тир `0`, отрицательный и дробный — `INVALID_ARGUMENT` (CLI — код `2`) без изменений, подсказка указывает на `account disable`; `status --json` и `account list --json` возвращают `position` и `tier`, поля `priority` в `AccountView` нет; в разделе настроек поле тира и стрелки позиции — разные контролы со своими вызовами RPC, `STALE_REVISION` для тира даёт перечитывание и повтор; на спутнике обе мутации дают `READ_ONLY` | `harness-rpc-cli-ui.mjs`: проверки тира и позиции в тестах H2 («Host entry + RPC: first status before bridge-data, host selection, satellite read-only, privacy & STALE_REVISION»), H4 («CLI bb provider-agy-pool: all subcommands, exit codes 0/1/2, --, config [get], refresh failure exit 1, coexistence») и H5 («UI dist/app.js: renders settings tree, handles controls/keyboard/STALE_REVISION/stale quotas, and routes live bridge without restart») | `ok` |
| H7 | **Фиксация миграции через поверхности (§3.1 п. 4) — новая проверка, в эталоне отсутствует:** на v1-фикстуре владельца `status`, `account list`, `config get` и `refresh` оставляют `accounts-state.json` v1; первая мутация через RPC, CLI и раздел настроек фиксирует v2 и возвращает состояние после коммита с прежними тирами, `enabled` и позициями; на спутнике мутация даёт `READ_ONLY`, файл не меняется | `harness-rpc-cli-ui.mjs`: новый тест [new] (имя задаёт исполнитель этапа) | `ok` |
| H8 | **Локальные аккаунты спутника в статусе (§3.1, §7, §8):** на спутнике с общим файлом v1 и, отдельно, v2 `status` и `account list` возвращают канонические позиции `1..N` владельца без изменений, а локальный HOME без записи в общем файле — после них с `localOnly: true`, позицией `N + 1`, тиром по умолчанию и `enabled: true`; на v2 HOME спутника с архивной записью владельца тоже возвращается после канонических с `localOnly: true`, тиром и `enabled` из этой записи (выключенная владельцем — `enabled: false`); human-вывод CLI и раздел настроек помечают такие строки «local only» без управляющих действий; `account enable`, `disable`, `move`, `tier`, `unpark`, `clear-cooldown` с этой меткой и `account reorder` со списком, включающим её, через RPC и CLI дают `READ_ONLY` (CLI — код `1`) с подсказкой добавить аккаунт на владельце, файлы не меняются; у владельца `localOnly` всегда `false` | `harness-rpc-cli-ui.mjs`: тест «satellite-local accounts in status, account list, CLI and settings; administrative commands are READ_ONLY» | `ok` |
| H9 | **Зелёные проверки, README и гигиена:** раздел README плагина «Account priority and pool tiers» сохранён и описывает тиры как стратегию по умолчанию `lru`, `priority: 0` описан только как мигрирующий в `enabled: false`, рядом описаны позиция, стратегии-опции, порог, CLI и настройки по приложению А; раздел provider-agy корневого README согласован с ним; `npm run typecheck`, `bb plugin build .` и все харнессы §11.2 проходят; `scripts/check-changed-plugins.sh` зелёный; `gitleaks` — 0 находок; в документах, коде и тестах нет внутренних имён хостов, IP-адресов, портов, домашних путей, идентификаторов тредов и проектов стенда, трейлеров соавторства; `spec_review` и ревью кода — `OK` | раздел «Как проверять»; ручное чтение README | код `0`, `0` находок |

После выкладки в основную ветку (не проверка исполнителя): `bb plugin reload provider-agy`; раздел **Antigravity Account Pool** и команда `bb provider-agy-pool status` доступны в живом BB.

## Новые сущности

- `plugins/bb-plugin-provider-agy/src/pool-contracts.ts` [new], `plugins/bb-plugin-provider-agy/src/pool-ops.ts` [new], `plugins/bb-plugin-provider-agy/src/rpc.ts` [new], `plugins/bb-plugin-provider-agy/src/cli.ts` [new], `plugins/bb-plugin-provider-agy/src/AgyAccountPoolSection.tsx` [new].
- RPC `agy-pool.v1.*` [new], включая `account.move` [new] и `account.setTier` [new]; типы `AccountView` [new] с полями `position` [new], `tier` [new] и `localOnly` [new], `PoolStatus` [new], `PoolError` [new], `RefreshJob` [new]; коды `HOST_REQUIRED` [new], `HOST_UNAVAILABLE` [new], `READ_ONLY` [new].
- CLI `bb provider-agy-pool` [new] с подкомандами `account move` [new] и `account tier` [new]; раздел настроек `agy-account-pool` [new] с компонентом `AgyAccountPoolSection` [new].
- Харнесс `plugins/bb-plugin-provider-agy/harness-rpc-cli-ui.mjs` [new].
- Файл: `docs/specs/acceptance/PLUG-XXX-E6.md` [new] (этот договор).

## Как проверять

Размеченного блока команд для узла `checks` в договоре нет намеренно (команды запускаются из каталога плагина).

Из `plugins/bb-plugin-provider-agy`:

```text
npm run typecheck
bb plugin build .
node --test harness-rpc-cli-ui.mjs
```

и все харнессы спецификации пула §11.2. Из корня репозитория:

```text
scripts/check-changed-plugins.sh <base>
git diff --check <base>..HEAD
gitleaks git --log-opts="<base>..HEAD" --no-banner
```

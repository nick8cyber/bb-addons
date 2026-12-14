# Договор приёмки — `provider-agy`: хранилище пула v2, миграция v1→v2 и SQLite-блокировка, этап Э2 (`PLUG-XXX-E2`)

Черновик. Номер задачи назначает владелец репозитория. При назначении файл переименовывается в `PLUG-<номер>.md`.

- **Вид работы:** новая схема хранения и межпроцессная блокировка без смены выбора аккаунта. Мост продолжает выбирать по `priority` и LRU, пул v1 остаётся v1 (спецификация пула §9.4).
- **Нормативный текст:** `docs/specs/provider-agy-account-pool.md` (ревизия 3) — §2 (метка, владелец и спутник), §3.1 (схема v2 и алгоритм миграции; фиксация миграции мостом — этап Э3), §3.2 (кулдауны, overlay, версии полей, `clear-cooldown`, `unpark`), §3.3 пп. 1–4 (блокировка и атомарная запись; барьеры допуска — этапы Э4a и Э4b), §3.4.
- **ADR:** [ADR-00XX](../../adr/00XX-provider-agy-account-pool-v2.md), решения 1 и 5; уточняет [ADR-0025](../../adr/0025-provider-agy-instance-local-state.md) и [ADR-0033](../../adr/0033-provider-agy-installs.md).
- **Область кода:** `plugins/bb-plugin-provider-agy/src/pool-files.ts` [new] (`withAccountsLock` [new], атомарная запись), `plugins/bb-plugin-provider-agy/src/pool-state.ts` [new] (`readPoolState` [new], `loadPoolLedger` [new], `mutatePoolState` [new], миграция, нормализация, мутации администрирования), `plugins/bb-plugin-provider-agy/src/accounts.ts` (`loadLedger`, `saveLedger`, dirty-поля, пины под блокировкой), `plugins/bb-plugin-provider-agy/scripts/install-lib.mjs`, `plugins/bb-plugin-provider-agy/scripts/add-account.mjs`, `plugins/bb-plugin-provider-agy/scripts/import-accounts.mjs`, `plugins/bb-plugin-provider-agy/tsconfig.json` (импорт `.ts` в unit-харнессах), `plugins/bb-plugin-provider-agy/package.json` (`engines.node`, контракт п. 5; в эталоне не объявлен — спецификация пула §9.5 п. 7).
- **Не менять:** `pickAccount` и точки выбора в обоих транспортах, шим, классификатор отказов, формат `accounts-models.json` и `agy-installs.json`.
- **Область тестов:** `plugins/bb-plugin-provider-agy/harness-state-v2.mjs` [new], `plugins/bb-plugin-provider-agy/harness-state-v2-locks.mjs` [new]; регрессия — все харнессы §11.2 без изменения assertions.
- **Вне области:** стратегии и фиксация миграции мостом (Э3), барьеры допуска (Э4a, Э4b), снимок `/usage` (Э5), RPC, CLI и UI (Э6).

## Контракт изменения

1. **Схема и миграция (§3.1).** Чтение v1 строит v2 в памяти. Начальная позиция — по убыванию старого `priority`, затем по `lastUsedMs`, затем по метке; архивные записи идут после видимых. `enabled = oldPriority !== 0`. Тир `priority` переносится без изменений; отсутствующее и некорректное значение, а также старый `0` дают тир по умолчанию из §3.4. Отдельного поля со старым значением `priority` нет. Тир и позиция независимы: нормализация, перенос и перестановка не перезаписывают `priority`, смена тира не меняет `order` (отличие от эталона, спецификация пула §9.5 пп. 2–3). `pool` получает значения §3.4. Неизвестная версия, неверные типы и разрывы позиций дают `INVALID_STATE` без перезаписи.
2. **Кулдауны (§3.2).** Миграция раскладывает агрегат `cooldownUntilMs` на `wholeAccountCooldownUntilMs`, групповые сроки и `parkedUntilMs` по правилам §3.2. `clear-cooldown` и `unpark` меняют только свои поля и увеличивают версии.
3. **Блокировка (§3.3).** Все мутации общего файла, overlay и пинов, а также add, import и rebind в скриптах коммитятся под `BEGIN IMMEDIATE` на `accounts-state.lock.sqlite` с пределом 2 с (`BUSY`). Запись — temp, `fsync`, rename. Смерть держателя освобождает блокировку.
4. **Выбор прежний.** Пул v1 при обычной работе моста остаётся v1. Если общий файл уже v2 (только тестовый путь), прежний выбор читает тир `priority` как раньше.
5. **Рантайм.** `package.json` плагина объявляет `engines.node: ">=22.13.0"` (ADR-00XX, решение 5). Доступность `node:sqlite` без флага проверена на рантайме моста, шима (настольный BB) и скриптов. Без него операции пула завершаются ошибкой с указанием минимальной версии, незаблокированного fallback нет.

## Критерии приёмки (`H1..H6`)

Имена харнессов и тестов в таблице — целевые нейтральные имена. Соответствие именам эталонной реализации — таблица в §9.5 спецификации пула, остальные имена совпадают с эталоном.

| № | Пункт | Файл и проверка | Ожидание |
|---|---|---|---|
| H1 | **Миграция и тир (§3.1, §3.4):** позиция для `priority` 20/10/5/0, отсутствующих, дробных, строковых и прототипных ключей; архивная запись после видимых; `priority: 0` → `enabled: false` с тиром по умолчанию; тиры 20/10/5 переходят без изменений, некорректные и отсутствующие — тир по умолчанию; отдельного поля со старым значением `priority` нет; сохранение install, неизвестных полей и legacy-пинов; `pool` равен значениям §3.4. Эталонный тест проверяет отдельное поле старого приоритета, производный `priority` и `stay` по умолчанию — эти ожидания правятся под спецификацию (§9.5), остальные сохраняются. Неизвестная версия, битый JSON, неверные поля и позиции не перезаписываются | `harness-state-v2.mjs`: тесты «v1 ordering, projection, default config, own keys and legacy pins» и «unknown versions, malformed JSON, invalid v2 fields or positions never get replaced» | `ok` |
| H2 | **Кулдауны и парковка (§3.2):** legacy-сверка сохраняет независимый общий срок; устаревшие overlay не дают ни парковки, ни отметок breaker; парковочный сентинел мигрирует парой; `unpark` сохраняет breaker, пин, install и общий срок | `harness-state-v2.mjs`: тесты «legacy reconciliation preserves the independent whole-account timer», «stale legacy overlays contribute neither parking nor breaker timestamps», «parking sentinel migrates as a pair, and unpark preserves breaker, pin, install and whole» | `ok` |
| H3 | **Администрирование (§3.1 п. 5):** перенос на позицию и полная перестановка с выключенными и припаркованными аккаунтами (ожидание по `priority` правится: тир не меняется); неверный диапазон, дубликаты и неверный порог дают `INVALID_ARGUMENT` без изменений, неизвестная метка — `ACCOUNT_NOT_FOUND`; `enabled` меняется отдельно от порядка и увеличивает `enabledEpoch`; устаревшая ревизия даёт `STALE_REVISION`; очистка кулдаунов увеличивает версии полей | `harness-state-v2.mjs`: тест «administration reorders disabled and parked entries and changes only the requested fields» | `ok` |
| H4 | **Тир и позиция независимы (§3.1 пп. 2 и 5) — новая проверка, в эталоне отсутствует:** после миграции пула с тирами 20/10/10/5 перенос на позицию, полная перестановка и повторная нормализация (в том числе с появлением и исчезновением HOME) оставляют `priority` каждой записи прежним; смена тира оставляет `order` всех записей прежним и увеличивает `routingRevision`; тир `0`, отрицательный, дробный и нечисловой дают `INVALID_ARGUMENT` без изменений; `enable` после миграции `priority: 0` возвращает запись на прежнюю позицию с тиром по умолчанию | `harness-state-v2.mjs`: новый тест [new] (имя задаёт исполнитель этапа) | `ok` |
| H5 | **Блокировки (§3.3):** отдельные процессы одновременно коммитят администрирование, импорт, install, кулдаун, отметку использования и пины без torn JSON и потерь; add и rebind сохраняют v2-инвентарь; алиасы `realpath` сериализуются, `BUSY` наступает по пределу, убийство держателя освобождает блокировку; коммит сверки переживает сбой зеркального rename; keeper сохраняет порядок и инвалидирует только изменённые поля спутника; `spawn` синхронно выполняется под блокировкой, а `disable` отменяет попытки со старым epoch | `harness-state-v2-locks.mjs`: тесты «concurrent processes commit admin, real import, install, cooldown, use and pins», «add and rebind keep v2 inventory, disabled account state, cooldowns and pins», «realpath aliases serialize, BUSY reaches the deadline, and killing the owner releases the lock», «reconciliation commit survives a mirror rename failure and an old patch cannot revive it», «keeper preserves order and only invalidates the satellite fields the owner changed», «spawn is synchronous under the lock and disable invalidates attempts from an older epoch» | `ok` |
| H6 | **Зелёные проверки и гигиена:** `npm run typecheck`, `bb plugin build .` и все харнессы §11.2 с неизменёнными assertions проходят; `scripts/check-changed-plugins.sh` зелёный; `gitleaks` — 0 находок; в документах, коде и тестах нет внутренних имён хостов, IP-адресов, портов, домашних путей, идентификаторов тредов и проектов стенда, трейлеров соавторства; `spec_review` и ревью кода — `OK` | раздел «Как проверять» | код `0`, `0` находок |

## Новые сущности

- `plugins/bb-plugin-provider-agy/src/pool-files.ts` [new], `plugins/bb-plugin-provider-agy/src/pool-state.ts` [new] с `readPoolState` [new], `loadPoolLedger` [new], `mutatePoolState` [new], `withAccountsLock` [new].
- Поля схемы v2 и overlay по спецификации пула §12 (этап Э2); lock-файл `accounts-state.lock.sqlite` [new]; коды `INVALID_STATE` [new], `ACCOUNT_NOT_FOUND` [new], `STALE_REVISION` [new].
- Харнессы `plugins/bb-plugin-provider-agy/harness-state-v2.mjs` [new] и `plugins/bb-plugin-provider-agy/harness-state-v2-locks.mjs` [new].
- Файл: `docs/specs/acceptance/PLUG-XXX-E2.md` [new] (этот договор).

## Как проверять

Размеченного блока команд для узла `checks` в договоре нет намеренно (команды запускаются из каталога плагина).

Из `plugins/bb-plugin-provider-agy`:

```text
npm run typecheck
bb plugin build .
node --test harness-state-v2.mjs harness-state-v2-locks.mjs
```

и все харнессы спецификации пула §11.2. Из корня репозитория:

```text
scripts/check-changed-plugins.sh <base>
git diff --check <base>..HEAD
gitleaks git --log-opts="<base>..HEAD" --no-banner
```

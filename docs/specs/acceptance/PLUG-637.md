# Договор приёмки — `housekeeping`: возраст спасённой работы из ответа оркестратора (PLUG-637)

> [!WARNING]
> Код по этому договору не начинается, пока спека не прошла `spec_review` и `design_check`.

- **Нормативный текст:** [housekeeping](../housekeeping.md), ревизия 16 — §8 («Возраст спасённой работы», таблица зависимостей, «Контракт вызовов») и §11 п.27. При расхождении верна спека.
- **Источник поля:** [orchestrator §54.3](../orchestrator.md#543-ответ-housekeepingprotection), [ADR-0104](../../adr/0104-orchestrator-rescue-protection-expiry.md) (PLUG-629).
- **Решение и причины:** [ADR-0046, дополнение 2](../../adr/0046-housekeeping-policy-layer-over-native-retention.md).
- **Предыдущий договор:** [PLUG-628](PLUG-628.md). Его критерий C4 остаётся в силе для ответа без `undeliveredRescueRecordedAtMs`; открытый вопрос в его конце закрывают PLUG-629 и эта задача.

## Область кода

| Файл в `plugins/bb-plugin-housekeeping/` | Что меняется |
|---|---|
| `src/protection.ts` | Схема `housekeepingRescueOutputSchema`, заполнение `orchestratorRescueRecordedAt`, `unknownAgeIds` [new], JSDoc |
| `tests/protection.test.ts` | Тесты R1, R3–R7; тест `C4` не ослабляется |
| `tests/threads-cold-store.test.ts` | Сквозной тест R8 |

**Не менять:** `docs/**`, `plugins/bb-plugin-orchestrator/**`, `src/veto.ts`, `package.json`, `package-lock.json`.

## Критерии приёмки

Фикстуры синтетические (`t-1`, `t-2`), RPC, SDK и CLI подменяются. `ts` — значение из `undeliveredRescueRecordedAtMs`, `nowMs` задаётся тестом. «Удержан» — `evaluateThreadVeto(..., { action: "cold-store", nowMs })` даёт `allowed: false`.

| № | Проверка | Ожидание |
|---|---|---|
| R1 | Ответ с `undeliveredRescueRecordedAtMs: { "t-1": ts }`, `ts > 0` | `snapshot.orchestratorRescueRecordedAt.get("t-1") === ts` |
| R2 | Ответ старого оркестратора без поля; отдельно — с посторонними `createdAt`, `created_at`, `rescueCreatedAt` | Схема проходит, `unavailable` пуст, `orchestratorRescueRecordedAt.size === 0`, тред удержан. Существующий тест `C4` зелёный без ослабления |
| R3 | `id` есть в `undeliveredRescueThreadIds`, а его значение `0`, отрицательное или собственного ключа нет | `id` нет в `orchestratorRescueRecordedAt`, тред удержан |
| R4 | Будущее время, `ts > nowMs` | Значение сохранено в `orchestratorRescueRecordedAt`, тред удержан |
| R5 | а) Ключи, которых нет в `undeliveredRescueThreadIds`. б) `toString` и `constructor` в `undeliveredRescueThreadIds` без собственных ключей в словаре. в) `id` в `undeliveredRescueThreadIds` без собственного ключа, а `Object.prototype` на время теста содержит под этим именем положительное число (`configurable: true`, убирается в `finally`) | а) Ключей нет ни в `orchestratorRescues`, ни в `orchestratorRescueRecordedAt`. б), в) `id` есть в `orchestratorRescues`, но не в `orchestratorRescueRecordedAt`; тред удержан |
| R6 | Поле равно `null`, массиву, строке, `{ "t-1": "123" }`, `{ "t-1": NaN }`, `{ "t-1": Infinity }` | `outputSchema` отклоняет ответ, `unavailable` не пуст: fail-closed всего прохода |
| R7 | Больше 500 входных `threadIds`, один `id` в ответах двух чанков: а) два положительных времени, в обоих порядках; б) `valid → 0` и `0 → valid`; в) время есть в одном чанке, ключа нет в другом, в обоих порядках; г) прошлое время в первом чанке, будущее во втором | а) `Math.max`. б), в) `id` нет в `orchestratorRescueRecordedAt`, тред удержан. г) Сохранено будущее время, тред удержан |
| R8 | Сквозной прогон `runThreadsColdStore` с настоящим `createRpcThreadProtectionProvider`, без ручной подстановки `orchestratorRescueRecordedAt`; порог 7 суток. Архивный тред со спасённой работой: возраст записи `7 суток - 1 мс` и ровно `7 суток`. Его холодный файл возрастом `120 суток` при заданном `coldDeleteAfterDays`. Тот же тред при возрасте записи `100 суток` в `runThreadsDeleteArchived` и `runThreadsArchiveIdle` (там он не в архиве) | `7 суток - 1 мс` — удержан; ровно `7 суток` — выгружен в Phase 1. Phase 2 файл не удаляет, `deleteColdThread` не вызван. Оба остальных модуля тред удерживают |
| R9 | `tests/no-direct-bb-db.test.ts`; `git diff --name-only` относительно базы этапа | В `server.ts` и `src/**/*.ts` нет `bb.db` вне разрешённых этим тестом файлов, даже в комментарии. `package.json` и `package-lock.json` не изменены |
| R10 | После выкладки, раздел «Внедрение» | Все три отчёта — `status: "ok"`, `0` записей `unavailable` |

## Проверки

| № | Команда | Ожидание |
|---|---|---|
| E1 | В каталоге плагина: `npm test`, `npx tsc --noEmit`, `bb plugin build .` | Код 0 |
| E2 | Из корня: `NODE_ENV=test bash scripts/check-changed-plugins.sh` | Код 0 |
| E3 | `node scripts/check-docs-emails.mjs`, `gitleaks`, `git diff --check` | 0 находок |
| E4 | `git diff --name-only` относительно базы этапа | Ровно три файла из раздела «Область кода» |

## Мутации

Для каждой в отчёте — что изменено и вывод упавшего теста. После проверки мутация убрана.

| № | Мутация | Падает |
|---|---|---|
| M1 | Убрать `.optional()`; отдельно — убрать проверку `z.record(z.string(), z.number())` | R2; R6 |
| M2 | Читать `undeliveredRescueRecordedAtMs[id]` без `Object.hasOwn` | R5в |
| M3 | Перебирать `Object.entries(undeliveredRescueRecordedAtMs)` вместо `undeliveredRescueThreadIds` | R5а |
| M4 | Убрать `unknownAgeIds`: положительное время соседнего чанка перезаписывает неизвестное; отдельно — при `0` во втором чанке оставлять время первого | R7б, R7в |
| M5 | Между чанками брать `Math.min`; отдельно — первое значение | R7а |
| M6 | Не учитывать `ts > nowMs` в `Math.max`, оставляя старое время первого чанка | R7г, R4 |

> [!NOTE]
> M2 ловит именно R5в. Для `toString` и `constructor` чтение без `Object.hasOwn` возвращает функцию, её отсекает `Number.isFinite`, и R5б остаётся зелёным.

## Внедрение

Выполняет координатор после выкладки:

1. `bb plugin reload housekeeping`.
2. `bb housekeeping report --module threads.archiveIdle --json` и `bb housekeeping report --module storage.native --json` — оба критерия боевого включения из [housekeeping §10](../housekeeping.md#10-порядок-внедрения) пройдены.
3. `bb housekeeping report --module threads.coldStore --json` — `status: "ok"`, в `error` и `skippedReasons` нет причин о недоступных данных защиты. Полей `protection.*` в этом результате нет (housekeeping §8).

**Откат.** Вернуть прежнюю версию `housekeeping`: лишнее поле она не читает, треды со спасённой работой снова удержаны до решения оркестратора. Настройки не меняются.

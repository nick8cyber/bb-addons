# Договор приёмки — `provider-agy`: снимок квот `/usage` и порог `switchThreshold`, этап Э5 пула v2 (`PLUG-XXX-E5`)

Черновик. Номер задачи назначает владелец репозитория. При назначении файл переименовывается в `PLUG-<номер>.md`.

- **Вид работы:** новый локальный снимок квот и фоновый ленивый опрос `agy -p /usage`. Слои порога из Э3 начинают работать. Сверка кулдаунов ADR-0072 переходит на общий исполнитель и строгое покрытие окон. Покрытие окон действует только после миграции общего файла (v2); над v1 логика сверки остаётся прежней (§3.1 п. 4 спецификации пула), а ответ `/usage` и над v1 разбирает parser §4.1. Закрытый перечень его отличий от разбора main — §3.4 спецификации пула, «Отличия разбора ответа `/usage`», пп. 1–15: над v1 действуют пп. 1–10 и 13–15 (меняют legacy-поля `geminiResetAtMs`, `threePartyResetAtMs` или итог `null`), пп. 11–12 действуют только над v2 через покрытие окон.
- **Нормативный текст:** `docs/specs/provider-agy-account-pool.md` (ревизия 5) — §3.2 (доказательства окон `quotaCooldownWindows`; «Сверка и снятие квотных сроков» — предикат `isQuotaCooldownOnly`), §3.3, раздел «Прямые вызовы `agy`» для всех `/usage`; §4.1 (parser и сверка); §4.2 (локальное состояние, актуальность, опрос, резервация, backoff); §5 п. 2 (слои порога — в действии); §6.1 п. 3 (`/usage` до смены аккаунта); §7.1 (задачи ручного опроса и `accounts-refresh-jobs.json`, без RPC).
- **ADR:** [ADR-00XX](../../adr/00XX-provider-agy-account-pool-v2.md), решение 3; [ADR-0072](../../adr/0072-provider-agy-rotation-reset-keepalive-and-short-wait.md) сохраняется.
- **Область кода:** `plugins/bb-plugin-provider-agy/src/pool-usage.ts` [new] (`parseAgyUsageQuota` с наблюдениями по группам, сверка, воркер, резервация пробы, задачи refresh), `plugins/bb-plugin-provider-agy/src/agy-cli.ts`, `plugins/bb-plugin-provider-agy/src/accounts.ts` (сверка кулдауна по покрытию окон), `plugins/bb-plugin-provider-agy/src/pool-files.ts` (файлы снимка и задач), `plugins/bb-plugin-provider-agy/src/pool-routing.ts`, `plugins/bb-plugin-provider-agy/src/pool-state.ts`, вызовы из `plugins/bb-plugin-provider-agy/src/acp-wrapper.ts` и `plugins/bb-plugin-provider-agy/src/provider-bridge.ts`.
- **Не менять:** бюджеты ожидания и защиту keepalive ADR-0072, правила выбора Э3 (кроме источника снимка), протокол шима.
- **Область тестов:** `plugins/bb-plugin-provider-agy/harness-usage-parser.mjs` [new], `plugins/bb-plugin-provider-agy/harness-usage-probe.mjs` [new]; адаптации `harness-quota-reconcile.mjs` (сценарий 4), `harness-installs.mjs` (учёт проб `/usage`, п. 6 контракта) и стендов `fake-agy.mjs`, `fake-agy-errors.mjs`, `fake-agy-artifact.mjs`, `fake-agy-acp.mjs` (ответ на `-p /usage`) по спецификации пула §11.2 (этап Э5).
- **Вне области:** RPC `refresh` и `refresh.status`, CLI и UI (Э6); периодический опрос по расписанию.

## Контракт изменения

1. **Parser (§4.1).** Наблюдения по группам и окнам с каноническими ключами (`duration:<ms>` или `hash:<sha256>`), без сырых названий бакетов. Сигнал исчерпания выигрывает. Без достоверного reset — `resetAtMs: null`, у исчерпанного окна `exhaustedUntilMs` = наблюдение + 30 мин.
2. **Сверка (§4.1, §3.2).** Кулдаун сокращается только при подтверждении всех обязательных окон: `required`, активные `held` и ранее наблюдавшиеся исчерпанные окна. Неполный ответ может только продлить срок группы, а группа, отсутствующая в ответе, не обнуляется. Сверка одной группы не трогает другую. Сверка затрагивает запись только при чисто квотном кулдауне по предикату прежнего `isQuotaCooldownOnly` (§3.2, «Сверка и снятие квотных сроков»): парковка и открытое окно eligibility не снимаются ни в группах, ни в общем сроке, а самостоятельный квотный общий срок, перенесённый миграцией (`C > max(G, P)`), применённая сверка обнуляет независимо от покрытия окон, как прежний `reconcileAccountQuotaCooldown`; покрытие §4.1 определяет только пересчёт групп. При сокращении срока `lastUsedMs = max(lastUsedMs, now)`. Допуск пробы к записи определяется тем же предикатом (§4.2).
3. **Опрос (§4.2).** Один процесс `/usage` на каталог, резервация под lock с проверкой PID reuse. Ленивый опрос — не больше одной просроченной метки на решение, TTL 15 мин, backoff 1, 2, 4, 8, 15 мин. Таймаут убивает дерево процессов. `AGY_QUOTA_PROBE=0` выключает все режимы. Каждая проба проходит spawn-gate, а результат применяется только при неизменных `enabled`, `enabledEpoch`, привязке и версиях полей.
4. **Снимок (§4.2).** `accounts-usage.json` без токенов, сырого вывода и названий бакетов. Снимок привязан к HOME и install и инвалидируется при их замене.
5. **Порог (§5 п. 2, §4.2).** Свежее измеренное окно на пороге (§3.4) или выше переводит аккаунт в последний слой нового выбора внутри старшего свободного тира. В нижний тир порог выбор не переводит: эту часть проверяет договор Э3 (H2), здесь она не меняется.
6. **Адаптации существующих харнессов main (§11.2, этап Э5).** Ленивый опрос (§4.2) запускает `agy -p /usage` в фоне, поэтому существующие харнессы main адаптируются только так, как перечислено ниже; ожидаемые значения и имена проверок сохраняются:
   - `harness-quota-reconcile.mjs`: сценарий 4 — v2-фикстура и явное `usable`-окно `5h` в ответе `/usage` по спецификации пула §11.2;
   - `fake-agy.mjs`, `fake-agy-errors.mjs`, `fake-agy-artifact.mjs`, `fake-agy-acp.mjs`: ответ на `-p /usage` без записи в транскрипт обычных ходов;
   - `harness-installs.mjs` (набор `acp`), адаптация (б): отметка встроенного стенда, который генерирует сам харнесс, несёт поле `kind` (`"usage"` для запуска с `/usage`, иначе `"launch"`); проверка `running s2 session was NOT restarted by the rebind` считает запуски `s2` по `launchMarks()` — отметкам без проб; проверка `post-rebind launch ran s2 on the registry default binary` ищет запуск без пробы среди отметок с момента `thread/resume`; граница `s2RebindOffset` ставится сразу после завершения скрипта перепривязки, а отметки, записанные пока он выполняется, проверка привязки install принимает с любой из двух привязок `s2`. Адаптация (а) того же харнесса относится к этапу Э1 ([договор E1](PLUG-XXX-E1.md)), адаптация (в) — к этапу Э4a ([договор E4a](PLUG-XXX-E4a.md), п. 7).

## Критерии приёмки (`H1..H6`)

Имена харнессов и тестов в таблице — целевые нейтральные имена. Соответствие именам эталонной реализации — таблица в §9.5 спецификации пула, остальные имена совпадают с эталоном.

| № | Пункт | Файл и проверка | Ожидание |
|---|---|---|---|
| H1 | **Parser (§4.1):** реалистичный JSON с окнами Gemini и Claude/GPT 5h/7d и дополнительным окном, десятичные доли, суб-1%, amount-only, disabled, Go omitempty, прошедший и отсутствующий reset; нестандартные бакеты одной длительности разделены, алиасы нормализованы, неверный конверт и невалидный дубликат отклонены; все отличия от разбора main по закрытому перечню спецификации пула (§3.4, «Отличия разбора ответа `/usage`», пп. 1–15), для каждого — итог parser §4.1, а для пп. 1–10 и 13–15 также legacy-поля `geminiResetAtMs`/`threePartyResetAtMs` и `null`. Есть в тестах эталона: п. 1 (строка группы с неизвестным именем без префикса id пропускается и Gemini не приписывается) и п. 9 (отрицательная доля — неполная строка). **Новые проверки, в эталоне отсутствуют:** п. 2 (имя `third-party` → 3P); п. 3 (имя с признаками обеих групп — пропуск); п. 4 (`ChatGPT` — не признак 3P); п. 5 (id `claude-`/`gpt-` в группе Gemini → 3P); п. 6 (префикс id в другом регистре и с пробелами); п. 7 (строка без id и без распознанной длительности — неполная); п. 8 (`null`, строка и нечисловое значение остатка: с reset в будущем — неполная, а не omitempty; при валидном втором поле — неполная, а не usable); п. 10 (доля больше 1 — неполная, единственная такая строка даёт `null`); п. 11 (элемент `buckets` не объект — неполная строка); п. 12 (строка без меры — неполная); п. 13 (`reset_time` без часового пояса, только дата, RFC 2822 даёт `resetAtMs: null`, исчерпанная строка — срок наблюдение + 30 мин, omitempty — неполная); п. 14 (ISO-дата с пробелами по краям принимается); п. 15 (строки одного окна: reset неисчерпанной строки и известный reset короче 30 мин задают срок окна) | `harness-usage-parser.mjs`: тесты «parseAgyUsageQuota parses realistic 5h/7d/extra windows, decimals, sub-1%, amount, disabled, omitempty, and resets» и «parseAgyUsageQuota separates non-standard same-duration buckets, normalizes aliases, rejects bad envelopes & bad duplicates»; пп. 2–8 и 10–15 — новый тест [new] (имя задаёт исполнитель этапа) | `ok` |
| H2 | **Сверка (§4.1, §3.2):** неполное покрытие, legacy exhausted и fallback reset не сокращают срок; полное покрытие разрешает сокращение | `harness-usage-parser.mjs`: тест «reconciliation forbids shortening on incomplete coverage, legacy exhausted, or fallback reset; allows on full coverage»; `harness-quota-reconcile.mjs` целиком (сценарий 4 с v2-фикстурой по §11.2) | `ok`, `0 FAIL` |
| H3 | **Опрос и допуск (§4.2, §3.3):** один слот на host, объединение запросов, принудительные proxy и HOME, отсутствие секретов в state и логах; ленивый TTL и backoff, пропуск занятого слота, сохранение частичного ответа, malformed; пауза перед spawn-gate с выключением — 0 запусков, выключение во время пробы и конфликт версий полей отбрасывают результат, замена HOME и rebind инвалидируют снимок; таймаут убивает дерево, дедупликация и троттлинг ручного опроса, восстановление мёртвого владельца слота; `AGY_QUOTA_PROBE=0`, `BUSY` на конфликтующей задаче refresh, `JOB_NOT_FOUND` через 15 мин, отсутствующий agy или install, `disable → enable` | `harness-usage-probe.mjs`: тесты «single slot per host, coalescing, forced proxy/HOME, and zero-leak», «lazy TTL/backoff, busy-slot skip, partial preservation, and malformed handling», «spawn-gate disable, mid-probe disable, field version conflict, HOME replacement, and install rebind», «timeout kills process tree, manual refresh dedup/throttle/crash recovery, and dead slot owner recovery», «AGY_QUOTA_PROBE=0, BUSY on conflicting refresh, 15m JOB_NOT_FOUND, missing agy/install, disable->enable epoch, and mid-probe disable», «HOME replacement and satellite install change update usage snapshot and meta bindings without permanent UNAVAILABLE» | `ok` |
| H4 | **Порог в живом мосте (§5 п. 2):** после пробы `/usage` мост ACP выбирает соседа того же тира ниже порога вместо аккаунта на пороге (в фикстуре эталона все аккаунты в одном тире и стратегия `first` задана явно, при стратегии по умолчанию из §3.4 ожидание то же); стенды stream-json отвечают на `-p /usage` без записи в транскрипт обычных ходов, все прежние assertions `harness-pool.mjs` и остальных харнессов stream-json сохраняются | `harness-usage-probe.mjs`: тест «live switchThreshold integration via ACP bridge picks below-threshold sibling after /usage probe»; `harness-pool.mjs`, `harness-plug357.mjs` и харнессы stream-json §11.2 | `ok`, `0 FAIL` |
| H5 | **Предикат сверки (§3.2 «Сверка и снятие квотных сроков», §4.1, §4.2):** (1) v2 после миграции записи с самостоятельным общим сроком `C > max(G, P)`, квотным `lastError` и без `ineligibleAtMs`: ответ `parseAgyUsageQuota` с `usable` по обеим группам и полным покрытием окон допускает пробу, обнуляет `wholeAccountCooldownUntilMs` и групповые сроки, совместимый `cooldownUntilMs` становится `0`, `lastUsedMs` — `max(lastUsedMs, now)`; та же запись с ответом, где покрыта только одна группа, всё равно обнуляет общий срок, а срок непокрытой группы не сокращается; (2) кейс location: 3P-квота до `P`, затем отказ по location на Gemini до `L < P` с `ineligibleAtMs`, после миграции общий срок `0`, `gemini = L`; внутри окна eligibility проба не допускается, а прямой вызов сверки с тем же ответом `usable` запись не меняет (ни группы, ни общий срок, ни версии полей); ожиданий после окна в этом кейсе нет: срок `L` истекает не позже закрытия окна; (3) запись с самостоятельным общим сроком внутри окна eligibility и запись с парковкой сверка не меняет | `harness-usage-probe.mjs`: тест «the reconciliation predicate — an own whole timer is zeroed by an applied reconciliation; eligibility and parking are left alone» | `ok` |
| H6 | **Зелёные проверки и гигиена:** `npm run typecheck`, `bb plugin build .` и все харнессы §11.2 проходят; `scripts/check-changed-plugins.sh` зелёный; `gitleaks` — 0 находок; в документах, коде и тестах нет внутренних имён хостов, IP-адресов, портов, домашних путей, идентификаторов тредов и проектов стенда, трейлеров соавторства; `spec_review` и ревью кода — `OK` | раздел «Как проверять» | код `0`, `0` находок |

## Новые сущности

- `plugins/bb-plugin-provider-agy/src/pool-usage.ts` [new].
- Локальные файлы `accounts-usage.json` [new], `accounts-usage-meta.json` [new], `accounts-refresh-jobs.json` [new]; код `JOB_NOT_FOUND` [new]; типы `UsageRecord` [new], `GroupObservation` [new].
- Харнессы `plugins/bb-plugin-provider-agy/harness-usage-parser.mjs` [new] и `plugins/bb-plugin-provider-agy/harness-usage-probe.mjs` [new].
- Файл: `docs/specs/acceptance/PLUG-XXX-E5.md` [new] (этот договор).

## Как проверять

Размеченного блока команд для узла `checks` в договоре нет намеренно (команды запускаются из каталога плагина).

Из `plugins/bb-plugin-provider-agy`:

```text
npm run typecheck
bb plugin build .
node --test harness-usage-parser.mjs harness-usage-probe.mjs harness-pool-routing.mjs
node harness-quota-reconcile.mjs
node harness-pool.mjs
node harness-plug357.mjs
node harness-errors.mjs
node harness-artifact.mjs
```

и остальные харнессы спецификации пула §11.2. Из корня репозитория:

```text
scripts/check-changed-plugins.sh <base>
git diff --check <base>..HEAD
gitleaks git --log-opts="<base>..HEAD" --no-banner
```

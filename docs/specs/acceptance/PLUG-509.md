# Договор приёмки — `orchestrator`: маршрутизация карточек настроек в активный тред владельца, прямое применение `keepAlive`/`cacheProfiles` и окно тишины `[due, cold)` для Л1 и живой сессии Класса А (PLUG-509)

> [!NOTE]
> **Изменено PLUG-581 ([orchestrator.md §51](../orchestrator.md), r34.79).** Договор принят и не переоткрывается. Что меняется в карточке `orchestrator-settings-alert`: решение «Оставить / Вернуть» — кнопками на карточке через RPC окна настроек (§45.2 r34.67 уже перенёс его в окно настроек), срок карточки — 10 минут вместо часа, строка о подтверждении — push, а не сообщение в тред.

- **Вид работы:** изменение поведения маршрутизации глобальных уведомлений, модели применения настроек `keepAlive`/`cacheProfiles` и правил будильника `keepAlive` (нормативные документы обновлены до кода, ревизия `docs/specs/orchestrator.md` — `34.42`, `docs/specs/orchestrator-keepalive.md` — `36.2`).
- **Нормативный текст:** `docs/specs/orchestrator.md` (шапка `34.42`, строка статуса, §32.3 п.6, §35.7, §36), `docs/specs/orchestrator-keepalive.md` (§36.1, §36.2, §36.3, §36.4, §36.5 п.3, §36.6–§36.12), `docs/adr/0057-orchestrator-keepalive.md` (п.2, п.6, п.8 и дополнение `PLUG-509`).
- **Область кода:** `plugins/bb-plugin-orchestrator/server.ts`, `plugins/bb-plugin-orchestrator/src/store.ts`, `plugins/bb-plugin-orchestrator/src/keepalive.ts`, `plugins/bb-plugin-orchestrator/app.tsx`, `plugins/bb-plugin-orchestrator/src/i18n/ru.ts`, `plugins/bb-plugin-orchestrator/src/i18n/en.ts`, `plugins/bb-plugin-orchestrator/tests/keepalive.test.ts`, `plugins/bb-plugin-orchestrator/tests/workgraph-approval-mode.test.ts`, `plugins/bb-plugin-orchestrator/tests/migrations.test.ts`.
- **Миграция SQLite:** добавляется в конец `MIGRATIONS` (индекс `77`, сразу после миграции `76` `janitor_branch_pending`):
  ```sql
  ALTER TABLE keepalive_state ADD COLUMN last_human_turn_at INTEGER DEFAULT NULL
  ```

## Критерии приёмки (`P1..P6`)

| № | Пункт | Файл и имя теста | Ожидание |
|---|---|---|---|
| P1 | **Маршрутизация глобальных карточек в `last_owner_thread_id` и защита от `shadow-reconcile`:** (1) подписка `message.dispatched` на верхнем уровне `createPlugin` с `initiator === "user"` в видимом корневом треде (`t-owner`, даже с ролью `architect`/`executor`/`none` и при наличии другого `orchestrator` `t-coord`) записывает `last_owner_thread_id` и `last_owner_message_at` в `plugin_meta` (поддерживая `entry.content` и фолбэк `entry.input`); системные `[orchestrator...]`, команда `/compact` (текст и упоминание `kind: "command", name: "compact"` напрямую или в `mention.resource`), `initiator !== "user"`, `systemNotice != null`, `originPluginId != null`, скрытые/дочерние/архивные треды игнорируются; асинхронная гонка `threads.get` защищена монотонным `ownerDispatchSeq` / `appliedOwnerDispatchSeq`; (2) глобальная карточка `CRITICAL_SETTINGS` (`resolveAlertThreadId()`) доставляется именно в `t-owner`, а после архивации `t-owner` уходит на штатный фоллбэк; (3) проектно-скоупленный `resolveAlertThreadId({ projectId: "proj-a" })` не перехватывается чужим `last_owner_thread_id`; (4) в `alertActiveCoordinatorThreadIds` старый `shadow`-ряд `task_queue` (> 24 ч без реальных переходов `task_transitions` и раздач `delegations`), которому обновили `task_queue.updated_at = now`, **не** делает старого координатора `t-old` активным | `plugins/bb-plugin-orchestrator/tests/workgraph-approval-mode.test.ts`: `PLUG-509 (P1) global critical cards route to last_owner_thread_id and stale shadow-reconcile rows do not hijack alertActiveCoordinatorThreadIds` | `ok` |
| P2 | **Прямое применение `keepAlive` / `cacheProfiles` + безопасный откат и защита от `stale`:** смена `keepAlive` и `cacheProfiles` вне меню (`outside_menu`) вступает в силу на ближайшем тике `KeepAliveService` **немедленно**, без клика по карточке (ключи `keepalive_accepted:keepAlive` / `keepalive_accepted:cacheProfiles` не создаются и не читаются; `workerpool_accepted:*` `PLUG-485` не затронуты); «Оставить» закрывает актуальную карточку без мутаций БД/настроек; «Вернуть прежнее значение» откатывает настройку к `oldValue` через `revertIntents` + `recordMenuIntent` (`source: "menu"`, увеличивая ревизию и **не** открывая повторную карточку); при двух правках подряд `A → B → C` нажатие «Оставить» или «Вернуть прежнее значение» в устаревшей карточке 1 логирует `setting.card_stale` и оставляет `C`, а «Вернуть прежнее значение» в актуальной карточке 2 откатывает `C → B` | `plugins/bb-plugin-orchestrator/tests/workgraph-approval-mode.test.ts`: `PLUG-509 (P2) keepAlive and cacheProfiles apply immediately without accepted copy, revert restores oldValue via menu and rejects stale cards` | `ok` |
| P3 | **Ступень 1 правила Л1 строго в `[due, cold)`:** при `85% ≤ usageMax < 95%` (например `88%`, профиль `60/5`, `due = 55 мин`) на тиках до `due` (`1 мин`, `15 мин`, `54:59`, включая серию новых ходов владельца) `threads.compact` вызывается **0 раз**, `mode` остаётся `"warm"`; на `now >= due` (`< cold`) выполняется ровно **1** сжатие (`reason: "limit"`) и переход в `mode = "asleep"` (`sleep_reason = "limit"`, `stage: "compact"`). Ступень 2 (`≥ 95%`) даёт **0** платных вызовов и до, и после `due` (`keepalive.skip` до `due`, `asleep` `stage: "skip"` без сжатия на `due`) | `plugins/bb-plugin-orchestrator/tests/keepalive.test.ts`: `PLUG-509 (P3) L1 stage 1 fires strictly inside [due, cold) and never compacts during active dialog before due` | `ok` |
| P4 | **Живая сессия Класса А в пределах `maxWarmHours` без задач в `task_queue`:** тред `architect` (`t-arch`) и отдельно `orchestrator` (`t-coord`) с пустой локальной `task_queue`, профилем `ttlMinutes: 45, marginMinutes: 5, maxWarmHours: 3` и настоящим человеческим ходом в самом треде (включая первичный `onThreadIdle` при отсутствующей строке `classA && !state`): на паузах `40 мин`, `80 мин`, `120 мин`, `160 мин` получает штатные тёплые пинги `[orchestrator:keepalive]` (а **не** `no-open-work` сон/сжатие); системные сообщения `[orchestrator...]`, межагентные `[bb message from thread:...]` и сами пинги `[orchestrator:keepalive]` не сдвигают `last_human_turn_at`; после истечения `3 ч` (`maxWarmHours`) без новых человеческих ходов и открытых задач переходит в `mode = "asleep"` (`reason: "max-warm"`). Для Класса Б без пингов поведение остаётся прежним (`asleep` `no-open-work` на первой границе `due`, `0` пингов) | `plugins/bb-plugin-orchestrator/tests/keepalive.test.ts`: `PLUG-509 (P4) Class A threads with fresh human turn keep warm pings up to maxWarmHours without local task_queue work and ignore system/ping turns` | `ok` |
| P5 | **Железная гарантия `0` вызовов `threads.compact` при `compactAtTokens: null` + `compactOnSleep: false`:** профиль `"prov-alpha"` с `compactAtTokens: null, compactOnSleep: false` и контекстом `900_000` токенов прогоняется через все сценарии для Класса А и Класса Б: активный диалог `< due`, тёплый пинг на `due`, сон `no-open-work`, сон `max-warm`, ступень 1 Л1 (`88%` до и на `due`) и ступень 2 Л1 (`96%` до и на `due`) → `threads.compact` вызывается ровно **0 раз** | `plugins/bb-plugin-orchestrator/tests/keepalive.test.ts`: `PLUG-509 (P5) compactAtTokens null with compactOnSleep false guarantees zero threads.compact calls across all Class A and Class B scenarios` | `ok` |
| P6 | **Миграция 77, регрессия, сборка и Zero-Leak:** `MIGRATIONS[77]` добавляет `last_human_turn_at INTEGER DEFAULT NULL` в `keepalive_state`; все целевые тесты (`plugins/bb-plugin-orchestrator/tests/keepalive.test.ts`, `plugins/bb-plugin-orchestrator/tests/workgraph-approval-mode.test.ts`, `plugins/bb-plugin-orchestrator/tests/migrations.test.ts`, `plugins/bb-plugin-orchestrator/tests/boundaries.test.ts`) и полный `npm test`, `npm run typecheck`, `npm run build` в `plugins/bb-plugin-orchestrator`, `scripts/check-changed-plugins.sh` зелёные; в `plugins/bb-plugin-orchestrator/src/keepalive.ts` `0` реальных имён провайдеров; во всём диффе `0` реальных ID, имён хостов, домашних путей, секретов и трейлеров соавторства; `git diff --check <base>..HEAD` и `gitleaks git --log-opts="<base>..HEAD" --no-banner` чистые; ревизия `34.42` синхронна в строках 5 и 14 `docs/specs/orchestrator.md` | Команды в разделе «Как проверять» ниже | `ok` |

## Новые сущности

- `last_owner_thread_id`, `last_owner_message_at` — ключи `plugin_meta` последнего живого видимого корневого треда владельца (`plugins/bb-plugin-orchestrator/server.ts`);
- `isRealOwnerDispatchedEntry`, `ownerDispatchSeq`, `appliedOwnerDispatchSeq`, `ownerThreadIsLive` — предикат настоящего сообщения владельца на `message.dispatched`, монотонная защита от гонок `threads.get` и проверка видимости/живости `last_owner_thread_id` (`plugins/bb-plugin-orchestrator/server.ts`);
- `isShadowProject`, `isShadowRow`, `realAt`, `last_tr_at`, `last_del_at` — параметры и расчёт реальной свежести `task_queue` без `updated_at` и отсев застывших `shadow`-строк старше 24 ч в `alertActiveCoordinatorThreadIds` (`plugins/bb-plugin-orchestrator/src/store.ts`);
- `keepAliveRaw`, `cacheProfilesRaw` — колбэки прямого чтения актуальных настроек BB в `KeepAliveDeps` (`plugins/bb-plugin-orchestrator/src/keepalive.ts`, подключаются в `plugins/bb-plugin-orchestrator/server.ts`);
- `last_human_turn_at` — колонка таблицы `keepalive_state` (миграция `77`: `ALTER TABLE keepalive_state ADD COLUMN last_human_turn_at INTEGER DEFAULT NULL`) и поле `KeepAliveStateRow` / `keepAliveUpsert` (`plugins/bb-plugin-orchestrator/src/store.ts`);
- `isHumanTurnRequest`, `recentHumanSession`, `activeSession` — предикат настоящего человеческого хода и признаки живой/активной сессии Класса А в `plugins/bb-plugin-orchestrator/src/keepalive.ts`;
- `keepalive.settingCard.keep`, `keepalive.settingCard.revert` — ключи i18n подписей кнопок карточки критических настроек (`plugins/bb-plugin-orchestrator/src/i18n/ru.ts`, `plugins/bb-plugin-orchestrator/src/i18n/en.ts`, `plugins/bb-plugin-orchestrator/app.tsx`);
- `setKeepAliveRaw`, `setCacheProfilesRaw` — методы обновления настроек в тестовой фикстуре `createCtx` (`plugins/bb-plugin-orchestrator/tests/keepalive.test.ts`).

## Матрица легитимно обновляемых существующих тестов (§31.5)

Чтобы существующие тесты соответствовали новому нормативному контракту `PLUG-509` (удаление теневой копии `keepalive_accepted:*`, перенос ступени 1 Л1 за `due` и добавление миграции `77`), без удаления и без ослабления исходных инвариантов разрешено обновить ровно следующие места:

### 1. `plugins/bb-plugin-orchestrator/tests/keepalive.test.ts`

- **Хелпер `createCtx`** (строки `54–195`, в частности `62–66` и `159–195`): убрать `store.metaSet("keepalive_accepted:...")`; хранить `let keepAliveRaw` и `let cacheProfilesRaw` в замыкании `createCtx`, передавать `keepAliveRaw: () => keepAliveRaw` и `cacheProfilesRaw: () => cacheProfilesRaw` в `new KeepAliveService(...)` и вернуть методы `setKeepAliveRaw(raw: string | undefined)` и `setCacheProfilesRaw(raw: string | undefined)`.

| № | Точное имя теста в `plugins/bb-plugin-orchestrator/tests/keepalive.test.ts` | Текущие строки | Что и зачем обновляется (без ослабления инвариантов) |
|---|---|---|---|
| 1 | `§36.4 L1: 85% compacts and sleeps, 95% skips every provider-spending action` | `324–346` | В первой части (`usage85`, строки `325–336`): на `10 * MIN` (`< due`) проверить `ctx.compacts.length === 0` и `mode === "warm"`, затем сдвинуть часы на `+45 * MIN` (до `55 * MIN = due`), обновить `keepAliveUsageRefresh()` и вызвать `keepAlivePass()` → проверить `compacts.length === 1`, `mode === "asleep"`, `sleep_reason === "limit"`, `stage: "compact"`. Часть `usage95` сохраняется |
| 2 | `§36.12 (1,32,33) disabled/empty/invalid JSON, null limitCompactPercent and invalid thresholds` | `493–582` | На строке `496` заменить `ctx.store.metaSet("keepalive_accepted:keepAlive", raw)` на `ctx.setKeepAliveRaw(raw)`. В блоке `fallbackPass` (строки `574–582`, `85%` на дефолте `85/95`): на `T0` (`< due`) проверить `compacts.length === 0`, затем `advance(55 * MIN)` + `keepAliveUsageRefresh()` + `keepAlivePass()` → `compacts.length === 1` |
| 3 | `§36.12 (11,34,35) L1 edge cases, compactOnSleep:false on L1, zero-spend stage 2` | `842–911` | В блоках `ctx85Big` (`854–861`) и `ctxNoCompact` (`864–875`): на `5 * MIN` (`< due`) оба остаются `warm` с `0` сжатий; после сдвига на `+50 * MIN` до `55 * MIN` (`due`) + `keepAliveUsageRefresh()` + `keepAlivePass()` — `ctx85Big` делает `1` сжатие `reason: "limit"` и засыпает, а `ctxNoCompact` засыпает с `compactRequested: false` и `0` сжатий. Блоки `ctx84` и `ctx95` сохраняются |
| 4 | `§36.12 (12,29,40) L3 threshold 85% vs 84%, missing/model windows, resetsAt ISO/null/invalid` | `913–973` | На строке `921` задать `seedWarm(ctx, "coord", base - 55 * MIN)` (чтобы в момент `now = base` тред находился на границе `due` и уснул по ступени 1 Л1 с `sleep_resets_at = resetMs = base + 30 * MIN`), сохранив 1-в-1 все последующие проверки Л3 через `+30 * MIN` и проверки невалидного `resetsAt` |
| 5 | `§36.12 (18) lesson 8 resets state on re-enable and skips pre-install history` | `1080–1093` | На строках `1086` и `1088` заменить `ctx.store.metaSet("keepalive_accepted:keepAlive", ...)` на `ctx.setKeepAliveRaw(...)` |
| 6 | `§36.12 (17,20) watchdog idle_since preservation and compactionReminders suppression` | `1290–1387` | На строках `1340–1351` передать `keepAliveRaw` и `cacheProfilesRaw` напрямую в `new KeepAliveService({...})` вместо `store.metaSet("keepalive_accepted:...", ...)` |
| 7 | `review #4902: asleep thread with a model-only profile wakes on an owner turn — model from the threads.context() snapshot` | `1525–1563` | На строках `1540` и `1548` заменить `ctx.store.metaSet("keepalive_accepted:cacheProfiles", ...)` на `ctx.setCacheProfilesRaw(...)` |
| 8 | `PLUG-504 (P2) visible root Class B threads compact once before sleep without pings or L3 and wake on next owner turn` | `1851–1978` | В части 2 (`1939–1977`, ступень 1 Л1 при `88%`): задать `resetAtIso = new Date(T0 + 80 * MIN).toISOString()`; на `10 * MIN` (`< due`) проверить `compacts.length === 0` и `mode === "warm"`; затем сдвинуть ещё на `45 * MIN` (до `55 * MIN = due`), вызвать `keepAliveUsageRefresh()` + `keepAlivePass()` → `compacts.length === 1`, `mode === "asleep"`, `sleep_reason === "limit"`; затем сдвинуть за `80 * MIN` с `usedPercent: 5` и проверить `0` дополнительных вызовов `usageLimits` во сне и `0` отправок Л3 |

### 2. `plugins/bb-plugin-orchestrator/tests/workgraph-approval-mode.test.ts`

- **Хелпер `keepAliveOnHostDb`** (строки `1093–1123`): принимать доступ к актуальным настройкам `host` (`keepAliveRaw` / `cacheProfilesRaw`, читающие синхронный снимок настроек `host`), передавая их в `new KeepAliveService(...)`.

| № | Точное имя теста в `plugins/bb-plugin-orchestrator/tests/workgraph-approval-mode.test.ts` | Текущие строки | Что и зачем обновляется (без ослабления инвариантов) |
|---|---|---|---|
| 9 | `§36.11 keepalive critical cards: short title, payload values, keep writes accepted copy` | `1036–1058` | Сохранить проверки `title.length <= 160`, полного `payload` (`setting`, `newValue`, `revision`, `newValueHash`), но вместо проверки `keepalive_accepted:cacheProfiles` убедиться, что «Оставить» закрывает карточку без мутаций БД/настроек (`keepalive_accepted:cacheProfiles` в `plugin_meta` отсутствует, новое значение уже действует) |
| 10 | `§36.11 keepalive critical cards: first answer after two edits is stale and rejected` | `1060–1089` | Убрать проверки `keepalive_accepted:keepAlive`; сохранить проверку `describeSubmission` / `setting.card_stale` на карточке 1 (значение настройки остаётся `second`) и подтверждение актуальной карточки 2 на «Оставить» без мутаций (без создания `keepalive_accepted:keepAlive`) |
| 11 | `§36.12 (23) keepAlive changed outside the menu: the alarm runs on the old accepted copy until «Оставить»` | `1129–1168` | Обновить под прямой контракт `PLUG-509`: смена `keepAlive` вне меню (`enabled: true → false`) действует **немедленно** до клика по карточке (`0` пингов на 55-й минуте ещё до ответа в карточке, `keepalive_accepted:keepAlive` отсутствует, событие `setting.changed` `outside_menu` и карточка созданы); нажатие «Вернуть прежнее значение» откатывает настройку к `oldValue` с `source: "menu"` без открытия повторной карточки, после чего будильник снова пингует на `due` |
| 12 | `§36.12 (31) ${setting}: two edits in a row — «${staleAction === "keep" ? "Оставить" : "Вернуть прежнее значение"}» in stale card 1 is rejected, card 2 keeps C` | `1170–1234` | Убрать проверки `keepalive_accepted:${setting}` для всех 4 комбинаций (`{keepAlive, cacheProfiles} × {keep, revert}`); проверить немедленное действие значения `C`, отказ устаревшей карточки 1 с `setting.card_stale` без затирания `C` и закрытие актуальной карточки 2 без мутаций на «Оставить» (а откат актуальной карточки `C → B` с `source: "menu"` дополнительно покрывается в `P2`) |

### 3. `plugins/bb-plugin-orchestrator/tests/migrations.test.ts`

| № | Точное имя теста в `plugins/bb-plugin-orchestrator/tests/migrations.test.ts` | Текущие строки | Что и зачем обновляется (без ослабления инвариантов) |
|---|---|---|---|
| 13 | `§15.2 (PLUG-474): janitor_branch_pending migration is appended at the tail` | `753–774` (строка `758`) | Сохранить `assert.equal(idx, 76, ...)` и все проверки колонок/индексов `janitor_branch_pending`, убрав/обновив проверку `idx === MIGRATIONS.length - 1`, так как новая миграция `PLUG-509` (`ALTER TABLE keepalive_state ADD COLUMN last_human_turn_at INTEGER DEFAULT NULL`) добавляется в хвост массива как индекс `77`; добавить отдельный тест миграции `77` (индекс `77 === MIGRATIONS.length - 1` и наличие колонки `last_human_turn_at` в `PRAGMA table_info(keepalive_state)`) |

Все остальные существующие тесты плагина не ослабляются и не удаляются.

## Как проверять

Размеченного блока команд для узла `checks` в договоре нет намеренно (в корне репозитория нет `package.json`; команды запускаются из каталога плагина).

Из `plugins/bb-plugin-orchestrator`:

```text
npm run typecheck
npm run build
node --experimental-strip-types --import ./tests/register-hooks.ts --test tests/keepalive.test.ts tests/workgraph-approval-mode.test.ts tests/migrations.test.ts tests/boundaries.test.ts
npm test
```

Из корня репозитория (проверка диапазона коммитов выкладки, где `<base>` — `origin/main` или базовый коммит ветки):

```text
scripts/check-changed-plugins.sh
git diff --check <base>..HEAD
gitleaks git --log-opts="<base>..HEAD" --no-banner
```

Все названные тесты `P1–P5`, 13 обновлённых тестов матрицы §31.5 и весь остальной набор `npm test` должны присутствовать в выводе со статусом `ok` (упавших и пропущенных нет); `npm run typecheck`, `npm run build`, `scripts/check-changed-plugins.sh`, `git diff --check <base>..HEAD` и `gitleaks git --log-opts="<base>..HEAD" --no-banner` — код возврата `0`.

# Договор приёмки — `provider-agy`: закреплённый аккаунт, сброс лимитов и переход «старый → новый» в интерфейсе (PLUG-626)

> [!WARNING]
> Код по этому договору не начинается, пока спека не прошла `design_check` и `spec_review`.

- **Вид работы:** правка плагина `plugins/bb-plugin-provider-agy/`, новый показ, новый текст `session/replaced`, ручной выбор аккаунта и кнопка «Не ждать». В режиме «Авто» выбор аккаунта, ротация, ожидание и парковка не меняются.
- **Нормативный текст:** [provider-agy-acp](../provider-agy-acp.md), ревизия 40 — §13 (ручной выбор — §13.10), §2.1, §3, §7, §11 п. 18; [provider-agy-recovery](../provider-agy-recovery.md), ревизия 17 — §2.2.
- **ADR:** [ADR-0099](../../adr/0099-provider-agy-account-pin-and-switch-visibility.md) [new].
- **База:** `12fce24b7ea2689152f829063850897398b0111c`, `@get-bb/plugin-sdk@0.6.132`.

## Зачем

- В интерфейсе не видно, на каком аккаунте тред и какой достанется новому.
- Не видно, когда откроется квота, если тред ждёт или получил отказ.
- Нельзя выбрать аккаунт или прервать короткое ожидание, когда рядом есть свободный.
- О переезде лента говорит «this account» и «another account» — без имён, срока и пути назад.

## Область кода

| Файл в `plugins/bb-plugin-provider-agy/` | Что меняется |
|---|---|
| `src/account-status-contract.ts` [new] | Схемы, контракты RPC, `mergeAccountStatus`, `accountPillView`, `shortAccountLabel`, `formatCountdown`, `formatAccountSwitchReason` |
| `src/account-status-host.ts` [new] | `resolveBridgeDataDir`, `readHostAccountStatus`, `checkPreferredAccount`, `selectAccount`, `skipPreserveWait`, чтение и запись `thread-accounts-state.json` |
| `src/AgyAccountStatus.tsx` [new] | Плашка, поповер, строка карточки, сегмент, строки Info |
| `src/acp-wrapper.ts` | `publishAccountState`, `beginAccountSwitch`, `landAccountSwitch`, текст `session/replaced`; при сжатии он уходит из `onThreadIdentity`, а не из `runCompactSeed`; `syncPreferredAccount`, `startRotation` с `targetAccountLabel`, интервал при ожидании |
| `src/provider-bridge.ts` | То же для stream-json |
| `src/recovery.ts` | Только необязательный `goalLimit` у `buildQuotaHandoffPrompt`; без него текст прежний |
| `src/accounts.ts` | Только второй аргумент `loadLedger(dataDir, { readOnly })` |
| `host.ts`, `server.ts`, `app.tsx` | Экспорт по умолчанию; `extensionKinds`, RPC, события, выбор нового треда, два поля в `deriveProviderOptions`; регистрация показа |
| `harness-plug626.mjs` [new] | Проверки V1–V10 |
| `harness-rotation.mjs` | Одно ожидание, ниже |
| `README.md` | Новые файлы, харнесс, что показывает плашка |

**Не менять:** `pickAccount`, `planRotation`, `freeSibling`, `failOut` в части пакета §2.3 п. 19, `markAccount*`, форматы `accounts-state.json`, `accounts-overlay.json`, `conversations-state.json`, `threads-state.json`, строки журнала, `src/acp-shim.mjs`, зависимости в `package.json`, `scripts/test-harnesses.mjs` (новый харнесс подхватится сам).

### Правка `harness-rotation.mjs`

Меняется только `ineligible/context-replacement-reason` — единственное строгое `===` на текст `reason`. `<from>` и `<to>` харнесс берёт из `HOME` запусков до и после ротации, а не из константы:

```text
Account switched <from> → <to>: <from> failed Google's Antigravity eligibility check and needs Google account verification; the turn is being re-run on <to>, so the conversation context does not carry over
```

Сравнение остаётся строгим. Срока сброса здесь нет: аккаунт припаркован бессрочно. Исполнитель показывает эту правку в отчёте отдельно. Если из-за новой дельты или текста падает любая другая старая проверка, это вопрос координатору, а не повод её ослабить.

### Старые проверки, которые остаются зелёными без правок

| Проверка | Чем обеспечено |
|---|---|
| `harness-rebuild.mjs`: `rebuild/no-delta-from-the-new-child-before-the-reset` | На stream-json `publishAccountState` стоит после `session.reset`, §13.3 п. 5 |
| `harness-rebuild.mjs`: `deltas/schema-valid` | Сборщик `experimental_createBridgeDeltaEventCollector("agy")` из SDK 0.6.132 принимает `extension.state` вида `provider-agy/account-state` без ошибки схемы. Проверено запуском 29.12: одно событие `thread/extensionState/updated` |
| `harness-rebuild.mjs`: `rebuild/order-replaced-identity-reset` | На stream-json `session/replaced` по-прежнему уходит до запуска процесса |
| `harness-rotation.mjs`: `parked/compact-restore-notice-honest` (`/parked/iu`) | Строка (c) §13.8: `account <owner> is parked` |
| `harness-rotation.mjs`: `compact-fallback/replaced-notices`, `compact-fallback/restore-notice` | Тексты сжатия без смены аккаунта не меняются |

Сборщик отвергает вид без приставки плагина, пропущенный `payload` и `undefined` внутри него. Форму `payload` он не проверяет, поэтому `harness-plug626.mjs` прогоняет каждую дельту ещё и через `agyAccountStateSchema`.

## Критерии приёмки

Харнесс офлайн, на `fake-agy-acp.mjs` и `fake-agy.mjs`, каталоги через `trackedMkdtemp`. Метки `a1`, `a2`, `a3`, `alpha@example.com`, `beta@example.com`, тред `thr_demo`. Настоящий `agy` не запускается.

**V1. Живое состояние** (`extension.state` вида `provider-agy/account-state` и `thread-accounts-state.json`)

| № | Проверка | Ожидание |
|---|---|---|
| V1.1 | Старт на `a1` | Дельта после строки `thread/identity`: `mode: "pool"`, `accountLabel: "a1"`, `status: "active"`, поля перехода `null`. В файле та же запись. Каждая дельта проходит `agyAccountStateSchema` |
| V1.2 | Тред с историей, квота со сбросом через несколько секунд | `waiting-preserve`, `accountLabel: "a1"`; `waitUntilAtMs` — время в будущем, а не длительность. После повтора — `active`, перехода нет |
| V1.3 | Квота с длинным сбросом, свободен `a2` | `a2`, `previousAccountLabel: "a1"`, `switchReason: "quota"`, `switchedAtMs` задан, `previousResetAtMs` равен кулдауну `a1` в леджере. До `thread/identity` на `a2` дельт с `a2` нет |
| V1.4 | Продолжение V1.3: два успешных хода | История перехода в последней дельте и в файле цела. Второй ход с тем же состоянием новой дельты не даёт |
| V1.5 | Весь пул охлаждён | `cooling`, `resetAtMs` в будущем. Дельта — отдельной нотификацией после пакета §2.3 п. 19, сам пакет прежний |
| V1.6 | Отложенный `thread/start`, затем открывается `a2` | Сначала `deferred` на `a1` после временного id, затем переход `a1 → a2`. `session/replaced` нет |
| V1.7 | Отказ квоты на этапе сжатия, сид уходит на `a2` | Переход `a1 → a2`, `switchReason: "quota"` |
| V1.8 | ACP: `thread/discard`; отдельно — 2 001 запись в файле | Запись треда удалена; осталось 2 000, вытеснена самая старая по `updatedAtMs` |
| V1.9 | Stream-json: старт, ротация `a1 → a2`, успешный ход | То же, что в V1.1, V1.3 и V1.4. После каждого `thread/identity` дельта состояния, если она есть, идёт только за `session.reset` |
| V1.10 | Stream-json: процесс умер после хода, следующий ход поднимает новый, между ними единственный аккаунт пула охлаждён | Между запуском нового процесса и его `session.reset` дельт состояния нет, новое состояние — сразу после. Все дельты принимает сборщик SDK |
| V1.11 | Stream-json: `thread/discard` | Ответ `METHOD_NOT_FOUND`, как раньше; запись в файле цела |

**V2. Перезапуск и самопереход**

| № | Проверка | Ожидание |
|---|---|---|
| V2.1 | После V1.3 — новый процесс моста и `thread/resume` | Первая дельта: `a2` с прежними четырьмя полями перехода |
| V2.2 | Запись файла говорит `a3`, владелец разговора — `a2` | Дельта: `a2`, поля перехода `null` |
| V2.3 | Первый ход, на `a1` короткая квота, старт на `a2` падает после её сброса, ход возвращается на `a1` | Перехода нет ни в дельте, ни в файле; `reason` не содержит `Account switched` |
| V2.4 | `a1 → a2 → a3`, `a2` не поднялся | Один переход `a1 → a3` с причиной ухода с `a1` |
| V2.5 | Ротация отложенного `resume` не удалась | Показан владелец `a1`, перехода нет |
| V2.6 | ACP: новый `thread/start`, `a1` отказал до `thread/identity` — по модели и отдельно по парковке, старт повторён на `a2` | Первая дельта: `a2`, четыре поля перехода `null`; `session/replaced` нет. Тот же отказ на `thread/resume` даёт переход `a1 → a2` |

**V3. Текст `session/replaced`**

| № | Проверка | Ожидание |
|---|---|---|
| V3.1 | ACP, ротация хода: `quota`, `validation-required`, `tos-disabled`, `ineligible`, `auth-dead`, `model` | Начало `Account switched a1 → a2: `, причина по таблице §13.8, верное продолжение |
| V3.2 | ACP, `thread/resume` через `resumeOnSibling`: те же причины и `install` | То же с продолжением `resumed conversation <id> continues on a2` |
| V3.3 | Stream-json: ротация хода по `quota` и `ineligible`, возобновление на припаркованном и охлаждённом владельце, перезапуск пропавшего процесса | То же |
| V3.4 | `quota` и `ineligible` с кулдауном 2 ч; отдельно бессрочные парковки и `model` | Есть `(resets at <ISO>)`, время равно `previousResetAtMs`; у вторых срока нет |
| V3.5 | Все `reason` из V3.1–V3.3 и V3.7–V3.13 | Нет `this account`, `the session's account`, `another account`, `free sibling`, абсолютных путей. У причины `validation-required` без отказа допуска нет слова `eligibility` |
| V3.6 | Сжатие без смены аккаунта; повтор на том же аккаунте | Прежние тексты без приставки |
| V3.7 | ACP, сжатие: сид на `a1` отказал на старте (квота; парковка), поднялся `a2` | Ровно одно `session/replaced`, строка (a) §13.8 целиком. Идёт после ответа `a2` на `session/new` и до строки `thread/identity`, `providerThreadId` — новый |
| V3.8 | ACP, сжатие: квота на пересказе у `a1`, `a2` отказал на старте, поднялся `a3` | Ровно одно `session/replaced`: `Account switched a1 → a3: …`. `a2` в ленте нет. Переход в состоянии тот же |
| V3.9 | ACP, сжатие: квота на пересказе у `a1`, `a2` поднялся, его первый сид упал с обычной ошибкой, повтор на `a2` | Два `session/replaced`, приставка только у первого |
| V3.10 | ACP, сжатие: сиблинг не поднялся, других нет | `session/replaced` с `Account switched` нет, есть честная ошибка |
| V3.11 | Stream-json, сжатие со сменой аккаунта: `wakeAccountRetry` на сиде; возврат, когда владелец припаркован, охлаждён или его установка недоступна; возврат `a2 → a1` | Строки (b), (c) и (d) §13.8 целиком. Нет `free sibling`. При возврате `a2 → a1` `switchReason: null`, `previousAccountLabel: "a2"` |
| V3.12 | Stream-json, сжатие: сид уже на `a2`, владелец `a1` припаркован, сиблингом снова выбран `a2` | Строка (c) без приставки, нового перехода нет |
| V3.13 | Stream-json: объявленный `a2` умер до `init`, ход ушёл на `a3` | Два уведомления: `a1 → a2` и `a1 → a3`. В состоянии один переход `a1 → a3` |

**V4. Host RPC** (вызов `default.handlers.accountStatus` из `dist/host.js` с подставленным `experimental_paths.dataDir`)

| № | Проверка | Ожидание |
|---|---|---|
| V4.1 | `dataDir` — `…/host-data`, данные в соседнем `…/bridge-data`; `dataDir` — сам `…/bridge-data`; задан `AGY_BRIDGE_DATA_DIR` | Данные найдены во всех трёх случаях |
| V4.2 | Каталога `bridge-data` нет | `poolConfigured: false`, `accounts: []`, ошибок нет, каталог не создан |
| V4.3 | Старый тред: есть `threads-state.json` и `conversations-state.json`, нет `thread-accounts-state.json` | `pinnedAccountLabel` верен, `threadState: null` |
| V4.4 | Есть только `thread-accounts-state.json`; отдельно — обе метки различаются | Метка из файла; во втором случае — более свежая |
| V4.5 | Новый тред: `gemini-*` и `claude-*`, у `a1` охлаждена только группа `3p` | Для `gemini` — `a1`, для `claude` — `a2`. Результат равен `pickAccount` |
| V4.6 | Шесть аккаунтов, по одному на статус; аккаунт с `priority: 0` и парковкой сразу | Статусы и их порядок по §13.5 |
| V4.7 | `nextCandidateLabel`: сиблинг свободен; все охлаждены | Метка; `null`, а `earliestPoolResetAtMs` — ближайший срок |
| V4.8 | Снимок каталога до и после 20 вызовов, в общем файле есть старые `conversations` | Список файлов, содержимое, `mtimeMs` и `lastUsedMs` прежние. Дочерних процессов нет |
| V4.9 | В фикстуре токен, `proxy` с паролем, путь `bin`, `env` установки, `lastError` со ссылкой, `parkedReason: "/srv/demo"` | Ни одной из этих строк и ни одного абсолютного пути в JSON ответа. `parkedReason` — `other` |
| V4.10 | 10 аккаунтов, 2 000 тредов, 100 вызовов после первого | Медиана меньше 5 мс |
| V4.11 | Экспорты `dist/host.js` | `default`, `experimental_providerBridge`, `contextRecoveryHint`, `HANDOFF_FILES_HINT` |

**V5. Мутации** — таблица ниже: падает каждая.

**V6. Показ и сервер**

| № | Проверка | Ожидание |
|---|---|---|
| V6.1 | `accountPillView` — каждая строка таблицы §13.7, оба столбца | Текст совпадает. При остатке не больше `preserveWaitMs` `↻` нет |
| V6.2 | `mergeAccountStatus`: `live` свежее; RPC свежее с той же меткой; RPC свежее с другой; срок прошёл; `previousAccountLabel: "a2"` при `switchReason: null` | По правилам §13.7. В последнем случае переход показан |
| V6.3 | `shortAccountLabel`, `formatCountdown`: `alpha@example.com`; локальная часть в 30 символов; две метки с одной локальной частью; 45 с, 12 мин 5 с, 3 ч 12 мин, 2 дня 4 ч | Не длиннее 18 символов с `…`; одинаковые короткие формы не дают `alpha → alpha`; форматы §13.7 |
| V6.4 | `dist/server.js` с поддельным `bb`: тред `codex`; известный хост не в сети; хост неизвестен; вызов хоста упал | Без вызова хоста; `hostAvailable: false` без подмены другим хостом; первый подключённый не `ephemeral`; `hostAvailable: false` без исключения |
| V6.5 | Десять событий за 400 мс; затем `onDispose` | Не больше двух `experimental_invalidate(["agy:account-status"])`; после снятия — ни одного |
| V6.6 | `dist/app.js` | Собран, нет `node:fs`, `node:path`, `node:os` |
| V6.7 | `dist/server.js` с поддельным `bb`: `model: null` у треда `agy`; `defaultExecutionOptions` упал; `model` задан; тред `codex`; клиент прервал запрос | На хост уходит модель следующего хода; `null`; заданная модель без лишнего вызова; `defaultExecutionOptions` не вызван. `include` — ровно `environment`. `host.call` получил `signal`, после прерывания журнал чист |

**V7. Ручной выбор в существующем треде** (§13.10)

| № | Проверка | Ожидание |
|---|---|---|
| V7.1 | ACP: тред на `a1`, `selectAccount("a2")`, затем ход длиннее 2 000 символов | До хода тред на `a1`, новых процессов нет. На ходе — один запуск на `a2` и один ход со сводкой `[quota-rotation-handoff]`; в `GOAL` всё сообщение, есть последний текст агента и `CONTEXT RECOVERY` |
| V7.2 | Лента и состояние после V7.1 | Одно `session/replaced`, целиком: `Account switched a1 → a2: switched manually in composer; the turn continues on a2 with a summary handoff of the previous conversation`, `contextLost: true`. В состоянии `switchReason: "manual"`, `previousAccountLabel: "a1"`, `preferredAccountLabel: "a2"` |
| V7.3 | Второй ход после V7.1 | Сводки в нём нет, повторного переезда нет |
| V7.4 | `selectAccount(null)` на `a2`, затем ход | Тред остаётся на `a2`, `preferredAccountLabel: null`, `session/replaced` нет |
| V7.5 | ACP: выбор сделан, пришёл `thread/resume`; отдельно `a2` отказал на старте | Возобновление на `a2`, первый ход со сводкой. Во втором случае возобновлён прежний разговор на `a1`, выбор сброшен |
| V7.6 | Выбор сделан, следующий ход — `[orchestrator:keepalive]`; отдельно `/compact` | Ход на `a1`, выбор цел и срабатывает на следующем обычном ходе |
| V7.7 | Выбор во время идущего хода, второй ход ждёт в очереди | ACP: второй ход уходит на `a2`. Stream-json: второй — на `a1`, следующий на свободной сессии — на `a2` |
| V7.8 | ACP: `a2` не запустился, свободен `a3`; отдельно свободен только `a1`; отдельно никого | `a1 → a3`, `switchReason: "manual-fallback"`, в `reason` — `the account a2 selected in composer could not start`; перехода нет, новый разговор на `a1`; честный отказ. Выбор везде сброшен |
| V7.9 | Stream-json: V7.1–V7.4; возобновление со сделанным выбором | То же. `thread/resume` проходит на `a1`, первый ход переезжает со сводкой. `threads-state.json` не создан |
| V7.10 | `default.handlers.selectAccount` и `skipPreserveWait` из `dist/host.js`: снимок каталога до и после, в общем файле есть старые `conversations` | Изменился только `thread-accounts-state.json`. Содержимое и `mtimeMs` остальных прежние, `conversations-state.json` не появился, дочерних процессов нет |
| V7.11 | `selectAccount`: неизвестная метка, `priority: 0`, парковка, нет установки, пул выключен | `ok: false` и `reason` по §13.10, файл не изменён |
| V7.12 | Мост перезаписал файл старым снимком сразу после `rename` в `selectAccount` | Запись повторена, выбор в файле. При постоянной перезаписи — `ok: false`, `write-failed` |
| V7.13 | Отложенный `start` с временным id, выбран свободный `a2`, затем ход | Старт на `a2`, исходный запрос без сводки, `session/replaced` нет; ни этот, ни следующий ход не завёрнуты в сводку |

**V8. Лимит на выбранном вручную аккаунте**

| № | Проверка | Ожидание |
|---|---|---|
| V8.1 | Тред на выбранном `a2`: длинная квота; парковка; отказ модели; свободен `a3`. Оба транспорта, кроме модели — она только на ACP | `Account switched a2 → a3: …` с настоящей причиной, `preferredAccountLabel: null` в дельте и файле |
| V8.2 | После V8.1 сервер снова присылает прежний выбор `a2` со старым штампом | Выбор остаётся `null`, обратного переезда нет |
| V8.3 | То же, часы сервера впереди хоста на 5 минут | Как в V8.2 |
| V8.4 | Короткая квота на выбранном `a2` | Ожидание на `a2`, выбор цел |
| V8.5 | Длинная квота на выбранном `a2`, свободных нет | Обычный отказ, выбор цел |
| V8.6 | Выбран `a2`, к ходу он охлаждён, припаркован или не умеет модель | Ход на `a1`, выбор сброшен, `session/replaced` нет |
| V8.7 | Тред на `a1`, выбран `a2`, на `a1` длинная квота посреди хода, свободны `a2` и `a3` с большим приоритетом | Переезд на `a2`, причина `quota`, выбор цел |

**V9. Выбор для нового треда** (V9.1–V9.6 — `dist/server.js` с поддельным `bb`)

| № | Проверка | Ожидание |
|---|---|---|
| V9.1 | Выбран `a2`; `thread.created` видимого корневого треда `agy`; `deriveProviderOptions` для него и для следующего нового треда | У первого — `preferredAccountLabel: "a2"` и штамп, у второго полей нет |
| V9.2 | До пользовательского треда созданы: дочерний; с `originPluginId` `orchestrator`, `advisor`, `handoff`, `side-chat`; ответвлённый; скрытый; тред другого провайдера; тред другого проекта | Ни один выбор не получил. Созданный после них пользовательский — получил |
| V9.3 | Давний тред без `thread.created` шлёт первый ход после перезагрузки плагина | Выбор не забран |
| V9.4 | Выбран `a2`, создан T1; до его первой команды выбран `a3`, создан T2 | T1 — `a2`, T2 — `a3` |
| V9.5 | Прошла 31 минута; `accountLabel: null`; `projectId: null`; хост не в сети | Выбора нет; запись удалена; `no-project`; `host-unavailable` |
| V9.6 | `deriveProviderOptions` раньше `thread.created` | В первой команде полей нет, во второй есть |
| V9.7 | Мост, оба транспорта: `thread/start` с выбором `a2`, у `a1` больший приоритет; отдельно `a2` охлаждён, припаркован, без модели (ACP), неизвестен | Старт на `a2`, выбор цел. В остальных случаях — `pickAccount`, выбор `null`. Полей перехода и `session/replaced` нет нигде |

**V10. «Не ждать»**

| № | Проверка | Ожидание |
|---|---|---|
| V10.1 | ACP: `waiting-preserve` на `a1`, свободен `a2`, `skipPreserveWait` | Не позже чем через 2 с старт на `a2`. Исходный запрос в сводке, у хода один `turn.open` и одна граница, `switchReason: "quota"`, есть `resets at` |
| V10.2 | Stream-json: то же | То же, ход повтора один |
| V10.3 | Во время ожидания `selectAccount("a3")`, свободны `a2` и `a3` | Переезд на `a3`, `switchReason: "manual"`, выбор цел |
| V10.4 | `skipPreserveWait`, свободных нет; затем `a2` освободился до срока; отдельно не освободился | Ожидание не прервано и отказа нет; переезд на `a2` на ближайшем такте; иначе обычный повтор на `a1` |
| V10.5 | Просьба с прошлого ожидания, началось новое | Новое ожидание не прервано |
| V10.6 | Остановка треда, `discardSession`, закрытие моста во время ожидания | Интервал снят, процесс завершается сам |
| V10.7 | Ожидание без просьбы, файл не меняется | Файл не перечитывается, проверяется только `stat` |

**Живая проверка координатором после выкладки** (офлайн не покрывается):

1. Плашка видна у треда `agy` и у нового треда и отсутствует у треда другого провайдера.
2. В компактном композере над ним виден сегмент; в широкой панели есть строка карточки, а сегмента нет.
3. Отсчёт идёт, поповер читается в светлой и тёмной теме, полная метка копируется.
4. Во вкладке Info есть `Antigravity account`, а после переезда — `Last account switch`.
5. Тред, начатый до выкладки, показывает аккаунт до первого нового хода.
6. У треда другого провайдера из бокового списка слоты вне композера не шлют `accountStatus` (вкладка Network).

7. Нажатие на аккаунт в поповере: в существующем треде переезд со следующим сообщением, в новом — старт на выбранном.
8. Выбор для нового треда, затем запуск работника оркестратора в том же проекте: выбор остался у композера. Проверяет и порядок `thread.created`, который договором SDK не обещан.
9. «Не ждать» на живом ожидании, если такое случится.

**Красные на старом коде:** V1–V4 и V6–V10 целиком, кроме V3.6. V3.6 ловит слишком широкую правку.

## Мутации

Для каждой в отчёте — что изменено и вывод упавшей проверки; после проверки мутация убрана. Перед прогоном нужна пересборка.

| № | Мутация | Падает |
|---|---|---|
| 1 | `resolveBridgeDataDir` возвращает `host-data` как есть | V4.1 |
| 2 | Не читаются `threads-state.json` и `conversations-state.json` | V4.3 |
| 3 | Нет сравнения `from === accountLabel` при завершении перехода | V2.3 |
| 4 | История сбрасывается на `completed`; отдельно — не восстанавливается при старте сессии | V1.4; V2.1 |
| 5 | В `rotationReason` возвращён текст с `this account` | V3.1, V3.5 |
| 6 | `readHostAccountStatus` вызывает `markAccountUse` и `saveLedger` | V4.8 |
| 7 | `loadLedger` без `readOnly` | V4.8 |
| 8 | Публикация внутри `onThreadIdentity`, до строки `thread/identity` | V1.1 |
| 9 | `waitUntilAtMs` берётся из `session.waitUntilMs` | V1.2 |
| 10 | Каждый шаг цепочки записывается как отдельный переход | V2.4 |
| 11 | Нет `beginAccountSwitch` в `handleCompactClassifiedError` | V1.7 |
| 12 | Нет сравнения с последним отправленным состоянием | V1.4 |
| 13 | Дельта состояния положена внутрь квотного пакета | V1.5 |
| 14 | В ответ добавлены `lastError`, `proxy` или путь `bin` | V4.9 |
| 15 | При известном хосте не в сети берётся первый подключённый | V6.4 |
| 16 | Контракт импортирует `src/accounts.ts` | Сборка: `Could not resolve "node:fs"` |
| 17 | Stream-json: `publishAccountState` между `thread/identity` и `session.reset` | V1.9, V1.10 |
| 18 | `runCompactSeed` снова шлёт `session/replaced` до `synthThreadStart` | V3.8, V3.10 |
| 19 | Приставка ставится и без завершённого сейчас перехода | V3.9 |
| 20 | `beginAccountSwitch` вызван в `retryDaemonSession*` при `pending.kind === "start"` | V2.6 |
| 21 | Наличие перехода определяется по `switchReason !== null` | V6.2 |
| 22 | Выбор не читается перед ходом | V7.1 |
| 23 | Перед ручной ротацией ставится `needsHandoff = true` | V7.13 |
| 24 | `goalLimit` не передаётся при `manual` | V7.1 |
| 25 | `selectAccount` вызывает `loadLedger` без `readOnly` или `saveLedger` | V7.10 |
| 26 | Нет проверки после записи | V7.12 |
| 27 | Выбор не сбрасывается, когда тред ушёл на другой аккаунт | V8.1 |
| 28 | Штамп сброса — просто `Date.now()` | V8.3 |
| 29 | Не проверяются `parentThreadId` и `originPluginId` | V9.2 |
| 30 | Выбор забирает `deriveProviderOptions` при первом появлении треда | V9.3, V9.4 |
| 31 | Такт не смотрит на `skipWaitRequestedAtMs` | V10.1, V10.2 |
| 32 | Ожидание отменяется до поиска цели | V10.4 |
| 33 | Просьба не сравнивается с `waitStartedAtMs` | V10.5 |
| 34 | `[orchestrator:keepalive]` применяет выбор | V7.6 |

Обязательны 1–6, 22, 25, 27, 29–32, остальные закрывают места, где ошибиться легче всего. Пропуск любой из остальных объясняется в отчёте.

## Как проверять

Из `plugins/bb-plugin-provider-agy`:

```text
npx --no-install tsc --noEmit
bb plugin build .
node harness-plug626.mjs
npm run test:harnesses
```

Сборка даёт `dist/server.js`, `dist/host.js` и `dist/app.js`. Полный прогон — 27 из 27: сейчас 26 запусков (25 файлов, `harness-installs.mjs` дважды), новый харнесс добавляет один.

Из корня репозитория:

```text
NODE_ENV=test bash scripts/check-changed-plugins.sh
node scripts/check-docs-emails.mjs
git diff --check
gitleaks git --redact --log-opts="origin/main..HEAD"
```

Харнесс импортирует `src/account-status-contract.ts` напрямую, поэтому нужен Node 22.18 или новее.

**Zero-Leak.** В документах, коде, тестах, коммитах и карточке нет настоящих почтовых адресов, токенов, паролей, id тредов и имён хостов.

## Уточнения к постановке

Найдены при сверке с кодом и типами SDK. Спека следует им.

1. **`tags` — функция,** а не массив: `tags: () => ["agy:account-status"]`.
2. **`onThreadIdentity` срабатывает до отправки `thread/identity`.** Публикация внутри неё нарушила бы порядок из постановки, поэтому она стоит сразу после отправки строки.
3. **`loadLedger` пишет на диск** при непокрытых старых пинах. Для чтения нужен режим `readOnly`.
4. **`session.waitUntilMs` — длительность,** а не время. Для показа заведено отдельное поле.
5. **`allowSameAccount = true` сейчас никто не передаёт.** Самопереход возможен через цепочку `a1 → a2 → a1`; её и проверяет V2.3.
6. **Точек смены аккаунта больше, чем в постановке:** ещё `handleCompactClassifiedError`, а на stream-json — `rotateCooldownAccount` и `restoreCompactConversation`. Тексты без имён есть и в `enqueueTurn`.
7. **В цепочке старый аккаунт — первый,** на котором тред работал, а не последний `movedFrom`.
8. **`threads-state.json` пишет только ACP,** а при заново начатом треде он может отставать. Поэтому при расхождении с `thread-accounts-state.json` берётся более свежая запись.
9. **Меньше 5 мс — только с кешем.** На рабочем объёме чтение пяти файлов без кеша заняло 8,7 мс по медиане. Норма относится к вызовам после первого.
10. **`↻` не показывается перед коротким ожиданием.** До `preserveContextWaitMinutes` мост ждёт на том же аккаунте.
11. **Не подтверждено типами SDK:** что действия плагинов скрыты в компактном композере. Взято из постановки, проверяется вживую.
12. **`include: "environment,executionOptions"` не работает.** Сервер отвечает `invalid_request`, `Invalid include`, поля нет и в типах SDK 0.6.132. Модель для слотов вне композера берётся отдельным `bb.sdk.threads.defaultExecutionOptions`, §13.6 п. 2.
13. **`thread/discard` есть только на ACP.** На stream-json записи убирает вытеснение, §13.3 п. 9.
14. **`rotateCooldownAccount` срабатывает не только на парковку,** но и на квоту и недоступную установку. Поэтому строка (c) §13.8 называет настоящее состояние владельца, а не всегда `is parked`.

Найдены при сверке дополнения о ручном выборе:

15. **`configure` идёт раньше `deriveProviderOptions`, но этого мало.** Порядок внутри команды строгий, однако первая команда может уйти через минуты после создания треда. Поэтому выбор забирает `thread.created`, а `bb.agents.configure` и `humanThreadIds` не нужны, §13.10.
16. **`side-chat` выбор не забирает.** Это ответвление со своим `originPluginId`, из композера нового треда оно не создаётся.
17. **`needsHandoff = true` перед `startRotation` не нужен:** сводку уже строит `queueHandoffTurn`. Флаг ставит только `resumeOnSibling`.
18. **Сводка обрезает сообщение до 2 000 символов.** При ручном выборе это потеря ввода, отсюда `goalLimit`.
19. **`threads-state.json` на stream-json не обновляется:** этот транспорт его не ведёт.
20. **Общий файл леджера называется `accounts-state.json`,** а не `accounts.json`.
21. **Добавлены поле `preferredAccountUpdatedAtMs` в состояние и причина `manual-fallback`.** Без первого интерфейс не поймёт, чей выбор свежее, без второй лента припишет пользователю чужой выбор.
22. **Stream-json применяет выбор на первом ходе, а не на `thread/resume`:** при возобновлении там нет сводки.

## Вне объёма

- Снятие парковки, сброс кулдауна и смена приоритета из интерфейса.
- Перенос истории разговора между аккаунтами: переезд идёт по сводке.
- Остаток квоты в процентах: сверка `/usage` остаётся за §2.3 п. 16 и `bb-plugin-usage-pro`.
- Полная история переходов: хранится только последний.
- Уведомление владельцу о парковке (§2.4).
- Перевод интерфейса и замена `experimental_*` на стабильные имена.

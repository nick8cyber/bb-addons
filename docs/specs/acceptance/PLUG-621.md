# Договор приёмки — `provider-agy`: автоповтор по лимитам через `provider-retry`, защита кулдауна и очереди (PLUG-621)

> [!WARNING]
> Код по этому договору не начинается, пока спека не прошла `design_check` и `spec_review`.

- **Вид работы:** правка плагина `plugins/bb-plugin-provider-agy/`, смена поведения.
- **Нормативный текст:** [provider-agy-acp](../provider-agy-acp.md), ревизия 37 — §2.3 п. 19 (основной контракт), пп. 13, 16, 17, §3, §4, §7, §11 п. 15; [provider-agy-recovery](../provider-agy-recovery.md), ревизия 15 — таблица §2 и §3.
- **ADR:** [ADR-0072](../../adr/0072-provider-agy-rotation-reset-keepalive-and-short-wait.md), «Дополнение 29.12».

## Зачем

Когда квота кончается у всего пула, тред должен сам продолжить работу после открытия окна. Сейчас `provider-retry` отклоняет повтор: срок окна приходит после закрытия хода, а на ещё не открытый ход обёртка отвечает `-32000`. Часть таких ходов вместо этого ждёт до 55 мин в памяти, где ожидание не видно и теряется при перезапуске.

## Область кода

| Файл | Что меняется |
|---|---|
| `src/acp-wrapper.ts` | `failOut`, `failOutModel`, `emitRateLimits`, `startRotation`, `planRotation`, `handleClassifiedError`, `handleCompactClassifiedError`, `handlePreOpenTurnError`, `drainQueue`, `queueHandoffTurn`, `schedulePreserveContextWait`, `onTurnBoundary`, `processDeltaLine`, `handleTurnStart`; `scheduleWaitRetry` удаляется |
| `src/accounts.ts` | `clearAccountGroupQuotaCooldown`, `reconcileAccountQuotaCooldown`, `loadLedger`, `saveLedger` |
| `src/provider-bridge.ts` | Порядок и срок `provider.rateLimits`, `Turn.startedAtMs` [new], вызов `clearAccountGroupQuotaCooldown` |
| `README.md` плагина | Описание ожидания и автоповтора: на ACP и на stream-json порознь |
| `fake-agy-acp.mjs`, `harness-*.mjs` | Фикстуры и проверки ниже; сборка коммитится обычным порядком проекта |

> [!IMPORTANT]
> **Три места, где очевидная правка ломает плагин.**
>
> 1. Мост SDK после ошибки промпта не шлёт `turn.boundary`. Замена `settlesTurn: true` на `false` в пробросе без своей границы оставит ход открытым навсегда.
> 2. В `onSettled` повтора ветка сбоя выполняется только при `status === "failed"`. Если просто сохранить признак открытого хода до сброса, она сработает и после успешного повтора и запустит лишнюю ротацию.
> 3. К моменту `onSettled` граница сбоя уже ушла клиенту. Без её удержания ротация пойдёт в закрытом ходе.

**Не менять:** правила выбора аккаунта, парковки и предохранителя; `wait-preserve` и его пороги; `skipKeepaliveOnQuota`; имена и значения по умолчанию `AGY_AUTO_RETRY_MAX`, `AGY_AUTO_RETRY_MAX_WAIT_MS`, `AGY_PRESERVE_CONTEXT_MAX_WAIT_MS` и настройки `preserveContextWaitMinutes`; набор полей `accounts-state.json` и `accounts-overlay.json`; автоповтор stream-json (`scheduleAccountRetry`); ответы на `thread/start` и `thread/resume`.

## Критерии приёмки

Фикстуры только синтетические: метки `a1`, `a2`, тред `thr_demo`, время в UTC. «Пакет» — одна нотификация `thread/delta` с порядком из §2.3 п. 19.

| № | Проверка | Ожидание |
|---|---|---|
| R1 | **Квота в открытом ходе.** Промпт принят, `agy` отвечает квотой, свободного сиблинга нет. Формы: ошибка со сроком, ошибка без срока, маркер квоты текстом ответа | Пакет `provider.rateLimits` → `provider.error` → `turn.boundary (failed)` без второго `turn.open`. `resetsAtMs` — конечное число во всех формах, `errorInfo` 429, `settlesTurn: false`. Граница одна |
| R2 | **Квота до открытия хода в пуле.** `turn/start` на охлаждённом аккаунте, все сиблинги охлаждены | На запрос один `result` с `threadId`, `error` нет. Пакет с `turn.open`. `input.accepted` с этим `clientRequestId` нет |
| R3 | **Срок и текст.** `a1` отказывает с `Resets in 5h`, `a2` открывается через 20 мин. Пути: отказ в полёте; `turn/start` на охлаждённом; носители модели охлаждены | `resetsAtMs` — конец кулдауна `a2` с погрешностью до 15 с. В тексте `earliest window reopens at <ISO>` с тем же временем |
| R4 | **Очередь при входе в блок.** За открытым ходом стоят неподтверждённый `turn/start`, `alreadyAcked` steer и пинг `[orchestrator:keepalive]` | Одна дельта `provider.rateLimits`, порядок ходов как в очереди. У `turn/start` один `result`; у steer второго ответа нет; `input.accepted` нет у обоих. Пинг закрыт `completed` с `provider.warning` |
| R5 | **Прямой режим и relay.** Ход до конца блока; два хода подряд; срок отказа `127h` | `result` и пакет вместо `-32000`; `resetsAtMs` не дальше 30 мин и второй ход его не сдвигает. После таймера — `allowed`, следующий ход выполняется |
| R6 | **Не-квотный отказ до открытия хода:** слёт входа у всего пула, «not offered by any pool account», сетевой сбой рефреша | Неподтверждённый запрос получает `-32000` с прежним текстом; `rateLimits blocked` нет. Тот же отказ на `alreadyAcked` steer: второго ответа нет, есть упавший ход с текстом ошибки |
| R7 | **Не-квотная ошибка моста SDK в открытом ходе:** `code 500`, ошибка без категории; затем ещё один `turn/start`. Отдельно — та же ошибка на шагах summary и seed сжатия | Один `provider.error (settlesTurn: false)` и одна граница `failed`; у `code 500` `errorInfo.category = "internal"`. Следующий ход выполнен. Сжатие доходит до своего следующего шага, очередь не висит |
| R8 | **Ожидания пула нет.** Все охлаждены, сброс через 3 с, `AGY_AUTO_RETRY_MAX=2`: обычный ход; сжатие на стадиях summary и seed | Ход закрыт до открытия окна; через 5 с после сброса новых `session/new` и `session/prompt` нет. После сжатия `session.compact` пуст; если разговор уже новый, следующий ход пришёл с `[quota-rotation-handoff]` |
| R9 | **`wait-preserve` цел.** Тред с историей, сброс в пределах порога: успешный повтор; отказ `thread/resume` после ожидания при охлаждённых сиблингах; Stop во время ожидания | `provider.warning` сразу, `input.accepted` только при передаче повтора в `agy`, та же `providerThreadId`. При отказе `resume` — пакет без `input.accepted`. При Stop — `interrupted` |
| R10 | **Повторный сбой `same-session-replay`.** После ожидания: `turn.boundary (failed)` без ошибки квоты; она же при необработанной квоте в `armedError` и свободном сиблинге; отклонённый внутренний `turn/start`; успешный повтор | Соответственно: одна граница `failed` с настоящим текстом сбоя, без ротации; ротация в том же открытом ходе и одна итоговая граница; то же по классификации; `completed` и ноль `session/replaced` |
| R11 | **Старый ход и свежий кулдаун.** На `a1` идут два треда; второй получает квоту, затем первый успешно завершается. Обратный случай: ход начат после штампа. Равное время. Запись без штампа. То же на stream-json | Кулдаун остался; снят; остался; снят. На stream-json результат тот же |
| R12 | **Штамп `cooldownUpdatedAtMs`.** `saveLedger` и `loadLedger` после сверки с остатком кулдауна; снятие одной группы из двух; рост окна меньшей группы при неизменном сводном сроке; полное снятие | Штамп на месте в общем файле и в overlay; на месте; обновлён; удалён |
| R13 | **Steer из очереди и здоровье аккаунта.** `alreadyAcked` steer ждёт, аккаунт тем временем охлаждён или припаркован. Свободный сиблинг есть, нет, сброс короткий при наличии истории | На `a1` ни одного нового `session/prompt`. Соответственно: handoff на сиблинге с текстом steer и одним `input.accepted`; отказ по R4 или R6; ожидание `wait-preserve`. Второго ответа на запрос нет нигде |
| R14 | **Цель после `Please continue.`** Принятый ход упал по квоте; повтор `Please continue.` приходит, когда свободен только `a2`. Затем ещё одна квота посреди handoff | В блоке `GOAL` исходный промпт, а не `Please continue.`; во втором handoff тоже. На прежнем аккаунте `Please continue.` уходит как есть |

**Красные на старом коде.** R1–R5, R7, R8 и R10–R14 обязаны падать на базе `d2db2cdd`. Какие случаи внутри проверки проходили и раньше, исполнитель называет в отчёте.

**Мутации.** Для каждой в отчёте — что изменено и реальный вывод упавшего теста; после проверки мутация убрана:

1. `provider.rateLimits` после `turn.boundary` — падает R1.
2. `input.accepted` в пакете — R2, R4.
3. Квотный протокол для любой ошибки — R6.
4. `settlesTurn: false` в пробросе без своей границы — R7.
5. Ветка сбоя повтора без проверки `status === "failed"` — R10.
6. `>=` вместо `>` в сравнении штампа — R11.
7. `!head.alreadyAcked` возвращён в гард — R13.

## Прежние проверки, чьи ожидания меняются

Они закрепляют старый протокол; правятся вместе с кодом, причина правки называется в отчёте. Остальные прежние ожидания не трогать.

- `harness-rotation.mjs` — `models/quota-waits-on-the-only-carrier`: ждала повтора внутри обёртки. Теперь ход закрывается сразу, а повторный `turn/start` после сброса выполняется на том же аккаунте.
- `harness-rotation.mjs` — `models/blocked-ratelimits-name-carrier-reset`: ждала `error` в ответе на запрос.
- `harness-plug357.mjs` — `blocker3/direct-incoming-rejected-429` и `blocker3/direct-queued-turn-fails-429`: ждали `error` и `settlesTurn: true`.

Если старое ожидание закрепляет ещё одна проверка, исполнитель называет её в отчёте, прежде чем менять.

## Как проверять

Из `plugins/bb-plugin-provider-agy` (сборка — до харнессов: они берут `dist/host.js`):

```text
npx --no-install tsc --noEmit
bb plugin build .
node harness-acp.mjs
node harness-rotation.mjs
node harness-plug357.mjs
node harness-quota-reconcile.mjs
node harness-local-state.mjs
```

Остальные офлайн-харнессы плагина — регрессия, полный прогон со счётом по каждому. `agy` напрямую не запускается ни в тестах, ни руками.

Из корня репозитория:

```text
node scripts/check-docs-emails.mjs
git diff --check
```

После выкладки, на первом же охлаждении всего пула: `bb provider-retry explain <тред>` показывает `Scheduled for …: Rate limited.`, строка повтора видна в карточке очереди.

## Вопросы координатору

Спека написана с вариантом по умолчанию; другой ответ меняет только указанное место.

1. **Несколько закрытых ходов сразу.** Ядро BB повторяет только последний запрос треда. Раньше все ходы очереди дожидались окна в памяти, теперь остальные останутся в ленте упавшими. По умолчанию это принято как граница.
2. **stream-json и лишний `Please continue.`** Там остаётся собственный автоповтор. С непустым сроком для отказа без `Resets in` повтор запланирует ещё и `provider-retry`; для отказа со сроком так происходит уже сейчас. По умолчанию принято: это транспорт отката.
3. **Цель после `Please continue.` (R14).** В постановке этого нет. Без правила отказ от ожидания в памяти терял бы исходную задачу при переезде на другой аккаунт, поэтому оно включено.

## Вне объёма

- **PLUG-622:** сужение и дедупликация `classifyError`; холостой запуск `agy acp` в `finishThreadResume` и `finishThreadStartAfterReconcile`; единый `parkAccountPermanently` и файлы `ctl-models-<seq>.ndjson`.
- **PLUG-623:** `turnTailVerdict` в `plugins/bb-plugin-orchestrator/src/watchdog.ts`.
- **Настройка стенда:** `maximumWait` у `provider-retry` меняют вручную, код плагина её не трогает.
- Отказ сборки сессии на `thread/start`, `thread/resume` и `restoreUnknownSession`.

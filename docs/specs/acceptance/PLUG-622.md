# Договор приёмки — `provider-agy`: точная классификация ошибок, ноль запусков на охлаждённом пуле, единая парковка, новая форма текстового отказа (PLUG-622)

> [!WARNING]
> Код по этому договору не начинается, пока спека не прошла `design_check` и `spec_review`.

- **Вид работы:** правка плагина `plugins/bb-plugin-provider-agy/`, смена поведения.
- **Нормативный текст:** [provider-agy-acp](../provider-agy-acp.md), ревизия 38 — §2.3 пп. 11, 13 и 20, §4, §7, §11 п. 16; [provider-agy-recovery](../provider-agy-recovery.md), ревизия 16 — таблица §2; [provider-agy-installs](../provider-agy-installs.md), ревизия 13.3 — имя control-файла.
- **ADR:** [ADR-0072](../../adr/0072-provider-agy-rotation-reset-keepalive-and-short-wait.md), «Дополнение 29.12 (2)» — отложенная сессия; [ADR-0030](../../adr/0030-provider-agy-model-aware-accounts.md), «Дополнение 29.12» — один штамп парковки. Отдельный ADR не нужен: оба решения продолжают уже принятые. `--no-adr` не подходит, потому что прежний текст ADR-0030 прямо запрещал этот штамп на горячем ходе.

## Зачем

- Переполненный контекст показывался как слёт входа, а занятый файл — как перегрузка Google.
- На охлаждённом пуле каждый тред поднимал `agy acp`, чтобы тут же получить отказ.
- Одна и та же парковка записывалась двумя способами.
- Отказ `⚠ 5-hour third-party usage limit reached…` доходил до пользователя как ответ модели: без кулдауна, ротации и повтора.

## Область кода

| Файл | Что меняется |
|---|---|
| `src/recovery.ts` | Признаки `unauthorized`, `overloaded`, `rate-limit` в `classifyError`; комментарий-шапка |
| `src/provider-bridge.ts` | Удаляются `classifyError`, `serverErrorCode`, `httpStatusCodeFor`; импорт из `./recovery.js`; комментарий про `token` в `compactFallbackStage` |
| `src/accounts.ts` | `isAgentQuotaMessage`, `isAgentQuotaCandidate` [new], `AGENT_QUOTA_MAX_LEN` [new], `isAgentMarkerCandidate` |
| `src/acp-wrapper.ts` | `finishThreadResume`, `finishThreadStartAfterReconcile`, `handleThreadResume`, `handleTurnStart`, `handleTurnSteer`, `drainQueue`, `startRotation`, `failOut`, `onThreadIdentity`, `launchDeferredSession` [new], `WSession.deferredLaunch` [new]; `queryAcpSessionModels`, `coolSessionAccount` |
| `README.md` плагина | Отложенная сессия, форма отказа, ручное снятие парковки (оба поля) |
| `fake-agy-acp.mjs`, `harness-*.mjs` | Фикстуры и проверки ниже; сборка коммитится обычным порядком проекта |

> [!IMPORTANT]
> **Пять мест, где очевидная правка ломает плагин.** Первые четыре подтверждены прогоном чернового прототипа, пятое следует из кода.
>
> 1. Временный id из `thread/start` вернётся в `thread/resume`. Если его не узнать, владельца не найдётся, и `agy` запустится на домашнем каталоге по умолчанию.
> 2. `rateLimitsBlocked` остаётся после первого отказа. Если не снять его до `drainQueue`, ход после смены модели или аккаунта молча висит до конца старого окна.
> 3. После неудачной ротации `accountLabel` указывает на сиблинга. Без возврата владельца следующий ход ищет разговор не в том каталоге.
> 4. `startRotation` для ещё не начатого треда отправил бы первому промпту сводку «предыдущий разговор утерян» и ложный `session/replaced`.
> 5. `modelsProbeSeq` свой у каждого процесса обёртки. Без `process.pid` имена control-файлов снова совпадут.

**Не менять:**

- правила выбора аккаунта, предохранителя, предела парковок пробы и его `excludeLabel`;
- пакет отказа и правило `input.accepted` из §2.3 п. 19;
- `wait-preserve`, его пороги и путь `thread/resume` при коротком кулдауне;
- `offlineResumeError` и его ветки;
- `quotaResetAtMs` в обоих файлах и `nativeErrorInfo` в `src/provider-bridge.ts`;
- штамп `validation-required` в stream-json мосте, имена и значения env, набор полей `accounts-state.json` и `accounts-overlay.json`.

## Критерии приёмки

Фикстуры только синтетические: метки `a1`, `a2`, `a3`, тред `thr_demo`, время в UTC. «Запуск» — процесс `agy acp`, в транскрипте подставного `agy` это одна строка `initialize`. Вызовы `agy -p /usage` и `agy models` запусками не считаются.

**Классификатор (§4)**

| № | Проверка | Ожидание |
|---|---|---|
| W1 | **Общие слова.** `max tokens exceeded`; `input token limit exceeded`; `input token count (1200000) exceeds the maximum`; `Unexpected token < in JSON at position 0`; `mkdir temporary directory failed`; `EBUSY: resource busy or locked`; `temporary failure in name resolution`. С `toolError` и без | `undefined` во всех случаях |
| W2 | **Настоящие признаки.** `invalid`, `expired`, `missing`, `access`, `refresh`, `oauth`, `auth`, `authentication`, `bearer` + `token`; `token expired`, `Token has been expired or revoked`; `auth_required`; `temporarily unavailable`, `temporarily overloaded`, `server is busy`, `service is currently busy`, `model is busy`; `usage limit reached` без срока | `unauthorized`; `overloaded`; `rate-limit` |
| W3 | **5xx и прежние кейсы.** `API error (attempt 1): INTERNAL (code 500): temporary`; `… (code 503): The model is overloaded.`; весь `harness-errors.mjs` | `internal` и `500`; `overloaded`; все проверки зелёные без правки ожиданий |
| W4 | **Одна реализация.** Поиск `function classifyError`, `function serverErrorCode`, `function httpStatusCodeFor` по `src/`; `auth_required` на stream-json | По одному определению, все в `src/recovery.ts`; `unauthorized` и `401` |

**Отложенная сессия (§2.3 п. 20)**

| № | Проверка | Ожидание |
|---|---|---|
| W5 | **`thread/resume`.** Владелец `a1` и сиблинг `a2` охлаждены на 2 ч. Затем обычный ход, пинг `[orchestrator:keepalive]`, steer. Отдельно — ход для неизвестной обёртке сессии (после перезапуска) | Ответ с id из запроса. Запусков 0 после каждого шага. Ход и steer: один `result`, пакет п. 19, `input.accepted` нет. Пинг: `completed` с `provider.warning` |
| W6 | **Ленивый запуск на владельце.** После W5 кулдаун `a1` спал; повторный ход | Один запуск, один `session/load` прежнего id на `a1`, промпт исходный, `session/replaced` нет, `completed` |
| W7 | **`resume` и сиблинг.** (а) Открылся `a2`. (б) `a2` открылся, но его `thread/start` падает; затем открылся `a1` | (а) Один запуск на `a2`, `GOAL` с текстом хода, один `session/replaced`. (б) Квотный отказ без `session/replaced`, следующий ход идёт через `session/load` на `a1` с исходным промптом |
| W8 | **`thread/start`.** Пул охлаждён на 2 ч; ход; затем открылся (а) выбранный аккаунт, (б) другой; ещё один ход | Временный id, 0 запусков до и после отказа. Затем один запуск, промпт исходный, handoff и `session/replaced` нет, приходит `thread/identity` с настоящим id. Второй ход — в том же разговоре |
| W9 | **Временный id.** `thread/stop`, затем `thread/resume` с ним: пул открыт; пул охлаждён. Содержимое файлов состояния | Открыт — `session/new` на аккаунте пула и новый id, `session/load` и прямого режима нет. Охлаждён — снова 0 запусков. `agy-deferred-` нет ни в `conversations-state.json`, ни в `threads-state.json` |
| W10 | **Смена модели.** Охлаждена только группа `3p`, `resume` и первый ход на `claude-*`, второй — на `gemini-*` | Первый — отказ с 0 запусков. Второй выполняется сразу на том же аккаунте, `rateLimits` становится `allowed` |
| W11 | **Гонки.** Два хода и steer подряд сразу после открытия; `thread/stop` во время запуска; отказ запуска по квоте, `VALIDATION_REQUIRED` и ошибке без категории | Один запуск, порядок сохранён. Stop: один ответ на ход, `session/prompt` нет, живых процессов не осталось. Отказы: ротация; парковка и ротация; `-32000` с текстом ошибки, следующий ход снова пробует запуск |
| W12 | **Границы.** `resume` при остатке меньше окна; отложенный `resume`, у которого к приходу хода осталось меньше окна; владелец с кулдауном по допуску; припаркованный владелец; прошедший срок без нового хода | Прежний запуск; `wait-preserve` с единственным запуском после ожидания; прежнее поведение; прежняя ошибка; 0 запусков |

**Парковка и пробник (§2.3 п. 11)**

| № | Проверка | Ожидание |
|---|---|---|
| W13 | **Один штамп.** Отказ с `Verify your account` и ссылкой `accounts.google.com`: горячий ход, `thread/start`, `queryAcpSessionModels`. То же при открытом предохранителе. Отказ по региону | `parkedReason: "validation-required"`, `ineligibleAtMs`, `lastError`, `cooldownUntilMs === TOS_DISABLED_COOLDOWN_UNTIL_MS` в общем файле и в overlay. Предохранитель — метки нет. Регион — 2 ч без `parkedReason` |
| W14 | **Пробник.** Два запуска подряд и два одновременных из разных процессов обёртки; быстрый ответ; шим не стартует; шим умер до ответа | Имена `ctl-models-<pid>-<n>.ndjson` различны, после завершения файлов нет. После ответа нет активных 14-секундных таймеров. Ошибка запуска и ранняя смерть дают `[]` быстрее 2 с, обёртка жива |

**Текстовый отказ (§2.3 п. 13)**

| № | Проверка | Ожидание |
|---|---|---|
| W15 | **Посимвольно.** Для `⚠ Individual quota reached. … Resets in 127h43m16s.`, `⚠ Third-party quota reached. …`, `⚠ 5-hour third-party usage limit reached. … Resets in 4h31m15s.` каждый префикс длиной 1…N; варианты с `\uFE0F`, ведущим и хвостовым `\n`, двойными пробелами, другим регистром. В харнессе — по одному символу в чанке и разрез на каждом пробеле | `isAgentMarkerCandidate` — `true` для всех префиксов, полный текст — `isAgentQuotaMessage`. Клиент не получил ни символа, аккаунт охлаждён на 4 ч 31 мин 15 с (+5 с, допуск 15 с), ход повторён на сиблинге или закрыт по п. 19. Без `Resets in` — 30 мин, в том числе в прямом режиме |
| W16 | **Ложные срабатывания.** `⚠ 5 files failed to compile`; `⚠ Weekly report`; `⚠ Individual quotas are described below`; `⚠ 5-hour third-party usage limits explained`; маркер и продолжение с новой строки; цитата `> ⚠ 5-hour …` и маркер посреди абзаца; строка длиннее 300 символов; маркер, после которого идёт вызов инструмента | Текст дошёл побайтно и в исходном порядке, буфер пуст, кулдауна и ротации нет |

**Красные на старом коде.** W1, W4, W5, W7–W10, W13–W15, в W2 — `usage limit reached` без срока, в W3 — код 500 со словом `temporary`. W6, W11, W12 и W16 на старом коде могут проходить целиком или частично: они ловят потерю контекста и слишком широкую правку. Какие случаи проходили, исполнитель называет в отчёте.

**Мутации.** Для каждой в отчёте — что изменено и реальный вывод упавшего теста; после проверки мутация убрана:

1. Возвращён голый `token` — падает W1; возвращены `busy` и `temporar` — W1, W3.
2. Возвращена копия `classifyError` в `src/provider-bridge.ts` — W4.
3. Откладывание `resume` или `start` убрано — W5, W8.
4. `deferredLaunch` не снимается в `onThreadIdentity` — W8 (второй ход).
5. Временный id не узнаётся в `thread/resume` — W9.
6. Нет `clearRateLimit` перед очередью — W8 (б), W10.
7. `failOut` не возвращает владельца — W7 (б).
8. `kind: "start"` идёт через обычную ротацию — W8 (б).
9. Прямая запись метки вместо `parkAccountPermanently` — W13; общий `ctl-models.ndjson` — W14.
10. В `isAgentQuotaCandidate` пробел на стыке чанков обрезается или не удерживается `⚠ 5-` — W15; снят предел 300 или запрет `\n` — W16.

## Прежние проверки, чьи ожидания меняются

Все три закрепляют старую метку без `cooldownUntilMs`. Список получен прогоном прототипа; остальные прежние ожидания не трогать.

- `harness-rotation.mjs` — `models/verify-link-is-validation-no-cooldown`: ждать далёкого будущего, имя проверки поправить.
- `harness-plug613.mjs` — `L2/acp-license-with-google-url-parks-validation-required`: `cooldownUntilMs` теперь `TOS_DISABLED_COOLDOWN_UNTIL_MS`.
- `harness-local-state.mjs` — `acp/ineligible-mark-in-overlay`: далёкое будущее только для ACP. Проверка общая на два транспорта, для stream-json ожидание прежнее.

Если старое ожидание закрепляет ещё одна проверка, исполнитель называет её в отчёте, прежде чем менять.

## Как проверять

Из `plugins/bb-plugin-provider-agy` (сборка — до харнессов: они берут `dist/host.js`):

```text
npx --no-install tsc --noEmit
bb plugin build .
node harness-errors.mjs
node harness-acp.mjs
node harness-rotation.mjs
node harness-plug357.mjs
node harness-plug613.mjs
node harness-plug621.mjs
node harness-local-state.mjs
```

Остальные офлайн-харнессы плагина — регрессия, полный прогон со счётом по каждому. `agy` напрямую не запускается ни в тестах, ни руками.

Из корня репозитория:

```text
node scripts/check-docs-emails.mjs
git diff --check
```

После выкладки, на первом охлаждении всего пула: в `acp-wrapper.log` есть строки `thread/resume deferred`, а число процессов `agy acp` от ходов с отказом не растёт.

## Вопросы координатору

Спека написана с вариантом по умолчанию; другой ответ меняет только указанное место.

1. **`thread/start` при коротком кулдауне.** По постановке откладывается только кулдаун дольше окна. Но у нового треда нет истории, ждать на месте он не умеет, поэтому и при коротком кулдауне первый ход получит отказ после холостого запуска. По умолчанию — как в постановке; чтобы закрыть и этот случай, достаточно убрать сравнение с окном для `thread/start` (§2.3 п. 20, таблица).
2. **Имя control-файла.** В постановке `ctl-models-${modelsProbeSeq}.ndjson`. В спеке `<seq>` включает `process.pid`: счётчик у каждого процесса обёртки начинается с нуля, а каталог общий.
3. **`usage limit reached` в классификаторе.** В постановке этого нет. Без него отказ новой формы без `Resets in` в прямом режиме остался бы без категории и без повтора.

## Вне объёма

- **Stream-json:** перехват текстового отказа, отложенный запуск и новый штамп парковки. Этот транспорт остаётся путём отката, меняется только общий классификатор.
- **PLUG-623:** `turnTailVerdict` в `plugins/bb-plugin-orchestrator/src/watchdog.ts`.
- Миграция старых записей `validation-required` с `cooldownUntilMs: 0`.
- Отложенный запуск при кулдауне по допуску (2 ч) и при слёте входа.

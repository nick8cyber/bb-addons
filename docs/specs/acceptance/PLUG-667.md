# Приёмка PLUG-667. Автосоздание координатора: `environment` и `coordinatorPreset`

Релиз плагина `orchestrator`. Нормативный текст — [orchestrator.md](../orchestrator.md) r34.98: §39.2 п.2, §2 п.11, §39.3 п.4, §41.1 п.3, §41.2 пп. 3–4. Канал `orchestrator_tell` — [PLUG-510](PLUG-510.md), [ADR-0068](../../adr/0068-orchestrator-tell.md). При расхождении этого договора со спекой верна спека.

> [!WARNING]
> Код по этому договору не начинается, пока спека не прошла `spec_review`.

## Требования задачи

| Требование | Где решено | Проверки |
|---|---|---|
| Автосоздание работает на BB `0.52.0+`: `environment` передаётся всегда | §39.2 п.2 | T1 |
| Координатор создаётся из `coordinatorPreset`, глобального или проектного | §2 п.11, §39.2 п.2, §41 | T2 |
| Нет пресета или провайдер `public` — явный отказ без `spawn` | §2 п.11, §39.2 п.2 | T3 |
| Живой координатор не меняется | §39.2 п.2 | T4 |

## Контракт

1. **`environment` есть в каждом `spawn`.** Поле обязательное в типе. Тип аргументов `spawn` взят из SDK (`TellSpawnArgs`), `as never` на них в `plugins/bb-plugin-orchestrator/server.ts` снят, других приведений нет.
2. **Заданный пресет определяет всё:** провайдера, модель, усилие, тариф, права, рабочую копию. От архитектора не берётся ничего.
3. **Тихого отката нет.** Пресет задан, но не читается, или настройки сломаны — отказ, а не модель архитектора.
4. **`public` координатором не становится** ни из пресета, ни по наследству.
5. **Префикс `[orchestrator:tell ...]` — в позиции 0** `prompt`, инструкции пресета — после сообщения.
6. **Без настройки всё работает сразу:** ветка Б не требует ни пресета, ни политики.
7. **Слой проекта не перенаправляет глобальный `coordinatorPreset`** своими `presetAliases`.

## Критерии и тесты

Имена синтетические. Подставной `spawn` в `makeHarness` бросает `HTTP 400: environment is required`, если `args.environment` не задан, — во **всех** тестах `plugins/bb-plugin-orchestrator/tests/tell.test.ts`, включая прежние.

**T1. Без `coordinatorPreset`** — `plugins/bb-plugin-orchestrator/tests/tell.test.ts`

| № | Дано | Ожидание |
|---|---|---|
| T1.1 | Политика валидна, `coordinatorPreset` нет, провайдер архитектора доверенный | один `spawn`; `environment` ровно `{ type: "project-default" }`; `providerId`, `model`, `reasoningLevel` — от архитектора; `permissionMode: "full"`; `created: true`; в событии `preset: null` |
| T1.2 | `policy` пустая (`""` и из одних пробелов), а `projectConfigs`: пустой; `{}`; слой только у другого проекта; у этого проекта слой `{}` | в каждом случае то же, что T1.1 |
| T1.3 | Два параллельных вызова | один `spawn`, у второго `created: false` |

**T2. Из пресета** — `plugins/bb-plugin-orchestrator/tests/tell.test.ts`, `plugins/bb-plugin-orchestrator/tests/policy.test.ts`, `plugins/bb-plugin-orchestrator/tests/project-config-wave2.test.ts`

| № | Дано | Ожидание |
|---|---|---|
| T2.1 | Глобальный `coordinatorPreset`, все поля пресета отличаются от настроек архитектора | в `spawn` все пять полей исполнения из пресета; `defaultExecutionOptions` не читался; в событии `preset` — каноническое имя |
| T2.2 | У `projB` свой `coordinatorPreset` в `projectConfigs` | `projB` — свой пресет, `projA` — глобальный |
| T2.3 | `coordinatorPreset` — старое имя: глобальное значение и глобальный алиас; значение слоя и глобальный алиас; значение слоя и алиас, добавленный слоем | читается и проверяется каноническое имя |
| T2.4 | `environmentKind`: `"project-default"`, пусто; `"new-worktree"` с веткой и без, с `machineId` и без, `primaryHostId` пуст; `"personal"` с `machineId` и без | `environment` по таблице §39.2 п.2; ключа `hostId` нет, если значение пустое |
| T2.5 | `instructions` непустые; из одних пробелов | `prompt` начинается с `[orchestrator:tell from=` и заканчивается инструкциями; во втором случае `prompt` равен сообщению. `isHumanTurnRequest` — `false` в обоих |
| T2.6 | У пресета пусты `modelId`, `reasoningLevel`, `serviceTier`, `permissionMode` | первых трёх ключей в `spawn` нет, `permissionMode: "full"` |
| T2.7 | `coordinatorPreset`: строка с пробелами по краям; `""`; `"  "`; число; в слое ещё и `null` | первая принята после `trim()`; дальше `pol.nonEmptyString` по пути `coordinatorPreset`, у слоя — с префиксом `projectConfigs.<id>.policy.`; `null` в слое — `pol.projectNullNotAllowed` |
| T2.8 | `presetAliases` слоя с ключом, равным: глобальному `coordinatorPreset`; его каноническому имени. Пресет не используется ни одним маршрутом; слой со своим `coordinatorPreset` и без него | ошибка `pol.projectQuotaShared` по пути `projectConfigs.<id>.policy.presetAliases.<ключ>`; невалиден только этот проект, у остальных глобальный пресет прежний. Проверка — в `plugins/bb-plugin-orchestrator/tests/project-config-wave2.test.ts` |

**T3. Отказы** — `plugins/bb-plugin-orchestrator/tests/tell.test.ts`, `plugins/bb-plugin-orchestrator/tests/policy.test.ts`, `plugins/bb-plugin-orchestrator/tests/project-config-wave2.test.ts`

В каждом случае T3.1–T3.4: `spawn` — 0 вызовов, строки роли и события `"orchestrator.tell"` нет.

| № | Дано | Ожидание |
|---|---|---|
| T3.1 | Пресета нет; чтение упало; нет `providerId`; `environmentKind` неизвестен; `permissionMode` не из набора SDK | `coordinator-preset-missing`; после починки пресета повторный вызов создаёт координатора |
| T3.2 | Провайдер пресета `public`; до вызова `policy validate` запускался и не запускался | `coordinator-preset-untrusted` в обоих случаях |
| T3.3 | Пресета в политике нет, провайдер архитектора `public`; тот же провайдер с явным доверенным `trust` в `routes` | `coordinator-preset-untrusted`; во втором случае координатор создан |
| T3.4 | Настройки сломаны — случаи «а»–«е» ниже | код и путь из таблицы ниже |
| T3.5 | Разбор с каталогом: пресета нет в списке | предупреждение с кодом `coordinator-preset-missing`, `policy` не `null`, `unavailableRoutes` прежний |
| T3.6 | Разбор с каталогом: провайдер пресета `public`, в глобальной политике и только в слое одного проекта | ошибка `pol.coordPresetPublic`; во втором случае невалиден только этот проект |
| T3.7 | Разбор без каталога | ни предупреждения, ни ошибки T3.5–T3.6 |

Случаи T3.4:

| Случай | `policy` | `projectConfigs` | Код | Ошибка в тексте |
|---|---|---|---|---|
| а | непуста, невалидна | пустой; битый JSON | `policy-invalid` | ошибка глобальной политики |
| б | валидна | слой проекта сломан | `project-policy-invalid` | `projectConfigs.<id>...` |
| в | валидна | битый JSON; `[]` | `project-policy-invalid` | `projectConfigs` |
| г | пустая | битый JSON; `[]` | `project-policy-invalid` | `projectConfigs`, а не `pol.empty` |
| д | пустая | слой проекта — `null`; строка; массив | `project-policy-invalid` | `projectConfigs.<id>` |
| е | пустая | в слое проекта `policy.coordinatorPreset`; только `approvalMode` | `policy-invalid` | `pol.empty` |

**T4. Координатор уже есть** — `plugins/bb-plugin-orchestrator/tests/tell.test.ts`

| № | Дано | Ожидание |
|---|---|---|
| T4.1 | Живой корневой `orchestrator`, `coordinatorPreset` задан | `created: false`, один `send`; 0 чтений пресета, 0 `spawn`; в событии нет `preset` |
| T4.2 | То же, но пресет отсутствует или политика сломана | сообщение доставлено, отказа нет |

## Проверки реализации

- T1.1 обязан падать на коде до исправления с `HTTP 400: environment is required`.
- Прежние тесты `PLUG-510`, `PLUG-523`, `PLUG-564` и `PLUG-643` в `plugins/bb-plugin-orchestrator/tests/tell.test.ts` проходят. Если подставному провайдеру архитектора не хватает доверия, он задаётся в данных теста; прочие ожидания не меняются.
- В `plugins/bb-plugin-orchestrator/src/tell.ts` и в аргументах `spawn` внутри `tellPeer` нет `as never`, `as any` и `as unknown as`.
- `npx tsc --noEmit` и `npm test` в `plugins/bb-plugin-orchestrator`; из корня — `NODE_ENV=test bash scripts/check-changed-plugins.sh`, `node scripts/check-docs-emails.mjs`, `git diff --check`, Zero-Leak.
- Документы на этапе кода не меняются.

## Приёмка на стенде

Выполняет координатор, итог — комментарием в задачу.

1. `bb orchestrator policy validate` с заданным `coordinatorPreset` — без ошибок и предупреждений о нём.
2. В проекте без координатора архитектор вызывает `orchestrator_tell`: появляется один видимый корневой чат с ролью координатора и моделью из пресета.
3. Второй вызов приходит в тот же чат.
4. То же с пресетом `new-worktree`: пока готовится рабочая копия, вызов не должен отвечать `tell-wake-failed` (§39.3 п.3). Ответил — вопрос координатору: ожидание правится спекой.

## Вне объёма

- Автосоздание архитектора и автоперевод координатора (§2.4).
- Смена модели у существующего координатора.
- Поле `coordinatorPreset` в окне настроек: значение задаётся в JSON политики.

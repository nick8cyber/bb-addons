# Договор приёмки — `orchestrator` и `advisor`: допуск `claude-opus-5-5-medium` (`high` | `xhigh` | `max`) в контракте субагентов `acp-devin` (PLUG-524)

- **Вид работы:** смена поведения по решению владельца от 10.12.2026 — расширение белого списка пар (`modelId`, `reasoningLevel`) для `acp-devin`. Нормативный текст обновлён до кода: `docs/specs/orchestrator.md` — ревизия `34.48`, `docs/specs/provider-devin.md` — ревизия `1.14`.
- **Нормативный текст:** `docs/specs/orchestrator.md` (§2.3 «Пресет Devin-субагента»: белый список, константы, «Отказ», «Тесты»), `docs/specs/provider-devin.md` (§11.1 «Белый список пар», таблица «Кто что проверяет», раздел «Скрытый ревьюер `advisor`» п. 4, п. 5, п. 7; §11.2 п. 2; §11.4).
- **ADR:** [ADR-0073](../../adr/0073-devin-opus-5-5-subagents.md), дополняет [ADR-0047](../../adr/0047-devin-swe-2-1-subagents.md).
- **Область кода:**
  - `plugins/bb-plugin-orchestrator/src/devin-preset.ts` — константы `DEVIN_OPUS_5_5_MODEL_ID`, `DEVIN_OPUS_5_5_REASONING_LEVELS` [new], функция `devinPresetViolation`, JSDoc модуля и `assertDevinPreset`;
  - `plugins/bb-plugin-orchestrator/src/i18n/ru.ts`, `plugins/bb-plugin-orchestrator/src/i18n/en.ts` — ключ `devin.presetContract`;
  - `plugins/bb-plugin-advisor/server.ts` — `devinReviewerSelectionIssue` (единая функция пригодности), константы второй пары [new], текст причины в `followPrimaryModel`;
  - `plugins/bb-plugin-advisor/app.tsx` — `isDevinReviewerOption`, `isOfferedReviewerOption`, список уровней и уровень по умолчанию в селекторе модели ревьюера;
  - отслеживаемые в Git артефакты сборки `advisor` — пересобираются из `server.ts` и `app.tsx` (п. 7 контракта): `plugins/bb-plugin-advisor/dist/app.css`, `plugins/bb-plugin-advisor/dist/app.js`, `plugins/bb-plugin-advisor/dist/app.meta.json`, `plugins/bb-plugin-advisor/dist/package.json`, `plugins/bb-plugin-advisor/dist/server.js`, `plugins/bb-plugin-advisor/dist/server.js.map`, `plugins/bb-plugin-advisor/dist/server.meta.json`;
  - `plugins/bb-plugin-advisor/package.json` — скрипт `build` запускает `bb plugin build` и затем нормализацию карт источников (п. 7);
  - `plugins/bb-plugin-advisor/scripts/normalize-sourcemaps.mjs` [new] — нормализация путей `sources` в `plugins/bb-plugin-advisor/dist/server.js.map` по образцу `plugins/bb-plugin-usage-pro/scripts/normalize-sourcemaps.mjs`.
- **Область тестов:** `plugins/bb-plugin-orchestrator/tests/delegate.test.ts`, `plugins/bb-plugin-orchestrator/tests/helper.test.ts`, `plugins/bb-plugin-orchestrator/tests/watchdog.test.ts`, `plugins/bb-plugin-advisor/server.test.ts`, `plugins/bb-plugin-advisor/app.test.tsx` (файл существует, блок `describe("advisor model settings: acp-devin reviewer (PLUG-438)")`).
- **Вне области:** `plugins/bb-plugin-live-call` (мозговые центры остаются на `swe-2-1-medium` + `max`), `plugins/bb-plugin-provider-devin` (стартовый `--model swe-2-1-medium` и проверка моста «применено == запрошено», provider-devin §11.2 п. 1 и п. 3), `plugins/bb-plugin-external-compact`.

## Контракт изменения

1. **Белый список `acp-devin`** (orchestrator §2.3, provider-devin §11.1): пригодны ровно `("swe-2-1-medium", "max")` и `("claude-opus-5-5-medium", "high" | "xhigh" | "max")`, точное равенство строк. Всё прочее на `acp-devin` — нарушение: `swe-2`, `swe-2-high`, `swe-2-flash-medium`, `swe-2-1-medium` с любым уровнем, кроме `max`, другие модели каталога (`claude-opus-5-medium` и т. п.), `claude-opus-5-5-medium` с `low`, `medium`, `default`, `""`, `null` или без поля.
2. **Оркестратор.** В `devin-preset.ts` экспортируются `DEVIN_OPUS_5_5_MODEL_ID = "claude-opus-5-5-medium"` и `DEVIN_OPUS_5_5_REASONING_LEVELS = ["high", "xhigh", "max"] as const`; `DEVIN_PRESET_CONTRACT`, `DEVIN_PROVIDER_ID`, `DEVIN_SUBAGENT_MODEL_ID`, `DEVIN_SUBAGENT_REASONING` сохраняются. Сигнатуры `devinPresetViolation` и `assertDevinPreset` не меняются. Отказ — прежний код `devin-preset-contract` до `threads.spawn`, без перехода по цепочке, без hold маршрута, у сторожа — ветка `wd.reissueRefused` / `wd.reissueDispatchLost` как до изменения.
3. **Тексты `devin.presetContract`** (orchestrator §2.3 «Отказ»):
   - RU: «пресет {preset}: для acp-devin нужны modelId swe-2-1-medium с reasoningLevel max или modelId claude-opus-5-5-medium с reasoningLevel high, xhigh или max, в пресете: {modelId}/{reasoningLevel}»;
   - EN: «preset {preset}: acp-devin requires modelId swe-2-1-medium with reasoningLevel max or modelId claude-opus-5-5-medium with reasoningLevel high, xhigh or max, preset has: {modelId}/{reasoningLevel}».

   `devin.helperPresetUnreadable` не меняется.
4. **`advisor`, сервер** (provider-devin §11.1 п. 4–5): `devinReviewerSelectionIssue` пропускает обе пары; через неё идут гейт `followPrimaryModel`, `setHostModel`, `resolveAdvisorModel` и `selectionIssue` в `modelConfiguration`. Тексты причин:
   - функция пригодности: «модель ревьюера на acp-devin должна быть swe-2-1-medium с reasoning max или claude-opus-5-5-medium с reasoning high, xhigh или max, сохранено: {model}/{reasoning}»;
   - гейт `followPrimaryModel`: «ревьюер на acp-devin требует swe-2-1-medium с reasoning max или claude-opus-5-5-medium с reasoning high, xhigh или max, получено: {model}/{reasoning}; задайте подходящий reasoning ревьюера или модель ревьюера для хоста».

   Отсутствующий reasoning выводится как `—`. Свежее чтение `defaultExecutionOptions` при `inherit` и сверка явного уровня с каталогом (п. 1–3) не меняются.
5. **`advisor`, интерфейс** (provider-devin §11.1 п. 5): из моделей `acp-devin` предлагаются только `swe-2-1-medium` (уровни `["max"]`, при выборе модели сохраняется `max`; без `max` в каталоге не предлагается) и `claude-opus-5-5-medium` (уровни — пересечение `supportedReasoningLevels` с `["high", "xhigh", "max"]` в этом порядке; при выборе модели сохраняется `high`, если он в пересечении, иначе первый доступный уровень тройки; при пустом пересечении не предлагается). Пункт «Model default» для обеих моделей не показывается.
6. **Существующие тесты со старыми текстами** обновляются на тексты п. 3–4 без ослабления проверок: `plugins/bb-plugin-orchestrator/tests/delegate.test.ts` (регулярное выражение «§2.3 PLUG-438 (2)»), `plugins/bb-plugin-orchestrator/tests/helper.test.ts` (проверка текста в «acp-devin helper preset … → devin-preset-contract»), `plugins/bb-plugin-orchestrator/tests/watchdog.test.ts` (тесты «PLUG-438: reissue refused by devin-preset-contract …» и «PLUG-438: reconcile drives reissue_of row whose preset violates Devin contract …»), `plugins/bb-plugin-advisor/server.test.ts` (блок `describe("PLUG-438: hidden reviewer on acp-devin")`), `plugins/bb-plugin-advisor/app.test.tsx` (ожидаемый `selectionIssue`). Негативные варианты PLUG-438 (`swe-2`, `swe-2-1-medium` с `xhigh`, без `reasoningLevel`) остаются негативными.
7. **Пересборка `dist` плагина `advisor`.** Артефакты `plugins/bb-plugin-advisor/dist/*` отслеживаются в Git и выкладываются как есть, поэтому после правок `server.ts` и `app.tsx` они пересобираются в том же коммите: `npm run build` в `plugins/bb-plugin-advisor`. Скрипт `build` в `plugins/bb-plugin-advisor/package.json` выполняет `bb plugin build` и сразу после него `plugins/bb-plugin-advisor/scripts/normalize-sourcemaps.mjs` [new] (по образцу `plugins/bb-plugin-usage-pro/scripts/normalize-sourcemaps.mjs`). Скрипт переписывает пути `sources` в `plugins/bb-plugin-advisor/dist/server.js.map` в относительные от каталога `dist` в пределах дерева плагина: абсолютные пути, в том числе с пространством имён (`bb-zod-locale-stub:<абсолютный путь>`), и относительные пути, выходящие за каталог плагина подъёмами `../../..` в рабочую копию машины сборки, сводятся к путям внутри плагина (зависимости — к `node_modules/<пакет>/…`), без каталогов машины сборки и worktree. Поэтому `npm run build` идемпотентен: сразу после него `git status --porcelain -- dist` пуст. Собранные файлы содержат новые тексты п. 4 и логику п. 5. В `plugins/bb-plugin-advisor/dist/server.js.map` (список источников и их встроенное содержимое) и в остальных файлах `dist` нет абсолютных локальных путей хоста сборки: ни домашних каталогов (`/home/…`, `/Users/…`), ни путей рабочих копий и worktree; пути источников — относительные, как в ADR-0047. Ручная правка `dist` не нужна: нормализацию делает `npm run build`.

## Критерии приёмки (`C1..C6`)

| № | Пункт | Файл и проверка | Ожидание |
|---|---|---|---|
| C1 | **Допуск Opus 5.5 в оркестраторе (§2.3):** пресет `acp-devin` с `modelId: "claude-opus-5-5-medium"` и каждым `reasoningLevel` из `high`, `xhigh`, `max` проходит `devinPresetViolation` (`null`) / `assertDevinPreset` и доходит до `threads.spawn` с `model: "claude-opus-5-5-medium"` и тем же `reasoningLevel` — в `delegate` (`dispatchViaSpawn`) и у помощника (`runHelper`) | `plugins/bb-plugin-orchestrator/tests/delegate.test.ts`, `plugins/bb-plugin-orchestrator/tests/helper.test.ts`: новые тесты `PLUG-524 (C1) …` рядом с блоком `§2.3 PLUG-438`; пара `swe-2-1-medium`/`max` по-прежнему проходит | `ok` |
| C2 | **Fail-closed для прочего (§2.3):** пресет `acp-devin` с `claude-opus-5-5-medium` и `reasoningLevel` `medium`, `low`, `""` или отсутствующим, `swe-2-1-medium` с `high` и `xhigh`, `swe-2`/`swe-2-high`/`swe-2-flash-medium` и `claude-opus-5-medium` с `max` получают `devin-preset-contract` с текстом п. 3 до `threads.spawn`; перехода к следующему маршруту цепочки нет; у сторожа — ровно один отчёт `wd.reissueRefused` (или `wd.reissueDispatchLost` в сценарии `reconcile`), `dispatchRefusalIsUnavailable` не вызывается, маршрут не уходит в hold | `plugins/bb-plugin-orchestrator/tests/delegate.test.ts` (параметризованный «§2.3 PLUG-438 (2)», расширенный вариантами `PLUG-524 (C2)`), `plugins/bb-plugin-orchestrator/tests/helper.test.ts`, `plugins/bb-plugin-orchestrator/tests/watchdog.test.ts` (два теста PLUG-438 с обновлённым текстом) | `ok` |
| C3 | **Ревьюер `advisor` на Opus 5.5 (§11.1 п. 1–4):** основной тред `acp-devin` / `claude-opus-5-5-medium` со свежим `reasoningLevel` из `high`, `xhigh`, `max` при `advisorReasoning: "inherit"` даёт `threads.spawn` ревьюера с той же парой; с `medium`, `low` или `null` (а также при ошибке `defaultExecutionOptions`) и основной тред `swe-2-1-medium` с `high` — `unavailable` с причиной п. 4 без `threads.spawn`. Каждый сценарий — через вызов инструмента и ручной обзор (`VIAS`) | `plugins/bb-plugin-advisor/server.test.ts`: новые тесты `PLUG-524 (C3) …` в блоке `describe("PLUG-438: hidden reviewer on acp-devin")` или в новом `describe("PLUG-524 …")` | `ok` |
| C4 | **Модель ревьюера хоста (§11.1 п. 5):** `setHostModel` сохраняет `acp-devin` / `swe-2-1-medium` / `max` и `acp-devin` / `claude-opus-5-5-medium` / `high` \| `xhigh` \| `max`; бросает ошибку с причиной п. 4 без изменения записи для `default` у обеих моделей, `claude-opus-5-5-medium` с `low`/`medium`, `swe-2-1-medium` с `xhigh`, `swe-2` с `max`; `modelConfiguration.selectionIssue` — `null` для пригодных записей и причина для записей вне белого списка. Интерфейс предлагает `claude-opus-5-5-medium` с уровнями пересечения (без «Model default») и при выборе отправляет `high` (или первый доступный из тройки, если каталог не объявляет `high`); при пустом пересечении вариант не предлагается; `swe-2-1-medium` по-прежнему отправляет `max` | `plugins/bb-plugin-advisor/server.test.ts` (тест «setHostModel: acp-devin needs …» и `selectionIssue`), `plugins/bb-plugin-advisor/app.test.tsx` (новые тесты `PLUG-524 (C4) …` в блоке `describe("advisor model settings: acp-devin reviewer (PLUG-438)")`) | `ok` |
| C5 | **Документы и гигиена публичного репозитория:** обновлены `docs/specs/orchestrator.md` (§2.3, r34.48), `docs/specs/provider-devin.md` (§11.1, r1.14), добавлен `docs/adr/0073-devin-opus-5-5-subagents.md` [new] со ссылкой на ADR-0047; в документах, коде и пересобранном `plugins/bb-plugin-advisor/dist` (включая `plugins/bb-plugin-advisor/dist/server.js.map`) нет внутренних имён хостов, домашних путей пользователей и абсолютных путей worktree хоста сборки, идентификаторов тредов, проектов и хостов, трейлеров соавторства в коммитах; пути `sources` в `plugins/bb-plugin-advisor/dist/server.js.map` нормализует `plugins/bb-plugin-advisor/scripts/normalize-sourcemaps.mjs` [new] в составе `npm run build` (п. 7) | `git diff <base>..HEAD`, `git diff --check`, `gitleaks`, `grep -nE '/(home\|Users\|tmp)/\|worktrees/' dist/*` в `plugins/bb-plugin-advisor` (раздел «Как проверять») | код `0`, `0` находок, поиск путей пуст |
| C6 | **Регрессия и сборка:** полные наборы тестов и проверка типов плагинов `orchestrator` и `advisor` проходят; `npm run build` в `plugins/bb-plugin-advisor` (`bb plugin build`, затем `plugins/bb-plugin-advisor/scripts/normalize-sourcemaps.mjs` [new]) проходит и идемпотентен: сразу после сборки `git status --porcelain -- dist` пуст, закоммиченный `dist` совпадает со свежей сборкой (п. 7) | `npm test` и `npm run typecheck` в `plugins/bb-plugin-orchestrator` и `plugins/bb-plugin-advisor`; `npm run build` и `git status --porcelain -- dist` в `plugins/bb-plugin-advisor` | код `0`, `git status` по `dist` пуст |

## Новые сущности

- `DEVIN_OPUS_5_5_MODEL_ID`, `DEVIN_OPUS_5_5_REASONING_LEVELS` в `plugins/bb-plugin-orchestrator/src/devin-preset.ts`.
- Константы второй пары в `plugins/bb-plugin-advisor/server.ts` (и зеркальные в `app.tsx`); имена — по образцу оркестратора.
- Скрипт `plugins/bb-plugin-advisor/scripts/normalize-sourcemaps.mjs` [new] — шаг `npm run build` после `bb plugin build` (п. 7), по образцу `plugins/bb-plugin-usage-pro/scripts/normalize-sourcemaps.mjs`.
- Документы: `docs/adr/0073-devin-opus-5-5-subagents.md` [new] (ADR решения владельца) и `docs/specs/acceptance/PLUG-524.md` [new] (этот договор).

Новых кодов отказа, полей политики, настроек и таблиц БД нет.

## Как проверять

Размеченного блока команд для узла `checks` в договоре нет намеренно (в корне репозитория нет `package.json`; команды запускаются из каталога плагина).

Из `plugins/bb-plugin-orchestrator`:

```text
npm run typecheck
node --experimental-strip-types --import ./tests/register-hooks.ts --test tests/delegate.test.ts
node --experimental-strip-types --import ./tests/register-hooks.ts --test tests/helper.test.ts
node --experimental-strip-types --import ./tests/register-hooks.ts --test tests/watchdog.test.ts
npm test
```

Из `plugins/bb-plugin-advisor`:

```text
npm run typecheck
npx vitest run server.test.ts app.test.tsx
npm test
npm run build
git status --porcelain -- dist
grep -nE '/(home|Users|tmp)/|worktrees/' dist/*
```

Ожидание для `dist` (п. 7): после `npm run build` `git status --porcelain -- dist` пуст (закоммиченный `dist` совпадает со свежей сборкой), `grep` по всем файлам `dist/*` ничего не находит (код возврата `1`, `0` совпадений).

Из корня репозитория (где `<base>` — `origin/main` или базовый коммит ветки):

```text
git diff --check <base>..HEAD
gitleaks git --log-opts="<base>..HEAD" --no-banner
```

Ожидание: тесты `C1–C4` и все существующие наборы проходят со статусом `ok`; `npm run typecheck`, `npm run build`, `git diff --check` и `gitleaks` возвращают код `0`; проверки `dist` — как выше.

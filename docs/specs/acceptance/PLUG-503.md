# Договор приёмки — формы `npm_`, `pypi-AgEI`, `sk_live_` в `SECRET_VALUE_RES` и зеркале `SECRET_RULES` (предпосылка выкладки PLUG-478) (PLUG-503)

Вид работы: исправление в рамках существующего поведения (bugfix)
Спека: docs/specs/orchestrator-release.md
Раздел: §4

Нормативный текст:
- `docs/specs/orchestrator-release.md` §4 (категория 1 «Секреты», правило синтетических секретов r11.1 — исключение `gitleaksSyntheticOnly` → `secretValues` → `isSyntheticSecret` в файлах фикстур из `leaks.allow`);
- `docs/specs/provider-web-gemini-tools.md` §6 п.1 (маскировка секретов в `SECRET_RULES` как точное позиционное зеркало `SECRET_VALUE_RES` из `plugins/bb-plugin-orchestrator/hooks/leak-scan.ts`).

Это предпосылка выкладки `PLUG-478` (решение архитектора) в рамках правила §4 r11.1:
- в `docs/specs/orchestrator-release.md` §4 r11.1 внесено одно нормативное уточнение о том, что для форм из `SECRET_VALUE_RES` вне `SECRET_PREFIX_RE` (`pypi-AgEI`, `sk_live_`) признаком синтетического секрета служит только маркер `EXAMPLE` (`SECRET_PREFIX_RE` не меняется, согласовано с `PLUG-478` `d5ee2836`);
- в `docs/specs/provider-web-gemini-tools.md` §6 п.1 явно отражены три зеркалируемые формы (`npm_`, `pypi-AgEI`, `sk_live_`) в `SECRET_RULES` с типом `api-key` между `ya29\.` и `PrivateKey\s*=\s*\S+`;
- архитектура не меняется, ADR не требуется (в коммите кода указывается трейлер `Adr-not-needed`).

Изменяемые файлы кода и тестов:
- продакшн-код оркестратора — `plugins/bb-plugin-orchestrator/hooks/leak-scan.ts` (ровно три регулярных выражения в `SECRET_VALUE_RES`);
- продакшн-код зеркала `provider-web-gemini` — `plugins/bb-plugin-provider-web-gemini/src/web-tools.mjs` (ровно три зеркальных правила с типом `"api-key"` в `SECRET_RULES`);
- фикстуры — `plugins/bb-plugin-orchestrator/tests/fixtures/leak-samples.ts` (только аддитивная вставка 4 экспортов через существующую функцию `synthetic(prefix, len)` сразу после её определения, около строки 59 на `main`; конец файла не затрагивается, его меняет `PLUG-478`);
- тест сканера оркестратора — новый файл `plugins/bb-plugin-orchestrator/tests/scan-synthetic-tokens.test.ts` (входит в перечень тестов сканера `tests/scan*.test.ts` из §4 r11.1; файл `plugins/bb-plugin-orchestrator/tests/leak-scan.test.ts` не изменяется — его меняет `PLUG-478`);
- тест зеркала `provider-web-gemini` — `plugins/bb-plugin-provider-web-gemini/tests/provider-web-gemini-tools.test.mjs` (проверка маскировки трёх новых форм через прямой импорт синтетики из `../../bb-plugin-orchestrator/tests/fixtures/leak-samples.ts` без `.replace`, `+` и `.join`, плюс прохождение существующего sync-теста зеркала).

## Контекст и проблема

Выкладка `PLUG-478` падает на шаге 4 (машинный скан утечек): `gitleaks` находит три синтетических токена с маркером `EXAMPLE` (формы `npm_…`, `pypi-AgEI…`, `sk_live_…`) в `plugins/bb-plugin-orchestrator/tests/fixtures/leak-samples.ts`.

Исключение §4 r11.1 (`gitleaksSyntheticOnly` в `src/scan.ts` → `secretValues` → `isSyntheticSecret` в `hooks/leak-scan.ts`) эти находки не снимает, потому что в массиве `SECRET_VALUE_RES` установленного из `main` оркестратора нет регулярных выражений для этих трёх форм (`secretValues` возвращает пустой массив, и `gitleaksSyntheticOnly` возвращает `false`). `PLUG-478` добавляет их в коммите `d5ee2836`, но скан её выкладки выполняет ещё старый установленный оркестратор — возникает замкнутый круг.

Кроме того, `docs/specs/provider-web-gemini-tools.md` §6 п.1 и sync-тест в `plugins/bb-plugin-provider-web-gemini/tests/provider-web-gemini-tools.test.mjs` требуют, чтобы `SECRET_RULES` в `plugins/bb-plugin-provider-web-gemini/src/web-tools.mjs` позиционно и по числу правил совпадал с `SECRET_VALUE_RES` в `hooks/leak-scan.ts`, а имена типов правил входили в `PLUGIN_SECRET_RULES`.

Задача разрывает замкнутый круг и сохраняет инвариант зеркала: выкладывает в `main` три регулярных выражения в `SECRET_VALUE_RES` оркестратора и три зеркальных правила `"api-key"` в `SECRET_RULES` `provider-web-gemini` с фикстурными образцами в `tests/fixtures/leak-samples.ts`, тестом сканера `tests/scan-synthetic-tokens.test.ts` и тестом маскировки в `provider-web-gemini-tools.test.mjs`, после чего оркестратор перезагружается и выкладка `PLUG-478` повторяется.

## Контракт изменения

### 1. Изменение `plugins/bb-plugin-orchestrator/hooks/leak-scan.ts`

В константу `SECRET_VALUE_RES` вставляются ровно три строки — **байт-в-байт** как в коммите `d5ee2836` (`plugins/bb-plugin-orchestrator/hooks/leak-scan.ts`), в той же позиции (сразу после `/\bya29\.[0-9A-Za-z_-]{10,}/g,` и сразу перед `/PrivateKey\s*=\s*\S+/g,`) и с тем же двухпробельным отступом, чтобы последующее слияние `PLUG-478` прошло без конфликта по коду:

```ts
  /\bnpm_[A-Za-z0-9]{36}\b/g,
  /\bpypi-AgEI[A-Za-z0-9_-]{40,}\b/g,
  /\bsk_live_[A-Za-z0-9]{20,}\b/g,
```

Никаких других изменений в `hooks/leak-scan.ts` (включая `SECRET_PREFIX_RE`, `isSyntheticSecret`, `secretValues`, `maskSecrets`, `PLUGIN_SECRET_RULES`) нет.

Семантика `isSyntheticSecret` для добавленных форм (зафиксирована в `docs/specs/orchestrator-release.md` §4 r11.1):
- `npm_` совпадает с веткой `[a-z]{3}_` в `SECRET_PREFIX_RE`, поэтому для `npm_` действуют оба признака синтетики — маркер `EXAMPLE` и тело из одного повторяющегося символа (`npm_` + 36 одинаковых символов);
- `pypi-AgEI` и `sk_live_` не входят в `SECRET_PREFIX_RE` (он не меняется, согласовано с `PLUG-478` `d5ee2836`), поэтому для них признаком синтетического секрета служит **только** маркер `EXAMPLE`; значение с телом из одного повторяющегося символа без `EXAMPLE` синтетическим не считается (`isSyntheticSecret` → `false`).

### 2. Зеркало `plugins/bb-plugin-provider-web-gemini/src/web-tools.mjs`

В экспортируемый массив `SECRET_RULES` вставляются ровно три правила с типом `"api-key"` (как у соседних правил API-ключей и в соответствии с `PLUGIN_SECRET_RULES` в `hooks/leak-scan.ts`) строго между `["api-key", /\bya29\.[0-9A-Za-z_-]{10,}/g],` и `["vpn-private-key", /PrivateKey\s*=\s*\S+/g],`:

```js
  ["api-key", /\bnpm_[A-Za-z0-9]{36}\b/g],
  ["api-key", /\bpypi-AgEI[A-Za-z0-9_-]{40,}\b/g],
  ["api-key", /\bsk_live_[A-Za-z0-9]{20,}\b/g],
```

Позиция, шаблоны и глобальный флаг `g` обязаны совпадать с `SECRET_VALUE_RES[i]` в `plugins/bb-plugin-orchestrator/hooks/leak-scan.ts` (sync-тест в `provider-web-gemini-tools.test.mjs` сверяет `SECRET_RULES.length === SECRET_VALUE_RES.length`, позиционное равенство `re.source`, флаг `g` и наличие имени типа в `PLUGIN_SECRET_RULES`). Никаких других изменений в `web-tools.mjs` нет.

### 3. Фикстуры (`plugins/bb-plugin-orchestrator/tests/fixtures/leak-samples.ts`) и тест сканера (`plugins/bb-plugin-orchestrator/tests/scan-synthetic-tokens.test.ts`)

1. **Образцы через `synthetic(prefix, len)` в `tests/fixtures/leak-samples.ts` (переходный паттерн §4 r11.1 / `PLUG-273`).**
   - Синтетические образцы для всех трёх форм экспортируются в `plugins/bb-plugin-orchestrator/tests/fixtures/leak-samples.ts` (файл из `leaks.allow`) с помощью существующей функции `synthetic(prefix, len)`:
     - `SYNTHETIC_NPM_EXAMPLE_TOKEN = synthetic("npm_EXAMPLE", 29)` (суммарная длина тела ровно 36 символов, маркер `EXAMPLE`);
     - `SYNTHETIC_NPM_REPEATED_TOKEN = synthetic("npm_", 36)` (тело из 36 повторяющихся символов);
     - `SYNTHETIC_PYPI_EXAMPLE_TOKEN = synthetic("pypi-AgEIEXAMPLE", 40)` (маркер `EXAMPLE`, тело ≥ 40 символов);
     - `SYNTHETIC_STRIPE_LIVE_EXAMPLE_TOKEN = synthetic("sk_live_EXAMPLE", 20)` (маркер `EXAMPLE`, тело ≥ 20 символов).
   - Каждый передаваемый в `synthetic` префикс-литерал короткий и сам по себе не является формой токена (выкладку `PLUG-503` сканирует ещё старый установленный оркестратор без этих трёх форм в `SECRET_VALUE_RES`).
   - Новые экспорты вставляются **строго сразу после определения `synthetic`** (около строки 59 на `main`), **не в конец файла** (в конец файла добавляет свои экспорты `PLUG-478` `ea75e054` — иная позиция вызовет конфликт слияния). Имена экспортов не пересекаются с именами `LEAK_NPM_TOKEN`, `LEAK_PYPI_TOKEN`, `LEAK_STRIPE_TOKEN` из `PLUG-478`.
   - В файлах тестов никакой сборки токенов из частей (`+`, `.join`, шаблоны, `.repeat`) нет — тесты только импортируют экспорты из `tests/fixtures/leak-samples.ts`.

2. **Имя и размещение файла теста сканера (`plugins/bb-plugin-orchestrator/tests/scan-synthetic-tokens.test.ts`).**
   - Тест размещается строго в `plugins/bb-plugin-orchestrator/tests/scan-synthetic-tokens.test.ts`.
   - Имя `tests/scan-synthetic-tokens.test.ts` попадает в закрытый перечень тестов сканера (`tests/scan*.test.ts`), которым `docs/specs/orchestrator-release.md` §4 r11.1 прямо разрешает получать «реальную форму» из импортированной синтетики заменой символа во время выполнения.
   - Существующий файл `plugins/bb-plugin-orchestrator/tests/leak-scan.test.ts` не затрагивается.

3. **Покрытие `secretValues`, `isSyntheticSecret` и `maskSecrets` в `tests/scan-synthetic-tokens.test.ts`.**
   Для каждой из трёх форм (`npm_`, `pypi-AgEI`, `sk_live_`) тест проверяет:
   - `secretValues` извлекает токен этой формы (как импортированный синтетический образец, так и производную «реальную форму» с длиной тела под квантификатор соответствующего регулярного выражения: ровно 36 символов `[A-Za-z0-9]` после `npm_`, не менее 40 символов `[A-Za-z0-9_-]` после `pypi-AgEI`, не менее 20 символов `[A-Za-z0-9]` после `sk_live_`);
   - для `npm_`: `isSyntheticSecret` возвращает `true` и для `SYNTHETIC_NPM_EXAMPLE_TOKEN`, и для `SYNTHETIC_NPM_REPEATED_TOKEN`;
   - для `pypi-AgEI` и `sk_live_`: `isSyntheticSecret` возвращает `true` для импортированного образца с маркером `EXAMPLE` и `false` для формы с телом из одного повторяющегося символа без `EXAMPLE` (полученной в `tests/scan-synthetic-tokens.test.ts` из импортированной синтетики заменой `EXAMPLE` на повторяющийся символ во время выполнения, например `.replace("EXAMPLE", "xxxxxxx")`);
   - отрицательный случай («реальная форма» без маркера `EXAMPLE` и без тела из одного повторяющегося символа): получается в тесте сканера `tests/scan-synthetic-tokens.test.ts` из импортированной синтетики заменой символа во время выполнения (например, `.replace("EXAMPLE", "EXAMP1E")` или `.replace(/x$/, "Q")` для `SYNTHETIC_NPM_REPEATED_TOKEN`, с сохранением длины тела); для всех трёх форм `isSyntheticSecret` возвращает `false`, а `maskSecrets` скрывает сырое значение с суффиксом `…***`.

### 4. Тест зеркала маскировки (`plugins/bb-plugin-provider-web-gemini/tests/provider-web-gemini-tools.test.mjs`)

- У `bb-plugin-provider-web-gemini` нет собственного файла фикстур из `leaks.allow`; по §4 r11.1 тест берёт образцы прямым импортом `SYNTHETIC_NPM_EXAMPLE_TOKEN`, `SYNTHETIC_NPM_REPEATED_TOKEN`, `SYNTHETIC_PYPI_EXAMPLE_TOKEN`, `SYNTHETIC_STRIPE_LIVE_EXAMPLE_TOKEN` из `../../bb-plugin-orchestrator/tests/fixtures/leak-samples.ts` (Node 22 импортирует `.ts` нативно без дополнительных флагов).
- В `provider-web-gemini-tools.test.mjs` **запрещены** любые `.replace(...)` по токенам (перечень §4 r11.1 для замены символа в рантайме не расширяется), любая сборка токенов из частей (`+`, `.join`, шаблоны, `.repeat`) и цельные литералы токенов.
- Новый тест маскировки проверяет:
  - `maskForWeb` заменяет каждый из четырёх импортированных синтетических образцов (`SYNTHETIC_NPM_EXAMPLE_TOKEN`, `SYNTHETIC_NPM_REPEATED_TOKEN`, `SYNTHETIC_PYPI_EXAMPLE_TOKEN`, `SYNTHETIC_STRIPE_LIVE_EXAMPLE_TOKEN`) на `[скрыто: api-key]`, и исходное значение токена отсутствует в возвращённой строке;
  - короткие не-токенные строки (`npm_short`, `pypi-AgEIshort`, `sk_live_short`) не подпадают под квантификаторы `SECRET_RULES` и возвращаются из `maskForWeb` без изменений.
- Существующий тест `5. sync-тест зеркала: SECRET_RULES и категории 1–4 зеркалят leak-scan.ts` проходит зелёным без ослабления проверок.

## Критерии приёмки

| № | Пункт | Файл и проверка | Ожидание |
|---|---|---|---|
| A1 | В `SECRET_VALUE_RES` файла `plugins/bb-plugin-orchestrator/hooks/leak-scan.ts` добавлены ровно три регулярных выражения байт-в-байт как в коммите `d5ee2836` (`/\bnpm_[A-Za-z0-9]{36}\b/g,`, `/\bpypi-AgEI[A-Za-z0-9_-]{40,}\b/g,`, `/\bsk_live_[A-Za-z0-9]{20,}\b/g,`), в той же позиции (между `/\bya29\.[0-9A-Za-z_-]{10,}/g,` и `/PrivateKey\s*=\s*\S+/g,`) и с тем же контекстом; `SECRET_PREFIX_RE` и прочий код `leak-scan.ts` не изменены | `git diff origin/main -- plugins/bb-plugin-orchestrator/hooks/leak-scan.ts` и сверка с `git show d5ee2836:plugins/bb-plugin-orchestrator/hooks/leak-scan.ts` | совпадение байт-в-байт |
| A2 | В `SECRET_RULES` файла `plugins/bb-plugin-provider-web-gemini/src/web-tools.mjs` добавлены те же три регулярных выражения с типом `"api-key"` строго между `["api-key", /\bya29\.[0-9A-Za-z_-]{10,}/g],` и `["vpn-private-key", /PrivateKey\s*=\s*\S+/g],`; в `plugins/bb-plugin-provider-web-gemini/tests/provider-web-gemini-tools.test.mjs` добавлены проверки `maskForWeb` на импортированных из `../../bb-plugin-orchestrator/tests/fixtures/leak-samples.ts` константах `SYNTHETIC_NPM_EXAMPLE_TOKEN`, `SYNTHETIC_NPM_REPEATED_TOKEN`, `SYNTHETIC_PYPI_EXAMPLE_TOKEN`, `SYNTHETIC_STRIPE_LIVE_EXAMPLE_TOKEN` (→ `[скрыто: api-key]`, исходное значение скрыто) и на коротких не-токенных строках `npm_short`, `pypi-AgEIshort`, `sk_live_short` (без изменений) — без `.replace`, `+`, `.join`, шаблонов, `.repeat` и литералов токенов; sync-тест зеркала и полный `npm test` в `plugins/bb-plugin-provider-web-gemini` зелёные | `plugins/bb-plugin-provider-web-gemini/src/web-tools.mjs`, `plugins/bb-plugin-provider-web-gemini/tests/provider-web-gemini-tools.test.mjs`, `npm test` в `plugins/bb-plugin-provider-web-gemini` | `ok`, 13 правил `SECRET_RULES` ↔ `SECRET_VALUE_RES`, sync-тест и `npm test` зелёные |
| A3 | Синтетические образцы трёх форм (`SYNTHETIC_NPM_EXAMPLE_TOKEN`, `SYNTHETIC_NPM_REPEATED_TOKEN`, `SYNTHETIC_PYPI_EXAMPLE_TOKEN`, `SYNTHETIC_STRIPE_LIVE_EXAMPLE_TOKEN`) добавлены в `plugins/bb-plugin-orchestrator/tests/fixtures/leak-samples.ts` через `synthetic(prefix, len)` с короткими не-токенными префиксами-литералами **сразу после определения `synthetic`** (около строки 59 на `main`, не в конце файла и без коллизии имён с `LEAK_NPM_TOKEN`/`LEAK_PYPI_TOKEN`/`LEAK_STRIPE_TOKEN`); тест сканера находится в `plugins/bb-plugin-orchestrator/tests/scan-synthetic-tokens.test.ts` (подходит под `tests/scan*.test.ts` §4 r11.1), импортирует образцы из фикстуры и проверяет для всех трёх форм `secretValues`, `isSyntheticSecret` (`npm_` по `EXAMPLE` и повтору; `pypi-AgEI`/`sk_live_` только по `EXAMPLE`, повтор без `EXAMPLE` → `false`; «реальная форма» заменой символа в рантайме → `false`) и `maskSecrets` (`…***`); полный `npm test`, `npm run typecheck` и `npm run build` в `plugins/bb-plugin-orchestrator` зелёные | `plugins/bb-plugin-orchestrator/tests/fixtures/leak-samples.ts`, `plugins/bb-plugin-orchestrator/tests/scan-synthetic-tokens.test.ts` + команды раздела «Как проверять» | `ok`, без упавших и пропущенных |
| A4 | Совместимость с `PLUG-478` по коду и фикстурам: `plugins/bb-plugin-orchestrator/tests/fixtures/leak-samples.ts` изменён только аддитивной вставкой 4 экспортов сразу после определения `synthetic` (конец файла не тронут); `plugins/bb-plugin-orchestrator/tests/leak-scan.test.ts` не затронут в ветке; `git merge-tree --write-tree HEAD ea75e054` не даёт конфликтов в коде и фикстурах (`plugins/bb-plugin-orchestrator/hooks/leak-scan.ts`, `plugins/bb-plugin-orchestrator/tests/fixtures/leak-samples.ts` и остальные файлы кода/тестов). Конфликты в документах ветки `PLUG-478` (`docs/specs/orchestrator.md`, `docs/specs/orchestrator-release.md`) вне области этого критерия — их сводит собственное слияние `PLUG-478` со свежим `main` | `git diff --name-only origin/main`, `git diff origin/main -- plugins/bb-plugin-orchestrator/tests/fixtures/leak-samples.ts`, `git merge-tree --write-tree HEAD ea75e054` | `leak-scan.test.ts` отсутствует в диффе; в `merge-tree` нет `CONFLICT` для `hooks/leak-scan.ts`, `tests/fixtures/leak-samples.ts` и других файлов кода/тестов |
| A5 | Чистая публикуемая история `origin/main..HEAD` и отсутствие утечек/обходов: во всём диапазоне коммитов `origin/main..HEAD` (`git log -p origin/main..HEAD`) нет **ни одного** коммита со сборкой токенов из частей (`+`, `.join`, шаблоны, `.repeat` вне `synthetic(...)` в `leak-samples.ts`), нет `.replace(...)` для токенов вне тестов сканера (`tests/scan*.test.ts`), нет цельных литералов токенов, и файл `tests/leak-scan-synthetic-tokens.test.ts` отсутствует в истории ветки; `gitleaks` по каждому коммиту диапазона `origin/main..HEAD` даёт `0` находок; `git diff --check` чистый; в диффе нет реальных секретов, домашних путей, личных email, приватных ID тредов/проектов и чужих трейлеров соавторства | `git log -p origin/main..HEAD`, `gitleaks git --log-opts="origin/main..HEAD" --exit-code 7 --no-banner`, `git diff --check` | `0` находок по каждому коммиту, чистая история, код `0` |
| A6 | После выкладки `PLUG-503` в `main` и перезагрузки оркестратора (`bb plugin reload orchestrator`) повторный запуск `bb orchestrator release PLUG-478` проходит шаг 4 машинного скана утечек (три синтетических токена с `EXAMPLE` в `tests/fixtures/leak-samples.ts` снимаются исключением §4 r11.1) | Пострелизная проверка координатором после выкладки | скан `PLUG-478` пройден |

## Как проверять

Смотрит ревьюер:

- дифф `plugins/bb-plugin-orchestrator/hooks/leak-scan.ts` содержит только три указанные строки в `SECRET_VALUE_RES` и совпадает байт-в-байт с тем же фрагментом в `d5ee2836`, `SECRET_PREFIX_RE` не изменён;
- дифф `plugins/bb-plugin-provider-web-gemini/src/web-tools.mjs` содержит только три зеркальных правила с типом `"api-key"` в `SECRET_RULES` строго между `ya29\.` и `PrivateKey\s*=\s*\S+`;
- `docs/specs/orchestrator-release.md` §4 r11.1 содержит уточнение о том, что для `pypi-AgEI` и `sk_live_` (вне `SECRET_PREFIX_RE`) признаком синтетического секрета служит только маркер `EXAMPLE`, а список файлов с заменой символа в рантайме не расширен;
- `docs/specs/provider-web-gemini-tools.md` §6 п.1 явно отражает три формы (`npm_`, `pypi-AgEI`, `sk_live_`) с типом `api-key` и их позицию в `SECRET_RULES`;
- `plugins/bb-plugin-orchestrator/tests/fixtures/leak-samples.ts` содержит только аддитивную вставку 4 экспортов (`SYNTHETIC_NPM_EXAMPLE_TOKEN`, `SYNTHETIC_NPM_REPEATED_TOKEN`, `SYNTHETIC_PYPI_EXAMPLE_TOKEN`, `SYNTHETIC_STRIPE_LIVE_EXAMPLE_TOKEN`) через `synthetic(...)` сразу после определения `synthetic` (около строки 59 на `main`), конец файла не изменён, имена не пересекаются с `LEAK_NPM_TOKEN`/`LEAK_PYPI_TOKEN`/`LEAK_STRIPE_TOKEN`;
- `plugins/bb-plugin-orchestrator/tests/leak-scan.test.ts` не изменён;
- `plugins/bb-plugin-orchestrator/tests/scan-synthetic-tokens.test.ts` импортирует синтетику из `tests/fixtures/leak-samples.ts`, не собирает токены из частей, получает отрицательные случаи заменой символа в рантайме и проверяет `npm_` (`EXAMPLE` и повторяющийся символ) и `pypi-AgEI`/`sk_live_` (только `EXAMPLE`, повтор без `EXAMPLE` → `false`);
- `plugins/bb-plugin-provider-web-gemini/tests/provider-web-gemini-tools.test.mjs` импортирует те же 4 константы напрямую из `../../bb-plugin-orchestrator/tests/fixtures/leak-samples.ts`, проверяет `maskForWeb` на них (→ `[скрыто: api-key]`) и на коротких не-токенных строках (`npm_short`, `pypi-AgEIshort`, `sk_live_short` → без изменений), не содержит `.replace(...)` по токенам и не собирает токены из частей; sync-тест зеркала не ослаблен и зелёный;
- во всём диапазоне истории `git log -p origin/main..HEAD` нет ни одного коммита со сборкой токенов из частей, нет цельных литералов токенов и нет файла `tests/leak-scan-synthetic-tokens.test.ts`;
- `git merge-tree --write-tree HEAD ea75e054` не даёт конфликтов в `plugins/bb-plugin-orchestrator/hooks/leak-scan.ts`, `plugins/bb-plugin-orchestrator/tests/fixtures/leak-samples.ts` и других файлах кода/тестов;
- в `git diff origin/main -- '*test*'` нет удалённых `assert` и ослабленных проверок существующих тестов.

Размеченного блока команд для узла `checks` в договоре нет намеренно (в корне репозитория нет `package.json`, команды запускаются из каталогов плагинов).

Из `plugins/bb-plugin-orchestrator`:

```text
node --experimental-strip-types --import ./tests/register-hooks.ts --test --test-concurrency=2 tests/scan-synthetic-tokens.test.ts
npm test
npm run typecheck
npm run build
```

Из `plugins/bb-plugin-provider-web-gemini`:

```text
node --test tests/provider-web-gemini-tools.test.mjs
npm test
```

Из корня репозитория:

```text
git diff --check
git diff --name-only origin/main
git log -p origin/main..HEAD
git merge-tree --write-tree HEAD ea75e054
gitleaks git --log-opts="origin/main..HEAD" --exit-code 7 --no-banner
```

Новый тест сканера (A3), тест зеркала и полный `npm test` в `plugins/bb-plugin-provider-web-gemini` (A2), а также полный `npm test`, `npm run typecheck` и `npm run build` в `plugins/bb-plugin-orchestrator` завершаются без ошибок, упавших и пропущенных тестов нет; `gitleaks` по каждому коммиту диапазона `origin/main..HEAD` возвращает `0` находок; `git diff --check` чистый; `git merge-tree` не даёт конфликтов по коду и фикстурам (A4).

## После выкладки

1. Перезагрузить установленный оркестратор: `bb plugin reload orchestrator`.
2. Повторить выкладку `PLUG-478`: `bb orchestrator release PLUG-478` (критерий A6).

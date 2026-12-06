# Договор приёмки — уборщик: самоотравление `repo.worktreePaths` и ложный `nested-worktree` при `ENOENT` в `pathInside` (PLUG-500)

Нормативный текст: `docs/specs/orchestrator.md` §15 п.3, §15.2 (в том числе п.1 — инвариант видимых тредов), `docs/adr/0060-orchestrator-janitor-blind-spots.md`.

Это багфикс без изменения архитектуры и нормативного текста: общий `docs/specs/orchestrator.md` и ADR не меняются. Код — только `plugins/bb-plugin-orchestrator/src/janitor.ts`, тесты — `plugins/bb-plugin-orchestrator/tests/janitor.test.ts` (расширение тестовой обвязки там же допускается).

## Дефект

За один прогон `janitor run` на репозиторий убирается только первый каскад, остальные готовые копии получают ложный `nested-worktree`:

1. `repo.worktreePaths` снимается один раз в начале прогона. После успешной архивации первого каскада BB удаляет каталог копии с диска, а путь остаётся в списке.
2. `pathInside(parent, child)` на любую ошибку `realpathSync(child)` отвечает `true` («не доказано, что снаружи»). Исчезнувший соседний каталог (`ENOENT`) считается вложенным в каждую следующую копию прогона.
3. Каждая пара «копия × запись `worktreePaths`» вызывает синхронный `realpathSync` в цикле событий сервера — `O(N²)` вызовов на `N` копий.

## Контракт исправления (`src/janitor.ts`)

### 1. `pathInside(parent, child)`: исчезнувшие записи, битые симлинки, ошибки доступа

Обозначения: `rp` — `realpathSync(parent)`, «внутри `rp`» — строковый префикс `rp + "/"` (как сейчас).

| Шаг | Результат | Ответ `pathInside` |
|---|---|---|
| `realpathSync(parent)` бросает любую ошибку (`EACCES`, `EPERM`, `ELOOP`, `ENOENT`, прочие) | копия не разрешается — вложенность не опровергнута | `true` (fail-closed) для всех `child` этой копии |
| `realpathSync(child)` успешен | `rc` | `rc` внутри `rp` |
| `realpathSync(child)` упал → `lstatSync(child)` бросает `ENOENT` или `ENOTDIR` | записи на диске нет (`ENOTDIR` — промежуточный сегмент пути больше не каталог; самого `child` тоже нет) | `false`; путь помечается отсутствующим и вычищается (п.2) |
| `lstatSync(child)` бросает `EACCES`, `EPERM`, `ELOOP` или прочую ошибку | существование не опровергнуто | `true` (fail-closed) |
| `lstatSync(child)` успешен, запись — симлинк, а `realpathSync(child)` упал с `ENOENT` (битый симлинк) | `d = realpathSync(dirname(child))`, затем `link = join(d, basename(child))` | `true`, если `link` внутри `rp`; `true`, если `realpathSync(dirname(child))` упал (fail-closed); `false`, если `link` строго снаружи `rp` (например, в соседнем каталоге) |
| `lstatSync(child)` успешен, но запись не битый симлинк (`realpathSync(child)` упал с `EACCES`, `EPERM`, `ELOOP` или прочим кодом) | цель не разрешается | `true` (fail-closed) |

`rp` вычисляется один раз на копию (`parent`), а не на каждую пару.

Тот же помощник используется во всех местах проверки вложенности: оценка фактов копии (`computeFacts`), быстрый путь (`gitBasicsForFast` → `evalFastCascade`), пре-архивная перепроверка быстрого пути (`recheckZeroFinal` / `recheckSupersededFinal` → `gitBasicsForFast`) и пре-архивная перечитка каскада со свежим `git worktree list` (`freshWtPaths` в `evalCascade`). Какой экземпляр — с кэшем прогона или без кэша — задаёт п.3.

### 2. Актуализация `repo.worktreePaths` и `openBranches` в рамках прогона

- `RepoInfo` хранит для каждой живой записи `git worktree list` её ветку (например, `worktreeBranches: Map<путь, ветка>`), чтобы `openBranches` можно было пересчитать без повторного запуска git.
- После успешной архивации каскада — на быстром пути (`evalFastCascade`) и на основном пути (`evalCascade` → `archiveCascadeGuarded`; в задаче он назван «`tryCascade`») — для каждой копии из `memberEnvs` проверяется `lstatSync(path)` (post-archive `lstat`):
  - `ENOENT`/`ENOTDIR` — путь удаляется из `repo.worktreePaths`, из `worktreeBranches` и из кэша `realpath` (п.3);
  - каталог ещё на месте (BB удаляет копии асинхронно) — запись остаётся: это по-прежнему живой worktree, и проверка вложенности для него обязана работать. Если каталог исчезнет позже, его вычистит `pathInside` следующей проверки (п.1, строка `ENOENT`/`ENOTDIR`) — этот путь проверяет P1b.
- Путь, для которого `pathInside` получил `ENOENT`/`ENOTDIR` (п.1, в том числе исчезнувший по внешней причине, без нашей архивации), вычищается так же.
- `openBranches` пересчитывается из оставшихся записей `worktreeBranches`: ветка перестаёт быть «открытой», только если ни одна оставшаяся запись её не держит.
- Обход сервисных worktree (`isServiceWorktreePath` по `repo.worktreePaths`) видит все оставшиеся живые записи. Вычищаются только подтверждённо исчезнувшие пути — живой сервисный worktree (`wt/release`, `wt/<KEY>-<N>`, `worktrees/<KEY>-<N>`) из списка не пропадает.

#### 2.1. Запрет мутации списка во время обхода

- Во время проверки текущей копии (`computeFacts`, `gitBasicsForFast`, цикл по `repo.worktreePaths`) массив `repo.worktreePaths` **не мутируется**: никаких `splice`, `pop`, `length = …` и удаления элементов изнутри `pathInside` или колбэка обхода.
- Обход идёт по снимку (`const snapshot = [...repo.worktreePaths]`) с накоплением `vanishedPaths: Set<string>`; `pathInside` только отмечает путь в этом наборе.
- Вычистка `vanishedPaths` — из `repo.worktreePaths`, `worktreeBranches`, кэша `realpath` — и пересчёт `openBranches` выполняются **строго после** завершения проверки текущей копии, в том числе когда проверка кончилась `nested-worktree` досрочно.
- Вычистка заменяет массив целиком (`repo.worktreePaths = repo.worktreePaths.filter((p) => !vanished.has(p))`), а не правит его на месте. Так любой другой активный обход (например, обход сервисных worktree) продолжает идти по своему массиву и не пропускает элементы.
- Post-archive вычистка (п.2) выполняется после возврата `archiveCascadeGuarded`, вне любого обхода `repo.worktreePaths`, тем же способом.

### 3. Кэш `realpath` на прогон (устранение `O(N²)`) и свежесть пре-архивных проверок

- Проверка вложенности идёт через тестируемую фабрику `createPathInsideChecker(fsOps?, { cache })` (экспорт из `janitor.ts`; `fsOps = { realpathSync, lstatSync }`, по умолчанию из `node:fs`; `cache` по умолчанию `true`). Она возвращает `pathInside(parent, child, vanished?)`, отметку отсутствующих путей и `forget(path)`.
- **Кэш действует только в первичном проходе оценки копий** — `computeFacts` и `gitBasicsForFast` при оценке кандидатов по `repo.worktreePaths`. На прогон создаётся один экземпляр с кэшем.
- **Пре-архивные проверки кэш обходят.** Перечитка `freshWtPaths` в `evalCascade` и пре-архивная перепроверка быстрого пути (`recheckZeroFinal` / `recheckSupersededFinal` → `gitBasicsForFast`) создают свежий экземпляр `createPathInsideChecker(fsOps, { cache: false })` на каждую проверку (или вызывают эквивалентный режим без кэша). Симлинк, перенацеленный внутрь удаляемой копии после первичного скана, обязан дать `nested-worktree`; устаревший кэш первичного прохода здесь не используется.
- Что кэшируется в первичном проходе:
  1. успешный `realpathSync(parent)` и успешный `realpathSync(child)` — по исходному пути;
  2. для битого симлинка (`realpathSync(child)` упал с `ENOENT`, `lstatSync(child)` успешен) — итоговое `link = join(realpathSync(dirname(child)), basename(child))`. Повторная проверка того же `child` против другой копии не вызывает ни `realpathSync`, ни `lstatSync`, а сравнивает закэшированный `link` с `rp` новой копии.
- Что не кэшируется: ошибки `EACCES`, `EPERM`, `ELOOP` и прочие (кроме описанного битого симлинка) — каждый вызов заново идёт в `fsOps` и даёт fail-closed `true`; падение `realpathSync(dirname(child))` — тоже не кэшируется, fail-closed `true`.
- `ENOENT`/`ENOTDIR` на `lstatSync(child)` — путь попадает в `vanishedPaths` и после текущей копии вычищается (п.2.1) вместе с записью кэша; повторных вызовов для него в прогоне нет.
- `forget(path)` удаляет запись кэша для `path` (и как `child`, и как `parent`).
- Числовая граница первичного прохода (проверяет P4):
  - фикстура A: `N = 20` живых копий, `repo.worktreePaths` — эти же 20 путей; все 20 копий проверяются против всех записей — суммарно **не больше 40** вызовов `realpathSync` (`2 × N`; без кэша — не меньше 400), `lstatSync` — 0;
  - фикстура B: те же `N = 20` копий плюс `M = 20` битых симлинков снаружи всех копий (в соседнем каталоге), всего 40 записей — суммарно **не больше 80** вызовов `realpathSync` (`2 × (N + M)`; без кэша — не меньше 800) и **не больше 20** вызовов `lstatSync` (по одному на битый симлинк).
- Пре-архивная проверка без кэша — не больше `1 + K` вызовов `realpathSync` на копию, где `K` — число записей свежего списка (плюс по одному на `dirname` битого симлинка). Граница `2 × N` к ней не относится.

### 4. Неприкосновенные инварианты безопасности

- Реально вложенный живой worktree (`parent/sub-wt`) — по-прежнему `nested-worktree` / `abandoned-nested-worktree`.
- Битый симлинк внутри копии (`parent/broken-link` → несуществующая цель) — по-прежнему `nested-worktree`.
- Битый симлинк снаружи копии (в соседнем каталоге) — не блокирует.
- Ошибка доступа (`EACCES`) при разрешении копии или записи — fail-closed (`nested-worktree`).
- `repo.worktreeListFailed` по-прежнему даёт `nested-unknown`.
- Запрет автоархивации видимых неархивированных тредов (`visibility === "visible" && archivedAt == null`, `visibilityGate` §15.2 п.1) не ослабляется ни на одном пути.

## Критерии приёмки

Все тесты — в `plugins/bb-plugin-orchestrator/tests/janitor.test.ts`, на временных git-репозиториях и синтетических именах копий (`wt1`, `wt2`, `wt3`, `parent/sub-wt`, `parent/broken-link`). Хук архивации в обвязке — новая опция тестовой фабрики `onArchive(threadId)`, вызываемая из заглушки `bb thread archive` после успешного ответа. Отложенное удаление (P1b) делается обёрткой над `deps.cmd.run` в тесте (так уже обёрнута заглушка в тесте «a failed thread archive rolls the cascade back»).

### P1. Один прогон убирает все готовые копии репозитория

Общая фикстура: один репозиторий, 3 готовые к удалению копии `wt1`, `wt2`, `wt3` со скрытыми тредами в `idle`, каждая — отдельный каскад. Один вызов `janitor run` в режиме `apply`.

| № | Пункт | Имя теста | Ожидание |
|---|---|---|---|
| P1a | **Синхронное удаление каталога в `onArchive`.** Хук удаляет каталог только что архивированной копии (`rmSync(path, { recursive: true, force: true })`) до возврата заглушки `thread archive`. Итог: `removedCopies === 3`, `kept["nested-worktree"] === undefined`. Два варианта. **Быстрый путь:** у копий завершённый раунд без коммитов старше `afterZeroCommitFinishMs`, а возраст копий меньше порогов основного пути — основной `evalCascade` убрать их в этом прогоне не может. Доказательство пути обязательно: прогон в режиме `report` на такой же фикстуре (или на этой же до `apply`) даёт `readyItems.length === 3` и у всех `reason === "zero-commit-ready"`. **Основной путь:** копии старше порогов основного пути, быстрого пути у них нет; тот же прогон в режиме `report` даёт у всех `reason === "merged-ready"` | `PLUG-500 P1a: one run removes all three ready copies when archive deletes copy dirs (fast path)`; `PLUG-500 P1a: one run removes all three ready copies when archive deletes copy dirs (cascade path)` | `ok` |
| P1b | **Мутационный тест `pathInside`: каталог исчезает после post-archive `lstat`.** Моделируется асинхронное удаление каталога BB. `onArchive` удаление только откладывает: запоминает путь архивированной копии. Обёртка `deps.cmd.run` выполняет отложенный `rmSync` перед первой командой `git`, рабочий каталог (`cwd` или `-C`) которой — другая копия того же репозитория. Значит, post-archive `lstat` (п.2) застаёт каталог на месте, запись остаётся в `repo.worktreePaths`, а исчезает каталог до проверки вложенности следующей копии. Тест сам проверяет, что отложенное удаление сработало ровно 2 раза до конца прогона (после `wt1` и после второй архивированной копии), — иначе тест не годен. С правкой `pathInside`: `removedCopies === 3`, `kept["nested-worktree"] === undefined`. При откате **только** правки `pathInside` (возврат `catch { return true }` для `child`; post-archive вычистка остаётся) оба варианта детерминированно падают: `removedCopies === 1`, `kept["nested-worktree"] === 2`. Варианты — быстрый и основной путь, с тем же доказательством пути через `report`, что в P1a | `PLUG-500 P1b: deferred copy dir deletion after post-archive lstat does not poison siblings (fast path)`; `PLUG-500 P1b: deferred copy dir deletion after post-archive lstat does not poison siblings (cascade path)` | `ok` |

### P2–P6

| № | Пункт | Имя теста | Ожидание |
|---|---|---|---|
| P2 | Соседняя копия исчезает во время прогона внешним процессом (без нашей архивации, например параллельная выкладка; эмуляция — `rmSync` из `onThreadListCall`). `lstatSync` даёт `ENOENT`: оставшаяся копия не получает `nested-worktree`, путь вычищен из `repo.worktreePaths`. Живой сервисный worktree того же репозитория по-прежнему находится обходом `isServiceWorktreePath` | `PLUG-500 P2: externally vanished sibling worktree does not block and is pruned from worktreePaths` | `ok` |
| P3a | **Unit-тесты `createPathInsideChecker(fsOps)`** с подменой `realpathSync`/`lstatSync` (ошибки — объекты с полем `code`): `lstatSync(child)` → `ENOENT` → `false` и путь в `vanished`; `ENOTDIR` → `false` и путь в `vanished`; `realpathSync(parent)` бросает (`EACCES` и `ENOENT`) → `true` для любого `child`; `realpathSync(child)` → `EACCES` при успешном `lstatSync` → `true`; `ELOOP` → `true`; `lstatSync(child)` → `EACCES` → `true`; битый симлинк внутри `parent` → `true`; битый симлинк снаружи `parent` → `false` и путь **не** в `vanished`; `realpathSync(dirname(child))` бросает → `true`. Повторный вызов с `EACCES`/`ELOOP` снова обращается к `fsOps` и снова даёт `true` (ошибка не закэширована) | `PLUG-500 P3a: createPathInsideChecker unit table (ENOENT, ENOTDIR, parent error, EACCES, ELOOP, broken symlinks)` | `ok` |
| P3b | **Интеграционные сценарии `janitor run`:** (1) реально вложенный живой worktree `parent/sub-wt` → `nested-worktree` (и `abandoned-nested-worktree` для заброшенной копии); (2) worktree, чей зарегистрированный путь — симлинк, живой на скане репозитория и сломанный в середине прогона (цель удаляется обёрткой `deps.cmd.run` перед первой командой `git` в каталоге проверяемой копии — после скана репозитория, до проверки вложенности; построение — `git worktree add` в каталог, затем каталог переносится, а на исходном месте ставится симлинк на него): симлинк внутри `parent` → `nested-worktree`, симлинк снаружи `parent` → не блокирует, копия убирается; (3) видимый неархивированный тред в каскаде → `visible-thread`, архивации нет; (4) `openBranches`: ветка `bb/…` архивированной копии `wt1` открыта и во втором живом worktree того же репозитория (`git worktree add --force`, не копия BB). После архивации `wt1` и вычистки её пути ветка остаётся в `openBranches`: ветка не удалена, в `removedBranches` её нет. Тест обязан быть опровержимым: контрольная фикстура без второго worktree при том же числе прогонов `janitor run` удаляет ветку | `PLUG-500 P3b: nested worktree and mid-run broken symlinks stay fail-closed inside, do not block outside; shared branch stays open` | `ok` |
| P3c | **Свежесть пре-архивной проверки (п.3).** Внешний worktree зарегистрирован по пути `link/wt`, где `link` — симлинк на каталог снаружи копии `wt1`. Первичный проход (кэш) признаёт `wt1` готовой. После первичной оценки и до пре-архивной проверки `link` перенацеливается внутрь `wt1`, туда же переносится каталог worktree. Точка срабатывания — обёртка `deps.cmd.run`: для основного пути — перед второй командой `git worktree list --porcelain` этого репозитория (пре-архивная перечитка `freshWtPaths`); для быстрого пути — перед первой командой `git` в `wt1` внутри `recheckZeroFinal`. Тест проверяет, что перенацеливание произошло ровно 1 раз. Отдельно для основного пути (`freshWtPaths`) и быстрого пути (`recheckZeroFinal`): итог — `kept["nested-worktree"] === 1` для `wt1`, архивации `wt1` нет, `removedCopies === 0`. При подмене пре-архивного экземпляра на кэширующий экземпляр первичного прохода тест падает (копия архивируется) | `PLUG-500 P3c: pre-archive nested check bypasses the realpath cache (cascade and fast path)` | `ok` |
| P4 | **Кэш и граница вызовов (п.3)**, `createPathInsideChecker` со счётчиками в `fsOps.realpathSync` и `fsOps.lstatSync`. Фикстура A (`N = 20` копий, 20 записей): `realpathSync` ≤ 40, `lstatSync` = 0. Фикстура B (20 копий + 20 внешних битых симлинков, 40 записей): `realpathSync` ≤ 80, `lstatSync` ≤ 20, ни одна копия не признана вложенной. После `forget(path)` следующая проверка снова вызывает `realpathSync(path)`; после архивации и вычистки пути нет ни в кэше, ни в `repo.worktreePaths`. Экземпляр `{ cache: false }` на повторной проверке тех же пар снова вызывает `realpathSync` для каждой записи | `PLUG-500 P4: realpath is cached per primary pass (≤ 2N calls), broken symlinks cached, invalidated on prune, bypassed pre-archive` | `ok` |
| P5 | Регрессия: `npm run typecheck`, `npm run build` и весь `tests/janitor.test.ts` зелёные. Существующие тесты на `nested-worktree`, `abandoned-nested-worktree`, сервисные worktree и `visible-thread` / `visibility-unknown` проходят без ослабления проверок. В коде нет `splice` и прочих мутаций `repo.worktreePaths` на месте (п.2.1) — смотрит ревьюер | Команды раздела «Как проверять» | `ok` |
| P6 | Гигиена публичного репозитория: `git diff --check` чистый, `gitleaks` без находок; в диффе нет реальных идентификаторов тредов, проектов, сред и хостов, имён хостов, домашних путей и трейлеров `Co-Authored-By` | `git diff --check`, `gitleaks`, просмотр диффа | `ok` |

## Как проверять

Смотрит ревьюер:

- в `git diff origin/main -- '*test*'` нет удалённых `assert` и ослабленных проверок существующих тестов;
- мутация P1b выполнена руками: правка `pathInside` откатывается локально (возврат `true` при ошибке `realpathSync(child)`, post-archive вычистка не трогается), оба теста P1b падают с `removedCopies === 1` и `kept["nested-worktree"] === 2`, затем правка возвращается. На P1a эта мутация не обязана влиять: там исчезнувший путь вычищает post-archive `lstat`;
- мутация P3c выполнена руками: пре-архивная проверка переключается на кэширующий экземпляр первичного прохода, оба варианта P3c падают, затем правка возвращается.

Размеченного блока команд для узла `checks` в договоре нет намеренно (в корне репозитория нет `package.json`, команды запускаются из каталога плагина).

Из `plugins/bb-plugin-orchestrator`:

```text
node --experimental-strip-types --import ./tests/register-hooks.ts --test --test-concurrency=2 tests/janitor.test.ts
npm run typecheck
npm run build
```

Из корня репозитория:

```text
git diff --check
```

Все тесты P1a, P1b, P2, P3a, P3b, P3c и P4 присутствуют в выводе со статусом `ok`, упавших и пропущенных нет.

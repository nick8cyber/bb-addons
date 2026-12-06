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

Тот же помощник используется во всех трёх местах проверки вложенности: оценка фактов копии (`computeFacts`), быстрый путь (`gitBasicsForFast` → `evalFastCascade`) и пре-архивная перечитка каскада со свежим `git worktree list` (`freshWtPaths` в `evalCascade`).

### 2. Актуализация `repo.worktreePaths` и `openBranches` в рамках прогона

- `RepoInfo` хранит для каждой живой записи `git worktree list` её ветку (например, `worktreeBranches: Map<путь, ветка>`), чтобы `openBranches` можно было пересчитать без повторного запуска git.
- После успешной архивации каскада — на быстром пути (`evalFastCascade`) и на основном пути (`evalCascade` → `archiveCascadeGuarded`; в задаче он назван «`tryCascade`») — для каждой копии из `memberEnvs` проверяется `lstatSync(path)`:
  - `ENOENT`/`ENOTDIR` — путь удаляется из `repo.worktreePaths`, из `worktreeBranches` и из кэша `realpath` (п.3);
  - каталог ещё на месте (BB удаляет копии асинхронно) — запись остаётся: это по-прежнему живой worktree, и проверка вложенности для него обязана работать. Ложного `nested-worktree` такая запись не даёт: её `realpath` разрешается и лежит снаружи соседних копий.
- Путь, для которого `pathInside` получил `ENOENT`/`ENOTDIR` (п.1, в том числе исчезнувший по внешней причине, без нашей архивации), вычищается так же.
- `openBranches` пересчитывается из оставшихся записей `worktreeBranches`: ветка перестаёт быть «открытой», только если ни одна оставшаяся запись её не держит.
- Обход сервисных worktree (`isServiceWorktreePath` по `repo.worktreePaths`) видит все оставшиеся живые записи. Вычищаются только подтверждённо исчезнувшие пути — живой сервисный worktree (`wt/release`, `wt/<KEY>-<N>`, `worktrees/<KEY>-<N>`) из списка не пропадает.

### 3. Кэш `realpath` на прогон (устранение `O(N²)`)

- Проверка вложенности идёт через тестируемую фабрику `createPathInsideChecker(fsOps?)` (экспорт из `janitor.ts`; `fsOps = { realpathSync, lstatSync }`, по умолчанию из `node:fs`). Она возвращает `pathInside(parent, child)`, отметку отсутствующих путей и `forget(path)`. Прогон создаёт один экземпляр.
- Успешные `realpath` элементов `worktreePaths` кэшируются на прогон. Ошибки (`EACCES`, `ELOOP` и т.п.) не кэшируются, каждый раз дают fail-closed. Отсутствующие пути убираются из кэша и `worktreePaths` (п.2).
- `realpathSync(parent)` выполняется один раз на копию.
- Итог: на репозиторий с `N` копиями и `N` записями `worktreePaths` число вызовов `realpathSync` — `O(N)` (не больше `2N` плюс константа), а не `O(N²)`.

### 4. Неприкосновенные инварианты безопасности

- Реально вложенный живой worktree (`parent/sub-wt`) — по-прежнему `nested-worktree` / `abandoned-nested-worktree`.
- Битый симлинк внутри копии (`parent/broken-link` → несуществующая цель) — по-прежнему `nested-worktree`.
- Битый симлинк снаружи копии (в соседнем каталоге) — не блокирует.
- Ошибка доступа (`EACCES`) при разрешении копии или записи — fail-closed (`nested-worktree`).
- `repo.worktreeListFailed` по-прежнему даёт `nested-unknown`.
- Запрет автоархивации видимых неархивированных тредов (`visibility === "visible" && archivedAt == null`, `visibilityGate` §15.2 п.1) не ослабляется ни на одном пути.

## Критерии приёмки

Все тесты — в `plugins/bb-plugin-orchestrator/tests/janitor.test.ts`, на временных git-репозиториях и синтетических именах копий (`wt1`, `wt2`, `wt3`, `parent/sub-wt`, `parent/broken-link`). Хук архивации в обвязке — новая опция тестовой фабрики (например, `onArchive(threadId)`), вызываемая из заглушки `bb thread archive`.

| № | Пункт | Имя теста | Ожидание |
|---|---|---|---|
| P1 | **Обязательный мутационный тест.** Один репозиторий, 3 готовые к удалению копии `wt1`, `wt2`, `wt3` со скрытыми тредами в `idle`. Хук `bb thread archive` физически удаляет каталог копии (`rmSync(path, { recursive: true, force: true })`) во время прогона. Один вызов `janitor run` в режиме `apply`: `removedCopies === 3`, `kept["nested-worktree"] === undefined`. Два варианта — быстрый путь (`evalFastCascade`) и основной путь (`evalCascade`). При откате правки `pathInside` (возврат `catch { return true }` для `child`) оба теста падают с `removedCopies === 1` и `kept["nested-worktree"] === 2` | `PLUG-500 P1: one run removes all three ready copies when archive deletes copy dirs (fast path)`; `PLUG-500 P1: one run removes all three ready copies when archive deletes copy dirs (cascade path)` | `ok` |
| P2 | Соседняя копия исчезает во время прогона внешним процессом (без нашей архивации, например параллельная выкладка; эмуляция — `rmSync` из `onThreadListCall`). `lstatSync` даёт `ENOENT`: оставшаяся копия не получает `nested-worktree`, путь вычищен из `repo.worktreePaths`. Живой сервисный worktree того же репозитория по-прежнему находится обходом `isServiceWorktreePath` | `PLUG-500 P2: externally vanished sibling worktree does not block and is pruned from worktreePaths` | `ok` |
| P3 | Реально вложенный живой worktree `parent/sub-wt` → `nested-worktree` (и `abandoned-nested-worktree` для заброшенной копии); битый симлинк `parent/broken-link` → `nested-worktree`; `EACCES` (через `fsOps` фабрики) → `true` / `nested-worktree`; битый симлинк в соседнем каталоге снаружи `parent` → `false`, копия убирается; видимый неархивированный тред в каскаде → `visible-thread`, архивации нет | `PLUG-500 P3: nested worktree, inner broken symlink and EACCES stay fail-closed; outer broken symlink does not block` | `ok` |
| P4 | `createPathInsideChecker` со счётчиком в `fsOps.realpathSync`: проверка `N = 20` копий против `N` записей — не больше `2N + константа` вызовов `realpathSync` (а не `N²`). После архивации и `forget` пути нет ни в кэше, ни в `repo.worktreePaths`; ошибка `realpath` не кэшируется (повторный вызов снова даёт fail-closed) | `PLUG-500 P4: realpath is cached per run (O(N) calls) and invalidated on prune` | `ok` |
| P5 | Регрессия: `npm run typecheck`, `npm run build` и весь `tests/janitor.test.ts` зелёные. Существующие тесты на `nested-worktree`, `abandoned-nested-worktree`, сервисные worktree и `visible-thread` / `visibility-unknown` проходят без ослабления проверок | Команды раздела «Как проверять» | `ok` |
| P6 | Гигиена публичного репозитория: `git diff --check` чистый, `gitleaks` без находок; в диффе нет реальных идентификаторов тредов, проектов, сред и хостов, имён хостов, домашних путей и трейлеров `Co-Authored-By` | `git diff --check`, `gitleaks`, просмотр диффа | `ok` |

## Как проверять

Смотрит ревьюер:

- в `git diff origin/main -- '*test*'` нет удалённых `assert` и ослабленных проверок существующих тестов;
- мутация P1 выполнена руками: правка `pathInside` откатывается локально (возврат `true` при ошибке `realpathSync(child)`), оба теста P1 падают с `removedCopies === 1` и `kept["nested-worktree"] === 2`, затем правка возвращается.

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

Все тесты P1–P4 присутствуют в выводе со статусом `ok`, упавших и пропущенных нет.

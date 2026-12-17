# Договор приёмки — BB Dreaming (`bb-plugin-dreaming`), Волна 1: серверное ядро, Pre-Scanner, 3-Gate Scheduler, синтез, Apply/Undo и CLI (PLUG-542)

- **Вид работы:** новый плагин. Нормативный текст написан до кода: [docs/specs/dreaming.md](../dreaming.md) [new] — ревизия `1.0`.
- **Нормативный текст:** `docs/specs/dreaming.md` §0–§13, §15, §16.1 (Волна 1); §14 и §16.2 — Волна 2, в этой задаче не реализуются.
- **ADR:** [ADR-0084](../../adr/0084-dreaming-plugin-architecture.md) [new].
- **Область кода:** только новый каталог `plugins/bb-plugin-dreaming/` [new] — `package.json`, `package-lock.json`, `tsconfig.json`, `README.md`, `.gitignore`, `server.ts`, `skills/dreaming/SKILL.md`, `src/settings.ts`, `src/store.ts`, `src/memory-client.ts`, `src/scanner.ts`, `src/gates.ts`, `src/synthesizer.ts`, `src/proposals.ts`, `src/path-guard.ts`, `src/apply.ts`, `src/rpc.ts`, `src/cli.ts`, `tests/` и собранный `dist/` [new — весь список] (dreaming §1 п.3).
- **Не менять:** `plugins/bb-plugin-orchestrator/` и любые другие плагины; ядро BB; документы `docs/**`, кроме этого договора, спеки и ADR этапа `spec`.
- **Вне области (Волна 2):** `app.tsx`, `navPanel`, `experimental_useBadge`, `experimental_Diff`, `settingsSection`, `experimental_ProviderModelPicker`, RPC `setSynthModel` [new], `src/orchestrator-connector.ts` [new] и генератор карточек `role_pack.checklist_hint` (тип карточки, его применение и отмена входят в Волну 1, dreaming §8).

## Контракт изменения

1. **Манифест (dreaming §1).** Имя пакета `bb-plugin-dreaming` даёт идентификатор плагина `dreaming`; `bb.name` — `BB Dreaming`; иконка `Moon`; `bb.server` — `./server.ts` [new]; `bb.skills` — `["skills"]`; скрипты `build`, `typecheck`, `test` как у `plugins/bb-plugin-housekeeping/package.json`; SDK `@get-bb/plugin-sdk@0.6.132`.
2. **Настройки (dreaming §2).** Ровно таблица §2 со значениями по умолчанию, включая `scheduleEnabled: false` [new], `knowledgeRoots: ""` [new] и модель синтеза `agy` / `gemini-4-neon` / `high` / `default`.
3. **Хранилище (dreaming §3).** `bb.storage.migrate(db, DREAM_MIGRATIONS)` [new] с SQL ровно из §3.1; ротация бэкапов 50/20; дневник 90 дней / 5000 строк; экспорт `DREAMS.md` с anti-wipe проверками §3.6.
4. **Внешние контракты (dreaming §4).** RPC `memory` — `listMemories`, `updateMemory`, `deleteMemory` [new — внешние методы встроенного плагина] через `bb.sdk.plugins.callRpc` с собственными Zod-схемами; создание записи — `execFile("bb", ["memory", "add", ...])` массивом аргументов, `BB_PROJECT_ID` только для проектной области.
5. **Ступени 1–2, гейты, Apply/Undo, Path Guard, RPC, CLI, скилл (dreaming §5–§13)** — без отступлений; все коды отказов — из закрытых списков спеки.

## Критерии приёмки (D1–D6, D10)

Фикстуры: временные каталоги в системном временном каталоге (корни базы знаний, рабочая копия проекта как временный git-репозиторий), база плагина в памяти с полным `DREAM_MIGRATIONS`, подставные `bb.sdk` (треды, проекты, провайдеры, RPC `memory`) и подставной `execFile`. Синтетические значения: `proj_demo`, `mem_example01`, `thr_demo1`, `/srv/knowledge-base`, `/workspace/project`.

| № | Пункт | Файл и проверка | Ожидание |
|---|---|---|---|
| D1 | **Нейминг и границы.** Имя пакета, `bb.name`, иконка, CLI `dreaming` с командами `status`, `run`, `proposals`, `apply`, `reject`, `undo`, `diary`, `backups`; `git diff --stat origin/main...HEAD -- plugins/bb-plugin-orchestrator` пуст; в добавленных строках документов, кода, тестов и сообщений коммитов нет домашних путей, путей `/opt/`, имён хостов, адресов почты, реальных `thr_*` / `proj_*` / `env_*` ID и трейлеров соавторства; в `server.ts` и `src/` нет синхронных функций ФС (тест границ) и импортов из других плагинов | `tests/manifest.test.ts` [new], `tests/boundaries.test.ts` [new], скан утечек выкладки | всё зелёное, `0` находок |
| D2 | **Pre-Scanner (§5).** На фикстуре найдены: запись с путём, которого нет ни на диске, ни в `git ls-tree HEAD` (`memory.broken-path`), и не найдена запись с путём, который есть только в `HEAD`; битая markdown-ссылка и битая `[[wikilink]]`; относительная дата в записи старше 7 дней и отсутствие сигнала для записи моложе 7 дней; дубль имени между областями и дубль тегов; осиротевший `.claude/**/memory/*.md` только при `scanClaudeMemory: true`, файл не изменён; символическая ссылка в корне не открыта; подставной `execFile` не получил `fetch`; ни одного вызова `bb.sdk.threads.spawn` | `tests/scanner.test.ts` [new] | все сигналы по закрытому списку кодов, `0` вызовов LLM |
| D3 | **Гейты (§6).** Значение по умолчанию `scheduleEnabled === false`, тик при нём не пишет в базу и не зовёт SDK; при включении прогон стартует только при трёх открытых гейтах (по отдельности закрытые Time, Activity — 4 треда или 5 тредов за 1 день, Quiet — работающий тред, последняя активность 10 мин назад, время вне окна — дают `skipped`/`gates-closed`); окно через полночь; вторая параллельная попытка получает `locked` (индекс `dream_runs_running_idx`); строка `running` старше предела становится `failed`/`stale-lock`; 0 сигналов и 0 новых тредов на тике — `skipped`/`no-signals` без `spawn` | `tests/gates.test.ts` [new] | ожидания пункта |
| D4 | **Синтез (§7).** `spawn` получает `visibility: "hidden"`, `environment: { type: "project-default" }`, модель из настроек и режим `readonly`, если провайдер его объявляет, иначе `accept-edits` (никогда `auto`/`full`); при отсутствии обоих — `synth-permission-unavailable` без `spawn`; ответ не JSON, лишнее поле, неизвестный `kind` — `failed` без карточек; `memory.promote` с одним тредом, с двумя связанными через `parentThreadId` или с тредом вне дайджестов — отброшен (`promote-evidence`), с двумя независимыми — принят; скоринг по формуле §7.6 п.6 на контрольных значениях; `stop` и `archive` вызваны ровно по одному разу при успехе, ошибке любого шага после `spawn`, таймауте `wait`, `output === null` и ошибке разбора; сбой `stop` или `archive` не меняет исход и пишет `synth-cleanup-failed`; промпт сверх бюджета — `prompt-over-budget` | `tests/synthesizer.test.ts` [new], `tests/proposals.test.ts` [new] | ожидания пункта |
| D5 | **Path Guard и `[pinned]` (§7.6 п.4–5, §9.5, §10).** `kb.patch` отклоняется для `AGENTS.md`, `CLAUDE.md`, `ROLE.md` на любой глубине (включая другой регистр), `docs/specs/x.md`, `docs/adr/x.md`, `.bb/orchestrator/x.md`, `.git/x.md`, пути с `..`, абсолютного пути, пути через символическую ссылку на каталог вне корня, не-`.md` и `DREAMS.md` экспорта — и при разборе, и при `apply` (файл подменён символической ссылкой после создания карточки); корень внутри `docs/adr` не принимается; `memory.prune` закреплённой записи без битого пути отброшен, с битым путём превращён в `pinned.conflict`; закреплённая запись в `mergeIds` отброшена; `memory.update` закреплённой — `pinned.conflict`; `apply --all` пропускает `pinned.conflict`; `apply <id>` без `--allow-pinned` — `pinned-confirmation-required`; `--all --allow-pinned` — код `2` | `tests/path-guard.test.ts` [new], `tests/apply.test.ts` [new], `tests/cli.test.ts` [new] | ожидания пункта, файлы вне корня не тронуты |
| D6 | **Apply/Undo (§9).** Для каждого из семи типов карточек (для `role_pack.checklist_hint` — фикстурная карточка): применение и отмена на подставном RPC `memory`; несовпадение `expectedVersion` — `stale` без изменений; `sha256` файла изменён после синтеза — `stale`; бэкап пишется до изменения; `undo` возвращает поля записи и байты файла «До»; удалённая запись пересоздаётся `bb memory add` (аргументы массивом, `BB_PROJECT_ID` только для проектной области, `--pinned` для закреплённой), новый `id` в `restored_ref`; правка после применения — `undo-conflict` без изменений; сбой второго шага `memory.merge` откатывает первый и даёт `failed`; ротация оставляет 50 карточек и 20 прогонов, отмена старой — `backup-expired`; временные файлы не остаются; экспорт `DREAMS.md` отказывает чужому файлу и сжатию больше чем вдвое | `tests/apply.test.ts` [new], `tests/store.test.ts` [new] | ожидания пункта |
| D10 | **Сборка и регрессия.** В `plugins/bb-plugin-dreaming`: `npm run typecheck`, `npm test`, `bb plugin build` — код `0`; из корня — `scripts/check-changed-plugins.sh` — код `0`; `dist/` после сборки совпадает с закоммиченным; `git diff --check` чистый | команды раздела «Как проверять» | код `0` |

## Трассировка Волны 2 (не входит в приёмку PLUG-542)

| № | Пункт | Нормативный текст |
|---|---|---|
| D7 | Панель «BB Dreaming» с бейджем ожидающих карточек; Inbox с диффом «До → После», отдельным подтверждением `pinned.conflict` и отменой | dreaming §14.1 п.1–2 |
| D8 | Вкладки Projects & Gates и Diary & Backups; раздел настроек с выбором модели синтеза | dreaming §14.1 п.3–5 |
| D9 | Коннектор оркестратора только на чтение: проверка файла до открытия, закрытие соединения в `finally`, проход не дольше 10 мс на фикстуре, подсказка `role_pack.checklist_hint` после не меньше чем 3 повторяющихся отказов ревью; плагин оркестратора не меняется | dreaming §14.2 |

## Шаги выкладки (после приёмки)

- **R1.** Ревью кода с вердиктом `OK` на публикуемом коммите; публикация в основную ветку штатной командой выкладки оркестратора.
- **R2.** Установка плагина из рабочей копии репозитория на стенде и перезагрузка плагина; `bb dreaming status` отвечает, расписание выключено, карточек нет.
- **R3.** Первый ручной прогон `bb dreaming run --scan-only` на выбранном владельцем проекте, затем полный прогон и разбор инбокса владельцем. Включение `scheduleEnabled` — только по слову владельца.

## Как проверять

```bash
cd plugins/bb-plugin-dreaming
npm ci
npm run typecheck
npm test
bb plugin build
cd ../..
scripts/check-changed-plugins.sh
git diff --check origin/main...HEAD
git diff --stat origin/main...HEAD -- plugins/bb-plugin-orchestrator   # пусто
```

## Новые сущности

- Файлы: `docs/specs/acceptance/PLUG-542.md` (этот договор), `docs/specs/dreaming.md`, `docs/adr/0084-dreaming-plugin-architecture.md`, каталог `plugins/bb-plugin-dreaming/` целиком, `tests/manifest.test.ts`, `tests/boundaries.test.ts`, `tests/scanner.test.ts`, `tests/gates.test.ts`, `tests/synthesizer.test.ts`, `tests/proposals.test.ts`, `tests/path-guard.test.ts`, `tests/apply.test.ts`, `tests/cli.test.ts`, `tests/store.test.ts`.
- Схема: таблицы `dream_runs`, `dream_proposals`, `dream_backups`, `dream_diary` и индексы из dreaming §3.1.

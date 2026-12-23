# Договор приёмки PLUG-551 — уборщик оркестратора: `lsof` на macOS, кэш снимка CWD 2 с и ускорение обхода (`ADR-0091`)

- **Вид работы:** точечная правка плагина `plugins/bb-plugin-orchestrator/` в два этапа: этап 1 (`spec`, только `docs/`) и этап 2 (`code`, реализация и тесты).
- **Нормативный текст:** [orchestrator.md](../orchestrator.md) — ревизия `34.63`: §15 п.3 и п.5 (отсылки), §15.3 [new] пп.1–8.
- **Архитектурное решение:** [ADR-0091](../../adr/0091-orchestrator-janitor-lsof-and-cached-cwd-scan.md) [new].

## Область этапов

- **Этап 1 (`spec`):** `docs/specs/orchestrator.md`, `docs/adr/0091-orchestrator-janitor-lsof-and-cached-cwd-scan.md` [new], `docs/specs/acceptance/PLUG-551.md` [new]. Ноль правок кода.
- **Этап 2 (`code`):**
  - `plugins/bb-plugin-orchestrator/src/janitor.ts` — `createProcessCwdProbe` [new], `resetProcessCwdCache` [new], `parseLsofCwd` [new], `defaultHasProcessIn(root, opts?)`, сигнатура `JanitorDeps.hasProcessIn`, `{ fresh: true }` и признак этапа «пре-архив» во всех местах вызова, кроме скана (§15.3 п.2), правило `node_modules` и пауза раз в 32 каталога в `nestedStorageIn` (§15.3 п.5), память обхода на прогон (§15.3 п.6);
  - `plugins/bb-plugin-orchestrator/src/coordinator-worktrees.ts` — сигнатура зависимости `hasProcessIn`, вызов с `{ fresh: true }`;
  - `plugins/bb-plugin-orchestrator/server.ts` — проброс `opts` в `defaultHasProcessIn` для копий координатора;
  - тесты: `plugins/bb-plugin-orchestrator/tests/janitor-process-probe.test.ts` [new] и новые кейсы в `plugins/bb-plugin-orchestrator/tests/janitor.test.ts`;
  - закоммиченная сборка плагина (`bb plugin build`) — по обычному порядку проекта.
- **Не менять:** схему БД, настройки `janitor`, флаги CLI, тексты строк координатору, навыки `skills/**`, `docs/**` на этапе кода, другие плагины.
- **Правки существующих тестов:** только одна — тест «defaultHasProcessIn matches a live process through a symlinked path» в `tests/janitor.test.ts`: вызовы в цикле ожидания получают `{ fresh: true }` (или перед циклом вызывается `resetProcessCwdCache()`). Остальные существующие тесты не меняются и обязаны проходить как есть.

> [!IMPORTANT]
> **Zero-Leak (публичный репозиторий).** В коде, тестах, спеке, ADR и коммитах — ни реальных имён хостов, IP, портов, путей домашних каталогов, адресов почты, ни реальных идентификаторов тредов, проектов и хостов. В тестах — только временные каталоги (`mkdtemp`) и синтетические значения (`thr_demo01`, `proj_demo`, `host_demo`, `uid` `501`/`1000`).

## Критерии приёмки (`J1–J4`)

| # | Критерий | Где проверяется | Ожидаемый результат |
| --- | --- | --- | --- |
| `J1` | **macOS: `lsof -Fn`** (§15.3 п.4) | `tests/janitor-process-probe.test.ts` [new] | Внедрённые `platform: "darwin"` и `execFile`: процесс внутри копии → `true`; все снаружи → `false`; символическая ссылка → `true`; код `1` с пустым `stderr` → `false`; `ENOENT` у `/usr/sbin/lsof` → повтор с `"lsof"`; `ENOENT` у обоих, таймаут, `maxBuffer`, сигнал, ненулевой код с `stderr` → `null` без кэширования; аргументы и опции — ровно из §15.3 п.4, без `shell`; корень с непечатным символом → `null` без запуска; `parseLsofCwd` берёт только строки `n` |
| `J2` | **Кэш, точки вызова, обход** (§15.3 пп.2–3, 5–7) | `tests/janitor-process-probe.test.ts` [new], `tests/janitor.test.ts` | Кэш 2 000 мс, `{ fresh: true }`, дедупликация одновременных вызовов, `reset()` — по §15.3 п.8; пре-архивные места 3–9 таблицы §15.3 п.2 вызывают `hasProcessIn` с `{ fresh: true }`, места 3–6 обходят `nestedStorageIn` заново (без памяти обхода), без `fresh` вызывают только места скана 1–2; процесс, появившийся после скана, удерживает копию; вложенное хранилище, появившееся между повторной оценкой `evaluateFast` в охране архива и `recheckSupersededFinal`/`recheckZeroFinal`, удерживает копию (`nested-repo`); правило `node_modules` и память обхода — по §15.3 п.8; `missing-dir` — без вызовов `hasProcessIn` и git |
| `J3` | **Zero-Leak** | весь дифф и сообщения коммитов | 0 находок по правилу выше; 0 трейлеров `Co-Authored-By` |
| `J4` | **Живая проверка после выкладки** (выполняет координатор) | `bb orchestrator janitor run --json` | macOS: число копий с `process-unknown` = `0`; Linux: время прогона `< 30 с` на прежнем объёме копий, причины удержания по сравнению с прошлым прогоном не сдвинулись в сторону удаления |

## Обязательные команды проверки (этап 2)

В каталоге `plugins/bb-plugin-orchestrator`:

```sh
npx tsc --noEmit
npm test
```

Из корня репозитория:

```sh
NODE_ENV=test bash scripts/check-changed-plugins.sh
git diff --check
```

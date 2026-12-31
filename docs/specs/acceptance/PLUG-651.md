# Приёмка PLUG-651. `bb-plugin-pi-gateways`: обновление `@get-bb/plugin-sdk` (`0.4.87 → 0.6.132`) и починка 3 тестов на Node 22

Нормативный текст — [pi-gateways.md](../pi-gateways.md) §7. Отдельного ADR нет (обновление зависимости SDK без изменения архитектуры и поведения плагина). При расхождении договора со спекой верна спека.

> [!WARNING]
> Код по этому договору не начинается, пока спека не прошла ревью.

## Контекст и цель

На Node 22 (`v22.24.0`) в `plugins/bb-plugin-pi-gateways/` падают 3 тест-файла, импортирующих хостовый harness через `tests/helpers.ts` (`tests/adoption.test.ts`, `tests/merge-preserve.test.ts`, `tests/refresh-tolerance.test.ts`), с ошибкой:

```text
Error: Dynamic require of "child_process" is not supported
```

внутри `@get-bb/plugin-sdk@0.4.87/dist/host.js` (`cross-spawn@7.0.6`).

Цель — обновить `@get-bb/plugin-sdk` в `plugins/bb-plugin-pi-gateways/` с `0.4.87` до актуальной версии монорепозитория `0.6.132`, чей `dist/host.js` корректно импортируется в Node ESM, и восстановить полное прохождение всех 8 тест-файлов, проверки типов и сборки плагина.

## База и строгие границы

- **База `origin/main`:** `ca12fbb8f5680c7b769104f7f1201b6d41a24b59`.

### Этап `spec` (строго `docs/**`, 0 кодовых файлов)

- `docs/specs/pi-gateways.md` — фиксация целевой версии `@get-bb/plugin-sdk` (`0.6.132`), требования сборки `bb plugin build .` и ссылки на этот договор приёмки в §7.
- `docs/specs/acceptance/PLUG-651.md` [new] — настоящий договор приёмки.

### Этап `code` (строго внутри `plugins/bb-plugin-pi-gateways/`, 0 правок в `docs/**`)

| Файл | Что меняется |
|---|---|
| `plugins/bb-plugin-pi-gateways/package.json` | Обновление `"@get-bb/plugin-sdk"` с `"0.4.87"` на `"0.6.132"`; проверка совместимости `engines.bbPluginSdk` (при необходимости обновление до `">=0.6.132"`). |
| `plugins/bb-plugin-pi-gateways/package-lock.json` | Перегенерация lockfile под `@get-bb/plugin-sdk@0.6.132` (`npm install --package-lock-only` или `npm install` в каталоге плагина). |
| `server.ts`, `host.ts`, `app.tsx`, `tests/helpers.ts` (опционально) | **Только при необходимости по `tsc --noEmit`** — минимальные точечные правки совместимости типов без изменения поведения плагина и без ослабления тестов. |

### Запрещено трогать

- `plugins/bb-plugin-pi-gateways/README.md` (обновляется в `PLUG-650`).
- Любые соседние плагины и файлы вне `plugins/bb-plugin-pi-gateways/` (на этапе `code` — также любые файлы в `docs/**`).
- Живой стенд: плагин `pi-gateways` остаётся в состоянии `disabled`, включать или переустанавливать его на стенде не нужно.

## Критерии приёмки (`P1–P5`)

| № | Критерий | Ожидание |
|---|---|---|
| P1 | Зависимость и lockfile | В `plugins/bb-plugin-pi-gateways/package.json` и `plugins/bb-plugin-pi-gateways/package-lock.json` закреплён `@get-bb/plugin-sdk` версии `0.6.132`; `engines.bbPluginSdk` совместим с `0.6.132`. |
| P2 | Юнит- и интеграционные тесты | `npm test` в `plugins/bb-plugin-pi-gateways/` проходит с кодом `0`: все 8 тест-файлов (`adoption.test.ts`, `contract.test.ts`, `keyref.test.ts`, `manifest.test.ts`, `merge-preserve.test.ts`, `provider-presets.test.ts`, `refresh-tolerance.test.ts`, `write-race.test.ts`) и все тесты зелёные (`0` падений). Прежние `assert` не удаляются и не ослабляются; при необходимости править прежний тест — остановка и вопрос координатору. |
| P3 | Проверка типов | `npm run typecheck` (`tsc --noEmit`) в `plugins/bb-plugin-pi-gateways/` завершается с кодом `0`. |
| P4 | Сборка бандла плагина | `bb plugin build .` в `plugins/bb-plugin-pi-gateways/` завершается с кодом `0`; в собранном `dist/app.js` отсутствуют импорты `node:*` (`0` совпадений). |
| P5 | Общая проверка изменённых плагинов | `NODE_ENV=test bash scripts/check-changed-plugins.sh origin/main` из корня репозитория завершается с кодом `0` и выводит `bb-plugin-pi-gateways: OK`. |

## Проверки этапа `spec`

Из корня репозитория после локального коммита:

```text
node scripts/check-docs-emails.mjs
git diff --check origin/main
git diff --name-only origin/main
gitleaks git --log-opts="origin/main..HEAD" --no-banner
```

Дополнительно:

- список изменённых файлов в `git diff --name-only origin/main` содержит только `docs/specs/pi-gateways.md` и `docs/specs/acceptance/PLUG-651.md` (`0` файлов вне `docs/**`);
- относительные ссылки между `docs/specs/pi-gateways.md` и `docs/specs/acceptance/PLUG-651.md` ведут на существующие файлы;
- `git status --short` пуст.

## Проверки этапа `code`

Из `plugins/bb-plugin-pi-gateways/`:

```text
npm test
npm run typecheck
bb plugin build .
grep -n 'node:' dist/app.js || true
```

Из корня репозитория (после локального коммита):

```text
NODE_ENV=test bash scripts/check-changed-plugins.sh origin/main
node scripts/check-docs-emails.mjs
git diff --check origin/main
gitleaks git --log-opts="origin/main..HEAD" --no-banner
```

Требования к итогам проверок:

- все команды (кроме `grep`, ожидающего 0 совпадений `node:` в `dist/app.js`) завершаются с кодом `0`;
- `git diff --name-only origin/main` не содержит `plugins/bb-plugin-pi-gateways/README.md`, файлов в `docs/**` и файлов соседних плагинов;
- артефакты `dist/` и `node_modules/` не отслеживаются git, `git status --short` после проверок пуст.

## Zero-Leak и гигиена коммитов

- В изменённых файлах, тестах и сообщениях коммитов отсутствуют реальные идентификаторы тредов, адреса, ключи, имена хостов и пути стенда.
- В сообщениях коммитов нет строк об исходном треде и трейлеров соавторства.
- Коммит один, чистый, локальный (без `git push` и PR), под автором из конфигурации репозитория, без обхода хуков и гейтов.
- По завершении этапа рабочая копия чиста, в задаче оставлен отчёт с веткой, SHA и результатами проверок, статус переведён в `in_review`.

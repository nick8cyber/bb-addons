# Приёмка PLUG-669. `bb-plugin-usage-pro` `0.2.4`: поштучный опрос пула `agy -p /usage` (`maxConcurrency=1`, пауза 60 с), дисковый кэш и точечная инвалидация

Нормативный текст — [usage-account-display.md](../usage-account-display.md), ревизия 3.9 (§6 пп. 4, 4б–4д, 7). Ограничения на прямой доступ к Google и файловое хранение токенов пула — [ADR-0029](../../adr/0029-usage-pro-native-google-sources.md) и [ADR-0038](../../adr/0038-provider-agy-pool-token-file-storage.md). При расхождении этого договора со спекой верна спека.

> [!WARNING]
> Код по этому договору не начинается, пока спека не прошла `spec_review` **и** `PLUG-668` (`0.2.3`) не выпущен в `origin/main`. Этап `code` стартует строго поверх `origin/main` после `release` `PLUG-668` (`0.2.3`).

## Железные запреты

- **0 живых вызовов `agy` к серверам Google** в тестах и проверках (только подставной `spawn` через DI).
- **0 вызовов живого RPC `claudeKey.set`**.
- **Неизменность `~/.claude/settings.json`**: контрольная сумма (`sha256sum ~/.claude/settings.json`) до и после прогона тестов, а также до и после `bb plugin reload usage-pro` на стенде должна совпадать; содержимое файла в отчёты не выводится.
- **0 фоновых опросов Google** при пустой очереди `pendingQueue` и отсутствии запросов `getUsage`.
- **0 чтения или записи OAuth-токенов** (`antigravity-oauth-token`, `access_token`, `refresh_token`, `Bearer`) в дисковый кэш или ответы RPC.

## Границы файлов

### Этап `spec` (только `docs/**`)

База — `origin/main`.

- `docs/specs/usage-account-display.md` — ревизия 3.9 (§6 пп. 4, 4б–4д, 7);
- `docs/specs/acceptance/PLUG-669.md` [new] — этот договор.

Не изменяются: `docs/specs/usage-pro-all-machines.md`, `docs/specs/acceptance/PLUG-668.md`, любой код, тесты и `dist/`.

### Этап `code` (только `plugins/bb-plugin-usage-pro/`, строго поверх `0.2.3` в `origin/main`)

| Файл | Что меняется |
|---|---|
| `agy-pool-usage.ts` [new] | Планировщик пула (`maxConcurrency = 1`, `pendingQueue`, 6 DI-констант), персистентный дисковый кэш `agy-pool-usage-cache.json`, точечная инвалидация `markDirty`, обработка сбоев с `10 мин` backoff и `STALE_USAGE_WARNING` |
| `agy-pool-usage.test.ts` [new] | 8 обязательных сценариев `T1–T8` на фейковых таймерах / DI `now` + моке `spawn` (`0` реальных запусков `agy`) |
| `dist/provider-usage-base.js` | Подключение `agy-pool-usage.ts` в режиме пула (`labels.length > 0`), проброс `warning` и `loadedAt` пула, точечная `markDirty(event)`, очистка таймера на `bb.onDispose`; прямой режим (`labels.length === 0`, §6 п. 2а) не меняется |
| `usage-integration.test.ts` | Обновление ровно **1** прежнего сценария `Spec 6.4` под новые интервалы (`stale >= 60 мин`, `thread.idle` с `{ thread: { id: "thread-agy-1", providerId: "agy" } }` и шагом `>= 3 мин`) + новые интеграционные тесты пула |
| `tsconfig.json` | Добавление `agy-pool-usage.ts` и `agy-pool-usage.test.ts` в `"include"` |
| `package.json` | Только `version`: `0.2.3 → 0.2.4` |
| `README.md` | Описание поштучного опроса пула `agy`, дискового кэша и точечной инвалидации |
| `dist/` | Результат `npm run build`, без ручных правок |

**Строго не трогать:** `claude-key.ts`, `credit-retry.ts`, `usage-fast-cache.ts`, `app.bundle.js`, `app.css`, `docs/**`.

**Совместимость прежних тестов `usage-integration.test.ts`.** Прежние тесты `Spec 6.1–6.2`, `Spec 6.2a` (все 4 теста прямого режима и приоритета пула), `Spec 6.3`, `Spec 6.3–6.4`, `Spec 6.4a`, `Spec 6.5`, `Coordinator 2` и `usage-app-schema.test.ts` проходят без правок. Единственное допустимое изменение среди прежних тестов — сценарий `Spec 6.4`: интервал устаревания повышается с `10 мин` до `>= 60 мин`, событие `thread.idle` передаёт `{ thread: { id: "thread-agy-1", providerId: "agy" } }`, а время сдвигается на `>= 3 мин`. Понадобилась другая правка существующего теста — остановка и вопрос координатору.

## Критерии приёмки: модульные тесты `agy-pool-usage.test.ts`

Все сценарии работают на фейковых таймерах (`vi.useFakeTimers()`) или DI `now` и подставном `spawn`; реальный бинарник `agy` не вызывается (`0` живых запусков).

| № | Сценарий | Проверяемое поведение |
|---|---|---|
| T1 | 18 аккаунтов на холодном старте / `prewarm` | Одновременно работает не более одного процесса (`maxConcurrency === 1`), `Promise.all` нет; `prewarm` / первый `fetch` немедленно опрашивает ровно `1` аккаунт (наивысший `priority > 0`, затем лексикографически `label`), остальные вращающиеся ставятся в `pendingQueue` без дубликатов и добираются по одному с шагом `60 с`; аккаунты с `parkedReason`, `install.unavailable` и `priority === 0` не опрашиваются |
| T2 | `force = true` без залпа и с троттлом `15 с` | Первый `force = true` немедленно запускает ровно `1` аккаунт (`maxConcurrency === 1`) и ставит остальные допущенные (включая `priority === 0`, исключая `parkedReason` и `install.unavailable`) в `pendingQueue` с шагом `60 с`; повторный `force = true` через `< 15 с` даёт `0` немедленных запусков; `force = true` через `>= 15 с` запускает `1` следующий верхний кандидат; параллельный вызов при активном `inFlight` не запускает второй процесс |
| T3 | Чужие провайдеры на `thread.idle` / `thread.failed` | События с `event.thread.providerId` из `{ "codex", "claude-code", "acp-devin" }` оставляют `0` пометок `dirty`, не сбрасывают `loadedAt` и дают `0` запусков `agy` при последующем `getUsage({ force: false })` |
| T4 | Точечная инвалидация работавшего аккаунта + ротация `previousAccountLabel` | `markDirty` на `thread.idle` / `thread.failed` с `providerId: "agy"` сам не запускает `agy`; по `thread-accounts-state.json` помечается только `entry.accountLabel`, а при `(switchedAtMs ?? 0) > loadedAt` также `entry.previousAccountLabel` — остальные аккаунты пула не трогаются; пере-опрос срабатывает не чаще `3 мин` (`AGY_POOL_ACTIVE_MIN_INTERVAL_MS`) и с глобальным шагом `60 с`; при отсутствии треда в файле используется фолбэк по `max(lastUsedMs, cooldownUpdatedAtMs) > loadedAt` из `accounts-state.json`; при отсутствии штампов или `event.thread` — вращающиеся аккаунты с теми же барьерами `3 мин` и `60 с` |
| T5 | Истечение `resetsAt` у спящего аккаунта | Кэшированный аккаунт младше `60 мин` с окном `usedPercent > 0` и `Date.parse(resetsAt) <= now` поднимается в эшелон 2 и пере-опрашивается (при `now - loadedAt >= 3 мин` и открытом окне `60 с`); окно с `usedPercent === 0` (включая `1970-01-01T00:00:00Z`) или невалидным `resetsAt` опрос не запускает |
| T6 | Персистентность через рестарт + битый JSON + `0` OAuth-токенов | Запись кэша в `<userHome>/.bb/plugins/usage-pro/agy-pool-usage-cache.json` (`version: 1`) выполняется атомарно через `.tmp` + `renameSync`; новый экземпляр после рестарта гидратирует свежие записи и на `prewarm` / `getUsage({ force: false })` делает `0` запусков `agy`; записи старше `24 ч` отбрасываются; битый JSON или неверная `version` обрабатываются fail-open без исключений; файл кэша не содержит OAuth-токенов (`antigravity-oauth-token` не читается) |
| T7 | Отказ процесса `agy` (`10 мин` backoff + `warning`) | При ошибке `spawn`, `code !== 0` или таймауте `15 с`: выставляется `failureBackoffUntilMs = now + 10 мин` и `lastPoolProbeAtMs = now`; на `force = false` аккаунт пропускается до конца backoff; прежние `ok`-окна и `loadedAt` сохраняются с `warning = "Usage could not be refreshed. Showing last known data."`, при холодном сбое `usage = null` без `machine.error`; успешный последующий опрос очищает `warning` и backoff; `code === 0` без `command.data.groups` сохраняет прежний фолбэк `Quota` с `dirty = false` |
| T8 | Очистка таймера и перепроверка перед фоновым запуском | После исчерпания `pendingQueue` (и при `dispose()`) активных таймеров `0`, при продвижении виртуального времени на часы запускается `0` процессов; перед фоновым запуском перепроверяются `existsSync(accDir)` (и наличие файла токена), свежие `parkedReason`, `install.unavailable` и `priority === 0` (для нефорсированных записей) — удалённый каталог или свежеприпаркованный аккаунт пропускается без запуска `agy` |

## Критерии приёмки: интеграция и сборка

- Новые интеграционные тесты в `usage-integration.test.ts` подтверждают сквозную работу через `providerUsagePlugin` / `getUsage`:
  - `warning` на карточке пула при отказе `agy` поверх кэшированных `ok`-окон и его очистка при восстановлении;
  - отсутствие сброса кэша пула `agy` на `thread.idle` / `thread.failed` от `codex` / `claude-code`;
  - поштучный опрос пула из нескольких аккаунтов без залпа (`maxConcurrency = 1`) и сохранение кэша на диске между экземплярами плагина.
- `usage-app-schema.test.ts` проходит без изменений `app.bundle.js` (паритет серверной и клиентской strict-схем сохранён).
- `npm test`, `npm run typecheck` и `npm run build` в `plugins/bb-plugin-usage-pro/` завершаются с кодом `0`.

## Проверки этапа `spec`

Из корня репозитория после локального коммита:

```text
git diff --name-only origin/main
git diff --check origin/main
node scripts/check-docs-emails.mjs
gitleaks git --log-opts="origin/main..HEAD" --no-banner
```

Ожидание: ровно два файла (`docs/specs/usage-account-display.md` и `docs/specs/acceptance/PLUG-669.md`), все проверки без замечаний, `git status --short` пуст. Zero-Leak соблюдён: в документах нет идентификаторов тредов, личных почт, адресов стенда, абсолютных путей хоста, портов и секретов.

## Проверки этапа `code`

Из `plugins/bb-plugin-usage-pro/`:

```text
sha256sum ~/.claude/settings.json
npm ci
npm test
npm run typecheck
npm run build
sha256sum ~/.claude/settings.json
```

Из корня репозитория после локального коммита:

```text
NODE_ENV=test bash scripts/check-changed-plugins.sh origin/main
git diff --name-only origin/main
git diff --check origin/main
node scripts/check-docs-emails.mjs
gitleaks git --log-opts="origin/main..HEAD" --no-banner
```

## Приёмка на стенде (после `release` `0.2.4`)

Выполняет координатор, итог — комментарием в задачу `PLUG-669`.

1. Снять `sha256sum ~/.claude/settings.json` до `bb plugin reload usage-pro`.
2. Выполнить `bb plugin reload usage-pro` (без живых вызовов `claudeKey.set` и без ручного провоцирования залпов `agy`).
3. Снять `sha256sum ~/.claude/settings.json` после перезагрузки — сумма обязана совпасть с шагом 1.
4. Убедиться по логам/процессам, что при открытии поповера и завершении тредов чужих провайдеров нет одновременных залпов `agy -p /usage` (`maxConcurrency = 1`), а дисковый кэш `agy-pool-usage-cache.json` создаётся без OAuth-токенов.

## Отчёт

Ветка, полный SHA, список изменённых файлов, итог каждой проверки с кодом выхода, результат `T1–T8` (на этапе `code`) и подтверждение неизменности `~/.claude/settings.json`. Коммит локальный, под автором из конфига репозитория, без push, PR и трейлеров соавторства.

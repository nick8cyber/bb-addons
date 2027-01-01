# Приёмка PLUG-666. `bb-plugin-usage-pro` `0.2.2`: автоповтор лимитов Codex по `resetsAtMs`, очередь BB 0.52.1 и удержание `message.dispatch`

Нормативный текст — [codex-credit-retry.md](../codex-credit-retry.md), ревизия 3. Отдельного ADR нет: правка остаётся внутри существующего обработчика. При расхождении договора со спекой верна спека.

> [!WARNING]
> Код по этому договору не начинается, пока спека не прошла ревью **и** `PLUG-661` (`0.2.1`) не выпущен в `origin/main`. Этап `code` стартует строго поверх `origin/main` после этого `release`.

## Железные запреты

- Не вызывать живой `claudeKey.set`.
- Не изменять живой `~/.claude/settings.json`.
- Не провоцировать живые ошибки моделей и не повторять чужие треды на бою.
- Все проверки поведения — только на изолированном `createFakePluginHost`.

## Границы файлов

### Этап `spec` (только `docs/**`)

База — `origin/main` `080b3a73`.

- `docs/specs/codex-credit-retry.md` — ревизия 3;
- `docs/specs/acceptance/PLUG-666.md` [new] — этот договор.

`docs/specs/usage-pro-claude-key-toggle.md` принадлежит `PLUG-661` и не меняется.

### Этап `code` (только `plugins/bb-plugin-usage-pro/`)

| Файл | Что меняется |
|---|---|
| `credit-retry.ts` | Спека §2–§6 |
| `credit-retry.test.ts` | Группы `T1–T6` и перечисленные ниже правки прежних тестов |
| `package.json` | Только `version`: `0.2.1 → 0.2.2`; SDK остаётся `0.6.49` |
| `package-lock.json` | Только поля версии самого плагина, если они там хранятся |
| `README.md` | Раздел об автоповторе: время сброса, предел ожидания, правила очереди, удержание |
| `dist/` | Результат `npm run build`, без ручных правок |

Вне списка ничего не меняется, в том числе `server.ts`, `claude-key.ts`, `app.bundle.js`, `dist/provider-usage-base.js` и `docs/**`.

**Допустимые правки прежних тестов.** Меняется контракт очереди, поэтому:

- случай `waiting on plugin` переходит из «блокирует» в «не блокирует»;
- тесты смешанной очереди, повторной проверки очереди и «не вставать за сообщением пользователя» используют `makeQueueEntry()`, а его строка по умолчанию — `waiting`/`plugin`; им явно задаётся `state: "queued"`, `waitingOn: null`.

Остальные прежние проверки не удаляются и не ослабляются. Понадобилась другая правка — остановка и вопрос координатору.

## Критерии приёмки: тесты `credit-retry.test.ts`

Время и случайность подменяются (`Date.now`, `Math.random`), границы проверяются при `random = 0` и `random = 1`.

### T1. Точное время сброса

- Для `workspace_member_credits_depleted` и `workspace_credits_depleted` с `windows[].resetsAtMs` в будущем `threads.retry` вызван один раз с `sendAt` от `resetsAtMs + 15_000` до `resetsAtMs + 45_000` и текстом «Лимит окна Codex — автоповтор после сброса»; `last.reason = "subscription-window-reset"`.
- `blockedWindowResetAtMs`: максимум среди `blocked`; более позднее окно `allowed` не учитывается при наличии `blocked`; без `blocked` — максимум среди всех; `null`, `NaN`, `0` и отрицательные отброшены; пустой список и `null` на входе → `null`; `blocked` без времени при `allowed` со временем → `null`.

### T2. Отказ без времени сброса

- `workspace_credits_depleted` без годного `resetsAtMs` → `isWorkspaceCreditFailure` = `false`, `threads.retry` не вызван.
- `workspace_member_credits_depleted` без `windows` → попытки 1–4 через 15, 30, 60, 120 мин плюс 0–30 с, прежний текст строки, `last.reason = "workspace-member-credits"`.
- `resetsAtMs <= now` → та же лестница.
- Попытка 5 → `attempts-exhausted` и со временем сброса, и без него.

### T3. Предел ожидания

- `"6 hours"` и `"24 hours"`: сброс ровно на пределе — ретрай поставлен; на 1 мс дальше — `declined: "beyond-maximum-wait"`, `threads.retry` не вызван.
- `"No limit"`: сброс через 7 суток — ретрай поставлен.
- `getSettings` отсутствует, бросает исключение или вернул неизвестное значение — ретрай поставлен.
- Лестница без времени сброса пределом не ограничивается.

### T4. Очередь BB 0.52.1

- Не блокируют: `waiting` с каждым из `thread-busy`, `turn-starting`, `stopping`, `provisioning`, `plugin`; `scheduled` с `time` или `plugin` и `sendAt > retryAt`; ретрай `failed_exhausted`; ретрай `superseded`.
- Блокируют: живой `retry`; `groupWithNext: true`; `interaction`, `host-offline`, `app-update`; `queued`, `claimed`, `failed_retrying`, `failed_exhausted`; `scheduled` с `sendAt` `null`, `NaN`, раньше `retryAt` и равным ему; неизвестный `waitingOn.kind`.
- Полный путь: `turn.failed` при очереди из строк `thread-busy` и `plugin` ставит ретрай; строки очереди не изменились.

### T5. Удержание `message.dispatch`

Хук берётся из `harness.inspection.registrations.hooks["message.dispatch"]`, контекст — из `makeMessageDispatchHookContext`.

- После отказа с `resetsAtMs > now` `start-turn` другого Codex-треда того же хоста получает `wait` с `sendAt` от `blockedUntilMs + 45_000` до `blockedUntilMs + 60_000` и причиной «Лимит окна Codex до HH:MM UTC».
- Пропускаются: `join-turn`; другой провайдер; другой хост; строка `retry` в `queuedMessages`; тред через пул; истёкшее окно; плагин после `dispose`.
- **Собственный ретрай:** заглушка `threads.retry` сама вызывает хук с `initiator: "system"` и пустым `queuedMessages` — ответ `proceed`. После завершения вызова и после его исключения такая же отправка удерживается.
- Два отказа с разным временем → действует большее.
- Окно переживает `reload` (чтение из KV).
- Ошибка KV, ошибка RPC и зависший RPC → `proceed` без исключения; зависший — в пределах 3 секунд. Без закрытого окна RPC не вызывается.
- Отказ треда через пул окно не создаёт.
- `thread.idle` Codex-треда того же хоста с непустым ответом раньше сброса: окно удалено из памяти и KV, `recheckCount` вырос на 1, следующая отправка проходит. Не снимают окно: пустой ответ, другой провайдер, другой хост, тред через пул. `recheckCount` при этом не растёт.
- Хост без `experimental_hooks` загружается, ретрай работает.

### T6. Полный прогон и неизменность живых настроек

- `npm test`, `npm run typecheck` и `npm run build` — код выхода `0`.
- Контрольная сумма живого `~/.claude/settings.json` до и после прогона совпадает. Содержимое файла в отчёт не выводится. Если сумма изменилась, исполнитель останавливается и сообщает координатору: файл мог изменить и сам владелец.

## Проверки этапа `spec`

Из корня репозитория после локального коммита:

```text
git diff --name-only origin/main
git diff --check origin/main
node scripts/check-docs-emails.mjs
gitleaks git --log-opts="origin/main..HEAD" --no-banner
```

Ожидание: ровно два файла из раздела «Границы файлов», остальные команды без замечаний, `git status --short` пуст. В документах нет идентификаторов тредов, адресов стендов, портов, почты и секретов.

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

## Отчёт

Ветка, полный SHA, список файлов, итог каждой команды с кодом выхода, результат `T1–T6`. Коммит локальный, под автором из конфига репозитория, без push, PR и трейлеров.

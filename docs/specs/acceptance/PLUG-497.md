# Договор приёмки — поддержка ключа `windsurf_api_key` в `credentials.toml` Devin (PLUG-497)

Нормативный текст: `docs/specs/provider-devin.md` §12.1, §12.2, §12.4, `docs/adr/0067-devin-usage-tracking.md`.

Автоматические тесты W1–W3 работают **строго на фикстурах с синтетическими значениями и DI-стабах `fetch`/`fs`** без запуска реального `devin`, `agy`, `opencode` (даже `--help`/`--version`) и без чтения реального `credentials.toml`.

| № | Пункт | Файл и имя теста | Ожидание |
|---|---|---|---|
| W1 | Фикстура `credentials.toml` в реальном 5-польном формате диска (`windsurf_api_key`, `api_server_url` с `https://`, `devin_webapp_host`, `devin_api_url`, `org_id`, без `api_key`, только синтетические значения): `parseDevinCredentialsToml` нормализует секрет в поле `api_key` (сохраняя форму `{ api_key, api_server_url, devin_api_url, devin_webapp_host, org_id }`); `readDevinAccount` без сетевых вызовов возвращает `{ email: null }` без утечки секрета; `readDevinUsage` нормализует секрет в единое внутреннее `apiKey`, передаёт его в `GetUserStatusRequest.metadata.apiKey` и возвращает `{ supported: true, usage: { status: "ok", ... } }`, проходящий `providerUsageSchema` из `plugins/bb-plugin-provider-devin/src/vendor/acp-bridge.js` | `plugins/bb-plugin-provider-devin/scripts/devin-usage.test.mjs`: `windsurf_api_key fixture yields status ok in readDevinUsage and local account in readDevinAccount` | `ok` |
| W2 | Приоритет `api_key ?? windsurf_api_key` в `parseDevinCredentialsToml`, `readDevinUsage`, `readDevinAccount` и при прямом вызове `fetchDevinUserStatus`: при наличии обоих непустых ключей (и при `api_key` выше `windsurf_api_key`, и при `windsurf_api_key` выше `api_key` в TOML, а также при прямом вызове `fetchDevinUserStatus({ api_key, windsurf_api_key, api_server_url })`) выбирается `api_key`; при отсутствии или пустом/пробельном `api_key` и непустом `windsurf_api_key` (в TOML и при прямых вызовах `fetchDevinUserStatus({ windsurf_api_key, api_server_url })` и `fetchDevinUserStatus({ api_key: "   ", windsurf_api_key, api_server_url })`) используется `windsurf_api_key`; при отсутствии или пустоте обоих ключей `parseDevinCredentialsToml` возвращает `api_key: null`, `readDevinAccount` — `null`, `fetchDevinUserStatus` — `{ kind: "unauthenticated" }`, а `readDevinUsage` — `{ supported: true, usage: { status: "unauthenticated" } }` без сетевых вызовов | `plugins/bb-plugin-provider-devin/scripts/devin-usage.test.mjs`: `api_key takes priority over windsurf_api_key regardless of key order and falls back when api_key is empty` | `ok` |
| W3 | Защита секрета (`apiKey` из `windsurf_api_key`) единым санитайзером ошибок (`sanitizeErrorMessage`): при HTTP `500` и при сетевой ошибке `fetch`, содержащей активный синтетический `apiKey`, а также пары `windsurf_api_key=<иное синтетическое значение, не равное активному apiKey>`, `windsurf_api_key:<иное синтетическое значение>`, `api_key=<иное синтетическое значение>` и `api_key:<иное синтетическое значение>`, ни активный `apiKey`, ни одно из иных синтетических значений секретов не появляются в `usage.message` и логах (пары маскируются в формате `<ключ>=[redacted]`: имя ключа может остаться, значение — никогда); `readDevinAccount` не возвращает ни `api_key`, ни `windsurf_api_key`, ни `apiKey` | `plugins/bb-plugin-provider-devin/scripts/devin-usage.test.mjs`: `windsurf_api_key secret and key-value fragments are redacted from error messages and readDevinAccount` | `ok` |
| W4 | Регрессия и сборка `bb-plugin-provider-devin`: все существующие тесты PLUG-496 (D1–D8, включая D7a), `npm run vendor`, `npm test` и `npm run typecheck` в `plugins/bb-plugin-provider-devin` зелёные | Команды в разделе «Как проверять» ниже | `ok` |
| W5 | Гигиена публичного репозитория: в изменённых и новых файлах нет реальных значений ключей, домашних путей, личных email, идентификаторов тредов/проектов и доменов стенда; `git diff --check` чистый | Проверка `git diff --check` и сканирование диффа | `ok` |
| W6 | Живая проверка после выкладки (повтор D14): после выкладки и перезагрузки `provider-devin` на основном хосте `bb settings usage --refresh` показывает `acp-devin` со `status: "ok"` и актуальным тарифом (без чтения и вывода реального `credentials.toml`) | Ручная проверка координатором после выкладки | `ok` |

## Как проверять

Смотрит ревьюер: в `git diff origin/main -- '*test*'` нет удалённых `assert` и ослабленных проверок D1–D8; в тестах нет запусков реальных бинарников `devin`/`agy`/`opencode` и чтений реального `credentials.toml`.

Размеченного блока команд для узла `checks` в договоре нет намеренно (в корне репозитория нет `package.json`, команды запускаются из каталога плагина).

Из `plugins/bb-plugin-provider-devin`:

```text
npm run vendor && npm test && npm run typecheck
```

Из корня репозитория:

```text
git diff --check
```

Все названные тесты W1–W3 и существующие тесты D1–D8 (включая D7a) присутствуют в выводе со статусом `ok`, упавших и пропущенных нет.

# Договор приёмки — бинарный `application/proto`, `Authorization: Basic`, 7 полей `Metadata` и диагностика ошибок Connect для `GetUserStatus` (PLUG-499)

Нормативный текст: `docs/specs/provider-devin.md` §12.1, §12.2, §12.4, `docs/adr/0067-devin-usage-tracking.md`.

Автоматические тесты P1–P4 работают **строго на фикстурах с низкоэнтропийными синтетическими значениями и DI-стабах `fetch`/`fs`** без запуска реального `devin`, `agy`, `opencode` (даже `--help`/`--version`) и без чтения реального `credentials.toml`.

| № | Пункт | Файл и имя теста | Ожидание |
|---|---|---|---|
| P1 | Формат запроса и разбор ответа (`fetchDevinUserStatus` / `readDevinUsage`): исходящий запрос всегда ровно один `POST <api_server_url>/exa.seat_management_pb.SeatManagementService/GetUserStatus` с заголовками `Connect-Protocol-Version: 1`, `Content-Type: application/proto`, `Accept: application/proto`, `Authorization: Basic <apiKey>` и бинарным телом `Uint8Array` от `encodeGetUserStatusRequestProto` (без первичного JSON-запроса и без фолбэка при HTTP `415`); ответ `200` с `Content-Type: application/proto` (включая параметры `; charset=utf-8`) декодируется через `decodeGetUserStatusResponseProto`, ответ `200` с `Content-Type: application/json` разбирается как JSON; оба пути возвращают `{ supported: true, usage: { status: "ok", ... } }`, проходящий `providerUsageResultSchema` из `plugins/bb-plugin-provider-devin/src/vendor/acp-bridge.js` | `plugins/bb-plugin-provider-devin/scripts/devin-usage.test.mjs`: `fetchDevinUserStatus always sends binary application/proto with raw Basic auth and decodes both proto and JSON responses` | `ok` |
| P2 | Заголовок `Authorization: Basic <apiKey>` и санитайзер `sanitizeErrorMessage`: заголовок `Authorization` равен строго `` `Basic ${apiKey}` `` без base64-кодирования (не `Basic base64(apiKey)` и не `Basic base64(":"+apiKey)`); регулярка санитайзера с `(?:(?:bearer\|basic)\s+)?` целиком маскирует `Authorization: Basic <иной синтетический секрет>`, `Authorization: Bearer <иной синтетический секрет>`, `authorization=Basic <активный apiKey>` (с разделителями `:` и `=`, без учёта регистра) в `Authorization=[redacted]` (имя заголовка может остаться, схема и значение секрета — никогда), сохраняя маскирование `windsurf_api_key` и `api_key` из PLUG-497; проверяется на ошибке Connect и на сетевом исключении `fetch` | `plugins/bb-plugin-provider-devin/scripts/devin-usage.test.mjs`: `Authorization Basic header is sent without base64 and sanitizer redacts Basic and Bearer secrets` | `ok` |
| P3 | Побайтовая раскладка `encodeGetUserStatusRequestProto` (7 строковых полей `exa.codeium_common_pb.Metadata`): на низкоэнтропийном синтетическом ключе (`fake-key-01`, `extensionVersion: "3000.12.43"`) `assert.deepEqual` с эталонным `Uint8Array` подтверждает внешний тег `0x0a` (поле `1` `metadata`) и внутри ровно 7 полей с точными wire-тегами: `1` (`0x0a`, `ide_name`) = `"chisel"`, `2` (`0x12`, `extension_version`) = `"3000.12.43"`, `3` (`0x1a`, `api_key`) = `"fake-key-01"`, `4` (`0x22`, `locale`) = `"en"`, `5` (`0x2a`, `os`) = `"linux"`, `7` (`0x3a`, `ide_version`) = `"3000.12.43"`, `12` (`0x62`, `extension_name`) = `"chisel"`; при вызове `fetchDevinUserStatus` с `options.platform` `"linux"` / `"darwin"` / `"win32"` в поле `5` (`os`) кодируются соответственно `"linux"` / `"macos"` / `"windows"`, а в `ide_version` — та же версия CLI, что в `extension_version` | `plugins/bb-plugin-provider-devin/scripts/devin-usage.test.mjs`: `encodeGetUserStatusRequestProto produces exact wire bytes for all 7 Metadata fields and maps platform to os` | `ok` |
| P4 | Диагностика JSON-ошибок Connect (`parseConnectErrorResponse`): неуспешный ответ (например, HTTP `400` / `500`) с JSON-телом `{"code":"unauthenticated","message":"..."}` (а также `UNAUTHENTICATED` / `16`) возвращает `{ supported: true, usage: { status: "expired" } }`; неуспешный ответ с JSON-телом `{"code":"invalid_argument","message":"missing ide_name"}` (включая `Content-Type: application/json; charset=utf-8`) возвращает `status: "error"` и `message === "Devin usage request failed (HTTP 400: invalid_argument missing ide_name)."`; секрет (активный `apiKey` или `Authorization: Basic <иной синтетический секрет>`) внутри `message` JSON-ошибки маскируется через `sanitizeErrorMessage`; не-JSON тело (например, `text/plain`), пустое тело или пустые `code`/`message` дают `message === "Devin usage request failed (HTTP <status>)."`; все результаты проходят `providerUsageResultSchema` | `plugins/bb-plugin-provider-devin/scripts/devin-usage.test.mjs`: `Connect JSON error responses map unauthenticated to expired and include sanitized code and message` | `ok` |
| P5 | Регрессия и сборка `bb-plugin-provider-devin`: существующие тесты PLUG-496 (D1–D8, включая D7a) и PLUG-497 (W1–W3) актуализированы в части исходящего бинарного `application/proto` и `Authorization: Basic` (без ослабления проверок нормализации, приоритета ключей, санитайзера и схем); `npm run vendor`, `npm test` и `npm run typecheck` в `plugins/bb-plugin-provider-devin` зелёные | Команды в разделе «Как проверять» ниже | `ok` |
| P6 | Гигиена публичного репозитория и gitleaks: в изменённых и новых файлах нет реальных значений ключей и высокоэнтропийных синтетических токенов, домашних путей, личных email, идентификаторов тредов/проектов и доменов стенда; `git diff --check` чистый | Проверка `git diff --check` и сканирование диффа | `ok` |
| P7 | Живая проверка после выкладки: после выкладки и перезагрузки `provider-devin` на основном хосте `bb settings usage --refresh` показывает `acp-devin` со `status: "ok"` и актуальным тарифом (без чтения и вывода реального `credentials.toml`) | Ручная проверка координатором после выкладки | `ok` |

## Как проверять

Смотрит ревьюер: в `git diff origin/main -- '*test*'` допустимо обновление проверок исходящего формата запроса в D2, D4, W1, W2 (перевод со старого JSON/`devin-cli`/фолбэка HTTP `415` на бинарный `application/proto` + `Authorization: Basic` + 7 полей `Metadata`), но нет удалённых `assert` и ослабленных проверок нормализации, приоритета ключей, санитайзера и схем D1–D8 / W1–W3; в тестах нет запусков реальных бинарников `devin`/`agy`/`opencode`, чтений реального `credentials.toml` и высокоэнтропийных синтетических ключей.

Размеченного блока команд для узла `checks` в договоре нет намеренно (в корне репозитория нет `package.json`, команды запускаются из каталога плагина).

Из `plugins/bb-plugin-provider-devin`:

```text
npm run vendor && npm test && npm run typecheck
```

Из корня репозитория:

```text
git diff --check
```

Все названные тесты P1–P4 и существующие тесты D1–D8 (включая D7a) и W1–W3 присутствуют в выводе со статусом `ok`, упавших и пропущенных нет.

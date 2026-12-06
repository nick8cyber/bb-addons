---
title: Трекинг подписки и лимитов Devin (acp-devin) на всех машинах
status: accepted
date: 2026-12-06
---

# ADR-0067. Трекинг подписки и лимитов Devin (`acp-devin`) на всех машинах

## Контекст

1. Плагин `bb-plugin-provider-devin` подключает локальный Devin CLI как провайдер `acp-devin`, но до PLUG-496 объявлял `maintenance: { health: true, usage: false, installation: false }` и не предоставлял источник квот `provider-usage.v1`. В результате ни `bb settings usage`, ни `bb-plugin-usage-pro` не показывали тариф, остаток лимитов и статус авторизации Devin.
2. На разных хостах одного экземпляра BB могут одновременно существовать разные аккаунты и состояния Devin: общий платный аккаунт на нескольких машинах, истёкшая сессия на другой машине, отсутствие входа или неустановленный CLI. По главному правилу мультимашинного сбора ([`docs/specs/usage-pro-all-machines.md`](../specs/usage-pro-all-machines.md), §2) сервер BB не имеет права читать чужие учётные данные и ходить в API провайдера за другую машину — каждый хост опрашивает свой Devin локально.
3. Исследование бинарника Devin CLI и живого протокола установило:
   - CLI хранит статический секрет и адрес сервера в локальном файле `credentials.toml` (`0600`), без OAuth refresh и без системного keyring: на диске (Linux, macOS, Windows; уточнено по бинарнику в PLUG-497) файл содержит ровно 5 полей — `windsurf_api_key`, `api_server_url`, `devin_webapp_host`, `devin_api_url`, `org_id` (других имён ключа в CLI нет; парсер дополнительно поддерживает синоним `api_key` с приоритетом `api_key ?? windsurf_api_key`);
   - квоты и состояние подписки отдаёт официальный Connect-метод `POST <api_server_url>/exa.seat_management_pb.SeatManagementService/GetUserStatus` (уточнено по дизассемблированию бинарника CLI в PLUG-499): CLI отправляет **только** бинарный `application/proto` (`Connect-Protocol-Version: 1`, `Content-Type: application/proto`, `Accept: application/proto`, `Authorization: Basic <apiKey>` — буквально `"Basic " + apiKey` без base64; у `GetUserStatusRequest` в CLI нет `serde`, только `prost`, и на JSON-запрос сервер отвечает HTTP `400`, а не `415`), передавая в поле `1` (`metadata`) сообщение `exa.codeium_common_pb.Metadata` из 7 строковых полей (`ide_name: "chisel"`, `extension_version`, `api_key`, `locale: "en"`, `os`: `"linux"` / `"macos"` / `"windows"`, `ide_version`, `extension_name: "chisel"`), при этом ошибки Connect возвращаются JSON-телом `{"code":"...","message":"..."}`;
   - квота тарифов `Free` / `Pro` / `Max` / `Teams` общая на аккаунт/организацию и делится между моделями по `credit_multiplier` (промо-модели с нулевым множителем расходуют `0%`);
   - в ответе присутствуют особенности Proto3 и тарифов: на `Max` дневной лимит скрыт флагом `hide_daily_quota = true`, при исчерпании квоты (`0%` остатка) поля `daily_quota_remaining_percent` и `weekly_quota_remaining_percent` опускаются на проводе при ненулевом `*_reset_at_unix`, а значения `18446744073709551615` (`uint64::MAX` / `-1` в `int64`) обозначают отсутствие лимита.
4. По [ADR-0029](0029-usage-pro-native-google-sources.md) (п. 4) плагин `bb-plugin-usage-pro` отклоняет все ресурсы `acp-*` от плагинов-источников, чтобы исключить сторонние обращения к API Google (`acp-antigravity`). Без узкого исключения карточки `acp-devin` от собственного `bb-plugin-provider-devin` отбрасывались бы на трёх этапах коллектора.

## Решение

1. **Локальный опрос на каждой машине через `bb-plugin-provider-devin`.**
   - В `plugins/bb-plugin-provider-devin/src/devin-usage.mjs` реализуются кроссплатформенный поиск `credentials.toml`, локальная проверка аккаунта `readDevinAccount` (без сети и без `fetch`), клиент `GetUserStatus` (исходящий запрос всегда в бинарном `application/proto` с заголовками `Connect-Protocol-Version: 1`, `Accept: application/proto`, `Authorization: Basic <apiKey>` без base64 и 7 полями `Metadata` с `ide_name`/`extension_name = "chisel"`; разбор успешного ответа по `Content-Type` ответа — и `application/proto`, и `application/json` для совместимости и JSON-стабов в тестах; диагностика JSON-ошибок Connect `{ code, message }` через `parseConnectErrorResponse` [new]) и нормализация в схему `provider/usage`.
   - `DEVIN_ACP_DIALECT` (`plugins/bb-plugin-provider-devin/src/devin-dialect.js`) получает блок `DEVIN_ACP_MAINTENANCE` [new] (`loginCommand: "devin auth login"`, `readAccount`, `readUsage`, без `installer`), встраиваемый в вендорный мост через `npm run vendor`; при этом `plugins/bb-plugin-provider-devin/scripts/vendor-acp-bridge.mjs` патчит проверки установщика (`typeof args.maintenance?.installer === "function"`), чтобы `canInstall` / `canUpdate` оставались `false`, а `provider/installation/*` не падали с `TypeError`.
   - `plugins/bb-plugin-provider-devin/server.ts` включает `maintenance: { health: true, usage: true, installation: false }`, объявляет и экспортирует собственный Zod-контракт `devinUsageSourceRpcContract` [new] (идентичный схемам `usageResourceListSchema` / `usageMeasurementSchema` из `plugins/bb-plugin-usage-pro/dist/provider-usage-base.js` без кросс-импорта `dist` соседнего плагина) и регистрирует discoverable RPC `provider-usage.v1.listResources` (с обязательным непустым `label` и `accountKey`) и `provider-usage.v1.getResource` (`{ accountKey, observedAt, usage }` с `accountKey` на верхнем уровне и детерминированными `id`, `kind`, `model`, `cost` у каждого окна, функция `registerDevinUsageSource` [new]). Инвентарь строится по локальным метаданным `bb.sdk.hosts.list()` × `bb.sdk.providers.list({ hostId, capability: "usage" })` без сетевых запросов; `getResource` делегирует опрос конкретному подключённому хосту вызовом `bb.sdk.system.usageLimits({ hostId, providerId: "acp-devin", refresh })` (как в встроенных `provider-acp` / `provider-codex`) с кэшем `ok` на `60_000` мс и in-flight дедупликацией. Это одновременно оживляет `bb settings usage` и `bb-plugin-usage-pro` на всех хостах.
2. **Каноническая идентичность квоты `cognition:devin:<scopeId>:<userId>`.**
   - `userId` — непустой `user_id` из ответа `GetUserStatus`; `scopeId = encodeURIComponent(orgId || teamId || "personal")`, где `orgId` берётся из `plan_info.devin_info.org_id`, а `teamId` — из `team_id`. Поля `primary_org_id` и `api_url` в ключ не включаются (они совпадают у разных личных аккаунтов). При пустом `userId` возвращается `accountKey = null`. Email, отображаемые имена и токены в ключ не входят.
   - В режиме «Все машины» `bb-plugin-usage-pro` дедуплицирует карточки Devin строго по `(providerId, accountKey)` по правилам [`docs/specs/usage-pro-all-machines.md`](../specs/usage-pro-all-machines.md) §4.2.
3. **Узкое исключение для `acp-devin` в `bb-plugin-usage-pro` (уточнение ADR-0029 п. 4).**
   - В `plugins/bb-plugin-usage-pro/dist/provider-usage-base.js` вводится белый список `ALLOWED_ACP_SOURCE_PROVIDER_IDS = new Set(["acp-devin"])` [new], применяемый во всех трёх точках фильтрации (`selected`, сборка `candidates` и финальный фильтр `machine.providers`, рядом с локальным `ARGON_PROVIDER_ID`).
   - Запрет на `acp-antigravity`, `acp-opencode`, `acp-cursor` и любые другие сторонние ресурсы `acp-*` сохраняется безусловно.
   - `acp-devin` трактуется как мультимашинный провайдер (как `codex` и `claude-code`, без ограничения `server === true`, действующего для `agy` и `acp-argon`), получает позицию `3` в порядке вкладок (`codex: 0`, `claude-code: 1`, `agy: 2`, `acp-devin: 3`, `acp-argon: 4`) синхронно в `providerOrder` и `providerTabsFor`, а также русские подписи окон в `formatWindowLabel`.
   - Новых ключей в ответе `getUsage` не добавляется — паритет strict-схем (`plugins/bb-plugin-usage-pro/usage-app-schema.test.ts`) сохраняется без изменений контракта.
4. **Нормализация окон и ограничения отображения.**
   - Флаги `hide_daily_quota` / `hide_weekly_quota` подавляют соответствующие окна; отсутствующий процент остатка в квотном режиме при ненулевом `*_reset_at_unix` трактуется как `0%` остатка (`usedPercent = 100`).
   - Сентинел `uint64::MAX` / `-1` проверяется без потери точности `Number` (по `BigInt` / строке / порогу `Number.MAX_SAFE_INTEGER`) и окна не создаёт; `overage_balance_micros` без лимита как полоса не рендерится, чтобы не искажать расчёт худшего окна и индикатор вкладки.
   - По правилу владельца из [ADR-0047](0047-devin-swe-2-1-subagents.md) любое отображаемое имя модели проходит `cleanDevinModelLabel` [new] (`SWE-2.1 Medium` → `SWE-2.1`).
   - Валидация совместима с `@get-bb/plugin-sdk@0.6.132` и контрактом `devinUsageSourceRpcContract` [new] (идентичным `usageResourceListSchema` / `usageMeasurementSchema` из `usageSourceRpcContract`): в `readDevinUsage` ключ `cost` опускается, когда лимит стоимости отсутствует (в `provider-usage.v1` передаётся `cost: w.cost ?? null`, `model: w.model ?? null`, детерминированный `id`, `kind` и верхнеуровневый `accountKey`), невалидный или пустой `accountEmail` и пустой/пробельный `planName` приводятся к `null`, а выбранный секрет (`api_key ?? windsurf_api_key`) нормализуется в единое внутреннее поле `apiKey`, проходит единый санитайзер ошибок (`sanitizeErrorMessage`, маскирующий также `Authorization: Basic|Bearer <секрет>`, `api_key` и `windsurf_api_key`) и никогда не попадает в логи, ошибки, `readDevinAccount` и RPC.

Подробные контракты зафиксированы в:
- [`docs/specs/provider-devin.md`](../specs/provider-devin.md) §12;
- [`docs/specs/usage-account-display.md`](../specs/usage-account-display.md) §6 п. 5 и §8;
- [`docs/specs/usage-pro-all-machines.md`](../specs/usage-pro-all-machines.md) §2, §4.2, §7.2;
- [`docs/specs/acceptance/PLUG-496.md`](../specs/acceptance/PLUG-496.md);
- [`docs/specs/acceptance/PLUG-497.md`](../specs/acceptance/PLUG-497.md) (уточнение ключа `windsurf_api_key` в `credentials.toml`);
- [`docs/specs/acceptance/PLUG-499.md`](../specs/acceptance/PLUG-499.md) (бинарный запрос `application/proto`, `Authorization: Basic` без base64, 7 полей `Metadata` с `chisel`, диагностика JSON-ошибок Connect).

## Последствия

- На всех подключённых машинах BB появляются живые карточки Devin в `bb settings usage` и в `usage-pro` (как в режиме одной машины, так и в «Все машины» с корректной склейкой общих подписок и изолированными статусами отдельных хостов).
- Учётные данные Devin остаются строго локальными на каждом хосте и не пересылаются на сервер.
- Политика [ADR-0029](0029-usage-pro-native-google-sources.md) в отношении Google Antigravity и сторонних `acp-*` источников не ослабляется.
- Появляется зависимость от стабильности Connect-метода `SeatManagementService/GetUserStatus`, полей `exa.codeium_common_pb.Metadata` и формата `credentials.toml`; отправка родного для CLI бинарного `application/proto` с `Authorization: Basic` устраняет расхождение с протоколом бинарника (HTTP `400` на JSON-запросе).

## Отклонённые варианты

- **Снимать квоту запуском дочернего процесса `devin` из shell:** противоречит ограничениям стенда, создаёт лишние процессы и хрупкую зависимость от текстового вывода CLI.
- **Читать `credentials.toml` удалённых машин на сервере BB:** нарушает инвариант §2 [`docs/specs/usage-pro-all-machines.md`](../specs/usage-pro-all-machines.md) и смешивает учётные данные разных хостов.
- **Снять фильтр `acp-*` в `usage-pro` целиком:** открыло бы путь `acp-antigravity` и прочим сторонним `acp-*` источникам в нарушение [ADR-0029](0029-usage-pro-native-google-sources.md).
- **Использовать `email`, `primary_org_id` или `api_url` как ключ дедупликации:** `primary_org_id` и `api_url` совпадают у разных личных аккаунтов, а email запрещён как ключ квоты правилами [`docs/specs/usage-account-display.md`](../specs/usage-account-display.md) §2.
- **Рендерить `overage_balance_micros` без верхнего лимита как полосу прогресса:** искажает `machineWorstPct`, «Свободнее всего» и индикатор вкладки провайдера.

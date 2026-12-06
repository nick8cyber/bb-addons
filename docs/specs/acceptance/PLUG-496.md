# Договор приёмки — трекинг подписки и лимитов Devin (`acp-devin`) на всех машинах (PLUG-496)

Нормативный текст: `docs/specs/provider-devin.md` §12, `docs/specs/usage-account-display.md` §6 п. 5 и §8, `docs/specs/usage-pro-all-machines.md` §2 / §4.2 / §7.2, `docs/adr/0067-devin-usage-tracking.md`, `docs/adr/0029-usage-pro-native-google-sources.md` п. 4.

Автоматические тесты D1–D12 работают **строго на фикстурах и DI-стабах `fetch`/`fs`** без запуска реального `devin`, `agy`, `opencode` (даже `--help`/`--version`) и без чтения реального `credentials.toml`.

| № | Пункт | Файл и имя теста | Ожидание |
|---|---|---|---|
| D1 | Кроссплатформенный и изолированный поиск `credentials.toml`: `BB_DEVIN_CREDENTIALS_PATH`, `XDG_DATA_HOME` / `~/.local/share`, macOS (`darwin`), Windows (`LOCALAPPDATA`, `APPDATA`); при заданной `BB_DEVIN_CREDENTIALS_PATH` на несуществующий файл реальный домашний каталог не читается; отсутствие файла, пустой `api_key` или недопустимый `api_server_url` возвращают `unauthenticated` без сетевых вызовов | `plugins/bb-plugin-provider-devin/scripts/devin-usage.test.mjs` [new]: `resolveDevinCredentialsPath handles env override, XDG, darwin, win32 and isolates missing override` и `readDevinUsage returns unauthenticated without network calls on missing file, empty api_key or invalid url` | `ok` |
| D2 | Тариф `Max` с `hideDailyQuota = true`, `weeklyQuotaRemainingPercent = 97` и `weeklyQuotaResetAtUnix > 0` → `status: "ok"`, `planLabel: "Max"`, ровно одно окно `Weekly limit` с `usedPercent: 3` и валидным ISO `resetsAt` | `plugins/bb-plugin-provider-devin/scripts/devin-usage.test.mjs` [new]: `Max plan with hideDailyQuota=true emits only Weekly limit` | `ok` |
| D3 | Тариф `Pro` с `hideDailyQuota = false`, опущенным `dailyQuotaRemainingPercent` при `dailyQuotaResetAtUnix > 0` (ловушка Proto3) и `weeklyQuotaRemainingPercent = 50` → два окна: `Daily limit` с `usedPercent: 100` и `Weekly limit` с `usedPercent: 50` | `plugins/bb-plugin-provider-devin/scripts/devin-usage.test.mjs` [new]: `Pro plan treats omitted dailyQuotaRemainingPercent with reset>0 as usedPercent 100` | `ok` |
| D4 | Ответ HTTP `415` на JSON-запрос → повторный запрос с `application/proto` (`encodeGetUserStatusRequestProto`) и корректный разбор `decodeGetUserStatusResponseProto` (`userId`, `orgId`, `planName`, `hideDailyQuota`, daily/weekly проценты и `resetsAt`) | `plugins/bb-plugin-provider-devin/scripts/devin-usage.test.mjs` [new]: `HTTP 415 falls back to binary application/proto and decodes UserStatus` | `ok` |
| D5 | Сентинел `uint64::MAX` (`18446744073709551615`) / `-1` окон не создаёт; конечные `dollarsLimit`, `acuLimit`, `topUpEnabled && monthlyTopUpAmount` формируют окна с `usedPercent` в `[0, 100]` и целыми центами; при отсутствии стоимости ключ `cost` опущен (проходит `providerUsageWindowSchema`); `overageBalanceMicros` без лимита полосу не создаёт; кредитный фолбэк срабатывает только при пустых окнах | `plugins/bb-plugin-provider-devin/scripts/devin-usage.test.mjs` [new]: `sentinel limits create no windows while finite billing, ACU, top-up and credit fallback windows pass schema` | `ok` |
| D6 | Модельные окна `<Daily\|Weekly> · <Model>` содержат поле `model`; `cleanDevinModelLabel` убирает `Medium` у `SWE-2.1`, строка `"SWE-2.1 Medium"` не попадает ни в `label`, ни в `model` | `plugins/bb-plugin-provider-devin/scripts/devin-usage.test.mjs` [new]: `model windows strip Medium from SWE-2.1 in label and model` | `ok` |
| D7 | HTTP `401`/`403` и Connect `unauthenticated` → `expired`; HTTP `500`/сеть/таймаут/ответ без `userStatus` → `error` без утечки `api_key` в `message` и логах; невалидный или пустой email → `accountEmail: null`; выход `readDevinUsage` проходит `providerUsageSchema` из `plugins/bb-plugin-provider-devin/src/vendor/acp-bridge.js` | `plugins/bb-plugin-provider-devin/scripts/devin-usage.test.mjs` [new]: `HTTP 401/403 returns expired, 500/timeout sanitizes api_key, invalid email becomes null and passes acp-bridge schema` | `ok` |
| D8 | `provider-usage.v1` в `plugins/bb-plugin-provider-devin/server.ts` (`registerDevinUsageSource`): `listResources` возвращает ресурс `[hostId, "acp-devin"]` на каждый хост без сетевых походов; `getResource` кэширует `ok` на `60 000` мс при `refresh: false`, обходит кэш при `refresh: true`, дедуплицирует параллельные вызовы, сохраняет `observedAt`, отдаёт локальный `status: "error"` для отключённого хоста и бросает `"Usage resource no longer exists."` при удалённом ресурсе | `plugins/bb-plugin-provider-devin/scripts/devin-usage.test.mjs` [new]: `registerDevinUsageSource lists resources without network, caches ok 60s, deduplicates in-flight, handles disconnected and removed hosts` | `ok` |
| D9 | `bb-plugin-usage-pro` запрашивает и рендерит ресурс `acp-devin`, но не запрашивает и не рендерит `acp-antigravity`, `acp-opencode`, `acp-cursor`; существующий тест `Spec 6.5` зелёный | `plugins/bb-plugin-usage-pro/usage-integration.test.ts`: существующий `Spec 6.5: acp-antigravity resource from a source plugin is neither fetched nor rendered` + новый `PLUG-496: usage-pro fetches and renders acp-devin while blocking acp-antigravity, acp-opencode and acp-cursor` | `ok` |
| D10 | В режиме «Все машины» две машины с одним `accountKey` (`cognition:devin:<scopeId>:<userId>`) склеиваются в одну карточку Devin с двумя строками доступности и свежайшими окнами по `observedAt`; машина с другим ключом — отдельная карточка; машина с `not_installed` скрыта; `machinesNeedingStatusRows` и `MachineSectionAll` не ограничивают `acp-devin` сервером | `plugins/bb-plugin-usage-pro/usage-integration.test.ts`: `PLUG-496: acp-devin deduplicates shared accountKey across machines, isolates distinct key and hides not_installed` и `plugins/bb-plugin-usage-pro/usage-all-machines.test.ts`: `PLUG-496: acp-devin is treated as multi-machine in machinesNeedingStatusRows and MachineSectionAll` | `ok` |
| D11 | Порядок вкладок `codex → claude-code → agy → acp-devin → acp-argon` синхронно в `providerOrder` и `providerTabsFor`; `formatWindowLabel` переводит `Billing cycle`, `ACU limit`, `Extra usage`, `Prompt credits`, `Flow credits` и шаблоны `Daily · <Model>` / `Weekly · <Model>` (сохраняя `Weekly · Fable`) | `plugins/bb-plugin-usage-pro/usage-all-machines.test.ts`: `PLUG-496: providerTabsFor orders acp-devin before acp-argon and formatWindowLabel translates Devin windows` + `plugins/bb-plugin-usage-pro/usage-integration.test.ts`: `PLUG-496: providerOrder places acp-devin before acp-argon` | `ok` |
| D12 | Сборка, тесты и проверка типов в обоих плагинах зелёные, включая проверку паритета strict-схем `plugins/bb-plugin-usage-pro/usage-app-schema.test.ts` и воспроизводимую сборку `npm run build` (`plugins/bb-plugin-usage-pro/scripts/build.mjs`) | Команды в разделе «Как проверять» ниже | `ok` |
| D13 | Гигиена публичного репозитория: в изменённых и новых файлах нет реальных идентификаторов тредов/проектов, домашних путей, личных email, доменов стенда и токенов; `git diff --check` чистый | Проверка `git diff --check` и сканирование диффа | `ok` |
| D14 | Живая проверка после выкладки: перезагрузка `provider-devin` и `usage-pro`; `bb settings usage --refresh` и `usage-pro/getUsage` показывают живую карточку Devin (`Max` на основном хосте, склейка общей подписки в «Все машины», корректные статусы остальных машин) | Ручная проверка координатором после выкладки | `ok` |

## Как проверять

Смотрит ревьюер: в `git diff origin/main -- '*test*'` нет удалённых `assert` и ослабленных проверок `Spec 6.5` / `plugins/bb-plugin-usage-pro/usage-app-schema.test.ts`; в тестах нет запусков реальных бинарников `devin`/`agy`/`opencode` и чтений реального `credentials.toml`.

Размеченного блока команд для узла `checks` в договоре нет намеренно (в корне репозитория нет `package.json`, команды запускаются из каталогов плагинов).

Из `plugins/bb-plugin-provider-devin`:

```text
npm run vendor && npm test && npm run typecheck
```

Из `plugins/bb-plugin-usage-pro`:

```text
npm test && npm run typecheck && npm run build
```

Из корня репозитория:

```text
git diff --check
```

Все названные тесты D1–D11 присутствуют в выводе со статусом `ok`, упавших и пропущенных нет, `plugins/bb-plugin-usage-pro/usage-app-schema.test.ts` зелёный, `git status` после `npm run build` не содержит посторонних абсолютных путей в sourcemaps.

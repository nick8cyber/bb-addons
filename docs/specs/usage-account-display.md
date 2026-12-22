---
title: Usage Pro — идентичность аккаунтов и локальные ошибки квот
status: implemented
owner: coordinator
date: 2026-12-22
revision: "3.8 (2026-12-22 — §9: отдельная секция лимита Google AI Ultra через Pi на вкладке Google; 3.7: 2026-12-06 — §6 п. 5, §7 п. 6, §8: узкое исключение для acp-devin от bb-plugin-provider-devin, порядок вкладок и русские подписи окон Devin, PLUG-496, ADR-0067; 3.6: 2026-12-04 — §6 п. 6: уточнено, что фильтр hideClaudeModels управляется только в Настройках плагина, без нижней строки в поповере; 3.5: 2026-11-30 — §6 п. 2а: фоллбэк прямого режима agy без пула через родной CLI на реальном HOME с macOS Keychain, email из cli.log без чтения OAuth-токенов, локальная классификация ошибок и stale warning; §6 п. 2: SSH_CONNECTION для изоляции файловых токенов пула на macOS/десктопе; 3.4: 2026-11-28, PLUG-437 — разграничение выбора источника на машине и общей квоты; §6 п. 4а — припаркованные аккаунты agy не опрашиваются никогда, даже по кнопке; уточнение release-audit 28.11.2026 — метка install по режимам; протокольная финализация rev3.4 — содержание подтверждено ревью #2879 (OK/0); 3.1: §7/§7.1 — dual-контракт $STATE_DIR: WEB_GEMINI_STATE_DIR/ARGON_STATE_DIR, дефолт provider-web-gemini с фолбэком provider-argon, писатель provider-web-gemini, PLUG-298; 3 — §6 переписан — аккаунты Antigravity только через родной agy, прямой сборщик acp-antigravity удалён, ADR-0029; 2.3 — §7 — карточки acp-argon по accounts-usage.json от provider-argon; 2.2 — §6.2 — дедуп модельных окон по мгновению сброса; §6.5 — порядок окон блоками семейств; 2.1 — §6.3 — отключённые бакеты как у пула; 2 — §6 — карточка acp-antigravity, исключение из запрета фильтра по email)"
tags: [usage-pro, codex, accounts]
---

# Usage Pro — идентичность аккаунтов и локальные ошибки квот

## 1. Наблюдения, разрешение и сохранение

Владелец сказал «да делай» после аудита дублирования Codex и постоянной плашки refresh error. Разрешено исправить отображение и установить проверенный результат. Аккаунты, токены, авторизации, модели, маршруты, Account Pooler enabled/routing и очередь повторов не изменять.

Native Codex и Pi сейчас используют одну quota identity openai:chatgpt:<team-id>… (Team). Сборщик после общего dedup вручную добавляет Pi как Team каждому host и принудительно называет native Plus. Отключённый Pool account остаётся отдельной identity и возвращает usage.status=error. Сборщик бросает исключение на валидном account error и хранит failures, затем делает ошибочным весь host; frontend показывает это на любой вкладке.

Основа — merge 7ac05f5: текущий main ee3e3b0 + четыре уже работающих commit активной ветки fix/codex-retry-scheduled-queue cccb12c. Так сохраняются упакованный backend и существующий credit-retry. Не редактировать активный установленный worktree; работать только в отдельных ветках/worktree. credit-retry.ts и его поведение остаются неизменными.

## 2. Каноническая идентичность и тариф

Выбор источника внутри машины группирует известные ресурсы по `(machineId, providerId, accountKey)`. `accountKey` выдан провайдером в пространстве issuer/account scope. Native source передаёт `accountKey`. Pi получает `openai:chatgpt:<accountId>` из фактического `chatgpt-account-id` запроса. Email, display label, локальный ID ресурса и credentials не служат ключами квоты. Неизвестная идентичность обозначается `null`. Каждая неизвестная запись сохраняется отдельно.

В режиме «Все машины» выбранные ресурсы образуют логические квоты по `(providerId, accountKey)`. Машина определяет доступность этой квоты, включая локальный статус и предупреждения. Сравниваются только точные известные ключи. Отсутствующий ключ в старых ответах или снимках означает неизвестную идентичность. Схемы `getUsage`, выбор общего набора окон и правила расчётов заданы в [спецификации «Все машины», §4.2](usage-pro-all-machines.md#42-логические-квоты-и-доступность-по-машинам-plug-437).

Pi проходит через тот же выбор кандидатов, а не добавляется после него. Одна известная identity в одном host даёт одну карточку и один набор окон: проценты НЕ суммировать, окна разных измерений НЕ склеивать. Выбирать успешное измерение перед ошибкой; среди успешных самое свежее observedAt; при равенстве предпочесть native, затем Pi, затем прочее, стабильно сохраняя исходный порядок. Разные accountKey остаются разными карточками. Для других providerId сохранить прежнее предпочтение shared-source, без изменения Google/Claude логики.

Полный порядок Codex: ok > expired > unauthenticated > error > not_installed > отсутствие измерения. Внутри статуса observedAt=null старше любого известного времени; разницу известных времён до 5000 ms считать равенством, затем native > Pi > other. Победитель занимает исходную позицию первой карточки identity; при полном равенстве сохраняется первый кандидат. Pi использует те же подписи окон, что native (Five-hour limit / Weekly limit), чтобы смена источника не меняла названия квот. actualPlanLabel: free/Free, go/Go, plus/Plus, pro/Pro, max/Max, team/Team, business/Business, enterprise/Enterprise, education|edu/Education; неизвестный непустой id — первая буква заглавная, остальное без выдумывания тарифов; пустой/нестроковый — надёжный fallback либо null.

Pi использует auth-файл сервера. Привязывать его только к серверному host ID из публичного sdk.system.config().primaryHostId (в текущем BB это readPrimaryHostIdFromDataDir), никогда ко всем hosts и не по позиции массива. При неизвестном origin не приписывать Pi удалённому host: допустима отдельная source-группа либо временное отсутствие host-карточки до разрешения origin, без выдуманных измерений.

Тариф native — из актуального normalized usage.planLabel/plan. Тариф Pi — из реального usage API plan_type/plan metadata; JWT plan hint допустим только при соответствии account scope тому же request accountId. При отсутствии надёжных сведений не выдумывать Team/Plus, использовать нейтральную подпись Pi/Codex либо null. Название маршрута можно добавить отдельно, оно не является тарифом.

При смене известной identity в inventory инвалидировать измерение старого accountKey до dedup/показа, независимо от TTL. Pi cache не должен выдаваться за другой аккаунт после ротации auth scope. Секреты остаются только в серверном collector, не входят в RPC, логи, fixtures и отчёты.

Особенность native: не-ok measurement и inventory могут терять accountKey при HTTP error. Для того же (pluginId, resourceId) допустимо наследовать последний известный accountKey только для не-ok/transport error при отсутствии другого non-null ключа. Другой non-null ключ немедленно сбрасывает прежний cache/identity; успешное измерение с null остаётся неизвестным и не объединяется. Удаление ресурса удаляет его identity history. Обязательно проверить error без ключа рядом со здоровым Pi, ротацию известного ключа и первый error без истории. In-flight результат прежней известной identity не должен перезаписывать новую после ротации.

Pi: нет auth entry — нет дополнительного ресурса; entry без пригодного accountId — unknown unauthenticated card, без quota HTTP request и без undefined account header. HTTP 401/403 — expired card с известной identity, прежние квоты не выдаются за успешные. HTTP 429/5xx, malformed response и timeout — local error либо last-known с warning той же identity. Recovery очищает warning. План JWT разрешён только для того же request accountId. Смена auth identity во время запроса не публикует старый результат под новой identity.

## 3. Ошибки и предупреждения

Валидный provider measurement со status=error — данные отдельного ресурса. Сохранять его в measurements и показывать existing account error UI, включая понятный источник в сообщении/подписи. Не бросать на нём transport exception и не поднимать machine.error. Ошибка включённого аккаунта остаётся локальной и не вызывает общей плашки на здоровых вкладках.

Уточнение владельца 2026-11-02: отключённые аккаунты Account Pooler не относятся к отображаемым квотам. Для source pluginId=account-pool читать публичный RPC account.list (input=null, только id/enabled); исключать из inventory и сбора usage только resource.id с явным enabled=false. Аккаунты и их credentials/settings/routing не менять. Включённые и неизвестные IDs не скрывать, даже при status=error; при недоступных/невалидных metadata сохранить обычный inventory. После включения аккаунт возвращается при следующем чтении, без перезагрузки. Не фильтровать по email, тексту ошибки, тарифу или accountKey. Старый cache исключённого ресурса очищается штатной inventory-reconciliation. Проверить disabled+active error, повторное enable/disable без reload, metadata failure и совпадающий id другого source.

Transport/getResource exception также локализовать на соответствующем ресурсе. Если есть старое успешное измерение того же accountKey, сохранить его как last-known и явно показать локальное предупреждение об устаревании/неудачном обновлении; если измерения нет — account error card. Нельзя выдавать stale за свежие, терять действительную ошибку, помечать запрос успешным без данных или удалять неисправные подключения. После успешного refresh локальная ошибка очищается. Проблема одного ресурса не переносится на другую карточку/вкладку/host. У общей квоты она видна у той машины, на которой возникла.

Точный RPC/UI контракт: provider.warning?: string|null — локальный текст предупреждения карточки, optional для обратной совместимости. При stale windows текст явно сообщает, что обновление не удалось и показаны последние данные. Обе strict схемы (handwritten usage-schema в backend и frontend app.bundle.js) принимают поле; frontend отображает warning рядом с карточкой одной машины или с записью доступности этой машины в карточке общей квоты, отдельно от тарифа и окон. Не складывать warning в planLabel. B вправе минимально править handwritten schema section и app.bundle.js (не встроенную реализацию Zod). Новый успешный refresh возвращает null/отсутствие warning.

Тот же контракт, поле установки agy (спека provider-agy-installs §9 п. 3): `usage.install?: string|null` — имя установки agy, обслуживающей аккаунт, только в ветке `status="ok"`; у провайдеров без понятия установок поле отсутствует или `null`. Frontend показывает его меткой `install: <имя>` только при непустой строке. В режиме одной машины метка стоит на карточке аккаунта рядом с тарифом. В режиме «Все машины» она относится к конкретной машине и выводится в записи доступности этой машины внутри карточки логической квоты ([«Все машины», §3.2](usage-pro-all-machines.md#32-вид-все-машины-поповер)), а не в общем тарифе карточки. Метка `Install unavailable: <имя>` в режиме одной машины занимает место тарифа на карточке, а в режиме «Все машины» остаётся в записи доступности своей машины. Значение проставляется при каждой выдаче из `accounts[label].install` общего файла и локального реестра `agy-installs.json` каталога данных provider-agy (собственной копии реестра у usage-pro нет); аккаунт с локально недоступной установкой не опрашивается даже по кнопке обновления и получает `planLabel` `Install unavailable: <имя>` поверх кэша — по образцу `Out of rotation`/`Parked`.

Правило двух схем (PLUG-328): интерфейс держит собственную копию схемы ответа `getUsage` — strictObject-union внутри app.bundle.js, отдельно от серверной схемы `providerUsageRpcContract.getUsage.output` (dist/provider-usage-base.js). Новое поле в ответе сервера вносится в ОБЕ схемы одним коммитом — иначе strict-схема фронта отвергает весь ответ. Паритет ключей ok-ветки закреплён тестом `usage-app-schema.test.ts`: он извлекает union из бандла и сравнивает набор ключей с серверным контрактом.

Настоящие ошибки inventory/listing, сетевой сбой общего frontend RPC, отключённый host остаются видимыми; не убирать все предупреждения безусловно. Если источник с известными ресурсами не перечислился, предупреждение относится к нему; если состав неизвестен, допустима общая inventory warning с названием источника. Рабочие карточки должны оставаться доступны.

На основном live кейсе получить machine.error=null при существующем Pool account usage.status=error и здоровых native/Pi. Не менять Account Pooler ради достижения этого условия.

## 4. Границы файлов и интерфейс

Исполнитель A (Gemini) владеет только plugins/bb-plugin-usage-pro/usage-policy.ts и usage-policy.test.ts. Модуль чистый, без BB SDK, auth IO и сети.

~~~ts
export type UsageIdentity = {
  machineId: string;
  providerId: string;
  accountKey: string | null;
  scopeKind: "host" | "shared";
  usageStatus: string | null;
  observedAt: number | null;
  route: "native" | "pi" | "other";
};
export function codexAccountKey(accountId: unknown): string | null;
export function actualPlanLabel(planType: unknown, fallback?: unknown): string | null;
export function selectAccountResources<T>(
  resources: readonly T[],
  identify: (resource: T) => UsageIdentity,
): T[];
~~~

До раздачи координатор коммитит signature-compatible throwing stub, B не меняет этот файл. A заменяет тела. B при разработке может использовать vi.mock существующего модуля, но финальные integration tests обязаны работать на настоящем A.

Исполнитель B (OpenCode) владеет collector wiring и error policy: dist/provider-usage-base.js как сохранённым backend baseline, его .d.ts, server.ts при необходимости, tsconfig/package config для новых модулей и usage-integration.test.ts. Допустим отдельный небольшой TypeScript adapter для локальных warning/metadata и соответствующие tests, если он улучшает поддерживаемость. Не переписывать встроенный SDK/Zod внутри baseline bundle. Внести минимальные scoped changes в его handwritten collector section; frontend app.bundle.js менять только если existing error card не позволяет показать локальное stale warning. Не редактировать credit-retry.ts, OAuth/маршруты, prefs других плагинов. .bb/plugins.json, README, спеки/ADR и финальные build artifacts — координатор.

Для fake-host integration предусмотреть test-only collector dependency injection userHome (tmp fixture) и fetch/mock collectors. Тесты никогда не читают реальные auth-файлы, не вызывают pi/agy login/refresh и не выполняют внешние quota requests. В рабочем режиме существующий credential flow сохраняется. Не печатать токены ни в каком виде.

DI передаётся в factory ДО запуска любого prewarm: userHome, fetch, exec/spawn runner, agyPath, now, prewarm=false. Тестовые runner/fetch по умолчанию fail-fast; глобальный fetch также throw. Не рассчитывать на vi.mock(node:child_process/fs), потому что baseline использует createRequire. Тест истёкшего fixture token обязан использовать fake runner, не реальную pi auth. tsconfig включает новые .ts/tests. B может временно mock A, но координатор после сведения удаляет mock и запускает real-module tests; финальный B regression commit не должен зависеть от mock A. Исполнители не коммитят generated dist/server.js, dist/app.js/css/meta/maps после своей проверки build — финальная сборка координатора. AGY host-копии явно вне этой задачи; live условие про вторую машину относится только к Codex/Pi.

Задачи A/B запускаются task-specific presets usage-display-gemini и usage-display-deepseek с baseBranch=bb/usage-account-display-20261101, где c251dce — обязательный предок. Первый шаг исполнителя: git merge-base --is-ancestor c251dce HEAD и проверить наличие stub/backend/retry. Если нет — остановиться с ошибкой базы; не реализовывать от main. Зависимости копировать из <worktrees>/usage-account-display/plugins/bb-plugin-usage-pro/node_modules, не symlink production.

## 5. Приёмка и доставка

| Сценарий | Результат |
|---|---|
| Native/Pi same accountKey | Одна карточка, реальные окна/тариф, обе авторизации не изменены |
| Разные/неизвестные IDs, одинаковые email/проценты | Раздельные карточки |
| Разные hosts и server origin | Pi только на своём host; разные hosts не смешиваются |
| Свежий healthy vs stale/error duplicate | Один актуальный набор окон, без суммирования |
| Identity rotation и cache | Старые квоты не приписываются новому account |
| Pool disabled / enabled error + healthy others | Disabled скрыт; enabled error локален, нет общего banner |
| Source transport error + stale data | Локальное честное предупреждение, recovery очищает его |
| Inventory/RPC/offline failure | Реальная ошибка остаётся видимой |
| Credit retry | Прежние tests/поведение и уже созданная очередь сохранены |

Порядок: документный commit → один pre-review opus55-xhigh-review до исполнения → параллельно A+B в отдельных ветках/worktree → проверка координатором реальных modules/integration → один post-review и один advisor_review после implementation/checks → согласование активных агентов только bb-addons → main/push и install path→path с тем же id usage-pro → live checks.

При недоступности исполнителей использовать заданную цепочку, 404/removed не повторять, при 10 min отсутствия рабочих событий сохранять WIP и переключать маршрут. Не расходовать часы на молчание. Есть явное разрешение владельца mem_z5l-vlwc8ru брать Codex/Opus для работы при недоступности базовых исполнителей; перед каждым Claude/Codex запуском проверять usage.

До доставки сохранить source/settings/KV/очереди и старые два dirty generated files main в private backup. Проверить их хэши против ранее снятых fingerprints; если изменились кем-то за время работы — не затирать новые правки. Заменять только затронутые сгенерированные файлы после сохранения исходных данных, не трогать другие dirty paths. Path→path install сохраняет настройки/данные, без uninstall. Откат — прежний path source; не восстанавливать старую глобальную БД поверх новых данных. Не менять provider-retry, active-account selections или Account Pool routing.

Точная цель: <bb-addons>/plugins/bb-plugin-usage-pro; добавить usage-pro в .bb/plugins.json, затем bb plugin install path:<bb-addons> --plugin usage-pro --yes --json. Откат: bb plugin install path:<worktrees>/bb-addons-codex-retry-queue/plugins/bb-plugin-usage-pro --yes --json (старый источник не редактируется). Private backup: <thread-storage>/usage-display-backup; dirty-main-hashes.json содержит сохранённые отпечатки двух main artifacts, также сверять с advisor-language-backup/preexisting-dirty-hashes.json.

Live: у основного хоста один healthy Codex account (Team) с одним набором окон; legacy disabled account отсутствует в виджете, сохранён в Account Pooler и не меняет machine.error. У второй машины нет скопированной Pi source карточки основного хоста. Настоящие transport ошибки включённых аккаунтов не маскировать. Сравнить quota identity/window counts с исходными sources и убедиться, что auth/settings/routes/очередь не менялись. Если подключить другой account, его карточка должна сохраняться (fake tests, без смены живого аккаунта).

## 6. Аккаунты Antigravity — только родной клиент (ревизия 3, 17.11)

Решение владельца 17.11, ADR-0029. Раздел целиком заменяет ревизии 2–2.2 (карточка `acp-antigravity` с прямым чтением квот Google) — она удалена. Причина: условия Antigravity запрещают доступ к сервису через сторонний софт, а прямой сборщик им и был.

1. **Запрет прямых обращений к Google.** usage-pro не читает OAuth-креды Antigravity (`~/.gemini/antigravity-acp/acp_token.json`, `antigravity-oauth-token`), не выпускает access-токены, не обращается к `oauth2.googleapis.com`, `www.googleapis.com/oauth2`, `cloudcode-pa.googleapis.com`, `daily-cloudcode-pa.googleapis.com` и не формирует для Google заголовок `User-Agent`. Модуль `antigravity-acp-usage.ts` и синтезируемая usage-pro карточка `acp-antigravity` удаляются.
2. **Единственный источник квот Antigravity** — родной CLI: `agy --output-format json -p /usage` с `HOME` = каталог аккаунта пула (`~/.bb/plugins/provider-agy/bridge-data/accounts/<label>`) и прокси из файла `proxy` этого каталога, если он есть. Наличие файла токена проверяется без чтения его содержимого. Для пул-аккаунтов при запуске `agy` выставляются `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` и `SSH_CONNECTION` (текущее значение хоста или `127.0.0.1 0 127.0.0.1 0`, если не задано `AGY_KEYRING=1`), чтобы на macOS и десктопном Linux CLI гарантированно использовал файловый токен аккаунта и не перезаписывал его токеном из общего OS keyring (в унисон с `provider-agy`, [ADR-0038](../adr/0038-provider-agy-pool-token-file-storage.md)). Путь бинарника `agy`: `AGY_PATH` → `~/.local/bin/agy` (`agy.exe` и `%LOCALAPPDATA%\agy\bin\agy.exe` на Windows) → `agy` в `PATH`.
2а. **Прямой режим без пула (ревизия 3.5, 30.11).** Если в `~/.bb/plugins/provider-agy/bridge-data/accounts` нет ни одного аккаунта пула, но на серверном хосте существует каталог `~/.gemini/antigravity-cli`, usage-pro опрашивает родной `agy --output-format json -p /usage` с реальным `HOME` пользователя, **не добавляя** искусственные `AGY_CLI_FORCE_FILE_TOKEN_STORAGE` и `SSH_CONNECTION` — это сохраняет работу с macOS Keychain (где файла `antigravity-oauth-token` нет) и с обычным прямым Linux-профилем. Запуск выполняется неинтерактивно (`stdio: ["ignore", "pipe", "pipe"]`, на POSIX `detached: true` и завершение группы процессов по таймауту 15 с), чтобы при отсутствии сессии CLI не ждал TTY и не открывал браузерный логин. Карточка добавляется только к `primaryHostId` с `id = "agy:direct"`, `planLabel = "Direct"`, `accountKey = null`, `observedAt = null`. Отображаемый email (`accountLabel` и `usage.accountEmail`) при наличии извлекается из первых 64 КБ обычного лога `~/.gemini/antigravity-cli/cli.log` (`OAuth: authenticated successfully as …` / `applyAuthResult: email=…`), без чтения OAuth-токенов (ADR-0029); при отсутствии email оба поля равны `null`. Кэш (TTL не короче 180 с) сбрасывается по `thread.idle`/`thread.failed` с минимальным интервалом между фоновыми опросами 60 с (чтобы частые завершения тредов не плодили `log/cli-*.log` в профиле пользователя; явный `force = true` опрашивает сразу) и сохраняется при scoped-обновлении чужих табов. При ошибке анализируются оба потока `stderr` и `stdout`: разлогин (`not logged in`, `not logged into`, `authentication failed`, `cannot complete interactive login` и др.) и протухшая сессия (`session expired`, `token expired`, `invalid_grant`) переводят карточку в `unauthenticated`/`expired` даже поверх предыдущего `ok`; прочие временные сбои после успешного опроса сохраняют последние окна `ok` с `warning = "Usage could not be refreshed. Showing last known data."`, очищаемым при восстановлении; холодный отказ локально классифицируется как `not_installed` (`ENOENT`), `unauthenticated`, `expired` или `error` без поднятия `machine.error`. При наличии хотя бы одного аккаунта пула прямой режим не активируется (безусловный приоритет пула).
3. **Аккаунты вне ротации** (`priority = 0` в `accounts-state.json`) показываются на табе agy наравне с остальными, если у них есть файл токена; `planLabel` — `Out of rotation`. Пометка считается при каждой выдаче, а не при опросе: аккаунт, выведенный из ротации после опроса, сразу показывается с ней и поверх данных из кэша. Исключение из запрета фильтра по email (бывший п. 4) снято: правило §3 «не фильтровать по email» снова без исключений.
4. **Опрос аккаунтов вне ротации — только по явному запросу.** Прогрев, первый показ, истечение кэша и сброс кэша по событиям тредов `agy` для них не запускают; запуск — только при `force = true` (кнопка обновления). Пока опроса не было, карточка есть, но без окон: `status = ok`, `planLabel = Out of rotation`, `windows = []`. Остальные аккаунты пула опрашиваются как раньше (кэш не короче 180 с).
4а. **Припаркованные аккаунты (ревизия 3.2, 18.11, по E2E).** Аккаунт с любым `parkedReason` в `accounts-state.json` (`tos-disabled`, `validation-required`, `auth-dead`, …) usage-pro **не опрашивает никогда** — ни фоном, ни прогревом, ни по истечению кэша, ни по кнопке обновления (`force = true`): такой аккаунт требует ручного действия владельца, а запрос к Google с него — лишний след. На табе он показывается со статусом `ok`, `planLabel` = `Parked: <parkedReason>`, окна — из кэша, если были, иначе пусто. Пометка считается при каждой выдаче. Пул provider-agy делает то же (спека provider-agy-acp §2.3 пп. 7, 11).
5. **Usage-ресурсы `acp-*` от плагинов-источников** usage-pro не запрашивает и не отображает, **за единственным явным исключением** `ALLOWED_ACP_SOURCE_PROVIDER_IDS = new Set(["acp-devin"])` [new] (§8, [ADR-0067](../adr/0067-devin-usage-tracking.md)). Запрет для `acp-antigravity`, `acp-opencode`, `acp-cursor` и всех прочих `acp-*` остаётся безусловным; отдельного таба `acp-antigravity` нет. Карточки `acp-argon` (§7) к ресурсам плагинов-источников не относятся: usage-pro строит их сам из локального файла.
6. **Окна и порядок** — как у карточки пула: Gemini и 3P-модели (Claude/GPT) раздельно, `5h` и `Weekly` из ответа `/usage`; отключённые бакеты передаются как есть. Фильтр скрытия окон Claude/3P (`hideClaudeModels`) управляется только в Настройках плагина, без нижней строки переключения в поповере.
7. **Тесты.** При лежащем в фикстуре `acp_token.json` чтение usage не делает ни одного сетевого запроса (ни через внедрённый `fetch`, ни через глобальный) и не создаёт карточку `acp-antigravity`; файл токена аккаунта пула не читается; аккаунт с `priority = 0` виден на табе agy; без `force` для него нет запуска `agy` ни при первом показе, ни после истечения кэша, ни после сброса кэша по `thread.idle`; с `force` — ровно один запуск с аргументами и `HOME` из п. 2 (и `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` + `SSH_CONNECTION` для изоляции пула); аккаунт, получивший `priority = 0` после опроса, отдаётся из кэша с `Out of rotation`; ресурс `acp-antigravity` от плагина-источника не запрашивается. Для прямого режима (п. 2а): при наличии `~/.gemini/antigravity-cli` без пула и без файла токена `agy` запускается с реальным `HOME` без инъекции `AGY_CLI_FORCE_FILE_TOKEN_STORAGE` и `SSH_CONNECTION`, OAuth-токен не читается даже при наличии, карточка `agy:direct` строится только на `primaryHostId`, email подхватывается из `cli.log` (и безопасно равен `null` без него), кэш переживает scoped-обновление другого таба и сбрасывается по `thread.idle`, временный сбой оставляет окна со stale warning и очищает его при восстановлении, холодные `ENOENT`/`unauthenticated`/`expired`/`error` локализуются на карточке, а при наличии аккаунта пула прямой режим не активируется.

## 7. Gemini Web (Argon) — карточки `acp-argon:<id>` (ревизия 2.3, 17.11)

Секция usage-pro по данным provider-web-gemini, ранее provider-argon (контракт PLUG-289, спека provider-argon §4.4); реализация — PLUG-290.

1. **Источник.** Локальный файл `$STATE_DIR/accounts-usage.json`, который пишет provider-web-gemini (ранее provider-argon): `{"accounts": {"<id>": {"daily": {"percent": N, "resetEpochSec": N}, "weekly": {…}, "tier": "ultra"|"pro", "updatedAt": N, "stale": bool}}}`. `$STATE_DIR` резолвится как у писателя (спека provider-argon §4.4): `WEB_GEMINI_STATE_DIR`, иначе `ARGON_STATE_DIR`, иначе `~/.bb/plugins/provider-web-gemini` при его наличии, с фолбэком на `~/.bb/plugins/provider-argon`. Читается безусловно на каждый `getUsage`: файл дешёвый, а кэш или гейт по `providerId` прятали бы секцию при scoped-рефреше чужого таба — весь snapshot ответа заменяется фронтом целиком (agy и acp-antigravity переживают scoped-запросы за счёт своих кэшей). Карточки привязываются к primary host — файл локален для машины collector'а.
2. **Окна.** `daily` — 5-часовое скользящее окно Gemini Web → подпись «Gemini 5h»; `weekly` → «Gemini Weekly». `percent` — доля использования → `usedPercent` без инверсии; `resetEpochSec` в секундах → `resetsAt` ISO (×1000); невалидное время (не число или <1.6e9) → `resetsAt=null`.
3. **Идентичность и возраст.** id карточки `acp-argon:<account-id>`; `accountLabel` = `<id> · обновлено <возраст>` («только что» / «N мин назад» / «N ч назад» / «N д назад»), `accountEmail=null`: строки таба рендерят `accountEmail ?? accountLabel`, и возраст в accountEmail затенял бы id, делая строки пула неразличимыми. `usage.status="ok"`, `planLabel` — по tier: ultra→Ultra, pro→Pro, прочий непустой — с заглавной буквы, отсутствующий → null.
4. **Stale.** `stale=true` в записи, отсутствующий `updatedAt` или возраст >30 мин → warning «Данные устарели — обновлено <возраст>» (без возраста — «Данные устарели»), `accountLabel` = голый `<id>` — возраст уже в warning.
5. **Защитная валидация.** Файл отсутствует, не парсится, верхний уровень или `accounts` — не объект → секция скрыта без ошибок. Пустой/blank id аккаунта пропускается — `""` ломал бы nonemptyString strict-схему всего ответа `getUsage`. Запись-не-объект пропускается; невалидный `percent` (не конечное число или <0) обнуляет только свою метрику — карточка остаётся с оставшимися окнами.
6. **Регистрация.** В финальном фильтре карточек `acp-argon` допускается наряду с `acp-devin` (§8) и стоит в `providerOrder` после `acp-devin` (`codex: 0`, `claude-code: 1`, `agy: 2`, `acp-devin: 3`, `acp-argon: 4`); таб формируется динамически по `providerId`, регистрация источника не требуется. logoUrl-фолбэк `/api/v1/system/providers/acp-argon/logo`, иконка по умолчанию — glyph Sparkles.

## 8. Devin (`acp-devin`) — подписки и лимиты на всех машинах (PLUG-496)

Контракт подключения источника `acp-devin` от `bb-plugin-provider-devin` ([ADR-0067](../adr/0067-devin-usage-tracking.md), [`provider-devin.md`](provider-devin.md) §12).

1. **Узкое разрешение `acp-devin` в коллекторе (`plugins/bb-plugin-usage-pro/dist/provider-usage-base.js`).** Вводится константа `ALLOWED_ACP_SOURCE_PROVIDER_IDS = new Set(["acp-devin"])` [new], применяемая во всех трёх точках фильтрации `acp-*`:
   - выборка опрашиваемых ресурсов `selected` — допускает `resource.providerId`, входящий в `ALLOWED_ACP_SOURCE_PROVIDER_IDS`;
   - сборка `candidates` машины — допускает `resource.providerId`, входящий в `ALLOWED_ACP_SOURCE_PROVIDER_IDS`;
   - финальный фильтр `machine.providers` — пропускает `!p.providerId.startsWith("acp-") || p.providerId === ARGON_PROVIDER_ID || ALLOWED_ACP_SOURCE_PROVIDER_IDS.has(p.providerId)`.
   Все прочие `acp-*` (`acp-antigravity`, `acp-opencode`, `acp-cursor` и др.) по-прежнему не запрашиваются и не рендерятся; существующий тест `Spec 6.5` в `plugins/bb-plugin-usage-pro/usage-integration.test.ts` остаётся зелёным.
2. **Порядок вкладок.** В `providerOrder` (`plugins/bb-plugin-usage-pro/dist/provider-usage-base.js`) и `providerTabsFor` (`plugins/bb-plugin-usage-pro/app.bundle.js`) синхронно задаётся порядок: `codex: 0`, `claude-code: 1`, `agy: 2`, `acp-devin: 3`, `acp-argon: 4` (в `providerTabsFor`, где `acp-argon` ранее отсутствовал в карте порядка, добавляются оба ключа `"acp-devin": 3` и `"acp-argon": 4`).
3. **Русские подписи окон в `formatWindowLabel` (`plugins/bb-plugin-usage-pro/app.bundle.js`).** Сохраняются действующие переводы `"Daily limit"` → «Дневной лимит», `"Weekly limit"` → «Недельный лимит» и `"Weekly · Fable"` → «Неделя (Fable)»; добавляются:
   - `"Billing cycle"` → «Лимит цикла»;
   - `"ACU limit"` → «Лимит ACU»;
   - `"Extra usage"` → «Доп. баланс (Extra usage)»;
   - `"Prompt credits"` → «Кредиты запросов»;
   - `"Flow credits"` → «Кредиты действий»;
   - шаблон `/^Weekly(?: limit)? · (.+)$/` → «Неделя ($1)» (сохраняя `"Weekly · Fable"` → «Неделя (Fable)»);
   - шаблон `/^Daily(?: limit)? · (.+)$/` → «День ($1)».
   Функция `normalizeUsageMeasurement` (`plugins/bb-plugin-usage-pro/dist/provider-usage-base.js`) **не изменяется**: для `kind !== "custom"` с непустым `model` она переписывает `daily`-окно в `"Daily limit · <Model>"` (`windowLabels.daily = "Daily limit"`), а `weekly`-окно — в `"Weekly · <Model>"`; расширенные шаблоны в `formatWindowLabel` переводят оба варианта в реальной цепочке `normalizeUsageMeasurement` → `formatWindowLabel`.
4. **Мультимашинность и дедупликация.** В `machinesNeedingStatusRows` и `MachineSectionAll` (`plugins/bb-plugin-usage-pro/app.bundle.js`) провайдер `acp-devin` является мультимашинным наравне с `codex` и `claude-code` (не зажимается проверкой `server === true`, как локальные `agy` и `acp-argon`). Дедупликация в режиме «Все машины» идёт по каноническому ключу `cognition:devin:<scopeId>:<userId>` ([`usage-pro-all-machines.md`](usage-pro-all-machines.md) §4.2); машины с `not_installed` скрываются.
5. **Сборка и паритет strict-схем.** Новых ключей в ответе `getUsage` не добавляется; паритет серверной и клиентской strict-схем подтверждается тестом `plugins/bb-plugin-usage-pro/usage-app-schema.test.ts`. Сборка `bb-plugin-usage-pro` выполняется строго командой `npm run build` (`plugins/bb-plugin-usage-pro/scripts/build.mjs`: `plugins/bb-plugin-usage-pro/scripts/patch-zod-locales.mjs` + `bb plugin build .` + `plugins/bb-plugin-usage-pro/scripts/normalize-sourcemaps.mjs`).

### Новые сущности

- `ALLOWED_ACP_SOURCE_PROVIDER_IDS` [new] (`plugins/bb-plugin-usage-pro/dist/provider-usage-base.js`)

## 9. Google AI Ultra через Pi — отдельная секция вкладки Google (ревизия 3.8, 22.12)

Слово владельца 22.12.2026: показать лимит Ultra для внешних приложений в разделе Google, но отдельной секцией. Это не лимит Antigravity: Google ведёт для внешних приложений свой месячный запас, общий на все модели.

1. **Источник.** `plugins/bb-plugin-usage-pro/pi-ultra-usage.ts` [new] запускает `pi -p --no-session --extension <файл> --model google-ai-ultra/gemini-helium "/bb-ultra-usage"`. Расширение выполняется внутри Pi и запрашивает `v1alpha:getUsagePerUserQuota`; запроса к модели нет. Запрет §6 п. 1 и [ADR-0029](../adr/0029-usage-pro-native-google-sources.md) (п. 4) сохраняется: usage-pro сам к Google не обращается и токен не читает. В `~/.pi/agent/auth.json` проверяется только наличие ключа `google-ai-ultra`. Файл расширения плагин пишет в `~/.bb/plugins/usage-pro/pi-ultra-usage.mjs`.
2. **Карточка.** `id: "agy:pi-ultra"`, `providerId: "agy"`, только на primary host, после аккаунтов пула. Подпись «Google AI Ultra через Pi», тариф `Ultra`, одно окно «Месячный лимит»: `usedPercent = 100 − remainingPercentage`, `resetsAt` из `resetTime`. Новых ключей в ответе `getUsage` нет.
3. **Секция.** `PiUltraSection` в `app.bundle.js` ставит над карточкой заголовок «Отдельный лимит для внешних приложений» в обоих режимах поповера: одна машина и все машины. В Настройках карточка идёт без заголовка.
4. **Частота.** Не чаще раза в 3 минуты; события тредов кэш не сбрасывают. Кнопка обновления (`force`) опрашивает сразу, параллельные запросы делят один запуск Pi. Запрос с другой вкладки Pi не запускает и отдаёт последнее значение.
5. **Состояния.** Нет входа — карточки нет, Pi не запускается. Вход истёк (Google ограничивает его 7 днями) — `expired` с командой `pi auth login google-ai-ultra`. Сбой опроса — последние данные с предупреждением, а без них `error`. Подсказка о входе берётся из самой карточки, в том числе в Настройках.
6. **Предел ожидания.** Запуск Pi ограничен 20 секундами: по их истечении плагин убивает группу процессов Pi и сразу считает опрос сбоем, не дожидаясь закрытия потоков. Зависший Pi не задерживает остальные лимиты дольше этого срока.
7. **Тесты.** `pi-ultra-usage.test.ts` и `Spec 9` в `usage-integration.test.ts`, `usage-all-machines.test.ts`.

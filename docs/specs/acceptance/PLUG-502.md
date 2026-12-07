# Договор приёмки — фильтрация отключённых хостов без наблюдений Devin в `listResources` (PLUG-502)

Нормативный текст: `docs/specs/provider-devin.md` §12.4 п. 2, `docs/adr/0067-devin-usage-tracking.md`.

Область изменений кода: только `plugins/bb-plugin-provider-devin/server.ts` и тесты `plugins/bb-plugin-provider-devin/scripts/devin-usage.test.mjs`. Плагин `bb-plugin-usage-pro` проверен (карточки `acp-devin` приходят исключительно через `provider-usage.v1` от `provider-devin`, стороннего источника нет) и не изменяется.

Автоматические тесты L1–L3 работают **строго на фикстурах и DI-стабах `bb.sdk.*`** без запуска реального `devin`, `agy`, `opencode` (даже `--help`/`--version`), без сетевых вызовов и без чтения реального `credentials.toml`.

| № | Пункт | Файл и имя теста | Ожидание |
|---|---|---|---|
| L1 | Отключённый хост без успешных наблюдений скрыт в `listResources`, а `getResource` бросает `"Usage resource no longer exists."`: в `registerDevinUsageSource` зарегистрированы подключённый хост и отключённый хост (`status: "disconnected"`, без прошлых успешных наблюдений) с провайдером `acp-devin`; `listResources({})` делает `0` вызовов `bb.sdk.system.usageLimits`, проходит `devinUsageSourceRpcContract` и возвращает только подключённый хост; `getResource` по отключённому хосту (`refresh: false` и `refresh: true`) не вызывает `bb.sdk.system.usageLimits` и завершается ошибкой `/Usage resource no longer exists\./`; если подключённый хост получил только не-`ok` статус (например, `unauthenticated`, `expired`, `not_installed` или `error`, без единого `status: "ok"`), а затем перешёл в `status: "disconnected"`, он также исчезает из `listResources`, а `getResource` бросает `/Usage resource no longer exists\./` | `plugins/bb-plugin-provider-devin/scripts/devin-usage.test.mjs`: `listResources hides disconnected host without successful observation and getResource throws` | `ok` |
| L2 | Отключённый хост с хотя бы одним успешным наблюдением остаётся в `listResources` и отдаёт сохранённые `accountKey` / `observedAt` в `getResource` (до перезагрузки плагина): после успешного `getResource` (`status: "ok"`, `accountKey: "cognition:devin:org-1:usr-1"`, `observedAt: T1`) на подключённом хосте и последующего перехода хоста в `status: "disconnected"` вызов `listResources({})` (без сети) продолжает возвращать ресурс с `accountKey: "cognition:devin:org-1:usr-1"`, а `getResource` не вызывает `bb.sdk.system.usageLimits`, не бросает RPC-ошибку и возвращает `{ accountKey: "cognition:devin:org-1:usr-1", observedAt: T1, usage: { status: "error", message: 'Host "<hostName>" is disconnected.', plan: null, accountEmail: null, planLabel: null } }`, проходя `devinUsageSourceRpcContract`; то же проверяется для успешного наблюдения с `accountKey: null` (`lastObservedAt.has(resourceId)` остаётся `true`); при повторной регистрации `registerDevinUsageSource` (имитация перезагрузки плагина со сбросом in-memory карт) тот же отключённый хост скрыт в `listResources`, а `getResource` бросает `/Usage resource no longer exists\./` | `plugins/bb-plugin-provider-devin/scripts/devin-usage.test.mjs`: `disconnected host with prior successful observation stays listed and preserves accountKey and observedAt until plugin reload` | `ok` |
| L3 | Подключённые хосты видны в `listResources`, включая `unauthenticated`, а `listResources` не ходит в сеть и детерминирован: подключённый хост до первого опроса и после `getResource` со статусом `unauthenticated` (без `ok`-наблюдений) остаётся в `listResources` (при `status === "connected"`), `getResource` возвращает `status: "unauthenticated"`, `accountKey: null`, `observedAt: null`; подключённый хост с пустым `displayName` получает фолбэк `label: "Devin"`; хост с `type: "ephemeral"` пропускается; повторные вызовы `listResources({})` при неизменных входных данных возвращают идентичный детерминированный результат и делают ровно `0` вызовов `bb.sdk.system.usageLimits` и `fetch` | `plugins/bb-plugin-provider-devin/scripts/devin-usage.test.mjs`: `connected hosts remain listed including unauthenticated and listResources stays deterministic without network` | `ok` |
| L4 | Регрессия и сборка `bb-plugin-provider-devin`: существующий тест D8 актуализирован под правило PLUG-502 (офлайн-хост без наблюдения не попадает в первичный `listResources`, локальный `status: "error"` для отключённого хоста проверяется после успешного наблюдения, фолбэк `label: "Devin"` — на подключённом хосте, без ослабления проверок кэша 60 с, `refresh: true`, in-flight дедупликации, `devinUsageSourceRpcContract` и удалённого хоста); `npm run vendor`, `npm test` и `npm run typecheck` в `plugins/bb-plugin-provider-devin` зелёные | Команды в разделе «Как проверять» ниже | `ok` |
| L5 | Гигиена публичного репозитория: в изменённых и новых файлах нет реальных имён машин, ID хостов, идентификаторов тредов/проектов, домашних путей, личных email, доменов стенда и реальных секретов; `plugins/bb-plugin-usage-pro` не затронут; `git diff --check` чистый | Проверка `git diff --check` и сканирование диффа | `ok` |
| L6 | Живая проверка после выкладки: перезагрузить **оба** плагина — `provider-devin` и `usage-pro` (для сброса in-memory карт наблюдений в `provider-devin` и `machineSnapshots` в `usage-pro`), затем выполнить `bb plugin rpc call usage-pro getUsage` (`{ "force": true, "machineIds": null, "providerId": null, "maxAgeMs": 0 }`); у отключённой машины без наблюдений Devin в текущем процессе отсутствует карточка `acp-devin` в `providers` (пустая/ошибочная карточка пропала из Usage Pro), а подключённые машины с Devin (включая `unauthenticated`) отображаются как прежде | Ручная проверка координатором после выкладки | `ok` |

## Как проверять

Смотрит ревьюер: в `git diff origin/main -- '*test*'` допустимо обновление сценария D8 под правило PLUG-502 (перевод проверки локальной ошибки отключённого хоста на хост с предшествующим успешным наблюдением и проверки фолбэка `label: "Devin"` на подключённый хост), но нет удалённых `assert` и ослабленных проверок D1–D8, W1–W3 и P1–P4; в тестах нет запусков реальных бинарников `devin`/`agy`/`opencode` и чтений реального `credentials.toml`; файлы `plugins/bb-plugin-usage-pro/` не изменялись.

Размеченного блока команд для узла `checks` в договоре нет намеренно (в корне репозитория нет `package.json`, команды запускаются из каталога плагина).

Из `plugins/bb-plugin-provider-devin`:

```text
npm run vendor && npm test && npm run typecheck
```

Из корня репозитория:

```text
git diff --check
```

Все названные тесты L1–L3 и существующие тесты D1–D8 (включая D7a), W1–W3 и P1–P4 присутствуют в выводе со статусом `ok`, упавших и пропущенных нет.

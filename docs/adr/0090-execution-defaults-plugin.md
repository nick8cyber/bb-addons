---
title: Execution Defaults — отдельный плагин единых дефолтов запуска и проброса env для всех провайдеров
status: accepted
date: 2026-12-23
updated: 2026-12-23
---

# ADR-0090. `bb-plugin-execution-defaults` (`Execution Defaults`) — единые дефолты запуска и проброс `env` для всех провайдеров

- **Статус:** принято (`2026-12-23`).
- **Задача:** `PLUG-550` (Этап 1 — спецификация и договор приёмки; Этап 2 — реализация плагина).
- **Связанные спецификации:** [execution-defaults.md](../specs/execution-defaults.md) [new] (r1.1), [договор приёмки PLUG-550](../specs/acceptance/PLUG-550.md) [new].
- **Связанные решения:** [ADR-0077](0077-postpublish-non-live-build-artifacts.md) (политика закоммиченных артефактов `dist/`), [ADR-0085](0085-dreaming-plugin-architecture.md) (конвент структуры нового плагина на `@get-bb/plugin-sdk@0.6.132`).

## Контекст

В ядре BB дефолт режима прав запуска — `auto`. Провайдеры без `"auto"` в `capabilities.permissionModes` проваливаются в `"full"`, а провайдеры с поддержкой `"auto"` (например `claude-code`, `codex`) стартуют в `Auto`. В `claude-code` режим `--permission-mode auto` включает внутренний классификатор безопасности с малым окном (~200k), добавляя задержки и преждевременное автосжатие посреди хода.

При этом выбор режима прав в композере BB (`bb.promptbox.permission-mode`) [new] хранится только в `localStorage` конкретного браузера или окна и записывается только на экране `New thread` до первого сообщения. Выбор не синхронизируется между устройствами, сбрасывается в новом браузере и не обновляется при переключении внутри уже открытого треда.

Кроме режима прав, проектам и провайдерам — включая будущие пользовательские и ACP-провайдеры (`acp-*`) — нужны централизованно управляемые с сервера BB дефолты `reasoningLevel`, `serviceTier`, `model` и безопасный проброс переменных окружения (`env`).

Ограничения контракта `@get-bb/plugin-sdk@0.6.132`, определившие архитектуру:

1. **Скалярные настройки.** `bb.settings.define` принимает только скалярные дескрипторы (`string`, `boolean`, `number`, `select`, `project`); многострочный JSON расширенных правил хранится в строковом поле `rules` [new] с флагом `experimental_multiline: true`.
2. **Точечная регистрация `experimental_contributeEnv`.** `bb.providers.experimental_contributeEnv(providerId, resolve)` принимает конкретный `providerId` (масок на уровне SDK нет), а повторная регистрация того же `providerId` бросает исключение. При этом регистрация допустима в живом плагине после загрузки фабрики, а лимит возврата резолвера — не более 32 записей `ExperimentalPluginProviderEnvEntry`.
3. **Хук `message.dispatch` не переписывает параметры запуска.** `MessageDispatchHookDecision` возвращает только `proceed`, `wait` или `reject`, а контекст несёт `thread.providerId` и `requestedExecution.providerId`. Следовательно, дефолты пикеров должны применяться на стороне композера (где пользователь сразу видит итоговый выбор до отправки), а `message.dispatch` идеально подходит для ленивой регистрации `experimental_contributeEnv` для новых провайдеров до старта процесса.
4. **Форма `ProviderInfo` на клиенте и сервере.** В `ProviderInfo` (`experimental_useProviders()`, `bb.sdk.providers.list()`) поля `permissionModes` и `supportsServiceTier` находятся внутри `provider.capabilities`, тогда как `reasoningLevels` и `serviceTiers` — необязательные массивы `{ id, label, ... }` на верхнем уровне `ProviderInfo`.
5. **Публичный SDK и вендоренный UI.** Серверный CLI регистрируется через `bb.cli.register(...)`. Примитивы `@bb/settings-section` — это рецепт shadcn (`npx shadcn add @bb/settings-section`), который вендорится в исходники плагина; частные пакеты `@bb/*` в `package.json` запрещены.

## Решение

1. **Отдельный компактный плагин** `plugins/bb-plugin-execution-defaults` [new] (`pluginId: "execution-defaults"`, `bb.name: "Execution Defaults"`, CLI `bb execution-defaults`, `@get-bb/plugin-sdk@0.6.132`), без изменений в ядре BB и других плагинах.
2. **Серверное хранение настроек и детерминированный каскад правил (`src/policy.ts` [new]).**
   - Шесть декларативных настроек `bb.settings.define`: `enabled`, `defaultPermissionMode` [new], `defaultReasoningLevel` [new], `defaultServiceTier` [new], `upgradeExistingAuto` [new], `rules` [new].
   - Чистая функция `resolveExecutionRule` [new] сводит слои от общего к частному: `Global → wildcard providers (prefix*, по возрастанию длины префикса) → exact provider → Project base → Project wildcard providers → Project exact provider`. Словарь `env` наследуется сверху вниз; значение `null` в более частном слое удаляет ключ верхнего слоя.
   - Битый JSON в `rules` обрабатывается fail-safe: плагин не падает, верхнеуровневые настройки продолжают действовать, а структурированная ошибка видна в `validate`, `show`, RPC и UI.
3. **Адаптация под реальные capabilities и невидимый контроллер `experimental_appOverlay` (`app.tsx` [new]).**
   - `adaptToProviderCapabilities` [new] сверяет правило с живым `ProviderInfo` (`capabilities.permissionModes` с матрицей fallback, `reasoningLevels` на верхнем уровне `ProviderInfo`, `capabilities.supportsServiceTier` и `serviceTiers`).
   - Невидимый слот `app.slots.experimental_appOverlay({ id: "composer-defaults" })` [new] синхронизирует `window.localStorage.setItem("bb.promptbox.permission-mode", globalMode)` и диспатчит `StorageEvent` при включённом `defaultPermissionMode !== "inherit"` один раз на изменение настройки (мгновенно обновляя in-memory Jotai `atomWithStorage`, устраняя мигание на экране `New thread` и не перетирая ручной выбор в активной сессии).
   - Для композеров (`useComposers()`) политики штампов разделены: для `scope.kind === "new-thread"` хранится только *текущий* активный `{ stampKey, settingsRevision }` на `composer.key` (`newThreadActiveStampByComposer` [new]), перезаписываемый при смене `providerId`/`projectId` (сохраняя корректность возврата `providerA → providerB → providerA`) и сбрасываемый по подписке `composer.onSubmitted` (чтобы разовый ручной оверрайд не переносился на следующие новые треды в том же окне); постоянная `Map<stampKey, settingsRevision>` (`appliedRevisionMap` [new]) используется только для существующих тредов (`scope.kind === "thread"`), где дополнительно соблюдается `upgradeExistingAuto` (`off` / `from-auto` / `always`).
4. **Динамическая регистрация `experimental_contributeEnv` + хук `message.dispatch` (`server.ts` [new]).**
   - Идемпотентный реестр `registeredProviders` [new] + `ensureProviderRegistered(providerId)` [new] на старте собирает `providerId` из `bb.sdk.providers.catalog()`, `bb.sdk.providers.list()` и явных (не масочных) ключей `rules`.
   - Хук `bb.experimental_hooks.on("message.dispatch", ...)` синхронно регистрирует неизвестный ранее `providerId` (из `ctx.thread.providerId` и `ctx.requestedExecution.providerId`) в `try/catch` и всегда возвращает `{ action: "proceed" }`, гарантируя проброс `env` будущим провайдерам с первого хода без перезагрузки.
   - При `enabled === false` или пустом эффективном `env` резолвер возвращает `[]` — ноль конфликтов с `agent-proxy` и другими плагинами.
5. **Жёсткая валидация и denylist `env` (`validateEnvMap` [new]).**
   - Имя переменной: `/^[A-Z_][A-Z0-9_]{0,127}$/`.
   - Регистронезависимый жёсткий denylist системных, загрузчиковых, рантайм-инъекционных и BB-переменных (`PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `TMPDIR`, `PWD`, `OLDPWD`, `LD_PRELOAD`, `LD_*`, `DYLD_*`, `NODE_OPTIONS`, `NODE_PATH`, `ELECTRON_RUN_AS_NODE`, `PYTHONSTARTUP`, `PYTHONPATH`, `RUBYOPT`, `PERL5OPT`, `BASH_ENV`, `ENV`, `ZDOTDIR`, `BB_*`).
   - Значение: длина UTF-8 ≤ 4096 байт, без нулевых байт `\0`; число переменных на провайдер ограничено лимитом SDK (≤ 32).
6. **Секция настроек, RPC, CLI и навык.**
   - `app.slots.settingsSection` (`ExecutionDefaultsSettings` [new]) на вендоренных примитивах `@bb/settings-section` и токенах темы показывает живых провайдеров (`experimental_useProviders()`), проекты (`sdk.projects.list()`), правила и словарь `env`, сохраняя изменения через RPC `updateRules` [new].
   - RPC `getEffectivePreview` [new], `updateRules` [new], `syncProviders` [new]; CLI `bb execution-defaults` (`show`, `resolve`, `validate`); навык `plugins/bb-plugin-execution-defaults/skills/execution-defaults/SKILL.md` [new].

## Рассмотренные альтернативы

| Вариант | Почему отклонён |
| --- | --- |
| Менять дефолт `auto` или хранилище `bb.promptbox.permission-mode` в ядре BB | Требует форка и постоянного сопровождения ядра при обновлениях BB; задача целиком решается через публичный Plugin SDK |
| Внедряться в DOM пикеров через `contentScript` и хранить настройки только в `localStorage` | Хрупкая зависимость от DOM-разметки, нет синхронизации между устройствами, нельзя пробрасывать `env` на сервере |
| Переопределять `permissionMode` в серверном хуке `message.dispatch` | Контракт `MessageDispatchHookDecision` поддерживает только `proceed \| wait \| reject` без мутации `requestedExecution`; кроме того, пользователь должен видеть фактический режим в пикере до отправки |
| Захардкодить статический список `providerId` для `experimental_contributeEnv` | Не покрывает будущие и пользовательские ACP-провайдеры (`acp-*`) без правок и пересборки плагина |
| Разрешить произвольные имена `env` или ограничиться мягким предупреждением | Риск инъекции библиотек и опций рантайма (`LD_*`, `DYLD_*`, `NODE_OPTIONS`, `BASH_ENV`) и поломки внутреннего контракта BB (`BB_*`) |
| Импортировать `@bb/settings-section` как npm-пакет | Частные пакеты `@bb/*` недоступны внешним плагинам и запрещены правилами публикации SDK; рецепт вендорится в исходники плагина |

## Последствия

- **Безопасный дефолт после установки:** при значениях по умолчанию (`enabled: true`, `defaultPermissionMode: "inherit"`, `defaultReasoningLevel: ""`, `defaultServiceTier: "inherit"`, `upgradeExistingAuto: "off"`, `rules: "{}"`) плагин не меняет выбор пикеров и возвращает `[]` из `experimental_contributeEnv` до явной настройки пользователем.
- **Универсальность:** любые текущие и будущие провайдеры (включая `acp-*`) получают дефолты пикеров через живой `ProviderInfo` и проброс `env` с первого хода через `message.dispatch` + `syncProviders`.
- **Границы применения:**
  - Дефолты пикеров применяются к открытым UI-композерам (`new-thread` и, по `upgradeExistingAuto`, `thread`); треды, созданные напрямую через CLI/API без UI-композера, используют аргументы вызывающей стороны.
  - Host-scoped запросы провайдера (`threadId: null, projectId: null`, например листинг моделей) для нового провайдера, не известного на старте и не перечисленного явно в `rules`, начнут получать `env` после `syncProviders` или первого `message.dispatch`.
- **Зависимость от экспериментальных поверхностей SDK:** используются `experimental_appOverlay`, `experimental_useProviders`, `experimental_contributeEnv`, `experimental_hooks`, `experimental_multiline`, `experimental_set`. При стабилизации или переименовании этих поверхностей в будущих версиях BB потребуется минорная адаптация плагина.

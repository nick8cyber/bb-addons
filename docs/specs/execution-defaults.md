---
title: Execution Defaults — единые дефолты запуска и проброс env для всех провайдеров
status: approved
date: 2026-12-23
updated: 2026-12-23
revision: 1.2 (2026-12-23, PLUG-550, ADR-0090 — точечная правка по spec_review-2: убран несуществующий в SDK 0.6.132 vitest-global-setup в пользу обязательного await host.harness.lifecycle.dispose() в afterEach/finally в tests/server.test.ts, расширен allowlist experimental_scanPublicSdkOnly для vitest/config)
adr: ../adr/0090-execution-defaults-plugin.md
---

# Execution Defaults (`bb-plugin-execution-defaults`)

Нормативная спецификация плагина `bb-plugin-execution-defaults` (`pluginId: "execution-defaults"`). Архитектурное решение и отклонённые альтернативы — [ADR-0090](../adr/0090-execution-defaults-plugin.md). Договор приёмки — [PLUG-550](acceptance/PLUG-550.md). Ссылки вида «§N» указывают на разделы этого документа. Все сущности, создаваемые на Этапе 2, помечены `[new]` и сведены в разделе «Новые сущности».

**Назначение.** Плагин централизованно хранит на сервере BB и детерминированно применяет дефолты запуска (`permissionMode`, `reasoningLevel`, `serviceTier`, `model`) и проброс переменных окружения (`env`) ко всем текущим и будущим провайдерам по каскаду `Global → Provider (включая суффиксные маски acp-*) → Project`, не перетирая ручной выбор пользователя в композере.

## 1. Манифест, структура каталога и политика сборки

1. **Пакет и идентификатор.** `plugins/bb-plugin-execution-defaults/package.json` [new]. Идентификатор плагина в BB выводится из имени пакета без префикса `bb-plugin-`: имя `bb-plugin-execution-defaults` даёт `pluginId: "execution-defaults"`.

```json
{
  "name": "bb-plugin-execution-defaults",
  "version": "0.1.0",
  "type": "module",
  "private": true,
  "description": "Unified server-stored execution defaults and safe provider env injection across all BB providers.",
  "engines": {
    "bb": ">=0.50.0",
    "bbPluginSdk": ">=0.6.132"
  },
  "bb": {
    "name": "Execution Defaults",
    "description": "Unified server-stored execution defaults and safe provider env injection across all BB providers.",
    "branding": {
      "icon": "SlidersHorizontal"
    },
    "server": "./server.ts",
    "app": "./app.tsx",
    "skills": [
      "skills"
    ]
  },
  "scripts": {
    "build": "bb plugin build .",
    "typecheck": "tsc --noEmit",
    "test": "vitest run"
  },
  "dependencies": {
    "zod": "^4.5.4"
  },
  "devDependencies": {
    "@get-bb/plugin-sdk": "0.6.132",
    "@testing-library/react": "^16.3.2",
    "@types/better-sqlite3": "^7.6.13",
    "@types/node": "^22.0.0",
    "@types/react": "^19.0.0",
    "@types/react-dom": "^19.0.0",
    "better-sqlite3": "^12.11.1",
    "cron-parser": "^5.10.6",
    "hono": "^4.13.7",
    "jsdom": "^29.0.0",
    "react": "^19.2.8",
    "react-dom": "^19.2.8",
    "typescript": "^5.7.0",
    "vitest": "^4.1.0"
  }
}
```

   - **Совместимость движка.** `"engines": { "bb": ">=0.50.0", "bbPluginSdk": ">=0.6.132" }` (по образцу `plugins/bb-plugin-orchestrator/package.json`), чтобы плагин устанавливался на BB `0.51.0` и выше.
   - **Опциональные peer-зависимости SDK для тестов и `tsc`.** Пакеты `@types/better-sqlite3`, `better-sqlite3`, `cron-parser` и `hono` добавлены в `devDependencies` **исключительно** для тестового харнеса `@get-bb/plugin-sdk/testing` и проверки типов `tsc --noEmit`. Рантайм плагина (`server.ts` [new], `dist/server.js` [new], `src/**`) **не импортирует** `better-sqlite3`, `node:sqlite`, `cron-parser` и `hono`.
   - **Конфигурация `vitest.config.ts` [new] и очистка фейкового хоста.** `vitest.config.ts` [new] использует только стандартную конфигурацию Vitest (без несуществующего в `exports` SDK `0.6.132` субпути `vitest-global-setup`); изоляция и очистка ресурсов фейкового хоста обеспечиваются обязательным вызовом `await host.harness.lifecycle.dispose()` в `afterEach`/`finally` в `tests/server.test.ts` [new].

2. **Политика `dist/` и `package-lock.json`.** По конвенту репозитория ([ADR-0077](../adr/0077-postpublish-non-live-build-artifacts.md)) и `scripts/check-changed-plugins.sh`:
   - `plugins/bb-plugin-execution-defaults/dist/` [new] (вывод `bb plugin build .`) **коммитится** в репозиторий;
   - `plugins/bb-plugin-execution-defaults/package-lock.json` [new] **коммитится** в репозиторий (обязательно для `npm ci --include=dev` в `scripts/check-changed-plugins.sh`);
   - `plugins/bb-plugin-execution-defaults/.gitignore` [new] игнорирует `node_modules` (без игнорирования `dist/` и `package-lock.json`).
3. **Структура каталога плагина (`plugins/bb-plugin-execution-defaults/` [new]):**

```text
plugins/bb-plugin-execution-defaults/        [new]
├── package.json
├── package-lock.json
├── tsconfig.json
├── vitest.config.ts
├── .gitignore
├── README.md
├── server.ts                                фабрика сервера: settings, contributeEnv, message.dispatch, RPC, CLI
├── app.tsx                                  фронтенд: experimental_appOverlay + settingsSection
├── dist/                                    результат `bb plugin build .` (коммитится)
├── skills/
│   └── execution-defaults/
│       └── SKILL.md                         инструкция для агентов BB (§11)
├── src/
│   ├── policy.ts                            схема правил, валидация, denylist env, resolveExecutionRule, adaptToProviderCapabilities (§2–§6)
│   ├── composer-defaults.ts                 чистая логика штампов, localStorage и патчей композера (§7)
│   ├── rpc.ts                               контракт RPC defineRpcContract (§10)
│   ├── cli.ts                               CLI bb execution-defaults (§11)
│   └── components/
│       ├── settings-section.tsx             вендоренные примитивы @bb/settings-section (§8)
│       └── ExecutionDefaultsSettings.tsx    визуальная секция настроек (§8)
└── tests/
    ├── policy.test.ts                       ED1, ED2, ED3
    ├── composer-defaults.test.ts            ED4
    └── server.test.ts                       ED5 и CLI/RPC
```

4. **Корневая документация (Этап 2).** На этапе реализации добавляется описание `execution-defaults` в корневые `README.md` и `README.ru.md`. На Этапе 1 корневые файлы не меняются.
5. **Границы и Zero-Leak.**
   - 0 импортов из других каталогов `plugins/*` и 0 частных зависимостей `@bb/*` в `package.json` или исходниках. Вендоренный `src/components/settings-section.tsx` [new] не тянет лишних npm-зависимостей (только React и хостовые CSS-токены темы), а вызов `experimental_scanPublicSdkOnly(packageRoot, { allow: [/^react(?:\/jsx-runtime)?$/, /^@testing-library\/react$/, /^vitest\/config$/] })` (чтобы `import { defineConfig } from "vitest/config"` в `vitest.config.ts` [new] не давал ложное нарушение `outside-allowlist`) возвращает `violations: []` и `privateDependencies: []`.
   - 0 приватных данных стенда: в коде, тестах, навыке и документации используются только синтетические идентификаторы (`proj_demo`, `proj_example`, `thr_demo01`, `host_demo`, `acp-future-agent`).

## 2. Декларативная схема настроек (`bb.settings.define`)

Один вызов `bb.settings.define` в `server.ts` [new] (типы строго из `PluginSettingDescriptor` SDK `0.6.132`):

| Ключ | Тип SDK | По умолчанию | Варианты / опции | Смысл |
| --- | --- | --- | --- | --- |
| `enabled` | `boolean` | `true` | — | Глобальный выключатель плагина. При `false` пикеры и `localStorage` не трогаются, а `experimental_contributeEnv` возвращает `[]` |
| `defaultPermissionMode` [new] | `select` | `"inherit"` | `"inherit"`, `"full"`, `"auto"`, `"accept-edits"` | Глобальный дефолт режима прав; `"inherit"` не переопределяет поведение BB |
| `defaultReasoningLevel` [new] | `string` | `""` | любая строка; пустая = не переопределять | Глобальный дефолт уровня рассуждений (например `"high"`, `"medium"`, `"max"`), отфильтровывается по `ProviderInfo.reasoningLevels` |
| `defaultServiceTier` [new] | `select` | `"inherit"` | `"inherit"`, `"default"`, `"fast"` | Глобальный дефолт уровня обслуживания; `"inherit"` не переопределяет |
| `upgradeExistingAuto` [new] | `select` | `"off"` | `"off"`, `"from-auto"`, `"always"` | Политика для открытых существующих тредов (`scope.kind === "thread"`), см. §7.4 |
| `rules` [new] | `string` (`experimental_multiline: true`) | `"{}"` | JSON-документ `RulesDocument` [new] | Расширенные правила по провайдерам, суффиксным маскам `prefix*`, проектам и словарям `env` (§3) |

Рекомендуемые `experimental_optionLabels` для `select`:
- `defaultPermissionMode` [new]: `{ inherit: "Inherit BB default", full: "Full access", auto: "Auto", "accept-edits": "Accept edits" }`
- `defaultServiceTier` [new]: `{ inherit: "Inherit BB default", default: "Default", fast: "Fast" }`
- `upgradeExistingAuto` [new]: `{ off: "Off (new threads only)", "from-auto": "Upgrade threads currently in Auto", always: "Sync once when opening thread" }`

## 3. Структура JSON `rules` и fail-safe валидация (`src/policy.ts`)

### 3.1. Типы данных

```ts
export type PermissionMode = "accept-edits" | "auto" | "full";
export type DefaultPermissionModeSetting = "inherit" | PermissionMode;
export type DefaultServiceTierSetting = "inherit" | "default" | "fast";
export type UpgradeExistingAutoMode = "off" | "from-auto" | "always";

export type EnvPatchMap = Record<string, string | null>;

export interface ProviderRule {
  permissionMode?: PermissionMode;
  reasoningLevel?: string;
  serviceTier?: string;
  model?: string;
  env?: EnvPatchMap;
}

export interface ProjectRule extends ProviderRule {
  providers?: Record<string, ProviderRule>;
}

export interface RulesDocument {
  env?: EnvPatchMap;
  providers?: Record<string, ProviderRule>;
  projects?: Record<string, ProjectRule>;
}
```

### 3.2. Правила валидации (`parseAndValidateRules` [new])

1. Пустая строка или строка из одних пробелов трактуется как пустой документ `{}` без ошибок.
2. Невалидный JSON или корневое значение не-объект (массив, `null`, примитив) даёт ошибку с кодом `invalid_json` [new] или `invalid_root` [new]; документ заменяется на `{}`.
3. Поля `ProviderRule` [new] и `ProjectRule` [new] проверяются строго (неизвестные ключи фиксируются ошибкой `unknown_key` [new]):
   - `permissionMode`: только `"accept-edits" | "auto" | "full"` (значение `"inherit"` в `rules` не допускается — чтобы не переопределять, поле опускается);
   - `reasoningLevel`, `serviceTier`, `model`: должны быть строками, непустыми после `.trim()`; `parseAndValidateRules` [new] нормализует их через `.trim()` в результирующем `ProviderRule` [new] / `ProjectRule` [new];
   - `env`: plain-объект, каждая пара `(name, value)` проходит `validateEnvMap` [new] (§5).
4. Ключи в `providers` (на верхнем уровне и внутри `projects[projectId].providers`):
   - непустая строка без начальных/конечных пробелов;
   - если содержит `*`, то символ `*` допускается **ровно один раз и только последним символом** (`<prefix>*`, например `"*"`, `"acp-*"`, `"acp-web-*"`);
   - шаблоны с `*` не в конце или с несколькими `*` (например `"*acp"`, `"acp-*-dev"`, `"**"`) отклоняются ошибкой `invalid_provider_pattern` [new] и не участвуют в резолве.
5. Ключи в `projects`: непустые строки без пробелов по краям.

### 3.3. Fail-safe поведение

Плагин **никогда не падает** из-за битого `rules` при старте, обновлении настроек, рендере UI или в `experimental_contributeEnv`:

- при ошибке парсинга JSON или корня `rules` подменяется на `{}` — верхнеуровневые настройки (`defaultPermissionMode`, `defaultReasoningLevel`, `defaultServiceTier`) продолжают действовать;
- при ошибке в отдельном ключе `env` или отдельном некорректном правиле невалидная запись отбрасывается и **никогда не инжектируется**, а ошибка добавляется в `errors: PolicyValidationError[]` [new];
- диагностика: `errors[]` всегда видна в CLI `bb execution-defaults show`, `bb execution-defaults validate` (возвращает код выхода `1`), RPC `getEffectivePreview` [new] и баннере секции настроек (§8);
- RPC `updateRules` [new] **отказывает в сохранении** документа с любыми ошибками валидации и возвращает полный список `errors[]`.

## 4. Детерминированный каскад правил (`resolveExecutionRule`)

Функция `resolveExecutionRule(settings, target)` [new], где `target = { providerId: string; projectId?: string | null }`, работает чисто и не требует присутствия `providerId` в каталоге (неизвестные будущие провайдеры вроде `"acp-future-agent"` резолвятся штатно).

### 4.1. Выключенный плагин

При `settings.enabled === false` возвращается пустой результат:

```ts
{
  enabled: false,
  permissionMode: undefined,
  reasoningLevel: undefined,
  serviceTier: undefined,
  model: undefined,
  env: {},
  sources: { env: {} },
}
```

### 4.2. Порядок слоёв (от общего к частному)

При `settings.enabled === true` слои применяются строго в следующем порядке; каждое заданное поле (`permissionMode`, `reasoningLevel`, `serviceTier`, `model`) перезаписывает предыдущее значение и обновляет источник поля:

1. **Global (`"global"` / `"global.env"`):**
   - `defaultPermissionMode !== "inherit"` → `permissionMode`;
   - `defaultReasoningLevel.trim() !== ""` → `reasoningLevel`;
   - `defaultServiceTier !== "inherit"` → `serviceTier`;
   - `rules.env` → базовые переменные окружения.
2. **Global wildcard providers (`"provider-wildcard:<pattern>"`):**
   - Из `rules.providers` выбираются все валидные масочные ключи `<prefix>*`, для которых `providerId.startsWith(prefix)`.
   - Сортируются по **возрастанию `prefix.length`** (длиннее префикс → применяется позже → выше приоритет; при одинаковой длине — лексикографически). Пример: `"*"` (длина 0) → `"acp-*"` (длина 4) → `"acp-web-*"` (длина 8).
3. **Global exact provider (`"provider:<providerId>"`):**
   - Точное совпадение `rules.providers[providerId]` (ключ без `*`).
4. **Project base (`"project:<projectId>"`):**
   - Применяется, только если `projectId` непустой и найден в `rules.projects`.
   - Применяются базовые поля проекта (`permissionMode`, `reasoningLevel`, `serviceTier`, `model`, `env`).
5. **Project wildcard providers (`"project-provider-wildcard:<projectId>:<pattern>"`):**
   - Масочные ключи `<prefix>*` из `rules.projects[projectId].providers`, подходящие под `providerId`, по возрастанию `prefix.length`.
6. **Project exact provider (`"project-provider:<projectId>:<providerId>"`):**
   - Точное совпадение `rules.projects[projectId].providers[providerId]`.

### 4.3. Правила слияния `env`

- На каждом слое словарь `env` обходится в лексикографическом порядке имён:
  - валидная пара `(name, value: string)` устанавливает `env[name] = value` и `sources.env[name] = layerSource`;
  - пара `(name, null)` с валидным и не запрещённым именем **удаляет** `name` из `env` и из `sources.env` (если ключ был задан на более общем слое; более частный слой после этого может снова задать его);
  - невалидный ключ или значение (§5) игнорируется и никогда не попадает в `env`.
- Итоговый объект `env` возвращается с отсортированными по имени ключами для детерминированного вывода и тестирования.

## 5. Валидация безопасности `env` (`validateEnvMap`)

Функция `validateEnvMap(envMap, pathPrefix)` [new] проверяет каждую запись перед сохранением и повторно перед выдачей в `experimental_contributeEnv` (defense-in-depth):

1. **Имя переменной:**
   - должно соответствовать регулярному выражению `/^[A-Z_][A-Z0-9_]{0,127}$/` (длина 1–128 символов, только заглавные ASCII-буквы, цифры и `_`, первый символ не цифра);
   - проверка denylist выполняется **регистронезависимо** по `name.toUpperCase()` (так что `"path"` и `"ld_preload"` также явно отклоняются как запрещённые/невалидные).
2. **Жёсткий denylist (отклоняются валидатором и никогда не инжектируются):**
   - системные переменные среды и путей: `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `TMPDIR`, `PWD`, `OLDPWD`;
   - переменные динамических загрузчиков: `LD_PRELOAD`, любые `LD_*`, любые `DYLD_*`;
   - переменные инъекции рантаймов и оболочек: `NODE_OPTIONS`, `NODE_PATH`, `ELECTRON_RUN_AS_NODE`, `PYTHONSTARTUP`, `PYTHONPATH`, `RUBYOPT`, `PERL5OPT`, `BASH_ENV`, `ENV`, `ZDOTDIR`;
   - служебные переменные BB: любые `BB_*`.
   - Запрет распространяется и на записи с `null`: ключ из denylist с `null` также отклоняется валидатором.
3. **Значение (когда `value !== null`):**
   - должно иметь тип `string`;
   - не должно содержать нулевой байт `\0` (`!value.includes("\0")`);
   - длина в байтах UTF-8 (`new TextEncoder().encode(value).byteLength`) не более `MAX_ENV_VALUE_BYTES = 4096` [new].
4. **Лимит SDK на число переменных провайдера:**
   - Константа `MAX_PROVIDER_ENV_ENTRIES = 32` [new] (контракт `bb.providers.experimental_contributeEnv`).
   - При `enabled === true` в `validate` и `updateRules` [new] проверка лимита (`env_limit_exceeded` [new]) выполняется **всегда** по полному декартову произведению:
     `{все зарегистрированные и явные providerId, синтетические пробы <prefix>__probe__ для каждой маски из rules.providers и rules.projects[*].providers, "__default__"} × {null, все projectId из rules.projects}`.
   - Если для любой пары `(providerId, projectId)` из этого произведения число итоговых ключей `env` превышает `MAX_PROVIDER_ENV_ENTRIES` (`32`), `validate` и `updateRules` возвращают ошибку `env_limit_exceeded` [new], а серверный резолвер при аварийном обходе дополнительно обрезает выдачу до 32 записей с предупреждением `bb.log.warn`.

## 6. Адаптация под capabilities провайдера (`adaptToProviderCapabilities`)

Сверено с реальным типом `ProviderInfo` из `@get-bb/plugin-sdk@0.6.132`:
- `provider.capabilities.permissionModes`: `readonly PermissionMode[]`;
- `provider.capabilities.supportsServiceTier`: `boolean`;
- `provider.reasoningLevels`: `readonly Array<{ id: string; label: string; description?: string; icon?: string }> | undefined` (верхний уровень `ProviderInfo`, **не** внутри `capabilities`);
- `provider.serviceTiers`: `readonly Array<{ id: string; label: string; description?: string; icon?: string }> | undefined` (верхний уровень `ProviderInfo`).

Функция `adaptToProviderCapabilities(rule, providerInfo)` [new] принимает `ResolvedExecutionRule` [new] и `ProviderInfo` (или структурно совместимый объект с `capabilities` и необязательными `reasoningLevels`/`serviceTiers`) и возвращает `ComposerSelection` (без `providerId`, `projectId`, `environment`):

1. **`permissionMode`:** если `rule.permissionMode` задан и `providerInfo.capabilities.permissionModes.length > 0`:
   - если `permissionModes.includes(rule.permissionMode)` → выбирается `rule.permissionMode`;
   - иначе детерминированный fallback по первому найденному в `permissionModes` режиму:
     - для `"full"`: `"auto"` → `"accept-edits"` → `permissionModes[0]`;
     - для `"accept-edits"`: `"auto"` → `"full"` → `permissionModes[0]`;
     - для `"auto"`: `"full"` → `"accept-edits"` → `permissionModes[0]`.
   - если `permissionModes` пустой → `permissionMode` опускается.
2. **`reasoningLevel`:** передаётся, только если `rule.reasoningLevel` задан и `providerInfo.reasoningLevels` непустой и содержит элемент с `id === rule.reasoningLevel`; иначе пропускается.
3. **`serviceTier`:** передаётся, только если `rule.serviceTier` задан, `providerInfo.capabilities.supportsServiceTier === true`, и (когда `providerInfo.serviceTiers` задан и непустой) содержит элемент с `id === rule.serviceTier`; иначе пропускается.
4. **`model`:** если `rule.model` задан непустой строкой — передаётся в patch (примирение с живым каталогом моделей хоста выполняет сам `composer.setSelection` по контракту SDK).

## 7. Фронтенд-контроллер композеров (`app.tsx`, `src/composer-defaults.ts`)

### 7.1. Регистрация оверлея

В `app.tsx` [new] внутри `definePluginApp`:

```ts
app.slots.experimental_appOverlay({
  id: "composer-defaults",
  component: ComposerDefaultsOverlay,
});
```

Компонент `ComposerDefaultsOverlay` [new] возвращает `null` и подписывается на `useComposers()`, `experimental_useProviders()`, `useSettings()` и `experimental_useSidebarThreads()` (только для бессетевого поиска `projectId` по `scope.threadId` в режиме `scope.kind === "thread"`).

### 7.2. Синхронизация `localStorage` без мигания и без перетирания ручного выбора

Ключ BB в `localStorage`: `PROMPTBOX_PERMISSION_MODE_STORAGE_KEY = "bb.promptbox.permission-mode"` [new].

- Когда `settings.isLoading === false`, `enabled === true` и `defaultPermissionMode !== "inherit"`:
  - если `lastSyncedGlobalModeRef.current !== defaultPermissionMode`, внутри `try/catch` сначала читается `const oldValue = window.localStorage.getItem("bb.promptbox.permission-mode")`, затем выполняется `window.localStorage.setItem("bb.promptbox.permission-mode", defaultPermissionMode)` и сразу диспатчится событие синхронизации in-memory Jotai `atomWithStorage` без мигания `Auto`:
    ```ts
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: "bb.promptbox.permission-mode",
        oldValue,
        newValue: defaultPermissionMode,
        storageArea: window.localStorage,
      }),
    );
    ```
    после чего запоминается `lastSyncedGlobalModeRef.current = defaultPermissionMode`.
  - при последующих рендерах с тем же `defaultPermissionMode` запись в `localStorage` и диспатч `StorageEvent` **не повторяются** — ручное переключение пользователя в активной сессии не перетирается.
- При `enabled === false` или `defaultPermissionMode === "inherit"` ключ `localStorage` не изменяется, а `lastSyncedGlobalModeRef.current` сбрасывается в `null`.

### 7.3. Ключ штампа `stampKey`, разделение политик `new-thread` и `thread` и защита ручного выбора

1. Ревизия настроек `settingsRevision` [new] вычисляется детерминированно из всех 6 настроек (`enabled`, `defaultPermissionMode`, `defaultReasoningLevel`, `defaultServiceTier`, `upgradeExistingAuto`, `rules`).
2. Для каждого композера `composer` из `useComposers()` применение пропускается, если:
   - `settings.isLoading` или `!settings.values` или `enabled === false`;
   - `providersState.status !== "ready"`;
   - `composer.selection === null`;
   - `composer.scope.kind !== "new-thread" && composer.scope.kind !== "thread"` (например `"queued-message"` всегда пропускается);
   - `providerId = composer.selection.providerId` отсутствует/пустой или не найден в `providersState.providers`.
3. Определение `projectId`:
   - для `scope.kind === "new-thread"`: `composer.selection.projectId ?? composer.scope.projectId ?? null`;
   - для `scope.kind === "thread"`: `composer.selection.projectId ?? sidebarThreadsById.get(composer.scope.threadId)?.projectId ?? null`.
4. Ключ штампа:

```ts
const stampKey = `${composer.key}::${projectId ?? ""}::${providerId}`;
```

5. **Раздельные хранилища штампов для `new-thread` и `thread`:**
   - **Для `scope.kind === "new-thread"` — `newThreadActiveStampByComposer` [new] (`Map<string, { stampKey: string; settingsRevision: string }>`):**
     - на каждый `composer.key` хранится только *одна текущая активная* запись `{ stampKey, settingsRevision }`;
     - если сохранённая запись совпадает по обоим полям (`entry.stampKey === stampKey && entry.settingsRevision === settingsRevision`), `setSelection` **не вызывается** — ручное переключение пользователя на текущей паре `(projectId, providerId)` полностью сохраняется;
     - при смене `providerId` или `projectId` в `new-thread` старый `stampKey` для этого `composer.key` **перезаписывается** новым (а не накапливается в истории), поэтому возврат `providerA → providerB → providerA` снова применяет эффективное правило `providerA`;
     - контроллер подписывается на `composer.onSubmitted(() => { newThreadActiveStampByComposer.delete(composer.key); })` (с корректной отпиской при исчезновении/размонтировании композера), чтобы разовый ручной оверрайд не переносился на следующие новые треды в том же окне.
   - **Для `scope.kind === "thread"` — постоянная `appliedRevisionMap` [new] (`Map<stampKey, settingsRevision>`):**
     - хранится в `useRef` с ограничением размера ≤ 500 записей и вытеснением неактивных `composer.key`;
     - если `appliedRevisionMap.get(stampKey) === settingsRevision`, `setSelection` **не вызывается**, сохраняя ручной выбор пользователя в открытом треде.

### 7.4. Точная семантика `upgradeExistingAuto` для `scope.kind === "thread"`

| Значение `upgradeExistingAuto` | Поведение для `scope.kind === "thread"` |
| --- | --- |
| `"off"` (по умолчанию) | Существующие треды полностью пропускаются (`setSelection` не вызывается) |
| `"from-auto"` | Если `composer.selection.permissionMode === "auto"` и `adapted.permissionMode` задан и отличен от `"auto"` → однократно вызывается `composer.setSelection({ permissionMode: adapted.permissionMode })` (только `permissionMode`, без изменения модели/reasoning/tier). Если текущий режим треда не `"auto"` (например `"accept-edits"` или `"full"`), `setSelection` не вызывается, а `stampKey` всё равно отмечается в `appliedRevisionMap`, чтобы позднее ручной переход в `"auto"` не откатывался |
| `"always"` | Однократно при открытии треда синхронизирует отличающиеся поля (`permissionMode`, `reasoningLevel`, `serviceTier`, `model` — **никогда** `providerId`) через `composer.setSelection(patch)` и фиксирует `stampKey` в `appliedRevisionMap` |

### 7.5. Минимальный patch, гонки и обработка ошибок

1. Из `adapted` (для `new-thread` и `thread` + `"always"`) или `{ permissionMode }` (для `thread` + `"from-auto"`) удаляются все поля, уже равные `composer.selection[field]`. Если patch пуст → фиксируется штамп (`newThreadActiveStampByComposer.set(composer.key, { stampKey, settingsRevision })` для `new-thread` или `appliedRevisionMap.set(stampKey, settingsRevision)` для `thread`) без вызова `setSelection`.
2. Поля `providerId`, `projectId`, `environment` **никогда** не включаются в patch.
3. Перед вызовом `composer.setSelection(patch)` выполняются:
   - проверка `inFlightStamps.has(stampKey)` [new] (если вызов уже идёт — пропуск);
   - оптимистичная фиксация штампа в соответствующем хранилище (`newThreadActiveStampByComposer` для `new-thread`, `appliedRevisionMap` для `thread`) и `inFlightStamps.add(stampKey)`, чтобы синхронные ре-рендеры во время `await` не дублировали вызов.
4. Исключения `setSelection` (например `"This composer is no longer available"` при быстром переключении маршрута или отказ пикера) перехватываются в `try/catch/finally` (`inFlightStamps.delete(stampKey)`), логируются через `console.warn` без краша оверлея и без бесконечных повторов.

## 8. Секция настроек (`app.slots.settingsSection`)

Регистрация в `app.tsx` [new]:

```ts
app.slots.settingsSection({
  id: "execution-defaults",
  title: "Execution Defaults — Rules & Providers",
  description: "Configure per-provider, wildcard (acp-*), per-project overrides and safe env variables.",
  component: ExecutionDefaultsSettings,
});
```

Требования к реализации `src/components/ExecutionDefaultsSettings.tsx` [new]:

1. **Примитивы и тема.** Использует вендоренный набор `@bb/settings-section` в `src/components/settings-section.tsx` [new] (`SettingsList`, `SettingsListItem`, `SettingsListMessage`, `SettingsListAction`, `SETTINGS_INLINE_SELECT_CLASS`) и исключительно хостовые CSS-токены темы (`bg-card`, `text-foreground`, `text-muted-foreground`, `border-border`, `bg-background`, `border-input`, `text-destructive`). Вендоренный `src/components/settings-section.tsx` не тянет лишних npm-зависимостей (только React и токены темы); никаких захардкоженных цветов и никаких зависимостей `@bb/*`, а проверка `experimental_scanPublicSdkOnly(packageRoot, { allow: [/^react(?:\/jsx-runtime)?$/, /^@testing-library\/react$/, /^vitest\/config$/] })` возвращает `violations: []` и `privateDependencies: []`.
2. **Живой каталог провайдеров.** Читает всех зарегистрированных провайдеров из `experimental_useProviders()`. Для каждого провайдера отображает:
   - `displayName` и `id`;
   - реальные `capabilities.permissionModes`, список `reasoningLevels` (с верхнего уровня `ProviderInfo`) и флаг `capabilities.supportsServiceTier`;
   - текущее эффективное правило (с источником переопределения) и форму настройки переопределения `rules.providers[providerId]`.
3. **Маски провайдеров.** Блок добавления/редактирования/удаления масочных правил (например `acp-*`).
4. **Проектные правила.** Список проектов загружается через `useSdk().projects.list()` (включая обработку состояния загрузки и ошибок); позволяет настроить базовое правило `rules.projects[projectId]` и вложенные `rules.projects[projectId].providers[providerId]`.
5. **Словарь `ENV=VALUE`.** Редактор пар `KEY=VALUE` (и удаления `null` в более частных слоях) с клиентской проверкой `validateEnvMap` [new] до отправки и отображением серверных ошибок валидации при сохранении.
6. **Сохранение и синхронизация.**
   - Кнопка сохранения вызывает RPC `updateRules` [new] через `useRpc<typeof rpcContract>()` (сервер валидирует документ, при успехе сохраняет через `settings.experimental_set({ rules })`, при ошибках возвращает список `errors[]` без перезаписи настроек).
   - Кнопка синхронизации вызывает RPC `syncProviders` [new] и показывает список охваченных `registeredProviders`.

## 9. Серверный проброс окружения (`server.ts`)

1. **Реестр зарегистрированных провайдеров:**
   - `registeredProviders = new Set<string>()` [new];
   - `ensureProviderRegistered(providerId: string): boolean` [new]:
     - игнорирует пустые строки и шаблоны с `*`;
     - если `registeredProviders.has(providerId)` → возвращает `false`;
     - вызывает `bb.providers.experimental_contributeEnv(providerId, (context) => resolveProviderEnvEntries(providerId, context))` и добавляет `providerId` в `registeredProviders`, возвращает `true`;
     - если хост бросил ошибку повторной регистрации, фиксирует `providerId` в `registeredProviders` и возвращает `false`.
2. **Сбор провайдеров на старте и при изменениях:**
   - Функция `syncKnownProvidersFromRules(parsedRules)` [new] регистрирует все явные (без `*`) ключи `rules.providers` и `rules.projects[*].providers`.
   - Функция `syncProvidersFromSdk()` [new] собирает `id` из `await bb.sdk.providers.catalog()` и `await bb.sdk.providers.list()` и вызывает `ensureProviderRegistered` для каждого.
   - Поскольку `bb.sdk` в изолированных тестовых harness может быть bind-gated до завершения фабрики, `syncProvidersFromSdk()` выполняется с безопасным `try/catch` (ошибка недоступного `bb.sdk` не валит загрузку плагина), а также запускается сразу после старта через `bb.background.service("provider-sync", ...)` (разовая синхронизация с проверкой `signal.aborted`), по RPC `syncProviders` [new] и в `settings.onChange`.
3. **Хук `message.dispatch` для будущих провайдеров с первого хода:**

```ts
bb.experimental_hooks.on("message.dispatch", (ctx) => {
  try {
    ensureProviderRegistered(ctx.thread.providerId);
    if (
      ctx.requestedExecution.providerId &&
      ctx.requestedExecution.providerId !== ctx.thread.providerId
    ) {
      ensureProviderRegistered(ctx.requestedExecution.providerId);
    }
  } catch (err) {
    bb.log.warn(`execution-defaults: failed to register provider env hook: ${String(err)}`);
  }
  return { action: "proceed" };
});
```

   Хук синхронный (0 I/O, микросекунды), fail-safe (никогда не бросает исключение и не блокирует отправку) и регистрирует новый `providerId` до запуска процесса провайдера, так что `env` пробрасывается уже на первом ходе.
4. **Резолвер `resolveProviderEnvEntries(providerId, context)` [new]:**
   - Читает актуальные настройки (`await settingsHandle.get()`).
   - Если `settings.enabled === false` → возвращает `[]`.
   - Вызывает `resolveExecutionRule(parsed, { providerId, projectId: context.projectId })` [new].
   - Повторно прогоняет итоговую карту через `validateEnvMap` [new]; невалидные/запрещённые ключи отбрасываются.
   - Если итоговых записей 0 → возвращает `[]` (не создаёт конфликтов с `agent-proxy` и другими плагинами).
   - Если записей > `MAX_PROVIDER_ENV_ENTRIES` (`32`) → логирует `bb.log.warn(...)` и берёт первые 32 в отсортированном порядке.
   - Возвращает `ExperimentalPluginProviderEnvEntry[]`:
     ```ts
     {
       name,
       value, // обычная строка; { serverPath } этим плагином не используется
       reason: `execution-defaults (${source})`,
     }
     ```
     где `source` — точный источник ключа из §4 (например `global.env`, `provider-wildcard:acp-*`, `provider:claude-code`, `project:proj_demo`, `project-provider:proj_demo:claude-code`).

## 10. Контракт RPC (`src/rpc.ts`)

Определяется через `defineRpcContract` из `@get-bb/plugin-sdk` и `zod`, регистрируется через `bb.rpc.register(rpcContract, handlers)`.

| Метод | Вход (`input`) | Выход (`output`) | Поведение |
| --- | --- | --- | --- |
| `getEffectivePreview` [new] | `{ providerId: string; projectId?: string \| null }` | `{ enabled: boolean; providerId: string; projectId: string \| null; providerKnown: boolean; resolved: ResolvedExecutionRule; adapted: ComposerSelection; sources: EffectiveRuleSources; validationErrors: PolicyValidationError[]; registeredProviders: string[] }` | Резолвит правило для `(providerId, projectId)`. `ProviderInfo` ищется в `bb.sdk.providers.list()` (`ProviderInfo[]`) или во вложенном nullable-поле `entry.info` из `bb.sdk.providers.catalog()` (`SystemProviderCatalogEntry[]`); при найденном `ProviderInfo` возвращает `providerKnown: true` и адаптированное правило через `adaptToProviderCapabilities`, а при отсутствии провайдера или ошибке `bb.sdk` безопасно возвращает fallback `{ providerKnown: false, adapted: {} }` без падения |
| `updateRules` [new] | `{ rules: string }` | `{ ok: boolean; rules: string; errors: PolicyValidationError[]; registeredProviders: string[] }` | Парсит и валидирует JSON `rules` (включая `validateEnvMap` и лимит ≤ 32 переменных на провайдер). При `errors.length > 0` ничего не записывает и возвращает `{ ok: false, rules: currentRules, errors, registeredProviders }`. При успехе нормализует JSON (`JSON.stringify(doc, null, 2)`), сохраняет через `settings.experimental_set({ rules: formatted })`, вызывает `syncKnownProvidersFromRules` и `bb.rpc.experimental_invalidateAll()`, возвращает `{ ok: true, rules: formatted, errors: [], registeredProviders }` |
| `syncProviders` [new] | `{}` (пустой объект) | `{ registeredProviders: string[]; newlyRegistered: string[]; total: number }` | Запускает `syncProvidersFromSdk()` + `syncKnownProvidersFromRules()` и возвращает отсортированный список всех зарегистрированных провайдеров и список вновь добавленных |

## 11. CLI `bb execution-defaults` (`src/cli.ts`) и навык (`SKILL.md`)

### 11.1. CLI (`bb.cli.register`)

Регистрируется через `bb.cli.register(defineCli({ name: "execution-defaults", ... }))` (фактический контракт SDK `0.6.132` — `bb.cli.register`, а не `bb.commands`).

| Подкоманда | Аргументы / флаги | Коды выхода | Вывод |
| --- | --- | --- | --- |
| `show` | `[--json]` | `0` | Активные настройки (`enabled`, `defaultPermissionMode`, `defaultReasoningLevel`, `defaultServiceTier`, `upgradeExistingAuto`), разобранные `rules`, список `errors[]` (если есть) и отсортированный список `registeredProviders` |
| `resolve` | `--provider <id> [--project <id>] [--json]` | `0` при успехе, `1` если `--provider` не задан или пуст | Итоговые `permissionMode`, `model`, `reasoningLevel`, `serviceTier`, `env` с источником каждого поля (`sources`), а также `providerKnown` и `adapted` (`ProviderInfo` берётся из `bb.sdk.providers.list()` или из nullable-поля `entry.info` в `bb.sdk.providers.catalog()` (`SystemProviderCatalogEntry[]`); при отсутствии или ошибке `bb.sdk` — безопасный fallback `{ providerKnown: false, adapted: {} }`) |
| `validate` | `[--json]` | `0` если политика валидна, `1` при ошибках JSON, схемы, масок, `env` или лимита `> 32` | `{ valid: boolean, errors: PolicyValidationError[] }` в `--json` или человекочитаемый отчёт с путём и причиной каждой ошибки |

### 11.2. Навык (`plugins/bb-plugin-execution-defaults/skills/execution-defaults/SKILL.md` [new])

Содержит:
- YAML frontmatter (`name: execution-defaults`, `description`);
- когда применять навык (диагностика и настройка дефолтов запуска и проброса `env` между провайдерами/проектами);
- справку по командам `bb execution-defaults show`, `resolve --provider <id> [--project <id>]`, `validate`;
- порядок каскада (§4), правила `null`-удаления и перечень запрещённых `env` (§5);
- примеры с исключительно синтетическими идентификаторами (`proj_demo`, `acp-future-agent`, `host_demo`).

## 12. Проверки и критерии приёмки

Полный перечень критериев `ED1–ED6`, тестовых сценариев и команд проверки зафиксирован в [договоре приёмки PLUG-550](acceptance/PLUG-550.md). Обязательные инварианты тестовой и сборочной конфигурации (Этап 2):
- `vitest.config.ts` [new] содержит только стандартную конфигурацию Vitest без несуществующего в `exports` SDK `0.6.132` субпути `vitest-global-setup`, а `tests/server.test.ts` [new] обязательно вызывает `await host.harness.lifecycle.dispose()` в `afterEach`/`finally` для очистки фейкового хоста;
- `devDependencies` содержат опциональные peer-зависимости SDK (`@types/better-sqlite3`, `better-sqlite3`, `cron-parser`, `hono`) только для тестового харнеса и `tsc`, при этом `server.ts` [new] и `dist/server.js` [new] их (и `node:sqlite`) не импортируют;
- `experimental_scanPublicSdkOnly(packageRoot, { allow: [/^react(?:\/jsx-runtime)?$/, /^@testing-library\/react$/, /^vitest\/config$/] })` возвращает `violations: []` и `privateDependencies: []` (исключая ложное нарушение `outside-allowlist` для `import { defineConfig } from "vitest/config"` в `vitest.config.ts`).

## Новые сущности

- Каталог и файлы плагина (Этап 2): `plugins/bb-plugin-execution-defaults/package.json`, `plugins/bb-plugin-execution-defaults/package-lock.json`, `plugins/bb-plugin-execution-defaults/tsconfig.json`, `plugins/bb-plugin-execution-defaults/vitest.config.ts`, `plugins/bb-plugin-execution-defaults/.gitignore`, `plugins/bb-plugin-execution-defaults/README.md`, `plugins/bb-plugin-execution-defaults/server.ts`, `plugins/bb-plugin-execution-defaults/app.tsx`, `plugins/bb-plugin-execution-defaults/dist/`, `plugins/bb-plugin-execution-defaults/dist/server.js`, `plugins/bb-plugin-execution-defaults/src/policy.ts`, `plugins/bb-plugin-execution-defaults/src/composer-defaults.ts`, `plugins/bb-plugin-execution-defaults/src/rpc.ts`, `plugins/bb-plugin-execution-defaults/src/cli.ts`, `plugins/bb-plugin-execution-defaults/src/components/settings-section.tsx`, `plugins/bb-plugin-execution-defaults/src/components/ExecutionDefaultsSettings.tsx`, `plugins/bb-plugin-execution-defaults/skills/execution-defaults/SKILL.md`, `plugins/bb-plugin-execution-defaults/tests/policy.test.ts`, `plugins/bb-plugin-execution-defaults/tests/composer-defaults.test.ts`, `plugins/bb-plugin-execution-defaults/tests/server.test.ts`.
- Короткие пути и названия, упоминаемые в спецификации: `src/policy.ts`, `src/composer-defaults.ts`, `src/rpc.ts`, `src/cli.ts`, `src/components/settings-section.tsx`, `src/components/ExecutionDefaultsSettings.tsx`, `components/ExecutionDefaultsSettings.tsx`, `skills/execution-defaults/SKILL.md`, `tests/policy.test.ts`, `tests/composer-defaults.test.ts`, `tests/server.test.ts`, `vitest.config.ts`, `dist/server.js`, `docs/adr/0090-execution-defaults-plugin.md`, `docs/specs/execution-defaults.md`, `docs/specs/acceptance/PLUG-550.md`.
- Настройки: `defaultPermissionMode`, `defaultReasoningLevel`, `defaultServiceTier`, `upgradeExistingAuto`, `rules`.
- Типы, константы и функции `src/policy.ts`: `DefaultPermissionModeSetting`, `DefaultServiceTierSetting`, `UpgradeExistingAutoMode`, `EnvPatchMap`, `ProviderRule`, `ProjectRule`, `RulesDocument`, `PolicyValidationError`, `EffectiveRuleSources`, `ResolvedExecutionRule`, `parseAndValidateRules`, `resolveExecutionRule`, `validateEnvMap`, `adaptToProviderCapabilities`, `MAX_ENV_VALUE_BYTES`, `MAX_PROVIDER_ENV_ENTRIES`, `invalid_json`, `invalid_root`, `unknown_key`, `invalid_provider_pattern`, `env_limit_exceeded`.
- Фронтенд и примитивы UI: `ComposerDefaultsOverlay`, `ExecutionDefaultsSettings`, `SettingsList`, `SettingsListItem`, `SettingsListMessage`, `SettingsListAction`, `SETTINGS_INLINE_SELECT_CLASS`, `PROMPTBOX_PERMISSION_MODE_STORAGE_KEY`, `bb.promptbox.permission-mode`, `stampKey`, `appliedRevisionMap`, `newThreadActiveStampByComposer`, `settingsRevision`, `inFlightStamps`, `lastSyncedGlobalModeRef`, `providersState`, `providersById`, `sidebarThreadsById`, `targetGlobalMode`, `SlidersHorizontal`, `StorageEvent`, `oldValue`, `newValue`, `storageArea`, `atomWithStorage`, `onSubmitted`.
- Серверные сущности, RPC, CLI и тестовая конфигурация: `registeredProviders`, `ensureProviderRegistered`, `syncKnownProvidersFromRules`, `syncProvidersFromSdk`, `resolveProviderEnvEntries`, `getEffectivePreview`, `updateRules`, `syncProviders`, `rpcContract`, `settingsHandle`, `effective`, `parsedRules`, `formattedJson`, `currentRules`, `newlyRegistered`, `providerKnown`, `packageRoot`, `privateDependencies`, `violations`.
- Символы SDK `@get-bb/plugin-sdk@0.6.132` (внешний пакет, не хранятся в исходниках базового коммита `bb-addons`): `experimental_contributeEnv`, `ExperimentalPluginProviderEnvEntry`, `ExperimentalPluginProviderEnvContext`, `SystemProviderCatalogEntry`, `PluginSettingDescriptor`, `experimental_multiline`, `experimental_optionLabels`, `experimental_useProviders`, `experimental_scanPublicSdkOnly`, `experimental_invalidateAll`, `MessageDispatchHookDecision`, `PluginComposerScope`, `ComposerSelection`, `defineCli`, `cliCommand`, `providerEnvResolvers`, `resolveProviderEnv`, `makeMessageDispatchHookContext`, `renderSlot`, `setSelection`, `serviceTiers`, `supportsServiceTier`, `permissionModes`, `reasoningLevels`, `requestedExecution`, `trim`, `byteLength`, `TextEncoder`.
- Имена переменных окружения (denylist и синтетические примеры): `LD_PRELOAD`, `LD_LIBRARY_PATH`, `DYLD_INSERT_LIBRARIES`, `DYLD_FRAMEWORK_PATH`, `NODE_OPTIONS`, `NODE_PATH`, `ELECTRON_RUN_AS_NODE`, `PYTHONSTARTUP`, `PYTHONPATH`, `RUBYOPT`, `PERL5OPT`, `BASH_ENV`, `ZDOTDIR`, `LOGNAME`, `TMPDIR`, `OLDPWD`, `BB_SERVER_URL`, `BB_TOKEN`, `BB_DATA_DIR`, `DEMO_FLAG`, `FOO_BAR`, `VALUE`.
- Синтетические фикстуры и критерии приёмки: `proj_demo`, `proj_example`, `thr_demo01`, `host_demo`, `demo-limited`, `providerA`, `providerB`, `ED1`, `ED2`, `ED3`, `ED4`, `ED5`, `ED6`.

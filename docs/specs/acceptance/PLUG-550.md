# Договор приёмки PLUG-550 — `bb-plugin-execution-defaults` (`ADR-0090`)

- **Вид работы:** новый плагин `plugins/bb-plugin-execution-defaults` [new] (`pluginId: "execution-defaults"`), реализуемый в два этапа: Этап 1 (`spec`, docs-only) и Этап 2 (`code`, реализация и тесты).
- **Нормативный текст:** [execution-defaults.md](../execution-defaults.md) (ревизия `1.2`, §1–§12).
- **Архитектурное решение:** [ADR-0090](../../adr/0090-execution-defaults-plugin.md).

## Область этапов

- **Этап 1 (`spec`, docs-only):** строго 3 новых файла — `docs/adr/0090-execution-defaults-plugin.md` [new], `docs/specs/execution-defaults.md` [new], `docs/specs/acceptance/PLUG-550.md` [new]. Ноль правок кода и корневых README.
- **Этап 2 (`code`):**
  - `plugins/bb-plugin-execution-defaults/**` [new] (`package.json`, `package-lock.json`, `tsconfig.json`, `vitest.config.ts`, `.gitignore`, `README.md`, `server.ts`, `app.tsx`, `src/**`, `tests/**`, `skills/execution-defaults/SKILL.md`, собранный `dist/`);
  - обновление корневых `README.md` и `README.ru.md` (добавить `execution-defaults`);
  - `docs/**` на Этапе 2 не меняется; другие плагины не затрагиваются.

> [!IMPORTANT]
> **Zero-Leak (публичный репозиторий).** Во всех файлах спецификации, кода, тестов, навыка и коммитов запрещены реальные имена хостов, IP, порты, домашние пути ОС, адреса почты и реальные идентификаторы `thr_*`/`proj_*`/`host_*`. В фикстурах и примерах используются только синтетические идентификаторы (`proj_demo`, `proj_example`, `thr_demo01`, `host_demo`, `acp-future-agent`).

## Синтетические фикстуры

| Сущность | Значение в тестах и примерах |
| --- | --- |
| Проекты | `proj_demo`, `proj_example` |
| Тред | `thr_demo01` |
| Хост | `host_demo` |
| Провайдеры | `claude-code`, `codex`, `acp-future-agent`, `acp-web-demo`, `demo-limited` |
| Валидные `env` | `DEMO_FLAG="1"`, `FOO_BAR="hello"`, `APP_TIER="staging"` |

## Критерии приёмки (`ED1–ED6`)

| # | Критерий | Где проверяется | Ожидаемый результат |
| --- | --- | --- | --- |
| `ED1` | **Каскад и маски будущих провайдеров** (§3, §4) | `tests/policy.test.ts` [new] | Детерминированное слияние слоёв `Global → wildcard providers (prefix*, по возрастанию длины префикса: "*" < "acp-*" < "acp-web-*") → exact provider → Project base → Project wildcard providers → Project exact provider`; корректная атрибуция `sources` для каждого поля и каждого ключа `env`; удаление `env`-ключа верхнего слоя значением `null` в более частном слое (и возможность повторно задать его ещё ниже); резолв неизвестного заранее `providerId` (`"acp-future-agent"`) по маске `"acp-*"` и глобальному слою; `enabled: false` даёт пустое правило и `env: {}`; битый JSON `rules` работает fail-safe (без исключения, с ошибкой `invalid_json` [new] в `errors[]` и сохранением работы верхнеуровневых настроек) |
| `ED2` | **Адаптация под capabilities провайдера** (§6) | `tests/policy.test.ts` [new] | При `defaultPermissionMode: "full"` провайдер с `capabilities.permissionModes: ["accept-edits", "auto", "full"]` получает `"full"`, а провайдер только с `["accept-edits"]` мягко получает `"accept-edits"` без ошибок; проверена вся fallback-матрица (`full → auto → accept-edits → [0]`, `accept-edits → auto → full → [0]`, `auto → full → accept-edits → [0]`); `reasoningLevel` включается только при наличии `id` в `provider.reasoningLevels` (верхний уровень `ProviderInfo`), иначе опускается; `serviceTier` включается только при `provider.capabilities.supportsServiceTier === true` (и совпадении с `provider.serviceTiers`, если задан), иначе опускается |
| `ED3` | **Безопасность `env`** (§5, §10, §11) | `tests/policy.test.ts` [new], `tests/server.test.ts` [new] | `validateEnvMap` [new] блокирует (в т.ч. регистронезависимо) `LD_PRELOAD`, `LD_LIBRARY_PATH`, `DYLD_INSERT_LIBRARIES`, `DYLD_FRAMEWORK_PATH`, `NODE_OPTIONS`, `NODE_PATH`, `ELECTRON_RUN_AS_NODE`, `PYTHONSTARTUP`, `PYTHONPATH`, `RUBYOPT`, `PERL5OPT`, `BASH_ENV`, `ENV`, `ZDOTDIR`, `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `TMPDIR`, `PWD`, `OLDPWD`, `BB_SERVER_URL`, `BB_TOKEN`, `BB_DATA_DIR`, включая записи с `null`; блокирует невалидные имена (`"1ABC"`, `"bad-name"`, `"lower_case"`, `""`, длина > 128); блокирует значения с `\0` и длиной UTF-8 > 4096 байт (включая многобайтовый UTF-8 > 4096 байт при `length <= 4096`); пропускает валидные пары (`FOO_BAR`, ровно 4096 байт UTF-8); `updateRules` [new] отклоняет сохранение невалидной политики; `bb execution-defaults validate` возвращает код `1` при ошибках и `0` при валидной политике |
| `ED4` | **Уважение ручного выбора в UI** (§7, §8) | `tests/composer-defaults.test.ts` [new] | (а) В `new-thread` композере автоматически выставляется `"full"` (адаптированный под провайдера), синхронизируется `bb.promptbox.permission-mode` [new] в `localStorage` и диспатчится `StorageEvent` (`storage`) с `oldValue`/`newValue`/`storageArea`; (б) при смене `providerId` или `projectId` в `new-thread` текущий штамп для `composer.key` перезаписывается и правило нового провайдера/проекта применяется через `composer.setSelection`, включая возврат `providerA → providerB → providerA` (повторно применяется эффективное правило `providerA`); (в) после ручного переключения пользователем на `"accept-edits"` повторный рендер с той же ревизией настроек **не** вызывает `setSelection`, сохраняя `"accept-edits"` и не перетирая `localStorage`; (г) после срабатывания `composer.onSubmitted` запись `new-thread` для этого `composer.key` сбрасывается, так что разовый ручной оверрайд не переносится на следующий новый тред в том же окне; (д) для `scope.kind === "thread"` (постоянная `appliedRevisionMap`) при `upgradeExistingAuto: "off"` `setSelection` не вызывается; при `"from-auto"` тред в `"auto"` однократно переключается в `"full"` (патч содержит только `permissionMode`), тред в `"accept-edits"` не затрагивается, повторный рендер не вызывает `setSelection`; при `"always"` тред однократно синхронизируется с эффективным правилом без передачи `providerId`; (е) секция `ExecutionDefaultsSettings` [new] отображает живых провайдеров из `experimental_useProviders()`, проекты из `sdk.projects.list()` и сохраняет валидные правила через RPC `updateRules` [new] |
| `ED5` | **Динамический `contributeEnv` с первого хода нового провайдера** (§9, §10, §11) | `tests/server.test.ts` [new] | На `createFakePluginHost`: плагин стартует с `rules` для маски `providers["acp-*"].env = { DEMO_FLAG: "1" }`, при этом `"acp-future-agent"` отсутствует в стартовом каталоге. Вызов хука `message.dispatch` (`makeMessageDispatchHookContext` с `thr_demo01`, `proj_demo`, `"acp-future-agent"`) возвращает `{ action: "proceed" }` и регистрирует резолвер в `providerEnvResolvers`; сразу после этого `resolveProviderEnv("acp-future-agent", { threadId: "thr_demo01", projectId: "proj_demo", hostId: "host_demo" })` возвращает `[{ name: "DEMO_FLAG", value: "1", reason: "execution-defaults (provider-wildcard:acp-*)" }]`. Повторный `message.dispatch` для `"acp-future-agent"` идемпотентен (без исключения «already registered»). При `enabled: false` или пустом эффективном `env` резолвер возвращает `[]`. RPC (`getEffectivePreview`, `updateRules`, `syncProviders`) и CLI (`show`, `resolve`, `validate` с `--json`) возвращают ожидаемый вывод и коды выхода `0`/`1` |
| `ED6` | **Сборка, типы, тесты и Zero-Leak** (§1, §12) | каталог плагина и корень репозитория | Все команды ниже завершаются с кодом `0`, 0 находок утечек и `Co-Authored-By`, 0 частных зависимостей `@bb/*` |

## Обязательные команды проверки (Этап 2 — `ED6`)

В каталоге `plugins/bb-plugin-execution-defaults` [new]:

```sh
npm ci
npx tsc --noEmit
npx vitest run
bb plugin build .
```

Из корня репозитория (после коммита изменений):

```sh
NODE_ENV=test bash scripts/check-changed-plugins.sh
git diff --check
gitleaks detect --no-banner --redact --source .
```

Дополнительные инварианты приемки `ED6`:
- `dist/` и `package-lock.json` внутри `plugins/bb-plugin-execution-defaults/` [new] актуальны и закоммичены;
- `vitest.config.ts` [new] использует только стандартную конфигурацию Vitest без несуществующего в `exports` SDK `0.6.132` субпути `vitest-global-setup`, а `tests/server.test.ts` [new] обязательно вызывает `await host.harness.lifecycle.dispose()` в `afterEach`/`finally` для очистки фейкового хоста;
- `devDependencies` включают опциональные peer-зависимости SDK (`@types/better-sqlite3`, `better-sqlite3`, `cron-parser`, `hono`) исключительно для тестового харнеса и `tsc`; рантайм плагина (`server.ts` [new] и `dist/server.js` [new]) не импортирует `better-sqlite3`, `node:sqlite`, `cron-parser` и `hono`;
- вендоренный `src/components/settings-section.tsx` [new] не тянет лишних npm-зависимостей (только React и токены темы), а `experimental_scanPublicSdkOnly(packageRoot, { allow: [/^react(?:\/jsx-runtime)?$/, /^@testing-library\/react$/, /^vitest\/config$/] })` возвращает `violations: []` и `privateDependencies: []` (без ложного нарушения `outside-allowlist` для `import { defineConfig } from "vitest/config"` в `vitest.config.ts`);
- `git log origin/main..HEAD` содержит 0 трейлеров `Co-Authored-By`, автор коммита взят из `git config` репозитория;
- поиск по диффу подтверждает 0 приватных идентификаторов стенда (хосты, IP, порты, домашние пути ОС, реальные `thr_*`, `proj_*`, `host_*`).

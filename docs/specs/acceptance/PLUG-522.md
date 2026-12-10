# Договор приёмки — `orchestrator`: умолчание `trusted-cloud` для `agy` и `acp-antigravity` в `PROVIDER_DEFAULT_TRUST` (PLUG-522)

- **Вид работы:** исправление дефекта в рамках существующего поведения временного затвора Zero-Leak (нормативный текст обновлён до кода, ревизия `docs/specs/orchestrator.md` — `34.47`, `docs/specs/orchestrator-zero-leak.md` — `34.15`).
- **Нормативный текст:** `docs/specs/orchestrator.md` (§33.0 п.1, п.2, п.9, п.10), `docs/specs/orchestrator-zero-leak.md` (§5.1, комментарий `PolicyRoute.trust`), `docs/adr/0035-orchestrator-zero-leak-sandbox.md` (раздел «Умолчание `route.trust`»).
- **ADR:** новый не требуется — исправляется одна строка таблицы умолчаний внутри решения [ADR-0035](../../adr/0035-orchestrator-zero-leak-sandbox.md); новых уровней доверия, полей политики, кодов отказа или точек проверки не вводится.
- **Область кода:** `plugins/bb-plugin-orchestrator/src/zero-leak-gate.ts` (константа `PROVIDER_DEFAULT_TRUST` и JSDoc над ней).
- **Область тестов:** `plugins/bb-plugin-orchestrator/tests/zero-leak-gate.test.ts` (тест «§33.0 п.1: provider trust defaults and explicit elevation», строка ~132, и новые проверки T1–T3), `plugins/bb-plugin-orchestrator/tests/watchdog.test.ts` (тест «§5.4/§15.2: review-verdict-unreadable on autoFallback=true writes excluded:review-verdict-unreadable in one UPDATE», фикстура маршрута `simple-alt` строка ~8165).

## Дефект

При вводе временного затвора Zero-Leak (`PLUG-449`) в таблицу `PROVIDER_DEFAULT_TRUST` с умолчанием `trusted-cloud` попали только `claude-code`, `codex` и `acp-devin`. Официальный подписочный провайдер Google Antigravity `agy` и его официальный ACP-мост `acp-antigravity` получили `public` наравне с бесплатным агрегатором `acp-opencode` и веб-провайдерами `acp-web-gemini`/`acp-web-gemini-aistudio`.

Последствия:

1. При штатной политике без явного `trust` на маршрутах `agy` оркестратор на приватных проектах отказывает всем маршрутам `agy` (включая модели платного пула) кодом `sandbox-not-implemented`, а смешанные цепочки пропускают их в пользу других маршрутов.
2. При явном `trust: "trusted-cloud"` на маршрутах `agy` валидатор политики выдаёт ложное предупреждение `route-trust-elevated` на каждый такой маршрут.

## Контракт исправления

1. В `plugins/bb-plugin-orchestrator/src/zero-leak-gate.ts` константа `PROVIDER_DEFAULT_TRUST` расширяется ровно двумя строками:

   ```ts
   export const PROVIDER_DEFAULT_TRUST: Readonly<Record<string, RouteTrustLevel>> = {
     "claude-code": "trusted-cloud",
     codex: "trusted-cloud",
     "acp-devin": "trusted-cloud",
     agy: "trusted-cloud",
     "acp-antigravity": "trusted-cloud",
   };
   ```

2. JSDoc над константой: `agy` убирается из перечня `public`-провайдеров; в `public` по умолчанию остаются `acp-opencode`, `acp-web-gemini`, `acp-web-gemini-aistudio`, `acp-cline` и любые неизвестные провайдеры. Ссылка на §33.0 п.1/п.10 сохраняется.
3. Логика `effectiveRouteTrust`, `zeroLeakGate`, `pickRoute`, валидатора политики и предупреждения `route-trust-elevated` не меняется: исправление действует только через таблицу умолчаний (явный `trust`, совпадающий с умолчанием провайдера, повышением не является — §33.0 п.2).
4. `plugins/bb-plugin-orchestrator/tests/zero-leak-gate.test.ts`, тест «§33.0 п.1: provider trust defaults and explicit elevation»: проверка `effectiveRouteTrust({ provider: "agy" })` меняется на `"trusted-cloud"`, добавляется `effectiveRouteTrust({ provider: "acp-antigravity" })` → `"trusted-cloud"`; проверки `acp-opencode`, `acp-web-gemini` и `unknown` → `"public"` сохраняются.
5. `plugins/bb-plugin-orchestrator/tests/watchdog.test.ts`, тест «§5.4/§15.2: review-verdict-unreadable on autoFallback=true …» (строка ~8165): маршрут `simple-alt` с `provider: "agy"` служил фикстурой непроверенного `public`-маршрута при сбое `tasks show` (`tracker api unavailable`, `unconfirmedRepository`). В фикстуре явно указывается `trust: "public"` (либо провайдер меняется на `acp-opencode`), чтобы тест по-прежнему проверял отсев `public`-маршрута. Если полный прогон выявит другие фикстуры, опиравшиеся на `agy` как на `public`, они правятся тем же способом без ослабления проверок.

## Критерии приёмки (`T1..T4`)

| № | Пункт | Файл и проверка | Ожидание |
|---|---|---|---|
| T1 | **Таблица умолчаний (§33.0 п.1, п.10):** `effectiveRouteTrust` возвращает `{ trust: "trusted-cloud", trustSource: "provider-default" }` для `provider: "agy"` и `provider: "acp-antigravity"` и `{ trust: "public", trustSource: "provider-default" }` для `acp-opencode`, `acp-web-gemini`, `acp-cline` и неизвестного провайдера; явный `route.trust` (`"public"`, `"trusted-local"`, `"trusted-cloud"`) сохраняет приоритет (`trustSource: "explicit"`), в том числе `{ provider: "agy", trust: "public" }` → `public` | `plugins/bb-plugin-orchestrator/tests/zero-leak-gate.test.ts`: тест «§33.0 п.1: provider trust defaults and explicit elevation» и новый тест `PLUG-522 (T1) …` | `ok` |
| T2 | **Валидатор без ложного `route-trust-elevated` (§33.0 п.2):** `parsePolicy` на маршрутах с `provider: "agy"` и `provider: "acp-antigravity"` — как без поля `trust`, так и с явным `trust: "trusted-cloud"` — не выдаёт предупреждение `route-trust-elevated`; для `acp-opencode` с `trust: "trusted-cloud"` предупреждение `route-trust-elevated` сохраняется | `plugins/bb-plugin-orchestrator/tests/zero-leak-gate.test.ts`: новый тест `PLUG-522 (T2) …` | `ok` |
| T3 | **Допуск на конфиденциальном проекте (§33.0 п.4, п.6, п.9):** на проекте вне `publicProjects` при `ZERO_LEAK_SANDBOX_AVAILABLE === false` `zeroLeakGate` возвращает `{ allowed: true, executionMode: "standard" }` для маршрутов `agy` и `acp-antigravity` без поля `trust`, а `pickRoute` на цепочке вида `[public-маршрут, маршрут agy]` (и то же для `acp-antigravity`) пропускает предшествующий `public`-маршрут и выбирает маршрут `agy`/`acp-antigravity` в штатном режиме `executionMode: "standard"` | `plugins/bb-plugin-orchestrator/tests/zero-leak-gate.test.ts`: новый тест `PLUG-522 (T3) …` | `ok` |
| T4 | **Регрессия и гигиена публичного репозитория:** полный `npm test` плагина `orchestrator` (включая `plugins/bb-plugin-orchestrator/tests/zero-leak-gate.test.ts` и `plugins/bb-plugin-orchestrator/tests/watchdog.test.ts` с обновлённой фикстурой `simple-alt`) и `npm run typecheck` проходят без регрессий; тексты `docs/specs/orchestrator.md`, `docs/specs/orchestrator-zero-leak.md`, `docs/adr/0035-orchestrator-zero-leak-sandbox.md` и этого договора не содержат внутренних идентификаторов тредов, проектов и хостов, домашних путей пользователей и имён хостов стенда; `git diff --check` и `gitleaks` — `0` находок | Команды раздела «Как проверять» ниже | код `0` |

## Новые сущности

Нет. Меняются только значения существующей константы `PROVIDER_DEFAULT_TRUST` и тестовые фикстуры.

## Как проверять

Размеченного блока команд для узла `checks` в договоре нет намеренно (в корне репозитория нет `package.json`; команды запускаются из каталога плагина).

Из `plugins/bb-plugin-orchestrator`:

```text
npm run typecheck
node --experimental-strip-types --import ./tests/register-hooks.ts --test tests/zero-leak-gate.test.ts
node --experimental-strip-types --import ./tests/register-hooks.ts --test tests/watchdog.test.ts
npm test
```

Из корня репозитория (где `<base>` — `origin/main` или базовый коммит ветки):

```text
git diff --check <base>..HEAD
gitleaks git --log-opts="<base>..HEAD" --no-banner
```

Ожидание: тесты `T1–T3` и весь существующий набор `npm test` проходят со статусом `ok` (упавших нет); `npm run typecheck`, `git diff --check` и `gitleaks` возвращают код `0`.

# Договор приёмки — `provider-agy`: сброс очереди `process.stdout` шима перед `process.exit` в пределах `SHUTDOWN_DEADLINE_MS` (PLUG-512)

- **Вид работы:** исправление поведения в рамках существующего контракта жизненного цикла шима §12 (нормативный текст обновлён до кода, ревизия `docs/specs/provider-agy-acp.md` — `30`; основа — внешний PR #36).
- **Нормативный текст:** `docs/specs/provider-agy-acp.md` (шапка `30`, §11 п. 10, §12.2 п. 6).
- **ADR:** не требуется — локальное исправление в `finishShutdown`/`shutdown` внутри существующего жизненного цикла `acp-shim` (§12, [ADR-0021](../../adr/0021-provider-agy-acp-transport.md)); новых архитектурных границ, констант или таймеров не вводится.
- **Область кода:** `plugins/bb-plugin-provider-agy/src/acp-shim.mjs`, `plugins/bb-plugin-provider-agy/src/acp-shim-source.ts` (генерируется `plugins/bb-plugin-provider-agy/scripts/gen-acp-shim-source.mjs`), `plugins/bb-plugin-provider-agy/harness-shim-output.mjs` [new].

## Дефект

В `plugins/bb-plugin-provider-agy/src/acp-shim.mjs` функция `finishShutdown(code)` сразу после уборки вызывает `process.exit(code)`. При этом непрочитанный хвост длинного финального ответа, остающийся в буфере `process.stdout` самого шима, отбрасывается: при медленном читателе на стороне моста ответ размером ~1 МБ (1 048 622 байта фрейма) доходил усечённым до ~146 КБ.

## Контракт исправления

1. В `finishShutdown(code)` проверка состояния собственного `process.stdout` шима: если `process.stdout.destroyed || process.stdout.writableEnded || process.stdout.writableLength === 0` — немедленный `process.exit(code)`; иначе — `process.stdout.write("", () => process.exit(code))` (выход после сброса буферизованного хвоста).
2. В `shutdown(reason)` сразу после проверки идемпотентности `if (shuttingDown) return;` фиксируется монотонный дедлайн `const deadline = performance.now() + SHUTDOWN_DEADLINE_MS;` (1 500 мс). Страховочный таймер дедлайна взводится на `Math.max(0, deadline - performance.now())` и после контрольного `SIGKILL` и вызова `finishShutdown(exitCode)` **безусловно** вызывает `process.exit(exitCode)`, сохраняя гарантию PLUG-446 «выход ≤1.5 с» даже при мёртвом или зависшем читателе.
3. `plugins/bb-plugin-provider-agy/src/acp-shim-source.ts` пересобирается командой `node scripts/gen-acp-shim-source.mjs` и побайтно совпадает с `plugins/bb-plugin-provider-agy/src/acp-shim.mjs`.
4. Регрессионный харнесс `plugins/bb-plugin-provider-agy/harness-shim-output.mjs` [new] проверяет доставку ответа и соблюдение дедлайна на fake-агенте без сети и квоты, используя `installTeardown()` и `trackedMkdtemp` из `harness-teardown.mjs` (§12.4).

## Критерии приёмки (`A1..A7`)

| № | Пункт | Файл и проверка | Ожидание |
|---|---|---|---|
| A1 | **Доставка финального ответа при медленном читателе:** `small-final` (4 проверки), `child-pipe-after-exit` (5 проверок, включая закрытие stdout ребёнка после `exit` в пределах ref-окна 300 мс) и `backpressured-final` (6 проверок: ответ 1 МиБ UTF-8 / 1 048 622 байта фрейма при приостановленном читателе `stdout` доходит побайтно целиком после `queue-before-resume`) | `plugins/bb-plugin-provider-agy/harness-shim-output.mjs` [new]: `small-final/*`, `child-pipe-after-exit/*`, `backpressured-final/*` | все `pass` (15/15) |
| A2 | **Сохранение гарантии PLUG-446 (выход ≤1.5 с) при мёртвом/нечитающем читателе:** при подтверждённой непустой очереди (`queued > 0`) шим завершается принудительно в пределах `1500 ± 75 мс` по причинам `child-close`, `stdin-eof` и `sig-sigterm` | `plugins/bb-plugin-provider-agy/harness-shim-output.mjs` [new]: `unread-child-close/*`, `unread-eof/*`, `unread-sigterm/*` — суммарный итог харнесса | `27/27 passed`, код `0` |
| A3 | **Соответствие кода норме §12.2 п. 6:** в `finishShutdown(code)` проверяются все три условия `process.stdout.destroyed \|\| process.stdout.writableEnded \|\| process.stdout.writableLength === 0` перед `process.stdout.write("", () => process.exit(code))`; на входе в `shutdown(reason)` фиксируется `const deadline = performance.now() + SHUTDOWN_DEADLINE_MS`; финальный таймер использует `Math.max(0, deadline - performance.now())` и вызывает `process.exit(exitCode)` безусловно после `finishShutdown(exitCode)` | Инспекция `plugins/bb-plugin-provider-agy/src/acp-shim.mjs` | соответствует |
| A4 | **Синхронность `plugins/bb-plugin-provider-agy/src/acp-shim-source.ts`:** пересобран через `node scripts/gen-acp-shim-source.mjs`, декодированный `Buffer.from(ACP_SHIM_SOURCE_B64, "base64")` побайтно совпадает с `plugins/bb-plugin-provider-agy/src/acp-shim.mjs`, повторный запуск генератора не оставляет диффа | Команда генерации и побайтная сверка в разделе «Как проверять» | код `0`, дифф пуст |
| A5 | **Типопроверка и сборка плагина:** `tsc --noEmit` (`npm run typecheck`) и `bb plugin build .` в `plugins/bb-plugin-provider-agy` проходят без ошибок | Команды в разделе «Как проверять» | код `0` |
| A6 | **Регрессия жизненного цикла и ACP-транспорта на пересобранном бандле плагина (после bb plugin build .):** `harness-plug446.mjs` (все 38 проверок §12.8 `pass`) и `harness-acp.mjs` зелёные; в `git diff origin/main -- '*harness*'` нет удалённых или ослабленных проверок | `plugins/bb-plugin-provider-agy/harness-plug446.mjs`, `plugins/bb-plugin-provider-agy/harness-acp.mjs` | код `0` |
| A7 | **Гигиена публичного репозитория и коммитов:** `git diff --check <base>..HEAD` чистый, `gitleaks` даёт 0 находок, в коде/харнессе/доках нет секретов, личных email, домашних путей, внутренних ID и доменов стенда, в коммитах отсутствуют трейлеры соавторства | Команды в разделе «Как проверять» | код `0`, 0 находок |

## Новые сущности

- `plugins/bb-plugin-provider-agy/harness-shim-output.mjs` [new] — регрессионный харнесс (6 сценариев, 27 проверок: доставка малого, отложенного после `exit` и ~1 МБ ответа при медленном читателе; принудительный выход ≤1.5 с при непрочитанной очереди по `child-close`, `stdin-eof` и `sig-sigterm`).

## Как проверять

Размеченного блока команд для узла `checks` в договоре нет намеренно (в корне репозитория нет `package.json`; сборка, типопроверка и харнессы запускаются из каталога плагина).

Из `plugins/bb-plugin-provider-agy`:

```text
node scripts/gen-acp-shim-source.mjs
npm run typecheck
bb plugin build .
node harness-shim-output.mjs
node harness-plug446.mjs
node harness-acp.mjs
```

Побайтная сверка `plugins/bb-plugin-provider-agy/src/acp-shim-source.ts` и `plugins/bb-plugin-provider-agy/src/acp-shim.mjs` (из `plugins/bb-plugin-provider-agy`):

```text
node -e 'import { readFileSync } from "node:fs"; const src = readFileSync("src/acp-shim.mjs"); const gen = readFileSync("src/acp-shim-source.ts", "utf8"); const m = gen.match(/ACP_SHIM_SOURCE_B64 = "([^"]+)"/); if (!m || !Buffer.from(m[1], "base64").equals(src)) process.exit(1); console.log("ok", src.length);'
```

Из корня репозитория (где `<base>` — `origin/main` или базовый коммит ветки):

```text
scripts/check-changed-plugins.sh
git diff --check <base>..HEAD
gitleaks git --log-opts="<base>..HEAD" --no-banner
```

Ожидание: `harness-shim-output.mjs` выводит `27/27 passed`, `harness-plug446.mjs` (38/38) и `harness-acp.mjs` завершаются без `FAIL`, все перечисленные команды возвращают код `0`.

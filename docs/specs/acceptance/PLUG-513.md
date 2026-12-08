# Договор приёмки — `provider-agy`: каталог режимов разрешений ACP (`accept-edits`/`default`/`plan`), повторное применение после `session/load` и подтверждение `set_mode` (`PLUG-513`)

- **Вид работы:** приведение контракта режимов разрешений `bb-plugin-provider-agy` к реальному каталогу `agy` 1.5.x (`default`/`accept-edits`/`plan`), повторное применение режима после `session/load`/`session/resume`, синхронизация `AGY_SHIM_SET_MODE` при смене режима и подтверждение `session/set_mode` до первого `session/prompt` (внешний Issue #37; нормативный текст обновлён до кода — `docs/specs/provider-agy-acp.md` ревизия `31`).
- **Нормативный текст:** `docs/specs/provider-agy-acp.md` (шапка `revision: 31`, §7, §8, §11 п. 11).
- **ADR:** новый ADR **не требуется** — двухслойная архитектура обёртки и stdio-шима закреплена в [ADR-0021](../../adr/0021-provider-agy-acp-transport.md), декларация `plugins/bb-plugin-provider-agy/server.ts` (`permissionModes: ["full", "accept-edits"]`, `permissionCli.full: ["--dangerously-skip-permissions"]`) не меняется, а реальный каталог `default`/`accept-edits`/`plan` уже зафиксирован в §8 спецификации.
- **Область кода:** `plugins/bb-plugin-provider-agy/src/acp-wrapper.ts`, `plugins/bb-plugin-provider-agy/src/acp-shim.mjs`, `plugins/bb-plugin-provider-agy/src/acp-shim-source.ts` (пересборка генератором `plugins/bb-plugin-provider-agy/scripts/gen-acp-shim-source.mjs`), `plugins/bb-plugin-provider-agy/fake-agy-acp.mjs`, `plugins/bb-plugin-provider-agy/harness-acp.mjs`, `plugins/bb-plugin-provider-agy/harness-shim-replay.mjs`, `plugins/bb-plugin-provider-agy/harness-plug513.mjs` [new].

## Критерии приёмки (`P1..P6`)

| № | Пункт | Файл и имя проверки | Ожидание |
|---|---|---|---|
| P1 | **Маппинг режимов и разрешение нативного `modeId` по каталогу сессии (§8):** (1) `mapPermissionMode` (`plugins/bb-plugin-provider-agy/src/acp-wrapper.ts:1637–1709`) отдаёт `agy: "accept-edits"` для `accept-edits`/`workspace-write`, `"plan"` для `plan`, `"default"` для `default`, логический маркер `"full"` для `full`/`auto`/fallback при сохранении прежних `policy`; (2) `plugins/bb-plugin-provider-agy/src/acp-shim.mjs` читает `availableModes` (`result.modes.availableModes` и/или `result.configOptions` с `id === "mode"` / `category === "mode"`) и `currentModeId` из каждого успешного ответа `session/new`/`session/load`/`session/resume`; (3) на каталоге `default`/`accept-edits`/`plan`: `accept-edits` → `session/set_mode("accept-edits")` (без `"auto_edit"`), `full` при `--dangerously-skip-permissions` в `process.argv.slice(2)` шима не отправляет `session/set_mode("yolo")` и не даёт ошибок; (4) `full` без `"yolo"` в каталоге и без `--dangerously-skip-permissions` не шлёт падающий RPC, а эмитит `set-mode-result` (`ok: false, reason: "unsupported-mode"`) + `shimDiag(...)` + запись в `acp-wrapper.log`; (5) legacy-фоллбэк (`AGY_FAKE_LEGACY_MODES=1`): `accept-edits` → `"auto_edit"` (только когда каталог объявил `"auto_edit"` без `"accept-edits"`), `full` → `"yolo"`, оба подтверждаются `set-mode-result` (`ok: true`) | `plugins/bb-plugin-provider-agy/harness-plug513.mjs` [new]: `modes/modern-accept-edits`, `modes/modern-full-skip-flag-noop`, `modes/modern-full-unsupported-diag`, `modes/legacy-fallback-auto-edit`, `modes/legacy-fallback-yolo` | `pass` |
| P2 | **Синхронизация `launchEnv` и `launchSpec.env` в `rewriteOptions` (§8):** при смене режима разрешений (`plugins/bb-plugin-provider-agy/src/acp-wrapper.ts:2115–2183`, например `full` → `accept-edits` и обратно) обновляются `session.declaredMode`, `session.agyMode`, `session.launchEnv.AGY_SHIM_SET_MODE` и `session.launchSpec.env.AGY_SHIM_SET_MODE`; перезапущенный при reconcile шим (или страховка `completeShimLaunchEnv`, `plugins/bb-plugin-provider-agy/src/acp-wrapper.ts:363–435`) стартует с актуальным `AGY_SHIM_SET_MODE` и применяет новый режим без отката к исходному | `plugins/bb-plugin-provider-agy/harness-plug513.mjs` [new]: `modes/rewrite-options-syncs-launch-env-and-reconcile` | `pass` |
| P3 | **Повторное применение режима после `session/load` и `session/resume` (§7):** в `plugins/bb-plugin-provider-agy/src/acp-shim.mjs:681–694` вызов выполняется строго по `if (!msg.error) maybeApplyInitialMode(msg.result?.sessionId ?? req.sessionId, msg.result)` без одноразовой защёлки `modeApplied`/`modesApplied`: (1) успешный `session/load` (ответ без `result.sessionId`, как у реального agy и `plugins/bb-plugin-provider-agy/fake-agy-acp.mjs:609`) с `currentModeId: "default"` и целевым `accept-edits` повторно отправляет `session/set_mode("accept-edits")` с `sessionId` из `req`; (2) повторный `session/load` той же сессии в том же шиме также применяет режим, если `currentModeId !== targetMode`; (3) ошибочный `session/load` (`msg.error`) не шлёт `session/set_mode` и не меняет `sessionId`; (4) при `currentModeId === targetMode` лишний `session/set_mode` не отправляется | `plugins/bb-plugin-provider-agy/harness-acp.mjs`: `modes/resume-reapplies-accept-edits` [new]; `plugins/bb-plugin-provider-agy/harness-plug513.mjs` [new]: `modes/load-reapplies-from-req-session-id`, `modes/load-error-skips-set-mode`, `modes/skip-when-current-matches` | `pass` |
| P4 | **Подтверждение `session/set_mode` до первого `session/prompt` и диагностика отказов (§8):** `SET_MODE_SETTLE_MS = 400` (`plugins/bb-plugin-provider-agy/src/acp-shim.mjs:265`) и `modeSettleTimer` удалены, введён `SET_MODE_ACK_TIMEOUT_MS = 1_500` [new]: (1) при задержке ответа `session/set_mode` (200–300 мс) входящий `session/prompt` удерживается в `heldPrompts` [new] и доходит до `plugins/bb-plugin-provider-agy/fake-agy-acp.mjs` строго после завершения `session/set_mode` (гонка первого хода исключена — как после `session/new`, так и после `session/load` и живого `controlFile` `set_mode`); (2) при зависшем ответе `session/set_mode` промпт отпускается по истечении потолка `1_500` мс, эмитится `set-mode-result` (`ok: false, reason: "timeout"`) и `shimDiag(...)`, поздний ответ не утекает в `stdout`; (3) ответ JSON-RPC с ошибкой (`Unknown mode`) не глотается молча — в `AGY_SHIM_EVENTS` пишется `{ t: "set-mode-result", sessionId, mode, ok: false, reason: "rpc-error", error: { code, message } }`, вызывается `shimDiag(...)`, а `handleShimEvent` (`plugins/bb-plugin-provider-agy/src/acp-wrapper.ts:565–623`) логирует отказ в `acp-wrapper.log`; (4) в `shutdown(reason)` (`plugins/bb-plugin-provider-agy/src/acp-shim.mjs:989–1014`) таймер `modeAckTimer` [new] очищается и `heldPrompts` сбрасывается (шим выходит чисто без зависания event-loop) | `plugins/bb-plugin-provider-agy/harness-plug513.mjs` [new]: `modes/prompt-waits-for-set-mode-ack`, `modes/set-mode-ack-timeout-releases-prompt`, `modes/set-mode-rpc-error-events-and-log`, `modes/shutdown-clears-ack-timer` | `pass` |
| P5 | **Актуальный каталог и валидация `session/set_mode` в `plugins/bb-plugin-provider-agy/fake-agy-acp.mjs` (§11 п. 11):** (1) по умолчанию `modes.availableModes` (`plugins/bb-plugin-provider-agy/fake-agy-acp.mjs:208–214`) содержит ровно `default`, `accept-edits`, `plan` (`currentModeId: "default"`), а `configOptionsFor()` (`L201–L207`) отражает тот же каталог для `mode`; (2) при `AGY_FAKE_LEGACY_MODES=1` объявляется legacy-каталог `default`, `auto_edit`, `yolo`, `plan`; (3) `session/set_mode` (`L616–L618`) валидирует `params.modeId` по `availableModes`: на известный `id` обновляет `currentModeId` и отвечает `result: {}`, на неизвестный (`yolo`/`auto_edit` на современном каталоге, любой чужой `id`) отвечает JSON-RPC ошибкой `-32000` с `Unknown mode`; (4) ручки задержки/зависания ответа `session/set_mode` работают детерминированно | `plugins/bb-plugin-provider-agy/harness-plug513.mjs` [new]: `fake/default-catalog-rejects-unknown-mode`, `fake/legacy-env-advertises-legacy-catalog` | `pass` |
| P6 | **Пересборка `plugins/bb-plugin-provider-agy/src/acp-shim-source.ts`, сборка плагина, полная регрессия харнессов и Zero-Leak:** (1) `plugins/bb-plugin-provider-agy/src/acp-shim-source.ts` пересобран `node plugins/bb-plugin-provider-agy/scripts/gen-acp-shim-source.mjs` и байтово совпадает с `Buffer.from(ACP_SHIM_SOURCE_B64, "base64")` vs `plugins/bb-plugin-provider-agy/src/acp-shim.mjs`; (2) `npx --no-install tsc --noEmit`, `bb plugin build .` и `scripts/check-changed-plugins.sh` — код возврата `0`; (3) все офлайн-харнессы `plugins/bb-plugin-provider-agy` зелёные (0 FAIL, код возврата `0`), включая `harness-acp.mjs`, `harness-rotation.mjs`, `harness-plug446.mjs`, `harness-shim-replay.mjs`, `harness-shim-env.mjs`, `harness-plug373.mjs`, `harness-plug357.mjs`, `harness-plug354.mjs`, `plugins/bb-plugin-provider-agy/harness-plug513.mjs` [new], `harness-local-state.mjs`, `harness-quota-reconcile.mjs`, `harness-pool.mjs`, `harness-errors.mjs`, `harness-artifact.mjs`, `harness-steer.mjs`, `harness-installs.mjs`, `harness-installs-commands.mjs`, `harness-rebuild.mjs`, `harness-relay.mjs`, `harness-fake.mjs`; (4) `git diff --check <base>..HEAD` и `gitleaks git --log-opts="<base>..HEAD" --no-banner` чистые; в диффе нет реальных аккаунтов, хостов, путей, имён контрибьюторов и `Co-Authored-By` | Команды в разделе «Как проверять» ниже | `ok` |

## Новые сущности

- `SET_MODE_ACK_TIMEOUT_MS` [new] (`1_500` мс) — потолок ожидания подтверждения `session/set_mode` в `plugins/bb-plugin-provider-agy/src/acp-shim.mjs` (взамен `SET_MODE_SETTLE_MS = 400`);
- `resolveModeForCatalog` [new], `desiredMode` [new], `ownRequests` [new], `modeAckTimer` [new], `heldPrompts` [new] — состояние и разрешение каталога режимов / ACK-очереди в `plugins/bb-plugin-provider-agy/src/acp-shim.mjs`;
- событие `"set-mode-result"` [new] (`{ t: "set-mode-result", sessionId, mode, ok, reason?, error }`) в `AGY_SHIM_EVENTS` и ветка `case "set-mode-result":` в `handleShimEvent` (`plugins/bb-plugin-provider-agy/src/acp-wrapper.ts:565–623`), поля `mode?: string` и `ok?: boolean` в `ShimEvent` (`plugins/bb-plugin-provider-agy/src/acp-wrapper.ts:490–503`);
- `AGY_FAKE_LEGACY_MODES` [new] — переменная окружения `plugins/bb-plugin-provider-agy/fake-agy-acp.mjs` для включения legacy-каталога режимов (`default`, `auto_edit`, `yolo`, `plan`);
- `plugins/bb-plugin-provider-agy/harness-plug513.mjs` [new] — приёмочный харнесс `PLUG-513` (использует `installTeardown()` / `trackedMkdtemp` по §12.4);
- проверка `modes/resume-reapplies-accept-edits` [new] в `plugins/bb-plugin-provider-agy/harness-acp.mjs` (перенос регрессии `session/load → session/set_mode` из внешнего Issue #37, где упоминался сторонний `harness-acp-release.mjs`, отсутствующий в `bb-addons`).

## Совместимость существующих харнессов

Проверено по коду всех `plugins/bb-plugin-provider-agy/harness-*.mjs`: жёстких проверок на устаревшие ID `auto_edit` или `yolo` в существующих харнессах нет. Сценарий 8 в `plugins/bb-plugin-provider-agy/harness-acp.mjs:247–263` запускает тред `t5` в режиме `accept-edits` — с переходом `plugins/bb-plugin-provider-agy/fake-agy-acp.mjs` на реальный каталог (`default`/`accept-edits`/`plan`) и исправлением `mapPermissionMode` этот сценарий начинает реально подтверждать `session/set_mode("accept-edits")` без `Unknown mode`. Ослабление или удаление существующих проверок запрещено.

## Как проверять

Размеченного блока команд для узла `checks` в договоре нет намеренно (команды запускаются из каталога плагина).

Из `plugins/bb-plugin-provider-agy`:

```text
node scripts/gen-acp-shim-source.mjs
npx --no-install tsc --noEmit
bb plugin build .
node harness-plug513.mjs
node harness-acp.mjs
node harness-shim-replay.mjs
node harness-shim-env.mjs
node harness-rotation.mjs
node harness-plug446.mjs
node harness-plug373.mjs
node harness-plug357.mjs
node harness-plug354.mjs
node harness-local-state.mjs
node harness-quota-reconcile.mjs
node harness-pool.mjs
node harness-errors.mjs
node harness-artifact.mjs
node harness-steer.mjs
node harness-installs.mjs
node harness-installs-commands.mjs
node harness-rebuild.mjs
node harness-relay.mjs
node harness-fake.mjs
```

Из корня репозитория (где `<base>` — `origin/main` или базовый коммит ветки):

```text
scripts/check-changed-plugins.sh
git diff --check <base>..HEAD
gitleaks git --log-opts="<base>..HEAD" --no-banner
```

Все перечисленные харнессы и команды проверки должны завершиться с кодом возврата `0` (без упавших и пропущенных проверок), а `plugins/bb-plugin-provider-agy/src/acp-shim-source.ts` должен точно соответствовать `plugins/bb-plugin-provider-agy/src/acp-shim.mjs` (повторный `node plugins/bb-plugin-provider-agy/scripts/gen-acp-shim-source.mjs` не даёт диффа).

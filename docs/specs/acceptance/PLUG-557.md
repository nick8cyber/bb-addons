# Договор приёмки — orchestrator: подтверждённое отсутствие треда по коду BB 0.52 (PLUG-557, часть А)

- **Вид работы:** правка плагина `plugins/bb-plugin-orchestrator/` (предикат ошибки треда, одна копия сравнения, тесты).
- **Нормативный текст:** [docs/specs/orchestrator.md](../orchestrator.md) — ревизия `34.68`, §46.1–§46.6, ссылки §5.7, §13.6 п.11, §35.9, §43.4 п.1 шаг 2; [docs/specs/orchestrator-release.md](../orchestrator-release.md) — ревизия `11.32`, §2 п.5.
- **ADR:** новых нет; решение §43.4 ([ADR-0092](../../adr/0092-orchestrator-role-removal-detach-and-rebind.md)) не меняется.
- **Область кода (этап кода):**
  - `src/errors.ts` — `THREAD_GONE_CODES` [new], `isThreadGoneError` принимает `not_found` и `thread_not_found` (§46.1);
  - `server.ts` — `getThread` в вызове `createCoordinatorWorktree`: вызов `isThreadGoneError` вместо своей копии сравнения (§46.1 п.7);
  - `tests/fixtures/bb-thread-gone.json` [new] — записанный ответ BB с версией (§46.3 п.1);
  - `tests/release.test.ts`, `tests/role-detach-rebind.test.ts`, `tests/watchdog.coordinator-failover.test.ts`, `tests/zero-leak-release-harness.ts` — заглушки на реальный код, старый код отдельным случаем; новые тесты по §46.3; закоммиченная сборка плагина по обычному порядку проекта.
- **Не менять:** правило выбора кандидата §43.4 и исходы `ambiguous`/`no-coordinator`; автоперевод §5.7 сверх предиката; процедуру `не найден (подтверждено)` §5.5; `resolveAlertThreadId`; §39.2.

## Контракт изменения

1. **П1 — предикат** (§46.1): подтверждённое отсутствие — только структурный `code` из `THREAD_GONE_CODES`; текст, голый 404, `environment_not_found`, `plugin_not_found`, 5xx и сеть — транзиентная ошибка; неизвестный код — транзиентная.
2. **П2 — одна реализация** (§46.1 п.7): в `server.ts` и `src/**/*.ts` нет сравнений кода ошибки треда вне `src/errors.ts`.
3. **П3 — перенос работы** (§43.4 п.1 шаг 2): подтверждённо отсутствующий кандидат пропускается, в том числе без `thread_facts.project_id`.

## Приёмка

- Регрессионные тесты §46.3 пп. 1–6; в том числе: удалённый кандидат без `thread_facts.project_id` → `rebound`; сетевая ошибка кандидата → `deferred`.
- `tsc --noEmit`, тесты плагина и `NODE_ENV=test bash scripts/check-changed-plugins.sh` зелёные; Zero-Leak чист.
- На стенде после выкладки (§46.4): нет новых строк `rebind candidate read … 404` и `coordinator failover: … 404`.

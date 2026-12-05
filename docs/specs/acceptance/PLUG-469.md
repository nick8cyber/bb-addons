# Договор приёмки — один список шаблонов сторожа в web-Gemini (PLUG-469)

Нормативный текст: `docs/specs/provider-web-gemini-inner-agent.md` r20 §7.4.6 (шаг 2 фильтра), `docs/specs/provider-web-gemini-aistudio.md` r3 §8 п. 2. Источник истины списков — оркестратор: `BUILTIN_QUOTA_PATTERNS` (`plugins/bb-plugin-orchestrator/src/watchdog.ts`) и `BUILTIN_UNAVAILABLE_PATTERNS` (`plugins/bb-plugin-orchestrator/src/policy.ts`).

| № | Пункт | Файл и имя теста | Ожидание |
|---|---|---|---|
| P1 | Списки web-Gemini совпадают по составу со списками оркестратора (извлекаются из исходников `watchdog.ts` и `policy.ts`) | `plugins/bb-plugin-provider-web-gemini/tests/watchdog-patterns-sync.test.mjs`: `web-gemini watchdog patterns match the orchestrator` | `ok` |
| P2 | В `acp-server.mjs` и `src/aistudio-errors.mjs` нет собственных литеральных копий списков: оба импортируют `src/watchdog-patterns.mjs` | тот же файл: `pattern lists have a single source` (тест читает исходники) | `ok` |
| P3 | Фильтр Gemini Web (inner-agent §7.4.6) и фильтр AI Studio (aistudio §8 п. 2) заменяют каждый шаблон обоих списков, включая добавленные PLUG-460 | тот же файл: `both filters cover every builtin pattern` | `ok` |
| P4 | `full error text never trips the watchdog patterns` в `tests/studio-classify.test.mjs` зелёный, проверки не ослаблены | существующий тест | `ok` |
| P5 | Тест оркестратора сверяет `src/watchdog-patterns.mjs` web-Gemini со своими списками; расхождение роняет его | `plugins/bb-plugin-orchestrator/tests/web-gemini-patterns-sync.test.ts`: `web-gemini pattern copy matches builtin patterns` | `ok` |

Смотрит ревьюер: в `git diff origin/main -- '*/tests/*'` нет удалённых `assert`, кроме замены литеральных списков на импорт.

## Как проверять

Из `plugins/bb-plugin-provider-web-gemini`:

```text
env -u WEB_GEMINI_STATE_DIR -u ARGON_STATE_DIR NODE_ENV=test HOME=<временный каталог> npm test
```

Из `plugins/bb-plugin-orchestrator`: новый тест зелёный. Оба набора без упавших и пропущенных.

# Договор приёмки — общие исправления web-Gemini (поток A PR #34)

Нормативный текст: `docs/specs/provider-argon.md` r36 (§1 п. 9, §2.4, §6 п. 31 и «Защита каталога состояния») и `docs/specs/provider-web-gemini-inner-agent.md` r20 (§4.1). Все проверки — тесты в новых файлах: на базовом коммите их нет.

| № | Пункт | Файл и имя теста | Ожидание |
|---|---|---|---|
| A1 | Вложение из `$BB_THREAD_STORAGE/Attachments` принимается; файл из остального хранилища, чужого треда и через симлинк отклоняется | `tests/attachments-root.test.mjs`: `attachments root is limited to the thread's Attachments folder` | `ok` |
| A2 | Чувствительность по реальному имени: `Attachments/.env`, `id_ed25519`, `server.pem`, блок с `name: ".env"` отклоняются; `notes.md` принимается | тот же файл: `attachment sensitivity uses isSensitivePath on real names` | `ok` |
| A3 | В `acp-server.mjs` нет строки `attach-` | тот же файл: `no attach- prefix heuristics in the server` (тест читает исходник) | `ok` |
| A4 | Диапазон `A..B`: `B` равен закреплённому итогу и `A` предок — основа `A`; иначе общая база и причина в журнале | `tests/review-range.test.mjs`: `package and stat use the validated task range` | `ok` |
| A5 | Диапазон `A..A` отклоняется с причиной `empty review range` | тот же файл: `empty review range falls back to merge-base` | `ok` |
| A6 | Строка диапазона в тесте извлечена из исходника оркестратора (`plugins/bb-plugin-orchestrator/src/delegate.ts`); при смене шаблона тест падает | тот же файл: `review range line matches the orchestrator template` | `ok` |
| A7 | Шапка пакета содержит `Review range: <основа>..<SHA>`: при явном диапазоне основа `A`, при откате — merge-base | тот же файл: `package header shows the effective review base` | `ok` |
| A8 | Импорт `acp-server.mjs` не ставит обработчики сигналов; запущенный сервер по SIGTERM отпускает аренду и выходит с кодом 0 | `tests/server-signals.test.mjs`: `signal handlers belong to the started server` | `ok` |
| A9 | Под `node --test` сервер отказывается от каталога состояния по умолчанию | `tests/state-isolation.test.mjs`: `tests never touch the default state directory` | `ok` |

Смотрит ревьюер: существующие тесты не ослаблены — в `git diff origin/main -- tests/` нет удалённых `assert`. Существующие тесты, которые импортируют `acp-server.mjs` без заданного каталога состояния, переводятся на временный каталог: после A9 они иначе падают.

## Как проверять (вручную: ревьюер и куратор)

Размеченного блока команд для узла `checks` в договоре нет намеренно. Узел запускает команды из корня репозитория, где нет `package.json`; в политике проекта `checks` не задан, поэтому разрешены только `npm test`, `npm run test`, `npm run test:*`, а флаг `--prefix` в командах договора запрещён (`workgraph.ts`: `DEFAULT_ALLOWED_RUNNERS`, `ALLOWED_CONTRACT_FLAGS`, `cwd: workRoot`). Команду для каталога плагина машина сейчас выполнить не может. Без размеченного блока предпроверка «красные тесты до кода» штатно пропускается и договор пустым не считается (orchestrator.md §34 п. 5).

Команды запускаются из каталога `plugins/bb-plugin-provider-web-gemini`:

```text
node --test --test-timeout=240000 tests/attachments-root.test.mjs tests/review-range.test.mjs tests/server-signals.test.mjs tests/state-isolation.test.mjs
WEB_GEMINI_STATE_DIR=<временный каталог> npm test
```

Первая команда: все названные тесты есть в выводе со статусом `ok`, упавших и пропущенных нет. Вторая: полный набор без упавших. До кода первая команда падает: файлов нет.

Машинный вариант возможен после настройки владельцем `checks.allowedRunners` с `node --test`: тогда команда `node --test plugins/bb-plugin-provider-web-gemini/tests/<файл>` из корня проходит проверку формы. Работают ли тесты из корня репозитория, не проверено.

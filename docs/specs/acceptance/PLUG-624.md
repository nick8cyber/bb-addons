# Договор приёмки — `provider-agy`: дефолт `harness-installs`, уборка осиротевших `ctl-*.ndjson`, `test:harnesses` (PLUG-624)

> [!WARNING]
> Код по этому договору не начинается, пока спека не прошла `design_check` и `spec_review`.

- **Вид работы:** правка плагина `plugins/bb-plugin-provider-agy/`. Поведение ходов и пула не меняется.
- **Нормативный текст:** [provider-agy-acp](../provider-agy-acp.md), ревизия 39 — §12.3 (уборка control-файлов) и §11 п. 17 (харнессы).
- **ADR:** новый не нужен (`--no-adr`). [ADR-0072](../../adr/0072-provider-agy-rotation-reset-keepalive-and-short-wait.md) остаётся в силе, §12.3 расширяется на ещё один вид файлов по тому же правилу «сомневаешься — не удаляй».

## Зачем

- `node harness-installs.mjs` без переменных окружения падает через 40 с: фейк отдаёт короткое окно квоты, и ход ждёт сброса вместо ротации.
- После `SIGKILL` шима или перезапуска хоста его control-файл остаётся в `acp-shim/` навсегда.
- Офлайн-харнессы запускаются по одному вручную, общей команды нет.

## Область кода

| Файл в `plugins/bb-plugin-provider-agy/` | Что меняется |
|---|---|
| `harness-installs.mjs` | Одна строка в прологе, рядом с `AGY_CLIPROXY` |
| `src/acp-wrapper.ts` | `sweepStaleControlFiles` [new], сбор защищённых путей [new], вызовы в `start()` и `onClose()` |
| `harness-plug624.mjs` [new] | Проверки B1–B9. Можно вместо него дополнить `harness-acp.mjs` |
| `scripts/test-harnesses.mjs` [new] | Последовательный прогон |
| `package.json` | Скрипт `test:harnesses` |
| `README.md` | Команда прогона, строки о новых файлах |

**Не менять:** `classifyUnreadableProcess`, `procSession`, `procVisibleTargets`, `sweepStaleStderrLogs`, `src/acp-shim.mjs`, дефолт `DEFAULT_PRESERVE_CONTEXT_MAX_WAIT_MS` в `src/recovery.ts`, проверки и таймауты `harness-installs.mjs`, `scripts/check-changed-plugins.sh`.

## Критерии приёмки

Фикстуры синтетические: тред `thr_demo`, каталоги через `trackedMkdtemp`. «Старый» файл — `utimesSync` на 49 ч назад.

**A. `harness-installs.mjs`**

| № | Проверка | Ожидание |
|---|---|---|
| A1 | `env -u AGY_PRESERVE_CONTEXT_MAX_WAIT_MS node harness-installs.mjs` | Код 0, 51 проверка из 51, среди них `rotation m1 → s2 crossed installs` |
| A2 | То же с `AGY_INSTALLS_TRANSPORT=stream-json` | Код 0, 7 из 7 |
| A3 | A1 с `AGY_PRESERVE_CONTEXT_MAX_WAIT_MS=900000` | Код 2, `timeout: rotation moved off m1`. Падение здесь правильное: заданное значение не перезаписано |

**B. Уборка `ctl-*.ndjson` (§12.3)**

| № | Проверка | Ожидание |
|---|---|---|
| B1 | **Осиротевшие.** Старые `ctl-orphan.ndjson` и `ctl-models-1-1.ndjson`, процессов нет; уборка из `start()` и отдельно из `onClose()` | Удалены, в журнале `reaper: removed stale shim control file ctl-orphan.ndjson` |
| B2 | **Живой процесс.** Старый `ctl-live.ndjson` указан в `AGY_SHIM_CONTROL` дочернего процесса; второй случай — тот же каталог указан через символическую ссылку | Оба файла на месте |
| B3 | **Только память обёртки.** Старый файл активной сессии, затем остановленной через `thread/stop` меньше 10 с назад; чтение любого `/proc/<pid>/environ` подменено на пустую строку | Файл сессии на месте в обоих случаях, `ctl-orphan.ndjson` рядом удалён |
| B4 | **Свежий.** `ctl-recent.ndjson` без процесса | На месте |
| B5 | **Не файл.** Старый каталог `ctl-dir.ndjson` | На месте, остальные кандидаты обработаны |
| B6 | **Сомнение в `environ`.** Для живого процесса нашего uid чтение `environ` даёт `EACCES` или `EPERM` в нашей сессии; `EIO` | 0 удалений `ctl-*`, старый `stderr-*.log` удалён, строка `reaper: stale shim control sweep skipped: …` |
| B7 | **Сомнение в скане.** Не читается список `/proc`; не читается `/proc/self/stat`; `stat` на `/proc/<pid>` даёт `EIO` | То же, что в B6 |
| B8 | **Сомнения нет.** `environ` даёт `ENOENT` или `ESRCH`; `EACCES` у процесса чужой сессии | `ctl-orphan.ndjson` удалён |
| B9 | **Не Linux.** `process.platform` подменён на `darwin` | 0 удалений `ctl-*`, старый `stderr-*.log` удалён |

> [!TIP]
> Экспорт из `src/acp-wrapper.ts` ради B3 и B6–B9 не нужен. Харнесс подменяет метод в `node:fs` и вызывает `syncBuiltinESMExports()`, как `harness-shim-output.mjs`: собранный `dist/host.js` видит подмену. Для каждого случая `dist/host.js` импортируется с новым `?query`. `onClose()` завершает процесс, поэтому его проверяет дочерний процесс.

Если B1 падает со строкой `sweep skipped` в журнале, рядом работает нечитаемый процесс нашей сессии. Это правильный отказ, а не ошибка уборки; такой прогон повторяют в чистой сессии.

**C. `test:harnesses`**

| № | Проверка | Ожидание |
|---|---|---|
| C1 | **Нет сборки.** Копия плагина без `dist/host.js`, `npm run test:harnesses` | Ненулевой код, в выводе `bb plugin build .`, ни один харнесс не запущен |
| C2 | **Полный прогон.** `bb plugin build . && npm run test:harnesses` | Код 0. Запущены все `harness-*.mjs`, кроме `harness-teardown.mjs`; `harness-installs.mjs` — дважды; `harness.mjs` не запускался. В итоге — имя и результат каждого прогона |
| C3 | **Падение.** Во временной копии плагина добавлен `harness-aaa-fail.mjs` с `process.exit(1)` | Остальные харнессы выполнены, упавший назван в итоге, код ненулевой |
| C4 | **Транспорт снаружи.** Прогон с `AGY_INSTALLS_TRANSPORT=stream-json` в окружении | `harness-installs.mjs` всё равно идёт в двух режимах: 51 и 7 проверок |
| C5 | **Нет ключа `test`.** `npm pkg get scripts.test` в каталоге плагина | `{}` |
| C6 | **README.** Поиск `bb plugin build . && npm run test:harnesses` | Есть; рядом сказано, что `harness.mjs` требует живого аккаунта и в прогон не входит |

Список харнессов берётся из каталога, а не перечисляется в коде: новый `harness-*.mjs` попадает в прогон сам.

**Красные на старом коде:** A1, B1, B8, C1–C4, C6. В B3 на старом коде не выполняется только удаление `ctl-orphan.ndjson`, в B6 и B7 — только строка журнала. A2, A3, B2, B4, B5, B9 и C5 проходят и сейчас: они ловят слишком широкую правку.

## Мутации

Для каждой в отчёте — что изменено и вывод упавшей проверки; после проверки мутация убрана. Перед прогоном B нужна пересборка.

| № | Мутация | Падает |
|---|---|---|
| 1 | Строка дефолта убрана из `harness-installs.mjs` | A1 |
| 2 | `??=` заменено на `=` | A3 (прогон становится зелёным) |
| 3 | Удаление только по возрасту, без `protectedPaths` | B2, B3 |
| 4 | Не собираются `AGY_SHIM_CONTROL` из `environ` | B2 |
| 5 | Не учитываются `sessions`; отдельно — `stoppingSessions` | B3 |
| 6 | Нет `realpathSync` | B2, случай со ссылкой |
| 7 | При `"reference"` процесс пропускается, скан идёт дальше | B6 |
| 8 | Любая ошибка `stat` на `/proc/<pid>` считается завершением процесса | B7 |
| 9 | Любая ошибка `environ` прерывает проход | B8 |
| 10 | Убрана проверка возраста; отдельно — проверка платформы | B4; B9 |
| 11 | Нет вызова в `onClose()` | B1 |
| 12 | В прогоне нет проверки `dist/host.js`; отдельно — остановка на первом падении | C1; C3 |
| 13 | `AGY_INSTALLS_TRANSPORT` берётся из окружения | C4 |
| 14 | В `package.json` добавлен ключ `test` | C5 |

## Как проверять

Из `plugins/bb-plugin-provider-agy`. Полный прогон занимает несколько минут; `agy` напрямую не запускается.

```text
npm run typecheck
bb plugin build .
node harness-plug624.mjs
npm run test:harnesses
```

Из корня репозитория:

```text
node scripts/check-docs-emails.mjs
git diff --check
gitleaks git --redact --log-opts="origin/main..HEAD"
```

Часть харнессов импортирует `src/*.ts` напрямую, поэтому нужен Node 22.18 или новее.

После выкладки: в `acp-wrapper.log` появляются строки `removed stale shim control file`, а смена режима разрешений в треде старше двух суток по-прежнему доходит до `agy`.

## Уточнения к постановке

1. **Файл пробника создаёт шим.** `queryAcpSessionModels` только передаёт имя `ctl-models-<pid>-<seq>.ndjson`, сам файл появляется в `src/acp-shim.mjs`. На уборку это не влияет.
2. **Добавлено сверх постановки:** `/proc` читается, только если есть старые файлы; возраст проверяется ещё раз перед удалением; прерванный проход оставляет строку в журнале.
3. **Допущение:** каталогом данных пользуется один uid. Процессы чужого uid не проверяются, как и в остальных правилах §12.3.

## Вне объёма

- Формат control-файлов и канал `session/set_mode`.
- Подключение харнессов к `scripts/check-changed-plugins.sh`: там нет `dist/host.js`.
- Уборка `ctl-*.ndjson` на macOS и Windows.

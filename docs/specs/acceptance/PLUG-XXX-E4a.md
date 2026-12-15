# Договор приёмки — `provider-agy`: допуск запуска и отправки на выключенном аккаунте в ACP, этап Э4a пула v2 (`PLUG-XXX-E4a`)

Черновик. Номер задачи назначает владелец репозитория. При назначении файл переименовывается в `PLUG-<номер>.md`.

- **Вид работы:** новый протокол между обёрткой и шимом ACP. Это служебное окружение шима, реестр экземпляров в lock-файле и режим отклонения JSON-RPC. Вместе с ним меняется поведение закреплённой беседы на выключенном аккаунте.
- **Нормативный текст:** `docs/specs/provider-agy-account-pool.md` (ревизия 5) — §3.1, «Локальные аккаунты спутника» (значения записи для барьеров); §3.3, раздел «Допуск запуска и отправки»: предварительный допуск ACP, режим допуска, проверка окружения, привязка отказа к экземпляру шима (канал окружения, реестр, регистрация, маркер, проверка сигнала, однократность, конфиденциальность), запуск `agy` и отправка `session/prompt` в ACP; §6 (таблица: `thread/resume`, `turn/start`, `drainQueue`, keepalive, завершение хода); §6.1 п. 3.
- **ADR:** [ADR-00XX](../../adr/00XX-provider-agy-account-pool-v2.md), решение 4.
- **Область кода:** `plugins/bb-plugin-provider-agy/src/acp-shim.mjs` (барьеры запуска и отправки с проверкой `checkPoolAdmission` [new], регистрация экземпляра, режим отклонения, выход с кодом 78), `plugins/bb-plugin-provider-agy/src/acp-shim-source.ts` (пересборка генератором `plugins/bb-plugin-provider-agy/scripts/gen-acp-shim-source.mjs`), `plugins/bb-plugin-provider-agy/src/acp-wrapper.ts` (предварительный допуск до `handleLine`, служебный набор в `options.envVars` и `acpLaunchSpec.env`, секрет сессии, распознавание маркера, переезд или терминальная ошибка, каталожная проба), `plugins/bb-plugin-provider-agy/src/pool-files.ts` (транзакция допуска на lock-файле).
- **Не менять:** SDK и его вызовы `startAgentSession` и `rebuildAgentSession`, формат событий `AGY_SHIM_EVENTS` для существующих типов, правила ожидания ADR-0072, stream-json (этап Э4b).
- **Область тестов:** `plugins/bb-plugin-provider-agy/harness-admission.mjs` [new] (тесты ACP), сценарий выключения в `plugins/bb-plugin-provider-agy/harness-acp-sessions.mjs`; адаптации `harness-acp.mjs`, `harness-plug373.mjs`, `harness-plug446.mjs`, `harness-plug513.mjs`, `harness-shim-output.mjs`, `harness-shim-replay.mjs` и `fake-agy-acp.mjs` по спецификации пула §11.2 (этап Э4a).
- **Вне области:** stream-json и `agy models` (Э4b), пробы и сверка `/usage` (Э5), RPC, CLI и UI (Э6).

## Контракт изменения

1. **Два барьера (§3.3).** Обёртка до `handleLine` под `BEGIN IMMEDIATE` проверяет `enabled`, ожидаемый `enabledEpoch` и install. Шим в режиме `pool` повторяет проверку в транзакции, где синхронно вызывает `spawn(agy)`, и перед каждой записью `session/prompt` в stdin `agy`.
2. **Окружение (§3.3).** `AGY_SHIM_ADMISSION_MODE` задаётся явно. В `pool` нужны пять параметров, в `direct` их нет. Неполная или противоречивая конфигурация — fail-closed с `AGY_SHIM_CONFIG_INVALID`, без fallback в `direct`. Набор передаётся после `filterEnvVars` в `options.envVars` и зеркально в `acpLaunchSpec.env`. На обычных ходах он неизменен, и SDK не пересобирает шим. Шим удаляет все `AGY_SHIM_*` из окружения `agy`.
3. **Экземпляры (§3.3).** Строка `shim_instances` с `active_seq` и `last_handled_seq` под ключом хеша секрета. Сигнал принимается только от текущего экземпляра и ровно один раз. После обработки секрет сменяется.
4. **Доставка отказа (§3.3).** Ответ JSON-RPC `-32000` с маркером в начале `error.message` и `error.data.code = "AGY_ACCOUNT_DISABLED"`. Маркер, секрет и `instanceSeq` не попадают в клиентский вывод, журналы и stderr. В режиме отклонения шим жив до `SIGTERM` или EOF и выходит с кодом 78.
5. **Сессии (§6).** Выключенный владелец: переезд к свободному соседу с `contextLost: true` или ошибка `AGY_ACCOUNT_DISABLED` (на resume — с сообщением из §6). Keepalive — `provider.warning` без запуска, без замены сессии и без кулдауна.
6. **Локальная метка спутника (§3.1, §3.3).** Обёртка и шим строят запись метки тем же чтением состояния с локальным инвентарём, что и выбор. Метка без записи в общем файле проходит оба барьера с `enabled: true`, `enabledEpoch = 0` и без привязки install (установка по умолчанию, `AGY_SHIM_ADMISSION_INSTALL` — явный JSON `null`, §3.3). Архивная запись владельца проверяется по своим `enabled`, `enabledEpoch` и install.

## Критерии приёмки (`H1..H7`)

Имена харнессов и тестов в таблице — целевые нейтральные имена. Соответствие именам эталонной реализации — таблица в §9.5 спецификации пула, остальные имена совпадают с эталоном.

| № | Пункт | Файл и проверка | Ожидание |
|---|---|---|---|
| H1 | **Режимы и окружение:** валидный `direct` работает без SQLite пула и не передаёт `AGY_SHIM_*` в `agy`; отсутствующий или неизвестный режим, каждый из пяти пропущенных параметров `pool`, неверный секрет, epoch, install и метка, аккаунтный параметр в `direct` (включая пустое значение) дают 0 запусков fake `agy`, 0 записей в его stdin и `AGY_SHIM_CONFIG_INVALID` без маркера | `harness-admission.mjs`: тест «ACP modes: direct mode works without SQLite and pool rejects any invalid or incomplete config fail-closed» | `ok` |
| H2 | **Барьеры:** пауза перед предварительным допуском — 0 запусков шима и `agy`, переезд к соседу; пауза в шиме перед `spawn(agy)` при недоступном журнале событий и пустом или задержанном stderr — отказ распознан по ответу на `initialize`, переезд или одна терминальная ошибка без соседа; пауза перед записью `session/prompt` — 0 записей, ответ с исходным `id`; режим отклонения завершается с кодом 78 | `harness-admission.mjs`: тест «ACP barriers (before handleLine, shim spawn, shim send) + fallback without events/stderr + rejection exit 78» | `ok` |
| H3 | **Экземпляры (§3.3, кейсы 1–3, 5, 6 из §11.1):** побайтно равный служебный набор на обычных ходах не меняет PID шима; убийство шима и пересборка SDK увеличивают `instanceSeq`; устаревшие и чужие маркеры отбрасываются; секрет каталожной пробы удаляется в `finally` | `harness-admission.mjs`: тест «ACP instances (1)-(3) & (5)-(6): byte-identical env keeps PID, kill rebuild increments instanceSeq, stale/foreign markers dropped, catalog secret cleaned» | `ok` |
| H4 | **Конфиденциальность и общая проверка:** `AGY_SHIM_EVENTS` и stderr не содержат секрета и маркера ни при отказе запуска, ни при отказе отправки; `checkPoolAdmission` совпадает с чтением состояния на холодном пуле, новом HOME владельца и спутника и при невалидном v1 `priority`; `BUSY` при сверке сигнала даёт одну терминальную ошибку без ротаций и кулдаунов, мост жив | `harness-admission.mjs`: тесты «shim events log and stderr never contain sessionSecret or the disabled marker on startup or session/prompt denial», «checkPoolAdmission matches readState on cold pool, new owner/satellite HOME, and invalid v1 priority», «SQLite BUSY during disabled-signal verification emits single terminal error with 0 rotations, 0 cooldowns, and live bridge» | `ok` |
| H5 | **Сессии (§6):** keepalive на выключенном аккаунте даёт предупреждение без запуска, замены и кулдауна; обычный ход переезжает к соседу ровно один раз; resume старого пина при выключенных владельце и соседе возвращает `-32000` с `data.code = "AGY_ACCOUNT_DISABLED"`; адаптированные регрессионные харнессы шима проходят | `harness-acp-sessions.mjs`: тест «ACP disabled across resume, keepalive, queue, and direct/relay switch preserves 3p block», часть 1; `harness-acp.mjs`, `harness-plug373.mjs`, `harness-plug446.mjs`, `harness-plug513.mjs`, `harness-shim-output.mjs`, `harness-shim-replay.mjs` | `ok`, `0 FAIL` |
| H6 | **Локальная метка спутника (§3.1, §3.3) — новая проверка, в эталоне отсутствует:** на спутнике с общим файлом v2 запуск ACP на локальном HOME без записи в общем файле (`enabledEpoch = 0`, установка по умолчанию) проходит предварительный допуск и барьеры шима, fake `agy` запускается и получает `session/prompt`; то же на HOME с архивной записью владельца с `enabled: true`; на архивной записи, выключенной владельцем, — 0 запусков шима и `agy`, переезд к соседу или `AGY_ACCOUNT_DISABLED`. Повторить для метки без записи при общем файле v1 | `harness-admission.mjs`: новый тест [new] (имя задаёт исполнитель этапа) | `ok` |
| H7 | **Зелёные проверки и гигиена:** `plugins/bb-plugin-provider-agy/src/acp-shim-source.ts` побайтно совпадает с `plugins/bb-plugin-provider-agy/src/acp-shim.mjs` после генератора; `npm run typecheck`, `bb plugin build .` и все харнессы §11.2 проходят; `scripts/check-changed-plugins.sh` зелёный; `gitleaks` — 0 находок; в документах, коде и тестах нет внутренних имён хостов, IP-адресов, портов, домашних путей, идентификаторов тредов и проектов стенда, трейлеров соавторства; `spec_review` и ревью кода — `OK` | раздел «Как проверять» | код `0`, `0` находок |

## Новые сущности

- Переменные окружения шима `AGY_SHIM_ADMISSION_MODE` [new], `AGY_SHIM_SESSION_SECRET` [new], `AGY_SHIM_ADMISSION_DATA_DIR` [new], `AGY_SHIM_ADMISSION_LABEL` [new], `AGY_SHIM_ADMISSION_ENABLED_EPOCH` [new], `AGY_SHIM_ADMISSION_INSTALL` [new].
- Таблица `shim_instances` [new] в `accounts-state.lock.sqlite`; `instanceSeq` [new]; маркер `AGY_SHIM_ACCOUNT_DISABLED` [new]; коды `AGY_ACCOUNT_DISABLED` [new] и `AGY_SHIM_CONFIG_INVALID` [new]; `checkPoolAdmission` [new].
- Харнесс `plugins/bb-plugin-provider-agy/harness-admission.mjs` [new].
- Файл: `docs/specs/acceptance/PLUG-XXX-E4a.md` [new] (этот договор).

## Как проверять

Размеченного блока команд для узла `checks` в договоре нет намеренно (команды запускаются из каталога плагина).

Из `plugins/bb-plugin-provider-agy`:

```text
node scripts/gen-acp-shim-source.mjs
npm run typecheck
bb plugin build .
node --test harness-admission.mjs harness-acp-sessions.mjs
node harness-acp.mjs
node harness-plug373.mjs
node harness-plug446.mjs
node harness-plug513.mjs
node harness-shim-output.mjs
node harness-shim-replay.mjs
node harness-shim-env.mjs
```

и остальные харнессы спецификации пула §11.2. Из корня репозитория:

```text
scripts/check-changed-plugins.sh <base>
git diff --check <base>..HEAD
gitleaks git --log-opts="<base>..HEAD" --no-banner
```

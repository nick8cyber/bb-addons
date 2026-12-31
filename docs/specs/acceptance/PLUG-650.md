# Приёмка PLUG-650. Актуализация документации плагинов `bb-addons`

Документная задача: поведение плагинов не меняется, новый ADR не нужен. Факты берутся из действующих спек, ADR и кода. Если карточка задачи расходится с ними, верны спека и код, а расхождение попадает в отчёт.

> [!WARNING]
> Этап `code` не начинается, пока этот договор не прошёл ревью.

## Область файлов

**Этап `spec`** — ровно 10 файлов в `docs/`, в корне и `plugins/**` правок нет:

| Файлы | Что меняется |
|---|---|
| `docs/specs/hide-dispatched.md`, `docs/specs/provider-web-gemini-aistudio.md` | `status: draft` → `implemented` |
| `docs/specs/live-call-contract.md` | `status: draft` → `approved` |
| `docs/specs/provider-agy-acp.md` | `status: in_progress` → `implemented` |
| `docs/adr/0052-system-theme-sync.md`, `0097-web-gemini-account-order-and-busy-refusal.md`, `0098-web-gemini-empty-answer-recovery.md`, `0099-provider-agy-account-pin-and-switch-visibility.md`, `0102-provider-agy-orphan-command-watchdog.md` | `status: proposed` → `accepted` |
| `docs/specs/acceptance/PLUG-650.md` [new] | Этот договор |

В девяти документах меняется только строка `status:`; `revision:`, даты и текст остаются прежними.

**Этап `code`** — ровно 14 файлов:

- `.bb/plugins.json`, `README.md`, `README.ru.md`;
- в `plugins/`: `bb-plugin-file-download/README.md` [new], `bb-plugin-voice-stt/README.md` [new], `bb-plugin-{dreaming,advisor,external-compact,housekeeping,live-call,pi-gateways,provider-agy,provider-devin}/README.md`, `bb-plugin-compact-ui/PLUGIN_OVERVIEW.md`.

**Не меняются на обоих этапах:** `plugins/bb-plugin-orchestrator/**`, `docs/specs/orchestrator*.md`, ADR оркестратора, секция `orchestrator` в обоих README, а также `.ts`, `.tsx`, `.js`, `.mjs`, `.css`, `package.json`, `package-lock.json`, `dist/`. На этапе `code` не меняется и `docs/**`.

## Блок 1. `.bb/plugins.json`

| № | Критерий |
|---|---|
| M1 | Добавлены `compact-ui`, `dreaming`, `execution-defaults`, `external-compact`, `file-download`, `hide-dispatched`, `live-call`, `provider-devin`, `provider-web-gemini`, `voice-stt`. Прежние 14 записей не изменены, всего их 24 |
| M2 | В каждой записи ровно два поля: `{ "name": "<id>", "source": "./plugins/bb-plugin-<id>" }`; имена не повторяются, каталоги существуют |
| M3 | `orchestrator` в манифест не добавляется: он вне области задачи |

## Блок 2. `README.md` и `README.ru.md`

| № | Критерий |
|---|---|
| R1 | В обоих файлах внутри `## Plugins` / `## Плагины` по одной секции `###` на каждый из 25 каталогов `plugins/bb-plugin-*`. Под `## Layout` секций плагинов нет |
| R2 | Добавлены `usage-pro`, `advisor`, `dreaming`, `external-compact`, `file-download`, `hide-dispatched`; в `README.ru.md` ещё и `server-switcher`. Для шести новых есть команды `--plugin` в общем блоке установки обоих файлов |
| R3 | Обновлены `ru` (3140 строк, как `DICTIONARY_SIZE`), `provider-agy`, `provider-devin`, `provider-web-gemini`, `pi-gateways`, `live-call`, `compact-ui`, `housekeeping`, `voice-stt`; факты на двух языках одинаковы |
| R4 | В `README.ru.md` нет фразы «с меню быстрого переключения в строке ввода» |
| R5 | `housekeeping`: команда установки есть и до первого `## `, и в секции. Сохранены все ключевые фразы и три ссылки, которые проверяет `housekeeping-packaging.test.ts`; добавлены холодное хранилище `.jsonl.zst` и `undeliveredRescueRecordedAtMs` |

Источники фактов для секций:

| Секция | Спеки `docs/specs/` | ADR |
|---|---|---|
| `usage-pro` | `usage-account-display`, `usage-pro-all-machines`, `usage-pro-claude-key-toggle` | 0004, 0029, 0067, 0088 |
| `advisor` | `advisor-language`, `advisor-compact-banner` | 0001, 0005 (`0005-advisor-compact-banner.md`) |
| `dreaming` | `dreaming` | 0085 |
| `external-compact`, `file-download`, `hide-dispatched` | одноимённые | — |
| `provider-agy` | `provider-agy-acp` | 0021, 0030, 0033, 0072, 0099, 0102 |
| `provider-devin` | `provider-devin` | 0088 |
| `provider-web-gemini` | `provider-web-gemini-aistudio`, `-inner-agent`, `-tools` | 0034, 0097, 0098 |
| `live-call` | `live-call-project-brain` | 0026, 0054, 0089 |
| `compact-ui` | `compact-ui`, `nav-icon-row` | 0052 |
| `housekeeping` | `housekeeping` | 0046 |
| `voice-stt` | `voice-stt`, `voice-stt-live` | 0014, 0016, 0063 |

Номер 0005 общий у двух ADR, поэтому ссылка ведёт на полное имя файла.

## Блок 3. Документы плагинов

| № | Файл | Критерий |
|---|---|---|
| L1 | `file-download` [new] | Плашка «Скачать» без автозагрузки, PDF в `<iframe>` при `navigator.pdfViewerEnabled`, лимит 100 МБ, `hostId` для `workspace`, `host`, `thread-storage`, расширения и пересечение `md` с `md-editor`, команды проверки, ссылка на спеку |
| L2 | `voice-stt` [new] | Версия `0.1.32`; файловая цепочка и живой режим; настройки; `bb voice-stt status` и `transcribe`; ссылки на `STATUS.md`, две спеки и ADR-0014, 0016, 0063 |
| L3 | `dreaming` | Интерфейс и коннектор оркестратора (PLUG-545), ссылки на спеку и ADR-0085 |
| L4 | `advisor` | `updated: 2026-12-31`; однострочная карточка и сетка 2×2; для `acp-devin` только `swe-2-1-medium` + `max` и `claude-opus-5-5-medium` + `high`, `xhigh` или `max` |
| L5 | `external-compact` | Настройка `model` (`gemini-3.6-flash`), перенос `reasoningLevel`, отказ до экспорта на `acp-devin` без модели или reasoning |
| L6 | `housekeeping` | `undeliveredRescueRecordedAtMs` и команды `status`, `report`, `run`, `journal` по `housekeeping.md` §9. Команд `apply` и `history` у плагина нет, в README их не вносить |
| L7 | `live-call` | Три упоминания `sidebar-collapse` заменены на `compact-ui` |
| L8 | `pi-gateways` | В списке пресетов есть Radeon Cloud |
| L9 | `provider-agy` | Актуальные версии bb и SDK. Раздел `Before you install it` не противоречит режимам `["full", "accept-edits"]`: без подтверждений идут ходы в `full` и на резервном `stream-json` |
| L10 | `provider-devin` | Во вводном абзаце есть `swe-2-flash-medium` + `medium`, и указано, что пара разрешена только оркестратору на уровне `simple` |
| L11 | `compact-ui`, `PLUGIN_OVERVIEW.md` | `Shift+клик`, групповые действия, перетаскивание пачки `dragThreadIds` |

## Проверки этапа `spec`

```text
node scripts/check-docs-emails.mjs
git diff --check origin/main
git diff --name-only origin/main
gitleaks git --log-opts="origin/main..HEAD" --no-banner
```

Дополнительно: YAML frontmatter девяти документов разбирается, в их диффе только строка `status:`, ссылки ведут на существующие файлы.

## Проверки этапа `code`

`<spec_sha>` — принятый коммит этапа `spec`. Из корня репозитория:

```text
node scripts/check-docs-emails.mjs
git diff --check origin/main
git diff --name-only <spec_sha>..HEAD
gitleaks git --log-opts="origin/main..HEAD" --no-banner
```

Из `plugins/bb-plugin-orchestrator`:

```text
node --experimental-strip-types --import ./tests/register-hooks.ts --test tests/housekeeping-packaging.test.ts
```

Тест написан на `node:test`. Запуск через `npx vitest run` завершается ошибкой `No test suite found` и проверкой не считается.

- Все команды завершаются с кодом 0; список файлов совпадает с областью этапа `code`.
- M1–M3 и R1 проверены скриптом по дереву каталогов, результат — в отчёте.
- Во всех изменённых `.md` относительные ссылки ведут на существующие файлы, якоря — на существующие заголовки.

## Zero-Leak

- В файлах и сообщениях коммитов нет реальных идентификаторов тредов и проектов, почтовых адресов, ключей, имён хостов и путей стенда.
- В сообщениях коммитов нет строк об исходном треде и трейлеров соавторства.
- На каждый этап один локальный коммит, без push и PR.

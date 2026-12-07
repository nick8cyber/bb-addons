# Договор приёмки — напоминание «заверши вердиктом» с полем `target` не считается продолжением (PLUG-501)

Вид работы: исправление в рамках существующего поведения (bugfix)
Спека: docs/specs/provider-web-gemini-inner-agent.md
Раздел: §7.3

Нормативный текст: `docs/specs/provider-web-gemini-inner-agent.md` §4.7 (продолжение — «голое „продолжай“, напоминание BB о прерванном ходе» использует сохранённый пакет как есть) и §7.3 («Продолжай» и повторная доставка); `docs/specs/orchestrator-graph.md` §28.1 (поле `target` в строке вердикта необязательное).

Это исправление без изменения нормативного текста: спецификации и ADR не меняются. Код — только `plugins/bb-plugin-provider-web-gemini/src/turn-journal.mjs` (константа `VERDICT_NUDGE`), тесты — только `plugins/bb-plugin-provider-web-gemini/tests/inner-agent-resume.test.mjs`.

## Дефект

С 05.12 (PLUG-432) сторож оркестратора шлёт ревьюеру напоминание `wd.verdictNudgeReview` с третьим полем: `заверши вердиктом: дождись проверок в этом же ходе (не фоном) и закончи строкой JSON {"verdict":"OK"|"CHANGES","blockers":N,"target":"code"|"spec"}` (и английский вариант). Выражение `VERDICT_NUDGE` требует закрывающую скобку сразу после `"blockers":N`, поэтому `isContinueText` отвечает `false`. Провайдер принимает напоминание за новую задачу: сохранённый пакет ревью не используется, веб-модель получает одну строку напоминания без материалов. Существующий тест этого не ловит — в нём строка напоминания записана буквально в старом виде.

## Контракт исправления

1. `VERDICT_NUDGE` узнаёт напоминание ревью и в прежнем виде (два поля), и с любыми дополнительными полями после `"blockers":N` до закрывающей скобки. Вариант выкладки (`"APPROVE"|"REJECT","findings":[…]`) не меняется. Привязка к полной фразе напоминания, к началу и концу текста и к одной строке сохраняется: после закрывающей скобки текста быть не должно, перевод строки внутри шаблона не допускается.
2. Строки напоминаний в тестах берутся из словарей оркестратора (`plugins/bb-plugin-orchestrator/src/i18n/ru.ts` и `en.ts`, ключи `wd.verdictNudgeReview`, `wd.verdictNudgeRelease`, `wd.resumeInterrupt`, `wd.resumeErrored`), как это уже сделано для строки роли в `tests/inner-agent-read.test.mjs`. Следующее изменение словаря должно ронять тест провайдера, а не доходить до стенда.
3. Ничего, кроме распознавания напоминания, не меняется: порядок восстановления хода, повторная доставка, исходы и строки журнала прежние.

| № | Пункт | Файл и имя теста | Ожидание |
|---|---|---|---|
| G1 | Прежние строки (в том числе напоминание в старом виде с двумя полями) остаются продолжением; новые поручения — нет | `tests/inner-agent-resume.test.mjs`: `continuation detection recognizes stock watchdog messages and preserves new instructions` — существующий тест, существующие проверки не удаляются | `ok` |
| G2 | Напоминания из словарей оркестратора, RU и EN: `wd.verdictNudgeReview`, `wd.verdictNudgeRelease`, `wd.resumeInterrupt` и `wd.resumeErrored` (с подставленными `{reason}` / `{text}`), каждое с префиксом `[orchestrator] ` и без него — `isContinueText` отвечает `true` | `tests/inner-agent-resume.test.mjs`: `watchdog reminders from the orchestrator dictionaries are continuations` — новый | `ok` |
| G3 | Допуск и границы: напоминание ревью с двумя дополнительными полями после `blockers` — `true`; та же фраза с текстом после закрывающей скобки, без JSON, без закрывающей скобки, с переводом строки внутри шаблона — `false` | тот же новый тест либо отдельный `the verdict nudge tolerates extra fields only inside the template` | `ok` |
| G4 | Сквозной случай: у сессии есть сохранённый незавершённый или упавший ход ревью; приходит `[orchestrator] ` + `wd.verdictNudgeReview` из словаря — ход продолжается по сохранённому пакету (запрос к модели содержит материалы сохранённого пакета либо идёт в прежний разговор по §7.3), новая задача из одной строки напоминания не создаётся | `tests/inner-agent-resume.test.mjs`: `a verdict nudge with target resumes the saved review turn` — новый, на существующей фикстуре продолжения | `ok` |
| G5 | Регрессия: полный набор плагина зелёный, в `git diff origin/main -- '*test*'` нет удалённых `assert` и ослабленных проверок | Команды ниже | `ok` |

## Как проверять

Размеченного блока команд для узла `checks` нет намеренно (в корне репозитория нет `package.json`).

Из `plugins/bb-plugin-provider-web-gemini`, с временным каталогом состояния (боевой каталог `~/.bb/plugins/provider-web-gemini` тестами не трогать):

```text
WEB_GEMINI_STATE_DIR="$(mktemp -d)" node --test tests/inner-agent-resume.test.mjs
WEB_GEMINI_STATE_DIR="$(mktemp -d)" npm test
```

Из корня репозитория:

```text
git diff --check
```

Тесты G1–G4 присутствуют в выводе со статусом `ok`. Падения по таймауту фикстур под нагрузкой стенда повторяются отдельным прогоном упавшего файла и в зачёт дефекта не идут.

## После выкладки

`src/turn-journal.mjs` — рабочий файл сервера: копия в `~/.local/share/web-gemini` обновляется вручную (`cp` + `cmp`).

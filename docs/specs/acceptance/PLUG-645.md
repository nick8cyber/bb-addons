# Приёмка PLUG-645. voice-stt `0.1.32`: диктовка в редактируемое отложенное сообщение

Нормативный текст — [voice-stt-live.md](../voice-stt-live.md) §3.1, §3.3 и §10 п. 14. Решение — дополнение от 2026-12-31 к [ADR-0014](../../adr/0014-voice-stt-live-floating-button.md). При расхождении договора со спекой верна спека.

> [!WARNING]
> Код по этому договору не начинается, пока спека не прошла ревью.

## Область файлов

**Этап `spec`** — ровно три файла, в `plugins/**` изменений нет:

- `docs/adr/0014-voice-stt-live-floating-button.md`
- `docs/specs/voice-stt-live.md`
- `docs/specs/acceptance/PLUG-645.md` [new]

**Этап `code`** — только `plugins/bb-plugin-voice-stt/`:

| Файл | Что меняется |
|---|---|
| `src/ui/composerTarget.ts` [new] | `resolveComposerTarget`, `isFollowUpComposerFocused` [new], типы; без импортов React, SDK и `node:*` |
| `src/ui/RecordingOverlay.tsx` | `useBbContext`, вызовы нового модуля, `pressTarget` [new], опция `ignoreFollowUpFocus` [new] в резолвере |
| `src/ui/recorder.ts` | `ComposerTarget.scope` [new], опция резолвера `ignoreFollowUpFocus` [new], `initialQueuedKey` [new] в `pressStart`, выбор `dest` [new] в `deliver` |
| `package.json`, `STATUS.md` | Версия `0.1.32`, факты и число тестов |
| `tests/composer-target.test.ts` [new], `tests/recorder.test.ts` | Критерии Q1–Q8 |

**Не меняются:** `docs/**`, `package-lock.json`, остальные файлы плагина, настройки стенда (в том числе `transcriptionMode`). Новых npm-зависимостей нет.

## Критерии

Запись `thread(thr_1)` — композер с `scope: { kind: "thread", threadId: "thr_1" }`; `queued(thr_1, qm_1)` — `queued-message` с этими `threadId` и `queuedMessageId`. Списки — в порядке `useComposers()`, старые первыми.

### Выбор композера — `tests/composer-target.test.ts` [new]

| № | Условие | Ожидание |
|---|---|---|
| Q1 | `[thread(thr_1), queued(thr_1, qm_1)]`; `followUpFocused` не задан / `false` | `queued(thr_1, qm_1)` в обоих случаях |
| Q2 | `[thread(thr_1), queued(thr_1, qm_1), queued(thr_1, qm_2)]` | `queued(thr_1, qm_2)` |
| Q3а | Список Q1, `followUpFocused: true` | `thread(thr_1)` |
| Q3б | `isFollowUpComposerFocused`: элемент внутри `[data-follow-up-composer-anchor]`; внутри `[data-queued-message-inline-editor]`; внутри обоих сразу; `body`; `activeElement: null`; элемент без `closest`; вызов без аргумента, когда глобального `document` нет | `true`; во всех остальных случаях `false`, без исключений |
| Q4а | `[thread(thr_left), thread(thr_right), queued(thr_right, qm_1)]`, `activeThreadId`: `thr_left` / `thr_right` | `thread(thr_left)` / `queued(thr_right, qm_1)` |
| Q4б | `[thread(thr_left), thread(thr_right)]`, `activeThreadId: "thr_right"`, `followUpFocused`: `false` / `true` | `thread(thr_right)` в обоих случаях |
| Q4в | Список Q1, `activeThreadId`: `null` / `""` / `"thr_2"` (такого треда в списке нет) | `queued(thr_1, qm_1)` — запасной выбор по всему списку |
| Q5 | `[new-thread]`; `[]` | `new-thread`; `null` |

### Рекордер — `tests/recorder.test.ts`

| № | Условие | Ожидание |
|---|---|---|
| Q6 | Старт с `queued(thr_1, qm_1)`, в нём текст «Проверь логи»; финал «и перезапусти» | В `queued` вставлено `" и перезапусти"` с `at: "end"`; в `thread(thr_1)` вставок нет |
| Q7а | Старт с `thread(thr_1)`, редактор не открыт (резолвер отдаёт `thread(thr_1)`); до финала резолвер начал отдавать `queued(thr_1, qm_1)` с непустым текстом | Вставка с ведущим пробелом в `queued(thr_1, qm_1)`, на десктопе `focus` у него же; `thread(thr_1)` не тронут |
| Q7б | То же, но резолвер отдаёт `thread(thr_2)` / `queued(thr_2, qm_9)` | Вставка в исходный `thread(thr_1)`; чужой композер не тронут |
| Q7в | Старт с `thread(thr_1)`, хотя редактор уже открыт: `targetResolver({ ignoreFollowUpFocus: true })` отдаёт `queued(thr_1, qm_1)`, без опции — `thread(thr_1)`. К финалу резолвер и без опции отдаёт: тот же `queued(thr_1, qm_1)` / `queued(thr_1, qm_2)` / `queued(thr_1, qm_1)` с другим `key` (новый сеанс правки) | Вставка в `thread(thr_1)`, `queued` не тронут / в `queued(thr_1, qm_2)` / в `queued(thr_1, qm_1)` нового сеанса; в двух последних случаях `thread(thr_1)` не тронут |
| Q8 | Старт с `queued(thr_1, qm_1)`; к финалу его `insert` бросает `This composer is no longer available.`, резолвер отдаёт `thread(thr_1)` | `phase: "done"`, `inserted: false`, `finalText` — распознанный текст; в `thread(thr_1)` вставок нет |

`pressTarget`, `useBbContext` и передача `ignoreFollowUpFocus` в `RecordingOverlay.tsx` юнитами не покрыты: их подтверждают `npm run typecheck`, чтение кода на ревью и ручная проверка.

## Мутации

Каждую правку внести, увидеть падение, вернуть. Варианты (а)–(г) проверяются по отдельности. Результат — в отчёте.

| № | Мутация | Падает |
|---|---|---|
| M1 | В `pickFrom` искать `thread` раньше `queued-message` (прежнее поведение) | Q1 |
| M2 | Искать `queued-message` с начала списка | Q2 |
| M3 | (а) не учитывать `followUpFocused`; (б) убрать из `isFollowUpComposerFocused` проверку `[data-queued-message-inline-editor]` | (а) Q3а; (б) Q3б |
| M4 | Убрать отбор по `activeThreadId` | Q4а, Q4б |
| M5 | В `deliver`: (а) всегда `dest = target`; (б) убрать сравнение `threadId`; (в) в `catch` повторить вставку в `live`; (г) убрать условие `live.key !== initialQueuedKey` | (а) Q7а; (б) Q7б; (в) Q8; (г) Q7в |

## Проверки этапа `spec`

```text
node scripts/check-docs-emails.mjs
git diff --check origin/main
git diff --name-only origin/main
gitleaks git --log-opts=origin/main..HEAD
```

Дополнительно: YAML frontmatter ADR разбирается, относительные ссылки ведут на существующие файлы, список изменённых файлов совпадает с областью этапа.

## Проверки этапа `code`

Из `plugins/bb-plugin-voice-stt`:

```text
npm run typecheck
npm test
bb plugin build .
VOICE_STT_REQUIRE_DIST=1 npx vitest run tests/live-session-worker-dist.test.ts
```

Из корня репозитория:

```text
NODE_ENV=test bash scripts/check-changed-plugins.sh origin/main
node scripts/check-docs-emails.mjs
git diff --check origin/main
gitleaks git --log-opts=origin/main..HEAD
```

- Все команды — код 0, `git status --short` после них пуст.
- В `dist/app.js` нет импортов `node:*`.
- **Прежние `expect` в 259 тестах не удаляются и не ослабляются.** Прежний тест требует правки — вопрос координатору.

## Zero-Leak

- В файлах, тестах и сообщениях коммитов нет реальных идентификаторов тредов, адресов, ключей, имён хостов и путей стенда.
- Идентификаторы в примерах и тестах — только синтетические: `thr_1`, `thr_2`, `thr_left`, `thr_right`, `qm_1`, `qm_2`, `qm_9`.
- В сообщениях коммитов нет строк об исходном треде и трейлеров соавторства.
- Коммит локальный, без push и PR.

## После выкладки

Ручная проверка — `voice-stt-live.md` §10 п. 14.

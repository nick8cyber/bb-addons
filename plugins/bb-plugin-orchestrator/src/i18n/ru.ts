/**
 * orchestrator §18.1 (PLUG-247a): the `ru` catalog — the historical
 * texts verbatim; spec-mandated phrasing («ровно такими») lives here.
 */
export const RU: Record<string, string> = {
  // ── instructions.ts ───────────────────────────────────────────────
  "instr.ruleHeader":
    "Раздача работы исполнителям — только через `bb orchestrator delegate <KEY> --level <уровень>` " +
    "(инструмент orchestrator_delegate). `--route` — любой маршрут политики, `--preset` — разовый пресет вне неё. " +
    "Полный порядок — навык `orchestrator-coordinator-ru`. " +
    "Отчёт исполнителя придёт сообщением — не жди его в форграунде.",
  "instr.ruleFooter":
    "Не раздавай исполнителям вручную (`bb tasks dispatch`, `bb thread spawn`) — только delegate. " +
    "Базу SQLite плагина не открывай и не меняй — только команды плагина " +
    "(сверка внешне влитых задач: `bb orchestrator merge <KEY> --mark-merged` или закрытие задачи в трекере).",
  "instr.flowDirect":
    "Порядок: 1) `bb orchestrator delegate <KEY> --level spec`; " +
    "2) `bb orchestrator delegate <KEY> --level review --kind spec_review --base-sha <base> --from <head>`; " +
    "3) `bb orchestrator delegate <KEY> --level <уровень> --from <head>`. " +
    "Не переключай ветки в общей копии проекта; проверки, вливание и выкладку веди через `delegate` / `merge` / `release`.",
  "instr.flowStrict":
    "Режим strict: постановка — `bb orchestrator enqueue <KEY> --route <feature|fix|docs|simple|research> --level <уровень>`; " +
    "узлы ведёт run-queue. Прямые delegate/merge/release заблокированы (graph-managed), кроме восстановления: " +
    "`bb orchestrator delegate <KEY> --level spec` только при node=spec, status=running и без активной раздачи. " +
    "Управление: `bb orchestrator status <KEY>`, `reroute`, `reject <KEY> --target spec --reason \"…\"`, `resume <KEY>` (из blocked — только владелец).",
  "instr.tagReleasePipeline": " (только конвейер release, не раздавать)",
  "instr.tagAuditor": " (проверка — только чтение)",
  "instr.reviewByLevel":
    "Ревью по сложности исполнения: {pairs} " +
    "— `delegate --level review` выберет уровень сам.",
  "instr.limitActive": "одновременно активных ≤ {n}",
  "instr.limits": "Лимиты: {parts}.",
  "instr.levelsHeader": "Уровни:",
  "instr.setupHint":
    "Плагин orchestrator: политика не настроена или невалидна — delegate отклонит вызовы. " +
    "Настройка — навык `orchestrator-setup-ru`, затем `bb orchestrator policy validate`.",
  "instr.gitDefault": `Работа с git:
- Первым шагом: git fetch origin и перенос базовой ветки (git merge --ff-only origin/<база>); не вышло — вопрос координатору.
- Работай только в своей рабочей копии и своей ветке; не переключай чужие ветки и не трогай основной чекаут.
- Коммить под автором из конфига репозитория: без --author и git -c user.*; автор не задан — не коммить, напиши в отчёте.
- Без push и PR: локальный коммит, в отчёте ветка и SHA.
- Не запускай git reset --hard, git clean, git checkout -- и другие команды, теряющие чужую работу.
- Обход гейтов запрещён: никаких --no-verify, -c core.hooksPath=…, --author и записи core.hooksPath через git config (в любой области).`,
  "instr.gitTooLong":
    "gitInstructions длиннее {max} символов ({len})",
  "instr.round":
    "Заход {round}: продолжение работы с коммита {continueFrom}" +
    " (ветка {prev} прошлого захода).\n" +
    "- Первым шагом: git merge --ff-only {continueFrom}; не fast-forward —" +
    " git merge -m \"{mergeMsg}\" {continueFrom}; конфликт — вопрос координатору.\n" +
    "- Ветку прошлого захода не открывай и в её рабочую копию не заходи:" +
    " работай только в своей ветке.",
  "instr.reviewRound": "Проверяемый итог: коммит {from}{tail}",
  "instr.reviewBranch": "ветка {branch}",
  "instr.reviewRoundN": "заход {round}",
  // §21.1 (r33): the research level's tag in the coordinator
  // instructions — no reviewByLevel mapping decides its role.
  "instr.tagResearcher": " (исследование — поиск в интернете)",
  // §20.2: a tool-enabled dispatch lists the attached paths only —
  // the reader opens them itself.
  "instr.attachList": "Приложенные файлы (прочитай в репозитории): {list}",
  // §57.5 п.3 (r34.89, PLUG-607)
  "instr.targetAhead":
    "Основная ветка ушла вперёд. Если вливаешь её и конфликтует шапка документа, выполни `bb orchestrator resolve-header`, руками `updated:` и `revision:` не правь. Команда отказала — остановись и спроси координатора.",
  "instr.noCode":
    "задача без кода: файлы репозитория не менять, не коммитить; итог — отчёт",
  // §53.5 п.2 (PLUG-631): the executor of a no-code task only.
  "instr.noCodeFinal":
    "Конец хода закрывает раздачу. Обещание вернуться по таймеру не сработает: жди внутри хода или запусти фоновый инструмент и убедись, что он запущен. Не заканчивай ход на промежуточном шаге. Готовый отчёт начни строкой «Итог без кода:». Остановился на вопросе координатору — начни строкой «Без коммита:» и задай вопрос.",

  // ── commands.ts ───────────────────────────────────────────────────
  "chk.ownCopy": "работай в своей копии: {path}",
  "chk.ownCopyOrchestrator":
    "не переключай ветки в общей копии проекта; проверки, вливание и выкладку веди через delegate / merge / release",
  "chk.ownCopyExecutor": "не переключай общую копию проекта; для работы в отдельной копии запроси новую раздачу с worktree у координатора",
  "chk.callerOwnCopy": "(собственная копия {thread}: {path})",
  "chk.callerNoCopy": "(у {thread} нет отдельной копии)",
  "cmd.badSpec": "битая спецификация: {error}",
  "cmd.interruptedRestart": "прервана перезапуском",
  "cmd.interruptedStop": "остановка плагина",
  "cmd.skippedSetting": "настройка сменилась",

  // ── events.ts ─────────────────────────────────────────────────────
  "ev.notJson": "не JSON: {error}",
  "ev.expectArray": "ожидается массив хуков",
  "ev.hookObject": "хук — объект",
  "ev.nameString": "имя хука — строка",
  "ev.nameUnique": "имя хука должно быть уникальным",
  "ev.nameControl": "имя хука не должно содержать управляющих символов",
  "ev.onArray": "on — непустой массив имён событий",
  "ev.runArray": "run — непустой массив argv (без shell)",
  "ev.projectsArray": "projects — массив id проектов",
  "ev.timeoutInt": "timeoutSec — целое 1…3600",
  "ev.notifyBoolean": "notifyOnFail — boolean",
  "ev.hookFailed": "хук {name} на {event} упал: {outcome}",
  "ev.eventFallback": "событие",

  // ── trust.ts ──────────────────────────────────────────────────────
  "trust.cfgBroken":
    "release-конфиг не парсится — эта часть снимка " +
    "исполняемых настроек не сверялась (прежние ключи сохранены)",
  "trust.hooksBroken":
    "eventHooks не парсится — хуки не запускаются; " +
    "в снимке доверия — маркер битого документа",
  "trust.changed": "изменены исполняемые настройки: {names}",

  // ── scan.ts ───────────────────────────────────────────────────────
  "scan.secretFile": "добавлен файл секрета (.env, ключ, id_*)",
  "scan.possibleSecret": "возможный секрет ({rule}): {text}",
  "scan.personalEmail": "личная почта в тексте",
  "scan.machine": "привязка к машине ({rule}): {text}",
  "scan.bbId": "идентификатор bb ({rule})",
  "scan.commitSig": "коммит {sha}: подпись {sig}{why}",
  "scan.sigMismatch": " не совпадает с разрешённой {name} <{email}>",
  "scan.sigRepoUnset":
    " — в конфиге репозитория не задан user.name/user.email",
  "scan.sigInvalid": " — commitIdentity не удалось разобрать",
  "scan.sigUnset": " — commitIdentity не задан в настройке release",
  "scan.botTrailer": "коммит {sha}: трейлер чужого бота ({trailers})",
  "scan.commitMachine":
    "коммит {sha}: привязка к машине в сообщении ({rule})",
  "scan.commitHost": "коммит {sha}: имя хоста в сообщении",
  "scan.commitBbId": "коммит {sha}: идентификатор bb в сообщении ({rule})",
  "scan.commitEmail": "коммит {sha}: личная почта в сообщении",
  "scan.gitleaksMissing":
    "gitleaks не установлен — машинный скан категории 1 невозможен",
  "scan.gitleaksMissingHint":
    "установите gitleaks (https://github.com/gitleaks/gitleaks) и повторите release",
  "scan.gitleaksExit": "gitleaks завершился с ошибкой (exit {code}): {out}",
  "scan.gitleaksReport": "gitleaks вернул нечитаемый отчёт: {text}",
  "scan.secretRule": "секрет ({rule})",
  "scan.gitattributesUnsafe":
    "недопустимый атрибут в .gitattributes (строка {line}): {attr}",
  "scan.attributeHides":
    "атрибут {attr}={value} скрывает содержимое от скана",
  "scan.patchHides":
    "патч скрывает текстовое содержимое: уберите скрывающий ключ конфигурации или атрибут; файл, ставший текстовым из двоичного, выложите удалением и добавлением отдельно или под новым именем",
  "scan.grafts":
    "обнаружен файл подмены родителей info/grafts — скан истории невозможен",
  "scan.gitleaksTooOld":
    "нужен gitleaks 8.19.0 или новее (получено: {version})",
  "scan.gitleaksCanary":
    "пропущена проверка канарейки gitleaks для {file} — скан не может подтвердить полноту",
  "scan.personalIdentity":
    "коммит {sha}: личная почта в подписи ({who}) недопустима",
  "scan.filenameWord": "имя файла",
  "scan.cat1": "секреты",
  "scan.cat2": "личность автора",
  "scan.cat3": "привязка к машине",
  "scan.cat4": "идентификаторы bb",
  "scan.commitsWord": "коммиты",

  // ── roles.ts ──────────────────────────────────────────────────────
  "role.handoffOneLine": "handoffPath должен быть одной строкой",
  "role.handoffTooLong":
    "handoffPath длиннее {max} символов ({len})",
  "role.badJson": "невалидный JSON: {error}",
  "role.notObject": "roleTexts должен быть JSON-объектом",
  "role.badKeys":
    "ключи — только orchestrator|executor|auditor " +
    "(release-auditor не переопределяется)",
  "role.mustBeString": "must be a string",
  "role.tooLong": "итог длиннее {max} символов",
  "role.textsError": "roleTexts: {path}: {message}",

  // ── delegate.ts ───────────────────────────────────────────────────
  "del.notCoordinator":
    "thread {threadId} is not a coordinator (has a parent or executor markers)",
  "del.notCoordinatorHint":
    "delegate is only available to coordinator threads",
  "del.taskNotFound": "cannot resolve task \"{input}\": {error}",
  "del.taskNoKey": "cannot resolve task \"{input}\" to a key",
  "del.policyInvalid": "policy is not usable: {detail}",
  "del.policyInvalidHint":
    "fix it via `bb plugin config orchestrator set policy …`, then `bb orchestrator policy validate`",
  "del.routePresetConflict": "--route and --preset cannot be combined",
  "del.routePresetHint":
    "--route names a policy route; --preset dispatches a one-off existing preset",
  "del.fromFreshConflict": "--from and --fresh cannot be combined",
  "del.fromFreshHint":
    "--from names the commit to continue from; --fresh starts the round from the base",
  "del.levelForbidden":
    "--level release-audit назначает только конвейер выкладки",
  "del.levelForbiddenHint":
    "раздавай уровни исполнения и ревью из политики",
  "del.levelNote":
    "review → {mapped} по сложности исполнения {level}",
  "del.unknownLevel": "level \"{level}\" is not in the policy",
  "del.unknownLevelHint": "levels: {levels}",
  "del.unknownPreset": "preset \"{preset}\": {error}",
  "del.presetNoProvider":
    "preset \"{preset}\" has no providerId in bb tasks preset show",
  "del.routeHeld": "provider quota group \"{group}\" is on hold",
  "del.routeHeldHint":
    "wait for the hold to expire or pick a preset on another provider",
  "del.limitActive": "active delegations {count}/{max}",
  "del.limitActiveHint":
    "wait for an active delegation to finish or raise limits.maxActive",
  "del.limitActiveProject": "проект {project}: активных раздач {count}/{max}",
  "del.limitLevel": "active \"{level}\" delegations {count}/{max}",
  "del.limitLevelProject": "проект {project}: активных раздач уровня \"{level}\" {count}/{max}",
  "del.repoProjectUnresolved":
    "не удалось определить проект bb репозитория ({why}; проект раздачи: {delegation})",
  "del.taskDelegated": "task {taskKey} already has an active executor",
  "del.taskDelegatedHint":
    "use `bb orchestrator status` / `bb orchestrator cancel` first",
  "del.holdReason": "маршрут недоступен: {text}",
  "del.routeHeldNote":
    "{text} — маршрут {route} отмечен недоступным на 15 минут",
  "devin.presetContract":
    "пресет {preset}: для acp-devin нужны modelId swe-2-1-medium с reasoningLevel max, swe-2-flash-medium с reasoningLevel medium или modelId claude-opus-5-5-medium с reasoningLevel high, xhigh или max, в пресете: {modelId}/{reasoningLevel}",
  "devin.helperPresetUnreadable":
    "пресет {preset}: не удалось прочитать пресет помощника ({error}), провайдер и модель не проверены — помощник не запущен",
  "devin.emptyResponse": "пустой ответ",
  "del.dispatchRefused": "раздача на {route} отклонена: {detail}",
  "del.dispatchUnknown": "результат раздачи неизвестен ({detail})",
  "del.dispatchUnclean":
    "dispatch did not answer cleanly: exit {code}",
  "del.dispatchUnknownHint":
    "the delegation stays `dispatching`; the reconcile pass will link the thread or remove the record",
  "del.ownSpawnUnavailable": "свой запуск недоступен: {error}",
  "del.noThreadId":
    "delegation {id} has no thread_id for the setup steps",
  "del.leftDispatching":
    "delegation left 'dispatching' before step 6 (now '{status}')",
  "del.dispatchAfterSpawn": "dispatch failed after spawn: {error}",
  "del.comment":
    "Раздано: {note}, маршрут {route}, пресет {preset}, тред {threadId}",
  "del.levelWord": "уровень {level}",
  "del.spawnRefused": "spawn refused{code}: {reason}",
  "del.spawnNoId": "threads.spawn returned no thread id",
  "wt.spawnNoThread": "threads.spawn не вернул id треда",
  "wt.spawnNoThreadHint": "тред координатора не был создан",
  "wt.spawnNoEnv":
    "threads.spawn создал тред {threadId} без environmentId, а getThread недоступен",
  "wt.spawnNoEnvHint":
    "тред координатора остановлен и заархивирован; повтори запуск с поддержкой ожидания среды",
  "wt.baseMissing": "worktree create: нет sha базы для проекта {project}",
  "wt.baseMissingHint":
    "worktree create: укажи --target <ветка> или опубликуй существующий origin/<ветка>",
  "wt.spawnMissing": "worktree create: seam spawn обязателен для проекта {project}",
  "wt.envGone":
    "окружение координатора треда {threadId} ({envId}) исчезло до завершения provisioning",
  "wt.envGoneHint": "создай координаторский worktree заново",
  "wt.provisioningTimeout":
    "окружение координатора {envId} треда {threadId} не стало ready вовремя",
  "wt.provisioningTimeoutHint": "окружение координатора не подготовилось вовремя",
  "del.baseUnchecked": "база не проверена: {reason}",
  "del.baseSkip.no-cmd": "нет запускателя команд",
  "del.baseSkip.remote-host": "целевая машина — не эта",
  "del.baseSkip.project-list": "bb project list не прочитался",
  "del.baseSkip.no-local-path":
    "у проекта нет источника local_path на целевой машине",
  // §20.1 п.5 (r34.4): route-level capacity — queued, then the chain
  // moves on.
  "del.routeBusy": "{route} занят — в очереди, итог придёт строкой",
  "del.routeBusyExhausted":
    "маршрут «{route}» оставался занят дольше лимита ожидания — управление передано следующему маршруту",
  "del.routeSkipped": "пропущен {route}: {reason}",

  // ── release.ts ──────────────────────────────────────────────────────
  "rel.gitFailed": "git {cmd} failed (exit {code}): {out}",
  "rel.noOutput": "вывода не было",
  "rel.settingsUnknown":
    "проект настройки не определён ({why}); проект делегирования {delegation}",
  "rel.settingsUnknownHint":
    "привяжите bb-проект к репозиторию копии (§6) и повторите",
  "rel.worktreeListFailed": "git worktree list завершился с кодом {code}",
  "rel.projectListFailed": "bb project list завершился с кодом {code}",
  "rel.projectListJson": "bb project list вернул JSON неожиданной формы",
  "rel.realpathFailed": "realpath основного каталога копии не удался",
  "rel.repoRootUnconfirmed":
    "рабочий корень репозитория копии не подтверждён ({path}); выкладка отклонена",
  "rel.remoteUrlFailed": "git remote get-url завершился с кодом {code}",
  "rel.settingsAmbiguous":
    "репозиторий копии совпадает с несколькими bb-проектами ({list}), " +
    "проект делегирования {delegation} не среди них",
  "rel.settingsAmbiguousHint":
    "оставьте один bb-проект на этот репозиторий (§6) и повторите",
  "rel.settingsNoMatch": "ни один bb-проект не совпал с репозиторием копии",
  "rel.missingNoDone": "нет делегирования в статусе done",
  "rel.noCode": "release {key}: задача без кода: вливать нечего",
  "rel.missingNoSha":
    "итог делегирования без зафиксированного sha — ревью не привязать",
  "rel.missingNoReview":
    "нет ревью аудиторского уровня на публикуемый итог {sha7}",
  "rel.missingReviewStatus":
    "ревью на {sha7} (уровень {level}) в статусе {status}",
  "rel.verdictMissing":
    "вердикт ревью не найден ни в комментариях, ни в итоге треда",
  "rel.verdictNotOk": "последнее ревью — вердикт не «OK» (§16.7 JSON)",
  "rel.acceptFailed": "release {key}: приёмка не пройдена — {missing}",
  "rel.dirty":
    "в рабочей копии есть незакоммиченные изменения — release отклонён",
  "rel.dirtyHint": "закоммить или убрать изменения и повторить",
  "rel.syncCommitsExtra":
    "release {taskKey}: во время sync на ветку {branch} легли коммиты " +
    "сверх проверенной вершины {sha7}: {list}",
  "rel.syncCommitsHead":
    "release {taskKey}: во время sync на ветку {branch} легли коммиты " +
    "сверх проверенной вершины {sha7} (вершина {head})",
  "rel.syncCommitsHint":
    "ревью покрывает вершину на момент гейта — повторите release, когда " +
    "исполнитель остановлен",
  "rel.stopHint": "повторите release, когда исполнитель остановлен",
  "rel.checksCommitsHint":
    "ревью покрывает вершину после sync — повторите release, когда " +
    "исполнитель остановлен",
  "rel.branchPushed": "ветка {branch} уже запушена — sync=rebase запрещён",
  "rel.branchPushedHint":
    'переведите проект на sync="merge" или заведите новую ветку',
  "rel.rebaseConflict": "rebase на {target}: конфликт — сведи вручную",
  "rel.rebaseForeign":
    "release {taskKey}: после rebase на ветке {branch} коммиты вне " +
    "проверенного диапазона: {list}",
  "rel.mergeConflict": "merge {target}: конфликт — сведи вручную",
  // §57.4 п.3 (r34.89, PLUG-607)
  "rel.mergeConflictFiles": "вне шапки документа: {files}",
  "rel.headerMergeFailed": "шапку свести не удалось: {reason}",
  "rel.headerMergeCommitFailed": "коммит сведённой шапки отклонён: {out}",
  "rel.headerMergeCommitDiffers": "в коммите не то содержимое, что сведено",
  // §57.3, §57.5 (r34.89, PLUG-607)
  "hdr.body-conflict": "конфликт в теле документа",
  "hdr.no-header-conflict": "в шапке конфликта нет",
  "hdr.date-format": "дата не в виде ГГГГ-ММ-ДД",
  "hdr.revision-format": "номер ревизии не разобран",
  "hdr.revision-parts": "в номерах ревизии разное число частей",
  "hdr.quotes": "кавычки значения `revision:` различаются",
  "hdr.line-endings": "переводы строк различаются",
  "hdr.not-single-insert": "одна из сторон переписала или удалила часть прежней записи",
  "hdr.different-places": "записи добавлены в разные места строки",
  "hdr.revision-mismatch": "номера ревизии в строках шапки расходятся",
  "hdr.self-check": "итог не прошёл сверку документа",
  "hdr.too-large": "файл слишком большой",
  "hdr.not-text": "файл не текстовый",
  "hdr.too-many-conflicts": "слишком много конфликтов",
  "hdr.git-error": "сбой git",
  "hdr.writeFailed": "не удалось записать файлы или добавить их в индекс",
  "hdr.refusedHint": "файлы не изменены; остановись и спроси координатора",
  "hdr.noCopy": "у треда нет рабочей копии",
  "hdr.otherHost": "рабочая копия на другом хосте",
  "hdr.copyLocked": "рабочая копия занята замком плагина",
  "hdr.noMerge": "незаконченного слияния нет",
  "hdr.octopus": "вливается не один коммит",
  "hdr.notTarget": "вливается не основная ветка (origin/{target})",
  "hdr.edited": "файл уже правили: {path}",
  "hdr.notDocument": "не документ .md",
  "hdr.missingVersion": "нет одной из трёх версий файла или это не обычный файл",
  "hdr.bodyLeft": "остались конфликты тела: {n}",
  "rel.checksCommitsDuring":
    "release {taskKey}: во время проверок на ветку {branch} легли " +
    "коммиты сверх проверенной вершины: {list}",
  "rel.checksCommitsAfter":
    "release {taskKey}: после проверок на ветку {branch} легли " +
    "коммиты сверх проверенной вершины: {list}",
  "rel.trailerForeign":
    "release {taskKey}: во время записи трейлера на ветку {branch} " +
    "легли чужие коммиты (вершина {head})",
  "rel.checkFailed":
    "проверка проекта упала: {check} (exit {code})",
  "rel.checkTimeout":
    "проверка «{command}» не уложилась в {min} мин — процессы проверки остановлены",
  "rel.checksFailedNotice": "{taskKey}: выкладка остановлена на проверках проекта: {error}. Исправь и запусти `bb orchestrator release {taskKey}` заново.",
  "rel.checksNiceInvalid": "Ожидается целое число от 0 до 19. Используется 10.",
  "rel.checksQueueBusy":
    "очередь проверок занята другой выкладкой: проверка «{command}» не дождалась замка проверок за {sec} с — повторите release",
  "rel.poolQueueWait":
    "ожидание свободного слота пула воркеров (глубина очереди {depth}, бюджет {sec} с)",
  "rel.procLeftoverWarn":
    "проверка «{command}» оставила процессы ({count}) — остановлены",
  "rel.checkStdout":
    "stdout (последние {lines} строк):\n{tail}",
  "rel.checkStderr":
    "stderr (последние {lines} строк):\n{tail}",
  "rel.docsTrailerCommit": "release: документы не требуются",
  "rel.adrTrailerCommit": "release: ADR не требуется",
  "rel.verdictUnparsableProblem":
    "ответ проверяющего агента не парсится как строгий JSON",
  "rel.verdictUnparsableFix": "перезапустить аудит или проверить вручную",
  "rel.hookMissingWrappers": "нет обёрток: {missing}",
  "rel.hookStale":
    "установленные общие хуки устарели или неполные ({problems})",
  "rel.hookStaleHint":
    "переустановите хуки: node {installPath} --hooks-dir {hooksDir}",
  "rel.disabled": "настройка release не задана",
  "rel.disabledHint":
    "задайте `bb plugin config orchestrator set release '<json>'` (§6)",
  "rel.cfgInvalid": "release config: {detail}",
  "rel.cfgInvalidHint":
    "исправьте настройку `release` и выполните `bb plugin reload orchestrator`",
  "rel.auditLevelMissing": 'уровень "{level}" не задан в политике',
  "rel.auditLevelMissingHint":
    "добавьте уровень release-audit с цепочкой маршрутов в policy (§3)",
  "rel.inProgress": "по задаче {taskKey} уже идёт выкладка",
  "rel.mergedNoBranch":
    "делегирование помечено merged, но ветка merged_into не записана",
  "rel.mergedNoCopy":
    "итог влит в копию координатора, но у вызывающего треда нет рабочей копии",
  "rel.noExecThread":
    "у делегирования нет треда исполнителя — рабочая копия не найдена",
  "rel.noCopy":
    "у исполнителя нет рабочей копии (environmentPath/environmentBranchName пусты)",
  "rel.execTurn":
    "release {taskKey}: у треда исполнителя идёт ход — его новые коммиты " +
    "не покрыты ревью итога",
  "rel.execTurnHint": "дождитесь завершения хода исполнителя и повторите",
  "rel.excluded":
    "проект настройки {project} исключён из release (excluded: true); " +
    "проект делегирования {delegation}",
  "rel.requireNote":
    "release {taskKey}: нужна заметка: --kb <заметка> или --no-kb <причина>",
  // §2 шаг 0.1 (r11.4): немедленный отказ до платного аудита — CLI
  // печатает его как `release-refused: unmerged-ui: …`.
  "rel.unmergedUi":
    "unmerged-ui: задача {key} с изменениями UI ({files}) ещё не влита; " +
    "выкладка текущей ветки сбросит рабочий интерфейс на {target} и " +
    "сотрёт её компоненты. Влей коммит задачи {key} или укажи " +
    "--force-drop-unmerged <причина>",
  "rel.copyBusy": "в копии координатора незавершённая операция ({ops})",
  "rel.copyBusyHint":
    "завершите или отмените её (git merge|cherry-pick|revert|rebase --abort) и повторите",
  "rel.copyDirty": "копия координатора грязная (незакоммиченные правки)",
  "rel.copyDirtyHint": "закоммить или уберите изменения и повторите",
  "rel.detached": "копия координатора на отсоединённом HEAD — ветки нет",
  "rel.detachedHint": "перейдите на ветку (git switch <branch>) и повторите",
  "rel.copyNotRestored":
    "копия координатора не вернулась в исходное состояние: {error}",
  "rel.copyNotRestoredHint":
    "копия {repo} — разберите вручную, там могло остаться незавершённое слияние",
  "rel.resultMissing":
    "release {taskKey}: итог делегирования {sha7} отсутствует в копии {repo}",
  "rel.unreviewed":
    "release {taskKey}: ветка {branch} содержит коммиты сверх проверенного " +
    "итога {sha7}: {list}",
  "rel.unreviewedHint":
    "верните ветку к result_sha или раздайте ревью на новый итог",
  "rel.mergeCommitMissing":
    "release {taskKey}: коммит слияния {sha7} ({key}) отсутствует в копии {repo}",
  "rel.mergeCommitMissingHint":
    "восстановите коммит слияния или поправьте запись merge",
  "rel.foreignCommits":
    "release {taskKey}: в диапазоне {branch} коммиты без влитого " +
    "делегирования: {list}",
  "rel.foreignCommitsHint":
    "ревью всей вершины покрывает их: bb orchestrator delegate {taskKey} " +
    "--level <уровень аудита> --from {tip}",
  "rel.noMergedReview": "release {taskKey}: нет ревью на влитый итог {label}",
  "rel.mergedReviewHint":
    "раздайте ревью на влитый итог: bb orchestrator delegate {key} " +
    "--level <уровень аудита> --from {sha}",
  "rel.mergedReviewStatus":
    "release {taskKey}: ревью на {label} в статусе {status}",
  "rel.mergedReviewVerdict":
    "release {taskKey}: вердикт ревью на {label} {word}",
  "rel.verdictMissingWord": "не найден",
  "rel.verdictNotOkWord": "не «OK»",
  "rel.prevPublishedMissing":
    "release {taskKey}: прошлая опубликованная вершина {sha8} отсутствует " +
    "в копии {repo}",
  "rel.prevPublishedMissingHint":
    "новый заход продолжает от published_sha — повторите из копии, где " +
    "этот коммит есть",
  "rel.notFastForward":
    "ветка публикации не fast-forward от {sha8} — новый заход должен " +
    "продолжать от published_sha",
  "rel.scanBlockers":
    "release {taskKey}: машинный скан нашёл {n} блокирующих находок:\n{list}",
  "rel.commitIdentityHint":
    "сначала проверь, что git config репозитория совпадает с разрешённой подписью {expected} (при расхождении устрани его до раздачи); затем перенеси проверенное дерево новой раздачей (bb orchestrator delegate {taskKey} --level <уровень> --fresh в off/shadow; в strict — через owner-only dequeue + enqueue) без --author и Co-Authored-By (для внешнего PR добавь Closes #<N>), проведи review и повтори release — не проси владельца о ручном gh pr merge или правке releaseConfig",
  "rel.auditInstr":
    "Аудит релиза (шаг 5 конвейера). " +
    "Вход аудита — файл {packet}, прочитай его целиком. " +
    "Проверяемый диапазон: {base}..{sha}; проверяй коммит {sha} " +
    "в текущей копии репозитория. " +
    "Итог — ОДНО сообщение строгим JSON " +
    '{\"verdict\":\"APPROVE\"|\"REJECT\",\"findings\":[…]} без пояснений; ' +
    "находки — без значений секретов (маскируй).",
  "rel.auditInstrPublic":
    "Аудит релиза (шаг 5 конвейера). Прочитай пакет аудита ниже целиком. " +
    "Проверяемый диапазон: {base}..{sha}; проверяй коммит {sha} в текущей копии репозитория. " +
    "Итог — ОДНО сообщение строгим JSON " +
    '{"verdict":"APPROVE"|"REJECT","findings":[…]} без пояснений; ' +
    "находки — без значений секретов (маскируй).",
  "rel.stoppedBeforeAudit":
    "выкладка остановилась до раздачи аудита: шаг «{stage}», {duration}; {output}",
  "rel.stoppedBeforeAuditNotice":
    "выкладка {taskKey} остановлена до раздачи аудита на шаге «{stage}» ({duration}); {output} — повторите release",
  "rel.taskDelegated":
    "у задачи уже есть активная раздача #{id} ({level}, {status})",
  "rel.taskDelegatedHint":
    "дождитесь завершения раздачи или отмените её: bb orchestrator cancel {id}",
  "rel.outputLinePart": "последняя строка вывода: «{line}»",
  "rel.idleMin": "без движения {min} мин",
  "rel.idleMinNotice": "{min} мин без движения",
  "rel.restartInterrupted": "прервана перезапуском плагина",
  "rel.worktreeBusy": "рабочая копия {path} уже занята выкладкой {busyKey}",
  "rel.checksPending":
    "в {target} ещё завершаются проверки выкладки {taskKey}",
  "rel.prepareFloor":
    "timing.prepareMinutes ({prepare}) меньше checksMinutes ({checks}) + 5 — действует {effective}",
  "rel.stage.precheck": "проверки перед выкладкой",
  "rel.stage.sync": "сведение с {target}",
  "rel.stage.docsGate": "проверка принятых документов",
  "rel.stage.checks": "проверка проекта {detail}",
  "rel.stage.docsTrailer": "подпись Docs-not-needed",
  "rel.stage.scan": "машинный скан",
  "rel.stage.auditDispatch": "раздача аудита",
  "rel.stage.unknown": "неизвестен (выкладка до PLUG-443)",
  "rel.auditTimeout": "аудит не завершился за {min} мин",
  "rel.auditTimeoutNotice":
    "выкладка {taskKey} остановлена: аудит не завершился за {min} мин — " +
    "повторите release",
  "rel.auditLost": "запись аудита выкладки потеряна",
  "rel.auditLostNotice":
    "выкладка {taskKey} остановлена: запись аудита потеряна — повторите release",
  "rel.auditReissueLost": "перевыпуск аудита не состоялся",
  "rel.auditOutcome": "аудит завершился исходом {status}",
  "rel.auditOutcomeNotice":
    "выкладка {taskKey} остановлена: проверяющий агент завершился исходом " +
    "{status} — {why}",
  "rel.auditCancelled": "аудит отменён, выкладки нет",
  "rel.auditInputLost": "вход аудита утрачен (audit-input-lost)",
  "rel.auditDispatchFailed": "не удалось запустить аудит выкладки",
  "rel.auditUnreadable": "вердикт аудита не читается (review-verdict-unreadable)",
  "rel.auditFailClosedNotice":
    "выкладка {taskKey} отклонена fail-closed: {reason}",
  "rel.auditExhausted": "цепочка {level} исчерпана, выкладки нет",
  "rel.rejectReasonUnparsable": "ответ аудитора не парсится",
  "rel.rejectUnparsableSuffix": " (ответ не парсится)",
  "rel.rejectNotice": "аудит выкладки {taskKey}: REJECT{unp}\n{list}",
  "rel.noFindings": "- без находок в ответе",
  "rel.publishFailed": "выкладка {taskKey} упала на публикации: {error}",
  "rel.selfReloadManual": "\nперезагрузи orchestrator вручную: {error}",
  "rel.selfReloadUnconfirmed":
    "\nперезагрузи orchestrator вручную: автоматизация не подтверждена",
  "rel.prMerged": "PR влит {taskKey}: {url}{sha}",
  "rel.prMergedSha": " → {sha7}",
  "rel.prWatchImpossible": "слежение за PR {taskKey} невозможно: {error}",
  "rel.prClosed": "PR закрыт без влития {taskKey}: {url}",
  "rel.prStale": "PR висит {hours} ч {taskKey}: {url}",
  "rel.viewNoCmd": "command.view не задан",
  "rel.viewExit": "command.view завершился с кодом {code}: {tail}",
  "rel.viewNotJson": "command.view: ответ не JSON: {out}",
  "rel.viewBadState": "command.view: неожиданный state: {state}",
  "rel.viewNone": "провайдер сменился на none — слежение невозможно",
  "rel.ghViewNotJson": "gh pr view: ответ не JSON: {out}",
  "rel.ghViewBadState": "gh pr view: неожиданный state: {state}",
  "rel.prUnavailable": "провайдер PR недоступен: {why}",
  "rel.ghNotAuth": "gh нет или не авторизован (код {code}): {tail}",
  "rel.cmdNotSet": "command.{kind} не задан",
  "rel.cmdNotFound": "command.{kind}: исполняемый файл не найден: {file}",
  "rel.prCredUrl": "PR не открыт: URL с учётными данными",
  "rel.foreignPr":
    "PR {url} у ветки {branch} создан не этим release (Источник: {src}) — " +
    "release в чужую ветку PR не пишет",
  "rel.noSrc": "нет",
  "rel.findExit": "провайдер PR (find) завершился с кодом {code}: {out}",
  "rel.viewErr": "провайдер PR (view): {error}",
  "rel.prCreateExit": "PR не открыт (код {code}): {out}",
  "rel.prNoOutput": "PR не открыт: {out}",
  "rel.prNoOutputWord": "нет вывода",
  "rel.published": "выложено {taskKey}: {sha7} в {branch}; задача done",
  // §2 п.0.2 (r11.9): результат уже на origin/<target> — upstream-выкладка.
  "rel.publishedUpstream":
    "выложено {taskKey}: уже в {branch} ({sha7}); задача done",
  "rel.upstreamCommitMissing":
    "upstream-commit-missing: отмеченный коммит {sha7} не найден на origin/{target} — выкладка отклонена, задача не закрыта",
  "rel.upstreamNoRepo":
    "no-repo: локальный репозиторий проекта {project} не найден для upstream-выкладки",
  "rel.branchPublished":
    "ветка опубликована {taskKey}: {branch}; PR открой вручную",
  "rel.prCreated": "PR открыт {taskKey}: —; слежу до влития",
  "rel.prLine": "{word} {taskKey}: {url}; слежу до влития",
  "rel.prUpdated": "PR обновлён",
  "rel.prOpened": "PR открыт",
  "rel.kbNote": "KB-заметка: {note}",
  "rel.kbNone": "KB не требуется: {reason}",
  "rel.postCheck": "пост-проверка: {msg}",
  "rel.cleanupBlocked": "{taskKey}: уборка копий пропущена: {reason}",
  "rel.cleanupFailed": "{taskKey}: уборка копий не удалась: {error}",
  "rel.cleanupInterrupted": "прервана {n} раза",
  "rel.cleanupKept": "{taskKey}: после уборки осталось {n}: {list}",
  "rel.cleanupKeptMore": " и ещё {n}",
  "rel.postCheckFail": "пост-проверка не удалась: {error}",
  "rel.selfReloadOk": "; перезагружено: orchestrator",
  "rel.selfReloadFail":
    "; orchestrator после перезагрузки не поднялся / копия на {last}, " +
    "ожидался {expected}",
  "rel.selfReloadDeferred":
    "; orchestrator перезагрузится сам, когда закончатся: {blockers}",
  "rel.selfReloadRetry":
    "; orchestrator пока не перезагружен (попытка {attempt} из 3) — повторит сам",
  "rel.selfReloadLate": "{taskKey}: отложенная перезагрузка orchestrator",
  "rel.selfReloadStillWaiting":
    "{taskKey}: orchestrator не перезагружен уже {min} мин — ждёт: {blockers}. Перезагрузится сам, когда они закончатся; делать ничего не нужно",
  "rel.selfReloadDown":
    "orchestrator не отвечает 3 мин после перезагрузки; итоги выкладок придут, когда он поднимется",
  "rel.pluginReloading":
    "orchestrator перезагружается после выкладки — повтори через минуту",
  "rel.pluginDisposed":
    "orchestrator перезапускается — операция прервана, повтори через минуту",
  "rel.fetchFailed": "fetch не удался — {error}",
  "rel.landedOutside": "в {branch} легли коммиты вне release: {list}",
  "rel.notAncestor":
    "выложенный {sha8} не предок {target} (remote head {head})",
  "rel.remoteMismatch":
    "удалённая ветка {remote} указывает на {sha8}, выкладывали {sha82}",
  "rel.prNotFound": "PR ветки {branch} → {target} не найден",
  "rel.rescanNoBase":
    "скан пропущен, нет базы удалённого диапазона (первая выкладка в " +
    "новую ветку)",
  "rel.rescanEmpty": "скан пропущен, удалённый диапазон пуст",
  "rel.rescanFound":
    "повторный скан удалённого диапазона нашёл находки:\n{list}",
  "rel.rescanFailed": "повторный скан не удался: {error}",
  "packet.title": "# Аудит выкладки",
  "packet.task": "- Задача: {taskKey} — {title}",
  "packet.repo": "- Репозиторий (рабочая копия с итогом задачи): {repo}",
  "packet.branch": "- Ветка: {branch} → {action} в {target}",
  "packet.range": "- Диапазон: {base}..{head}",
  "packet.visibility": "- Видимость репозитория: {status} (источник: {source}); leaks.machine={machine}, leaks.bbIds={bbIds}",
  "packet.visibilityPublic": "публичный",
  "packet.visibilityPrivate": "подтверждённо приватный",
  "packet.noDocs": "- --no-docs: {text}",
  "packet.adrIndexOutdated":
    "ADR check: изменены файлы в docs/adr/, но индекс docs/adr/README.md или docs/adr/decision-tree.md не затронут — проверь актуальность индекса.",
  "packet.adrOptOut": "ADR opt-out (--no-adr): {reason}",
  "packet.adrMissing":
    "ADR check (ВНИМАНИЕ): изменены исходники при наличии каталога docs/adr/, но ни один ADR не добавлен/обновлён и не передан --no-adr. Если менялись архитектурные инварианты, контракты, изоляция или платформенные API — верни REJECT (category: docs). Также сверь числовые счётчики файлов/сюитов в затронутых спеках.",
  "packet.kb": "- --kb: {text}",
  "packet.noKb": "- --no-kb: {text}",
  "packet.forceDropUnmerged":
    "- --force-drop-unmerged: {reason} — сброшены незамерженные " +
    "UI-фичи: {tasks}",
  "packet.commits": "## Коммиты",
  "packet.docs": "## Связанные документы для проверки актуальности",
  "packet.noMap":
    "- карты нет: проверяй все документы репозитория (docs/, README*, ADR)",
  "packet.noDocsTouched": "- затронутых документов по карте нет",
  "packet.findings": "## Находки машинного скана (шаг 4)",
  "packet.none": "- нет",
  "packet.diff": "## Дифф выкладки",
  "pp.cmdOk": "{name}: ok",
  "pp.cmdNoCheckout": "{name}: нет checkout",
  "pp.cmdSkipped": "{name}: пропущена — {tail}",
  "pp.cmdTimeout": "{name}: таймаут",
  "pp.cmdInterrupted": "{name}: прервана перезапуском",
  "pp.cmdFailed": "{name}: упала (код {code}){tail}",
  "pp.noCheckout": "нет checkout",
  "pp.copyUpdated": "копия обновлена",
  "pp.copyNotUpdated": "копия не обновлена",
  "pp.skipWhen": "нет изменений по when",
  "pp.stoppedBy": "не прошла {name}",
  "pp.notWaited": "не дождались {waiting}",
  "pp.waitLock": "замка копии",
  "pp.waitQueue": "очереди команд",
  "pp.waitFinish": "завершения шагов",
  "pp.noProject": "проект настройки не определён",
  "pp.otherRepo": "другой репозиторий — не обновлена",
  "pp.wrongBranch": "копия не на {branch} — не обновлена",
  "pp.fetchFailed": "fetch не удался: {err}",
  "pp.ffFailed": "ff не прошёл ({err})",
  // §22.3: понятные причины по порядку проверок копии (сырой вывод git —
  // только в журнал).
  "pp.copyWrongState":
    "копия на {where} — новая версия не загружена; " +
    "переключи копию на {target}",
  "pp.detached": "отдельном коммите",
  "pp.copyDiverged":
    "в копии {n} локальных коммитов не в {target} — " +
    "новая версия не загружена",
  "pp.copyDirty":
    "в копии незакоммиченные правки ({n} файлов) — " +
    "новая версия не загружена",
  "pp.copyUpdateFailed":
    "копию обновить не удалось — новая версия не загружена; " +
    "подробности в журнале плагина",
  // §22.4: хвост строки итога — у перезагруженных плагинов с интерфейсом.
  "pp.reloadPage":
    "обнови страницу BB, чтобы увидеть новую версию: {list}",
  "pp.reloadDisabled": "перезагрузка плагинов выключена",
  "pp.depsChanged":
    "{id}: изменены зависимости — переустанови их и перезагрузи вручную",
  "pp.registryUnread":
    "{id}: реестр провайдеров не прочитан — перезагрузи вручную",
  "pp.turnsRunning": "{id}: идут ходы — перезагрузи позже",
  "pp.reloadFailed": "{id}: перезагрузка не удалась: {err}",
  "pp.reloaded": "перезагружено: {list}",
  "pp.skipped": "пропущено: {list}",
  "pp.noChanges": "плагины не менялись",
  "store.busyTarget":
    "в цель {target} уже идёт выкладка {busyKey} — одна выкладка в цель за раз",

  // ── server.ts / hooks ───────────────────────────────────────────────
  "hook.expired":
    "push отклонён: маркер release истёк — повторите `bb orchestrator release`",
  "hook.wrongBranch":
    "push отклонён: маркер release выписан на другую ветку " +
    "({remote} ≠ ветка маркера)",
  "hook.wrongCommit":
    "push отклонён: маркер release выписан на другой коммит ({sha})",
  "hook.noToken":
    "push отклонён: выкладка только через `bb orchestrator release` " +
    "(нет одноразового маркера)",
  // §22.1: тексты общего хука `pre-commit` — формат находки и названия
  // типов («<файл>:<строка> — <тип>: <фрагмент>»).
  "hookPc.finding": "{file}:{line} — {type}: {text}",
  "hookPc.findingWarn": "{file}:{line} — {type}: {text} (предупреждение)",
  "hookPc.typeMachine": "путь машины",
  "hookPc.typeThreadId": "id треда",
  "hookPc.typeEmail": "почта",
  "hookPc.typeSecret": "секрет",
  "hookPc.targetBranch": "в целевую ветку не коммитят, работай в копии задачи",
  "hookPc.projectsRegistryMissing": "реестр проектов не найден — запрет целевой ветки только по слепку настроек; запусти bb orchestrator hooks install",
  "hookPc.coordinatorNoCode": "координатор код не пишет: delegate",
  "hookPc.coordinatorMixed": "координатор код не пишет: delegate (пути вне docs: {paths})",
  "hookPc.helperNoCommit": "помощник не коммитит, итог — текстом вызвавшему",
  "hookPc.foreignCopy": "коммит вне копии задачи",
  "hookPc.architectNoCode": "архитектор код не коммитит, итог сдаётся текстом",
  "hookPc.specNoCode": "исполнитель спеки не коммитит код (кодовые пути: {paths})",
  "hookPc.dbUnavailable": "база плагина недоступна ({error}) — проверена только целевая ветка",
  "hookPc.attributesUnsafe": "недопустимый .gitattributes:\n{list}",
  "hookPc.attributesHide": "атрибут git скрывает содержимое от скана:\n{list}",
  "hookPc.patchHidden": "патч скрывает текстовое содержимое (проверка полноты): {paths}",
  "hookPc.patchFailed": "не удалось построить или разобрать staged-патч ({error})",
  "hookPc.patchTooLarge":
    "staged-патч превышает 128 МиБ — разбейте коммит на несколько меньших (массовые перемещения — частями по каталогам)",
  "status.moreErrs": " (+{n} ещё)",
  "status.fixSetting": "исправьте `{name}`",
  "status.reloadHint": " — затем `bb plugin reload orchestrator`",
  "status.settingsPending": "Неподтверждённые изменения настроек: {n} ({names}) — решение в окне настроек плагина",
  "status.execChanged": "изменённые исполняемые настройки: {names}",
  "status.noIdentity":
    "предупреждение: автор коммитов не задан (release.commitIdentity) — " +
    "подписи коммитов скан не блокирует",
  "status.noDelegations": "нет делегирований",
  "status.notifyMuted":
    " (уведомления заглушены, ждут восстановления auto)",
  "status.coordCancel": " (отменено координатором)",
  "status.releaseCleanup":
    "{taskKey} выложена, идёт уборка копий {done} из {total}",
  "status.releaseCleanupQueued": "{taskKey} выложена, уборка копий в очереди",
  "status.releaseCleanupRetry":
    "{taskKey} выложена, повтор уборки копий через {min} мин",
  "status.selfReloadWaiting":
    "orchestrator ждёт перезагрузки {min} мин: {blockers}",
  "cli.reminder": "Ответ исполнителя придёт сообщением — закончи ход.",
  "cli.noCodeDescribe":
    "Пометить делегирование «задача без кода» (§4.1 r28): исполнитель " +
    "не должен коммитить, сторож коммитов не ждёт",
  "cli.releaseUsage":
    "bb orchestrator release <KEY> [--no-docs <причина>] " +
    "[--no-adr <причина>] " +
    "[--kb <заметка>|--no-kb <причина>] " +
    "[--force-drop-unmerged <причина>] [--json]",
  "cli.releaseUsageShort":
    "bb orchestrator release <KEY> [--no-docs <причина>] " +
    "[--no-adr <причина>] " +
    "[--kb <заметка>|--no-kb <причина>] [--force-drop-unmerged <причина>]",
  "cli.kbConflict": "--kb и --no-kb несовместимы",
  "cli.releaseStarted":
    "release {taskKey}: аудит запущен (release #{id}, тред {thread}; " +
    "проект настройки {settings}, проект делегирования {delegation})",
  "cli.scanWarnings": "\nпредупреждения скана:\n{list}",
  "cli.releaseDoneUpstream":
    "release {taskKey}: уже в upstream — выкладка завершена (release #{id}); задача done\n",
  "cli.releaseReminder":
    "\nитог придёт сообщением [orchestrator] — закончи ход.\n",
  "cli.delegated":
    "раздано {taskKey}: уровень={level} маршрут={route} тред={thread} " +
    "(делегирование #{id})",
  "cli.note": "note: {note}",
  "cli.setupErrors": "setup errors: {list}",
  "cli.cancelled": "делегирование #{id} отменено",
  "cli.cancelledQueued": "делегирование #{id} отменено (снято с очереди)",
  "cli.noDelegation": "нет делегирования {ref}",
  "cli.noDelegationHint": "смотрите `bb orchestrator status`",
  "cli.policyEmpty": "(policy пуста)",
  "cli.policyValid": "policy корректна",
  "cli.unknownPolicySub": 'неизвестная подкоманда policy "{sub}" (show|validate)',
  "cli.cannotGenerate":
    "не собрать правило раздачи без корректной политики",
  "cli.cannotGenerateHint":
    "настройте её через навык `{skill}` (§2.1), затем " +
    "`bb orchestrator policy validate`",
  "cli.noCallerThread":
    "release работает только из треда bb (BB_THREAD_ID отсутствует)",
  "cli.delegateUsage":
    "usage: bb orchestrator delegate <KEY> [--level <level>] [--role <pack-id>] " +
    "[--route <м>|--preset <п>] [--instructions <т>] " +
    "[--from <sha|branch>] [--attach <п>]… [--privacy normal|strict] [--fresh] [--no-code]",

  // ── policy.ts parse errors ──────────────────────────────────────────
  "pol.coordFailoverPublic": "провайдер {provider} — public: автоперевод координатора на public-провайдера запрещён",
  "pol.coordPresetMissing":
    'coordinator-preset-missing: пресет "{preset}" не найден в bb tasks preset list',
  "pol.coordPresetPublic":
    'провайдер {provider} пресета "{preset}" — public: координатор на public-провайдере запрещён',
  "pol.coordFailoverUnknownKey": "неизвестное поле автоперевода координатора",
  "pol.coordFailoverChain": "нужен массив из {min}–8 кандидатов",
  "pol.coordFailoverProvider": "нужно имя провайдера без пробелов",
  "pol.coordFailoverEffort": "неподдерживаемое значение effort для handoff",
  "pol.coordFailoverDuplicate": "повтор пары провайдер и модель",
  "pol.coordFailoverLimit": "нужно целое число от 1 до {max}",
  "wd.coordFailoverInstructions": "Продолжай в роли {role}. Сейчас только приём дел: прочитай хендофф и ответь одной короткой строкой. Не раздавай, не вливай и не выкладывай: дела перейдут к тебе после этого хода, об этом придёт сообщение. У провайдера {provider} закончилась квота: {error}. Незавершённых делегирований: {delegations}. Незавершённых выкладок: {releases}. Задачи: {tasks}. Проверь файл хендоффа исходного треда{path}. Полный протокол находится в приложенном документе передачи.",
  "wd.coordFailoverReady": "Перевод координатора завершён, дела теперь у тебя: раздач — {delegations}, выкладок — {releases}. Продолжай по хендоффу.",
  "wd.coordFailoverBlocked": "Автоперевод координатора заблокирован",
  "wd.coordFailoverBlockedBody": "У провайдера {provider} закончилась квота. Автоперевод не завершён ({reason}).",
  "wd.coordFailoverChildrenLeft": "У исходного треда остались живые дочерние треды; роль снята, исходный тред оставлен открытым.",
  "rebind.summary": "Передана незавершённая работа от {from}: раздач {delegations}, выкладок {releases}, помощников {helpers}, задач в очереди {tasks} (задачи: {keys}).",
  "rebind.fromFallback": "прежнего координатора",
  "rebind.summaryNoProject": "Из них без проекта: {n}.",
  "status.orphanHeader": "Работа ждёт нового координатора:",
  "status.orphanLine": "{who}{archived}: задачи {keys}; раздач {delegations}, выкладок {releases}, помощников {helpers}, задач в очереди {tasks}",
  "orphan.push": "Работа ждёт нового координатора",
  "orphan.deletedThread": "удалённый тред",
  "orphan.untitledThread": "тред без заголовка",
  "orphan.archived": " (в архиве)",
  "orphan.moreKeys": " и ещё {n}",
  "orphan.pushBody": "{who}: {counts}. Скажите нужному координатору: продолжи за {threadId}.",
  "orphan.pushKeys": " Задачи: {keys}",
  "orphan.pushDelegations": "раздач {n}",
  "orphan.pushReleases": "выкладок {n}",
  "orphan.pushHelpers": "помощников {n}",
  "orphan.pushTasks": "в очереди {n}",
  // §60 (PLUG-565): explicit takeover.
  "status.orphanOwnerHint": "скажите нужному координатору: продолжи за {threadId} („{title}“); команда — bb orchestrator takeover {threadId}",
  "status.orphanAgentNote": "передача — только по прямому слову владельца",
  "cli.helpTakeoverS": "принять дела другого координатора по слову владельца",
  "takeover.usage": "использование: bb orchestrator takeover <старый тред> [--stop-old] [--dry-run] [--json] — из треда преемника",
  "takeover.counts": "раздач {delegations}, выкладок {releases}, помощников {helpers}, задач в очереди {tasks}",
  "takeover.summary": "Дела «{title}» теперь у тебя: {counts}.",
  "takeover.summaryAgain": "Дела «{title}» уже у тебя, перенесено ещё: {n} ({counts}).",
  "takeover.summaryDryRun": "Проба, ничего не изменено. От «{title}» перейдёт: {counts}.",
  "takeover.projectLine": "  {project}: {counts}; задачи {keys}",
  "takeover.noProject": "без проекта",
  "takeover.skippedClosed": "Хвосты закрытых задач оставлены: {n}.",
  "takeover.trackerUnknown": "Ждут ответа трекера: {n} — приедут сами.",
  "takeover.retryCancelled": "Автоповтор старого треда отменён.",
  "takeover.stoppedNote": "Старый тред остановлен.",
  "takeover.stopAskedNote": "Остановка старого треда уже запрошена.",
  "takeover.queuedDeletedNote": "Из очереди старого треда удалено сообщений: {n} — спроси владельца, что в них было.",
  "takeover.retryCancelledNote": "Автоповтор старого треда отменён: старый тред сам уже не продолжит — разбуди его сообщением или повтори takeover.",
  "takeover.copyLine": "Ветка старого {branch}: коммитов не в origin/{target} — {commits}, незакоммиченные правки — {dirty}. Рабочая копия не переносится, влей сам.",
  "takeover.notChecked": "не проверено",
  "takeover.dirty": "есть",
  "takeover.clean": "нет",
  "takeover.waitLine": "{task} ждала человека: {reason}. Отметка погасла; нужна — поставь свою: bb orchestrator wait {task} --reason <текст>.",
  "takeover.heldResults": "Придержанные итоги придут сами, по одному.",
  "takeover.nothing": "Передавать нечего: у «{title}» нет ни роли, ни незавершённых дел.",
  "takeover.nothingYours": "Дела «{title}» уже у тебя, перенесено ещё: 0.",
  "takeover.handedTo": "Дела раньше ушли к «{title}».",
  "takeover.handedByFailover": "Дела раньше ушли к «{title}» автопереводом.",
  "takeover.handedUnknown": "Кому ушла работа, не записано.",
  "takeover.pushTitle": "Координатор принял дела другого",
  "takeover.push": "«{to}» забрал дела у «{from}»: строк {rows}, задачи {keys}.{stopped} Если это ошибка — верните роль старому треду и скажите ему „продолжи за {toThreadId}“.",
  "takeover.pushStopped": " Старый тред остановлен.",
  "takeover.retryHint": "можно вызвать ещё раз",
  "takeover.refuse.no-caller": "takeover вызывают из треда преемника: тред вызова неизвестен",
  "takeover.refuse.self": "старый тред и преемник — один и тот же тред",
  "takeover.refuse.caller-executor": "этот тред — исполнитель, дела координатора он не принимает",
  "takeover.refuse.caller-helper": "этот тред — помощник, дела координатора он не принимает",
  "takeover.refuse.caller-not-orchestrator": "у этого треда нет роли оркестратора: роль ставит владелец в окне треда, сам агент её не ставит",
  "takeover.refuse.caller-not-root": "дела принимает только корневой тред, этот — дочерний",
  "takeover.refuse.caller-hidden": "дела принимает только видимый тред, этот скрыт",
  "takeover.refuse.caller-inactive": "дела принимает только живой тред, этот в архиве или удалён",
  "takeover.refuse.old-executor": "старый тред — исполнитель, а не координатор",
  "takeover.refuse.old-helper": "старый тред — помощник, а не координатор",
  "takeover.refuse.not-coordinator": "старый тред координатором не был, передавать нечего",
  "takeover.refuse.already-taken": "дела уже у другого живого оркестратора — «{holder}»; забирать нужно у него",
  "takeover.refuse.owner-word-missing": "владелец не назвал тебе этот тред: попроси владельца написать тебе, за кем продолжить, упомянув тред или его id",
  "takeover.refuse.old-running": "старый тред ещё работает: у него ход, сообщения в очереди или новый автоповтор",
  "takeover.refuse.failover-detected": "у старого треда кончилась квота, и его автоперевод уже готовится",
  "takeover.refuse.failover-handing-off": "у старого треда уже идёт bb handoff: дождись его конца и забирай у преемника",
  "takeover.refuse.failover-busy": "сейчас работает проход автоперевода старого треда",
  "takeover.refuse.send-inflight": "начатая отправка старому треду не завершилась за 30 секунд",
  "takeover.refuse.retry-cancel-failed": "автоповтор старого треда не отменён",
  "takeover.refuse.stop-failed": "остановка старого треда не подтверждена",
  "takeover.refuse.read-failed": "BB не ответил на чтение, ничего не перенесено",
  "pol.empty":
    "политика не задана — настройте через навык `orchestrator-setup-ru`",
  "pol.badJson": "невалидный JSON: {error}",
  "pol.notObject": "политика должна быть JSON-объектом",
  "pol.version": "version must be 1",
  "pol.routesReq": "нужен объект описаний маршрутов",
  "pol.routeObject": "маршрут должен быть объектом",
  "pol.presetReq": "нужно непустое имя пресета",
  "pol.providerReq": "нужен непустой id провайдера",
  "pol.nonEmptyString": "должна быть непустая строка",
  "pol.stringArray": "должен быть массив непустых строк",
  "pol.maxPatterns": "не больше 20 шаблонов",
  "pol.seconds30600": "должно быть число 30–600",
  "pol.numGe30": "должно быть число ≥ 30",
  "pol.numGe60": "должно быть число ≥ 60",
  "pol.levelsReq": "нужен объект описаний уровней",
  "pol.levelObject": "уровень должен быть объектом",
  "pol.isString": "должна быть строка",
  "pol.releaseAuditAutoFallbackRequired": "true required",
  "pol.isBool": "должен быть boolean",
  "pol.roleEnum": 'должно быть "auditor", "researcher", "architect" или "executor"',
  "pol.rolePackId": "rolePack должен быть голым id пакета (^[a-z][a-z0-9-]{1,47}$), без pack:",
  "pol.rolePackReleaseAudit": "role-level-mismatch: уровень release-audit не принимает rolePack — аудит выкладки всегда выполняет встроенный release-auditor",
  "rp.newDescription": "Черновик пакета роли {id} ({archetype}); отредактируйте перед использованием",
  "rp.newBody": "Вы — пакет роли {id} архетипа {archetype}. Опишите здесь точные обязанности, границы, критерии качества и формат отчёта. Не выходите за задачу и не меняйте файлы вне разрешённой области.",
  "cli.rolePresetLine": "{id} — {name}",
  "cli.roleListLine": "{id} {scope} rev {rev}{inactive}",
  "cli.roleInactive": " (inactive)",
  "cli.roleShow": "{id} ({scope}) rev {rev}\n{description}",
  "cli.roleNew": "{id}: {dir}",
  "cli.roleValidate": "{id}: {sha}",
  "cli.roleInstallLine": "{id} rev {rev}{reused}",
  "cli.roleReused": " (reused)",
  "cli.roleExport": "{id} rev {rev}: {dir}",
  "cli.roleRemove": "{id} ({scope}): inactive",
  "cli.roleInvalidPreset": "повреждённый пресет",
  "del.rolePackNoGit": "Роль без git: не коммить, не сливать и не перематывать ветку, включая `git merge --ff-only` и `git pull`; любое движение ветки отклоняет раунд",
  "del.rolePackLine": "пакет роли: `{id}`@`{rev}` (`{extends}`)",
  "tp.unavailableCommand":
    "трекер не ответил, проект задачи {task} не определён (попыток: {attempts}, {seconds} с); команда не выполнена",
  "tp.unavailableCommandHint": "повтори ту же команду через минуту",
  "tp.moved":
    "проект задачи {task} в записях исправлен: {from} → {to} (по трекеру); перенесено раздач: {n}, принятие спеки: {contract}",
  "tp.movedContract":
    "если принятой редакции нет в репозитории проекта, нужен новый `spec_review`",
  "tp.yes": "да",
  "tp.no": "нет",
  "tp.waiting":
    "трекер не отвечает {minutes} мин, проект задачи {task} не определён; раздача #{id} ждёт и продолжится сама; отменить — `bb orchestrator cancel {id}`",
  "tp.changed":
    "проект задачи {task} изменился, пока раздача готовилась: {from} → {to}; раздача не записана",
  "tp.changedHint": "повтори ту же команду",
  "tp.notFoundWatchdog":
    "задачи {task} нет в трекере; раздача закрыта, автоматического повтора не будет",
  "tp.notFoundWatchdogHint":
    "проверь ключ; если задачу удалили, повторять `delegate` не нужно",
  "tool.delRole": "пакет роли (`pack:<id>` или `<id>`); встроенную роль задаёт уровень",
  "tool.delRoleAdvert": "Пакет роли. Доступно:\n{list}",
  "tool.delRoleAdvertMore": "ещё {count} — `bb orchestrator role list`",
  // §20.2 (r34.4): устаревшие поля маршрута — предупреждения, не ошибки.
  "pol.toolsDeprecated":
    "route-tools-deprecated: поле tools устарело и удалено в r34.4 " +
    "(PLUG-316) — маршрут выполняется как стандартный агент с инструментами",
  "pol.packetFieldsDeprecated":
    "route-packet-fields-deprecated: maxPromptBytes/splitPackets " +
    "устарели и удалены в r34.4 (PLUG-316)",
  "pol.aliasObject": "должен быть объект алиас → каноническое имя",
  "pol.aliasString": "алиас и цель должны быть непустыми строками",
  "pol.aliasCycle": "цикл алиасов: {chain}",
  "pol.chainReq": "нужен непустой массив имён маршрутов",
  "pol.routeNameStr": "имя маршрута должно быть непустой строкой",
  "pol.routeUndeclared": 'маршрут "{route}" не объявлен в routes',
  "pol.reviewByLevelObject":
    "должен быть объект уровень → уровень ревью",
  "pol.levelUndeclared": 'уровень "{level}" не объявлен в levels',
  "pol.levelNotExecutor":
    'уровень "{level}" без роли "executor"',
  "pol.levelName": "должно быть именем уровня",
  "pol.levelNotAuditor": 'уровень "{level}" без роли "auditor"',
  "pol.projectUnknownKey": 'неизвестный ключ "{key}" в слое проекта',
  "pol.projectQuotaShared":
    "квоты провайдеров и глобальные маршруты общие на инстанс и не переопределяются по проекту",
  "pol.projectPublicEgress":
    "publicEgress задаётся только в глобальной политике, не в слое проекта (§64.2)",
  "pol.publicEgressObject": "publicEgress должен быть объектом",
  "pol.publicEgressGatewaysMax": "в publicEgress.gateways допускается не больше 32 шлюзов",
  "pol.publicEgressPort": "publicEgress.port должен быть целым числом 1024–65535",
  "pol.publicEgressUnknownKey": 'неизвестный ключ "{key}" в publicEgress',
  "pol.projectNullNotAllowed": "null допускается только для удаления маршрута в policy.routes",
  "pol.projectLimitAboveGlobal":
    "предел проекта ({value}) выше глобального ({global}); действует глобальный потолок",
  "pol.isObject": "должен быть объект",
  "pol.intGe0": "должно быть целое ≥ 0",
  "pol.intGe1": "должно быть целое ≥ 1",
  "pol.perLevelObject": "должен быть объект уровень → предел",
  "pol.capOverMax": "должно быть ≤ limits.maxActive ({max})",
  "pol.byProviderObject":
    "должен быть объект id провайдера → секунды",
  "pol.timingObjectIgnored":
    "должен быть объект значений сроков — игнорируется",
  "pol.outOfBoundsDefault":
    "вне пределов {min}..{max} — берётся умолчание",
  "pol.maxReviewRoundsInvalid":
    "maxReviewRounds должен быть целым числом от 1 до 20; действует значение по умолчанию 6",
  "pol.numGe300": "должно быть число ≥ 300",
  "pol.presetNotFound":
    'пресет "{preset}" не найден в bb tasks preset list',
  "pol.presetNoWorktree":
    'пресет "{preset}" не создаёт рабочую копию ' +
    "(environmentKind={kind}); уровню \"{level}\" исполнителю " +
    "нужна своя копия",

  // ── release-config.ts parse errors ──────────────────────────────────
  "rc.targetObject": "должен быть объект {action, branch}",
  "rc.actionEnum": 'должно быть "push" или "pr"',
  "rc.branchReq": "нужно непустое имя ветки",
  "rc.isObject": "должен быть объект",
  "rc.syncEnum": 'должно быть "merge" или "rebase"',
  "rc.checksArray": "должен быть массив непустых команд",
  "rc.commandNonEmpty": "должна быть непустая команда",
  "rc.isBool": "должен быть boolean",
  "rc.docsMapObject":
    "должен быть объект префикс пути → пути документов",
  "rc.docsMapPrefixes":
    "префиксы путей должны быть непустыми строками",
  "rc.docsArray":
    "должен быть массив непустых путей документов",
  "rc.leaksObject":
    "должен быть объект {machine, bbIds, trailers, allow}",
  "rc.leaksEnum": 'должно быть "block" или "warn"',
  "rc.pathsArray": "должен быть массив непустых путей",
  "rc.commitIdentity":
    'должно быть "repo" или подпись "Name <email>"',
  "rc.stringArray": "должен быть массив непустых строк",
  "rc.trailerName":
    'должно быть известным именем трейлера ("Co-Authored-By", ' +
    '"Signed-off-by", "Generated with", "Generated-by"), ' +
    'опционально ": <префикс значения>"',
  "rc.providerType": 'type должен быть "github", "command" или "none"',
  "rc.argvArray":
    "должен быть непустой массив argv из строк",
  "rc.requiredForCommand": 'обязательно для type "command"',
  "rc.ignoredForType": 'игнорируется — type "{type}"',
  "rc.templateString": "должен быть строкой-шаблоном",
  "rc.timingObject": "должен быть объект значений сроков",
  "rc.outOfBoundsDefault":
    "вне пределов {min}..{max} — берётся умолчание",
  "rc.ppObject":
    "должен быть объект {checkout?, branch?, reloadPlugins?, " +
    "on?, commands?}",
  "rc.checkoutPath": "должен быть непустой путь чекаута",
  "rc.branchNonEmpty": "должно быть непустое имя ветки",
  "rc.onEnum": 'должно быть "published" или "merged"',
  "rc.commandsArray": "должен быть массив объектов команд",
  "rc.commandObject": "должен быть объект {name, run|command, …}",
  "rc.commandNameReq": "нужно непустое имя команды",
  "rc.dupCommand": 'дубль имени команды "{name}" — пропущена',
  "rc.runReq":
    "нужен массив argv `run` (или строка `command`)",
  "rc.cwdPath": "должен быть непустой путь или `checkout`",
  "rc.timeoutBounds": "вне пределов 5..3600 — игнорируется",
  "rc.whenArray":
    "должен быть массив непустых glob-шаблонов",
  "rc.ppNeedsSomething":
    "нужен хотя бы checkout или одна команда",
  "rc.badJson": "невалидный JSON: {error}",
  "rc.notObject": "настройка release должна быть JSON-объектом",
  "rc.projectsObject":
    "должен быть объект переопределений по bb-проектам",
  "rc.projectIds": "id проектов должны быть непустыми строками",
  "rc.mergedOnPush":
    '"merged" для push-цели читается как "published"',
  "rc.mergedNever":
    '"merged" никогда не сработает — prProvider "none"',
  "rc.missingCheckout":
    '"{name}" требует отсутствующий checkout — отчитает "нет checkout"',

  // ── tool descriptions / CLI help ────────────────────────────────────
  "tool.delegate":
    "Раздать bb-задачу на тред исполнителя по политике маршрутизации " +
    "(spec: docs/specs/orchestrator.md)",
  "tool.delTaskKey": "Ключ задачи, например PLUG-129",
  "tool.delLevel": "Имя уровня из политики маршрутизации",
  "tool.delRoute":
    "Любой маршрут из политики (не только из цепочки уровня); " +
    "по умолчанию — первый доступный",
  "tool.delPreset":
    "Разовое: существующий пресет `bb tasks` вне политики. " +
    "Несовместимо с `route`",
  "tool.delInstructions": "Дополнительные инструкции только этой раздачи",
  "tool.delFrom":
    "Продолжить заход с явного sha или ветки (§6 --from)",
  "tool.delFresh":
    "Начать заход без продолжения прошлого итога (§6 --fresh)",
  "tool.delAttach":
    "Пути файлов из репозитория — списком в инструкции задачи (§20.1 п.4)",
  "tool.delKind": "Тип раздачи, например 'spec_review' (§31.9)",
  "tool.delPrivacy": "Приватность задачи: normal (по умолчанию) или strict — strict только на доверенные маршруты (§33.0, Zero-Leak §5.2)",
  "tool.delBaseSha": "Явный базовый SHA диапазона ревью спецификации (§31.9)",
  "tool.delHeadSha": "Явный головной SHA диапазона ревью спецификации (§31.9)",
  "tool.status":
    "Список делегирований и счётчики этого координатора " +
    "(активные против лимитов политики).",
  "tool.statusAll": "Включить делегирования всех координаторов",
  "tool.cancel":
    "Отменить делегирование: остановить тред исполнителя и пометить " +
    "запись отменённой. Принимает id делегирования или id треда.",
  "tool.cancelTarget":
    "Id делегирования (число) или id треда исполнителя (thr_…)",
  "cli.helpSummary":
    "Раздача bb-задач на треды исполнителей по политике маршрутизации " +
    "(spec: docs/specs/orchestrator.md)",
  "cli.helpDelegateS": "Раздать задачу исполнителю по политике",
  "cli.helpStatusS": "Делегирования и счётчики",
  "cli.helpShowS": "Одно делегирование по id или id треда",
  "cli.helpCancelS":
    "Остановить исполнителя и пометить делегирование отменённым",
  "cli.helpMergeS":
    "Влить итог завершённого захода в рабочую копию координатора (§14)",
  "cli.helpResolveHeaderS":
    "свести шапку документов (updated:, revision:) при незаконченном вливании основной ветки",
  "cli.resolveHeaderNoThread":
    "resolve-header работает только из треда bb (BB_THREAD_ID отсутствует)",
  "cli.resolveHeaderResolved": "сведено: {path} r{from} -> r{to}",
  "cli.resolveHeaderPartial": "шапка сведена, остальное вручную: {path} ({reason})",
  "cli.resolveHeaderRemaining": "осталось: {path} ({reason})",
  "cli.resolveHeaderNone": "конфликтов нет",
  "cli.helpPolicyS": "Показать или проверить заданную политику",
  "cli.helpProjectConfigS": "Показать, проверить или изменить попроектные переопределения",
  "cli.helpInstructionsS":
    "Напечатать сгенерированное правило раздачи (§3)",
  "cli.helpHoldsS": "Живые удержания квоты: список и снятие раньше срока",
  "cli.holdLine": "{group}: {kind} до {until}, проба {probe} — {reason}",
  "cli.holdsNone": "удержаний квоты нет",
  "cli.holdNotFound": "живого удержания квоты у «{group}» нет",
  "cli.holdCleared": "удержание квоты «{group}» снято",
  "cli.helpWaitS": "Отметка «ждём человека»: напоминания по задаче молчат",
  "cli.waitUsage": "нужны ключ задачи и ровно одно из двух: --reason <одна строка, 1–{max} символов> или --clear",
  "cli.waitNoDelegation": "у задачи {task} нет раздач — напоминать не о чем",
  "cli.waitNotCoordinator": "тред {thread} не ведёт задачу {task}",
  "cli.waitNotCoordinatorHint": "отметку ставит и снимает действующий координатор задачи",
  "cli.waitGraph": "задачу {task} ведёт граф — отметка на неё не действует",
  "cli.waitActive": "по задаче {task} идёт раздача #{id} ({status}) — ждать человека рано",
  "cli.waitActiveHint": "дождись её итога или отмени: bb orchestrator cancel {id}",
  "cli.waitSet": "{task}: напоминания молчат, ждём человека — {reason}",
  "cli.waitCleared": "{task}: отметка «ждём человека» снята",
  "cli.waitLine": "{task}: ждёт человека с {since}: {reason}",
  "cli.helpReconcileS":
    "Принудительный проход сверки (стадия сторожа)",
  "cli.helpReleaseS":
    "Детерминированный конвейер выкладки " +
    "(spec orchestrator-release §2)",
  "cli.helpBootstrapS":
    "Опубликовать стартовую ветку в пустой origin (через токен release)",
  "cli.bootstrapUsage":
    "bb orchestrator bootstrap [--from <sha|ветка>] [--empty-root] [--dry-run] [--resume] [--json]",
  "remoteEmpty.message":
    "remote-empty: удалённый репозиторий origin не содержит ни одной ветки",
  "remoteEmpty.hint":
    "сначала выполни проверку: bb orchestrator bootstrap --dry-run, затем bb orchestrator bootstrap",
  "bootstrap.noCopy": "у треда координатора нет рабочей копии git",
  "bootstrap.hooksMissing":
    "общие хуки pre-push/pre-commit не установлены или отключены для этой копии",
  "bootstrap.hooksMissingHint": "установите общие хуки: bb orchestrator hooks install",
  "bootstrap.remoteMissing": "удалённый репозиторий origin не настроен",
  "bootstrap.remoteUnreachable":
    "не удалось проверить origin — удалённый репозиторий недоступен",
  "bootstrap.remoteNotEmpty":
    "удалённый репозиторий origin уже содержит ветки",
  "bootstrap.remoteNotEmptyHint":
    "репозиторий уже запущен — используйте обычный порядок через bb orchestrator release",
  "bootstrap.remoteNotEmptyResumeHint":
    "ветка {branch} уже есть на origin, но локальные ссылки не достроены — выполните: bb orchestrator bootstrap --resume",
  "bootstrap.inProgress":
    "выполняется другой bootstrap для этого репозитория — дождитесь завершения",
  "bootstrap.authorUnknown":
    "в конфиге git не заданы user.name и/или user.email — подпись корневого коммита невозможна",
  "bootstrap.invalidFrom": "коммит для --from не найден: {ref}",
  "bootstrap.badArgs": "неверная комбинация флагов bootstrap: {detail}",
  "bootstrap.contentRejected":
    "стартовая история содержит недопустимые элементы ({reason}): {detail}",
  "bootstrap.tooLong":
    "история слишком длинна ({commits} коммитов, максимум 200; окно проверки: {window})",
  "bootstrap.hintFrom":
    "опубликуй чистое начало: bb orchestrator bootstrap --from {sha} (остальные коммиты — обычным порядком через задачу и release)",
  "bootstrap.hintEmptyRoot":
    "опубликуй пустой корень: bb orchestrator bootstrap --empty-root; затем перенеси локальные коммиты: git rebase --onto origin/{branch} --root {localBranch}",
  "bootstrap.hintEmptyRootNoLocal":
    "опубликуй пустой корень: bb orchestrator bootstrap --empty-root",
  "bootstrap.verifyFailed":
    "push прошёл, но удалённая ветка refs/heads/{branch} не подтверждена проверкой ls-remote",
  "bootstrap.verifyFailedHint":
    "проверь связь с origin и повтори: bb orchestrator bootstrap (без флагов)",
  "bootstrap.syncIncomplete":
    "опубликовано в origin/{branch}, но локальная сверка ссылок не завершена",
  "bootstrap.syncIncompleteHint":
    "дострой локальные ссылки: bb orchestrator bootstrap --resume (или: git fetch origin {branch} && git remote set-head origin {branch})",
  "bootstrap.resumeEmptyHint":
    "на origin нет ветки назначения — запусти обычный bb orchestrator bootstrap",
  "bootstrap.done":
    "опубликовано: ветка {branch} ({sha}, коммитов: {commits}, файлов: {files}); видимость: {visibility} ({source}, forcedBlock={forcedBlock})\nтеперь обычный порядок: delegate … --level spec",
  "bootstrap.dryRunDone":
    "dry-run OK: ветка {branch} ({action}, коммитов: {commits}, файлов: {files}); видимость: {visibility} ({source}, forcedBlock={forcedBlock})",
  "bootstrap.resumed":
    "достроено: origin/{branch} и origin/HEAD выставлены на {sha}; теперь обычный порядок через release",
  "bootstrap.resumedAlready":
    "уже достроено: origin/{branch} и origin/HEAD уже указывают на {sha}",
  "bootstrap.localDiverged":
    "локальная ветка {branch} расходится с origin/{branch} и оставлена без изменений",
  "bootstrap.emptyRootLocalKept":
    "локальная ветка {branch} не изменена; при необходимости перенеси её коммиты через git rebase --onto origin/{branch} --root {branch}",
  "cli.helpHooksDirS":
    "Каталог общего pre-push хука и маркеров push",
  "cli.helpJanitorS":
    "Уборщик: чистка слитых копий, веток, тредов и разбор спасений (§15, §54)",

  "tool.delegateInstr":
    "Используй orchestrator_delegate вместо ручных `bb tasks dispatch` " +
    "+ `bb thread update`. Ответ исполнителя придёт сообщением — " +
    "закончи ход после раздачи.",
  "wd.stalled": "исполнитель завис",
  "wd.unavailable": "маршрут недоступен",
  "wd.unavailableDetail": "маршрут недоступен ({detail})",
  "wd.failed": "исполнитель завершился с ошибкой",
  "wd.failedDetail": "исполнитель завершился с ошибкой ({detail})",
  "wd.quota": "квота исполнителя исчерпана",
  "wd.quotaDetail": "квота исполнителя исчерпана ({detail})",
  "wd.stopNotConfirmed": "stop not confirmed: {cancelled}",
  "wd.cancelRetryFailed": "{outcome}: задача {task}, маршрут {route} — не удалось отменить автоповтор исполнителя ({cancelled}), перевыпуска нет, сверка повторит",
  "wd.reissueConflict": "{outcome}: задача {task}, маршрут {route} — перевыпуск за координатором: у задачи уже есть активное делегирование",
  "wd.reissued": "{outcome}: задача {task}, маршрут {route} → перевыпущено на {next}, новый тред {thread}",
  "wd.reissueRefused": "{outcome}: задача {task}, перевыпуск потерян — раздача на {next} отклонена ({error})",
  "wd.reissueFailed": "{outcome}: задача {task}, перевыпуск на {next} не удался: {error}",
  "wd.noAutoFallback": "autoFallback выключен",
  "wd.rowGone": "запись уже ушла из исхода",
  "wd.noRoute": "нет доступного маршрута в цепочке",
  "wd.reissueCoordinator": "{outcome}: задача {task}, маршрут {route} — перевыпуск за координатором ({reason})",
  "wd.stopFailed": "{outcome}: задача {task}, маршрут {route}, тред {thread} — не удалось остановить исполнителя, перевыпуск отложен, сверка повторит",
  "wd.interruptedAgain": "повторное прерывание хода ({reason})",
  "wd.resumeInterrupt": "ход прерван ({reason}), продолжай задачу",
  "wd.resumed": "ход исполнителя прерван ({reason}): задача {task}, маршрут {route}, тред {thread} — послал продолжение (resume #{n})",
  "wd.unavailableReason": "маршрут недоступен: {detail}",
  "wd.failedReport": "исполнитель завершился с ошибкой: задача {task}, маршрут {route}, тред {thread} — {error}",
  "wd.cancelledComment": "делегирование отменено: {reason} (задача {task}, маршрут {route}, тред {thread})",
  "wd.erroredAgain": "повторный обрыв хода ошибкой: {text}",
  "wd.resumeErrored": "ход оборвался ошибкой: {text}. Продолжай задачу",
  "wd.resumedErrored": "ход исполнителя оборвался ошибкой: задача {task}, маршрут {route}, тред {thread} — послал продолжение (resume #{n}). Ошибка: {text}",
  "wd.licenseRefusal": "провайдер отказал по лицензии (#3501)",
  "wd.resultBaseMissing": "итог не содержит базу {base7}, ветка на {sha7}; подробности — в комментарии задачи",
  "wd.resultBaseMissingComment": "Итог захода не принят: в ветке исполнителя нет базы раздачи.\n\n- Маршрут: {route}\n- Ветка: {branch}\n- Вершина: {sha}\n- База: {base}\n- Незакоммиченные правки: {dirty}\n\nОтвет исполнителя:\n\n{answer}",
  "wd.resultBaseDirtyYes": "есть",
  "wd.resultBaseDirtyNo": "нет",
  "wd.resultBaseNoAnswer": "без ответа",
  "wd.resultBaseUnknown": "не удалось проверить, содержит ли итог базу {base}: git не ответил или ссылка не разрешилась; итог не записан",
  "wd.noEnv": "среда исполнителя не найдена",
  "wd.wrongBranch": "ветка {branch} вместо {expected} (ушёл в чужую ветку)",
  "wd.noCodeCommits": "задача без кода, но есть коммиты: {n}",
  "wd.noCommits": "коммитов нет",
  "wd.prefinishNudge": "Ход закончен, но итог захода не готов: {problems}. Закоммить работу в своей ветке под автором из конфига репозитория (без `--no-verify`, `--author`, `Co-Authored-By`) и закончи ход отчётом. Если коммитить нечего или ты ждёшь ответа координатора — начни строку отчёта с «Без коммита:» и причину. Напоминание {n} из {max}.",
  "wd.prefinishNudgedCoordinator": "{task}: исполнитель закончил ход, но {problems} — вернул его доделать коммит (до {max} напоминаний). Итог захода придёт отдельно, вливать и выкладывать пока нечего.",
  "wd.prefinishExhausted": "напоминаний исполнителю: {n}",
  "wd.noCodeNudge": "Ход закончен, но итогового отчёта нет. Если работа не доделана — продолжай в этом ходе: сам по себе таймер тебя не разбудит. Закончил — пришли полный отчёт, начав строкой «Итог без кода:». Нужен ответ координатора — начни строкой «Без коммита:». Напоминание {n} из {max}.",
  "wd.noCodeNudgedCoordinator": "{task}: исполнитель закончил ход без итогового отчёта — вернул его доделать (до {max} напоминаний). Раздача ещё идёт, итог придёт отдельно.",
  "wd.noFinalReport": "итогового отчёта нет",
  "wd.noCodeClosed": " — раздача закрыта окончательно, исполнитель больше не работает: новых сообщений и таймеров от него не будет, даже если в отчёте «жду» или «в работе». Следующий шаг за тобой.",
  "wd.dirtyCopy": "копия грязная (незакоммиченные правки)",
  "wd.revived": "{task}: исполнитель {thread} поднял новый ход после исхода «{status}» — {reason}: автоповтор отменён, тред {action}",
  "wd.stopped": "остановлен",
  "wd.stopping": "останавливаю",
  "wd.newerExists": "у задачи есть более новое делегирование",
  "wd.outcomeRecorded": "исход «{status}» уже зафиксирован",
  "wd.journalCheck": "проверка журнала координатора",
  "wd.copyDirty": "грязная",
  "wd.copyClean": "чистая",
  "wd.noReport": "исполнитель закончил без отчёта",
  "wd.resultLine": "[orchestrator] {task} ({level}, тред {thread}): {status}, ветка {branch}, коммит {sha}, копия {copy}",
  "wd.specNextImplement": "Следующий шаг: запусти реализацию — bb orchestrator delegate {key} --level {level} --from {headSha}",
  "wd.specNextAmend": "Следующий шаг: доработай спеку — bb orchestrator delegate {key} --level spec --from {headSha}; затем повтори ревью: bb orchestrator delegate {key} --level review --kind spec_review --base-sha {baseSha} --from <новый-SHA>",
  "wd.specNextStrictOk": "Следующий шаг (strict): run-queue переведёт задачу {key} дальше автоматически; проверь фактический узел: bb orchestrator status {key}",
  "wd.specNextStrictReturn": "Следующий шаг (strict): run-queue обработает вердикт и вернёт {key} в spec; проверь узел: bb orchestrator status {key} (пока задача feature остаётся в spec_review/running, допустим ручной возврат: bb orchestrator reject {key} --target spec --reason \"…\")",
  "wd.specNextStrictNeutral": "Следующий шаг (strict): run-queue обработает вердикт по правилам графа (при потолке кругов возможны автовозврат в spec/design или переход в blocked); проверь фактический узел: bb orchestrator status {key} (выход из blocked через resume — действие владельца)",
  "wd.specCodeViolation": "исполнитель спеки попытался сдать код: задача {task}, делегирование #{id}; кодовые файлы: {files}. Раздача отклонена, коммит не засчитан как спека — верни её в доработку документов",
  "wd.remotePullFailed": "удалённая вытяжка коммитов отклонена: задача {task}, делегирование #{id}; причина: {reason}. Канонический репозиторий не изменён",
  "wd.doubtSuffix": ", итог сомнителен: {doubt}",
  "wd.deliverResult": "доставка итога координатору",
  "wd.verdictNudgeRelease": "заверши вердиктом: дождись проверок в этом же ходе (не фоном) и закончи строкой JSON {\"verdict\":\"APPROVE\"|\"REJECT\",\"findings\":[…]}",
  "wd.verdictNudgeReview": "заверши вердиктом: дождись проверок в этом же ходе (не фоном) и закончи строкой JSON {\"verdict\":\"OK\"|\"CHANGES\",\"blockers\":N,\"target\":\"code\"|\"spec\"}",
  "wd.noVerdictReason": "аудит без вердикта",
  "wd.releaseRejectedText": "аудит выкладки {task} без вердикта — выкладка отклонена",
  "wd.reviewNoVerdict": "ревью {task} без вердикта: {thread}",
  "wd.reviewVerdictUnreadable": "{task}: не удалось прочитать вердикт ревьюера из-за устойчивого сбоя API треда или трекера",
  "wd.approvalWait": "исполнитель ждёт решения: задача {task}, маршрут {route}, тред {thread} — {interaction}. Реши: bb thread interactions approve|deny|grant|answer|respond {id} {thread}",
  "wd.threadArchived": "тред в архиве",
  "wd.threadDeleted": "тред удалён",
  "wd.threadNotFound": "тред не найден",
  "wd.interruptedCancel": "ход прерван (system/thread/interrupted)",
  "wd.resumeNoTurn": "продолжение не подняло новый ход",
  "wd.noFirstResponse": "нет первого ответа за {s}с",
  "wd.maxRunNotice": "делегирование #{id} дольше maxRunSeconds ({s}с): задача {task}, маршрут {route}, тред {thread} — не останавливаю",
  "wd.startNotice": "делегирование #{id}: исполнитель не начал ход за {s}с — задача {task}, маршрут {route}, тред {thread} — не останавливаю",
  "wd.idleNotice": "делегирование #{id}: нет событий ответа дольше {s}с — задача {task}, маршрут {route}, тред {thread} — не останавливаю",
  "wd.retryExhausted": "исчерпан предел повторов ({limit}): {action} по делегированию #{id} — последняя ошибка: {last}. Ручное решение: `bb orchestrator show {id}` и `bb orchestrator cancel {id}`, затем раздать заново",
  "wd.reissueDone": "перевыпуск завершён: задача {task}, маршрут {prev} → {route}, новый тред {thread}",
  "wd.finishReissue": "доведение перевыпуска",
  "wd.reissueDispatchLost": "перевыпуск потерян: задача {task}, маршрут {route} — раздача отклонена ({error})",
  "wd.dispatchNotConfirmed": "раздача не подтверждена: делегирование #{id} удалено (тред раздачи не найден)",
  "wd.attachVerify": "{task}: привязка исполнителя {thread} не подтверждена ({err}) — сверка повторяет",
  "wd.compactReminder": "[orchestrator] контекст был сжат — напоминание §3: раздача только через orchestrator_delegate; итоги исполнителей приходят сообщениями [orchestrator] — ждать в форграунде нельзя. Делегирования: {parts}. Хендофф: {handoff} — перечитай его, проверь файлы в $BB_THREAD_STORAGE, а если деталей не хватает — bb thread messages --self --limit 10.",
  "watchdog.coordinatorNudge": "Напоминание ({nudge}/{max}): координатор простаивает {idleMinutes} мин. Задачи, ожидающие внимания: {taskList}. Проверь состояние задач конвейера; если они уже закрыты или влиты внешним PR, ничего не делай — сверка снимет их сама (при squash/rebase: закрой задачу в трекере или выполни `bb orchestrator merge <KEY> --mark-merged`); если они требуют работы, продолжай конвейер. Шаг закончен, а задача открыта — запусти следующий шаг или закрой задачу. Ждёшь человека — `bb orchestrator wait <KEY> --reason <что ждёшь>`.",
  "watchdog.coordinatorEscalation": "Внимание: координатор @thread:{thread} не отвечает после {max} напоминаний (простой {idleMinutes} мин). Задачи, требующие внимания: {taskList}.",
  "watchdog.escalationTitle": "координатор не отвечает",
  "wd.none": "нет",
  "wd.executorStop": "остановка исполнителя",
  "mg.noCode": "задача без кода: вливать нечего",
  "mg.dirtyResult": "исполнитель не закоммитил: копия захода грязная",
  "mg.dirtyResultHint": "доработка — новым заходом: `bb orchestrator delegate <KEY> --level <уровень>`",
  "mg.alreadyMerged": "делегирование {id} уже влито в {into} ({sha})",
  "mg.fixDelegated": "по делегированию {id} уже раздан заход разбора конфликта",
  "mg.fixDelegatedHint": "дождитесь его done и влейте его итог: `bb orchestrator merge <id захода разбора>`",
  "mg.noUpstreamSeam": "нет канала проверки upstream для --mark-merged",
  "mg.noRepoPath": "локальный репозиторий проекта не найден для проверки upstream",
  "mg.noReleaseConfig": "конфигурация выкладки проекта release.json не найдена",
  "mg.settingsProjectUnknown": "проект настроек репозитория не определён (release-settings)",
  "mg.shaNotOnUpstream": "коммит {sha} не найден в origin/{target}",
  "mg.resultNotOnUpstream": "изменения коммита {sha} не найдены в origin/{target}",
  "mg.unrelatedSha": "коммит {sha} не содержит изменений исполнителя ({result}); проверь правильность SHA",
  "mg.notDoneInflight": "делегирование {id} ещё {status}, итога нет",
  "mg.notDoneFinished": "заход {id} завершился {status}, итога нет",
  "mg.prevResultHint": "прошлый итог — `bb orchestrator merge {id}`",
  "mg.notDoneHint": "merge works on finished rounds — see `bb orchestrator status`",
  "mg.notFoundMsg": "no mergeable delegation for \"{ref}\"",
  "mg.notFoundHint": "`bb orchestrator status` lists delegations; a task key resolves to its latest done delegation with a result",
  "mg.rowVanished": "делегирование {id} исчезло из хранилища",
  "mg.resultChanged": "итог делегирования {id} изменился: {fresh} ≠ записанного {sha}",
  "mg.resultChangedHint": "вливать нужно новый итог — повторите `bb orchestrator merge`",
  "mg.copyBusy": "в копии координатора незавершённая операция ({ops})",
  "mg.copyBusyHint": "завершите или отмените её (git merge|cherry-pick|revert|rebase --abort) и повторите",
  "mg.dirtyCoord": "копия координатора грязная (незакоммиченные правки)",
  "mg.dirtyCoordHint": "закоммить или уберите изменения и повторите",
  "mg.detached": "копия координатора на отсоединённом HEAD — ветки нет",
  "mg.detachedHint": "перейдите на ветку (git switch <branch>) и повторите",
  "mg.intoNotBranch": "ветка-приёмник {into} — не имя локальной ветки",
  "mg.protected": "вливание в защищённую ветку {into} запрещено",
  "mg.protectedHint": "в защищённые ветки код уходит только через `bb orchestrator release`",
  "mg.intoNotLocal": "ветка-приёмник {into} — не локальная ветка копии",
  "mg.resultMissing": "коммит итога {sha} отсутствует в репозитории копии координатора",
  "mg.resultMissingHint": "копия исполнителя и копия координатора должны быть worktree одного репозитория",
  "mg.dryRunGit": "merge --dry-run требует git ≥ 2.39 (merge-tree --write-tree)",
  "mg.foundVersion": ", найден {v}",
  "mg.versionUnread": " — `git --version` не прочитан",
  "mg.dryRunGitHint": "обновите git на машине копии",
  "mg.mergedComment": "Влито в {into} ({sha})",
  "mg.mergeHookFailed": "git merge не завершился без конфликтных файлов (отказ хука или таймаут, exit {code}): {detail}",
  "mg.notRestored": "копия координатора не вернулась в исходное состояние: {error}",
  "mg.manualFixHint": "копия {repo} — разберите вручную, там могло остаться незавершённое слияние",
  "mg.targetMoved": "целевая ветка {into} сдвинулась с {expected}",
  "mg.targetMovedHint": "повторите `bb orchestrator merge` — новая вершина цели будет проверена заново",
  "mg.headNotAttached": "влито в {into} ({sha}), но HEAD не удалось присоединить к {into} (ветка сдвинулась); копия осталась отсоединённой на {sha}",
  "mg.staleLock": "старая блокировка {path}: копия не возвращена к {target}: {error}",
  "mg.conflictManual": "{task}: вливание захода {round} в {into} — конфликт{files}. Разбор — вручную или новым заходом delegate (--from {sha})",
  "mg.conflictFiles": " ({files})",
  "mg.fixInstructions": "Влей {into}@{sha} в свою ветку: git merge -m \"merge {sha}\" {tip}; разреши конфликты по смыслу обеих сторон, прогони тесты, закоммить; в отчёте — какие файлы и как сведены",
  "mg.conflictFixDelegated": "{task}: вливание захода {round} в {into} — конфликт; раздан заход разбора #{id} (тред {thread})",
  "mg.conflictFixFailed": "{task}: вливание захода {round} в {into} — конфликт; автозаход разбора не раздался: {msg}",
  "mg.copyDirtyLines": "копия грязная: {lines}",
  "mg.readCopyFailed": "не удалось прочитать копию исполнителя: {error}",
  "mg.readHeadFailed": "не удалось прочитать HEAD копии исполнителя {path}: {detail}",
  "mg.staleResult": "итог захода устарел: HEAD копии исполнителя {head} ≠ записанного {sha}",
  "mg.staleResultHint": "исполнитель продолжил работу после done — дождитесь done нового захода или проверьте копию",
  "jn.attrSourceWarn": "orchestrator janitor: git < 2.40 — пометка «влито squash» недоступна (нужен --attr-source)",
  "jn.unsupportedGit": "git ≥ {maj}.{min} required (patch-id --verbatim, merge-tree --write-tree){found} — обновите git на этой машине",
  "jn.foundVersion": ", found {v}",
  "jn.versionFailed": " — `git --version` failed",
  "jn.newAbandonedCopies": "новых брошенных {n} копий: {list}",
  "jn.andMore": " и ещё {n}",
  "jn.abandonedBranches": "брошенных веток bb/ без копий: {n} — {names}",
  "jn.notify": "[orchestrator] уборщик: {parts} — разбор: bb orchestrator janitor report",
  "jn.reasonDeleted": "удалён",
  "jn.reasonArchived": "заархивирован",
  "jn.coordUnknown": "координатор неизвестен",
  "jn.coordDeleted": "координатор {id} удалён",
  "jn.lineNotDelivered": "строка координатору {id} не дошла",
  "jn.snapFailed": "снимок не удался",
  "jn.rescueNotDelivered": "{reason}{err} — {ref} {path}",
  "jn.failLine": "[orchestrator] тред {id} {reason} с несохранённой работой, снимок НЕ удался ({step}: {error}) — копия {path} уходит под уборку BB через ≤5 минут, проверь вручную",
  "jn.partialSuffix": " (снимок неполный — часть файлов не сохранилась)",
  "jn.rescueLine": "[orchestrator] исполнитель {id} {reason} с несохранённой работой{partial} — снимок: {ref}. Восстановление в новую копию: git -C {repo} worktree add {dir} {ref}^1 && git -C {dir} stash apply --index {ref}",
  "cli.cancelUsage": "usage: bb orchestrator cancel <delegationId|threadId>",
  "cli.mergeUsage": "usage: bb orchestrator merge <KEY|delegationId> [--into <ветка>] [--no-autofix] [--dry-run]",
  "cli.mergeNoThread": "merge works only from a bb thread (BB_THREAD_ID is absent)",
  "cli.mergeNoThreadHint": "run it inside a thread, or via the orchestrator_merge tool",
  "cli.mergeOut": "merge {task} r{round} → {into}: {verdict}",
  "cli.mergeDrySuffix": " (dry-run)",
  "cli.conflict": "конфликт ({files})",
  "cli.clean": "чисто",
  "cli.merged": "влито {sha}",
  "cli.fixDelegated": "конфликт, раздан заход разбора #{id} (тред {thread})",
  "cli.mergedUpstream": "отмечено влитым в upstream {into} ({sha})",
  "cli.conflictClean": "конфликт, копия чистая — разбор за координатором",
  "cli.gitTooOld": "git ≥ 2.39 required — обновите git на этой машине",
  "cli.squashSuspect": " — похоже, влито squash; проверьте и удалите вручную",
  "cli.contentOnTarget": " — содержимое совпадает с целью; проверьте и удалите вручную",
  "cli.notDelivered": " — координатору не дошло",
  "cli.ackedManually": " — закрыта вручную",
  "cli.rescuesNone": "записей спасения нет",
  "cli.rescueProtects": "держит",
  "cli.rescueReleased": "отпущена ({reason})",
  "cli.rescueNotFound": "записей спасения для треда {threadId} нет",
  "cli.rescueAcked": "закрыто записей: {acked} (треды: {threads})",
  "cli.rescueAckedReleased": "закрыто записей: {acked} (треды: {threads}; снята защита: {released})",
  "cli.rescueAckNone": "незакрытых записей для закрытия нет",
  "cli.unknownJanitorSub": "unknown janitor subcommand \"{sub}\" (run|report|rescues)",
  "cli.unknownSub": "unknown subcommand \"{cmd}\"",
  "cli.commandsHint": "commands: delegate, status, show, cancel, merge, helper, role, policy, instructions, reconcile, janitor",
  "cli.worktreeUsage":
    "usage: bb orchestrator worktree create [--project <id>] [--target <ветка>] [--json]",
  "cli.worktreeCreateOut":
    "координатор: тред {threadId} создан в ветке {branch} (env {envId}) по пути {path}",
  "cli.worktreeDisabled":
    "worktree create отключён: настройка coordinatorWorktrees не равна \"on\"",
  "cli.worktreeDisabledHint":
    "включи coordinatorWorktrees=on в настройках плагина (только владелец)",
  "cli.worktreeNoThread":
    "команда worktree create работает только из треда bb (BB_THREAD_ID отсутствует)",
  "cli.worktreeTargetInvalid":
    "worktree create: --target должен быть непустым именем ветки без ведущих тире",
  "cli.worktreeProjectInvalid":
    "worktree create: --project должен быть непустым id проекта без ведущих тире",
  "cli.worktreeNoProject":
    "worktree create: проект bb не определён; передай --project <id> или запусти команду из каталога проекта",
  "cli.worktreeRepoMismatch":
    "worktree create: корень репозитория текущей папки ({repoRoot}) не совпадает с локальным путём проекта {projectId} ({projectRepoRoot})",
  "cli.worktreeRepoMismatchHint":
    "запусти команду из каталога целевого проекта или передай корректный --project <id>",
  "cli.worktreeNoHost":
    "worktree create: локальный bb-хост не привязан к этой машине",
  "cli.helpWorktreeS":
    "Новый тред координатора в выделенной BB Worktree (§13.5)",
  "app.role": "Роль",
  "app.roleNone": "Без плагина",
  "app.roleOrchestrator": "Оркестратор",
  "app.roleExecutor": "Исполнитель",
  "app.roleAuditor": "Аудитор",
  "app.roleHelper": "Помощник",
  "app.roleResearcher": "Ресерчер",
  "app.roleArchitect": "Архитектор",
  "app.modeAuto": "Авто",
  "app.modeManual": "Сам",
  "app.approvalMode": "Режим одобрения",
  "app.approvalModeProject": "Режим одобрения проекта",
  "app.approvalModeTask": "Режим одобрения задачи {task}",
  "app.approve": "Одобрить",
  "app.reject": "Вернуть",
  "app.defer": "Отложить",
  "app.resume": "Возобновить",
  "app.dequeue": "Снять с очереди",
  "app.reason": "Причина",
  "app.target": "Цель",
  "app.gatePreCode": "Согласование спецификации и договора (pre_code)",
  "app.gatePreRelease": "Согласование результатов перед выкладкой (pre_release)",
  "role.body.orchestrator": "Ты — оркестратор: раздавай работу исполнителям, не делай сам.\n\n- Ставь задачи в bb tasks со спеками, раздавай через orchestrator_delegate (bb orchestrator delegate <KEY> --level <уровень>).\n- Уровень — по сложности; сомневаешься — бери выше.\n- После раздачи заканчивай ход: итог придёт как [bb system] … completed или [orchestrator]; в форграунде не жди.\n- Итог проверяй сам; ревью спек до раздачи и кода после — на уровне {review} (role auditor).\n- Сведение — bb orchestrator merge <KEY>; выкладка — только bb orchestrator release <KEY>.\n- Хендофф: веди HANDOFF.md ({handoff}) — цель, решения, ветки/SHA/задачи, в работе, дальше, ссылки на треды; обновляй после шагов, читай первым после перезапуска. Нет $BB_THREAD_STORAGE — ~/.cache/bb-handoff/<id треда>.md.\n- Доработку — новым delegate (--from <sha|ветка>, --fresh); чужую копию не открывай.\n- Не раздавай вручную (bb tasks dispatch, bb thread spawn); помощник без задачи — orchestrator_helper.\n- Нет внешних данных — сначала delegate --level research.\n- Архитектору — orchestrator_tell (bb orchestrator tell architect), не bb thread tell.",
  "role.body.executor": "Ты — исполнитель. Твоя роль — выполнить поставленную задачу самостоятельно.\n\n- Задачу делаешь ты: работу не перераздавай. Помощников — только инструментом orchestrator_helper (или `bb orchestrator helper`); голые `bb thread spawn`/`bb tasks dispatch` запрещены.\n- Делай строго по спеке задачи; расхождение со спекой — вопрос координатору, а не самодеятельность.\n- Правила работы с git — раздел «Работа с git» в инструкциях задачи.\n- Отчёт — по контракту из описания задачи.\n- Не коммить и не отчитывайся о готовности, пока твои помощники не вернули итог.\n- Хендофф: веди файл HANDOFF.md в хранилище своего треда ({handoff}) — цель, решения пользователя, что сделано (ветки, SHA, задачи), что в работе и что дальше. Обновляй после каждого значимого шага и до того, как контекст заполнится; после сжатия контекста или перезапуска первым делом прочитай его. Нет $BB_THREAD_STORAGE у провайдера — ~/.cache/bb-handoff/<id треда>.md, не в рабочей копии.",
  "role.body.auditor": "Ты — аудитор. Твоя роль — только читать и проверять, ничего не меняя.\n\n- Не правь файлы, не коммить, не запускай раздачу и субагентов.\n- Проверяй по контракту: документация проекта — источник истины, код сверяй с ней.\n- Формат находок: место (файл:строки) → проблема → исправление. Без находок — явный вердикт «замечаний нет».\n- Разделяй факты и оценки; сомнительное помечай, а не выдавай за факт.\n- Отчёт — список находок или «замечаний нет»; изменений в репозитории быть не должно.",
  // Примеры ниже экранированы (\u002f, \u0061): правила скана §4
  // (vless-uri, github-token) ловят голый литерал схемы/префикса в
  // исходнике — выкладка самого плагина падала на этой строке; в
  // рантайме текст прежний.
  "role.body.releaseAuditor": "Ты — проверяющий агент выкладки (release-auditor): только читаешь и проверяешь выпуск перед публикацией, ничего не меняя.\n\n- Не правь файлы, не коммить, не пушь, не запускай раздачу и субагентов.\n- Вход — файл из задачи: дифф, коммиты и их метаданные, связанные документы, находки машинного скана; в шапке — видимость репозитория (публичный / подтверждённо приватный) и уровни leaks.machine, leaks.bbIds.\n- Проверь два блока:\n  1. Документация и ADR: каждое изменение поведения кода отражено в связанных спеках, ADR и доках, нет противоречий «код ↔ спека»; при смене архитектуры, контрактов, границ процессов или платформенных API — новый/обновлённый ADR и индексы (docs/adr/README.md, decision-tree.md, если они есть), если нет обоснованного --no-adr/--no-docs или трейлеров Adr-not-needed/Docs-not-needed (обоснованность причины оцени); деревья каталогов и счётчики файлов/тестов совпадают с git ls-files; ревизии и даты обновлены. Калибровка проверки документации: проверяй фактическое смысловое соответствие поведения изменённого кода и спек из docsMap; НЕ выдавай REJECT из-за мелких сдвигов номеров строк в ссылках, стиля статусов в сводных планах (PLAN.md, INDEX.md) или старых расхождений в нетронутых частях документов.\n  2. Утечки. REJECT всегда: secrets (токены, ключи, пароли, .env, приватные VPN-конфиги и ссылки доступа VPN), identity (личная почта, неразрешённые авторы, чужие подписи и трейлеры ботов), docs, личные данные в semantic (имена людей, приватные переписки). REJECT только при «публичный» или block этой категории в шапке: machine (абсолютные пути, имена хостов, внутренние IP/порты без секретов), инфраструктурная часть semantic (своя инфраструктура и устройства без секретов — по leaks.machine), bbIds (thr_/proj_/env_/*.getbb.app в коде и документах; трейлер BB-Thread: в коммите разрешён). У подтверждённо приватного репозитория при warn это не причина для REJECT.\n- Значения секретов в находках маскируй до префикса (ghp_…***), иначе находка сама станет утечкой.\n- Итог — ОДНО сообщение строгим JSON без пояснений вокруг:\n  {\"verdict\":\"APPROVE\"|\"REJECT\",\"findings\":[{\"category\":\"docs|secrets|identity|machine|bbIds|semantic\",\"file\":\"<path>\",\"line\":<n>,\"problem\":\"<что>\",\"fix\":\"<как исправить>\"}]}\n  APPROVE — только когда нет находок, дающих REJECT. Любой другой формат будет засчитан как REJECT.",
  "role.mand.orchestrator": "- Выкладка в целевую ветку — ТОЛЬКО через bb orchestrator release <KEY> (исключение при пустом origin / remote-empty — bb orchestrator bootstrap): прямая отправка веток, gh pr create/merge и gh api …/pulls/…/merge запрещены; orchestrator_helper не заменяет bb tasks и delegate.\n- Машину вне рабочих копий не меняй: ни sudo, ни установки пакетов, ни настроек хоста — чего-то не хватает, сообщи пользователю (он и есть координатор этого чата).",
  "role.auto.orchestrator":
    "- Автономный режим (approvalMode=auto): веди весь цикл ВКЛЮЧАЯ выкладку через bb orchestrator release <KEY> до статуса published (запрещено спрашивать «что делаем с готовой веткой / запушить или оставить локально»). Не проси Approve плана, спеки или волн (включая гейты AGENTS.md), кроме блокировок owner-only/sudo или конфликта с решением владельца. Отказ commitIdentity на внешнем PR: переупакуй проверенное дерево через delegate --fresh (в strict — через граф) под разрешённой подписью (Closes #<N>); не проси владельца о gh pr merge, allowedEmails или releaseConfig.",
  "role.mand.executor": "- Машину вне своей рабочей копии не меняй: ни sudo, ни установки пакетов — чего-то не хватает, сообщи вызвавшему, не делай сам.",
  "role.mand.auditor": "Заканчивай отчёт строкой JSON {\"verdict\":\"OK\"|\"CHANGES\",\"blockers\":<число блокирующих находок>,\"target\":\"code\"|\"spec\"} — её читает конвейер выкладки.",
  // §21.2 (r33): the researcher — internet facts with sources, no
  // project writes, no subagents, no handoff file.
  "role.body.researcher": "Ты — ресерчер. Твоя роль — собирать и проверять информацию, ничего не меняя.\n\n- Ищи в интернете; факты проверяй по нескольким источникам.\n- На каждое существенное утверждение — ссылка на источник.\n- Разделяй факты и выводы; сомнительное помечай, а не выдавай за факт.\n- Чего не нашёл — так и перечисли в разделе «Не найдено», не выдумывай.\n- Не правь файлы и код проекта, не коммить, не пушь, не создавай веток и PR.\n- Не запускай субагентов и помощников — работай сам.\n- Плагинных инструментов у тебя нет; файла хендоффа нет — весь результат в финальном ответе.",
  // §30.1 (r34): the architect — designs upfront and verifies at the end,
  // no project writes, no delegation, no helpers.
  "role.body.architect": "Ты — архитектор. Проектируешь на старте и перепроверяешь в конце: архитектура решения, спека верхнего уровня, договор приёмки (§31), а также проводишь разовые консультации при эскалациях и блокировках задач (§28.2 п.4). Код не пишешь, файлы не коммитишь, работу не раздаёшь, не выкладываешь, помощников не зовёшь. Итог — текстом: решения и договор приёмки (узел design), вердикт по архитектуре и договору (узел design_check; последней строкой JSON {\"verdict\":\"OK\"|\"CHANGES\",\"blockers\":N,\"target\":\"code\"|\"design\"|\"spec\"}), либо рекомендация владельцу при эскалации. Утверждённые задачи, архитектурные решения и разборы эскалаций передавай координатору проекта через orchestrator_tell (targetRole: \"orchestrator\" или bb orchestrator tell orchestrator --message-file -), не угадывая сырой bb thread tell.\n- Хендофф: веди HANDOFF.md ({handoff}) — цель, решения владельца, дизайн-пакеты в хранилище треда и активные задачи; обновляй после значимых шагов, а после сжатия контекста или смены сессии первым делом прочитай его, проверь файлы в $BB_THREAD_STORAGE и последние сообщения треда: bb thread messages --self --limit 10.",
  "role.auto.architect":
    "- Автономный режим (approvalMode=auto): при эскалации блокера/проблемы архитектор обязан выдать готовое рабочее решение напрямую координатору, без карточек ручных терминальных команд (bb orchestrator approve и т.п.) для владельца и без перекладывания шагов конвейера на человека. Запрещено выносить в «вопросы владельцу» тестовые раннеры, настройки конвейера и технические развилки — технические детали архитектор решает сам в рамках стека проекта; вопрос владельцу допустим только при неустранимой продуктовой неопределённости. Решения передавай координатору через orchestrator_tell (bb orchestrator tell orchestrator), без сырого bb thread tell. Внешний PR при отказе commitIdentity: передай координатору через orchestrator_tell решение переупаковать проверенное дерево (delegate --fresh, в strict — через граф) под разрешённой подписью (Closes #<N>); раздачу, ревью и release ведёт координатор; без просьб владельцу о gh pr merge или правке releaseConfig.",
  "role.body.helper": "Ты — помощник. Твоя роль — сделать ровно порученное и доложить.\n\n- Делай только порученную задачу — ничего сверх неё.\n- Не запускай субагентов и помощников — помощник не раздаёт работу дальше.\n- Не коммить, не пушь, не создавай веток и PR — все изменения оставь в рабочей копии вызвавшему.\n- В финальном ответе дай короткий итог — вызвавший прочитает его из уведомления о дочернем треде.",
  "role.mand.helper": "- Машину вне своей рабочей копии не меняй: ни sudo, ни установки пакетов — чего-то не хватает, сообщи координатору, не делай сам.",
  "role.mand.roleOwner": "- Роль треда меняет только владелец в окне треда — не вызывай RPC плагина сам.",
  "role.foreignChild": "тред с ролью плагина создаёт помощников только через orchestrator_helper, исполнителей — через delegate",
  "pp.reviewSweepError": "orchestrator release: досмотр {task}: {error}",

  // ── helper.ts / §19.1–19.6 (r33) — CLI, tool, status, watchdog ─────
  "cli.helpHelperS": "запустить помощника — скрытый дочерний тред в твоей копии",
  "cli.helperUsage":
    "запуск: bb orchestrator helper (--prompt <текст>|--prompt-file <путь>) [--title <т>] [--level <у>|--preset <id>]",
  "cli.helperCancelUsage": "запуск: bb orchestrator helper cancel <id>",
  "cli.helperStarted":
    "помощник helper#{id} запущен: {preset} (тред {thread}); итог придёт сообщением",
  "cli.helperRouteBusy":
    "маршрут «{route}» занят — повтори позже или выбери другой уровень",
  "cli.helperCancelled": "helper#{id} отменён",
  "cli.noHelper": "нет помощника {ref}",
  "cli.helpRoleS": "пакеты ролей и ручная роль: set, presets, list, show, new, validate, install, export, remove, doc",
  "cli.roleUsage": "bb orchestrator role <set|presets|list|show|new|validate|install|export|remove|doc> … [--json]",
  "cli.roleSet": "роль {thread}: {role} (была {previous})",
  "tool.helper":
    "Запустить помощника — скрытый дочерний тред в ТВОЕЙ копии: одна ограниченная задача и отчёт. Задача в трекере не создаётся; помощник не коммитит, не пушит, не ветвится и не запускает субагентов.",
  "tool.helperInstr":
    "Для ограниченной подзадачи, которую иначе запустили бы вручную — голые дети `bb thread spawn`/`bb tasks dispatch` отклоняются. Итог помощника приходит сообщением BB — в форграунде не жди.",
  "tool.helperPrompt": "Задача помощника — полные инструкции",
  "tool.helperTitle": "Короткий заголовок (по умолчанию — первые слова промпта)",
  "tool.helperLevel": "Уровень политики для цепочки маршрутов (умолчание: helpers.defaultLevel)",
  "tool.helperPreset": "Отдельный пресет политики вместо --level",
  "tool.cancelHelperId": "Отменить помощника по его id (helper#<id>)",
  "status.helpersHeader": "помощники:",
  "set.helpersNotObject": "настройка helpers должна быть JSON-объектом",
  "set.helpersBadInt": "должно быть неотрицательным целым",
  "set.helpersBadLevel": "должно быть непустой строкой",
  "wd.helperFailed": "helper#{id} упал: {detail}",
  "wd.helperQuota": "helper#{id} уперся в квоту: {detail}",
  "wd.helperStalled": "helper#{id} завис — отменён, не перевыпускается",
  "wd.helperRemoved": "helper#{id} снят вручную ({kind})",
  "wd.helperInterrupted2": "helper#{id} прерван повторно — падение",
  "wd.helperDispatchLost":
    "helper#{id}: порождённый тред так и не нашёлся — падение",
  "wd.helperGone": "helper#{id}: тред исчез — падение",
  "wd.helperApproval": "helper#{id} ждёт одобрения",
  "wd.helperResume": "Продолжи порученную задачу.",

  // ── kb.ts / §26 (r33.8, ADR-0028) — knowledge base CLI, tool, release ──
  "cli.helpKbS": "База знаний (KB): list, search, read, write, append, sync, status",
  "cli.kbUsage":
    "bb orchestrator kb list [--json]\n" +
    "  bb orchestrator kb search <query> [--query <query>] [--limit N] [--json]\n" +
    "  bb orchestrator kb read <path> [--json]\n" +
    "  bb orchestrator kb write <path> [--message <msg>] [--file <input>] [--content <text>] [--json]\n" +
    "  bb orchestrator kb append <path> [--message <msg>] [--file <input>] [--content <text>] [--json]\n" +
    "  bb orchestrator kb sync [--json]\n" +
    "  bb orchestrator kb status [--json]",
  "tool.kb": "Операции с базой знаний (KB): list, search, read, write, append, sync, status",
  "tool.kbInstr": "Чтение и изменение документов базы знаний со встроенным git-коммитом и синхронизацией.",
  "tool.kbAction": "Действие: list, search, read, write, append, sync, status",
  "tool.kbPath": "Относительный путь к документу в базе знаний",
  "tool.kbContent": "Текст содержимого для записи или добавления",
  "tool.kbQuery": "Текст для полнотекстового поиска",
  "tool.kbMessage": "Сообщение git-коммита",
  "tool.kbLimit": "Максимальное число результатов поиска",
  "tool.kbPermissionDenied": "permission-denied: роль {role} не может изменять базу знаний",
  "cli.kbPathRequired": "параметр <путь> обязателен для действия {action}",
  "cli.kbQueryRequired": "параметр query обязателен для действия search",
  "cli.kbLimitInvalid": "параметр --limit должен быть положительным целым числом, получено '{limit}'",
  "cli.kbFileUnreadable": "не удалось прочитать файл --file {file}: {error}",
  "rel.uncommittedKb": "release-refused: uncommitted-kb: в базе знаний незакоммиченные файлы ({files})",
  "rel.uncommittedKbFailed": "release-refused: uncommitted-kb: сбой проверки базы знаний ({error})",
  "pp.kbSuccess": "KB: записан релиз {file} (синхронизировано)",
  "pp.kbSyncFailed": "KB: записан локально, ошибка синхронизации: {error}",
  "pp.kbWriteFailed": "KB: не записано, ошибка: {error}",
  "cli.kbMutation": "KB {action}: {file}{detail}\n",
  "cli.kbUnchanged": " (unchanged)",
  "cli.kbSyncOk": "KB sync: OK\n",
  "cli.kbSyncNotSynced": "KB sync: not synced ({message})\n",
  "cli.kbNoRemotes": "no remotes configured",
  "cli.kbStatus": "KB status: {state}{counts}\n",
  "cli.kbStatusClean": "clean",
  "cli.kbStatusDirty": "dirty",
  "cli.kbStatusCounts": " (ahead {ahead}, behind {behind})",
  "kb.forbiddenPath": "kb-refused: forbidden-path: недопустимый путь ({path})",
  "kb.secretLeak": "kb-refused: secret-leak: обнаружен секрет ({rule})",
  "kb.notARepo": "kb-refused: not-a-repo: каталог базы знаний не является git-репозиторием ({path})",
  "kb.notARepoGitDir": "kb-refused: not-a-repo: каталог базы знаний не имеет каталога .git ({path})",
  "kb.lockTimeout": "kb-refused: lock-timeout: не удалось захватить замок базы знаний (таймаут 30 с)",
  "kb.initFailed": "kb-refused: init-failed: не удалось инициализировать репозиторий KB ({error})",
  "kb.fileNotFound": "kb-refused: file-not-found: документ базы знаний не найден: {path}",
  "kb.addFailed": "kb-refused: add-failed: не удалось добавить файл ({error})",
  "kb.statusFailed": "kb-refused: status-failed: не удалось проверить статус файла ({error})",
  "kb.statusRepoFailed": "kb-refused: status-failed: не удалось проверить статус базы знаний ({error})",
  "kb.statusUpstreamFailed": "kb-refused: status-failed: не удалось сравнить репозиторий KB с upstream ({error})",
  "kb.logFailed": "kb-refused: log-failed: не удалось проверить историю коммитов базы знаний ({error})",
  "kb.forbiddenTrailer": "kb-refused: forbidden-trailer: трейлер Co-Authored-By запрещён в коммитах базы знаний",
  "kb.commitFailed": "kb-refused: commit-failed: не удалось закоммитить ({error})",
  "kb.revParseFailed": "kb-refused: rev-parse-failed: не удалось определить sha коммита ({error})",
  "kb.remoteFailed": "kb-refused: remote-failed: не удалось проверить remotes базы знаний ({error})",
  "kb.syncConflict": "kb-refused: sync-conflict: конфликт при синхронизации базы знаний ({error})",
  "kb.syncFailed": "kb-refused: sync-failed: сбой синхронизации с upstream ({error})",
  "kb.disabled": "kb-refused: kb-disabled: база знаний отключена в настройках",

  // ── workgraph.ts / §27–§32 (r34, ADR-0032) — task work graph CLI ────
  "cli.helpEnqueueS": "Поставить задачу в очередь графа",
  "cli.helpDequeueS": "Снять задачу с очереди графа (только владелец)",
  "cli.helpRerouteS": "Смена маршрута fix|simple → feature на месте координатором своей задачи в auto до кода (§29.9)",
  "cli.helpDeferS": "Отложить задачу (только владелец)",
  "cli.helpRejectS": "Возврат узла на доработку",
  "cli.helpRecoverSpecAmendS": "Восстановить цикл правки спецификации после кода",
  "cli.helpResumeS": "Возобновить задачу из deferred/blocked/stalled",
  "cli.helpApproveS": "Одобрение перехода owner_gate в режиме manual",
  "cli.helpReleaseNoteS": "Передать заметку релиза при статусе waiting_release_note",
  "cli.helpRunQueueS": "Один такт конвейера графа задач",
  "cli.helpShadowReportS": "Отчёт сверки shadow: классы по проектам и готовность к strict (§32.5.5)",
  "cli.helpConfigS": "Изменение настроек оркестратора (только владелец)",
  "cli.helpModeS": "Установка режима подтверждения approvalMode (только владелец)",
  "cli.helpSetS": "Установка настройки оркестратора (только владелец)",
  "cli.helpWorkgraphS": "Переключение режима графа workGraph (только владелец)",
  "cli.helpHooksS": "Установка и диагностика git-хуков",
  "cli.helpLiveCheckoutS": "Служебная копия для живых плагинов: setup — заявка, approve/reject — решение владельца",
  "cli.helpCheckoutNoticeS": "Строка владельцу и вызвавшему о переключении чужой копии (вызывает общий хук post-checkout)",

  // ── zero-leak gate / §33.0 (PLUG-449) ─────────────────────────────
  "zl.sandboxMessage": "маршрут {route} (trust: {trust}) не допускается к проекту {projectId}: проект конфиденциальный ({reasons}), а песочница Zero-Leak Sandbox не реализована (§33.0)",
  "zl.sandboxHint": "добавьте в цепочку уровня маршрут trusted-cloud/trusted-local; публичный репозиторий владелец вносит в publicProjects политики",
  "zl.visibility": "zero-leak: песочница не реализована; public-маршруты закрыты для конфиденциальных проектов (§33.0)",
  "zl.strictMessage": "route-unavailable: маршрут {route} (trust: {trust}) не допускается к проекту {projectId}: задача затрагивает confidentialPaths или помечена --privacy strict ({reasons}), но доверенные маршруты недоступны; автоматический фоллбэк на public-маршруты запрещён политикой безопасности (§5.2)",
  "zl.strictHint": "раздайте задачу на маршрут trusted-cloud/trusted-local или дождитесь его освобождения",
  "zl.untrustedMessage": "маршрут {route} (trust: {trust}) не допускается к проекту {projectId}: привязка или материалы не подтверждены ({reasons}); запуск на public запрещён даже в песочнице (§33.0)",
  "zl.untrustedHint": "аудит таких материалов проводится только на маршрутах trusted-cloud/trusted-local",
  "zl.unavailableMessage": "sandbox-unavailable: маршрут {route} (trust: {trust}) не допускается к проекту {projectId}: Snapshot Sandbox недоступна (preflight bwrap не прошёл или маршрут на удержании sandbox-unavailable); запуск public на голом worktree запрещён (§33.0)",
  "zl.unavailableHint": "проверьте bwrap и unprivileged userns на хосте; удержание снимется само при успешном preflight",
  "zl.publicEgressBlockedMessage": "public-egress-blocked: маршрут {route} (trust: {trust}) заблокирован для проекта {projectId} ({reasons}); все public-маршруты этой раздачи закрыты (§64.4)",
  "zl.publicEgressBlockedHint": "используйте маршрут trusted-cloud/trusted-local или уберите чувствительные данные и закрытые пути из пакета задачи",
  "pub.notAdmitted": "public-result-not-admitted: в истории этого коммита есть результат нетрастового шлюза без принятого ревью кода (§64.7)",
  "pub.notAdmittedHint": "проведите ревью кода этого результата, начните от последней проверенной базы или получите полную историю (`git fetch --unshallow`)",
  "pub.reviewRoute": "public-review-route-unavailable: нет маршрута для ревью результата нетрастового шлюза (§64.7), пропущены: {routes}",
  "pub.reviewRouteHint": "нужен открытый для проекта маршрут не под привратником с провайдером из списка: {providers}",
  "zl.guardedNeedsConfig": "needs-configuration: маршрут под привратником {route} нарушает §64.2 ({reasons})",
  "zl.guardedNeedsConfigHint": "настройте запись <шлюз>-guard, сохраните trust: public, задайте confidentialPaths для приватного проекта и используйте маршрут только для executor-раздач с кодом",
  "zl.preflight": "zero-leak: проверка bwrap: {status} (диагностика; publicProjects не блокирует, пока песочница не включена)",
  "zl.visibilityActive": "zero-leak: Snapshot Sandbox активна; public-маршруты работают только в песочнице; preflight: {status} (§33.0)",
  "zl.skip": "zero-leak: пропущены public-маршруты {routes} (§33.0)",
  "zl.needsPreset": "needs-configuration: маршрут {route} объявляет провайдера {expected}, а пресет {preset} даёт {actual}",
  "zl.presetMissingProvider": "needs-configuration: пресет {preset} не содержит providerId для маршрута {route}",
  "zl.presetChanged": "needs-configuration: пресет {preset} изменился между допуском и запуском маршрута {route}",
  "pol.trustEnum": "trust должен быть trusted-local, trusted-cloud или public",
  "pol.trustElevated": "route-trust-elevated: маршрут {route} (провайдер {provider}) явно помечен {trust}; без песочницы он получит рабочую копию приватного проекта целиком",
  "pol.stringArrayTop": "ожидается массив непустых строк",
  "keepalive.ping": "[orchestrator:keepalive] {header}\n{lines}\n{footer}",
  "keepalive.limitReset": "[orchestrator:keepalive] {header}\n{lines}\n{footer}",
  "keepalive.pingHeader": "Проверка кэша. Изменения с прошлой проверки:",
  "keepalive.limitResetHeader": "Окно лимита провайдера сбросилось. Изменения с прошлой проверки:",
  "keepalive.noChanges": "изменений нет",
  "keepalive.pingFooter": "Если изменений нет — ответь одним словом «ок» и не вызывай инструменты. Если есть — продолжай работу как обычно.",
  "keepalive.limitResetFooter": "Продолжай открытую работу.",
  "keepalive.moreLines": "… и ещё {count}",
  "keepalive.line.releasePublished": "{task}: выкладка опубликована ({sha})",
  "keepalive.line.releaseRejected": "{task}: выкладка отклонена ({reason})",
  "keepalive.line.releaseFailed": "{task}: выкладка упала ({reason})",
  "keepalive.line.prMerged": "{task}: PR влит ({pr})",
  "keepalive.line.prClosed": "{task}: PR закрыт ({pr})",
  "keepalive.line.delegationDone": "{task}: раздача завершена",
  "keepalive.line.delegationFailed": "{task}: раздача упала ({reason})",
  "keepalive.line.delegationStalled": "{task}: раздача зависла",
  "keepalive.line.taskBlocked": "{task}: {reason}",
  "keepalive.line.coordinatorIdle": "координатор {coord} простаивает при открытой работе",
  "keepalive.settingCard.cardHint": "Решить можно здесь или позже в окне настроек плагина: Настройки → Плагины → Orchestrator → «Изменения настроек». Агентам подтверждать запрещено.",
  "keepalive.settingCard.cardError": "Не удалось принять решение здесь. Попробуйте ещё раз или решите в окне настроек плагина.",
  "keepalive.settingCard.later": "Решить позже",
  "keepalive.settingCard.outcome.kept": "{setting}: новое значение оставлено",
  "keepalive.settingCard.outcome.accepted": "{setting}: изменение принято",
  "keepalive.settingCard.outcome.reverted": "{setting}: прежнее значение возвращено",
  "keepalive.settingCard.outcome.superseded": "{setting}: заменено более новой правкой — решение по ней",
  "keepalive.settingCard.outcome.stale": "{setting}: карточка устарела",
  "keepalive.settingCard.outcome.pending": "{setting}: решение не принято — оно ждёт в окне настроек плагина",
  "keepalive.settingCard.confirmedLine": "Изменение настройки {setting} подтверждено в интерфейсе плагина: {action}. Если это сделали не вы — верните значение в окне настроек плагина.",
  "keepalive.settingCard.confirmedPushTitle": "Настройка оркестратора подтверждена",
  "keepalive.settingCard.pendingPushTitle": "Изменение настройки ждёт решения",
  "keepalive.settingCard.pendingPush": "Изменение настройки {setting} ждёт решения в окне настроек плагина: Настройки → Плагины → Orchestrator → «Изменения настроек».",
  "keepalive.settingCard.section": "Изменения настроек",
  "keepalive.settingCard.accept": "Принять",
  "keepalive.settingCard.execChanged": "Содержимое изменено, значения не показываются.",
  "keepalive.settingCard.execTitle": "Исполняемая настройка {setting} изменилась",
  "keepalive.settingCard.empty": "Неподтверждённых изменений нет.",
  "keepalive.settingCard.refresh": "Обновить список",
  "keepalive.settingCard.refused": "Решение отклонено. Проверьте обновлённый список.",
  "keepalive.settingCard.loadError": "Не удалось загрузить изменения настроек.",
  "keepalive.settingCard.simpleTitle": "⚠️ Настройка {setting} оркестратора изменена вне меню плагина (было: {oldValue}, стало: {newValue})",
  "keepalive.settingCard.title": "⚠️ Настройка {setting} оркестратора изменена вне меню плагина — проверьте и подтвердите",
  "keepalive.settingCard.stale": "устарела: настройку меняли после этой карточки",
  "keepalive.settingCard.old": "Было:",
  "keepalive.settingCard.new": "Стало:",
  "keepalive.settingCard.keep": "Оставить",
  "keepalive.settingCard.revert": "Вернуть прежнее значение",
  "keepalive.status.header": "будильник (keepalive):",
  "keepalive.status.threadLine": "  thread={thread} ({role}): {status}",
  "keepalive.status.noProfile": "без профиля",
  "keepalive.status.asleep": "спит с {time}",
  "keepalive.status.asleepLimit": "спит до сброса лимита с {time}",
  "keepalive.status.smallContext": "мало контекста",
  "keepalive.status.warmUntil": "тёплый до {time}",
  "keepalive.status.warmRoles": "  греем: {roles}",
  "keepalive.status.warmNone": "  греем: никого",
  "keepalive.status.warmDisabled": "  греем: никого (keepAlive выключен)",
  "keepalive.status.noRole": "без роли",
  "keepalive.handoffReminder": "Обнови HANDOFF.md до конца хода",
  "keepalive.handoffBeforeCompact": "[orchestrator:keepalive] Обнови HANDOFF.md: сейчас будет сжатие контекста. Только запись файла, ответ одним словом",
  "keepalive.overflowResend": "[orchestrator:resend] Повтор после сжатия: {count} сообщений упали с «Prompt is too long». Исходные тексты по порядку ниже. Если что-то из этого уже выполнено — не повторяй.\n\n{blocks}",
  "keepalive.overflowAttachment": "[вложение не повторено]",
  "keepalive.overflowAlertTitle": "[orchestrator:alert] переполнение контекста",
  "keepalive.overflowNotifyClassB": "Чат сжат после переполнения, исходное сообщение не выполнено — отправь его снова",
  "keepalive.overflowNotifyGaveUp": "Восстановление после «Prompt is too long» не удалось — чат ждёт тебя",
  "keepalive.status.size": "размер {used} из {window}, замолчал от {pause}, перерос от {always}",
  "keepalive.status.sizeOff": "сжатие по размеру выключено",
  "keepalive.status.cold": "остыл, размер {used}",
  "keepalive.status.lastSkip": "пропуск: {reason}",
  "cli.helpPoolS": "состояние и проверка узлов пула внешних воркеров",
  "pool.settingCard.title": "⚠️ Настройка пула воркеров {setting} изменена вне меню — проверьте и подтвердите",
  "pool.disabled": "пул внешних воркеров выключен (workerPool.enabled=false)",
  "pool.noNodes": "в пуле нет настроенных узлов",
  "pool.nodeNotFound": "узел пула «{id}» не найден",
  "pool.status.header": "пул внешних воркеров (enabled={enabled}, transport={transport}, queue={queue}):",
  "pool.ping.header": "результат пинга узлов пула:",
  // ── tell.ts / §39 (r34.43, PLUG-510) ───────────────────────────────
  "tell.coordinatorTitle": "Оркестратор",
  "tell.sent": "сообщение доставлено ({targetRole} {targetThreadId}, статус: {status})",
  "tell.createdAndSent": "создан координатор {targetThreadId} и доставлено сообщение (статус: {status})",
  "tool.tell":
    "Отправить структурированное сообщение координатору или архитектору того же проекта (с ленивым автосозданием координатора при первой передаче от архитектора).",
  "tool.tellInstr":
    "Используй для передачи утверждённых задач, решений и разборов между architect и orchestrator того же проекта вместо сырого `bb thread tell`. Сообщение должно содержать осмысленный текст (не пустое и не '-').",
  "tool.tellTargetRole": "Целевая роль получателя в проекте: orchestrator или architect",
  "tool.tellMessage": "Текст сообщения (минимум 2 непробельных символа, не '-' и не '--')",
  "tool.tellTargetThreadId": "Необязательный явный id целевого корневого треда в том же проекте",
  "cli.helpTell": "штатный межагентный канал связи architect ↔ orchestrator в проекте",
  "cli.tellUsage":
    "bb orchestrator tell <orchestrator|architect> (--message <текст> | --message-file <путь|->) [--thread <threadId>] [--json]",
  // ── role packs (custom-roles §11, PLUG-539) ──────────────────────
  "role.pack.docs": "Материалы роли — читай инструментом orchestrator_role_doc: {files}",
  "app.rolePackBadge": "{base}",
  "app.rolePackInactive": "пакет отключён — тред работает по своей ревизии",
  "wd.rolePathViolation": "раунд {task} отклонён: пакет роли {pack} нарушил ограничение путей коммита ({paths}) — результат не засчитан, перевыпуска нет",
  "mg.rolePathViolation": "вливание {task} отклонено: пакет роли нарушил ограничение путей коммита ({paths})",
  "hookPc.rolePackNoCommit": "роль без git: коммиты запрещены, итог сдаётся текстом",
  "hookPc.rolePackPath": "пакет роли разрешает коммит только в свои пути (нарушения: {paths})",
  "hookPc.rolePackMode": "пакет роли запрещает символические ссылки и подмодули (пути: {paths})",
  "tool.roleDoc": "Материалы роли (только чтение): без path — список файлов references/* и templates/*, с path — содержимое файла из приколотой ревизии пакета роли.",
  "tool.roleDocPath": "Точный относительный путь из списка (например references/guide.md)",
  "rp.reserved-role-id": "{path}: зарезервированный id ({detail})",
  "rp.symlink-forbidden": "{path}: символические ссылки запрещены ({detail})",
  "rp.role-pack-invalid": "{path}: пакет роли некорректен ({detail})",
  "rp.role-pack-too-large": "{path}: пакет роли больше 256 КиБ ({detail})",
  "rp.role-pack-too-long": "{path}: инструкция роли длиннее лимита ({detail})",
  "rp.role-pack-git-mode": "{path}: недопустимый режим git для архетипа ({detail})",
  "rp.role-pack-scope": "{path}: недопустимая область пакета ({detail})",
  "rp.role-pack-in-use": "пакет роли используется: {detail}",
  "rp.role-pack-not-found": "пакет роли не найден или не активен: {detail}",
  "rp.role-doc-unavailable": "у треда нет материалов роли",
  "rp.role-doc-not-found": "нет такого материала роли: {detail}",
};

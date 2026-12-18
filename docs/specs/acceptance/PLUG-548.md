# Договор приёмки — orchestrator: подсказка о переупаковке при отказе `commit-identity` и правило автономной переупаковки внешних PR (PLUG-548)

- **Вид работы:** точечная правка плагина `plugins/bb-plugin-orchestrator/` (шаг 4 выкладки + тексты ролей).
- **Нормативный текст:** [docs/specs/orchestrator-release.md](../orchestrator-release.md) — ревизия `11.29` (§2 шаг 4, §4 «Подсказка при отказе шага 4 по подписи» пп.1–6: условие подсказки, сверка явной `commitIdentity` с `git config`, путь по режиму `workGraph`); [docs/specs/orchestrator.md](../orchestrator.md) — ревизия `34.61` (§35.6 п.4 — точные итоговые тексты и длины, §37.10, сводка §13).
- **ADR:** не создаётся (выпуск `release --no-adr`): новых сущностей хранения, настроек и контрактов нет — только текст подсказки отказа и тексты ролей.
- **Область кода (этап кода):**
  - `plugins/bb-plugin-orchestrator/src/release.ts` — третий аргумент `hint` у отказа шага 4;
  - `plugins/bb-plugin-orchestrator/src/i18n/ru.ts`, `plugins/bb-plugin-orchestrator/src/i18n/en.ts` — ключ `rel.commitIdentityHint` [new], новые `role.auto.orchestrator`, `role.auto.architect`, `role.body.orchestrator`;
  - тесты: `plugins/bb-plugin-orchestrator/tests/release.test.ts`, `plugins/bb-plugin-orchestrator/tests/roles.test.ts`, `plugins/bb-plugin-orchestrator/tests/i18n.test.ts` — **только новые** тест-кейсы;
  - закоммиченная сборка плагина (`bb plugin build`) — по обычному порядку проекта.
- **Не менять:** `plugins/bb-plugin-orchestrator/src/roles.ts` (`ROLE_INSTRUCTIONS_MAX`, `HANDOFF_PATH_MAX`, порядок склейки `roleInstructions`), `plugins/bb-plugin-orchestrator/src/scan.ts`, `plugins/bb-plugin-orchestrator/src/bootstrap.ts`, настройки, схему БД, флаги CLI, навыки `skills/**`, README, `docs/**` на этапе кода, другие плагины.
- **Правки существующих тестов: нет (пустой список).** Ни один существующий тест не меняется и не удаляется — включая «§35.6 (PLUG-455, ADR-0050)», «PLUG-466», «§37.10 (PLUG-478)», «PLUG-510 (P5)» и «§18.6» в `plugins/bb-plugin-orchestrator/tests/roles.test.ts`, «PLUG-533 (W4)» и проверку `autoOrchLen > baseOrchLen` в `plugins/bb-plugin-orchestrator/tests/project-config-wave2.test.ts`. Все они обязаны проходить как есть.

## Контракт изменения

1. **Подсказка шага 4 (release §4 r11.29 пп.1–3).** В `plugins/bb-plugin-orchestrator/src/release.ts`, в отказе по `blockers.length` после `scanReleaseRange`:
   ```ts
   const identityHint =
     identity.state === "resolved" && blockers.some((f) => f.rule === "commit-identity")
       ? t("rel.commitIdentityHint", { taskKey })
       : undefined;
   throw new OrchestratorError("release-refused", t("rel.scanBlockers", { … как сейчас … }), identityHint);
   ```
   Код ошибки, сообщение и список находок не меняются. Условие одно для `commitIdentity: "repo"` и явной `"Name <email>"` и для всех режимов `workGraph` — `release.ts` режим графа не читает. Шаг 7 и `bootstrap` не трогаются.
2. **Ключ `rel.commitIdentityHint` [new]** — в обоих каталогах, подстановка `{taskKey}` (три вхождения), тексты дословно:
   - RU: «перенеси проверенное дерево внешне-подписанных коммитов новой раздачей исполнителя (bb orchestrator delegate {taskKey} --fresh) с git-подписью репозитория, совпадающей с разрешённой commitIdentity: сначала сверь git config user.name/user.email с подписью из отказа — при расхождении новый коммит снова упрётся в commit-identity, устрани расхождение до раздачи; без --author и Co-Authored-By, для внешнего PR добавь Closes #<N> в сообщение коммита; проведи review и повтори release. При workGraph=strict прямые delegate и release заблокированы (graph-managed) — граф не обходи: чистая ветка — bb orchestrator dequeue {taskKey} (только владелец) и bb orchestrator enqueue {taskKey}. Не проси владельца о ручном gh pr merge или правке releaseConfig» (745 символов шаблона);
   - EN: «re-apply the verified tree of foreign-authored commits via a fresh executor round (bb orchestrator delegate {taskKey} --fresh) using the repository's git identity that matches the allowed commitIdentity: first compare git config user.name/user.email with the identity in the refusal — if they differ, the new commit hits commit-identity again, so resolve the mismatch before dispatching; no --author or Co-Authored-By, add Closes #<N> in the commit message to close an external PR; run review and rerun release. Under workGraph=strict direct delegate and release are blocked (graph-managed) — do not bypass the graph: a clean branch comes from bb orchestrator dequeue {taskKey} (owner only) and bb orchestrator enqueue {taskKey}. Do not ask the owner for manual gh pr merge or releaseConfig edits» (796 символов шаблона).
   Текст точен для обоих видов `commitIdentity` (подпись репозитория «совпадающая с разрешённой commitIdentity», сверка `git config` с подписью из отказа до раздачи) и для обоих путей: команды `delegate --fresh` → review → `release` (режимы `off`/`shadow`) и запрет обхода графа с путём `dequeue` (владелец) + `enqueue` (режим `strict`).
3. **Тексты ролей (orchestrator §35.6 п.4).** Итоговые литералы — дословно из §35.6 п.4 спеки (там же полные тексты `role.body.orchestrator`); кратко:
   - `role.body.orchestrator`: удалить RU ` (при пустом origin / remote-empty — только bb orchestrator bootstrap)` и EN ` (on empty origin / remote-empty — ONLY bb orchestrator bootstrap)`; итог RU 1149, EN 1210 символов;
   - `role.auto.orchestrator` заменить целиком:
     - RU (570): ```- Автономный режим (approvalMode=auto): веди весь цикл ВКЛЮЧАЯ выкладку через bb orchestrator release <KEY> до статуса published (запрещено спрашивать «что делаем с готовой веткой / запушить или оставить локально»). Не проси Approve плана, спеки или волн (включая гейты AGENTS.md), кроме блокировок owner-only/sudo или конфликта с решением владельца. Отказ commitIdentity на внешнем PR: переупакуй проверенное дерево через delegate --fresh (в strict — через граф) под разрешённой подписью (Closes #<N>); не проси владельца о gh pr merge, allowedEmails или releaseConfig.```
     - EN (501): ```- Auto mode (approvalMode=auto): run the full cycle THROUGH bb orchestrator release <KEY> to published (forbidden to ask "what to do with the finished branch / push or keep local"). Never ask to Approve plan, spec or waves (incl. AGENTS.md gates) except owner-only/sudo blockers or owner conflicts. External PR failing commitIdentity: repackage verified tree via delegate --fresh (strict: via graph) with allowed identity (Closes #<N>); never ask owner for gh pr merge, allowedEmails or releaseConfig.```
   - `role.auto.architect`: дописать в конец (через пробел) RU «Внешний PR при отказе commitIdentity: передай координатору через orchestrator_tell решение переупаковать проверенное дерево (delegate --fresh, в strict — через граф) под разрешённой подписью (Closes #<N>); раздачу, ревью и release ведёт координатор; без просьб владельцу о gh pr merge или правке releaseConfig.», EN «External PR failing commitIdentity: tell the coordinator via orchestrator_tell to repackage the verified tree (delegate --fresh; strict: via graph) with allowed identity (Closes #<N>); the coordinator runs dispatch, review and release; never ask the owner for gh pr merge or releaseConfig edits.»; итог RU 958, EN 921 символ. Архитектор раздачу, ревью и выкладку не ведёт (§30.1) — только передаёт решение координатору через `orchestrator_tell`.
4. **Бюджет (проверено на реальной `roleInstructions` с подставленными текстами, `handoffPath` по умолчанию / `"/" + "h".repeat(255)`):**

   | Роль, режим | RU | EN |
   |---|---|---|
   | orchestrator, auto | 2259 / 2486 | 2266 / 2493 |
   | orchestrator, manual | 1688 / 1915 | 1764 / 1991 |
   | architect, auto | 2178 / 2405 | 2209 / 2436 |
   | architect, manual | 1219 / 1446 | 1287 / 1514 |

   Худший случай 2493 ≤ 2500 (запас 7) — и по всем ролям `ROLE_IDS`, обоим языкам и режимам `auto`/`manual`/`null`. Расхождение длины итогового литерала с таблицей — отказ приёмки.

## Критерии приёмки

| № | Проверка | Где | Ожидание |
|---|---|---|---|
| CR1 | подсказка шага 4 | `plugins/bb-plugin-orchestrator/tests/release.test.ts` (новые кейсы) | (а) `commit-identity` среди блокеров, `identity.state === "resolved"`, `commitIdentity: "repo"` с подписью в `git config`, коммит с чужим автором → `err.code === "release-refused"`, `err.hint` содержит ключ задачи вместо `{taskKey}` (сырого `{taskKey}` нет), `delegate`, `--fresh`, `commitIdentity`, `git config`, `Closes #`, `strict`, `graph-managed`, `dequeue`, `enqueue`, `gh pr merge`, `releaseConfig`; (а2) то же при **явной** `commitIdentity: "Name <email>"` (синтетическая почта с маркером `EXAMPLE`), отличной от автора коммита, → тот же `err.hint`; (б) блокеры без `commit-identity` (например, секрет) при `resolved` → `err.hint === undefined`; (в) `commit-identity` при `repo-unset` и при `invalid` → `err.hint === undefined`; сообщение отказа в (а)–(в) — прежнее `rel.scanBlockers` |
| CR2 | тексты ролей и словари | `plugins/bb-plugin-orchestrator/tests/roles.test.ts`, `plugins/bb-plugin-orchestrator/tests/i18n.test.ts` (новые кейсы) | для `orchestrator` и `architect` при `approvalMode: "auto"` в RU и EN, с `handoffPath` по умолчанию и с 256-символьным `longHandoff`: есть `commitIdentity`, `delegate --fresh`, `strict`, `Closes #`, `gh pr merge`, `releaseConfig`; у `orchestrator` ещё `allowedEmails`; у `architect` ещё `orchestrator_tell` в добавленном предложении и указание, что раздачу, ревью и `release` ведёт координатор (RU `ведёт координатор`, EN `the coordinator runs dispatch, review and release`); длина `<= ROLE_INSTRUCTIONS_MAX` (2500) для всех `ROLE_IDS` и режимов `auto`/`manual`/`null`; при `manual`/`null`/`undefined` правила нет; `role.mand.orchestrator` по-прежнему содержит `remote-empty` и `bb orchestrator bootstrap`, а `role.body.orchestrator` — нет; полный паритет ключей RU/EN, включая `rel.commitIdentityHint`, с подстановкой `{taskKey}` во всех вхождениях в обоих |
| CR3 | сборка и гейты | корень плагина | `npm run typecheck`, `npm run build`, полный `NODE_ENV=test npm test` — 0 ошибок, все существующие тесты без правок зелёные; `git diff --check` пуст; `gitleaks` и Zero-Leak (нет домашних путей, хостов, почты, реальных `thr_`/`proj_`/`env_` ID, трейлеров `Co-Authored-By`) — 0 находок; подпись коммита — штатная из конфига репозитория |
| CR4 | объём | дифф ветки | без новых настроек, таблиц и миграций БД, флагов CLI, нового ADR; выкладка `bb orchestrator release PLUG-548 --no-adr <причина>`, затем раскатка плагина на стенды по обычному порядку |

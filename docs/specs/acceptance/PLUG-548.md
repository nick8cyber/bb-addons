# Договор приёмки — orchestrator: подсказка о переупаковке при отказе `commit-identity` и правило автономной переупаковки внешних PR (PLUG-548)

- **Вид работы:** точечная правка плагина `plugins/bb-plugin-orchestrator/` (шаг 4 выкладки + тексты ролей).
- **Нормативный текст:** [docs/specs/orchestrator-release.md](../orchestrator-release.md) — ревизия `11.29` (§2 шаг 4, §4 «Подсказка при отказе шага 4 по подписи»); [docs/specs/orchestrator.md](../orchestrator.md) — ревизия `34.61` (§35.6 п.4 — точные итоговые тексты и длины, §37.10, сводка §13).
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
   Код ошибки, сообщение и список находок не меняются. Шаг 7 и `bootstrap` не трогаются.
2. **Ключ `rel.commitIdentityHint` [new]** — в обоих каталогах, подстановка `{taskKey}`, тексты дословно:
   - RU: «перенеси проверенное дерево внешне-подписанных коммитов новой раздачей исполнителя (bb orchestrator delegate {taskKey} --fresh) со штатной git-подписью репозитория (без --author и Co-Authored-By; для внешнего PR добавь Closes #<N> в сообщение коммита), проведи review и повтори release — не проси владельца о ручном gh pr merge или правке releaseConfig» (352 символов);
   - EN: «re-apply the verified tree of foreign-authored commits via a fresh executor round (bb orchestrator delegate {taskKey} --fresh) using the repository's configured git identity (no --author or Co-Authored-By; add Closes #<N> in the commit message to close an external PR), run review, and rerun release — do not ask the owner for manual gh pr merge or releaseConfig edits» (368 символов).
3. **Тексты ролей (orchestrator §35.6 п.4).** Итоговые литералы — дословно из §35.6 п.4 спеки (там же полные тексты `role.body.orchestrator`); кратко:
   - `role.body.orchestrator`: удалить RU ` (при пустом origin / remote-empty — только bb orchestrator bootstrap)` и EN ` (on empty origin / remote-empty — ONLY bb orchestrator bootstrap)`; итог RU 1149, EN 1210 символов;
   - `role.auto.orchestrator` заменить целиком:
     - RU (539): ```- Автономный режим (approvalMode=auto): веди весь цикл ВКЛЮЧАЯ выкладку через bb orchestrator release <KEY> до статуса published (запрещено спрашивать «что делаем с готовой веткой / запушить или оставить локально»). Не проси Approve плана, спеки или волн (включая гейты AGENTS.md), кроме блокировок owner-only/sudo или конфликта с решением владельца. Отказ commitIdentity на внешнем PR: переупакуй проверенное дерево через delegate --fresh под подписью репо (Closes #<N>); не проси владельца о gh pr merge, allowedEmails или releaseConfig.```
     - EN (486): ```- Auto mode (approvalMode=auto): run the full cycle THROUGH bb orchestrator release <KEY> to published (forbidden to ask "what to do with the finished branch / push or keep local"). Never ask to Approve plan, spec or waves (incl. AGENTS.md gates) except owner-only/sudo blockers or owner conflicts. External PR failing commitIdentity: repackage the verified tree via delegate --fresh with repo identity (Closes #<N>); never ask the owner for gh pr merge, allowedEmails or releaseConfig.```
   - `role.auto.architect`: дописать в конец (через пробел) RU «Внешние PR при commitIdentity решай переупаковкой проверенного дерева через delegate --fresh под подписью репо (Closes #<N>), без просьб владельцу о gh pr merge или правке releaseConfig.», EN «Resolve external PRs under commitIdentity by repackaging the verified tree via delegate --fresh with repo identity (Closes #<N>), never asking the owner for gh pr merge or releaseConfig edits.»; итог RU 834, EN 818 символов.
4. **Бюджет (проверено на реальной `roleInstructions` с подставленными текстами, `handoffPath` по умолчанию / `"/" + "h".repeat(255)`):**

   | Роль, режим | RU | EN |
   |---|---|---|
   | orchestrator, auto | 2228 / 2455 | 2251 / 2478 |
   | orchestrator, manual | 1688 / 1915 | 1764 / 1991 |
   | architect, auto | 2054 / 2281 | 2106 / 2333 |
   | architect, manual | 1219 / 1446 | 1287 / 1514 |

   Худший случай 2478 ≤ 2500 (запас 22). Расхождение длины итогового литерала с таблицей — отказ приёмки.

## Критерии приёмки

| № | Проверка | Где | Ожидание |
|---|---|---|---|
| CR1 | подсказка шага 4 | `plugins/bb-plugin-orchestrator/tests/release.test.ts` (новые кейсы) | (а) `commit-identity` среди блокеров и `identity.state === "resolved"` (`commitIdentity` задан явно или `"repo"` с подписью в конфиге) → `err.code === "release-refused"`, `err.hint` содержит `delegate`, ключ задачи вместо `{taskKey}` (сырого `{taskKey}` нет), `--fresh`, `Closes #`, `gh pr merge`, `releaseConfig`; (б) блокеры без `commit-identity` (например, секрет) при `resolved` → `err.hint === undefined`; (в) `commit-identity` при `repo-unset` и при `invalid` → `err.hint === undefined`; сообщение отказа в (а)–(в) — прежнее `rel.scanBlockers` |
| CR2 | тексты ролей и словари | `plugins/bb-plugin-orchestrator/tests/roles.test.ts`, `plugins/bb-plugin-orchestrator/tests/i18n.test.ts` (новые кейсы) | для `orchestrator` и `architect` при `approvalMode: "auto"` в RU и EN, с `handoffPath` по умолчанию и с 256-символьным `longHandoff`: есть `delegate --fresh`, `Closes #`, `gh pr merge`, `releaseConfig`; у `orchestrator` ещё `allowedEmails`; длина `<= ROLE_INSTRUCTIONS_MAX` (2500); при `manual`/`null`/`undefined` правила нет; `role.mand.orchestrator` по-прежнему содержит `remote-empty` и `bb orchestrator bootstrap`, а `role.body.orchestrator` — нет; полный паритет ключей RU/EN, включая `rel.commitIdentityHint`, с подстановкой `{taskKey}` в обоих |
| CR3 | сборка и гейты | корень плагина | `npm run typecheck`, `npm run build`, полный `NODE_ENV=test npm test` — 0 ошибок, все существующие тесты без правок зелёные; `git diff --check` пуст; `gitleaks` и Zero-Leak (нет домашних путей, хостов, почты, реальных `thr_`/`proj_`/`env_` ID, трейлеров `Co-Authored-By`) — 0 находок; подпись коммита — штатная из конфига репозитория |
| CR4 | объём | дифф ветки | без новых настроек, таблиц и миграций БД, флагов CLI, нового ADR; выкладка `bb orchestrator release PLUG-548 --no-adr <причина>`, затем раскатка плагина на стенды по обычному порядку |

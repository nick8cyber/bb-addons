# Договор приёмки — orchestrator: проверка спеки без лишних кругов и дефолт `prepareMinutes` (PLUG-555, волна 3, релиз Б1)

- **Вид работы:** правка плагина `plugins/bb-plugin-orchestrator/` (гейт спеки, docs-gate выкладки, настройка выкладки, перевыпуск сторожа).
- **Нормативный текст:** [docs/specs/orchestrator.md](../orchestrator.md) — ревизия `34.66`, §44.1–§44.7, ссылки §5.4, §18.4, §31.9; [docs/specs/orchestrator-release.md](../orchestrator-release.md) — ревизия `11.30`, §2 «Трёхсторонняя сверка» п.6 правила 2–3 и тест-план пп. 17–19, §2 «Проверки проекта» п.2 и п.5.
- **ADR:** [ADR-0065](../../adr/0065-orchestrator-release-three-way-docs-gate.md), раздел «Дополнение: PLUG-555».
- **Область кода (этап кода):**
  - `plugins/bb-plugin-orchestrator/src/spec-gate.ts` — трёхсторонняя сверка в `verifySpecBeforeCodeGate` (§44.1); `date:` и одинаковая правка ключа в проверке frontmatter, маркер цепочки в `tokenizeHeaderLine`, пометки сведения и перенумерация в `verifyAdditiveHeaderLineMerge` / `verifySingleConflictHunk` (правило 1) / `verifyConflictResolution` (§44.2 пп. 1–2, §44.4); `--no-renames` в `inspectSpecReviewRange` (§44.2 п.3); `isSpecGateExempt` [new] (§44.5 п.1);
  - `plugins/bb-plugin-orchestrator/src/release-config.ts` — дефолт `prepareMinutes` и предупреждение только для явного значения (§44.3);
  - `plugins/bb-plugin-orchestrator/src/watchdog.ts` — перевыпуск §5.4 через `isSpecGateExempt` (§44.5 п.2);
  - тесты — новые кейсы по §44.6; закоммиченная сборка плагина по обычному порядку проекта.
- **Не менять:** правило 4 release §2 п.6 (запрет смыслового слияния в теле); тексты и коды отказов гейта вне включённой трёхсторонней сверки; ключи локализации; схему БД; пределы `timing`.
- **Правки существующих тестов:** не ожидаются — известные кейсы (`tests/release-checks.test.ts` «PLUG-443 1», `tests/cli.test.ts`, `tests/commands.test.ts`) задают `prepareMinutes` явно или `checksMinutes` ≤ 15. Если найдётся тест без явного `prepareMinutes`, ждущий `rel.prepareFloor`, правится только это ожидание; остальное — вопрос координатору.

## Контракт изменения

1. **П1 — гейт до кода** (§44.1): трёхсторонняя сверка только при влитой и продвинувшейся `origin/<target>`; иначе прежнее строгое сравнение и прежние тексты.
2. **П2 — шапка и диапазон** (§44.2): `date:` как `updated:`; одинаковая правка одного ключа допустима; `--no-renames` во всех `git diff`/`git log`/`git diff-tree` диапазона ревью спеки.
3. **П3 — `prepareMinutes`** (§44.3): без явного значения — `max(DEFAULT_TIMING.prepareMinutes, checksMinutes + 5)` без предупреждения; предупреждение только для явного заниженного.
4. **П4 — две ревизии одной строки** (§44.4): маркер «предыдущая — » — отдельный токен; сведение с перенумерацией и пометками из закрытого перечня проходит docs-gate и гейт до кода без `spec_review`, в том числе с новым номером в чистых сегментах и в ядре перенумерованной стороны чисто аддитивного ханка; любая другая разница — отказ.
5. **П5 — перевыпуск на `spec`** (§44.5): исход перевыпуска сторожа и ручной раздачи с тем же маршрутом совпадает.

## Приёмка

- Регрессионный тест на каждый пункт — §44.6 пп. 1–5 и release тест-план пп. 17–19.
- `tsc --noEmit`, тесты плагина и `NODE_ENV=test bash scripts/check-changed-plugins.sh` зелёные; Zero-Leak чист.

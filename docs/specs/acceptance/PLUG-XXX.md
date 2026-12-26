# Договор приёмки — `provider-agy`: все формулировки квотного отказа agy текстом ответа, включая `⚠ 5-hour third-party usage limit reached` из agy 1.5.30 (PLUG-XXX)

- **Вид работы:** исправление распознавания (без смены архитектуры). agy 1.5.30 сообщает об исчерпанном 5-часовом окне моделей Claude/GPT новой строкой `⚠ 5-hour third-party usage limit reached. Switch to Gemini models or wait for your limit to reset. Resets in 4h15m11s.`; шаблоны знали только `⚠ Individual quota reached…` и `⚠ Third-party quota reached…`, поэтому тред на `claude-*` «отвечал» отказом пользователю и не переезжал на сиблинга со свободной квотой `3p`.
- **Нормативный текст:** обновлён до кода — `docs/specs/provider-agy-acp.md`, ревизия 35: §2.3 п. 13 (грамматика заголовка, квотная группа отказа, шаблон префикса для потокового удержания), §3 п. 1, §11 п. 14.
- **ADR:** отдельный не нужен: расширение грамматики выходит вместе с пулом аккаунтов, выкладка общая с [ADR пула](../../adr/00XX-provider-agy-account-pool-v2.md). Расширяется только список распознаваемых строк одного существующего маркера; автомат ротации §3, квотные группы §2.3 п. 16, ожидание короткого сброса [ADR-0072](../../adr/0072-provider-agy-rotation-reset-keepalive-and-short-wait.md), настройки, события и протоколы ACP / stream-json не меняются.
- **Область кода:**
  - `plugins/bb-plugin-provider-agy/src/accounts.ts` — грамматика заголовка: `AGENT_QUOTA_HEAD_WINDOWS`, `AGENT_QUOTA_HEAD_SCOPES`, `AGENT_QUOTA_HEAD_KINDS` [new], экспорт списка `AGENT_QUOTA_HEADS` [new], помощники `quotaHeadToken` [new] и `quotaHeadPrefixSource` [new]; `AGENT_QUOTA_MESSAGE_PATTERN` и `AGENT_QUOTA_PREFIX_PATTERN` строятся из `AGENT_QUOTA_HEADS` вместо литеральных регулярных выражений;
  - `plugins/bb-plugin-provider-agy/fake-agy-acp.mjs` — режим `quota-text-3p-5h` [new] (и метка `[[quota-text-3p-5h]]` в тексте запроса) с реальной строкой agy 1.5.30.
- **Не менять:** сигнатуры и правила `isAgentQuotaMessage` / `isAgentMarkerCandidate` (`trim()`, одна строка, ≤300 символов, посимвольный префикс) — меняется только список заголовков; сигнатуру и семантику `isAgentValidationMessage`; `AGENT_VALIDATION_PREFIX_PATTERN` и шаблоны служебной строки прерывания; буферизацию и удержание `item.textClose` в `plugins/bb-plugin-provider-agy/src/acp-wrapper.ts`; выбор квотной группы отказа (`effectiveFailureGroup`, договор [E1](PLUG-XXX-E1.md)) и постановку срока `markAccountQuotaCooldown` (§2.3 п. 16); разбор `Resets in …` и 30-минутный срок без него; порог ожидания `preserveContextWaitMinutes` / `AGY_PRESERVE_CONTEXT_MAX_WAIT_MS`; транспорт `AGY_TRANSPORT=stream-json`.
- **Область тестов:** новые проверки `usage-limit/…` [new] в `plugins/bb-plugin-provider-agy/harness-plug357.mjs`; новая проверка `models/third-party-usage-limit-text-cools-3p-and-moves` [new] в `plugins/bb-plugin-provider-agy/harness-rotation.mjs`; в `plugins/bb-plugin-provider-agy/harness-installs.mjs` — `AGY_PRESERVE_CONTEXT_MAX_WAIT_MS=0` для сценария [provider-agy-installs.md](../provider-agy-installs.md) §11 п. 6; регрессия — существующие проверки `third-party/…` и `models/third-party-quota-text-cools-3p-and-moves`, `harness-acp.mjs`.
- **Вне области:** пул аккаунтов и его ранжирование (§2.2), сверка через `/usage`, шаблоны квоты оркестратора (`BUILTIN_QUOTA_PATTERNS`, `COORDINATOR_QUOTA_PATTERNS`), ядро BB и другие плагины.

## Контракт изменения

1. **Грамматика (§2.3 п. 13).** Заголовок квоты — `[окно] [область] <вид>` без учёта регистра: окна `N-minute`, `N-hour`, `N-day`, `N-week`, `hourly`, `daily`, `weekly`, `monthly` или пусто; области `individual`, `third-party` или пусто; виды `quota reached`, `quota exceeded`, `quota exhausted`, `usage limit reached`, `usage limit exceeded`, `rate limit reached`, `rate limit exceeded`, `limit reached`. `AGENT_QUOTA_HEADS` — все 9 × 3 × 8 = 216 сочетаний; в регулярном выражении число окна — `\d+`, пробел — `\s+`.
2. **Полный маркер (§2.3 п. 13).** `isAgentQuotaMessage(text)` истинно, только если `text.trim()` — одна строка вида `^⚠\uFE0F?\s*(?:<заголовок>)\b[^\n]{0,300}$` (флаги `iu`). Проза с теми же словами, строка без ведущего `⚠` и многострочный текст — не отказ.
3. **Префикс для потокового удержания (§2.3 п. 13, буферизация п. 2).** `AGENT_QUOTA_PREFIX_PATTERN` — посимвольный шаблон `^\s*⚠\uFE0F?\s*` + префиксное дерево тех же заголовков, каждое продолжение необязательно: кандидат удерживается, пока ещё может стать заголовком (`"⚠ 5"`, `"⚠ 5-hour third-pa"`, `"⚠ Third-par"`), и расходится на первом лишнем символе (`"⚠ Note:"`, `"⚠ Third party"`, `"⚠ 5-hour window"`, `"⚠ Weekly report"`).
4. **Квотная группа (§2.3 п. 13, п. 16).** Охлаждаемую группу (`gemini` или `3p`) определяет `effectiveGroup` спецификации пула аккаунтов (§4.1, договор [E1](PLUG-XXX-E1.md)): однозначная область заголовка, а без неё — группа модели попытки; срок — заявленный `Resets in …`.
5. **Совместимость.** Прежние формы `⚠ Individual quota reached…` и `⚠ Third-party quota reached…` распознаются как раньше; поведение маркера `⚠ Verification Required` и служебной строки прерывания не меняется.

## Критерии приёмки (`Q1..Q4`)

Фикстуры: существующий поддельный agy (`plugins/bb-plugin-provider-agy/fake-agy-acp.mjs`) с режимом `quota-text-3p-5h` [new]; пул из четырёх аккаунтов фазы ACP набора `harness-rotation.mjs` (все с семейством `claude-test-model`); две установки фейка набора `harness-installs.mjs`.

| № | Пункт | Файл и проверка | Ожидание |
|---|---|---|---|
| Q1 | **Распознавание (контракт пп. 1–3, 5):** (а) строка agy 1.5.30 `⚠ 5-hour third-party usage limit reached. Switch to Gemini models or wait for your limit to reset. Resets in 4h15m11s.` — отказ и кандидат маркера (`usage-limit/full-message-is-quota`, `usage-limit/candidate-full`); (б) префиксы `"⚠ 5"`, `"⚠ 5-hour third-pa"` и полный заголовок `"⚠ 5-hour third-party usage limit reached"` удерживаются (`usage-limit/prefix-number`, `usage-limit/prefix-held`, `usage-limit/prefix-full`); (в) `⚠ Weekly usage limit reached…`, `⚠ 24-hour usage limit reached…`, `⚠ Daily quota exceeded…` — отказ (`usage-limit/weekly`, `usage-limit/24-hour-gemini`, `usage-limit/quota-exceeded`); (г) прежние формы `Individual`/`Third-party quota reached` распознаются (`usage-limit/old-wordings-kept` и существующие `third-party/…`); (д) проза, строка без `⚠` и многострочный текст — не отказ (`usage-limit/prose-not-quota`, `usage-limit/no-marker-not-quota`, `usage-limit/multiline-not-quota`); (е) `"⚠ 5-hour window"` не кандидат, `"⚠ Weekly report"` не префикс (`usage-limit/diverged-window`, `usage-limit/diverged-word`) | `plugins/bb-plugin-provider-agy/harness-plug357.mjs`: проверки `usage-limit/…` [new] и существующие `third-party/…` | `0 FAIL`, код возврата `0` |
| Q2 | **Сквозной сценарий (контракт п. 4, §11 п. 14):** тред `claude-test-model` на аккаунте в режиме `quota-text-3p-5h` — отказ проглочен (в `thread/delta` клиенту нет `usage limit reached`), ход `completed`; у аккаунта `quotaCooldowns.3p` до заявленного сброса (от 4,2 до 4,3 ч от текущего момента), группа `gemini` не охлаждена; ровно один новый `session/new` на сиблингах и строка `move m1 → m2/m3/m4 (quota)` в `acp-wrapper.log`; существующая проверка `models/third-party-quota-text-cools-3p-and-moves` зелёная | `plugins/bb-plugin-provider-agy/harness-rotation.mjs`: `models/third-party-usage-limit-text-cools-3p-and-moves` [new]; `npm run typecheck` и `bb plugin build .` перед запуском (набор импортирует `dist/host.js`) | `0 FAIL`, код возврата `0` |
| Q3 | **Немедленная ротация между установками (provider-agy-installs §11 п. 6):** с `AGY_PRESERVE_CONTEXT_MAX_WAIT_MS=0` (как в `harness-acp.mjs`) квота на `m1` переводит тред на `s2` другой установки: проверки `rotation m1 → s2 crossed installs`, `9.2 move log carries install=secondary`, `post-rotation session runs on fake-agy-secondary`; `harness-acp.mjs` без регрессий | `plugins/bb-plugin-provider-agy/harness-installs.mjs`, `plugins/bb-plugin-provider-agy/harness-acp.mjs` | `0 FAIL`, код возврата `0` |
| Q4 | **Зелёные проверки и гигиена:** `scripts/check-changed-plugins.sh` по `bb-plugin-provider-agy` проходит; `git diff --check` чист; `gitleaks` — 0 находок; в документах, коде и тестах нет внутренних имён хостов, IP-адресов, портов, домашних путей, адресов почты, меток реальных аккаунтов, идентификаторов тредов и проектов стенда, трейлеров соавторства; `spec_review` и ревью кода — `OK`; выкладка `release` в основную ветку — общая с ADR пула | раздел «Как проверять» | код `0`, `0` находок |

После выкладки в основную ветку (не проверка исполнителя): `bb plugin reload provider-agy`.

## Новые сущности

- `AGENT_QUOTA_HEADS` — экспортируемый список заголовков квоты в `plugins/bb-plugin-provider-agy/src/accounts.ts`; рядом внутренние `AGENT_QUOTA_HEAD_WINDOWS`, `AGENT_QUOTA_HEAD_SCOPES`, `AGENT_QUOTA_HEAD_KINDS`, `quotaHeadToken`, `quotaHeadPrefixSource`.
- Режим `quota-text-3p-5h` поддельного agy в `plugins/bb-plugin-provider-agy/fake-agy-acp.mjs`.
- Файл: `docs/specs/acceptance/PLUG-XXX.md` (этот договор).

Новых настроек, переменных окружения, событий, колонок и миграций задача не добавляет.

## Как проверять

Из `plugins/bb-plugin-provider-agy`:

```text
npm run typecheck
bb plugin build .
node harness-plug357.mjs
node harness-rotation.mjs
node harness-installs.mjs
node harness-acp.mjs
```

Из корня репозитория (где `<base>` — `origin/main` или базовый коммит ветки):

```text
scripts/check-changed-plugins.sh <base>
git diff --check <base>..HEAD
gitleaks git --log-opts="<base>..HEAD" --no-banner
```

Ожидание: все харнессы — `0 FAIL`, код возврата `0`; `npm run typecheck`, `bb plugin build .`, `check-changed-plugins.sh`, `git diff --check` и `gitleaks` возвращают код `0`.

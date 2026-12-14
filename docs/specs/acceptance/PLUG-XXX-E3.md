# Договор приёмки — `provider-agy`: маршрутизация пула v2 и стратегии выбора, этап Э3 (`PLUG-XXX-E3`)

Черновик. Номер задачи назначает владелец репозитория. При назначении файл переименовывается в `PLUG-<номер>.md`.

- **Вид работы:** новый выбор аккаунта на хранилище v2 без смены поведения по умолчанию. Стратегия по умолчанию `lru` (§3.4) воспроизводит прежний `pickAccount` из §2.2 спецификации ACP: старший свободный тир `priority`, LRU по общему `lastUsedMs` внутри тира, резерв нижних тиров, фолбэк ожидания внутри старшего присутствующего тира. `priority: 0` заменяется `enabled: false`. Стратегии `stay`, `first`, `spread`, `expiring-first` и слои порога — опции. Выбор строит v2 в памяти, файл пула остаётся v1: миграцию фиксирует только первая административная запись (Э6).
- **Нормативный текст:** `docs/specs/provider-agy-account-pool.md` (ревизия 4) — §3.1 п. 4, §3.4, §5 целиком, §6 (таблица: `thread/start`, ротация, каталог моделей; выключенный владелец закреплённой беседы — этапы Э4a и Э4b); `docs/specs/provider-agy-acp.md` (ревизия 33) — §2.2.
- **ADR:** [ADR-00XX](../../adr/00XX-provider-agy-account-pool-v2.md), решения 1 и 2; уточняет п. 4 [ADR-0030](../../adr/0030-provider-agy-model-aware-accounts.md), уточняет [ADR-0033](../../adr/0033-provider-agy-installs.md).
- **Область кода:** `plugins/bb-plugin-provider-agy/src/pool-routing.ts` (`pickPoolAccount` [new], `selectFromPoolSnapshot` [new], `computeActiveGroups` [new], `reserveFirstTurn` [new], `recordRoutingDispatchLocked` [new], `updateRoutingCursor` [new], чтение `accounts-routing.json` и `accounts-usage.json`), `plugins/bb-plugin-provider-agy/src/pool-state.ts` (`readLockedRoutingView` [new], v2 в памяти для выбора), подключение выбора в `plugins/bb-plugin-provider-agy/src/acp-wrapper.ts` и `plugins/bb-plugin-provider-agy/src/provider-bridge.ts`, каталожный опрос.
- **Не менять:** шим и его окружение, правила ожидания ADR-0072, классификатор отказов, формат `accounts-models.json`.
- **Область тестов:** `plugins/bb-plugin-provider-agy/harness-pool-routing.mjs` (тесты стратегий и порога, новые тесты `lru` и тиров), сценарий ротации по трём HOME в `plugins/bb-plugin-provider-agy/harness-acp-sessions.mjs`, сценарий пустого пула в `plugins/bb-plugin-provider-agy/harness-stream-json-sessions.mjs`; сценарии тиров main в `plugins/bb-plugin-provider-agy/harness-local-state.mjs` и `plugins/bb-plugin-provider-agy/harness-pool.mjs` без изменения ожидаемых меток; перевод прочих фикстур на v2 по §11.2.
- **Вне области:** барьеры допуска и обработка выключенного владельца закреплённой беседы (Э4a, Э4b), производитель снимка `/usage` (Э5), RPC, CLI и UI (Э6).

## Контракт изменения

1. **v2 в памяти (§3.1 п. 4).** Выбор читает v1 как v2 в памяти, `priority: 0` — как `enabled: false`. Записи моста при выборе и ротации (отметки, кулдауны, пины, `accounts-routing.json`) не фиксируют миграцию, над v1 общий файл остаётся v1 в прежнем формате. Владелец уплотняет видимый префикс по своему инвентарю, спутник на v2 использует канонический префикс владельца.
2. **Отбор (§5 п. 1).** Исключаются disabled, parked, локально недоступные install и HOME, подтверждённо неподходящие по модели, исходный владелец при принудительном переезде и уже отвергнутые в этом цикле. `pickPoolAccount` возвращает свободную метку либо кандидата ожидания с ближайшим сроком.
3. **Слои (§5 п. 2).** Сначала модельная пригодность (ADR-0030), затем старший тир `priority` среди свободных кандидатов (нижние тиры — резерв, правило одно для всех стратегий), затем квота группы внутри тира: ниже порога, unknown, на пороге или выше. Порог не переводит выбор в нижний тир. Без снимка `/usage` все аккаунты в слое unknown.
4. **Стратегии (§5 п. 3, §3.4).** По умолчанию `lru`: наименьший общий `lastUsedMs` аккаунта (без разделения на группы), охлаждение — по группе модели. Опции: `stay` (курсор по группе с переходом через начало), `first`, `spread` (60 минут, темп, давность), `expiring-first`. Tie-break — `order`, затем метка. Курсоры и минутная статистика — в `accounts-routing.json`. Кандидат ожидания — ближайший срок внутри старшего присутствующего тира (§5 п. 1).
5. **Пустой пул.** Все выключены или пул пуст — прежний fallback direct/relay для незакреплённого старта (§2).

## Критерии приёмки (`H1..H7`)

Имена харнессов и тестов в таблице — целевые нейтральные имена. Соответствие именам эталонной реализации — таблица в §9.5 спецификации пула, остальные имена совпадают с эталоном.

| № | Пункт | Файл и проверка | Ожидание |
|---|---|---|---|
| H1 | **`lru` по умолчанию воспроизводит main (§3.4, §5) — новая проверка, в эталоне отсутствует:** сценарии тиров main проходят под стратегией по умолчанию без изменения ожидаемых меток: старший тир первым, LRU внутри тира с tie-break, низший тир при охлаждённом старшем, `priority: 0` (после миграции `enabled: false`) не выбирается и не участвует в фолбэке, некорректный и отсутствующий `priority` — тир по умолчанию, выбор по модели раньше тира; setup допускается перевести на v2-фикстуру с сохранением тиров | `harness-local-state.mjs`: сценарии `priority/highest-tier-picked-first`, `priority/equal-priority-lru-and-tiebreak`, `priority/cooled-higher-tier-yields-to-lower`, `priority/zero-never-picked-and-not-in-fallback`, `priority/invalid-or-missing-defaults-to-10`; `harness-pool.mjs`: сценарии `models/priority-zero-never-polled`, `models/common-model-picks-priority`, `models/common-model-cooldown-falls-to-sibling`, `models/common-model-uncooled-returns-to-priority`, `models/pick-sole-supporter-beats-priority` (имена из main; в эталоне эти сценарии переписаны) | `ok`, `0 FAIL` |
| H2 | **Резерв и порог в `lru` (§5 пп. 1–2, §4.2) — новая проверка, в эталоне отсутствует:** аккаунт нижнего тира выбирается, только когда все кандидаты тиров выше охлаждены по группе модели; аккаунт старшего тира на пороге или выше выбирается раньше свободного аккаунта нижнего тира с запасом; внутри тира слои ниже порога → unknown → на/выше, внутри слоя — наименьший `lastUsedMs`; без снимка `/usage` и при устаревшем снимке выбор совпадает с прежним `pickAccount`; `lastUsedMs` общий для групп, а охлаждённый по `3p` аккаунт остаётся кандидатом `gemini`; кандидат ожидания при охлаждённом пуле — ближайший срок внутри старшего присутствующего тира; тир так же отсекает нижние тиры у `stay`, `first`, `spread` и `expiring-first`; `computeActiveGroups` отмечает выбранную метку `lru` | `harness-pool-routing.mjs`: новые тесты [new] (имена задаёт исполнитель этапа) | `ok` |
| H3 | **Стратегии-опции (§5 п. 3):** `stay` держит курсор, курсор `3p` не зависит от `gemini`, при выключении или охлаждении переходит дальше с переходом через начало и не возвращается к восстановленному аккаунту; `first` берёт минимальную позицию; `spread` учитывает только последние 60 минут (без будущих и старых ключей), затем темп по самому длинному окну; `expiring-first` — ближайший reset, неизвестный reset в конце. Стратегия в тесте задаётся явно | `harness-pool-routing.mjs`: тест «strategies stay wrap/persistence, first, spread, and expiring-first across both groups» | `ok` |
| H4 | **Слои и порог (§5 п. 2):** граница `0.98` попадает в верхний слой, unknown между слоями, исчерпание чужой группы не влияет, все выше порога продолжают участвовать, устаревшее окно возвращается в unknown, пороги `0` и `1`; модельная пригодность раньше квотных слоёв (свободный `supports` у порога выигрывает у unknown с запасом); кандидат ожидания при охлаждённом пуле; `computeActiveGroups` отмечает первый слой для `spread` и одну метку для остальных стратегий. Фикстура эталона — один тир | `harness-pool-routing.mjs`: тест «threshold boundaries (0, 0.98, 1), unknown middle layer, staleness, and model support priority» | `ok` |
| H5 | **Ротация в ACP (§5, §6):** ход Claude обходит три HOME подряд, сохраняя группу `3p` и предел попыток; Gemini на охлаждённых по 3P аккаунтах остаётся свободным | `harness-acp-sessions.mjs`: тест «ACP group isolation, 3-account rotation, mismatch headers, and Claude->Gemini->Claude switch», часть 1 | `ok` |
| H6 | **stream-json и регрессия (§2, §11.2):** пустой пул в stream-json уходит в direct/relay; прочие существующие харнессы, чей setup задаёт v1-приоритет (`harness-rotation.mjs`, `harness-acp.mjs`, `harness-plug357.mjs`, `harness-quota-reconcile.mjs`), проходят под стратегией по умолчанию либо переведены на v2-фикстуры с сохранением тиров; явная стратегия задаётся только там, где сценарий проверяет её, без ослабления прочих assertions | `harness-stream-json-sessions.mjs`: тест «stream-json: direct/relay empty pool + Claude->Gemini->Claude preserves 3p block», часть пустого пула; перечисленные харнессы целиком | `ok`, `0 FAIL` |
| H7 | **Зелёные проверки и гигиена:** `npm run typecheck`, `bb plugin build .` и все харнессы §11.2 проходят; `scripts/check-changed-plugins.sh` зелёный; `gitleaks` — 0 находок; в документах, коде и тестах нет внутренних имён хостов, IP-адресов, портов, домашних путей, идентификаторов тредов и проектов стенда, трейлеров соавторства; `spec_review` и ревью кода — `OK` | раздел «Как проверять» | код `0`, `0` находок |

## Новые сущности

- Значение стратегии `lru` [new]; функции выбора в `plugins/bb-plugin-provider-agy/src/pool-routing.ts`: `pickPoolAccount` [new], `selectFromPoolSnapshot` [new], `computeActiveGroups` [new], `reserveFirstTurn` [new], `recordRoutingDispatchLocked` [new], `updateRoutingCursor` [new]; `readLockedRoutingView` [new] в `plugins/bb-plugin-provider-agy/src/pool-state.ts`.
- Локальный файл `accounts-routing.json` [new] (`active`, `activity`, `minuteCounts` [new]).
- Файл: `docs/specs/acceptance/PLUG-XXX-E3.md` [new] (этот договор).

## Как проверять

Размеченного блока команд для узла `checks` в договоре нет намеренно (команды запускаются из каталога плагина).

Из `plugins/bb-plugin-provider-agy`:

```text
npm run typecheck
bb plugin build .
node --test harness-pool-routing.mjs harness-acp-sessions.mjs harness-stream-json-sessions.mjs harness-state-v2.mjs harness-state-v2-locks.mjs
node harness-pool.mjs
node harness-local-state.mjs
node harness-plug357.mjs
node harness-rotation.mjs
node harness-acp.mjs
node harness-quota-reconcile.mjs
```

и остальные харнессы спецификации пула §11.2. Из корня репозитория:

```text
scripts/check-changed-plugins.sh <base>
git diff --check <base>..HEAD
gitleaks git --log-opts="<base>..HEAD" --no-banner
```

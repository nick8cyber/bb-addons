# Приёмка PLUG-668. `bb-plugin-usage-pro` `0.2.3`: устранить `Couldn’t load usage.` на мобильном/PWA и долгие подвисания `getUsage` (SWR + Single-Flight + кэш)

Нормативный текст — [usage-pro-all-machines.md](../usage-pro-all-machines.md) §3.4, §4.3, §5 и §7.3, с сохранением совместимости с [usage-pro-claude-key-toggle.md](../usage-pro-claude-key-toggle.md). При расхождении договора со спекой верна спека.

> [!WARNING]
> Код по этому договору не начинается, пока спека не прошла `spec_review` и `design_check`.

> [!CAUTION]
> **Железный запрет безопасности.** Ни в коде, ни в unit-тестах, ни в Playwright, ни при выкладке нельзя вызывать живой RPC `claudeKey.set` и менять живой `~/.claude/settings.json`. Контрольная сумма `sha256sum ~/.claude/settings.json` фиксируется до начала работ и обязана побайтно совпасть после всех проверок и после `bb plugin reload usage-pro`.

## Контекст и 4 доказанные причины сбоя

1. **Мёртвая блокировка при открытии поповера (`Ym` в `app.bundle.js`):** `useEffect` выходил при `S === null || scopeIds === null`, поэтому после фонового сбоя (`Cu.data === null`) открытие поповера делало `0` запросов.
2. **Обрыв мобильного сокета при блокировке экрана / пробуждении (`p0`, `refresh-usage`):** `TypeError: Load failed` в скрытой вкладке записывал `Cu.error`; пробуждение `< 5 мин` не повторяло запрос при `data === null || error !== null`; пробуждение `>= 5 мин` било в ещё не восстановившийся сокет без дебаунса и автоповторов; при холодном `force: false` флаг `isRefreshing === false` показывал `No usage sources available.` вместо `Loading usage…`.
3. **Нет `localStorage`-кэша снимка:** после выгрузки вкладки мобильным браузером `Cu.data` сбрасывался в `null`.
4. **Серверные подвисания `getUsage` (`14.5–70.1 s`):** `markDirty()` в `dist/provider-usage-base.js` сбрасывал `loadedAt = 0` на каждый `thread.idle` и `thread.failed`.

## База и границы файлов

- **База `origin/main`:** `489c6574b8d023bd91e55570142eafb9aa051f94`.
- **Этап `spec`:** только `docs/specs/usage-pro-all-machines.md` и `docs/specs/acceptance/PLUG-668.md` [new].
- **Этап `code`:** только файлы внутри `plugins/bb-plugin-usage-pro/`:

| Файл | Что меняется |
|---|---|
| `usage-fast-cache.ts` [new] | Серверный SWR (`SWR_FAST_BUDGET_MS = 2_500`, `SWR_MAX_STALE_MS = 30 * 60_000`), Single-Flight для `force === false`, кэш в памяти (`scopeCache`, `fullSnapshot`) и в `bb.storage.kv` (`"usage-snapshot:v1"`, валидация `providerUsageRpcContract.getUsage.output.safeParse`, fail-open), проверка покрытия узкого скоупа. |
| `usage-fast-cache.test.ts` [new] | Unit-тесты серверного кэша, SWR, Single-Flight, KV fail-open, `force === true`, покрытия узкого скоупа и прокси `server.ts`. |
| `server.ts` | Тонкий `Proxy` над `bb` для `providerUsagePlugin(proxiedBb)`, перехватывающий `bb.rpc.register` для `getUsage` и оборачивающий его в `wrapGetUsageWithFastCache`. `registerCreditRetry(bb)` и `registerClaudeKey(bb)` получают оригинальный `bb`. |
| `app.bundle.js` | Клиентская устойчивость §3.4: `localStorage`-кэш (`bb_usage_pro_snapshot_v1`, TTL `6 ч`), гидратация `Cu.data` и `Vm`, восстановление `Ym`, честный `isRefreshing`, клиентский Single-Flight, до 2 автоповторов (`1_200 мс`, `3_000 мс`), подавление ошибки в скрытой вкладке + `needsWakeRefresh`, дебаунс пробуждения `400 мс` в `refresh-usage`, кнопка «Повторить» (`data-usage-pro-retry=""`), `ClaudeKeyToggle` при `g?.id === "claude-code" \|\| g === null`. |
| `app.css` *(при необходимости)* | Стили кнопки `data-usage-pro-retry=""` (высота `36–44px`, токены хоста, контраст `≥ 4.5:1`), без поломки правил `20rem` и портала `ClaudeKeyToggle`. |
| `usage-mobile-resilience.test.ts` [new] | Unit-тесты всех клиентских веток §3.4. |
| `package.json` | Версия `0.2.2 → 0.2.3`, без новых зависимостей. |
| `README.md` | Описание серверного SWR/Single-Flight/KV-кэша и клиентской устойчивости на мобильном/PWA. |
| `dist/` | Только пересборка через `npm run build` (с нормализацией sourcemaps). |

- **Запрещено трогать на этапе `code`:** `plugins/bb-plugin-usage-pro/dist/provider-usage-base.js`, `plugins/bb-plugin-usage-pro/credit-retry.ts`, `plugins/bb-plugin-usage-pro/claude-key.ts`, `docs/**`, соседние плагины.

## Критерии приёмки

### А. Серверный SWR, Single-Flight и KV-кэш (`usage-fast-cache.ts`, `server.ts`)

| № | Критерий | Ожидание |
|---|---|---|
| AC-1 | Прокси в `server.ts` без правки базы | `server.ts` перехватывает `bb.rpc.register` для `getUsage` при передаче `proxiedBb` в `providerUsagePlugin` и оборачивает обработчик в `wrapGetUsageWithFastCache(..., { storageKv: bb.storage?.kv, log: bb.log })`. `dist/provider-usage-base.js`, `credit-retry.ts` и `claude-key.ts` не изменены. |
| AC-2 | Single-Flight для `force === false` | Параллельные вызовы `getUsage` с `force: false` и одинаковым нормализованным `scopeKey` (`machineIds` в разном порядке, например `["b", "a"]` и `["a", "b"]`, или `null`) вызывают `baseGetUsage` ровно `1` раз и получают согласованный результат; после завершения `inFlight` очищается. |
| AC-3 | SWR в пределах бюджета (`≤ 2_500 мс`) | Если `baseGetUsage` при `force: false` отвечает быстрее `SWR_FAST_BUDGET_MS` (`2_500 мс`), возвращается свежий снимок, таймер бюджета очищается в `finally`, `scopeCache` (и `fullSnapshot` + KV при полном запросе) обновляются. |
| AC-4 | SWR при превышении бюджета (`> 2_500 мс`) | При наличии неистёкшего (`≤ 30 мин`) кэша с `machines.length > 0` и медленном `baseGetUsage` (`> 2_500 мс`) вызов `force: false` немедленно по таймауту бюджета возвращает `fallback.snapshot` и пишет предупреждение в `log.warn`; фоновый `baseGetUsage` завершается без `UnhandledPromiseRejection` и обновляет кэш/KV для последующих запросов. |
| AC-5 | Отказ `baseGetUsage` при `force === false` | Если `baseGetUsage` бросает исключение при наличии неистёкшего фолбэка, возвращается `fallback.snapshot` с `log.warn`. Если фолбэка нет (холодный старт или кэш старше `30 мин`), исключение пробрасывается вызывающему. |
| AC-6 | Персистентный KV `"usage-snapshot:v1"` и fail-open | Полный успешный ответ (`machineIds: null, providerId: null, machines.length > 0`) сохраняется в `bb.storage.kv` под ключом `"usage-snapshot:v1"` как `{ savedAtMs, snapshot }`. После холодного рестарта (пустой `fullSnapshot`) кэш лениво читается из KV один раз, валидируется через `providerUsageRpcContract.getUsage.output.safeParse`; битый JSON, несоответствие схеме, просроченный `savedAtMs > 30 мин` и исключения `storageKv.get`/`set` обрабатываются fail-open с `log.warn` без падения RPC. |
| AC-7 | Проверка покрытия узкого скоупа (`machineIds`/`providerId`) | `exactCached` из `scopeCache` используется напрямую. `fullCached` подставляется для узкого запроса **только** если все запрошенные `machineIds` есть в `fullCached.snapshot.machines`, а при `providerId !== null` хотя бы у одной машины запрошенной области есть запись этого `providerId`; при совпадении возвращается `fullCached.snapshot` целиком (не вырезая остальные машины и вкладки). Если запрошена машина или провайдер, отсутствующие в `fullCached`, фолбэк не подставляется и ожидается живой `baseGetUsage`. Частичный ответ не перезаписывает `fullSnapshot` и KV. |
| AC-8 | Ручное обновление `force === true` | Вызов с `force: true` не обрезается по `2_500 мс`, не подменяет отказ устаревшим фолбэком и не делит `inFlight` с `force: false`: всегда ждёт живой `baseGetUsage` и при успехе (`machines.length > 0`) обновляет кэш (и KV при полном скоупе). |

### Б. Клиентская устойчивость (`app.bundle.js`, `app.css`)

| № | Критерий | Ожидание |
|---|---|---|
| AC-9 | `localStorage`-кэш и fail-open | Ключ `"bb_usage_pro_snapshot_v1"`, TTL `21_600_000 мс` (6 ч), валидация `zm.safeParse`. Сохраняется при полном и частичном успешном `p0` с `machines.length > 0` (и непустом ответе `Vm`). Просроченный снимок (`> 6 ч`), битый JSON, ошибка схемы и исключение `localStorage` (`SecurityError`/`QuotaExceededError`) безопасно игнорируются. |
| AC-10 | Гидратация `Cu.data` и `Vm` | При наличии валидного снимка в `localStorage` модуль стартует с заполненным `Cu.data`, а `Vm` инициализирует `machines` из кэша. Фоновое обновление в `refresh-usage`, `Ym` и `Vm` при этом не отменяется. |
| AC-11 | Открытие поповера `Ym` после сбоя | При `r === false` эффект выходит. При `r === true` и `S === null \|\| scopeIds === null` эффект **не выходит** и сразу вызывает `p0({ force: false, machineIds: null, providerId: null, maxAgeMs: Ft })` при монтировании, на `focus`, `online` и по интервалу `Ft`. При `S !== null && scopeIds !== null` открытие с `t.error !== null` тоже сразу запускает `p0` (без включения `t.error` в зависимости эффекта и без бесконечного цикла при повторном отказе). |
| AC-12 | Честный индикатор `isRefreshing` | При холодном старте (`Cu.data === null`) и вызове `p0` с `force: false` выставляется `isRefreshing: true`, и `Ym` показывает `Loading usage…`, а не `No usage sources available.`. По завершении всех запросов `isRefreshing` возвращается в `false`. |
| AC-13 | Клиентский Single-Flight (`force === false`) | Параллельные вызовы `p0` с `force: false` и одинаковым нормализованным `[t, r]` (или при активном полном запросе) выполняют ровно `1` сетевой `fetch`. `force: true` всегда идёт отдельным запросом. |
| AC-14 | Автоповторы в `p0` | При сетевом сбое (`TypeError: Load failed`) или HTTP `502`/`503`/`504` в видимой вкладке при `!u?.aborted` выполняются до `2` автоповторов через `1_200 мс` и `3_000 мс` (до `3` попыток). Прерывание `u` во время паузы немедленно отменяет таймер без записи `Cu.error`. Переход вкладки в `"hidden"` во время паузы отменяет повтор, не пишет `Cu.error` и взводит `needsWakeRefresh = true`. HTTP `400`/`404` не ретраятся. |
| AC-15 | Подавление ошибки в скрытой вкладке | Сбой `p0` при `document.visibilityState === "hidden"` (и `!u?.aborted`) не записывает `Cu.error`, сохраняет прежний `Cu.data` и взводит `needsWakeRefresh = true`. Успешный ответ сбрасывает `needsWakeRefresh = false`. |
| AC-16 | Пробуждение и дебаунс в `refresh-usage` | При `visibilitychange -> visible`, `focus` и `online` в видимой вкладке при `Cu.data === null \|\| Cu.error !== null \|\| needsWakeRefresh \|\| Date.now() - m >= wt` планируется один запрос через дебаунс `400 мс`. Залп событий `visibilitychange` + `focus` + `online` схлопывается в `1` вызов `p0`. Повторное скрытие вкладки до истечения `400 мс` отменяет таймер и сохраняет `needsWakeRefresh`. Все слушатели (`visibilitychange`, `blur`, `focus`, `online`) и таймеры очищаются при размонтировании. |
| AC-17 | Кнопка «Повторить» | При `t.data === null && t.error !== null && !t.isRefreshing` в `[role="tabpanel"]` поповера `Ym` отображается кнопка `button[data-usage-pro-retry]` с подписью «Повторить» и высотой `36–44px` (`min-h-9`). Клик вызывает `p0({ force: true, machineIds: null, providerId: null, maxAgeMs: 0 })`. При `t.isRefreshing === true` или `t.data !== null` кнопка скрыта. |
| AC-18 | `ClaudeKeyToggle` при `g === null` | В нижнем слоте корня `Ym` (вне `[role="tabpanel"]`) `ClaudeKeyToggle` монтируется при `g?.id === "claude-code" \|\| g === null` и отсутствует на вкладках других провайдеров (`codex`, `agy`, `acp-devin`, `acp-argon`). Все инварианты `usage-pro-claude-key-toggle.md` (скрытие при `available !== true`, окно подтверждения для `claudeKey.set`, ноль автомутаций) сохраняются. |

### В. Изолированный Playwright, регрессия, сборка и безопасность

| № | Критерий | Ожидание |
|---|---|---|
| AC-19 | Вьюпорты и темы Playwright | Изолированная страница с реальными `dist/app.js` и `dist/app.css` и замоканными RPC `/api/v1/plugins/usage-pro/rpc/*` проверена на мобильных `375×812` и `390×844` в темах `arctic-dark` и `arctic-light`, а также на `1280×800`: (1) холодная загрузка показывает `Loading usage…`, затем карточки; (2) состояние `data === null && error !== null` показывает «Повторить» (`36–44px`, без обрезки и горизонтального скролла, контраст `≥ 4.5:1`) и клик по ней успешно восстанавливает карточки; (3) гидратация из `localStorage` сразу рендерит карточки без мигания `No usage sources available.`; (4) при `g === null` и `claudeKey.status -> available: true` переключатель доступен в нижнем слоте. |
| AC-20 | Ноль обращений к `claudeKey.set` | В перехватчике Playwright счётчик запросов к `/api/v1/plugins/usage-pro/rpc/claudeKey.set` равен `0`; непойманных запросов к серверу нет. |
| AC-21 | Тесты и регрессия | `npm test` в `plugins/bb-plugin-usage-pro/` проходит целиком: сохранены все `337` прежних тестов (включая `usage-sourcemaps.test.ts`, `usage-app-schema.test.ts`, `claude-key-ui.test.ts`, `usage-all-machines.test.ts`, `usage-integration.test.ts`) и добавлены зелёные `usage-fast-cache.test.ts` и `usage-mobile-resilience.test.ts`. |
| AC-22 | Типы и сборка | `npm run typecheck` и `npm run build` завершаются с кодом `0`. В `package.json` и `dist/app.meta.json` версия `0.2.3`; `dist/` синхронен с исходниками, `dist/server.js.map` без абсолютных и убегающих путей. |
| AC-23 | Неизменность `~/.claude/settings.json` | Контрольная сумма `sha256sum ~/.claude/settings.json` до начала работ, после проверок `code` и после `bb plugin reload usage-pro` совпадает побайтно. |
| AC-24 | Выкладка и перезагрузка плагина | После `release` в `main` выполняется `bb plugin reload usage-pro`; плагин загружен в версии `0.2.3`, `getUsage` отвечает без подвисаний. |
| AC-25 | Zero-Leak | В изменённых документах, коде, тестах, снимках и сообщениях коммитов нет идентификаторов тредов, адресов и портов стендов, email, хостовых путей и секретов. |

## Проверки этапа `spec`

Из корня репозитория после локального коммита:

```text
node scripts/check-docs-emails.mjs
git diff --check origin/main
git diff --name-only origin/main
gitleaks git --log-opts="origin/main..HEAD" --no-banner
```

Список изменённых файлов содержит только два документа этапа `spec` (`docs/specs/usage-pro-all-machines.md` и `docs/specs/acceptance/PLUG-668.md`). Относительные ссылки между ними ведут на существующие файлы и разделы. `git status --short` пуст.

## Проверки этапа `code`

Из `plugins/bb-plugin-usage-pro/`:

```text
npm test
npm run typecheck
npm run build
```

Из корня репозитория после локального коммита:

```text
NODE_ENV=test bash scripts/check-changed-plugins.sh origin/main
node scripts/check-docs-emails.mjs
git diff --check origin/main
gitleaks git --log-opts="origin/main..HEAD" --no-banner
```

Дополнительно в отчёте этапа `code`:
- результаты изолированного Playwright (AC-19, AC-20) со сценарием и снимками вне репозитория;
- подтверждение совпадения `sha256sum ~/.claude/settings.json` до и после всех проверок (AC-23).

## Гигиена коммитов и выкладка

- Коммиты локальные, без push и PR, под автором из конфигурации репозитория, без обхода хуков, трейлеров соавторства и ссылок на внутренние треды.
- После ревью и `release` в `main` — `bb plugin reload usage-pro` и повторная сверка `sha256sum ~/.claude/settings.json`.

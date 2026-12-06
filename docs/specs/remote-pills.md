---
title: Нативные чипы для ссылок на треды удалённых серверов BB и inline-упоминаний
status: approved
owner: coordinator
date: 2026-11-29
updated: 2026-12-06
tags: [bb, plugins, ui, links, remote-pills]
---

# Нативные чипы для ссылок на треды удалённых серверов BB

## 1. Запрос владельца

При работе с несколькими изолированными инстансами BB ссылки на треды другого сервера не могут записываться через `@thread:<id>` (локальный роутер ведёт на текущий сервер и отдаёт 404), а обычная Markdown-ссылка `[...](https://...)` или вложенный `<code>` рендерятся как подчёркнутый HTML-текст либо прямоугольный блок кода. Требуется, чтобы ссылки на удалённые треды выглядели визуально идентично штатным круглым чипам `.prompt-mention-pill` и открывались в один клик.

## 2. Поведение

Плагин `remote-pills` (пакет `bb-plugin-remote-pills`, каталог `plugins/bb-plugin-remote-pills`) декорирует внешние ссылки на треды BB внутри сообщений таймлайна и превью Markdown:

| Входной формат в сообщении | Отображение в UI | Поведение при клике |
| --- | --- | --- |
| `[work · thr_demo01](https://work.getbb.app/projects/proj_demo01/threads/thr_demo01)` | Скруглённая капсула с иконкой `UserRound` и текстом `work · thr_demo01` | Штатный переход BB (встроенный браузер при `openLinksInAppBrowser = true`) |
| Голый URL `https://work.getbb.app/projects/proj_demo01/threads/thr_demo01#msg=42` | Скруглённая капсула `work · thr_demo01 · #42` | Тот же штатный переход по полному `href` |
| Ссылка на собственный туннель `http://127.0.0.1:38887/projects/proj_a/threads/thr_b` | Скруглённая капсула `127.0.0.1:38887 · thr_b` | Тот же штатный переход по `href` |
| Локальная ссылка того же `origin` или не-тред URL | Не изменяется | Штатное поведение BB |

## 3. Устройство и ограничения

> [!IMPORTANT]
> Контент-скрипт никогда не перемещает, не оборачивает и не заменяет дочерние DOM-узлы внутри `<a>`, принадлежащие React, чтобы исключить ошибки согласования VDOM (`removeChild`).

1. **Граница распознавания (`pills.ts`):** принимаются только `http:` и `https:` URL с `url.origin !== window.location.origin` и путём `/projects/<projectId>/threads/thr_<id>` либо `/threads/thr_<id>` (опционально с якорем `#msg=<seq>`). Для доменов `<handle>.getbb.app` метка хоста сокращается до `<handle>`.
2. **Атрибутное декорирование (`browser.ts`):** `MutationObserver` и первичный проход обрабатывают `a[href*="/threads/thr_"]` внутри `[data-markdown-preview], [data-timeline-row-id]`, исключая композер, навигацию, хедеры и кнопки (`button`, `[role='button']`, `[data-slot='button']`, `.prompt-mention-pill`). Выставляются только `data-bb-remote-pill="inline" | "compact"`, `data-bb-remote-pill-label` и `title`; при `abort` все атрибуты восстанавливаются до исходных значений.
3. **Геометрия и тема (`app.css`):** повторяет штатный `.prompt-mention-pill` (`display: inline-flex`, `align-items: baseline`, `vertical-align: baseline`, `gap: calc(var(--spacing) * 0.5)`, `padding-block: 0.5`, `pl-1`, `pr-1.5`, `font-size: var(--text-xs)`, `line-height: calc(var(--spacing) * 4)`, `--pill-surface`, `--pill-surface-border`, `--pill-shadow`, `--pill-foreground`, `:hover` через `--pill-surface-selected`). На самом `<a>` не задаётся `overflow: hidden`, чтобы CSS Flexbox сохранял выравнивание по текстовой базовой линии, а не по нижнему краю рамки. Иконка `UserRound` рисуется через `::before` с `mask-image` и `background-color: var(--pill-icon)`.

## 4. Проверка и приёмка

- [x] Проверены разбор `*.getbb.app`, кастомных туннельных хостов/портов, якоря `#msg=<seq>`, отсев локального `origin` и опасных схем (`javascript:`).
- [x] Проверено визуальное совпадение базовой линии и высоты чипа рядом с нативным локальным `@thread:<id>` в реальном окне `bb.app`.
- [x] `tsc --noEmit`, модульные тесты (`node:test`), `bb plugin build` и `scripts/check-changed-plugins.sh` проходят без ошибок.

## 5. Упоминания `@thread:…` внутри inline-кода (PLUG-490)

### 5.1. Постановка и почему штатный BB это не делает

Агенты нередко оборачивают локальные упоминания тредов в обратные кавычки: `` `@thread:thr_demo01` `` или `` `@thread:thr_demo01#msg=42` ``. Штатный Markdown-пайплайн BB в `ThreadDetailView`:
- преобразует неэкранированный `@thread:<id>` (и голый `` `thr_<id>` `` без префикса `@thread:`) в компонент упоминания (`bb-thread-mention`), который рендерится как `<a class="prompt-mention-pill inline-flex max-w-full items-baseline gap-0.5 rounded-full border py-0.5 pl-1 pr-1.5 text-xs leading-4 align-baseline ...">`;
- **не преобразует** `` `@thread:thr_<id>` `` внутри `inlineCode`, поэтому пользователь видит обычный серый моноширинный `<code>` без кликабельности (что особенно неудобно на мобильном клиенте).

Решение реализуется алгоритмически в `plugins/bb-plugin-remote-pills` (правила и инструкции агентам не меняются).

### 5.2. Как штатный BB строит маршрут, внешний вид и переход

По анализу клиентского бандла BB:
1. **Маршрут и якорь сообщения:**
   - для личного проекта (`projectId === "proj_personal"`): `/threads/<threadId>` (с сообщением — `/threads/<threadId>#msg=<N>`);
   - для любого другого проекта (`projectId !== "proj_personal"`): `/projects/<projectId>/threads/<threadId>` (с сообщением — `/projects/<projectId>/threads/<threadId>#msg=<N>`).
   - **Критичное ограничение BB:** `ThreadDetailView` сверяет `thread.projectId` с `projectId` из URL (для `/threads/:threadId` роутер подставляет `"proj_personal"`). Если перейти по `/threads/<threadId>` на тред из другого проекта, BB покажет **`Not found`**. Поэтому перед переходом необходимо знать реальный `projectId` треда.
2. **Резолв `projectId` и заголовка (`label`):**
   - штатный клиент BB использует `POST /api/v1/threads/resolve-mentions` с телом `{ threadIds: string[] }` (до 32 ID за запрос, каждый ID валидируется сервером по схеме `^thr_[23456789abcdefghijkmnpqrstuvwxyz]{10}$`), возвращающий `Array<{ threadId, projectId, label }>`.
   - плагин использует тот же endpoint с кэшем в памяти (без чтения `projectId` из ссылок DOM, чтобы исключить подстановку проекта из чужих или невалидных ссылок).
3. **Скролл к `#msg=<N>`:** `SearchMessageLocationProvider` в `ThreadDetailView` читает `pathname + search + hash` из React Router location (и `location.key`) и автоматически прокручивает таймлайн к сообщению `seq = N` с подсветкой.
4. **SPA-переход на десктопе и мобильном клиенте:**
   - И веб-версия, и Electron-десктоп, и мобильный клиент (PWA и iOS/Android WebView поверх того же React SPA) используют `BrowserRouter` (`createBrowserHistory`).
   - Внутренний обработчик ссылок BB для компонентов плагина (`data-bb-plugin` обёртка слотов) перехватывает клик по `a[href]` на том же `origin`, проверяет допустимость маршрута (включая `/threads/:threadId` и `/projects/:projectId/threads/:threadId`), сохраняет `#msg=<N>`, вызывает SPA-навигацию (`navigate(path)` — `PUSH` в историю роутера с сохранением стека назад/вперёд BB) и поддерживает `Cmd/Ctrl + клик` (`openInSplit(path)` на десктопе).
   - Простое `history.pushState` + `PopStateEvent("popstate")` переводит `BrowserRouter` в режим `POP`, из-за чего внутренний стек истории BB сбрасывается и кнопка «Назад» в интерфейсе теряет историю; поэтому такой fallback в плагине **запрещён**.

### 5.3. Правила распознавания (`pills.ts`)

Новая чистая функция `parseInlineThreadMention(rawText: string): InlineThreadMention | null`:
1. Берёт `rawText.trim()`.
2. Требует **полного** совпадения всей строки после `trim` с регулярным выражением:
   `^@thread:(thr_[A-Za-z0-9_-]+)(?:#msg=(0|[1-9]\d*))?$`
   - Возвращает `{ threadId, messageSeq }` (`messageSeq: string | null`).
   - Пробелы по краям (`` ` @thread:thr_demo01 ` ``) допускаются (снимаются через `trim()`).
   - Частичные совпадения (`see @thread:thr_demo01`, `@thread:thr_demo01 extra`, `bb thread log @thread:thr_demo01`), отсутствие префикса `thr_` (`@thread:abc`), пустой суффикс (`@thread:thr_`), ведущие нули (`#msg=01`), лишние query/hash-параметры (`?x=1`, `#other`) и любой другой текст **отклоняются** (`null`).

### 5.4. Область DOM, резолв и ограничения (`browser.ts`)

1. **Выборка кандидатов:** сканируются `code` внутри `[data-markdown-preview], [data-timeline-row-id]`.
2. **Обязательные исключения (не трогать):**
   - блоки кода: `code.closest("pre") !== null`;
   - вложенный `<code>` внутри ссылок: `code.closest("a") !== null` (ссылки обрабатываются правилом для `<a>`);
   - интерактивные/служебные контейнеры: `code.closest(EXCLUDED_ANCESTOR) !== null` (`[data-app-composer], nav, header, button, [role='button'], [role='menuitem'], [data-slot='button']`) и элементы внутри `.prompt-mention-pill`;
   - `<code>` с дочерними HTML-элементами (`code.childElementCount > 0`), чтобы не трогать структурно размеченный код;
   - `<code>`, чей текст не прошёл `parseInlineThreadMention`.
3. **Резолв метаданных треда (`projectId`, `label`):**
   - DOM-кэш ссылок **не используется**: `projectId` и `label` получаются исключительно из кэша в памяти и серверного ответа `POST /api/v1/threads/resolve-mentions`.
   - **Фильтрация схемы ID:** к резолву допускаются только `threadId`, прошедшие точную проверку `^thr_[23456789abcdefghijkmnpqrstuvwxyz]{10}$`. Неподходящие значения (например, `` `@thread:thr_abc123` `` или `` `@thread:thr_demo01` ``) отсеиваются локально без сетевого запроса и остаются обычным `<code>` (предотвращает HTTP 400 на всю пачку и не превращает примеры в ссылки).
   - **Кэш в памяти и защита от повторных запросов:**
     - `resolvedCache: Map<string, ResolvedThreadMeta>` — положительный кэш (`{ projectId, label }`).
     - `negativeCache: Map<string, number>` — краткоживущий negative-кэш (`TTL = 30 с`), куда `threadId` попадает **только** при ответе HTTP 200, если этот ID отсутствует в массиве ответа. Такие ID остаются обычным `<code>`, чтобы не превращать удалённые/чужие треды в битые ссылки на `"Not found"`.
     - `inFlight: Map<string, Promise<ResolvedThreadMeta | null>>` — трекинг активных запросов по `threadId` с объединением ожидателей: пока запрос для `threadId` выполняется, повторные проходы `scan()` (от `MutationObserver` при стриминге или прочих DOM-мутациях) **не ставят** этот ID в новый запрос, а используют уже существующий in-flight `Promise` и пересканируют DOM только после его завершения (если не вызван `abort`).
     - `backoffMap: Map<string, { attempts: number; nextRetryAt: number }>` — короткий экспоненциальный backoff (`2 с → 4 с → 8 с → 16 с → макс. 30 с`, т.е. `delayMs = Math.min(2000 * 2 ** (attempts - 1), 30_000)`, `nextRetryAt = now + delayMs`; запись удаляется при успешном HTTP 200 ответе, включая попадание ID в `negativeCache`). Backoff считается активным, пока `now < entry.nextRetryAt`. При сетевой ошибке или неуспешном HTTP-ответе (кроме `AbortError` при выгрузке плагина) **negative-кэш не ставится**, а для ID увеличивается `attempts` и пересчитывается `nextRetryAt`.
     - **Коалесцированный таймер повторного `scan()`:** если первый запрос упал (офлайн / 5xx) для уже отрисованного в DOM сообщения и больше не происходит мутаций DOM, без таймера чип не появится никогда. Поэтому в `browser.ts` поддерживается **ровно один** коалесцированный `setTimeout` (`retryTimer`) к ближайшему `nextRetryAt`: при записи ошибки в `backoffMap` (если плагин не выгружен) и при пропуске в `scan()` кандидата с активным backoff вычисляется минимальный `nextRetryAt` и назначается `setTimeout` (если уже запланирован более поздний таймер — он переназначается на более ранний `nextRetryAt`, если более ранний — сохраняется). По срабатывании таймера запускается повторный `scan()`; при `signal` `abort` таймер немедленно отменяется через `clearTimeout`.
   - **Батч-запрос:** оставшиеся неразрешённые `threadId` (не в кэше, не в `inFlight`, вне активного `backoff`, т.е. `now >= nextRetryAt`) отправляются порциями до 32 ID через `POST /api/v1/threads/resolve-mentions` (`credentials: "same-origin"`, с `AbortController`, связанным с `signal` монтирования).
   - Для разрешённого треда целевые значения вычисляются так:
     ```ts
     const base =
       projectId === "proj_personal"
         ? `/threads/${threadId}`
         : `/projects/${projectId}/threads/${threadId}`;
     const path = messageSeq !== null ? `${base}#msg=${messageSeq}` : base;
     const label =
       messageSeq !== null ? `${resolved.label} · #${messageSeq}` : resolved.label;
     ```
4. **Атрибутное декорирование без мутации React-узлов:**
   - Никакой перестановки или обёртывания `<code>` в `<a>` (рантайм BB блокирует перенос React-узлов из родителя). Дочерний текстовый узел `<code>` не изменяется.
   - На `<code>` выставляются:
     - `data-bb-remote-pill="mention"`
     - `data-bb-remote-pill-label="<label>"`
     - `title="Thread: <label>"` (или `Thread: <label> · #<N>`)
     - `role="link"` и `tabindex="0"`
   - Внутренняя `Map<HTMLElement, DecoratedCodeRecord>` хранит `targetPath`, а также исходные значения `title`, `role` и `tabindex`.
5. **`MutationObserver` и снятие разметки:**
   - `MutationObserver` на `document.body` подписывается на `{ childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["href"] }` (`attributeFilter: ["href"]` сохраняется для внешних ссылок `a[href*="/threads/thr_"]`, а `characterData: true` подхватывает дописывание текста `<code>` во время стриминга ответа).
   - Если текст `<code>` изменился и перестал совпадать с упоминанием (или элемент вышел из области), разметка снимается немедленно.
   - При выгрузке плагина (`signal` `abort`) отключается `MutationObserver`, отменяются активные `fetch`-запросы резолвера и коалесцированный `retryTimer` (`clearTimeout`), сбрасывается отложенный переход моста (`pendingNavigation = null`), снимаются делегированные обработчики событий, и у всех декорированных `<code>` удаляются `data-bb-remote-pill*` и восстанавливаются исходные `title`, `role` и `tabindex` (только если атрибут всё ещё равен значению, выставленному плагином).

### 5.5. Способ перехода, версия хоста и работа на мобильном/десктопном клиенте (`app.tsx`, `browser.ts`, `package.json`)

1. **Минимальная версия BB (`package.json`) и флаг доступности (`app.tsx` → `browser.ts`):**
   - Слот `app.slots.experimental_appOverlay`, обработчик ссылок на `[data-bb-plugin]` и `POST /api/v1/threads/resolve-mentions` проверены только в BB `0.50.1` (поддержка слота в версиях `0.46.0–0.50.0` не подтверждена). Вместе с реализацией этого раздела в манифесте `plugins/bb-plugin-remote-pills/package.json` необходимо поднять `engines.bb` с `>=0.46.0` до `>=0.50.1`.
   - В `app.tsx` проверяется `typeof app.slots?.experimental_appOverlay === "function"` (и успешность регистрации слота) — итог сохраняется в булев флаг `inlineMentionsEnabled` и явно передаётся в `mountRemotePills(ctx, { inlineMentionsEnabled })` (и проверяется внутри `scan()`).
   - Если `inlineMentionsEnabled === false` (слот отсутствует), инлайн-декорирование `<code>` полностью отключено: `scan()` пропускает элементы `<code>`, не вызывает `resolve-mentions`, не ставит таймеры backoff, обработчики перехода на `<code>` не активируются, а `pendingNavigation` не создаётся и не накапливается (декорирование обычных удалённых ссылок `<a>` продолжает работать).
2. **Контракт навигационного моста (`app.tsx` ↔ `browser.ts`):**
   - При `inlineMentionsEnabled === true` плагин регистрирует невидимый слот `app.slots.experimental_appOverlay` (`id: "remote-thread-pills-nav"`), рендерящий внутри стандартной обёртки `[data-bb-plugin]` единственный скрытый элемент с собственным маркерным атрибутом:
     `<a data-bb-remote-pills-bridge hidden aria-hidden="true" tabIndex={-1} ref={setBridgeAnchor} />`.
   - Так как `id` слота не становится DOM-атрибутом, `browser.ts` **не ищет** мост общим селектором `[data-bb-plugin] a[hidden]` (который может принадлежать другому плагину). Вместо этого используется явная регистрация через callback-ref `setBridgeAnchor(el: HTMLAnchorElement | null)` (модульный сеттер/канал моста в `browser.ts`):
     - при монтировании React передаёт свой `<a>` в `setBridgeAnchor(el)`: сохраняется `bridgeAnchor = el` (с проверкой `el.hasAttribute("data-bb-remote-pills-bridge")`); если в этот момент при `inlineMentionsEnabled === true` и активном монтировании ожидает `pendingNavigation`, переход немедленно выполняется ровно один раз и `pendingNavigation` сбрасывается в `null`;
     - при размонтировании слота React вызывает callback-ref с `null`, что сбрасывает `bridgeAnchor = null`.
3. **Активация в 1 клик / тап (`browser.ts`):**
   - При `inlineMentionsEnabled === true` на `document` (с тем же `AbortSignal`, что и `mount`) вешается один делегированный обработчик `click` и `keydown` для `code[data-bb-remote-pill="mention"]`.
   - При клике:
     - игнорировать не-основную кнопку (`e.button !== 0`), модификаторы `Alt`/`Shift` и не-схлопнутое выделение текста (`!selection.isCollapsed`, чтобы не ломать копирование);
     - если `inlineMentionsEnabled === false` или элемент отсутствует в таблице декорированных `<code>`, не перехватывать событие;
     - вызвать `e.preventDefault()` и `e.stopPropagation()`;
     - если свой мост смонтирован (`bridgeAnchor !== null && bridgeAnchor.isConnected && bridgeAnchor.hasAttribute("data-bb-remote-pills-bridge")`): записать `bridgeAnchor.setAttribute("href", targetPath)` и диспетчеризовать на `bridgeAnchor` синтетический `MouseEvent("click", { bubbles: true, cancelable: true, button: 0, metaKey: e.metaKey, ctrlKey: e.ctrlKey })`. Обработчик BB на `[data-bb-plugin]` выполнит нативный SPA `navigate(targetPath)` (сохраняя историю «Назад/Вперёд» и `#msg=<N>`) либо `openInSplit(targetPath)` при `Cmd/Ctrl + клик` на десктопе;
     - если свой мост ещё не смонтирован при `inlineMentionsEnabled === true` (например, в окне первичного монтирования React): **не вызывать** `history.pushState` / `PopStateEvent("popstate")` (это разрушает стек Back/Forward BB). Вместо этого сохраняется **ровно один** отложенный переход (`pendingNavigation = { targetPath, metaKey: e.metaKey, ctrlKey: e.ctrlKey }`, перезаписывающий предыдущий), который автоматически выполняется один раз при вызове `setBridgeAnchor(el)` (для `el !== null && el.isConnected`) и очищается в `null` при `abort`.
   - При `keydown` (`Enter` или `Space` на сфокусированном чипе): `e.preventDefault()` и тот же переход через мост.
4. **Мобильный клиент:** одиночный тап по чипу генерирует `click` (`button: 0`); на `code[data-bb-remote-pill="mention"]` задаётся `touch-action: manipulation` (без задержки 300 мс и случайного зума) и приглушённый `:active` отклик через `--pill-surface-selected`, т.к. `:hover` на тач-экранах отсутствует.

### 5.6. Стилизация (`app.css`)

- `code[data-bb-remote-pill="mention"]` разделяет общие правила капсулы с `a[data-bb-remote-pill]` (та же геометрия `.prompt-mention-pill`, `display: inline-flex`, `align-items: baseline`, `vertical-align: baseline`, **без `overflow: hidden` на контейнере**, иконка `UserRound` в `::before`, `--pill-surface`, `--pill-surface-border`, `--pill-shadow`, `--pill-foreground`, `--pill-icon`, перекрытие Tailwind-классов `<code>` через `!important`).
- Как и в `a[data-bb-remote-pill="compact"]`, исходный моноширинный текст скрывается (`font-size: 0 !important; line-height: 0 !important`), а метка выводится в `::after { content: attr(data-bb-remote-pill-label); font-size: var(--text-xs, 0.75rem); line-height: calc(var(--spacing, 0.25rem) * 4); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; }`. Свойство `overflow: hidden` задаётся на flex-элементе `::after`, а не на самом `<code>`, поэтому базовая линия строки сохраняется, а длинные заголовки тредов аккуратно обрезаются многоточием на узком мобильном экране.

### 5.7. Тест-план

1. **Модульные тесты парсера (`pills.test.ts`, `node:test`):** только синтетические ID (`thr_demo01`, `thr_demo02`, `proj_demo01`):
   - точное совпадение `@thread:thr_demo01` и с пробелами по краям;
   - точное совпадение с якорем `#msg=42` и `#msg=0`;
   - отказ на частичном совпадении (`see @thread:thr_demo01`, `@thread:thr_demo01 tail`, `bb thread log @thread:thr_demo01`);
   - отказ на неверном формате (`@thread:`, `@thread:thr_`, `@thread:proj_demo01`, `#msg=01`, `#msg=`, `?q=1`, пустая строка);
   - вспомогательный построитель маршрута (`proj_personal` → `/threads/<id>`, иной `projectId` → `/projects/<projectId>/threads/<id>`, добавление `#msg=<N>`).
2. **DOM-тесты жизненного цикла и моста (`browser.ts` + лёгкий DOM-стенд, например JSDOM / минимальный mock DOM):**
   - декорирование inline `<code>` в `[data-timeline-row-id]` и `[data-markdown-preview]`, отказ внутри `<pre><code>`, внутри `<a><code>`, внутри `[data-app-composer]` и `.prompt-mention-pill`;
   - реакция `MutationObserver` на добавление нового сообщения и обновление текста `<code>` (стриминг);
   - полное снятие атрибутов (`data-bb-remote-pill*`, восстановление `title`, `role`, `tabindex`) при `abort`, без изменения дочернего текстового узла `<code>`;
   - отсутствие чтения `projectId` из DOM-ссылок, батчинг `resolve-mentions` только для ID формата `^thr_[23456789abcdefghijkmnpqrstuvwxyz]{10}$`, объединение повторных сканов через `inFlight`, negative-кэш (TTL 30 с) только на HTTP 200;
   - backoff и коалесцированный таймер повторного прохода: при сетевой ошибке/5xx в `backoffMap` сохраняется `{ attempts, nextRetryAt }`, negative-кэш не ставится, назначается один коалесцированный `setTimeout` к ближайшему `nextRetryAt`; при отсутствии дальнейших мутаций DOM срабатывание таймера перезапускает `scan()` и при восстановлении сети декорирует уже отрисованный `<code>`; при `abort` таймер отменяется;
   - контракт моста и отключение при отсутствии слота: мост помечен `data-bb-remote-pills-bridge` и регистрируется через `setBridgeAnchor` (чужие `[data-bb-plugin] a[hidden]` не используются, при unmount `setBridgeAnchor(null)` обнуляет ссылку); при `inlineMentionsEnabled: false` (слот `experimental_appOverlay` отсутствует) `<code>` не декорируется, запросы `resolve-mentions` не идут, `pendingNavigation` не копится, а обычные внешние `<a>` продолжают декорироваться;
   - навигация через мост `experimental_appOverlay` без `history.pushState`/`popstate`: при `inlineMentionsEnabled: true` и клике до вызова `setBridgeAnchor(el)` сохраняется не более одного отложенного перехода, выполняется ровно один раз при монтировании моста и сбрасывается при `abort`.
3. **Проверка сборки, манифеста и вёрстки:**
   - обновление `plugins/bb-plugin-remote-pills/package.json` (`engines.bb` → `">=0.50.1"`) и `plugins/bb-plugin-remote-pills/README.md` (поведение для inline-кода `@thread:…`);
   - `npm run verify` (`tsc --noEmit`, `node --experimental-strip-types --test`, `bb plugin build .`) и `scripts/check-changed-plugins.sh`;
   - визуальная и интерактивная приёмка в реальном окне BB (десктоп и узкий мобильный viewport): чип в строке рядом с нативным `.prompt-mention-pill`, переход в тред того же и другого проекта, переход к `#msg=<N>`, сохранение кнопки «Назад», поведение при выгрузке плагина.

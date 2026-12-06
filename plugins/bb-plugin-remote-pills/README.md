# Remote Thread Pills (`bb-plugin-remote-pills`)

Оформляет ссылки на треды других инстансов BB (`https://<handle>.getbb.app/projects/<projectId>/threads/thr_<id>` и собственные VPN/туннельные домены или порты), а также локальные упоминания `` `@thread:thr_<id>` `` внутри inline-кода в точности как нативные круглые чипы `.prompt-mention-pill` с иконкой треда `UserRound`, переменными активной темы оформления и переходом в 1 клик.

Требует BB `>=0.50.1` (для слота `experimental_appOverlay` и endpoint'а резолва упоминаний).

## Установка

```bash
bb plugin install git:https://github.com/nick8cyber/bb-addons.git@main --plugin remote-pills --yes
```

Из локального клона:

```bash
bb plugin install ./plugins/bb-plugin-remote-pills --yes
```

## Поведение

- **Нулевое вмешательство в React DOM:** контент-скрипт выставляет на внешние теги `<a href*="/threads/thr_">` и подходящие inline `<code>` внутри сообщений и превью Markdown только `data-bb-remote-pill` (`inline` | `compact` | `mention`), `data-bb-remote-pill-label`, `title` (а для inline-кода также `role="link"` и `tabindex="0"`), не меняя и не перемещая дочерние узлы React; при выгрузке плагина атрибуты и обработчики полностью снимаются.
- **Inline-код `@thread:thr_<id>` (`#msg=<N>`):** распознаёт только точное совпадение текста inline-`<code>` (после `trim`), игнорирует блоки `<pre><code>`, вложения внутрь `<a>`, композер и частичные совпадения. Валидные ID формата `thr_<10 символов>` резолвятся батчами (до 32) через `POST /api/v1/threads/resolve-mentions` с кэшем в памяти, дедупликацией активных запросов, negative-кэшем (30 с) при отсутствии в ответе 200 и экспоненциальным backoff при ошибках сети/5xx. Переход выполняется нативно через невидимый мост `experimental_appOverlay` (с сохранением истории Назад/Вперёд, `#msg=<N>` и `Cmd/Ctrl + клик`).
- **Точная посадка по базовой линии:** повторяет формулу штатного `.prompt-mention-pill` (`display: inline-flex`, `align-items: baseline`, `vertical-align: baseline`, без `overflow: hidden` на контейнере, `gap-0.5`, градиент `--pill-surface` / `--pill-surface-selected`) и точную SVG-маску `UserRound` (`--pill-icon`).
- **Сворачивание голых URL и сброс `<code>`:** длинные вставленные URL (`https://.../projects/.../threads/thr_...`) отображаются компактно как `<host> · thr_<id>` (при наличии `#msg=<N>` — `<host> · thr_<id> · #<N>`), а вложенный `<code>` очищается от прямоугольной рамки и подчёркивания.

## Разработка

```bash
npm ci
npm run verify
```

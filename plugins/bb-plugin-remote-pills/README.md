# Remote Thread Pills (`bb-plugin-remote-pills`)

Оформляет ссылки на треды других инстансов BB (`https://<handle>.getbb.app/projects/<projectId>/threads/thr_<id>` и собственные VPN/туннельные домены или порты) в точности как нативные круглые чипы `.prompt-mention-pill` с иконкой треда `UserRound`, переменными активной темы оформления и переходом в 1 клик.

## Установка

```bash
bb plugin install git:https://github.com/nick8cyber/bb-addons.git@main --plugin remote-pills --yes
```

Из локального клона:

```bash
bb plugin install ./plugins/bb-plugin-remote-pills --yes
```

## Поведение

- **Нулевое вмешательство в React DOM:** контент-скрипт выставляет на внешние теги `<a href*="/threads/thr_">` внутри сообщений и превью Markdown только `data-bb-remote-pill` (`inline` | `compact`), `data-bb-remote-pill-label` и `title`, не меняя и не перемещая дочерние узлы React; при выгрузке плагина атрибуты полностью снимаются.
- **Точная посадка по базовой линии:** повторяет формулу штатного `.prompt-mention-pill` (`display: inline-flex`, `align-items: baseline`, `vertical-align: baseline`, без `overflow: hidden` на контейнере, `gap-0.5`, градиент `--pill-surface` / `--pill-surface-selected`) и точную SVG-маску `UserRound` (`--pill-icon`).
- **Сворачивание голых URL и сброс `<code>`:** длинные вставленные URL (`https://.../projects/.../threads/thr_...`) отображаются компактно как `<host> · thr_<id>` (при наличии `#msg=<N>` — `<host> · thr_<id> · #<N>`), а вложенный `<code>` очищается от прямоугольной рамки и подчёркивания.

## Разработка

```bash
npm ci
npm run verify
```

---
title: Нативные чипы для ссылок на треды удалённых серверов BB
status: approved
owner: coordinator
date: 2026-11-29
updated: 2026-11-29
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

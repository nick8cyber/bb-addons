---
title: Provider Icons — свои значки для вкладок ACP-агентов, объявленных вручную
status: approved
owner: coordinator
date: 2026-12-22
updated: 2026-12-22
tags: [bb, plugins, ui, providers, icons, web-gemini]
---

# Provider Icons — свои значки для вкладок ACP-агентов, объявленных вручную

## 1. Запрос владельца

На инстансах BB на A1 вкладки `ACP Web Gemini` (`acp-web-gemini`) и `Gemini (AI Studio)` (`acp-web-gemini-aistudio`) в выборе провайдера нарисованы одинаковым стандартным «чемоданчиком», и различить их нельзя. Владелец выбрал из трёх макетов «вариант B»: глобус для веб-чата и фиолетовую искру для AI Studio.

## 2. Причина

Оба агента объявлены вручную в настройке `customAgents` встроенного плагина `provider-acp`. У записи `customAgents` нет поля значка (обязательные `id`, `displayName`, `command`; необязательные — запуск, модели, рассуждения, диалект, навыки, компакция), поэтому BB рисует любой такой агент общим запасным значком.

## 3. Поведение

Плагин `provider-icons` (пакет `bb-plugin-provider-icons`, каталог `plugins/bb-plugin-provider-icons`) только регистрирует значки через `app.slots.experimental_providerIcon` и больше ничего не делает:

| Вкладка | Провайдер | Значок |
| --- | --- | --- |
| ACP Web Gemini | `acp-web-gemini` | синий (`#4285F4`) контурный глобус с маленькой жёлтой (`#FBBC05`) четырёхлучевой искрой справа сверху |
| Gemini (AI Studio) | `acp-web-gemini-aistudio` | фиолетовая (`#A142F4`) четырёхлучевая искра |

- Значок, зарегистрированный плагином, стоит у BB первым в порядке выбора (раньше встроенных брендов и `logoUrl`), поэтому применяется к любому `providerId`, включая агентов из `customAgents`.
- Запуск, модели и настройки агентов web-gemini не меняются. Если плагин выключен или не загрузился, вкладки возвращаются к стандартному «чемоданчику».
- Если провайдера с таким id на инстансе нет (например, у Орнеллы не объявлен AI Studio), регистрация ни на что не влияет.
- Значки — оригинальная графика (глобус и абстрактная искра), а не копия логотипа Google или Gemini. Цвета заданы явно, без `currentColor`; проверены на тёмной теме, светлая тема визуально не проверялась.

## 4. Установка

```bash
bb plugin install git:https://github.com/nick8cyber/bb-addons.git@main --plugin provider-icons --yes
```

На A1 плагин установлен из локальных копий: у владельца — `path:/home/ubuntu/work/bb/bb-addons/plugins/bb-plugin-provider-icons`, у Орнеллы — `path:/opt/bb-addons-ornella/bb-plugin-provider-icons`.

## 5. Проверка

- `npx tsc --noEmit` и `bb plugin build .` в каталоге плагина.
- `bb plugin list` — `provider-icons@0.1.0 running` на обоих инстансах A1.
- Снимок списка моделей в безголовом Chromium на `127.0.0.1:38886` (владелец) и `127.0.0.1:48886` (Орнелла): вместо двух «чемоданчиков» видны глобус и фиолетовая искра (у Орнеллы — только глобус). Проверено 22.12.2026 на тёмной теме.

## 6. Связанные решения

- [ADR-0087](../adr/0087-provider-icons-for-hand-declared-acp-agents.md).
- [provider-web-gemini-aistudio.md](provider-web-gemini-aistudio.md) — сам агент AI Studio.

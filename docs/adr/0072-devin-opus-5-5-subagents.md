---
title: Claude Opus 5.5 из подписки Devin в контракте субагентов acp-devin (оркестратор и advisor)
status: accepted
date: 2026-12-10
---

# ADR-0072. Claude Opus 5.5 из подписки Devin в контракте субагентов `acp-devin`

- **Статус:** принято.
- **Дополняет:** [ADR-0047](0047-devin-swe-2-1-subagents.md) — решение о паре `swe-2-1-medium` + `max` для Devin-субагентов остаётся в силе; этот ADR добавляет вторую допустимую пару для оркестратора и скрытого ревьюера `advisor`.
- **Связанные спецификации:** [orchestrator.md §2.3](../specs/orchestrator.md#23-ревью-по-сложности-и-модель-по-просьбе-ревизия-24) (r34.48), [provider-devin.md §11](../specs/provider-devin.md#11-миграция-субагентов-на-swe-21-plug-438) (r1.14), [договор приёмки PLUG-524](../specs/acceptance/PLUG-524.md).

## Контекст

Владелец 10.12.2026 решил использовать модель **Claude Opus 5.5** из подписки Devin (провайдер `acp-devin`, идентификатор каталога ACP `claude-opus-5-5-medium`, уровни reasoning `low`, `medium`, `high`, `xhigh`, `max`) в цепочках уровней оркестратора `spec`, `complex`, `review`, `review-medium` и `release-audit` впереди прямой подписки `claude-code`.

Запуск таких пресетов закрыт двумя гейтами, введёнными по ADR-0047:

1. Оркестратор (`devinPresetViolation` в `plugins/bb-plugin-orchestrator/src/devin-preset.ts`, вызов в `dispatchViaSpawn` и `runHelper`) пропускает на `acp-devin` только пару `swe-2-1-medium` + `max`. Любой другой пресет отклоняется кодом `devin-preset-contract` до `threads.spawn`, без перехода к следующему маршруту цепочки.
2. Скрытый ревьюер `advisor` (`plugins/bb-plugin-advisor/server.ts`, `plugins/bb-plugin-advisor/app.tsx`) допускает на `acp-devin` только ту же пару, в том числе в режиме `followPrimaryModel` при `advisorReasoning: inherit`. Исполнитель оркестратора на `acp-devin` / `claude-opus-5-5-medium` при вызове `advisor_review` получает `unavailable` вместо ревью.

ACP-мост провайдера (`devinApplyAcpModel` в `plugins/bb-plugin-provider-devin`) уже переключает сессию на любую запрошенную модель каталога и до первого `session/prompt` подтверждает по ответу ACP, что применённые модель и reasoning совпадают с запрошенными (provider-devin §11.2 п. 3). Изменений моста для новой модели не требуется.

## Решение

1. **Белый список пар `acp-devin`.** Для запусков оркестратора (раздачи, перевыпуски, помощники, аудит выкладки) и скрытого ревьюера `advisor` допускаются ровно две пары, сравнение — точное равенство строк:

   | Модель `acp-devin` | Допустимый reasoning | Назначение |
   | --- | --- | --- |
   | `swe-2-1-medium` | строго `max` | Штатные пресеты исполнителей и ревью SWE-2.1 (ADR-0047) |
   | `claude-opus-5-5-medium` | `high`, `xhigh` или `max` | Пресеты уровня Claude Opus 5.5 и ревьюер `advisor` |

   Всё остальное на `acp-devin` по-прежнему отклоняется до спавна (fail-closed): прежние поколения SWE (`swe-2`, `swe-2-high`, `swe-2-flash-medium`), `swe-2-1-medium` ниже `max`, другие модели каталога Devin (`claude-opus-5-medium`, `claude-opus-4-*`, `claude-sonnet-*`), `claude-opus-5-5-medium` с `low`, `medium`, `default`, пустым или отсутствующим reasoning. Для `claude-opus-5-5-medium` уровни ниже `high` не допускаются, чтобы субагент не работал на default каталога (`medium`) или ниже.

2. **Оркестратор.** В `devin-preset.ts` добавляются константы `DEVIN_OPUS_5_5_MODEL_ID = "claude-opus-5-5-medium"` и `DEVIN_OPUS_5_5_REASONING_LEVELS = ["high", "xhigh", "max"] as const`; прежние `DEVIN_SUBAGENT_MODEL_ID` и `DEVIN_SUBAGENT_REASONING` сохраняются. `devinPresetViolation` пропускает обе пары. Код отказа `devin-preset-contract`, отсутствие перехода по цепочке и hold маршрута, ветка `wd.reissueRefused` сторожа и нейтральный текст `devin.helperPresetUnreadable` не меняются. Тексты `devin.presetContract` (RU и EN) перечисляют обе допустимые пары.

3. **`advisor`.** Единая серверная функция пригодности пары для `acp-devin` пропускает обе пары; через неё по-прежнему проходят гейт `followPrimaryModel`, `setHostModel`, `resolveAdvisorModel` и поле `selectionIssue`. Тексты причин отказа перечисляют обе пары. Интерфейс настроек предлагает из моделей `acp-devin` только `swe-2-1-medium` (уровни `["max"]`, выбор по умолчанию `max`) и `claude-opus-5-5-medium` (уровни — пересечение каталога с `["high", "xhigh", "max"]`, выбор по умолчанию `high` или первый доступный из этой тройки).

4. **Без изменений.** Скрытые мозговые центры Live Call остаются на константной паре `swe-2-1-medium` + `max`. Стартовый аргумент процесса провайдера (`--model swe-2-1-medium`) и проверка моста «применено == запрошено» не меняются. Автоматизации ядра BB и их сверка перед выкладкой остаются на паре `swe-2-1-medium` + `max`. `external-compact` по-прежнему переносит модель и reasoning исходного треда.

## Последствия

- Цепочки уровней `spec`, `complex`, `review`, `review-medium` и `release-audit` могут ставить пресет `acp-devin` / `claude-opus-5-5-medium` с `high`, `xhigh` или `max` впереди `claude-code`. Исчерпание квоты такого маршрута обрабатывается общими правилами оркестратора, как у любого маршрута.
- Исполнитель на `acp-devin` / `claude-opus-5-5-medium` с допустимым уровнем получает ревьюера `advisor` с той же парой при `inherit`. Тред на этой модели с `low` или `medium` при `inherit` получает «advisor недоступен» — принятое следствие белого списка, обход — модель ревьюера хоста или явная настройка уровня ревьюера.
- Явная настройка `advisorReasoning: high` или `xhigh` подходит ревьюеру на `claude-opus-5-5-medium`, но не на `swe-2-1-medium`, для которого по-прежнему требуется `max`.
- Добавление следующей модели или уровня в белый список — новое решение владельца и новый ADR; правка ограничивается функцией пригодности оркестратора, функцией пригодности `advisor` и их текстами.

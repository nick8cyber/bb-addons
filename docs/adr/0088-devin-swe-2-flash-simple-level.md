---
title: ADR-0088 — SWE-2 Flash на уровне simple после окончания платного тарифа Devin
status: accepted
date: 2026-12-22
updated: 2026-12-22
---

# ADR-0088. SWE-2 Flash на уровне `simple` после окончания платного тарифа Devin

- **Статус:** принято владельцем 22.12.2026.
- **Связанные спецификации:** [orchestrator.md](../specs/orchestrator.md) §2.3, [provider-devin.md](../specs/provider-devin.md) §11.1–11.2. Дополняет [ADR-0047](0047-devin-swe-2-1-subagents.md) и [ADR-0073](0073-devin-opus-5-5-subagents.md).

## Контекст

Платный тариф Devin закончился: каталог `acp-devin` отдаёт `swe-2-flash-medium` и `swe-1-6-slow`, а SWE-2.1 и Claude Opus 5.5 недоступны. Белый список оркестратора пропускал только эти две недоступные модели, поэтому любой запуск Devin заканчивался отказом.

## Решение

- В `devinPresetViolation` добавлена пара `swe-2-flash-medium` + `medium`. Уровней reasoning у модели нет, `medium` — её значение по умолчанию в каталоге.
- ACP-мост провайдера не требует подтверждения reasoning у `swe-2-flash-medium` с `medium`: опции `thought_level` у модели нет, и прежняя строгая проверка отклоняла каждый запуск ([provider-devin.md](../specs/provider-devin.md) §11.2 п. 3). Для остальных моделей проверка прежняя.
- Маршрут на SWE-2 Flash стоит только на уровне `simple`. Маршруты SWE-2.1 и Opus через Devin из политики убраны.
- Прежние пары остаются в белом списке: при возврате тарифа достаточно вернуть маршруты.
- Белый список ревьюера `advisor` не меняется: Flash для ревью не используется.

## Последствия

- На `simple` появляется ещё одна бесплатная модель; уровни `high`, `complex`, `spec` и ревью работают без Devin.

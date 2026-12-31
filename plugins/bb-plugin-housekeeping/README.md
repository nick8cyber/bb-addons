# bb-plugin-housekeeping

Единый плагин уборки и retention вокруг BB (холодное хранилище `.jsonl.zst`, обрезка и чистка архивных тредов, хранилищ, рабочих копий и временных файлов).

## Возможности
- Выгрузка архивных тредов в холодное хранилище `.jsonl.zst` (`threads.coldStore`) поверх штатного движка `bb--storage-retention` (с отключёнными собственными автоправилами штатного плагина) и опциональная очистка старых холодных файлов (`coldDeleteAfterDays`).
- Безопасное поузловое удаление архивных тредов (`threads.deleteArchived`) снизу вверх (от листьев к корню) по графу ссылок (`parentThreadId`, `sourceThreadId`, `lifecycleOwnerThreadId`) с учётом по тредам и без блокировки event loop.
- Проверка свежести офсайт-бэкапа (`backupCheck`) перед `apply` и запрет локальных копий `bb.db`.
- Соблюдение инвариантов безопасности (VETO): активные треды, закреплённые, автоматизации, оркестратор (`protect.orchestratorRescue`, с настраиваемым окном `protect.orchestratorRescueColdStoreGraceDays` для выгрузки в холодное хранилище и чтением меток давности `undeliveredRescueRecordedAtMs` из `orchestrator.housekeepingProtection` с fail-closed проверкой, PLUG-637), дежурные треды.
- Диагностика тредов-гигантов (>25000 событий) и безопасная выгрузка сводки под ручной handoff.
- Модули диска (`storage.native`, `storage.heavyArtifacts`, `host.tmp`, `host.providerSessions`, `git.copies`).
- Журналирование всех операций в SQLite и подробный CLI (`bb housekeeping`).

## Основные CLI-команды

```bash
bb housekeeping status                         # состояние модулей и итог последнего прохода
bb housekeeping report [--module M]            # предварительный отчёт без удаления
bb housekeeping run [--module M] [--dry-run]   # запуск уборки (или сухой прогон)
bb housekeeping journal [--since 7d]           # журнал выполненных операций
bb housekeeping config validate                # проверка конфигурации
bb housekeeping giant-thread-summary <id>      # безопасная сводка треда-гиганта под ручной handoff
```

Спека: [docs/specs/housekeeping.md](../../docs/specs/housekeeping.md), ADR: [docs/adr/0046-housekeeping-policy-layer-over-native-retention.md](../../docs/adr/0046-housekeeping-policy-layer-over-native-retention.md).

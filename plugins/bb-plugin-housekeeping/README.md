# bb-plugin-housekeeping

Единый плагин уборки и retention вокруг BB (сжатие bb.db, чистка архивных тредов, хранилищ, рабочих копий и временных файлов).

## Возможности
- Безопасное удаление архивных тредов (`threads.deleteArchived`) с батчингом (50 за проход), без блокировки event loop.
- Проверка свежести офсайт-бэкапа (`backupCheck`) перед удалением и запрет локальных копий `bb.db`.
- Соблюдение 10+ инвариантов безопасности (VETO): активные треды, закреплённые, автоматизации, оркестратор, дежурные треды.
- Диагностика тредов-гигантов (>25000 событий) и безопасная выгрузка сводки под ручной handoff.
- Модули диска (`storage.heavyArtifacts`, `host.tmp`, `host.providerSessions`, `git.copies`).
- Журналирование всех операций в SQLite и подробный CLI (`bb housekeeping`).

Спека: `docs/specs/housekeeping.md`, ADR: `docs/adr/0046-housekeeping-policy-layer-over-native-retention.md`.

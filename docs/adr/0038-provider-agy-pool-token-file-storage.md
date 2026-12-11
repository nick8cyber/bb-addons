---
title: provider-agy — токен аккаунта пула хранится в файле аккаунта, а не в системном хранилище ключей
status: accepted
date: 2026-12-10
---

# provider-agy — токен аккаунта пула хранится в файле аккаунта, а не в системном хранилище ключей

## Контекст

1. Пул `provider-agy` изолирует аккаунты домашними каталогами: у каждого свой `<дом аккаунта>/.gemini/antigravity-cli/antigravity-oauth-token`.
2. agy читает токен из системного хранилища ключей раньше файла. Хранилище (macOS Keychain, Secret Service, Windows Credential Manager) — одна ячейка на пользователя машины.
3. Отзыв с macOS 19.11: после ротации agy продолжал работать под прежним аккаунтом из Keychain и падал по лимитам. Стенд на Linux без Secret Service этого не видел: там agy сам уходит в файл.
4. В бинарнике agy есть два сигнала файлового хранения: признак SSH-сессии (`SSH_CONNECTION` — работает в обычном CLI `agy models`/`agy -p /usage`) и явный флаг `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`, который обязателен для серверного режима `agy acp` (проверка на macOS 09.12 подтвердила, что `agy acp` игнорирует `SSH_CONNECTION` и читает Keychain без явного `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`).

## Решение

Каждый запуск agy на аккаунте пула (включая `agy acp`, опросы `agy models`, сверку `agy -p /usage` в `provider-agy` и `bb-plugin-usage-pro`, а также `scripts/add-account.mjs`) получает в окружении `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` и `SSH_CONNECTION` (настоящее значение хоста или заглушка `127.0.0.1 0 127.0.0.1 0`). Контракт — [provider-agy-acp.md](../specs/provider-agy-acp.md) §2.3 п. 14. Прямой режим (без пула) и relay-дом не затрагиваются. Отключение — `AGY_KEYRING=1`.

## Отклонённые варианты

- **Синхронизировать токен выбранного аккаунта в Keychain перед запуском** (`security add-generic-password -U`, предложено в отзыве). Отклонено: общая ячейка даёт гонку между параллельными тредами на разных аккаунтах, обновлённый agy токен остаётся в ячейке, а не в файле аккаунта, личный вход владельца машины затирается, токен виден в аргументах команды.
- **Подменять `HOME` на дом аккаунта для всех запусков.** Не подтверждено, что это отключает хранилище ключей на macOS; для `agy acp` изоляция идёт через `--gemini-dir`.

## Последствия

- Команды, которые agy запускает в треде, тоже видят `SSH_CONNECTION` и `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`.
- Аккаунты, добавленные на macOS до этой правки, могут иметь токен только в Keychain — их добавляют заново через `scripts/add-account.mjs` (с очисткой общей записи `gemini`/`antigravity` в Keychain, если используется пул).
- Проверено на macOS и Linux (09–10.12): в логе `acp-server-*.log` и `cli.log` фиксируется `Using file-based token storage because AGY_CLI_FORCE_FILE_TOKEN_STORAGE is set`.
- Замечания ревью (PLUG-357): оба маркера (`AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` и `SSH_CONNECTION`) имеют абсолютный приоритет и последнее слово над `options.envVars` сессии (ключи `AGY_*` и `SSH_CONNECTION` отбрасываются из `envVars` при запуске пул-аккаунта) и над `install.env` реестра установок на всех путях запуска аккаунтов пула (`session/new`, `session/load`, опрос `agy models` и `agy -p /usage`, stream-json, `add-account`). В прямом режиме, в relay и при `AGY_KEYRING=1` ключ `SSH_CONNECTION` из `envVars` не фильтруется и `AGY_CLI_FORCE_FILE_TOKEN_STORAGE` не выставляется.

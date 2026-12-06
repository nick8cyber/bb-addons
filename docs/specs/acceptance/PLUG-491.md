# Договор приёмки — нулевая потеря диктовки voice-stt v0.1.29 (PLUG-491)

Нормативный текст: `docs/specs/voice-stt-live.md` (§3.2, §3.3, §4.1, §4.3а, §5, §8, §8.0), `docs/adr/0063-voice-stt-zero-loss-dictation.md` [new].

| № | Пункт | Файл и имя теста | Ожидание |
|---|---|---|---|
| P1 | Лаг `ready` сверх `readyTimeoutMs` и сбой `liveToken` во время речи не прерывают запись и не стирают `pcm`: `reconnecting`, на `stop()` сразу WAV в `liveFallback` без `replayAndFinish` | `plugins/bb-plugin-voice-stt/tests/recorder.test.ts`: `ready timeout and liveToken failure degrade to local buffer without losing speech` | `ok` |
| P2 | `liveToken` параллельно с открытием сокета; не-JSON ошибка шлюза (502/504) и таймаут rpc не роняют запись | `plugins/bb-plugin-voice-stt/tests/recorder.test.ts`: `parallel liveToken and non-JSON gateway error keep recording alive` | `ok` |
| P3 | Зависший `decodeAudioData` и нулевой прирост отсекаются по `DECODE_TIMEOUT_MS`, `flushStream` не виснет, при `hasUndecodedTail()` на `stop()` уходит полный файл через `liveFallback` | `plugins/bb-plugin-voice-stt/tests/capture-flush.test.ts`: `hung decodeAudioData times out and falls back to full recorder file without blocking stop` | `ok` |
| P4 | Превышение `STREAM_MAX_BLOB_BYTES` → файловый fallback без потери кусков | `plugins/bb-plugin-voice-stt/tests/capture-flush.test.ts`: `oversized recorder stream switches to full-file fallback` | `ok` |
| P5 | `pagehide` не отменяет летящий `finishing` (`deliver` вставляет текст) и авто-завершает непустую запись | `plugins/bb-plugin-voice-stt/tests/recorder.test.ts`: `pagehide preserves in-flight finishing and auto-stops non-empty recording` | `ok` |
| P6 | Ошибка `liveFallback` на `finishing` сохраняет запись (`canRetry`, без авто-сброса 8 с), `retry()` доставляет текст | `plugins/bb-plugin-voice-stt/tests/recorder.test.ts`: `failed fallback retains audio for retry and delivers on second attempt` | `ok` |
| P7 | Удалённый `context.tempDir` пересоздаётся `mkdir` recursive перед `mkdtemp` | `plugins/bb-plugin-voice-stt/tests/chain.test.ts`: `recreates missing tempDir before mkdtemp` | `ok` |
| P8 | Транзиентная `Host is not connected` на `liveFallback` — один повтор через `HOST_RETRY_DELAY_MS`, транскрипт возвращается | `plugins/bb-plugin-voice-stt/tests/contract.test.ts` (или `plugins/bb-plugin-voice-stt/tests/server-fallback-retry.test.ts` [new]): `liveFallback retries once on transient host disconnect` | `ok` |

Смотрит ревьюер: нет удалённых или ослабленных существующих `expect` в `git diff origin/main -- 'plugins/bb-plugin-voice-stt/tests/*'`; счётчик тестов и версия `0.1.29` в `plugins/bb-plugin-voice-stt/STATUS.md` и `plugins/bb-plugin-voice-stt/package.json` совпадают с прогоном; в репозитории нет приватных ID, путей и доменов стенда.

## Как проверять

Из `plugins/bb-plugin-voice-stt`:

```text
npm test
npm run typecheck
npm run build
```

Все три команды зелёные (существующие тесты + P1–P8, без упавших и пропущенных).

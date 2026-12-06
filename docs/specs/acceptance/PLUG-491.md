# Договор приёмки — нулевая потеря диктовки voice-stt v0.1.29 (PLUG-491)

Нормативный текст: `docs/specs/voice-stt-live.md` (§3.2, §3.3, §4.1, §4.3а, §4.3б, §5, §8, §8.0, §10), `docs/adr/0063-voice-stt-zero-loss-dictation.md` [new].

| № | Пункт | Файл и имя теста | Ожидание |
|---|---|---|---|
| P1 | Таймаут `ready` сверх `readyTimeoutMs` (hello ушёл, `ready` не пришёл) и сбой `liveToken` во время речи не прерывают запись и не стирают `pcm`: `reconnecting`, `canReplay` [new] = `false`, на `stop()` сразу WAV в `liveFallback` без `replayAndFinish` (новый сокет не открывается) | `plugins/bb-plugin-voice-stt/tests/recorder.test.ts`: `ready timeout and liveToken failure degrade to local buffer without losing speech` | `ok` |
| P2 | `liveToken` параллельно с открытием сокета; не-JSON ошибка шлюза (502/504) и таймаут rpc не роняют запись | `plugins/bb-plugin-voice-stt/tests/recorder.test.ts`: `parallel liveToken and non-JSON gateway error keep recording alive` | `ok` |
| P3 | Зависший `decodeAudioData` и нулевой прирост отсекаются по `DECODE_TIMEOUT_MS`, `flushStream` не виснет, при `hasUndecodedTail()` на `stop()` уходит полный файл через `liveFallback` | `plugins/bb-plugin-voice-stt/tests/capture-flush.test.ts`: `hung decodeAudioData times out and falls back to full recorder file without blocking stop` | `ok` |
| P4 | Превышение `STREAM_MAX_BLOB_BYTES` → файловый fallback без потери кусков | `plugins/bb-plugin-voice-stt/tests/capture-flush.test.ts`: `oversized recorder stream switches to full-file fallback` | `ok` |
| P5 | `pagehide`, три случая: пустая запись → `cancel`; непустая → `stop({ warm: false })` [new] без синхронного `capture.stop()` до `flushStream`/`finishRecording`, текст доставлен; летящий `finishing` не отменяется (`deliver` вставляет текст) | `plugins/bb-plugin-voice-stt/tests/recorder.test.ts`: `pagehide preserves in-flight finishing, auto-stops non-empty recording and cancels empty start` | `ok` |
| P6 | Ошибка `liveFallback` на `finishing` сохраняет запись (`canRetry`, без авто-сброса 8 с), `retry()` доставляет текст | `plugins/bb-plugin-voice-stt/tests/recorder.test.ts`: `failed fallback retains audio for retry and delivers on second attempt` | `ok` |
| P7 | Удалённый `context.tempDir` пересоздаётся `mkdir` recursive перед `mkdtemp` | `plugins/bb-plugin-voice-stt/tests/chain.test.ts`: `recreates missing tempDir before mkdtemp` | `ok` |
| P8 | Путь `callTranscribe` (зарегистрированный RPC `liveFallback`): отклонение `Host is not connected` на первой попытке → ровно один повтор через `HOST_RETRY_DELAY_MS` [new] (`withHostRetry` [new]), транскрипт возвращается; нетранзиентная ошибка не повторяется | `plugins/bb-plugin-voice-stt/tests/server-fallback-retry.test.ts` [new]: `RPC liveFallback via callTranscribe retries once on transient host disconnect` | `ok` |
| P9 | Путь WS-финиша (замыкание `liveFallback`, переданное как `fallback` в `createLiveVoiceHandler`): то же — один повтор через `HOST_RETRY_DELAY_MS` [new], транскрипт возвращается | `plugins/bb-plugin-voice-stt/tests/server-fallback-retry.test.ts` [new]: `WS finish fallback retries once on transient host disconnect` | `ok` |
| P10 | Гонка `pagehide` и `finishRecording()` в режиме `MediaRecorder`: снимок `[...mrChunks]` + mime снят до `mr.stop()`; `capture.stop()`/`discardRecorder()` во время ожидания `mr.onstop` не очищает забранные куски; в `liveFallback` уходит непустой файл со всеми кусками | `plugins/bb-plugin-voice-stt/tests/recorder.test.ts`: `pagehide during recorder-mode finish keeps snapshot and sends full file` | `ok` |
| P11 | `finishRecording()` забирает владение кусками синхронно, ожидание `mr.onstop` ограничено `RECORDER_STOP_TIMEOUT_MS` [new]: финальный `ondataavailable` до таймаута добирается в файл, по таймауту файл собирается из полученных кусков | `plugins/bb-plugin-voice-stt/tests/capture-flush.test.ts`: `finishRecording owns chunks across stop() and bounds onstop wait by RECORDER_STOP_TIMEOUT_MS` | `ok` |
| P12 | `finishRecording()` вернул `null` или бросил после непустого снимка → `phase: "error"`, `canRetry: true`, не «тишина»; `retry()` отправляет снимок | `plugins/bb-plugin-voice-stt/tests/recorder.test.ts`: `lost recorder file after non-empty snapshot surfaces canRetry instead of silence` | `ok` |
| P13 | `retry()` одиночный (второй вызов во время повтора не шлёт второй `liveFallback`), повторная ошибка снова даёт `error` + `canRetry`, цель вставки сохраняется между попытками, успешный `deliver` (первый или повторный, включая «тишина») обнуляет снимок (`canRetry: false`, повторный `retry()` — no-op) | `plugins/bb-plugin-voice-stt/tests/recorder.test.ts`: `retry is single-flight, keeps composer target and clears snapshot on delivery` | `ok` |
| P14 | Явный отказ от записи — `Esc`/`dismiss()` на плашке `error` с `canRetry`, перенос (`drag`), старт новой записи — сбрасывает снимок; авто-скрытие `done` снимка не оставляет | `plugins/bb-plugin-voice-stt/tests/recorder.test.ts`: `explicit abandonment clears retry snapshot and auto-hide leaves none` | `ok` |

Существующие тесты `plugins/bb-plugin-voice-stt/tests/recorder.test.ts` с реплеем после обрыва сразу за `hello` (`canReplay` [new] = `true`) остаются зелёными без правок.

Смотрит ревьюер: нет удалённых или ослабленных существующих `expect` в `git diff origin/main -- 'plugins/bb-plugin-voice-stt/tests/*'`; счётчик тестов и версия `0.1.29` в `plugins/bb-plugin-voice-stt/STATUS.md` и `plugins/bb-plugin-voice-stt/package.json` записываются по фактическому прогону на этапе кода; в репозитории нет приватных ID, путей и доменов стенда.

## Как проверять

Из `plugins/bb-plugin-voice-stt`:

```text
npm test
npm run typecheck
npm run build
```

Все три команды зелёные (существующие тесты + P1–P14, без упавших и пропущенных).

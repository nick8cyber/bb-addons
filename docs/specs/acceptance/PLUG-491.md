# Договор приёмки — нулевая потеря диктовки voice-stt v0.1.29 (PLUG-491)

Нормативный текст: `docs/specs/voice-stt-live.md` (§3.2, §3.3, §4.1, §4.3а, §4.3б, §5, §8, §8.0, §10), `docs/adr/0063-voice-stt-zero-loss-dictation.md` [new].

| № | Пункт | Файл и имя теста | Ожидание |
|---|---|---|---|
| P1 | Таймаут `ready` сверх `readyTimeoutMs` (hello ушёл, `ready` не пришёл) и сбой `liveToken` во время речи не прерывают запись и не стирают `pcm`: `reconnecting`, `canReplay` [new] = `false`, на `stop()` сразу WAV в `liveFallback` без `replayAndFinish` (новый сокет не открывается) | `plugins/bb-plugin-voice-stt/tests/recorder.test.ts`: `ready timeout and liveToken failure degrade to local buffer without losing speech` | `ok` |
| P2 | `liveToken` параллельно с открытием сокета; не-JSON ошибка шлюза (502/504) и таймаут rpc не роняют запись | `plugins/bb-plugin-voice-stt/tests/recorder.test.ts`: `parallel liveToken and non-JSON gateway error keep recording alive` | `ok` |
| P3 | Зависший `decodeAudioData` и нулевой прирост отсекаются по `DECODE_TIMEOUT_MS`, `flushStream` не виснет дольше `FLUSH_TOTAL_TIMEOUT_MS`; автомат: `decodedChunkCount` [new] растёт только на успешном decode с приростом и не меняется при неудаче, `decodeFails++` только при новом куске; при `hasUndecodedTail()` на `stop()` уходит полный файл через `liveFallback`. Отдельный случай: после нескольких успешных decode **без нового куска** финальный decode в `flushStream` падает (таймаут или ошибка) → `finalDecodeFailed` [new] = `true`, `hasUndecodedTail()` = `true` при `owned.length === decodedChunkCount`, уходит полный файл | `plugins/bb-plugin-voice-stt/tests/capture-flush.test.ts`: `hung decodeAudioData times out and falls back to full recorder file without blocking stop` | `ok` |
| P4 | Превышение `STREAM_MAX_BLOB_BYTES` → файловый fallback без потери кусков | `plugins/bb-plugin-voice-stt/tests/capture-flush.test.ts`: `oversized recorder stream switches to full-file fallback` | `ok` |
| P5 | `pagehide`, три случая: пустая запись → `cancel`; непустая → `stop({ warm: false })` [new] без синхронного `capture.stop()` до `flushStream`/`finishRecording`, текст доставлен; летящий `finishing` не отменяется (`deliver` вставляет текст) | `plugins/bb-plugin-voice-stt/tests/recorder.test.ts`: `pagehide preserves in-flight finishing, auto-stops non-empty recording and cancels empty start` | `ok` |
| P6 | Ошибка `liveFallback` на `finishing` сохраняет запись (`canRetry`, без авто-сброса 8 с), `retry()` доставляет текст | `plugins/bb-plugin-voice-stt/tests/recorder.test.ts`: `failed fallback retains audio for retry and delivers on second attempt` | `ok` |
| P7 | Удалённый `context.tempDir` пересоздаётся `mkdir` recursive перед `mkdtemp` | `plugins/bb-plugin-voice-stt/tests/chain.test.ts`: `recreates missing tempDir before mkdtemp` | `ok` |
| P8 | Путь `callTranscribe` (зарегистрированный RPC `liveFallback`): отклонение `Host is not connected` на первой попытке → ровно один повтор через `HOST_RETRY_DELAY_MS` [new] (`withHostRetry` [new]), транскрипт возвращается; нетранзиентная ошибка не повторяется | `plugins/bb-plugin-voice-stt/tests/server-fallback-retry.test.ts` [new]: `RPC liveFallback via callTranscribe retries once on transient host disconnect` | `ok` |
| P9 | Путь WS-финиша (замыкание `liveFallback`, переданное как `fallback` в `createLiveVoiceHandler`): то же — один повтор через `HOST_RETRY_DELAY_MS` [new], транскрипт возвращается | `plugins/bb-plugin-voice-stt/tests/server-fallback-retry.test.ts` [new]: `WS finish fallback retries once on transient host disconnect` | `ok` |
| P10 | Гонка `pagehide` и `finishRecording()` в режиме `MediaRecorder`: `takeRecording()` [new] до `mr.stop()` отдаёт owned-массив по ссылке; `capture.stop()`/`discardRecorder()` во время ожидания `mr.onstop` не очищает его и не снимает `ondataavailable`; финальный `dataavailable` после `mr.stop()` попадает в массив; в `liveFallback` уходит файл со всеми кусками, включая финальный | `plugins/bb-plugin-voice-stt/tests/recorder.test.ts`: `pagehide during recorder-mode finish keeps owned chunks and sends full file` | `ok` |
| P11 | Короткая запись в файловом режиме (до `mr.stop()` кусков 0): единственный финальный `dataavailable` после `mr.stop()` попадает в файл (не «тишина»); ожидание `mr.onstop` ограничено `RECORDER_STOP_TIMEOUT_MS` [new] — по таймауту файл собирается из уже полученных кусков; кусок, пришедший после таймаута, лежит в owned-массиве и уходит при `retry()` | `plugins/bb-plugin-voice-stt/tests/capture-flush.test.ts`: `short recording keeps final chunk after stop and bounds onstop wait by RECORDER_STOP_TIMEOUT_MS` | `ok` |
| P12 | Owned-массив пуст после `onstop`/таймаута: при `pcm.length > 0` в `liveFallback` уходит WAV из `pcm[]`; при пустом `pcm[]` — `phase: "error"`, `canRetry: false`, текст «браузер не отдал запись», диагностика `recorder produced no data`, `deliver` с `engine: "silence"` не вызывается. `finishRecording()` бросил при непустом массиве → `error` + `canRetry: true`, `retry()` отправляет весь массив | `plugins/bb-plugin-voice-stt/tests/recorder.test.ts`: `empty recorder output uses PCM or reports browser data loss, never silence` | `ok` |
| P13 | `retry()` одиночный (второй вызов во время повтора не шлёт второй `liveFallback`), повторная ошибка снова даёт `error` + `canRetry`, цель вставки сохраняется между попытками, успешный `deliver` (первый или повторный, включая «тишина») обнуляет снимок (`canRetry: false`, повторный `retry()` — no-op) | `plugins/bb-plugin-voice-stt/tests/recorder.test.ts`: `retry is single-flight, keeps composer target and clears snapshot on delivery` | `ok` |
| P14 | Явный отказ от записи — закрытый список: (1) `Esc` на плашке `error` с `canRetry` → `dismiss()`, снимок сброшен, `retry()` — no-op; (2) `dragDiscardsRetry(view)` [new] = `true` ровно при `phase === "error" && canRetry === true` (для `recording`, `finishing`, `done`, `error` без `canRetry`, `idle` — `false`), и следующий за ним `dismiss()` сбрасывает снимок; (3) `pressStart` в `error` с `canRetry` сбрасывает снимок; авто-скрытие `done` снимка не оставляет; в `error` с `canRetry` таймер авто-скрытия не взведён (через 8 с снимок цел) | `plugins/bb-plugin-voice-stt/tests/recorder.test.ts`: `explicit abandonment clears retry snapshot and auto-hide leaves none` | `ok` |
| P15 | Причина ошибки `liveToken` не теряется: исходный промис хранится, неперехваченного отклонения нет; ошибка с «живой ввод выключен» → `fail()`, транзиентная (`HTTP 502`, таймаут RPC) → `reconnecting` без потери `pcm` | `plugins/bb-plugin-voice-stt/tests/recorder.test.ts`: `liveToken rejection keeps its reason: disabled fails, transient degrades` | `ok` |

Существующие тесты `plugins/bb-plugin-voice-stt/tests/recorder.test.ts` с реплеем после обрыва сразу за `hello` (`canReplay` [new] = `true`) остаются зелёными без правок.

Вне гарантии `0.1.29` и вне приёмки: выгрузка или перезагрузка вкладки и убийство процесса браузера (снимок только в памяти, спека §3.3); речь, которую браузер не отдал ни кусками `MediaRecorder`, ни в `pcm[]` (P12 проверяет честную ошибку вместо «тишины»). Ручная проверка телефона — спека §10 п. 7–8.

Смотрит ревьюер: нет удалённых или ослабленных существующих `expect` в `git diff origin/main -- 'plugins/bb-plugin-voice-stt/tests/*'`; счётчик тестов и версия `0.1.29` в `plugins/bb-plugin-voice-stt/STATUS.md` и `plugins/bb-plugin-voice-stt/package.json` записываются по фактическому прогону на этапе кода; в репозитории нет приватных ID, путей и доменов стенда.

## Как проверять

Из `plugins/bb-plugin-voice-stt`:

```text
npm test
npm run typecheck
npm run build
```

Все три команды зелёные (существующие тесты + P1–P15, без упавших и пропущенных).

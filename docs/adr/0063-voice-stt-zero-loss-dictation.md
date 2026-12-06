---
title: Voice STT — нулевая потеря диктовки при лагах сервера и зависании WebKit
status: accepted
date: 2026-12-06
---

# Voice STT — нулевая потеря диктовки при лагах сервера и зависании WebKit

## Контекст

В версии `0.1.28` плагина `plugins/bb-plugin-voice-stt` («Gemini STT Live Voice») при диктовке с телефона на фоне фризов сервера и прерываний WebKit выявлены четыре класса потери речи:

1. **Сброс живой записи по 5-секундному таймауту `ready` и ошибке `liveToken`** (`plugins/bb-plugin-voice-stt/src/ui/recorder.ts`, строки 696–725 и 477–485). Оверлей сразу показывает «Говорите…», микрофон пишет в локальный `pcm[]`. `openSocket()` открывает WebSocket (на сервере стартует `HELLO_TIMEOUT_MS` = 3 000 мс в `plugins/bb-plugin-voice-stt/src/live-ws.ts`, строка 17, без записи в лог) и только в `onopen` вызывает HTTP `POST .../rpc/liveToken`. При фризах event loop и задержках мобильной сети цепочка `WS open → POST liveToken → hello → readConfig → setupComplete → ready` не укладывается в `READY_TIMEOUT_MS` = 5 000 мс (или падает `liveToken`), что вызывает `fail()`, отправку `cancel` и уничтожение буфера через `teardown()`.
2. **Зависание `decodeAudioData` и кнопки «Стоп» на iOS в потоковом `MediaRecorder`** (`plugins/bb-plugin-voice-stt/src/ui/capture.ts`, строки 644–736 и 803; `plugins/bb-plugin-voice-stt/src/ui/recorder.ts`, строки 969–982). После сбоя Web Audio (`webAudioBroken = true`) включается потоковый `MediaRecorder` (`audio/mp4` кусками по 400 мс), сторож отключается (`clearWatch()`), и каждые 400 мс `decodeOnce()` заново перекодирует весь накопленный Blob через `OfflineAudioContext.decodeAudioData` без таймаута и без проверки прироста сэмплов. При зависании WebKit промис `decodeBusy` блокируется навечно, «Стоп» зависает на `await this.decodeBusy` с вечным `flushing`, теряя полный `audio/mp4` из `mrChunks`.
3. **Потеря готового текста (`deliver skipped: phase idle`) и стирание аудио при сбое фоллбэка** (`plugins/bb-plugin-voice-stt/src/ui/recorder.ts`, строки 282–285, 495–498, 549–642). При мёртвом сокете `stop()` тратит до 5 с на `replayAndFinish()`, затем до 7–15 с на `liveFallback`; событие `pagehide` (`onPageHide`) вызывает `cancel("pagehide")` и убивает уже летящий `finishing`. Сетевая ошибка `liveFallback` или кратковременный реконнект хост-демона («Host is not connected») вызывает `fail()` и `teardown()` без возможности повторно отправить уже записанное аудио.
4. **`ENOENT` файловой цепочки после автоочистки `/tmp`** (`plugins/bb-plugin-voice-stt/src/chain.ts`, строка 99; `plugins/bb-plugin-voice-stt/host.ts`, строка 25). Долгоживущий host-воркер держит `context.experimental_paths.tempDir`, и после удаления каталога в `/tmp` вызов `mkdtemp(join(context.tempDir, "voice-stt-"))` падает без предварительного `mkdir(..., { recursive: true })`.

## Решение

Принят **инвариант нулевой потери диктовки** (целевая версия `0.1.29`): если микрофон захватил хотя бы один непустой кусок речи и пользователь явно не отменил запись (`Esc`, закрытие крестиком или перенос кнопки при удержании), наговоренное аудио никогда не уничтожается из-за лагов сервера, таймаутов сокета, зависания декодера или ошибки доставки.

1. **Старт без сброса, параллельный `liveToken` и защита RPC** (`plugins/bb-plugin-voice-stt/src/ui/recorder.ts`, `plugins/bb-plugin-voice-stt/src/ui/rpc.ts`, `plugins/bb-plugin-voice-stt/src/live-ws.ts`):
   - В `openSocket()` и `openReplay()` вызов `callRpc("liveToken", {})` запускается сразу параллельно с `wsFactory(wsUrl())` (с немедленным `.catch(() => null)`, чтобы не плодить неперехваченные отклонения); в `onopen` берётся уже летящий промис (`wsFactory` по-прежнему вызывается синхронно в `pressStart`).
   - Таймаут ожидания `ready` (`READY_TIMEOUT_MS` → 8 000 мс, `deps.readyTimeoutMs` сохранён) больше не вызывает `fail()`: при `readySeen === false` в фазе `recording` закрывается только текущая попытка (если `a.helloSent`, шлётся `{ type: "cancel", reason: "ready timeout → local buffer" }`, затем `a.dead = true` и `a.sock?.close()`), в диагностику пишется `reportDiag("ready timeout → local buffer")`, фаза переходит в `reconnecting` с уведомлением «сервер занят — пишу локально, распознаю в конце», а захват в `pcm[]` продолжается.
   - Ошибка `liveToken` в `recording`/`reconnecting` переводит в `reconnecting` без потери `pcm[]`; жёсткий `fail()` остаётся только при явном отключении живого ввода (`/живой ввод выключен/i`).
   - Флаг `everConnected` [new] выставляется в `true` при первом `a.helloSent = true`: на `stop()` при мёртвом сокете, если `everConnected === false` [new], сразу запускается `fileFallback()` без `replayAndFinish()`; если `everConnected === true` [new], запускается `replayAndFinish()` с укороченным бюджетом `RECONNECT_TIMEOUT_MS` = 2 000 мс.
   - В `plugins/bb-plugin-voice-stt/src/ui/rpc.ts` добавляются таймауты через `AbortSignal`: `RPC_SHORT_TIMEOUT_MS` = 10 000 мс [new] (`liveToken`/`clientLog`) и `RPC_FALLBACK_TIMEOUT_MS` = 70 000 мс [new] (`liveFallback`), а также безопасный разбор не-JSON ответа (`!response.ok` при HTML 502/504 даёт `Error("HTTP <status>")`, а не сырой `SyntaxError`).
   - В `plugins/bb-plugin-voice-stt/src/live-ws.ts` при срабатывании `helloTimer` перед `sock.close(BUSY_CLOSE_CODE, "hello timeout")` пишется лог `live-voice: hello timeout` (`HELLO_TIMEOUT_MS` = 3 000 мс и поведение после `ready` не меняются).

2. **Защита потокового `MediaRecorder` на iOS** (`plugins/bb-plugin-voice-stt/src/ui/capture.ts`, `plugins/bb-plugin-voice-stt/src/ui/recorder.ts`):
   - В `decodeOnce()` вызов `ctx.decodeAudioData(buf)` соревнуется с таймаутом `DECODE_TIMEOUT_MS` = 1 500 мс [new].
   - Введён учёт прогресса: `decodedChunkCount` [new] и `lastDecodedSamples` [new]. Если появился новый непустой кусок (`!final && mrChunks.length > decodedChunkCount` [new]), а декодирование завершилось таймаутом, ошибкой или `ch.length <= lastDecodedSamples` [new], счётчик `decodeFails` инкрементируется.
   - При `decodeFails >= STREAM_MAX_DECODE_FAILS` или превышении суммарного размера `mrChunks` порога `STREAM_MAX_BLOB_BYTES` = 512 * 1024 [new] потоковый режим отключается (`this.streaming = false`) и отдаётся событие `{ kind: "fallback", info }` — по окончании записи в `liveFallback` уходит весь накопленный файл из `mrChunks`.
   - В `MicCapture` и `MicCaptureLike` добавлен метод `hasUndecodedTail(): boolean` [new] (`mode === "recorder" && mrChunks.length > decodedChunkCount` [new]).
   - В `flushStream()` ожидание декода ограничено `FLUSH_TOTAL_TIMEOUT_MS` = 1 500 мс [new] (после `FLUSH_WAIT_MS` = 700 мс). Если после flush `hasUndecodedTail?.() === true` [new], `recorder.stop()` отменяет живую сессию (`{ type: "cancel", reason: "stream tail undecoded → full recorder file" }`) и идёт файловым путём `finishRecording()` → `liveFallback`, отправляя весь `audio/mp4`. На время `flushing` оверлей показывает `notice: "завершаю запись…"`, не переводя фазу в `finishing` до досылки хвоста.
   - В режиме `recorder` раз в `WATCH_MS` сторож проверяет, что при `mr.state === "recording"` событие `ondataavailable` не молчит дольше `RECORDER_STALL_MS` = 3 000 мс [new] (иначе вызывается `mr.requestData()`; при `track.readyState === "ended"` отправляется диагностика `state`/`failed`).

3. **Защита `pagehide`, ручной `retry()` и серверный ретрай отключения хоста** (`plugins/bb-plugin-voice-stt/src/ui/recorder.ts`, `plugins/bb-plugin-voice-stt/src/ui/RecordingOverlay.tsx`, `plugins/bb-plugin-voice-stt/server.ts`):
   - `onPageHide`: в фазе `finishing` вызывает только `capture.stop()`, не отменяя летящее распознавание; в `recording`/`reconnecting` с захваченным звуком (`pcm.length > 0 || capture.isRecorderMode?.()`) вызывает `recorder.stop()` вместо `cancel("pagehide")`; пустую запись по-прежнему отменяет. Явный `cancel` по `Esc`/переносу не меняется.
   - Введены `RetryPayload` [new] (`{ kind: "pcm", wav: Uint8Array }` | `{ kind: "file", audio: RecordedAudio }`), `RecorderView.canRetry` [new] и `recorder.retry(): void` [new]. Перед `fileFallback()`/`finishRecording()` сохраняется снимок аудио при непустом звуке; ошибка распознавания в `finishing` останавливает микрофон, сохраняет `RetryPayload` [new], переводит в `phase: "error"` и `canRetry: true` [new]. В `RecordingOverlay.tsx` при `canRetry` [new] отключается 8-секундное авто-скрытие, `cardHint` показывает «Запись сохранена. Нажмите — повторить отправку (Esc — закрыть)», а тап по плашке вызывает `voiceRecorder.retry()` [new]. `Esc` (`dismiss()`) или старт новой записи очищают снимок.
   - В `plugins/bb-plugin-voice-stt/server.ts` (`callTranscribe`, `liveFallback`): при `primaryHostId() === null` или транзиентной ошибке `/host is not connected|no primary machine is connected/i` выполняется одна повторная попытка через `HOST_RETRY_DELAY_MS` = 1 500 мс [new].

4. **Идемпотентное создание `tempDir` в host-воркере** (`plugins/bb-plugin-voice-stt/src/chain.ts`):
   - В `runTranscribeChain` перед `mkdtemp(join(context.tempDir, "voice-stt-"))` выполняется `await mkdir(context.tempDir, { recursive: true })`.

## Последствия

- Лаги сервера при старте и кратковременные сетевые обрывы больше не обнуляют живую речь: запись продолжается в локальном буфере и распознаётся при завершении.
- Зависание `OfflineAudioContext.decodeAudioData` на iOS больше не блокирует кнопку «Стоп» и не теряет уже записанный `audio/mp4` из `MediaRecorder`: недокодированный хвост или слишком большой поток безопасно переключаются на отправку целого файла.
- Неудачная доставка через `liveFallback` (например, из-за краткого реконнекта хост-демона или обрыва сети) не стирает запись: пользователь может повторить отправку одним тапом, а серверный однократный ретрай закрывает большинство кратких разрывов автоматически.
- Уходит риск `ENOENT` в долгоживущих host-воркерах после очистки `/tmp`.

[Спека](../specs/voice-stt-live.md), §3.2, §3.3, §4.1, §4.3а, §5, §8, §8.0; [ADR-0016](0016-voice-stt-mic-capture.md).

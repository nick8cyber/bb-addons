# Gemini STT Live Voice (`bb-plugin-voice-stt`)

Плагин голосового ввода для BB (версия `0.1.32`, id `voice-stt`, отображаемое имя — **Gemini STT Live Voice**). Объединяет файловый сервис транскрибации `ai.voice.transcribe` и потоковую живую диктовку через Gemini Live.

Подробный статус релизов и живых проверок: [STATUS.md](STATUS.md).

## Режимы работы

- **Файловая цепочка (`ai.voice.transcribe`):** нативный микрофон в строке ввода передаёт запись в цепочку `ffmpeg → Gemini Live → Codex → Groq` с ротацией 1–2 ключей Gemini, единым пейсингом Gemini Live (`30 с` burst + `1,25×`, `src/pace.ts`), обходом Gemini Live для записей длиннее `90 с` при наличии батч-фоллбэка и подавлением штампов тишины Whisper в `src/groq.ts`.
- **Живой режим (диктовка):**
  - перетаскиваемая плавающая кнопка микрофона (FAB): тап — старт/стоп, удержание — push-to-talk, перенос в покое (`≥ 24 px` касанием / `≥ 10 px` мышью), горячие клавиши `Ctrl/Cmd+Shift+V` и `Esc`, тап по плашке записи — завершить и вставить;
  - выбор микрофона на каждом устройстве с проверкой уровня (режим «Авто» на macOS пропускает iPhone/Continuity и виртуальные входы) и тёплый микрофон на десктопе (`micWarmSeconds`, по умолчанию `30 с`, на мобильных выключается сразу);
  - мобильный теневой `MediaRecorder` с `0 мс`: при молчании iOS Web Audio `600 мс` захват бесшовно переходит на него без потери начала фразы, декодирует поток на лету в ту же сессию Gemini Live (или откатывается на файловую цепочку при ошибке декода);
  - устойчивость и цель вставки: `Screen Wake Lock` во время записи, живой реконнект WebSocket при обрыве, изоляция сессий Gemini Live в `node:worker_threads` и приоритет открытого редактора отложенного сообщения (`queued-message`) перед нижним композером (если курсор не стоит явно в нижнем поле).

## Настройки

| Ключ | По умолчанию | Назначение |
|---|---|---|
| `geminiKeys` (secret) | — | 1–2 ключа Gemini (AI Studio), по одному на строку |
| `groqApiKey` (secret) | — | Опциональный ключ Groq для резервного этапа `whisper-large-v3-turbo` |
| `language` | `""` | Код языка BCP-47 (`ru`, `ru-RU`); пусто — автодетект |
| `geminiLiveModel` | модель по умолчанию | Live-модель Gemini для `BidiGenerateContent` |
| `groqModel` | модель по умолчанию | Батч-модель транскрибации Groq |
| `transcriptionMode` | `smart` | Режим `inputAudioTranscription.mode`: `smart` или `verbatim` |
| `liveInput` | `true` | Включить кнопку, команды и оверлей живого режима |
| `micWarmSeconds` | `30` | Время удержания тёплого микрофона на десктопе (`0` — выключать сразу) |
| `vocabularyTerms` | — | Пользовательский словарь терминов для живого ввода |

## CLI

```bash
bb voice-stt status              # состояние ключей, Codex, Groq и ffmpeg
bb voice-stt transcribe <file>   # прогнать аудиофайл через цепочку движков
```

## Проверка и сборка

```bash
npm ci
npm run typecheck
npm test
npm run build
```

## Документация

- [STATUS.md](STATUS.md)
- [Спецификация файловой цепочки](../../docs/specs/voice-stt.md)
- [Спецификация живого режима](../../docs/specs/voice-stt-live.md)
- [ADR-0014](../../docs/adr/0014-voice-stt-live-floating-button.md) · [ADR-0016](../../docs/adr/0016-voice-stt-mic-capture.md) · [ADR-0063](../../docs/adr/0063-voice-stt-zero-loss-dictation.md)

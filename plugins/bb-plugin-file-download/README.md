# File Download (`bb-plugin-file-download`)

Фронтенд-плагин для веб-версии и PWA BB: добавляет над предпросмотром файлов явную плашку с кнопкой **«Скачать»** (`experimental_saveFile`) и встроенное `<iframe>` PDF-превью. Спецификация: [docs/specs/file-download.md](../../docs/specs/file-download.md).

## Возможности

- **Явное скачивание без автозагрузки:** открытие ссылки на файл показывает обычный предпросмотр (`Original`) с плашкой «Скачать» сверху. Загрузка запускается только по нажатию кнопки — автоматического скачивания при открытии предпросмотра нет.
- **Встроенное PDF-превью:** для `.pdf` в браузерах со встроенным просмотрщиком (`navigator.pdfViewerEnabled === true`) файл читается один раз и рендерится в `<iframe>` через `Blob` URL; тот же `Blob` переиспользуется кнопкой «Скачать». Если встроенного viewer нет (например, в мобильном Chrome), отображаются стандартная карточка `Original` и плашка «Скачать».
- **Лимит размера 100 МБ:** размер проверяется по `sizeBytes` до сборки `Blob`, чтобы не дублировать память вкладки; слишком крупные файлы отклоняются с понятным сообщением в плашке.
- **Разрешение `hostId` для всех источников (`src/resolve.ts`):**
  - `workspace` — `sdk.projects.fileContent({ projectId, environmentId?, hostId?, path })` (с добором `projectId` через `environments.get` для непроектных воркспейсов);
  - `host` — `sdk.files.read({ hostId?, path })` с разрешением `source.experimental_hostId` или цепочки `threadId → environmentId → hostId` для удалённых хостов;
  - `thread-storage` — `sdk.threads.storageLocation({ threadId })` → `sdk.files.read({ hostId, path })`.
- **Без отдельного HTTP-роута:** чтение выполняется через авторизованный `useSdk()` в браузере, серверная точка входа `server.ts` — пустая заглушка для сборки.

## Покрытые расширения и пересечение `md`

Слот `fileOpener` (`id: "download"`) покрывает статический набор документных, табличных, архивных и медиа-расширений:

`md, txt, pdf, csv, tsv, json, jsonl, xml, yaml, yml, toml, ini, log, patch, diff, zip, tar, gz, tgz, bz2, xz, 7z, rar, xlsx, xls, docx, doc, pptx, ppt, png, jpg, jpeg, gif, webp, svg, bmp, ico, mp3, wav, ogg, flac, mp4, webm, mov, html, htm, ics`

Расширения исходного кода (`ts`, `py`, `go` и т. п.) намеренно не перехватываются.

**Пересечение `md` с `md-editor`:** оба плагина регистрируют расширение `md` на слоте `fileOpener`. По умолчанию `md` остаётся у `file-download` (предпросмотр с кнопкой «Скачать»), а Markdown PRO доступен через «Open with → Markdown PRO» или клиентскую настройку в **Settings → Files**.

## Проверка и сборка

```bash
npm ci
npm run typecheck
npm test
npm run build
```

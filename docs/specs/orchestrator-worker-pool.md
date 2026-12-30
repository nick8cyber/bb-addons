---
title: Orchestrator — пул внешних воркеров (WorkerPoolHealth), Remote CheckRunner и распределённый delegate
status: approved
updated: 2026-12-30
revision: 38.9 (r38.9 / PLUG-579, r34.84 — пометка в §6.2 п.4 об уточнении проверки кода спеки в [orchestrator.md](orchestrator.md) §56; r38.8 / PLUG-614 — §3.3 п.1: зависимости оркестратора монтируются и при изменении scripts/check-docs-emails.mjs [new]; r38.7 / PLUG-487, r34.46, ADR-0071 — правки Фазы 3Б по spec_review-1 и design_check архитектора (Б1–Б3, Н4–Н5, заметки а/б): (Б1+а) единый затвор `60 с` для всех веток перевыпуска удалённого делегирования (`lease`, транспортный отказ `pullRemoteDelegationIntoQuarantine`, `toFailed`/`toStalled`/`toQuota`, включая `onThreadFailed` при немом обрыве): сначала `worker-pool.fenceDelegation`, немедленный пропуск только при `{ protocolVersion: 3, fenced: true }` или доказанной смене `sandboxBootId`, иначе `LeaseFailoverQuarantine` (`remaining = 60_000 - elapsed`); после срабатывания затвора и `store.closeRemoteEpoch` ставится `remote-lease-fenced` [new], и `confirmStop` снимает ретраи/очередь, вызывает `threads.stop` best-effort и считает остановку подтверждённой ограждением (без вечного `watchdog-stop` на офлайн-хосте); `checkTimers` пропускает `firstResponseSeconds → toStalled` для строк с `remote-lease-quarantine`; (Б2) `lastConfirmedLeaseMonoMs` фиксируется по моменту получения успешного ответа `renewAckMonoMs` [new] (`t_worker_received <= t_server_ack`, как `lastAckMonoMs` в `release-checks.ts`) вместо момента отправки, с отсечкой повторных `renewDelegationLease` в карантине при `nowMono + renewDelegationLeaseMs > lastConfirmedLeaseMonoMs + (SERVER_LEASE_EXPIRE_MS - WORKER_LEASE_KILL_MS - DEFAULT_KILL_GRACE_MS)` без окна split-brain; (Б3) в §8.2 п.1 точка закрытия задачи привязана к реальному методу `taskCleanup` в `janitor.ts` (с пропуском активных `running`/`dispatching` строк), а в `janitor.run()` дренаж `drainRemoteCleanupQueue` выполняется строго при `!opts.dryRun && apply` (§15), при этом событийный дренаж по `onNodeHealthy` продолжает работать при `mode: "report"` / `enabled: false`; (Н4) убрана ошибочная ссылка на `queueWaitTimeoutMs` для `delegate` и зафиксирован однократный инфраструктурный перевыпуск того же маршрута (`remote-lease-failover` [new]) при `autoFallback: true` для одномаршрутных уровней / последнего маршрута цепочки; (Н5+б) выровнено единое условие `processesAlive === true` внутри `hasFreshRemoteLease`, `onNodeHealthy` срабатывает при выходе из `cooldown`/начального состояния в `healthy` или `busy`, аддитивный `lease.workerLease?.dispose()` согласован с глобальным `retainedLease` и `isRetained()` в `host.ts` (сохраняя `retainCalls === 1` на `ping`), таймеры `startDelegationLeaseLoop` и `LeaseFailoverQuarantine` помечаются `.unref?.()` и гасятся через `watchdog.stopAllRemoteLeases()` [new] в `bb.onDispose` (`server.ts`), учтено обновление `tests/remote-sandbox-probe.test.ts`; r38.6 / PLUG-487, r34.45, ADR-0071 — Фаза 3Б редакции v2 (финал эпика PLUG-484): расширение §7–§8: повышение `WORKER_POOL_PROTOCOL_VERSION` до `3` с fail-closed проверкой v2↔v3 и двумя `.strict()` RPC-методами `worker-pool.renewDelegationLease` [new] (`timeoutMs: 10_000`, `experimental_retryable: false`, направление `Сервер → Воркер` каждые `LEASE_RENEW_INTERVAL_MS = 10_000`) и `worker-pool.fenceDelegation` [new] (`timeoutMs: 15_000`, `experimental_retryable: false`); на воркере (`plugins/bb-plugin-orchestrator/src/host.ts`) — удержание `context.experimental_retainWorker()` (`ExperimentalHostWorkerLease`) пока активна аренда делегирования, монотонный таймер `process.hrtime.bigint()` (`WORKER_LEASE_KILL_MS = 30_000`) без зависимости от `Date.now()`, закрытие локальной эпохи `a<N>`, запись маркера ограждения `.fenced-<delegationId>-a<N>.json` вне рабочего дерева Git и остановка дерева процессов агента через `experimental_killProcessesWithCwdUnder({ directories: [workspacePath], graceMs: 5_000 })` [new] с инъекцией в `HostRuntimeOptions` для детерминированных тестов; на основном сервере (`plugins/bb-plugin-orchestrator/src/watchdog.ts`, `plugins/bb-plugin-orchestrator/src/remote-delegate.ts`) — `startDelegationLeaseLoop` [new] (`10 с`), защита долгого мышления LLM при живой подтверждённой аренде (`hasFreshRemoteLease` [new]), немедленный экспоненциальный `cooldown` узла через `reportNodeFailure` (`30 с → 2 мин → 10 мин`, выход после 3 успешных пингов подряд) и неблокирующий барьер `SERVER_LEASE_EXPIRE_MS = 60_000` (`monotonicNowMs() - lastConfirmedLeaseMonoMs >= 60_000`, досрочное снятие строго при доказанной смене `sandboxBootId` или подтверждённом `fenced: true` от воркера) с отсечением запоздавших бандлов `a<N>` в `BEGIN IMMEDIATE`; append-only миграция `remote_cleanup_queue` [new] (13 колонок + уникальный индекс `(host_id, delegation_id, epoch)`) в конец `MIGRATIONS` (`plugins/bb-plugin-orchestrator/src/store.ts`, индекс `79`, без правок `plugins/bb-plugin-orchestrator/src/migrations.ts`), идемпотентная постановка `cleanupRemoteDelegationOrEnqueue` [new] при неуспехе `cleanupRemoteDelegationBestEffort`, дренаж на проходе `plugins/bb-plugin-orchestrator/src/janitor.ts` и по `WorkerPoolHealth.onNodeHealthy` [new] для `healthy`/`busy` узлов с пред-убийством процессов внутри `cleanupDelegation`, экспоненциальным backoff и удалением при успехе/отсутствии каталога, а также очистка по `bb.events.on("experimental_host.deleted", ({ host }) => store.deleteRemoteCleanupByHost(host.id))` в `plugins/bb-plugin-orchestrator/server.ts`; r38.5 / PLUG-486, ADR-0070 — правка по design_check-1 архитектора (Б1–Б3, Н1–Н3): (Б1) включены `plugins/bb-plugin-orchestrator/src/merge.ts` и `plugins/bb-plugin-orchestrator/src/janitor.ts` в область изменений Ф3А — `checkStaleResult` для удалённых делегирований (`remote_host_id != null || remote_epoch != null`) никогда не вызывает `deps.environment`/`deps.environmentById` и локальный `deps.git(env.path, ...)`, а проверяет `refs/heads/<result_branch>` и `task_remote_epochs`, а `janitor.ts` не добавляет `environmentId` удалённых делегирований в локальный обход `existsSync(path)`; (Б2) в `watchdog.ts` финальная карантинная вытяжка и `specRoundCodePaths` по `<countAnchor>..<quarantineTip>` выполняются строго ДО `setStatusIf("running", "done")`, на чекпоинтах `spec`-уровня проверка идёт до промоушена без промоушена и без записи `result_*` при наличии `isCodePath` (а промежуточные чекпоинты `spec`-уровня не записывают `result_*` до прохождения финальной проверки), `stale-epoch` не переводит в `done`, разведены сбои целостности (`remote-pull-failed` + `markFailedFinal(..., ["running"])`) и транспортные/RPC-сбои (`reportNodeFailure` + штатный перевыпуск `a<N+1>`), а `collectRoundResult`/`specRoundCodePaths` полностью пропускают локальный `deps.round.environment` для строк с `remote_host_id != null` (включая `cancelled`); (Б3) идемпотентный учёт `activeDelegateSlots` в `WorkerPoolHealth` по `delegationId` (`releaseDelegateSlot` [new], `syncActiveDelegations` [new], `store.listActiveRemoteDelegations` [new]), восстановление из SQLite при старте и `reloadConfig()` и гарантированное освобождение при любом выходе из `dispatching|running`; (Н1–Н3) актуализация `WORKER_POOL_PROTOCOL_VERSION = 2` в §1.1 п.2, §2.3 п.1, §2.4 п.1, штатное игнорирование кода `5` у `git config --unset-all`, локальный путь (0 RPC) при `!QUARANTINE_TASK_KEY_RE.test(taskKey)` или недоставленном `contractBaseSha` и разрешение `continueFrom` через `git rev-parse --verify <from>^{commit}` в 40-hex `continueFromSha`; r38.4 / PLUG-486, r34.44, ADR-0070 — Фаза 3А редакции v2: расширение §5–§6: повышение `WORKER_POOL_PROTOCOL_VERSION` до `2` и добавление 6 `.strict()` RPC-методов (`probeSandbox`, `prepareDelegation`, `pullSnapshot`, `pullBundleChunk`, `pullBundleClose`, `cleanupDelegation`) с явными `callOptions.timeoutMs` и `experimental_retryable: false`; удалённый `probeSandboxForTarget` (`plugins/bb-plugin-orchestrator/src/zero-leak-sandbox.ts`) с проектным затвором `allowRemoteWorkers`, каноническим вектором `bwrap --unshare-net` + проверкой недоступности петли хоста `127.0.0.1:0`, монотонным кэшем выбора `30–60 с` + живым preflight на допуске и локализацией отказа одного узла без глобального `route_holds`; распределённый `delegate` с доставкой `baseSha`/`continueFromSha` через `streamGitBundle`, персистентным worktree `<cacheRoot>/delegations/<delegationId>-a<N>` в `experimental_paths.dataDir` (НЕ `tempDir`, без `remote.origin.url`, SSH/Git-ключей и `post-commit` хуков) и спавном `threads.spawn` с `{ type: "host", hostId, workspace: { type: "unmanaged", path } }` (проверено по SDK 0.6.132); серверная вытяжка Git в карантин `refs/bb-incoming/<taskKey>/a<N>` (чекпоинты `30–60 с` + финал, куски `<= 256 КБ`, `transfer.fsckObjects=true`, квота `bundleMaxBytes`, `merge-base --is-ancestor <baseSha>`, строгий fast-forward от прошлого чекпоинта), двухфазный CAS активной эпохи `a<N>` в SQLite `BEGIN IMMEDIATE` (`task_remote_epochs` + `delegations.remote_*`, без синхронных git-вызовов по §24.1) и промоушен в `refs/heads/bb/<task>-<thread>/a<N>`; отчёт агента при закрытом `/api/v1/*` через `threads.output` / `thread.idle` и выполнение комментария/`in_review`/`spec-gate`/`merge`/`publish`/PR строго на основном сервере; r38.3 / PLUG-485 — правка по третьему spec_review: перевод инварианта `verifyLocalPrePublishIntegrity` в §4.1 п.2 с `HEAD`/рабочего дерева копии на фактически публикуемый объект коммита `targetSha = row.head_sha` в БД объектов Git — валидный 40-hex `row.head_sha` без фоллбэка на `HEAD`, совпадение с `row.audit_head_sha` (если записан), существование `git rev-parse --verify <row.head_sha>^{commit}`, `git rev-parse <row.head_sha>^{tree} === receipt.treeDigest`, `row.head_sha === receipt.candidateSha || pipelineShas.includes(row.head_sha)` по `row.pipeline_shas` этой выкладки — без требований `HEAD === row.head_sha` и пустого `git status --porcelain`, так как к шагу 6 `restorePendingReleaseCopy` уже возвращает копию координатора на исходную ветку, а `publishReleaseLocked` пушит объектный SHA `${headSha}:refs/heads/...`; r38.2 / PLUG-485 — правки по повторному spec_review: уточнение инварианта `verifyLocalPrePublishIntegrity` в §4.1 п.2 без требования предковости для обоих путей `applyReleaseTrailer` (`git commit --amend` на неопубликованной ветке и 1–2 `--allow-empty` коммита на опубликованной — `HEAD === row.head_sha`, `git rev-parse HEAD^{tree} === receipt.treeDigest`, `HEAD === receipt.candidateSha || pipelineShas.includes(HEAD)` и чистое дерево) и приведение списка терминальных статусов очистки `release_remote_checks:<releaseId>` к фактическому `ReleaseStatus` (`published`, `failed`, `rejected`, при установке `terminal_at`); r38.1 / PLUG-485 — правки по design_check архитектора и spec_review: именованные ссылки `HEAD`/`refs/bb-bundle/<transferId>` с удалением в `finally` и ветка cache hit через `merge-base --is-ancestor`; `git clone --shared --no-checkout` + перезапись `alternates` на `/git-cache-objects` + `refs/remotes/origin/<targetBranch>` и `--ro-bind` объектов; `npm ci --include=dev` внутри изолированной `bwrap`-песочницы с очищенным от `scripts` `package.json`, политикой `depsInstallScripts` и выбором каталогов по диффу `baseSha...candidateSha`; `cacheRoot` по умолчанию в `experimental_paths.dataDir`, `ephemeralWorktree` в `experimental_paths.tempDir` и `context.experimental_retainWorker()`; явные `callOptions.timeoutMs`, запрет `experimental_retryable` на мутирующих/долгих методах, локальный путь при `checksMinutes > 29` и усечение `stdout`/`stderr` до `2 МиБ` UTF-8 под потолок `8 МиБ` `bb.host`; персистентная квитанция `release_remote_checks:<releaseId>` в `plugin_meta` и перенос кросс-архитектурного контрольного прогона на шаг 3; расширение `z.enum` `setSettingIntent`/`revertCriticalSetting` и `lastKnownSettings`; согласованные диапазоны `heartbeatFreshMs: 10000…30000` и `pollIntervalMs: 3000…14999` с правилом клампа; r38.0 / PLUG-485, r34.41; Фаза 1 v2)
adr: ../adr/0062-orchestrator-worker-pool-and-remote-checks.md, ../adr/0070-orchestrator-multihost-delegate-and-failover.md, ../adr/0071-orchestrator-monotonic-lease-and-remote-cleanup-queue.md
---

# Пул внешних воркеров (`WorkerPoolHealth`), изолированный `Remote CheckRunner` и распределённый `delegate`

Раздел §38 спеки [orchestrator.md](orchestrator.md), расширение шага 3 конвейера [orchestrator-release.md](orchestrator-release.md) и точка сопряжения с [orchestrator-zero-leak.md](orchestrator-zero-leak.md). Архитектурные решения и отклонённые варианты зафиксированы в [ADR-0062](../adr/0062-orchestrator-worker-pool-and-remote-checks.md) (Фаза 1), [ADR-0070](../adr/0070-orchestrator-multihost-delegate-and-failover.md) (Фаза 3А) и [ADR-0071](../adr/0071-orchestrator-monotonic-lease-and-remote-cleanup-queue.md) (Фаза 3Б).

> [!IMPORTANT] Область фаз (редакция v2) и границы между ними
> - **Фаза 0 (`PLUG-483`, [ADR-0064](../adr/0064-release-checks-cpu-isolation.md), и `PLUG-453`, [ADR-0058](../adr/0058-orchestrator-direct-tasks-sqlite-readonly.md)) не дублируется:** локальный щит основного сервера (общий `flock` на `check-changed-plugins-run.lock`, `--test-concurrency=2`, перенос в cgroup `../agents` и `nice -n 19` в `runProjectChecks`) остаётся единственным механизмом защиты локального прогона; локальный фоллбэк опирается на него напрямую.
> - **Фаза 1 (`PLUG-485`, §1–§4 этого документа):** настройки `workerPool` и `allowRemoteWorkers` в `CRITICAL_SETTINGS`, единый транспорт `bb.host`, служба здоровья пула `WorkerPoolHealth`, диагностические CLI (`pool status`, `pool ping`), потоковая инкрементальная доставка бандла `256 КБ` с обратным давлением, сквозной контракт карантина `refs/bb-incoming/<task>/a<N>` и `transfer.fsckObjects=true`, общий read-only кэш `node_modules` под `flock` и `--ro-bind`, обязательная песочница `bwrap --unshare-net`, монотонная аренда `10 с / 30 с / 60 с`, привязка вердикта с предрелизной локальной сверкой и управляемая очередь `60 с` с прозрачным локальным фоллбэком.
> - **Фаза 3А (`PLUG-486`, §5–§6 этого документа, [ADR-0070](../adr/0070-orchestrator-multihost-delegate-and-failover.md)):** расширение `workerPoolHostContract` до `WORKER_POOL_PROTOCOL_VERSION = 2`, удалённый `probeSandboxForTarget` (с проектным затвором `allowRemoteWorkers`, проверкой `bwrap --unshare-net` и изоляции петли хоста, кэшем выбора `30–60 с` + живым preflight на допуске и локализацией сбоя одного узла), распределённый `delegate` с персистентным worktree в `experimental_paths.dataDir`, серверная вытяжка Git в карантин `refs/bb-incoming/<taskKey>/a<N>` (чекпоинты `30–60 с` + финал, `fsck`, квота, предковость, строгий fast-forward, двухфазный CAS эпохи `a<N>` в `BEGIN IMMEDIATE` и промоушен в `refs/heads/bb/<task>-<thread>/a<N>`), а также отчёт агента через `threads.output` и серверный мост трекера при закрытом `/api/v1/*`.
> - **Фаза 3Б (`PLUG-487`, §7–§8 этого документа, [ADR-0071](../adr/0071-orchestrator-monotonic-lease-and-remote-cleanup-queue.md)):** повышение протокола до `WORKER_POOL_PROTOCOL_VERSION = 3`, монотонная фоновая аренда агентских делегирований `10 с / 30 с / 60 с` против split-brain в `plugins/bb-plugin-orchestrator/src/watchdog.ts` + `plugins/bb-plugin-orchestrator/src/host.ts` (`experimental_retainWorker`, `experimental_killProcessesWithCwdUnder`, `fenceDelegation`) и персистентная очередь отложенной уборки офлайн-воркеров `remote_cleanup_queue` в `plugins/bb-plugin-orchestrator/src/store.ts` + `plugins/bb-plugin-orchestrator/src/janitor.ts` (включая очистку по `experimental_host.deleted`).

> [!NOTE] Гигиена публичного репозитория
> В спецификациях, ADR, коде и тестах запрещены реальные имена хостов, IP-адреса, порты стендов, имена пользователей, внутренние идентификаторы `host_*` / `proj_*` / `thr_*` / `env_*` с длиной суффикса 6+ символов, домашние пути и литералы, похожие на секреты. В примерах используются только обезличенные роли (`primary-host`, `worker-a`, `worker-b`, `proj_a`, `proj_b`) и адреса RFC 5737 (`192.0.2.x`).

---

## 1. Настройки, проектный затвор и единый транспорт `bb.host`

### 1.1. Единый транспорт `bb.host` и исключение `ssh`-драйвера

Взаимодействие между основным сервером `bb-plugin-orchestrator` (`server.ts`) и узлами пула воркеров выполняется **исключительно** через типизированный хост-канал BB (`bb.host`):

1. **Точка входа хоста, удержание воркера и манифест плагина:**
   - В `plugins/bb-plugin-orchestrator/src/host.ts` [new] реализуется хост-модуль на базе `experimental_defineHostEntry({ contract, handlers })` из `@get-bb/plugin-sdk/host`.
   - При активации (инициализации модуля / первом вызове обработчика) `src/host.ts` берёт удержание **`context.experimental_retainWorker()`** и освобождает полученный хендл в `dispose()` (и при сигнале `context.lifecycle.signal`): это предотвращает принудительную выгрузку процесса воркера демоном `host-daemon` после 5 минут простоя, исключает ложную смену `daemonInstanceId` в `sandbox_boot_id` и сохраняет стабильное состояние активного узла пула.
   - В `plugins/bb-plugin-orchestrator/package.json` в секцию `"bb"` добавляется поле `"host": "./src/host.ts"` (сборка `bb plugin build` компилирует его в `dist/host.js`, аналогично `"server": "./server.ts"` → `dist/server.js`).
   - В `plugins/bb-plugin-orchestrator/src/worker-pool-contract.ts` [new] хранится единственный источник правды для `zod`-схем и констант протокола, разделяемый `server.ts`, `src/worker-pool.ts` [new], `src/release-checks.ts` [new] и `src/host.ts` [new].
   - На стороне сервера (`server.ts`) клиент создаётся вызовом `bb.hosts.experimental_client({ contract })`.
2. **Проверка совместимости SDK и версии протокола:**
   - Протокол версионируется целой константой `WORKER_POOL_PROTOCOL_VERSION = 2` (повышена с `1` в Ф3А, §5.1); минимальная совместимая версия SDK зафиксирована в `package.json` (`engines.bbPluginSdk: ">=0.6.132"`) и константе `MIN_HOST_SDK_COMPAT = "0.6.132"` [new].
   - Если у текущего рантайма BB отсутствует `bb.hosts?.experimental_client` (несовместимая версия хоста/SDK) либо узел отвечает версией `protocolVersion !== WORKER_POOL_PROTOCOL_VERSION`, пул работает **fail-closed**: такой узел не допускается к проверкам (при отсутствии клиентского API пул переходит в деградированный локальный режим с диагностикой в `pool status`), а локальная работа оркестратора не нарушается.
3. **Исключение `ssh`-драйвера и входящих ключей:**
   - Отдельный `ssh`-драйвер, `ssh`/`scp`/`rsync` из `server.ts` и хранение входящих SSH/Git-ключей на воркерах **полностью исключены**.
   - Основной сервер не открывает SSH-сессий в ОС воркеров; воркер не имеет входящих SSH/Git-ключей основного сервера и не имеет сетевого доступа к `/api/v1/*` основного сервера.
4. **Контракт RPC Фазы 1 (`worker-pool-contract.ts` [new]), явные `callOptions.timeoutMs` и запрет `experimental_retryable`:**
   Все вызовы строго типизированы `zod`-схемами с `.strict()`:
   - `worker-pool.ping`: проверка здоровья, `sandbox_boot_id`, `runtimeAlive`, `bwrapAvailable`, RAM/диск, `nodeVersion`, `arch`, `protocolVersion`, число активных аренд;
   - `worker-pool.cacheTips`: чтение списка актуальных вершин `refs/bb-cache/*` в bare-кэше `repoKey` на воркере;
   - `worker-pool.bundleChunk`: приём очередного потокового куска бандла (`<= 256 КБ`) с полями `transferId`, `repoKey`, `candidateSha`, `bundleRef`, опциональными `baseSha` и `baseBundleRef`, порядковым номером `seq`, `dataBase64`, `eof`, итоговым `totalSha256` (на `eof: true`) и применением в bare-кэш на финальном чанке;
   - `worker-pool.runCheck`: запуск одной команды `checks` внутри `bwrap --unshare-net` на `candidateSha` с передачей `leaseId`, опциональных `targetBranch` и `baseSha` (база `origin/<targetBranch>` с шага 2 `release` для `git diff`/`merge-base`), `checkScriptSha256`, `lockfileSha256`, `checksTimeoutMs` и возврат `RemoteCheckVerdict` [new] (хвосты `stdout`/`stderr` усекаются на воркере до `REMOTE_CHECK_STREAM_CAP_BYTES = 2_097_152` байт UTF-8 на поток до сериализации ответа, чтобы ответ гарантированно укладывался в лимит `8 МиБ` `bb.host`);
   - `worker-pool.leaseRenew`: подтверждение продления активной аренды `leaseId` каждые `10 с` (обновляет монотонный дедлайн воркера и возвращает `sandbox_boot_id` и `alive`);
   - `worker-pool.cancelCheck`: немедленная отмена активной проверки `leaseId` с остановкой всей группы процессов и уборкой временного worktree.

   **Явные `callOptions.timeoutMs` и ограничения `bb.hosts.experimental_client.call`:**
   У `bb.hosts.experimental_client.call` таймаут по умолчанию равен `30_000 мс` (`COMMAND_TIMEOUT_MS`), жёсткий потолок — `30 минут` (`1_800_000 мс`, `PLUGIN_HOST_CALL_MAX_TIMEOUT_MS`), а максимальный размер ответа RPC — `8 МиБ`. Поэтому **каждый** вызов `call(...)` обязан явно передавать `callOptions.timeoutMs`, а флаг `experimental_retryable` **запрещено** включать на мутирующих и долгих методах (на `ping` также не включается, чтобы не искажать замер RTT):

   | Метод RPC | Явный `callOptions.timeoutMs` | `experimental_retryable` |
   |---|---|---|
   | `worker-pool.ping` | `thresholds.pingTimeoutMs` (`500…2500 мс`) | `false` |
   | `worker-pool.cacheTips` | `15_000` | `false` |
   | `worker-pool.bundleChunk` (`eof: false`) | `30_000` | `false` |
   | `worker-pool.bundleChunk` (`eof: true`) | `FINAL_BUNDLE_CHUNK_TIMEOUT_MS` (`120_000`) [new] | `false` |
   | `worker-pool.runCheck` | `Math.min(checksTimeoutMs + 30_000, 30 * 60_000)` | `false` |
   | `worker-pool.leaseRenew` | `10_000` | `false` |
   | `worker-pool.cancelCheck` | `15_000` | `false` |

   Если для проекта задано `checksMinutes > MAX_REMOTE_CHECKS_MINUTES` (`29` мин, где `checksTimeoutMs + 30_000 > 1_800_000` превышает потолок `30 мин` `bb.host`), `runReleaseChecksWithPool` направляет проверку сразу на локальный путь (§4.3 п.1), не доводя живой воркер до ложного обрыва RPC и `cooldown`.

### 1.2. Настройки `workerPool` и проектный затвор `allowRemoteWorkers` (`CRITICAL_SETTINGS`)

Обе настройки регистрируются через `bb.settings.define` в `plugins/bb-plugin-orchestrator/server.ts` (`type: "string"`, `experimental_multiline: true`, `default: ""`) и включаются в `CRITICAL_SETTINGS` (`server.ts`, расширение [orchestrator §32.3](orchestrator.md#323-защита-критических-настроек-графа-и-режима-одобрения-plug-360) и [orchestrator-keepalive §36.2 п.5](orchestrator-keepalive.md)).

**Защита от подмены узлов и обхода затвора вне UI владельца:**

1. `CRITICAL_SETTINGS` дополняется ключами `"workerPool"` и `"allowRemoteWorkers"`. Синхронно с этим в `plugins/bb-plugin-orchestrator/server.ts` расширяются:
   - входные `z.enum([...])` схем RPC `setSettingIntent` и `revertCriticalSetting` (добавляются `"workerPool"` и `"allowRemoteWorkers"`);
   - инициализация и обновление `lastKnownSettings` (умолчание `""` для обоих ключей);
   - инкремент ревизии `bumpSettingRevision(key)` в `settings.onChange` (для `"workerPool"` и `"allowRemoteWorkers"` аналогично `"keepAlive"` и `"cacheProfiles"`).
2. Пул и `Remote CheckRunner` работают **исключительно по принятым копиям** обеих настроек из `plugin_meta`:
   - `workerpool_accepted:workerPool` и `workerpool_accepted:allowRemoteWorkers`;
   - ревизии настроек хранятся в `workerpool_setting_rev:workerPool` и `workerpool_setting_rev:allowRemoteWorkers` (целое, `+1` при каждом `settings.onChange`).
3. При первом старте с ревизией 38 принятые копии инициализируются текущими значениями (при пустой настройке — `{ "enabled": false, "nodes": [] }` и `{}`).
4. Любое изменение `workerPool` или `allowRemoteWorkers` вне интерактивного меню плагина (`source: "outside_menu"`) фиксируется в `events` и создаёт карточку `PluginInteractionRequest` по уточнённому контракту §36.2 п.5:
   - короткий заголовок без значений длиной `≤ 160` символов в RU и EN (ключ i18n `pool.settingCard.title` [new]);
   - полные `oldValue` и `newValue` в `payload` и теле карточки вместе с `revision` и `newValueHash` (SHA-256 строки `newValue`);
   - **до нажатия владельцем `[ Оставить ]` в актуальной карточке** (с совпадением `revision` и `newValueHash`) пул продолжает работать строго по прежней принятой копии; кнопка `[ Вернуть прежнее значение ]` восстанавливает `oldValue` с меткой `source: "menu"` без изменения принятой копии.
5. Ни `release`, ни `policy` не могут включить `workerPool` или переопределить `allowRemoteWorkers`: проектный затвор читается **только** из принятой копии `allowRemoteWorkers`.

**Схема настройки `workerPool` (по умолчанию выключена):**

```json
{
  "enabled": false,
  "nodes": [
    {
      "id": "worker-a",
      "hostId": "worker-a",
      "enabled": true,
      "draining": false,
      "maxCheckSlots": 2,
      "maxDelegateSlots": 0,
      "hostBackingDiskStatusPath": "/var/lib/bb-worker/host-disk-status.json"
    }
  ],
  "thresholds": {
    "pingTimeoutMs": 2500,
    "heartbeatFreshMs": 30000,
    "minFreeRamMb": 4096,
    "minFreeDiskMb": 10240,
    "queueWaitTimeoutMs": 60000,
    "pollIntervalMs": 10000
  },
  "bundleMaxBytes": 268435456
}
```

| Поле | Тип и пределы | По умолчанию | Смысл |
|---|---|---|---|
| `enabled` | `boolean` | `false` | Общий выключатель пула. `false`, пустая настройка или невалидный JSON — пул выключен (0 удалённых вызовов, предупреждение в `pool status`) |
| `nodes` | массив объектов | `[]` | Описания внешних воркеров. Дубликат `id` или `hostId` либо невалидный элемент пропускается с ошибкой в `pool status` |
| `nodes[].id` | непустая строка `^[a-z0-9][a-z0-9._-]{0,63}$` | обязательно | Обезличенное логическое имя узла (например `worker-a`, `worker-b`) |
| `nodes[].hostId` | непустая строка | обязательно | Идентификатор подключённого хоста BB для `bb.hosts.experimental_client` |
| `nodes[].enabled` | `boolean` | `true` | `false` — узел в состоянии `disabled`, не опрашивается и не получает задачи |
| `nodes[].draining` | `boolean` | `false` | `true` — узел в состоянии `draining`, новые задачи не назначаются, активные дорабатывают до завершения |
| `nodes[].maxCheckSlots` | целое `0…16` | `1` | Максимум одновременных проверок `checks` на узле (не зависит от `maxDelegateSlots`) |
| `nodes[].maxDelegateSlots` | целое `0…16` | `0` | Максимум одновременных делегирований на узле (в Ф1 учитывается в модели и CLI; задействуется в Ф3А `PLUG-486`) |
| `nodes[].hostBackingDiskStatusPath` | абсолютный путь без `..` и управляющих символов | отсутствует | Опциональный внешний файл статуса свободного места раздела хоста для ВМ/контейнеров (§2.2) |
| `nodes[].cacheRoot` | абсолютный путь без `..` | `<experimental_paths.dataDir>/worker-pool` | Персистентный корень bare-кэша и `deps`-кэша на воркере (хранится в `experimental_paths.dataDir`, так как `host-daemon` делает `rm -rf experimental_paths.tempDir` при каждом выходе воркера после 5 мин простоя или plugin reload; одноразовые worktree живут отдельно в `tempDir` — §3.3 п.3) |
| `nodes[].depsInstallScripts` | `"ignore" \| "sandbox-registry-only"` | `"ignore"` | Политика lifecycle-скриптов сторонних пакетов при промахе `deps`-кэша внутри установочной `bwrap`-песочницы (§3.3 п.2); скрипты самого кандидата удаляются всегда |
| `thresholds.pingTimeoutMs` | целое `500…2500` | `2500` | Максимально допустимый RTT пинга (строго `< pingTimeoutMs`; верхняя граница `2500 мс`) |
| `thresholds.heartbeatFreshMs` | целое `10000…30000` | `30000` | Порог свежести пульса (строго `< heartbeatFreshMs`; верхняя граница `30 с`; нижняя граница `10 с` гарантирует непустой диапазон `pollIntervalMs`) |
| `thresholds.minFreeRamMb` | целое `≥ 4096` | `4096` | Минимально допустимый свободный объём ОЗУ узла (МиБ) |
| `thresholds.minFreeDiskMb` | целое `≥ 10240` | `10240` | Минимально допустимый эффективный остаток диска узла (МиБ) |
| `thresholds.queueWaitTimeoutMs` | целое `0…60000` | `60000` | Бюджет ожидания свободного слота в управляемой очереди перед локальным фоллбэком (§4.3) |
| `thresholds.pollIntervalMs` | целое `3000…14999` | `10000` | Период фонового опроса здоровья узлов; обязан удовлетворять `pollIntervalMs < Math.floor(heartbeatFreshMs / 2)`. При нарушении инварианта `parseWorkerPoolConfig` клампит значение до `Math.max(3000, Math.floor(heartbeatFreshMs / 2) - 1)` и фиксирует предупреждение в `pool status` `errors[]` |
| `bundleMaxBytes` | целое `1048576…1073741824` | `268435456` (256 МиБ) | Жёсткая квота размера передаваемого/принимаемого Git-бандла |

**Схема настройки `allowRemoteWorkers` (пер-проектный затвор, по умолчанию `false`):**

```json
{
  "proj_a": true,
  "proj_b": false
}
```

- Ключ — идентификатор bb-проекта (`settingsProjectId` на шаге 1 `release` или `projectId` делегирования).
- Значение — строго `boolean` (`true` | `false`).
- **Инвариант fail-closed:** отсутствие ключа, значение `false`, не-boolean значение, пустая или невалидная настройка `allowRemoteWorkers`, а также неопределённый `projectId` всегда вычисляются как **`false`**. При `allowRemoteWorkers === false` все проверки `checks` (Ф1) и делегирования (Ф3А) этого проекта выполняются **строго локально** на основном сервере — ни один байт исходного кода, бандла или лога проекта не отправляется на внешний узел.

---

## 2. Служба здоровья пула `WorkerPoolHealth` и диагностические CLI

Служба `WorkerPoolHealth` [new] реализуется в `plugins/bb-plugin-orchestrator/src/worker-pool.ts` [new], работает асинхронно без блокировки event loop (§24.1) и использует монотонные часы (`process.hrtime.bigint()`, с инъекцией часов в тестах).

### 2.1. Пять состояний узла и раздельные лимиты слотов

Каждый узел пула находится ровно в одном из пяти состояний (`WorkerNodeState` [new]):

| Состояние | Условия входа / пребывания | Назначение новых `checks` | Активные запуски |
|---|---|---|---|
| `disabled` | `workerPool.enabled !== true` или `node.enabled === false` | нет | отменяются при отключении |
| `draining` | узел включён, `node.draining === true` | нет | дорабатывают с продлением аренды `10 с` |
| `cooldown` | провал пинга, RTT `≥ 2500 мс`, протухший пульс `≥ 30 с`, нехватка RAM/диска, `runtimeAlive !== true`, `bwrapAvailable !== true`, смена/невалидность `sandbox_boot_id`, сбой транспорта или истечение аренды, либо узел на выходе из `cooldown` ещё не набрал 3 успешных пинга подряд | нет | при потере связи/смене `boot_id` переводятся по ветке сбоя (§4.2) |
| `busy` | узел здоров (свежий пульс, все пороги выполнены, нет `cooldown`), но все слоты целевого класса заняты (`activeCheckSlots >= maxCheckSlots` для `checks`; аналогично `activeDelegateSlots >= maxDelegateSlots` для `delegate`) | нет (запрос встаёт в очередь §4.3) | работают штатно |
| `healthy` | узел включён, не `draining`, не в `cooldown`, свежий пульс `< 30 с`, RTT `< 2500 мс`, RAM `≥ minFreeRamMb`, эффективный диск `≥ minFreeDiskMb`, `runtimeAlive === true`, `bwrapAvailable === true`, валидный `sandbox_boot_id` и есть свободный слот (`activeCheckSlots < maxCheckSlots`) | да | работают штатно |

**Раздельные лимиты слотов (`maxCheckSlots` / `maxDelegateSlots`):**
- Узел ведёт два полностью независимых счётчика: `activeCheckSlots` (ограничен `maxCheckSlots`) и `activeDelegateSlots` (ограничен `maxDelegateSlots`).
- Занятость `delegateSlots` не блокирует приём `checks` и наоборот; проверка доступности слота для `checks` смотрит только `activeCheckSlots < maxCheckSlots` (узел с `maxCheckSlots === 0` для `checks` не выбирается).
- **Алгоритм выбора узла для `checks`:** среди узлов в состоянии `healthy` с `activeCheckSlots < maxCheckSlots` выбирается узел с минимальной загрузкой `activeCheckSlots / maxCheckSlots`, при равенстве — с минимальным последним RTT пинга, при равенстве — в лексикографическом порядке `id`. Захват и освобождение слота выполняются синхронно в пределах event loop (в `try/finally`), без гонки между конкурентными выкладками.

### 2.2. Канонические пороги здоровья и эффективный остаток диска

Пинг считается успешным только при одновременном выполнении всех канонических порогов:

1. **Задержка пинга (RTT):** строго `< 2500 мс` (`rttMs < thresholds.pingTimeoutMs`). RPC-вызов `worker-pool.ping` выполняется с явным `callOptions.timeoutMs: thresholds.pingTimeoutMs` и `AbortSignal.timeout(thresholds.pingTimeoutMs)`; ответ за `≥ 2500 мс` или ошибка/таймаут — провал пинга.
2. **Свежесть пульса:** `nowMonotonicMs - lastHealthyPingMonotonicMs < 30_000 мс` (`< thresholds.heartbeatFreshMs`). Если пульс старше или равен `30 с` (например фоновый опрос задержался или канал замер), узел немедленно утрачивает статус `healthy` и переводится в `cooldown`.
3. **Свободная ОЗУ:** `freeRamMb >= 4096` (`>= thresholds.minFreeRamMb`). На Linux воркер читает `MemAvailable` из `/proc/meminfo` (в МиБ), с фоллбэком на `os.freemem()` на прочих платформах.
4. **Эффективный остаток диска:**
   ```text
   effectiveFreeDiskMb = min(guestFreeDiskMb, hostBackingFreeDiskMb) >= 10240
   ```
   - `guestFreeDiskMb` вычисляется асинхронно на воркере через `fs.promises.statfs(cacheRoot)` (`Number((bavail * bsize) / 1048576n)`).
   - `hostBackingFreeDiskMb` учитывает внешний файл статуса раздела хоста (`hostBackingDiskStatusPath`), используемый для ВМ и контейнеров поверх тонкого хранилища хоста:
     - если `hostBackingDiskStatusPath` **не задан** для узла (физический хост без внешней прослойки) → `hostBackingFreeDiskMb = null`, `effectiveFreeDiskMb = guestFreeDiskMb`;
     - если `hostBackingDiskStatusPath` **задан** → воркер асинхронно читает файл; допустим JSON `{ "freeMb": <number >= 0>, "updatedAtMs": <epochMs> }` (либо одна строка с неотрицательным целым числом МиБ, тогда свежесть берётся по `stat.mtimeMs`). Если файл отсутствует, нечитаем, невалиден или его метка времени старше `120 с` (`BACKING_DISK_STATUS_MAX_AGE_MS = 120_000` [new]) → **fail-closed**: `hostBackingFreeDiskMb = 0`, `effectiveFreeDiskMb = 0`, узел переходит в `cooldown` с явной причиной (`host-backing-disk-stale` / `host-backing-disk-unreadable`).

### 2.3. Антифлап, `sandbox_boot_id` и защита от зомби-туннеля

Туннель/сокет `bb.host` может оставаться открытым, когда ОС воркера перезагрузилась, зависла или потеряла песочницу. Для исключения ложной готовности («зомби-туннеля») и флаппинга действуют четыре правила:

1. **Обязательные поля пульса (`WorkerHeartbeatResponse` [new]):**
   - `protocolVersion`: целое, должно строго равняться `WORKER_POOL_PROTOCOL_VERSION` (`2`);
   - `sandbox_boot_id`: непустая строка формата `<kernelBootId>:<daemonInstanceId>`, где `kernelBootId` читается из `/proc/sys/kernel/random/boot_id` (или эквивалента загрузки ОС), а `daemonInstanceId` — случайный UUID, генерируемый один раз при старте `src/host.ts`. Поскольку `src/host.ts` удерживает `context.experimental_retainWorker()` до `dispose()` (§1.1 п.1), демон не гасит процесс по простою и не провоцирует ложную смену `daemonInstanceId`; перезагрузка ВМ, пересоздание контейнера или реальный рестарт хост-демона гарантированно меняют `sandbox_boot_id`;
   - `runtimeAlive`: `boolean` — `true` только если на воркере доступны исполняемые `git`, `node`, `flock`, каталог кэша доступен на запись, а внутренний цикл аренды не деградирован;
   - `bwrapAvailable`: `boolean` — результат пробы `bwrap --unshare-net --unshare-pid --die-with-parent --ro-bind /usr /usr --ro-bind /bin /bin --ro-bind /lib /lib [--ro-bind /lib64 /lib64] --proc /proc --dev /dev -- true` (кэшируется на воркере не дольше `30 с` и перепроверяется перед запуском проверки);
   - `freeRamMb`, `guestFreeDiskMb`, `hostBackingFreeDiskMb` (`number | null`), `effectiveFreeDiskMb`, `nodeVersion` (`process.version`), `arch` (`process.arch`), `activeCheckLeases` (`number`).
2. **Обнаружение зомби-туннеля и смены `sandbox_boot_id`:**
   - Пустой/невалидный `sandbox_boot_id`, `runtimeAlive !== true`, `bwrapAvailable !== true`, провал порогов §2.2 или RTT `≥ 2500 мс` признаются неуспешным пингом.
   - Если у узла в состоянии `healthy` или `busy` пришёл ответ с **иным `sandbox_boot_id`**, отличным от запомненного `activeBootId`, сервер фиксирует перезагрузку воркера: немедленно аннулирует все локально учтённые активные проверки на этом узле (по ветке транспортного сбоя §4.2), переводит узел в `cooldown` и записывает событие `worker-pool.boot-changed` в журнал `events`.
3. **Экспоненциальный `cooldown` (`30 с → 2 мин → 10 мин`):**
   - Ступени `COOLDOWN_STEPS_MS = [30_000, 120_000, 600_000]` [new] (индексы `0 → 1 → 2`, потолок `600_000 мс`).
   - Первый перевод здорового узла в `cooldown` ставит ступень `0` (`30 с`). Повторный провал (во время попытки выхода из `cooldown` или повторного провала до стабилизации) переводит на ступень `1` (`2 мин`), затем `2` (`10 мин`, потолок).
   - Сброс `cooldownStep` в `0` происходит только после полноценного возврата узла в `healthy` (и удержания не менее одного полного цикла без сбоев).
4. **Выход из `cooldown` строго после 3 успешных пингов подряд:**
   - Пока не истёк монотонный таймер `cooldownUntilMonotonicMs`, узел не получает задач и не считается здоровым.
   - После истечения окна `cooldown` служба выполняет пробные пинги (по расписанию `pollIntervalMs` или по явному `bb orchestrator pool ping`):
     - первый успешный пробный пинг запоминает `recoveryBootId = res.sandbox_boot_id` и выставляет `consecutiveHealthyPings = 1`;
     - каждый следующий успешный пинг с `res.sandbox_boot_id === recoveryBootId` увеличивает `consecutiveHealthyPings` на `1`;
     - возврат узла в `healthy` происходит **строго при `consecutiveHealthyPings >= 3`** (`COOLDOWN_RECOVERY_PINGS = 3` [new]), при этом `activeBootId` фиксируется равным `recoveryBootId`;
     - любой провал пинга либо смена `sandbox_boot_id` на 2-й или 3-й пробе сбрасывает `consecutiveHealthyPings = 0`, `recoveryBootId = null` и возвращает узел в `cooldown` на **следующую** экспоненциальную ступень (`30 с → 2 мин → 10 мин`).

### 2.4. Диагностические CLI (`pool status`, `pool ping`)

В `plugins/bb-plugin-orchestrator/server.ts` добавляется подкоманда `pool` с двумя read-only / диагностическими действиями:

1. **`bb orchestrator pool status [--json]`**
   - Возвращает текущее состояние пула из памяти `WorkerPoolHealth` без сетевых задержек:
     - `enabled` (`boolean`), `sdkTransportAvailable` (`boolean`), `protocolVersion` (`2`);
     - `pendingSettingsApproval`: массив имён критических настроек (`workerPool`, `allowRemoteWorkers`), у которых текущее значение отличается от принятой копии;
     - `allowedProjects`: отсортированный список проектов с `allowRemoteWorkers === true` (только ключи из принятой копии);
     - `queueDepth`: текущее число проверок в управляемой очереди ожидания слота (§4.3);
     - `errors`: предупреждения/ошибки валидации настроек;
     - `nodes[]`: для каждого узла — `id`, `hostId`, `state` (`healthy`/`busy`/`cooldown`/`draining`/`disabled`), `rttMs`, `heartbeatAgeMs`, `freeRamMb`, `guestFreeDiskMb`, `hostBackingFreeDiskMb`, `effectiveFreeDiskMb`, `sandboxBootId` (в текстовом выводе сокращённый, в `--json` — полный), `runtimeAlive`, `bwrapAvailable`, `nodeVersion`, `arch`, `checkSlots: { active, max }`, `delegateSlots: { active, max }`, `cooldownStep`, `cooldownRemainingMs`, `consecutiveHealthyPings`, `lastError`.
2. **`bb orchestrator pool ping [--node <id>] [--json]`**
   - Немедленно запускает активный `worker-pool.ping` через `bb.host` для всех включённых узлов (или только указанного `--node <id>`; при неизвестном `id` — структурированный отказ `worker-node-not-found` [new]).
   - Обновляет состояние `WorkerPoolHealth` по правилам §2.2–§2.3 (включая продвижение счётчика `consecutiveHealthyPings` после окончания окна `cooldown` либо перевод в `cooldown` при сбое).
   - Выводит таблицу результатов (RU/EN по настройке `language`) или JSON при `--json`. Код выхода `0`, если все опрошенные узлы ответили успешно и прошли пороги (или `workerPool.enabled === false` с информационной строкой), и `1`, если хотя бы один опрошенный включённый узел не прошёл пинг/пороги.
   - В выводе обеих команд запрещены секреты, переменные окружения и абсолютные пути хостов вне обезличенного контракта.

---

## 3. Потоковый инкрементальный бандл, карантин Git, кэш `node_modules` и песочница `bwrap --unshare-net`

### 3.1. Потоковая инкрементальная доставка бандла (`256 КБ`, обратное давление, `refs/bb-cache/*`)

Доставка коммита `candidateSha` с основного сервера на воркер выполняется потоково без блокировки event loop и без загрузки всего бандла в память `bb-server`:

1. **Конфигурация bare-кэша на воркере:**
   - Для каждого репозитория (ключ `repoKey` — детерминированный SHA-256 канонического идентификатора репозитория, без раскрытия пути сервера) воркер поддерживает bare-репозиторий `<cacheRoot>/repos/<repoKey>.git`.
   - При инициализации bare-кэша воркер принудительно выставляет:
     - `git config gc.auto 0` (запрет фонового GC, который мог бы удалить/перепаковать кэшированные предки во время доставки);
     - `git config transfer.fsckObjects true`;
     - `git config fetch.fsckObjects true`;
     - `git config receive.fsckObjects true`.
   - Кэшированные вершины хранятся в пространстве ссылок `refs/bb-cache/*` (например `refs/bb-cache/tip-<shortSha>`). Чтобы не накапливать тысячи ссылок, воркер удерживает последние `N = 32` вершины по времени использования (`refs/bb-cache/*`), удаляя самые старые ссылки только вне активной распаковки (под локальным `flock` bare-кэша).
2. **Определение инкрементальной базы и ветка `cache hit` (`merge-base --is-ancestor`):**
   - Сервер вызывает `worker-pool.cacheTips({ repoKey })` (`timeoutMs: 15_000`) и получает массив 40-hex SHA вершин `refs/bb-cache/*` на воркере.
   - Сервер фильтрует полученный список локально асинхронным `git cat-file --batch-check` (через `stdin`/`stdout`, без `execSync`/`spawnSync` по §24.1), оставляя только существующие локально коммиты (`knownTips`).
   - **Ветка cache hit:** сервер асинхронно проверяет через `git merge-base --is-ancestor <sha> <tip>` наличие в кэше воркера:
     - `candidateCached = knownTips.some(tip => isAncestor(candidateSha, tip))`;
     - `baseCached = !baseSha || baseSha === candidateSha || knownTips.some(tip => isAncestor(baseSha, tip))`.
     - Если `candidateCached && baseCached` — **полный cache hit**: создание и пересылка бандла полностью пропускаются (иначе `git bundle create` завершился бы с кодом `128: Refusing to create empty bundle`), и сервер сразу переходит к `worker-pool.runCheck`.
3. **Потоковая передача от именованных ссылок кусками по `256 КБ` с обратным давлением:**
   - **Запрет голого 40-hex SHA в `git bundle create`:** `git bundle create - <40-hex SHA>` всегда завершается кодом `128` (`fatal: Refusing to create empty bundle.`), так как Git требует **имя ссылки**.
   - Сервер формирует явный набор ссылок `bundleRefs` в блоке `try / finally`:
     - для `candidateSha` (если `!candidateCached` либо выполняется полный бандл): используется `HEAD` (когда `git rev-parse HEAD === candidateSha`) либо создаётся временная ссылка `refs/bb-bundle/<transferId>` → `<candidateSha>` (`bundleRef`);
     - для `baseSha` (если `baseSha` передан с шага 2 `release` для `origin/<targetBranch>`, `baseSha !== candidateSha` и `!baseCached` либо выполняется полный бандл): создаётся временная ссылка `refs/bb-bundle/<transferId>-base` → `<baseSha>` (`baseBundleRef`).
     - В блоке **`finally`** сервер безусловно удаляет все созданные временные ссылки `refs/bb-bundle/<transferId>*` командой `git update-ref -d` (при любом исходе: успех, ошибка, отмена).
   - Сервер запускает асинхронный дочерний процесс:
     - при `knownTips.length > 0` (инкрементальный режим): `git bundle create - <bundleRefs...> --not <knownTips...>`;
     - при `knownTips.length === 0` (холодный кэш): `git bundle create - <bundleRefs...>` (всегда по именованным ссылкам `bundleRefs`, никогда по голому SHA).
   - Размер одного куска фиксирован константой `BUNDLE_CHUNK_BYTES = 262_144` [new] (`256 КБ`).
   - Сервер читает `stdout` дочернего процесса порциями строго `<= 262_144` байт и отправляет каждую порцию вызовом `worker-pool.bundleChunk({ transferId, repoKey, candidateSha, bundleRef, baseSha?, baseBundleRef?, seq, dataBase64, eof, totalSha256? })` с **обратным давлением (`inFlight = 1`)**: чтение следующего куска из `stdout` не продолжается до `await` подтверждения предыдущего чанка от воркера (высоководная метка буфера `highWaterMark: 262_144`; промежуточные чанки с `timeoutMs: 30_000`, финальный чанк `eof: true` с `timeoutMs: FINAL_BUNDLE_CHUNK_TIMEOUT_MS = 120_000`). Это гарантирует `O(256 КБ)` оперативной памяти на передачу в `bb-server` независимо от размера репозитория.
   - Суммарный объём передаваемых байт сверяется с `bundleMaxBytes` и на сервере, и на воркере; при превышении дочерний `git bundle` немедленно останавливается (`SIGTERM`/`SIGKILL`), а временный файл на воркере удаляется.
   - На финальном чанке (`eof: true`) воркер сверяет `totalSha256` собранного файла, проверяет целостность и применяет бандл в bare-кэш (под локальным `flock` bare-кэша) командой `git -c transfer.fsckObjects=true fetch <tmpBundlePath> <refspecs...>`, где `<refspecs>` включает `<bundleRef>:refs/bb-cache/<candidateSha>` (при доставке `candidateSha`) и `<baseBundleRef>:refs/bb-cache/<baseSha>` (при доставке `baseSha`), после чего удаляет временный файл бандла.
4. **Штатный повтор полного бандла при `lacks prerequisite commits`:**
   - Если воркер при распаковке инкрементального бандла получает от Git ошибку отсутствия предков (`lacks prerequisite commits` / `Repository lacks these prerequisite commits`), он возвращает структурированный код `bundle-missing-prerequisites` [new].
   - Сервер трактует это как **штатный промах кэша**: узел **НЕ переводится в `cooldown`**, и сервер автоматически выполняет ровно **одну** повторную потоковую передачу **полного бандла** (`git bundle create - <bundleRefs...>` по тем же именованным ссылкам `HEAD` / `refs/bb-bundle/<transferId>` и при наличии `baseSha` — `refs/bb-bundle/<transferId>-base`, без `--not`) теми же кусками по `256 КБ` с обратным давлением и удалением временных ссылок в `finally`.
   - Если и полный бандл завершился ошибкой (или воркер вернул `fsck`-ошибку/сбой транспорта), доставка признаётся неудавшейся и обрабатывается по ветке сбоя §4.2.

### 3.2. Контракт карантина `refs/bb-incoming/<task>/a<N>` и `transfer.fsckObjects=true`

Единая норма безопасности архитектуры v2 (закладываемая в Ф1 и используемая при серверной вытяжке агентских коммитов в Ф3А `PLUG-486`):

1. **Никаких пушей с воркера:** `post-commit` хуки на воркере не пушат в канонический репозиторий; все операции передачи объектов Git инициирует и контролирует основной сервер через `bb.host`.
2. **Обязательный `transfer.fsckObjects=true`:** каждая операция распаковки/вытяжки Git-бандла — и при приёме на воркере в `refs/bb-cache/*` (Ф1), и при вытяжке на сервере в карантин (Ф3А) — запускается с явным аргументом `git -c transfer.fsckObjects=true` и соблюдением квоты `bundleMaxBytes`. Повреждённые или злонамеренные объекты (битые деревья, поддельные ссылки, переполнение квоты) отклоняются fail-closed до обновления каких-либо ссылок.
3. **Карантинное пространство `refs/bb-incoming/<task>/a<N>`:**
   - Все входящие от внешних воркеров коммиты на основном сервере принимаются строго в изолированное карантинное пространство ссылок `refs/bb-incoming/<taskKey>/a<N>` (формат проверяется валидатором `formatQuarantineRef(taskKey, epoch)` [new], где `taskKey` — валидный ключ задачи, `N` — целое `≥ 1` монотонной эпохи попытки).
   - Прямая запись результатов внешнего воркера в рабочие ветки `refs/heads/*` запрещена.
   - Промоушен ссылки из карантина `refs/bb-incoming/<taskKey>/a<N>` в рабочую ветку `refs/heads/bb/<task>-<thread>/a<N>` допускается только после прохождения трёх проверок: (а) `git merge-base --is-ancestor <baseSha> <quarantineTip>`, (б) строгий fast-forward от предыдущего чекпоинта той же эпохи `a<N>`, (в) CAS активной эпохи `a<N>` в SQLite-транзакции `BEGIN IMMEDIATE`.
   - В Фазе 1 `Remote CheckRunner` является read-only по отношению к Git-истории кандидата (новых коммитов с воркера не вытягивается), однако модуль валидации `refs/bb-incoming/<task>/a<N>` и инвариант `git -c transfer.fsckObjects=true` вводятся уже в Ф1 как единый фундамент контракта `worker-pool`.

### 3.3. Общий read-only кэш `node_modules` под `flock` и `--ro-bind`

Чтобы избежать повторной установки зависимостей при каждом прогоне и одновременно исключить отравление кэша кодом кандидата:

1. **Выбор каталогов и детерминированный ключ кэша:**
   - Список целевых каталогов с `package-lock.json` для подготовки и монтирования определяется по диффу `baseSha...candidateSha` (все подкаталоги, затронутые диффом и содержащие `package-lock.json`, включая `plugins/bb-plugin-orchestrator` при изменении `scripts/check-changed-plugins.sh` или, с r38.8, `scripts/check-docs-emails.mjs` [new] — [orchestrator-release.md §4](orchestrator-release.md)) плюс корневой каталог репозитория при наличии корневого `package-lock.json`. Если `baseSha` не передан, просматриваются все каталоги с `package-lock.json` на `candidateSha`.
   - Для каждого выбранного каталога вычисляется ключ:
     ```text
     depsKey = sha256(package-lock.json) + "-" + process.version + "-" + process.arch
     ```
   - Версия Node (`process.version`) и архитектура (`process.arch`) входят в ключ обязательно: переключение версии Node или перенос кэша между архитектурами никогда не смешивает нативные модули.
2. **Однократная изолированная сборка под локальным `flock` (без исполнения скриптов кандидата на голом хосте):**
   - Перед запуском проверки воркер проверяет наличие маркера готовности `<cacheRoot>/deps/<depsKey>/.ready.json` (содержит `lockfileSha256`, `nodeVersion`, `arch`, `depsInstallMode`, `builtAt`; при расхождении `depsInstallMode` с политикой узла кэш пересобирается под тем же `flock`).
   - **Запрет запуска `npm ci` на голом хосте и запрет lifecycle-скриптов кандидата:** запуск `npm ci` на голом хосте воркера категорически запрещён. При промахе кэша воркер захватывает локальный эксклюзивный `flock` на `<cacheRoot>/deps/<depsKey>.lock`, повторно проверяет `.ready.json` (double-checked locking) и готовит временный каталог `<cacheRoot>/deps/<depsKey>.tmp-<nonce>`, помещая туда `package-lock.json` и **очищенный от поля `scripts` `package.json`** (удаляются все lifecycle-скрипты кандидата: `preinstall`/`install`/`postinstall`/`prepare` — произвольный код из `package.json` кандидата никогда не исполняется).
   - Сборка выполняется **обязательно с флагом `--include=dev`** (воркер может наследовать `NODE_ENV=production`; без `--include=dev` `devDependencies` вроде `tsc` не установятся, и `deps_ok` в `scripts/check-changed-plugins.sh` попытается вызвать `npm ci` поверх `--ro-bind` без сети → `EROFS`/`ENETUNREACH`) и **строго внутри изолированной установочной песочницы `bwrap`** (`--unshare-pid --unshare-ipc --unshare-uts --die-with-parent --new-session --clearenv`, минимальный белый список окружения `PATH`, `HOME=/tmp`, `TMPDIR=/tmp`, `npm_config_cache=/npm-cache`, read-only системные каталоги, `--tmpfs /tmp`, `--bind <tmpBuildDir> /build`, `--bind <cacheRoot>/npm-cache /npm-cache`, без доступа к домашним каталогам, секретам и сокетам демона BB, а также без доступа к `<cacheRoot>/repos` и чужим `<cacheRoot>/deps/*`):
     - при политике по умолчанию (`nodes[].depsInstallScripts === "ignore"`): выполняется **`npm ci --include=dev --ignore-scripts`** — ни скрипты кандидата, ни скрипты зависимостей не исполняются вообще;
     - для проектов с нативными модулями (например `better-sqlite3`), которым необходим `install`-скрипт пакета из реестра, при явной настройке узла `nodes[].depsInstallScripts === "sandbox-registry-only"` допускается `npm ci --include=dev` внутри той же `bwrap`-песочницы (с очищенным от `scripts` `package.json` кандидата) **строго после проверки `package-lock.json`**: каждый пакет с `hasInstallScript: true` обязан иметь `resolved` в официальном реестре `https://registry.npmjs.org/` и непустой `integrity` (любые `file:`, `git:`, `http:` или сторонние URL отклоняются fail-closed).
   - После успешной установки выполняется атомарный `rename` `<cacheRoot>/deps/<depsKey>.tmp-<nonce>` → `<cacheRoot>/deps/<depsKey>`, перевод содержимого в read-only (`chmod -R a-w`) и запись `.ready.json`. При сбое установки временный каталог удаляется, `.ready.json` не создаётся, `flock` освобождается ядром.
3. **Материализация самодостаточного `ephemeralWorktree` (`clone --shared`) и монтирование `--ro-bind` без жёстких ссылок:**
   - Одноразовый каталог проверки `ephemeralWorktree` создаётся **в `<experimental_paths.tempDir>/worktrees/<leaseId>`** (вне персистентного `cacheRoot`), удаляется в `finally` по завершении проверки, а при старте `src/host.ts` выполняется автозачистка осиротевших `<experimental_paths.tempDir>/worktrees/*`.
   - Чтобы внутри `bwrap` работали все команды `git` (включая `git rev-parse --git-common-dir`, `git rev-parse --verify origin/<targetBranch>^{commit}`, `git merge-base origin/<targetBranch> HEAD`, `git diff --name-only origin/<targetBranch>...HEAD` в `scripts/check-changed-plugins.sh`), `git worktree add` **не используется** (он оставляет `gitdir:` на внешний путь хоста). Вместо этого `ephemeralWorktree` материализуется за `O(1)` в четыре шага:
     1. `git clone --shared --no-checkout <bareCacheRepo> <ephemeralWorktree>` (объекты не копируются, чужие `refs/bb-cache/*` внутрь `.git/refs/` не попадают);
     2. при переданных `targetBranch` и `baseSha`: `git -C <ephemeralWorktree> update-ref refs/remotes/origin/<targetBranch> <baseSha>`;
     3. `git -C <ephemeralWorktree> checkout --detach <candidateSha>`;
     4. перезапись файла `<ephemeralWorktree>/.git/objects/info/alternates` строкой **`/git-cache-objects\n`** и снятие хостового пути `remote.origin.url` (`git -C <ephemeralWorktree> config --unset remote.origin.url`, без удаления `refs/remotes/origin/<targetBranch>`) — убирает пути хоста из `.git` и привязывает объектное хранилище к read-only точке монтирования внутри песочницы.
   - Готовый каталог `<cacheRoot>/deps/<depsKey>/node_modules` монтируется внутрь песочницы `bwrap` **исключительно через `--ro-bind <cacheDepsDir>/node_modules /workspace/<relDir>/node_modules`**.
   - **Жёсткие ссылки (`hardlink`) между копиями строго запрещены:** никакие `cp -al`, `ln` или разделяемые writable-слои в `node_modules` не используются, поэтому код кандидата внутри песочницы физически не может модифицировать ни один файл общего кэша зависимостей (`EROFS` / `Read-only file system`).

### 3.4. Обязательная песочница `bwrap --unshare-net` и монотонная аренда (`10 с / 30 с / 60 с`)

1. **Обязательный запуск в `bwrap --unshare-net` уже в Фазе 1:**
   - Каждая команда стадии `checks` на внешнем воркере исполняется **строго внутри `bwrap --unshare-net`**. Запуск команды без `bwrap` (фоллбэк «на голый хост воркера») категорически запрещён.
   - Обязательные флаги `bwrap`:
     - `--unshare-net` — полное сетевое отсечение (нет доступа к внешней сети, локальной сети, петле хоста `127.0.0.1` и сокетам туннеля);
     - `--unshare-pid --unshare-ipc --unshare-uts --die-with-parent --new-session` — изоляция процессов, IPC, имени хоста и автоматическая смерть при падении родителя;
     - `--clearenv` + минимальный явный белый список окружения (`PATH=/usr/local/bin:/usr/bin:/bin`, `HOME=/tmp`, `TMPDIR=/tmp`, `CI=true`, `LANG=C.UTF-8`, разрешённые переменные проверки); переменные хоста, токены демона, `BB_THREAD_ID`, `BB_SERVER_URL` и ключи провайдеров внутрь не передаются;
     - системные каталоги строго read-only (`--ro-bind /usr /usr`, `--ro-bind /bin /bin`, `--ro-bind /lib /lib`, `--ro-bind /lib64 /lib64` при наличии, `--ro-bind /etc/alternatives /etc/alternatives` при наличии), `--proc /proc`, `--dev /dev`, `--tmpfs /tmp`; файл `/etc/resolv.conf` и домашние каталоги хоста не монтируются;
     - рабочее дерево кандидата и объектный кэш Git: `--bind <ephemeralWorktree> /workspace`, `--ro-bind <bareCacheRepo>/objects /git-cache-objects`, `--chdir /workspace`, и read-only bind-монтирование кэша зависимостей `--ro-bind <cacheDepsDir>/node_modules /workspace/<relDir>/node_modules`. Благодаря этому `/workspace/.git` полностью самодостаточен внутри песочницы (работают `git rev-parse --git-common-dir`, `rev-parse --verify origin/<targetBranch>^{commit}`, `merge-base`, `diff --name-only origin/<targetBranch>...HEAD`), объекты bare-кэша защищены на уровне ядра `--ro-bind`, а чужие `refs/bb-cache/*` и пути хоста внутрь песочницы не попадают.
   - Сетевая изоляция гарантирует, что недоверенный код тестов кандидата не может обратиться к петле хоста, прочитать сокеты туннеля/демона BB или совершить исходящую эксфильтрацию.
2. **Монотонная аренда (`10 с / 30 с / 60 с`) против зависаний и split-brain:**
   - Все таймеры аренды и на воркере (`src/host.ts`), и на сервере (`src/worker-pool.ts`, `src/release-checks.ts`) отсчитываются **строго по монотонным часам (`process.hrtime.bigint()`)** и полностью нечувствительны к скачкам системного времени (`Date.now()`, NTP, сон ВМ/хоста).
   - Константы контракта:
     - `LEASE_RENEW_INTERVAL_MS = 10_000` [new] (`10 с`) — период продления аренды от сервера к воркеру (`worker-pool.leaseRenew`);
     - `WORKER_LEASE_KILL_MS = 30_000` [new] (`30 с`) — порог принудительного самоубийства дерева процессов на воркере: если от момента последнего подтверждённого продления прошло `≥ 30 с` по `process.hrtime.bigint()`, демон воркера немедленно отправляет `SIGTERM` всей группе `-pgid` (через `5 с` — `SIGKILL`), удаляет временный worktree и помечает аренду завершённой с `leaseAliveAtFinish: false`;
     - `SERVER_LEASE_EXPIRE_MS = 60_000` [new] (`60 с`) — порог истечения аренды на стороне сервера при потере связи/отсутствии ответов продления: сервер признаёт аренду истекшей и получает право переназначить работу (или перейти на локальный фоллбэк) **строго при `elapsedMonotonic >= 60 с`** (обеспечивая математический буфер `30 с` после гарантированной остановки процессов на воркере; при явном транспортном отказе RPC узел переводится в `cooldown` сразу, а окно `60 с` остаётся единым каноническим порогом для немого обрыва связи, согласованным с Ф3Б `PLUG-487`).

---

## 4. `Remote CheckRunner` в конвейере `release`, привязка вердикта и локальный фоллбэк

### 4.1. Привязка вердикта и предрелизная локальная сверка целостности

1. **Криптографическая привязка вердикта (`RemoteCheckVerdict` [new]):**
   Перед отправкой команды проверки на воркер модуль `src/release-checks.ts` [new] вычисляет ожидаемый кортеж привязки на основном сервере:
   - `candidateSha` — полный 40-символьный SHA коммита `HEAD` служебной копии выкладки;
   - `checkScriptSha256` — SHA-256 канонической строки команды проверки и, если команда ссылается на локальный файл скрипта внутри репозитория (например `scripts/check-changed-plugins.sh` или `./scripts/...`), содержимого этого файла на `candidateSha`;
   - `lockfileSha256` — SHA-256 канонического отсортированного списка `<relPath>:<sha256>\n` всех `package-lock.json` в дереве `candidateSha` (либо `"none"`, если lock-файлов нет);
   - `expectedTreeDigest` — `git rev-parse <candidateSha>^{tree}` (идентификатор дерева кандидата).

   Ответ `worker-pool.runCheck` (`RemoteCheckVerdict`) обязан содержать:
   ```ts
   interface RemoteCheckVerdict {
     candidateSha: string;
     checkScriptSha256: string;
     lockfileSha256: string;
     workerArch: string;          // process.arch воркера (напр. "x64", "arm64")
     workerNodeVersion: string;   // process.version воркера
     sandboxBootId: string;
     treeDigest: string;          // HEAD^{tree} в песочнице воркера
     leaseAliveAtFinish: boolean;
     exitCode: number | null;
     timedOut: boolean;
     stdout: string;              // хвост <= REMOTE_CHECK_STREAM_CAP_BYTES (2 МиБ UTF-8)
     stderr: string;              // хвост <= REMOTE_CHECK_STREAM_CAP_BYTES (2 МиБ UTF-8)
     durationMs: number;
   }
   ```
   Перед сериализацией RPC-ответа воркер усекает `stdout` и `stderr` до хвоста не более `REMOTE_CHECK_STREAM_CAP_BYTES = 2_097_152` [new] (`2 МиБ` UTF-8 на каждый поток, строго по границе UTF-8), чтобы итоговый ответ `worker-pool.runCheck` гарантированно укладывался в жёсткий предел `8 МиБ` транспорта `bb.host`.
   Сервер проверяет **все** поля привязки: `candidateSha`, `checkScriptSha256`, `lockfileSha256`, `treeDigest === expectedTreeDigest`, `sandboxBootId === startBootId`, `leaseAliveAtFinish === true` и непустой `workerArch`. Любое расхождение (например подмена команды, устаревший коммит, расхождение lock-файла или смерть аренды до финиша) немедленно отвергает вердикт: результат не засчитывается как успех или провал теста, а трактуется как сбой узла с переводом в `cooldown` (§4.2 п.2).

2. **Кросс-архитектурный контроль на шаге 3, персистентная квитанция в `plugin_meta` и быстрая предрелизная сверка перед шагом 6:**
   Между шагом 3 (`startRelease` / `runProjectChecks`) и шагом 6 (`publishReleaseLocked`) выполняется асинхронный шаг 5 аудита, который может пережить рестарт `bb-server` или перезагрузку плагина. Поэтому ответственности строго разделяются:
   - **На шаге 3 (в рамках бюджета `checksMinutes`, до `docs-trailer` и аудита шага 5):**
     - Если удалённая проверка завершилась успешно и архитектура воркера отличается от архитектуры основного сервера (`workerArch !== process.arch`, например `x64` / `x86_64` при основном сервере `arm64`), `runReleaseChecksWithPool` проверяет дифф выкладки (`baseSha...candidateSha`) на наличие архитектурно-зависимых нативных артефактов (`*.node`, `binding.gyp`, `CMakeLists.txt`, `Cargo.toml`, `*.so`, `*.dylib`, `*.wasm` или изменения `optionalDependencies` с привязкой к CPU/OS).
     - При их обнаружении **прямо на шаге 3** (в пределах `checksMinutes`, без переноса тяжёлой сборки в шаг 6 публикации) выполняется контрольный локальный прогон проверки/сборки через `runProjectChecks` под замком `PLUG-483`.
     - Если итогом шага 3 принят удалённый вердикт (локальный контрольный прогон не перекрыл его полностью), сервер персистентно сохраняет квитанцию **`RemoteCheckReceipt`** [new] (`{ candidateSha, treeDigest, workerArch, workerNodeVersion, checkScriptSha256, lockfileSha256, recordedAt }`) в таблице SQLite `plugin_meta` под ключом **`release_remote_checks:<releaseId>`**.
   - **Перед шагом 6 (`publishReleaseLocked` → `verifyLocalPrePublishIntegrity` [new]):**
     - `verifyLocalPrePublishIntegrity` читает квитанцию `release_remote_checks:<releaseId>` из `plugin_meta` (переживает рестарт `bb-server` и перезагрузку плагина).
     - Если квитанция присутствует, выполняется **только быстрая локальная сверка целостности фактически публикуемого объекта коммита `targetSha = row.head_sha` в БД объектов Git** (без запуска сборок/тестов внутри замка публикации, без зависимости от состояния рабочей копии `repo` и **без требования предковости** `candidateSha` для `targetSha`, так как `applyReleaseTrailer` в `src/release.ts` на неопубликованной ветке выполняет `git commit --amend`, создавая параллельный sibling-коммит, а на уже опубликованной ветке при передаче `--no-docs` и/или `--no-adr` создаёт 1–2 `--allow-empty` коммита):
       1. валидация схемы квитанции `RemoteCheckReceipt`;
       2. `targetSha = row.head_sha` задан (валидный 40-hex SHA, **без фоллбэка на `HEAD`**), совпадает с `row.audit_head_sha` (если `row.audit_head_sha` записан на шаге 5) и существует как коммит в БД объектов `repo` (`git rev-parse --verify <row.head_sha>^{commit}`);
       3. `git rev-parse <row.head_sha>^{tree} === receipt.treeDigest` (кодовое дерево публикуемого коммита побайтово совпадает с деревом проверенного на воркере `candidateSha`; единственная допустимая разница между `row.head_sha` и `candidateSha` — сообщение коммита за счёт трейлеров `--no-docs`/`--no-adr` шага `docs-trailer`);
       4. `row.head_sha === receipt.candidateSha || pipelineShas.includes(row.head_sha)`, где `pipelineShas` — список SHA из `row.pipeline_shas` этой выкладки, записанных шагом `docs-trailer` (покрывает и `git commit --amend` на неопубликованной ветке, и 1–2 `--allow-empty` коммита трейлеров на опубликованной ветке, отсекая любые неучтённые коммиты).
       Требования `HEAD === row.head_sha` и пустого `git status --porcelain` на шаге 6 **не применяются**: `publishReleaseLocked` пушит неизменяемый объектный SHA `${headSha}:refs/heads/...` напрямую из БД объектов Git (для любого пути публикации — `action=push`, `action=pr`, копии координатора, копии исполнителя или служебной копии `wt/release/<KEY>`), а рабочая копия координатора для влитой задачи к шагу 6 уже возвращена на исходную ветку функцией `restorePendingReleaseCopy` в `finally` после шага 5 и разблокирована. Повреждённая квитанция или нарушение любого из условий 1–4 — fail-closed отказ публикации.
     - При переходе выкладки в любой терминальный статус `ReleaseStatus` (`published`, `failed`, `rejected` — при переходе с установкой `terminal_at`) ключ `release_remote_checks:<releaseId>` удаляется из `plugin_meta`.

### 4.2. Ветвление исходов проверки

Исход каждой удалённой команды `checks` классифицируется строго на две непересекающиеся ветки:

1. **Настоящий провал теста или таймаут команды при живой аренде (`exitCode !== 0` или `timedOut === true`, при `leaseAliveAtFinish === true` и пройденной верификации вердикта):**
   - Сервер формирует отказ шага 3 через существующую функцию `formatCheckFailure` (`src/release.ts`) с теми же ключами (`rel.checkFailed` / `rel.checkTimeout`) и хвостами `stdout`/`stderr`, что и при локальном запуске.
   - **Повторный локальный прогон строго ЗАПРЕЩЁН** (исключает бессмысленную нагрузку на CPU основного сервера и скрытие красных/флапающих тестов).
   - Узел **НЕ переводится в `cooldown`** — он отработал штатно.
2. **Сбой транспорта, истечение аренды (`≥ 60 с` на стороне сервера), смерть аренды на воркере (`leaseAliveAtFinish === false`), смена `sandbox_boot_id`, сбой `bwrap` или провал верификации вердикта:**
   - Узел немедленно переводится в экспоненциальный `cooldown` (`30 с → 2 мин → 10 мин`, выход после 3 пингов подряд с неизменным `sandbox_boot_id`).
   - Если в пуле есть другой `healthy` узел со свободным `checkSlot` и в бюджете `checksMinutes` остался запас — сервер выполняет не более **`1`** удалённого повтора этой команды на другом узле.
   - Если свободных `healthy` узлов нет — запрос поступает в управляемую очередь (§4.3) и при истечении `60 с` (или при полном отсутствии доступных узлов) прозрачно переходит на локальный прогон под замком `PLUG-483`.

### 4.3. Управляемая очередь до `60 с` и прозрачный локальный фоллбэк под `PLUG-483`

Оркестрация выбора между удалённым и локальным исполнителем выполняется функцией `runReleaseChecksWithPool` [new] в `src/release-checks.ts` [new], подключаемой в шаге 3 `src/release.ts` вместо прямого вызова `runProjectChecks`:

1. **Мгновенный локальный путь (0 мс задержки):** если `workerPool.enabled !== true`, либо `allowRemoteWorkers[settingsProjectId] !== true`, либо `checksMinutes > MAX_REMOTE_CHECKS_MINUTES` (`29` мин — превышает 30-минутный потолок RPC `bb.host` `PLUGIN_HOST_CALL_MAX_TIMEOUT_MS`, пишется `info`-строка `checksMinutes exceeds bb.host 30m RPC cap`), либо в пуле нет ни одного узла с `enabled !== false && draining !== true && maxCheckSlots > 0` → `runReleaseChecksWithPool` немедленно передаёт управление в существующую локальную функцию `runProjectChecks` (`src/release.ts`). Поведение для локальных и приватных проектов не меняется ни на миллисекунду.
2. **Управляемая FIFO-очередь (до `60 с`):** если пул включён и проекту разрешены внешние воркеры (`allowRemoteWorkers === true`), но все подходящие узлы сейчас `busy` или временно в `cooldown`:
   - запрос становится в FIFO-очередь ожидания слота пула с монотонным бюджетом `queueWaitTimeoutMs` (по умолчанию **`60 с`**);
   - на время ожидания в `releases.last_output_line` записывается диагностическая строка ожидания слота пула (ключ i18n `rel.poolQueueWait` [new]);
   - **никаких новых значений `releases.stage` и новых ключей `timing` не добавляется** — будильник узла `release` в workGraph и отсчёт `checksMinutes` (ADR-0064) сохраняются без изменений;
   - прерывание выкладки сторожем, остановкой плагина или `AbortSignal` немедленно вынимает запрос из очереди без ожидания `60 с`;
   - при освобождении `healthy` узла в пределах `60 с` первый запрос очереди захватывает `checkSlot` и уходит на воркер.
3. **Прозрачный локальный фоллбэк под замком `PLUG-483`:**
   - Если за `60 с` свободный слот пула не появился (или все узлы ушли в `cooldown`/`draining`), запрос прозрачно переходит на локальный `runProjectChecks` на основном сервере (с записью в журнал `info`: `orchestrator: release checks fallback to local (<причина>)`).
   - Локальный прогон выполняется штатным механизмом **`PLUG-483` ([ADR-0064](../adr/0064-release-checks-cpu-isolation.md))**: под межворктруйным замком `flock` (`check-changed-plugins-run.lock`), с `--test-concurrency=2`, переносом в cgroup `../agents` и `nice -n 19`, что полностью предотвращает одновременную лавину проверок на CPU основного сервера.
   - Код `PLUG-483` **не дублируется** — локальный путь остаётся единым в `src/release.ts`.

### 4.4. Новые сущности (`New Entities`) и план верификации

| Сущность | Файл | Назначение |
|---|---|---|
| `bb.host` (`"./src/host.ts"` → `dist/host.js`) `[new]` | `plugins/bb-plugin-orchestrator/package.json` | Объявление точки входа хоста воркера в манифесте плагина |
| `src/host.ts` `[new]` | `plugins/bb-plugin-orchestrator/src/host.ts` | Хост-энтри `experimental_defineHostEntry` с удержанием `context.experimental_retainWorker()` (освобождается в `dispose()`): пульс (`sandbox_boot_id`, RAM, `min(guest, hostBacking)`), bare-кэш `refs/bb-cache/*` (`gc.auto=0`, `transfer.fsckObjects=true`) в `<experimental_paths.dataDir>/worker-pool`, приём чанков бандла `256 КБ`, сборка кэша `node_modules` под `flock` через `npm ci --include=dev` внутри изолированной `bwrap`-песочницы с очищенным от `scripts` `package.json` и политикой `depsInstallScripts`, материализация `ephemeralWorktree` в `<experimental_paths.tempDir>/worktrees/<leaseId>` через `git clone --shared --no-checkout` + перезапись `alternates` на `/git-cache-objects` + `refs/remotes/origin/<targetBranch>`, запуск `checks` в `bwrap --unshare-net` с `--ro-bind /git-cache-objects` и `--ro-bind node_modules`, усечение `stdout`/`stderr` до `2 МиБ`, монотонная аренда `10 с / 30 с` |
| `src/worker-pool-contract.ts` `[new]` | `plugins/bb-plugin-orchestrator/src/worker-pool-contract.ts` | Общие `zod`-схемы RPC (`worker-pool.*`, без `experimental_retryable` на мутирующих/долгих методах), `WORKER_POOL_PROTOCOL_VERSION`, `MIN_HOST_SDK_COMPAT`, `BUNDLE_CHUNK_BYTES`, `FINAL_BUNDLE_CHUNK_TIMEOUT_MS`, `REMOTE_CHECK_STREAM_CAP_BYTES`, `MAX_REMOTE_CHECKS_MINUTES`, `LEASE_RENEW_INTERVAL_MS`, `WORKER_LEASE_KILL_MS`, `SERVER_LEASE_EXPIRE_MS`, `COOLDOWN_STEPS_MS`, `COOLDOWN_RECOVERY_PINGS`, `BACKING_DISK_STATUS_MAX_AGE_MS`, `WorkerNodeState`, `RemoteCheckVerdict`, `RemoteCheckReceipt`, `WorkerHeartbeatResponse`, `formatQuarantineRef` |
| `src/worker-pool.ts` `[new]` | `plugins/bb-plugin-orchestrator/src/worker-pool.ts` | `parseWorkerPoolConfig` (включая диапазоны `heartbeatFreshMs: 10000…30000`, `pollIntervalMs: 3000…14999` с клампом), `parseAllowRemoteWorkers`, `WorkerPoolHealth` (5 состояний, раздельные слоты, пороги, антифлап `30 с → 2 мин → 10 мин` и 3 пинга, `sandbox_boot_id`, FIFO-очередь до `60 с`, явные `callOptions.timeoutMs`), потоковый клиент `streamGitBundle` (ветка cache hit через `merge-base --is-ancestor`, именованные ссылки `HEAD`/`refs/bb-bundle/<transferId>` + `-base` с удалением в `finally`, `256 КБ` с обратным давлением и повтором полного бандла при `lacks prerequisite commits`) |
| `src/release-checks.ts` `[new]` | `plugins/bb-plugin-orchestrator/src/release-checks.ts` | `RemoteCheckRunner`, `runReleaseChecksWithPool` (включая локальный путь при `checksMinutes > 29` и кросс-архитектурный контрольный прогон на шаге 3 при нативных артефактах), вычисление и верификация привязки вердикта `(candidateSha, checkScriptSha256, lockfileSha256, workerArch)`, персистентное хранение `RemoteCheckReceipt` в `plugin_meta` (`release_remote_checks:<releaseId>`) с очисткой при терминальном статусе, быстрая предрелизная сверка `verifyLocalPrePublishIntegrity` перед шагом 6, ветвление исходов (`formatCheckFailure` vs `cooldown` + очередь `60 с` → локальный фоллбэк на `runProjectChecks`) |
| `workerPool`, `allowRemoteWorkers` `[new]` | `plugins/bb-plugin-orchestrator/server.ts` | Новые критические настройки в `bb.settings.define`, `CRITICAL_SETTINGS`, `z.enum` RPC `setSettingIntent`/`revertCriticalSetting`, `lastKnownSettings` и `bumpSettingRevision` с принятой копией (`workerpool_accepted:*`), ревизией (`workerpool_setting_rev:*`) и карточкой §36.2 п.5 |
| CLI `pool status`, `pool ping` `[new]` | `plugins/bb-plugin-orchestrator/server.ts` | Диагностические команды `bb orchestrator pool status [--json]` и `bb orchestrator pool ping [--node <id>] [--json]` |
| Коды ошибок и ключи i18n `[new]` | `plugins/bb-plugin-orchestrator/src/i18n/ru.ts`, `en.ts` | `pool.settingCard.title`, `rel.poolQueueWait`, коды `worker-node-not-found`, `bundle-missing-prerequisites`, `host-backing-disk-stale`, `host-backing-disk-unreadable` |
| `tests/worker-pool.test.ts` `[new]` | `plugins/bb-plugin-orchestrator/tests/worker-pool.test.ts` | Тесты `CRITICAL_SETTINGS` (`workerPool`, `allowRemoteWorkers`), транспорта `bb.host`/SDK-совместимости, 5 состояний, раздельных слотов, порогов `min(guest, hostBacking)`, `sandbox_boot_id`, антифлапа `30 с → 2 мин → 10 мин` + 3 пинга, CLI `pool status`/`pool ping`, потокового бандла `256 КБ` и валидатора карантина `refs/bb-incoming/<task>/a<N>` |
| `tests/remote-checks.test.ts` `[new]` | `plugins/bb-plugin-orchestrator/tests/remote-checks.test.ts` | Тесты `RemoteCheckRunner`: кэш `node_modules` под `flock` + `--ro-bind` без hardlink, `bwrap --unshare-net`, монотонная аренда `10 с / 30 с / 60 с` (с имитацией скачка системных часов), верификация вердикта и кросс-архитектурной сверки `x64`/`arm64`, ветвление исходов (`exitCode != 0` vs транспорт/аренда), очередь `60 с` и локальный фоллбэк на `PLUG-483` |

---

## 5. Удалённая предпроверка песочницы (`probeSandboxForTarget`) и проектный затвор (Фаза 3А, `PLUG-486`)

Фаза 3А ([ADR-0070](../adr/0070-orchestrator-multihost-delegate-and-failover.md)) опирается без дублирования на фундамент §1–§4 (`WorkerPoolHealth` с `activeDelegateSlots`/`maxDelegateSlots`, `CRITICAL_SETTINGS` `workerPool` и `allowRemoteWorkers`, `streamGitBundle`, `formatQuarantineRef`/`parseQuarantineRef`, `workerPoolHostContract`) и переводит проверку песочницы `probeSandboxForTarget` (`plugins/bb-plugin-orchestrator/src/zero-leak-sandbox.ts`) из безусловного локального отказа на реальную удалённую предпроверку через `bb.host` RPC для разрешённых проектов и узлов пула.

### 5.1. Расширение `workerPoolHostContract` до `WORKER_POOL_PROTOCOL_VERSION = 2`

1. **Поднятие версии протокола и fail-closed совместимость (`plugins/bb-plugin-orchestrator/src/worker-pool-contract.ts`):**
   - `WORKER_POOL_PROTOCOL_VERSION` повышается с `1` до **`2`** (`MIN_HOST_SDK_COMPAT = "0.6.132"` сохраняется).
   - Каждый RPC-ответ включает целое `protocolVersion`. Сервер проверяет строгое равенство `res.protocolVersion === WORKER_POOL_PROTOCOL_VERSION` на каждом вызове (включая `worker-pool.ping` и все методы §5–§6): устаревший воркер v1 немедленно отсекается fail-closed с причиной `protocol-version-mismatch`, переводится в `cooldown` и не допускается ни к проверкам, ни к делегированиям.
2. **Новые константы контракта (`plugins/bb-plugin-orchestrator/src/worker-pool-contract.ts`):**
   - `REMOTE_SANDBOX_PROBE_CACHE_TTL_MS = 45_000` [new] (допустимый диапазон `30_000…60_000 мс` по монотонным часам для кэша предварительного выбора узла);
   - `DELEGATION_CHECKPOINT_INTERVAL_MS = 45_000` [new], `MIN_DELEGATION_CHECKPOINT_INTERVAL_MS = 30_000` [new], `MAX_DELEGATION_CHECKPOINT_INTERVAL_MS = 60_000` [new] (период серверных чекпоинтов пока делегирование `running`);
   - `REMOTE_DIRTY_FILES_CAP = 200` [new] (верхняя граница списка изменённых незакоммиченных путей в ответе `pullSnapshot`, чтобы метаданные оставались компактными под лимитом `8 МиБ` `bb.host`).
3. **Шесть новых `.strict()` методов `workerPoolHostContract` (все с `experimental_retryable: false` и явным `callOptions.timeoutMs`):**

   | Метод RPC | Явный `callOptions.timeoutMs` | `experimental_retryable` | Назначение |
   |---|---|---|---|
   | `worker-pool.probeSandbox` [new] | `10_000` | `false` | Каноническая проба `bwrap --unshare-all` / `--unshare-net` + тест недоступности петли хоста `127.0.0.1:0` на воркере |
   | `worker-pool.prepareDelegation` [new] | `60_000` | `false` | Материализация персистентного worktree `<cacheRoot>/delegations/<delegationId>-a<N>` из bare-кэша (без `remote.origin.url`, ключей и хуков) |
   | `worker-pool.pullSnapshot` [new] | `60_000` | `false` | Снятие среза `HEAD`/ветки/`dirty` и создание временного бандла новых коммитов на воркере с проверкой `bundleMaxBytes` и `totalSha256` |
   | `worker-pool.pullBundleChunk` [new] | `30_000` | `false` | Чтение очередного куска бандла размером `<= BUNDLE_CHUNK_BYTES` (`262_144` байт) по смещению `offset` с обратным давлением (`inFlight = 1`) |
   | `worker-pool.pullBundleClose` [new] | `10_000` | `false` | Безусловное закрытие сессии вытяжки и удаление временного бандла в `finally` (при ошибке или отмене до `eof`) |
   | `worker-pool.cleanupDelegation` [new] | `15_000` | `false` | Удаление `<cacheRoot>/delegations/<delegationId>-a<N>` после завершения/отмены делегирования (с `assertPathInsideDir`) |

   **Схемы входов/выходов (все `z.object(...).strict()`):**
   - **`worker-pool.probeSandbox`:**
     - `input`: `{ includeLoopbackCheck?: boolean }` (по умолчанию `true`);
     - `output`: `{ protocolVersion: number, available: boolean, code?: "sandbox-unavailable", reason?: string, stderr: string, sandboxBootId: string, loopbackIsolated: boolean }`.
   - **`worker-pool.prepareDelegation`:**
     - `input`: `{ delegationId: number, taskKey: string (QUARANTINE_TASK_KEY_RE), epoch: number (>= 1), repoKey: string (SHA64_RE), baseSha: string (SHA40_RE), continueFromSha?: string (SHA40_RE), branchName: string (isSafeBranchName), targetBranch?: string (isSafeBranchName), cacheRoot?: string }`;
     - `output`: `{ protocolVersion: number, ok: boolean, workspacePath?: string, headSha?: string (SHA40_RE), branchName?: string, sandboxBootId: string, errorCode?: string, errorMessage?: string }`.
   - **`worker-pool.pullSnapshot`:**
     - `input`: `{ pullId: safeIdentifierSchema, delegationId: number, taskKey: string (QUARANTINE_TASK_KEY_RE), epoch: number (>= 1), baseSha: string (SHA40_RE), lastPulledSha?: string (SHA40_RE), bundleMaxBytes: number, cacheRoot?: string }`;
     - `output`: `{ protocolVersion: number, ok: boolean, hasBundle: boolean, pullId?: string, headSha?: string (SHA40_RE), branchName?: string | null, bundleRef?: string, dirty?: boolean, dirtyFiles?: string[], dirtyTruncated?: boolean, totalBytes?: number, totalSha256?: string (SHA64_RE) | null, sandboxBootId: string, errorCode?: string, errorMessage?: string }`.
   - **`worker-pool.pullBundleChunk`:**
     - `input`: `{ pullId: safeIdentifierSchema, offset: number (>= 0), maxBytes: number (1..BUNDLE_CHUNK_BYTES) }`;
     - `output`: `{ protocolVersion: number, ok: boolean, offset: number, dataBase64: string, eof: boolean, errorCode?: string, errorMessage?: string }`.
   - **`worker-pool.pullBundleClose`:**
     - `input`: `{ pullId: safeIdentifierSchema }`;
     - `output`: `{ protocolVersion: number, closed: boolean }`.
   - **`worker-pool.cleanupDelegation`:**
     - `input`: `{ delegationId: number, epoch: number (>= 1), cacheRoot?: string }`;
     - `output`: `{ protocolVersion: number, removed: boolean, errorMessage?: string }`.

   В `WORKER_POOL_RPC_TIMEOUTS` (`plugins/bb-plugin-orchestrator/src/worker-pool.ts`) добавляются явные константы `probeSandboxMs: 10_000`, `prepareDelegationMs: 60_000`, `pullSnapshotMs: 60_000`, `pullBundleChunkMs: 30_000`, `pullBundleCloseMs: 10_000`, `cleanupDelegationMs: 15_000`.

### 5.2. Проектный затвор `allowRemoteWorkers` и удалённый вектор `probeSandboxForTarget`

В `plugins/bb-plugin-orchestrator/src/zero-leak-sandbox.ts` интерфейс `SandboxProbeTarget` и функция `probeSandboxForTarget` расширяются с полной обратной совместимостью существующих вызовов:

1. **Расширение сигнатур (`plugins/bb-plugin-orchestrator/src/zero-leak-sandbox.ts`):**
   - `SandboxProbeTarget` дополняется опциональными полями `projectId?: string | null` [new] и `bypassCache?: boolean` [new].
   - `probeSandboxForTarget(target, localHostId, localProbe?, opts?: ProbeSandboxForTargetOptions)` принимает опциональный `opts.remoteProber?: RemoteSandboxProber` [new] (`(target: { hostId: string; projectId: string | null; bypassCache: boolean }) => Promise<SandboxProbeResult>`). Если `remoteProber` не передан (например, в изолированных вызовах без пула), любой удалённый `target` (`isRemoteSandboxTarget(target, localHostId) === true`) по-прежнему возвращает fail-closed `sandbox-unavailable` с `SANDBOX_REMOTE_HOST_REASON_PREFIX`.
   - В `server.ts` при старте плагина `registerSandboxProber` связывает `probeSandboxForTarget` с `createRemoteSandboxProber(workerPoolHealth)` [new].
2. **Тройной fail-closed затвор до отправки RPC:**
   Для любого удалённого `target` (`isRemoteSandboxTarget(target, localHostId) === true`):
   - **Неопределённый хост:** если `target?.unresolved === true` или `targetHostId` пуст → мгновенный fail-closed отказ `sandbox-unavailable` (0 RPC).
   - **Проектный затвор `allowRemoteWorkers`:** `workerPoolHealth.isProjectAllowed(target.projectId)` читает **исключительно** принятую копию `workerpool_accepted:allowRemoteWorkers` в `plugin_meta` (§1.2). При любом значении, отличном от строгого `true` (отсутствие ключа, `false`, не-boolean, пустой/неизвестный `projectId`, неподтверждённое изменение вне меню), возвращается немедленный fail-closed отказ `{ available: false, code: "sandbox-unavailable", reason: "remote-workers-disallowed-for-project", stderr: "" }` с **0** RPC-вызовов на внешний хост. Проекты с `allowRemoteWorkers: false` никогда не направляются и не зондируются на внешних `hostId`.
   - **Белый список узлов пула:** если `workerPool.enabled !== true` (из принятой копии `workerpool_accepted:workerPool`), отсутствует `hostClient`, либо `targetHostId` не соответствует ни одному включённому узлу в `workerPool.nodes` (`workerPoolHealth.getNodeByHostId(hostId)` [new] — `null` или `disabled`) → немедленный fail-closed отказ `sandbox-unavailable` (0 RPC; посторонние хосты никогда не зондируются).
3. **Канонический вектор `bwrap --unshare-net` и проверка изоляции петли хоста на воркере (`src/host.ts`):**
   Обработчик `worker-pool.probeSandbox` запускает на воркере:
   - Канонический вектор `bwrap` (`--unshare-all` — что включает `--unshare-net`, `--unshare-pid`, `--unshare-ipc`, `--unshare-uts`, `--unshare-user` при необходимости — `--die-with-parent --new-session --clearenv`, `--ro-bind /usr /usr`, `--ro-bind /bin /bin`, `--ro-bind /lib /lib`, при наличии `--ro-bind /lib64 /lib64`, `--proc /proc`, `--dev /dev`, без `/etc/resolv.conf` и домашних каталогов).
   - **Проверка реальной недоступности петли хоста (`127.0.0.1`):** при `includeLoopbackCheck !== false` хост-обработчик открывает временный TCP-сервер на `127.0.0.1:0` (в `try / finally` с безусловным `server.close()`), считает входящие подключения (`accepted = 0`) и запускает внутри `bwrap --unshare-net` короткий дочерний скрипт подключения к `127.0.0.1:<port>` (таймаут `2_000 мс`).
   - Проба считается успешной (`available: true`, `loopbackIsolated: true`) **только** когда: (а) процесс `bwrap` завершился с `exitCode === 0` без таймаута и подтвердил сетевой отказ подключения (ENETUNREACH / ECONNREFUSED / EPERM / сетевая недоступность), и (б) локальный листенер на хосте зафиксировал `accepted === 0`.
   - Если подключение до петли хоста прошло (`accepted > 0` или скрипт вернул успех подключения) → fail-closed `{ available: false, code: "sandbox-unavailable", reason: "loopback-isolation-failed", loopbackIsolated: false }`.
   - Поле `stderr` перед возвратом очищается через `sanitizeStderr` (≤ 2000 символов, без секретов и внутренних путей).

### 5.3. Монотонный кэш выбора узла (`30–60 с`), живой preflight на допуске и локализация отказа

1. **Двухуровневая стратегия проверки (кэш выбора + живой preflight):**
   - **Кэш выбора узла (`bypassCache !== true`):** `createRemoteSandboxProber` кэширует успешный/неуспешный результат пробы по ключу `hostId` в памяти `WorkerPoolHealth` со временем жизни `REMOTE_SANDBOX_PROBE_CACHE_TTL_MS` (`45 с`, допустимый интервал `30–60 с`), измеряемым строго по монотонным часам (`monotonicNowMs()`). Запись кэша привязана к `sandboxBootId`: при смене `sandbox_boot_id` узла, переводе узла в `cooldown`/`disabled` или вызове `invalidateSandboxProbeCache(hostId)` [new] запись немедленно аннулируется.
   - **Живой preflight на допуске (`bypassCache: true`):** непосредственно перед `threads.spawn` (в `sandboxAdmission` / `preSpawnGate` в `plugins/bb-plugin-orchestrator/src/delegate.ts`) всегда вызывается `probeSandboxForTarget({ targetHostId: node.hostId, projectId, bypassCache: true })`, который обходит кэш выбора и выполняет свежий RPC `worker-pool.probeSandbox` (полностью сохраняя инвариант Zero-Leak §3.2 п.1 / Б4 о запрете допуска по закэшированному успеху).
2. **Локализация отказа одного узла (без блокировки остальных узлов и локального сервера):**
   - При отказе `probeSandboxForTarget` на внешнем узле `worker-a` (недоступен `bwrap`, `loopbackIsolated === false`, таймаут/ошибка `bb.host` RPC, `protocol-version-mismatch`):
     1) **Глобальное удержание `route_holds` (`scope = "sandbox"`) НЕ ставится** (`sandboxAdmission` в `plugins/bb-plugin-orchestrator/src/zero-leak-sandbox.ts` пропускает `syncSandboxRouteHolds` для любого удалённого отказа `isRemoteSandboxTarget(opts.target, localHostId)`, не ограничиваясь префиксом `SANDBOX_REMOTE_HOST_REASON_PREFIX`);
     2) В `WorkerPoolHealth` вызывается `reportNodeFailure(node.id, reason)` — в экспоненциальный `cooldown` (§2.3) уходит **только `worker-a`**;
     3) Выбор узла делегирования (§6.1) в той же операции каскадно переходит к следующему `healthy` узлу пула (`worker-b`) с `activeDelegateSlots < maxDelegateSlots`; если ни один внешний узел не прошёл предпроверку, выполнение прозрачно переходит на **локальный основной сервер**, где действует собственный локальный `probeSandbox()`.

---

## 6. Распределённый `delegate`, серверная вытяжка Git в карантин с эпохами `a<N>` и серверный мост отчёта (Фаза 3А, `PLUG-486`)

### 6.1. Отбор узла, эпохи `a<N>`, персистентный worktree в `dataDir` и `threads.spawn`

1. **Условия направления делегирования на внешний воркер и идемпотентный учёт слотов (`plugins/bb-plugin-orchestrator/src/delegate.ts`, `plugins/bb-plugin-orchestrator/src/worker-pool.ts`, `plugins/bb-plugin-orchestrator/src/remote-delegate.ts` [new], `plugins/bb-plugin-orchestrator/server.ts`):**
   Делегирование рассматривается для запуска на внешнем узле только при одновременном выполнении всех условий:
   - `workerPool.enabled === true` (из принятой копии `workerpool_accepted:workerPool`) и доступен `hostClient`;
   - `allowRemoteWorkers[projectId] === true` (из принятой копии `workerpool_accepted:allowRemoteWorkers`; fail-closed при любом ином значении);
   - ключ задачи удовлетворяет `QUARANTINE_TASK_KEY_RE` (`/^[A-Z][A-Z0-9]{1,9}-[0-9]+$/`, `plugins/bb-plugin-orchestrator/src/worker-pool-contract.ts`; поскольку `TASK_KEY_RE` в `plugins/bb-plugin-orchestrator/src/delegate.ts` шире, при `!QUARANTINE_TASK_KEY_RE.test(taskKey)` делегирование прозрачно уходит на локальный путь основного сервера с **0** RPC);
   - если у `spec_review`-делегирования задан `att.contractBaseSha` (`plugins/bb-plugin-orchestrator/src/delegate.ts`), который не гарантированно присутствует в доставляемой цепочке bare-кэша (не является предком `continueFromSha ?? baseSha` в `<canonicalRepo>`), делегирование прозрачно уходит на локальный путь основного сервера с **0** RPC (чтобы `git diff <contractBaseSha> <headSha>` никогда не падал на воркере);
   - роль/уровень делегирования не привязаны жёстко к локальной копии основного сервера (исключается `release-audit`, который читает локальный пакет аудита и привязан к локальной служебной копии выкладки);
   - соблюдён `zeroLeakGate` (§33.0: при `ZERO_LEAK_SANDBOX_AVAILABLE === false` приватные проекты на `public`-маршрутах по-прежнему отклоняются `sandbox-not-implemented` и не уходят на воркер);
   - в `WorkerPoolHealth` есть `healthy` узел с `enabled === true && draining === false && maxDelegateSlots > 0 && activeDelegateSlots < maxDelegateSlots`, выбранный методом **`acquireDelegateNode(delegationId, excludeNodeIds?)`** [new] (по аналогии с `tryAcquireCheckSlot`: `min(activeDelegateSlots / maxDelegateSlots)`, tie-break `min(lastRttMs)`, tie-break лексикографический `id`, с независимым учётом `activeDelegateSlots` из §2.1);
   - выбранный узел проходит сначала быстрый отбор (кэш `30–60 с`), а перед спавном — живой preflight `probeSandboxForTarget({ targetHostId: node.hostId, projectId, bypassCache: true })`.
   При отказе одного кандидата (проба песочницы, доставка бандла или `prepareDelegation`) слот освобождается через **`releaseDelegateSlot(delegationId)`** [new], узел переводится в `cooldown` (`reportNodeFailure`), и каскад пробует следующий `healthy` узел; если подходящих внешних узлов нет — выполняется прозрачный штатный локальный спавн на основном сервере.

   **Идемпотентный учёт `activeDelegateSlots` по `delegationId` и восстановление из SQLite (без утечек и переподписки):**
   - В `WorkerPoolHealth` (`plugins/bb-plugin-orchestrator/src/worker-pool.ts`) занятость `activeDelegateSlots` узла вычисляется не неконтролируемым инкрементом в замыкании, а как сумма размера множества активных привязанных `delegationId` данного узла и активных предспавновых резерваций (существующий `tryAcquireDelegateSlot(nodeId)` сохраняется поверх предспавновых резерваций для обратной совместимости тестов Ф1).
   - `acquireDelegateNode(delegationId, excludeNodeIds?)` [new] синхронно в пределах event loop резервирует слот за `delegationId` (идемпотентно при повторном вызове для того же `delegationId` на том же узле; при смене узла в каскаде предварительно освобождает прежний слот).
   - **`releaseDelegateSlot(delegationId)`** [new] идемпотентно снимает резервацию данного `delegationId` с любого узла, где он учтён (повторные вызовы и вызовы после смены состояния узла безопасны).
   - **`syncActiveDelegations(activeRows)`** [new] синхронизирует множества активных `delegationId` всех узлов строго по фактическим строкам SQLite (`delegations WHERE status IN ('dispatching', 'running') AND remote_node_id IS NOT NULL`, выборка методом **`store.listActiveRemoteDelegations()`** [new]). При старте плагина и каждом вызове `workerPoolHealth.reloadConfig()` (`plugins/bb-plugin-orchestrator/server.ts`) выполняется восстановление слотов через `syncActiveDelegations(store.listActiveRemoteDelegations())`, исключая обнуление счётчика и переподписку узлов сверх `maxDelegateSlots` после перезагрузки или смены конфигурации.
   - `workerPoolHealth.releaseDelegateSlot(id)` вызывается гарантированно при **любом** выходе делегирования из `'dispatching' | 'running'`:
     - через единый колбэк `store.onDelegationFinished` (`plugins/bb-plugin-orchestrator/server.ts` — покрывает все переходы в `done`, `failed`, `stalled`, `quota`, `reissued`, `cancelled` в `plugins/bb-plugin-orchestrator/src/watchdog.ts` и `plugins/bb-plugin-orchestrator/src/store.ts`: `setStatus`, `setStatusIf`, `setOutcomeStatus`, `markFailedFinal`, `reissue`);
     - при ручном `cancel` (`plugins/bb-plugin-orchestrator/server.ts`, включая отмену `dispatching`/очередных/`reissue-pending` строк);
     - на всех пред- и пост-спавновых отказах и отменах в `plugins/bb-plugin-orchestrator/src/delegate.ts` (включая `store.remove(row.id)`, провал `probeSandbox`, `streamGitBundle`, `prepareDelegation`, отказ/исключение `threads.spawn` и переход на локальный фоллбэк).
2. **Append-only схема эпох в SQLite (`src/store.ts`):**
   В самый конец массива `MIGRATIONS` (`src/store.ts`, строго append-only, без переупорядочивания и без table-rebuild) добавляется миграция:
   ```sql
   CREATE TABLE IF NOT EXISTS task_remote_epochs (
     task_key TEXT PRIMARY KEY,
     active_epoch INTEGER NOT NULL DEFAULT 0,
     active_delegation_id INTEGER,
     active_host_id TEXT,
     active_node_id TEXT,
     base_sha TEXT,
     last_pulled_sha TEXT,
     promoting_sha TEXT,
     promoted_branch TEXT,
     updated_at INTEGER NOT NULL
   );
   ALTER TABLE delegations ADD COLUMN remote_host_id TEXT DEFAULT NULL;
   ALTER TABLE delegations ADD COLUMN remote_node_id TEXT DEFAULT NULL;
   ALTER TABLE delegations ADD COLUMN remote_epoch INTEGER DEFAULT NULL;
   ALTER TABLE delegations ADD COLUMN remote_workspace_path TEXT DEFAULT NULL;
   ALTER TABLE delegations ADD COLUMN remote_base_sha TEXT DEFAULT NULL;
   ALTER TABLE delegations ADD COLUMN remote_last_pulled_sha TEXT DEFAULT NULL;
   ALTER TABLE delegations ADD COLUMN remote_boot_id TEXT DEFAULT NULL;
   ```
   - При запуске новой удалённой попытки для `task_key` метод `store.allocateRemoteEpoch(...)` [new] в транзакции `BEGIN IMMEDIATE` атомарно увеличивает `active_epoch` на `+1` (`N >= 1` → `a1`, `a2`, …), записывает `active_delegation_id = delegationId`, `active_host_id = node.hostId`, `active_node_id = node.id`, `base_sha = baseSha`, `last_pulled_sha = null`, `promoting_sha = null`, `promoted_branch = null` и заполняет колонки `delegations.remote_*`.
   - При переключении задачи обратно на локальный сервер (например, при ручном/автоматическом перевыпуске локально) вызывается `store.closeRemoteEpoch(taskKey)` [new], который внутри `BEGIN IMMEDIATE` увеличивает `active_epoch` на `+1` и обнуляет `active_delegation_id`/`active_host_id`/`promoting_sha`, математически отсекая любые запоздавшие бандлы прежнего воркера эпохи `a<N>`.
3. **Потоковая доставка `baseSha` (и `continueFromSha`) в bare-кэш воркера:**
   - Основной сервер определяет канонический 40-hex `baseSha` (из `resolveExecutorBaseSha` / `immutableBaseSha`). Если задан `continueFrom` (`--from` / `row.continue_from`, который в `plugins/bb-plugin-orchestrator/src/delegate.ts` может быть именем ветки или символической ссылкой, а не только SHA), перед доставкой бандла сервер асинхронно разрешает его в `<canonicalRepo>` командой `git rev-parse --verify <continueFrom>^{commit}` в канонический 40-hex `continueFromSha` (проходит `SHA40_RE`); при невозможности разрешить `continueFrom` в коммит делегирование прозрачно уходит на локальный путь (0 RPC).
   - Сервер вызывает существующую функцию **`streamGitBundle`** (`plugins/bb-plugin-orchestrator/src/worker-pool.ts`, §3.1) с `candidateSha = continueFromSha ?? baseSha` и `baseSha` — потоково из дочернего `git bundle create -` кусками `<= 256 КБ` (`inFlight = 1`) по именованным ссылкам в bare-кэш `<cacheRoot>/repos/<repoKey>.git` (`refs/bb-cache/*`, `gc.auto=0`, `transfer.fsckObjects=true`) с веткой `cache hit` и автоматической досылкой полного бандла при `bundle-missing-prerequisites`.
4. **Персистентная материализация рабочего дерева в `experimental_paths.dataDir` (`worker-pool.prepareDelegation`):**
   - Воркер (`src/host.ts`) материализует рабочий каталог делегирования по пути:
     ```text
     <cacheRoot>/delegations/<delegationId>-a<N>
     ```
     где `<cacheRoot>` по умолчанию равен `<experimental_paths.dataDir>/worker-pool` (строго **`experimental_paths.dataDir`**, **НЕ `experimental_paths.tempDir`**!).
   - **Инвариант переживания рестарта:** поскольку `host-daemon` удаляет `experimental_paths.tempDir` при каждом рестарте или idle-выходе процесса воркера, хранение делегирования в `dataDir` гарантирует, что рестарт воркера не сотрёт локальные коммиты агента до того, как основной сервер их вытянет.
   - Шаги `prepareDelegation` (все с `assertPathInsideDir` под `<cacheRoot>/delegations`):
     1) если каталог `<cacheRoot>/delegations/<delegationId>-a<N>` уже существует → fail-closed отказ `workspace-already-exists` (никогда не перезаписывает коммиты предыдущего запуска);
     2) `git clone --shared --no-checkout <bareCacheRepo> <workspacePath>` (объекты разделяются с персистентным bare-кэшем, в котором `gc.auto=0`; новые коммиты агента пишутся в локальный `.git/objects` делегирования; чужие `refs/bb-cache/*` в каталог не копируются);
     3) `git -C <workspacePath> checkout -b <workerBranch> <startSha>`, где `startSha = continueFromSha ?? baseSha`, а `workerBranch = bb/<taskLower>-d<delegationId>/a<N>`;
     4) при переданном `targetBranch`: `git -C <workspacePath> update-ref refs/remotes/origin/<targetBranch> <baseSha>`;
     5) удаление настроек удалённого репозитория: `git -C <workspacePath> config --unset-all remote.origin.url` и `git -C <workspacePath> config --unset-all remote.origin.pushurl` (код возврата `5` — отсутствие ключа, CONFIG_NOTHING_TO_UNSET — при `--unset-all` штатно игнорируется и не считается ошибкой; любой иной ненулевой код остаётся ошибкой), плюс `git -C <workspacePath> config gc.auto 0`;
     6) на воркере **отсутствуют** входящие SSH/Git-ключи основного сервера и **не устанавливаются** никакие `post-commit` / `pre-push` хуки.
5. **Спавн треда через `deps.threads.spawn` (`plugins/bb-plugin-orchestrator/src/delegate.ts`, проверено по `@get-bb/plugin-sdk@0.6.132`):**
   - Основной сервер передаёт в `deps.threads.spawn`:
     ```ts
     environment: {
       type: "host",
       hostId: node.hostId,
       workspace: { type: "unmanaged", path: remoteWorkspacePath },
     }
     ```
     Данная форма подтверждена в декларациях пакета `@get-bb/plugin-sdk@0.6.132` (схемы CreateThreadEnvironmentArgs / CreateThreadRequest и аргументы ThreadSpawnArgs) и уже используется в `plugins/bb-plugin-orchestrator/src/delegate.ts`.
   - В `pluginMetadata` дополнительно передаются `remoteHostId: node.hostId` и `remoteEpoch: epoch`.
   - При отказе `threads.spawn` (4xx / refusal / исключение) основной сервер освобождает слот через `workerPoolHealth.releaseDelegateSlot(row.id)` [new], закрывает эпоху (`store.closeRemoteEpoch`), выполняет best-effort `worker-pool.cleanupDelegation` и обрабатывает отказ по штатным правилам `delegate.ts`.

### 6.2. Серверная вытяжка Git в карантин `refs/bb-incoming/<taskKey>/a<N>` (чекпоинты `30–60 с` + финал)

Никаких пушей с воркера не существует: **исключительно основной сервер** инициирует и контролирует вытяжку коммитов и среза состояния рабочего дерева через `bb.host`:

1. **Периодичность, защита от наложения и порядок финальной вытяжки до `done` (`plugins/bb-plugin-orchestrator/src/remote-delegate.ts` [new], `plugins/bb-plugin-orchestrator/src/watchdog.ts`):**
   - **Чекпоинты:** пока удалённое делегирование (`remote_host_id IS NOT NULL`) находится в статусе `running`, фоновый цикл на основном сервере (`startDelegationCheckpointLoop` [new]) запускает серверную вытяжку каждые **`30–60 с`** (по умолчанию `DELEGATION_CHECKPOINT_INTERVAL_MS = 45_000 мс`). Одновременно на одно `delegationId` выполняется строго не более одной вытяжки (`inFlight = 1`).
   - **Финальная вытяжка (строго ДО `running → done`):** при завершении хода удалённого не-аудиторского делегирования (`remote_host_id != null`, т.е. не `level === "review"` и не роли `auditor`/`release-auditor`) в `plugins/bb-plugin-orchestrator/src/watchdog.ts` основной сервер **строго ДО условного перехода `store.setStatusIf(row.id, "running", "done")`** (а также ДО `deliverResult` и обновления трекера) останавливает цикл чекпоинтов, дожидается завершения возможного in-flight чекпоинта и выполняет финальную карантинную вытяжку (включая проверку `specRoundCodePaths` для `isSpecLevel`/`specOnly` и двухфазный CAS эпохи `a<N>`). Локальные функции `collectRoundResult` и `specRoundCodePaths` в `plugins/bb-plugin-orchestrator/src/watchdog.ts` **полностью пропускают** обращение к локальному `deps.round.environment(row.thread_id)` для всех строк с `remote_host_id != null` (включая ветку `cancelled` и ревью без вердикта).
2. **Потоковая вытяжка кусками `<= 256 КБ` + срез `dirty`:**
   - Сервер вызывает `worker-pool.pullSnapshot({ pullId, delegationId, taskKey, epoch, baseSha, lastPulledSha, bundleMaxBytes, cacheRoot })` (`timeoutMs: 60_000`).
   - Воркер в `<cacheRoot>/delegations/<delegationId>-a<N>` вычисляет `headSha`, `branchName`, а также флаг `dirty` и список `dirtyFiles` (ограничен `REMOTE_DIRTY_FILES_CAP = 200`) через `git status --porcelain` с тем же исключением untracked `node_modules` (PLUG-250), что и в `watchdog.ts`.
   - Если `headSha === (lastPulledSha ?? baseSha)` → воркер возвращает `hasBundle: false` (0 байт пересылки; сервер переходит прямо к CAS-обновлению `result_dirty` / `result_sha` при финальной вытяжке).
   - Если есть новые коммиты, воркер формирует временный бандл в `<experimental_paths.tempDir>/pulls/<pullId>.bundle` командой асинхронного `git bundle create <tmpBundle> HEAD --not <anchor>` (где `<anchor>` — `lastPulledSha` [new], если `lastPulledSha` [new] является предком `HEAD` на воркере, иначе `baseSha`; при непредке `baseSha` — `HEAD` без `--not`, чтобы окончательный отказ вынес основной сервер!), контролируя размер `<= bundleMaxBytes` (при превышении немедленно убивает процесс, удаляет временный файл и возвращает `bundle-too-large`), считает `totalSha256` и `totalBytes`, и регистрирует сессию чтения с TTL `5 мин` (как у входящих `transfers` в Ф1).
   - Сервер читает бандл последовательным циклом `worker-pool.pullBundleChunk({ pullId, offset, maxBytes: BUNDLE_CHUNK_BYTES })` (`<= 262_144` байт, строго `inFlight = 1` с обратным давлением, `timeoutMs: 30_000`), записывая каждый чанк в локальный временный файл на основном сервере (`0o600`), на лету считая `sha256` и проверяя `receivedBytes <= bundleMaxBytes`. При досрочном выходе/ошибке в `finally` вызывается `worker-pool.pullBundleClose({ pullId })` (`timeoutMs: 10_000`) и удаляется локальный временный файл.
   - По достижении `eof: true` сервер сверяет `receivedBytes === totalBytes` и `actualSha256 === totalSha256`; любое расхождение → fail-closed отказ **`pull-checksum-mismatch`** [new].
3. **Шаг 1 — Приём строго в карантин с `transfer.fsckObjects=true` и квотой `bundleMaxBytes`:**
   - Имя карантинной ссылки формируется через `formatQuarantineRef(taskKey, epoch)` (`refs/bb-incoming/<taskKey>/a<N>`).
   - Повторно сверяется размер файла бандла `<= bundleMaxBytes` (иначе fail-closed `bundle-too-large`).
   - В каноническом репозитории основного сервера выполняется строго асинхронная команда:
     ```text
     git -C <canonicalRepo> -c transfer.fsckObjects=true -c fetch.fsckObjects=true -c core.hooksPath=/dev/null fetch --no-tags --force <tmpBundlePath> <bundleRef>:refs/bb-incoming/<taskKey>/a<N>
     ```
     где `<bundleRef>` предварительно валидируется по списку разрешённых ссылок (`HEAD` или валидное имя ветки воркера `bb/.../a<N>`).
   - Любая ошибка `fsck`, повреждённый объект или отказ распаковки → fail-closed **`quarantine-fsck-failed`** [new]; рабочие ветки `refs/heads/*` не изменяются, карантинная ссылка удаляется в `finally`.
4. **Шаг 2 — Проверка предковости `<baseSha>` и строгий fast-forward чекпоинтов той же эпохи `a<N>`:**
   - Читается вершина карантина `<quarantineTip> = git rev-parse --verify refs/bb-incoming/<taskKey>/a<N>^{commit}` и сверяется `<quarantineTip> === headSha` (иначе fail-closed **`quarantine-tip-mismatch`** [new]).
   - **Предковость базы:** выполняется `git merge-base --is-ancestor <baseSha> <quarantineTip>`. Ненулевой код возврата → fail-closed отказ **`quarantine-not-descendant-of-base`** [new].
   - **Строгий fast-forward от прошлого чекпоинта той же эпохи `a<N>`:** если для текущей эпохи `a<N>` уже записан `last_pulled_sha`, выполняется `git merge-base --is-ancestor <last_pulled_sha> <quarantineTip>`. Если `last_pulled_sha` не является предком `<quarantineTip>` (переписывание истории `amend`/`reset` на воркере после чекпоинта) → fail-closed отказ **`checkpoint-non-fast-forward`** [new]; ветка `refs/heads/bb/...` и `result_sha` не перезаписываются.
   - Вычисляется число коммитов раунда `commits = git rev-list --count <countAnchor>..<quarantineTip>` (`countAnchor = continueFromSha ?? baseSha`).
   - **Обязательная проверка `specRoundCodePaths` ДО промоушена (`isSpecLevel` / `specOnly`):** для делегирований уровня `spec` (`isSpecLevel(policy, row.level) || attach?.specOnly === true`) проверка §35.8 п.6 (`specRoundCodePaths` — `git diff --name-only <countAnchor>..<quarantineTip>` и `git log --no-merges --name-only --pretty=format: <countAnchor>..<quarantineTip>` в `<canonicalRepo>` с фильтром `isCodePath`) выполняется **внутри `pullRemoteDelegationIntoQuarantine` [new] ДО промоушена ветки и ДО записи `result_*` — и на фоновых чекпоинтах, и на финальной вытяжке**:
     - **r34.84 (PLUG-579):** список из этих двух команд — только подозрение; кодом писателя считается то, что осталось после сверки с `origin/<цель>` по [orchestrator.md](orchestrator.md) §56.2, вызов и новые поля входа — §56.3;
     - при обнаружении хотя бы одного кодового пути (`codePaths.length > 0`) промоушен `refs/heads/bb/.../a<N>` **НЕ выполняется**, поля `result_*` (`result_branch`, `result_sha`, `result_commits`, `result_dirty`) **НЕ записываются**, карантинная ссылка удаляется в `finally`;
     - на фоновом чекпоинте возвращается отказ `spec-code-violation` (чекпоинт прекращается без промоушена и без записи `result_*`);
     - на финальной вытяжке (строго ДО `store.setStatusIf(row.id, "running", "done")`) `watchdog.ts` в одной транзакции записывает `store.addSetupError(row.id, "spec-code-violation", files)` и переводит строку `running → failed` через `store.markFailedFinal(row.id, "excluded:spec-code-violation", now(), ["running"])` с отчётом `wd.specCodeViolation`, без `result_sha` и без перевода задачи в `in_review` (полное соблюдение инварианта `plugins/bb-plugin-orchestrator/src/watchdog.ts`).

### 6.3. Двухфазный CAS активной эпохи `a<N>` в SQLite `BEGIN IMMEDIATE` и промоушен ветки

Чтобы одновременно гарантировать строгую атомарность CAS эпохи в SQLite `BEGIN IMMEDIATE` и не нарушать запрет §24.1 (`plugins/bb-plugin-orchestrator/tests/boundaries.test.ts`) на синхронные подпроцессы `git` внутри транзакции `better-sqlite3`, промоушен выполняется под per-`taskKey` асинхронным мьютексом в три шага:

1. **Фаза 1 (резервация в SQLite `BEGIN IMMEDIATE` — `store.reserveRemotePromotion` [new]):**
   - Внутри синхронной транзакции `db.transaction(...).immediate()` проверяется строка `task_remote_epochs` для `task_key`:
     - `active_epoch === epoch && active_delegation_id === delegationId` (иначе транзакция откатывается и возвращается **`stale-epoch`** [new]);
     - `COALESCE(last_pulled_sha, '') === COALESCE(expectedPrevSha, '')` (иначе отказ конкурентного дрейфа без потери монотонности).
   - Записывается `promoting_sha = quarantineTip`, `updated_at = now`.
2. **Фаза 2 (асинхронный 3-аргументный CAS `git update-ref` в каноническом репозитории):**
   - Каноническая ветка эпохи формируется функцией `formatRemoteEpochBranch(taskKey, threadId, delegationId, epoch)` [new]:
     ```text
     refs/heads/bb/<taskLower>-<threadSuffix>/a<N>
     ```
     где `<taskLower>` — `taskKey.toLowerCase()`, `<threadSuffix>` — безопасный суффикс `thread_id` делегирования (при отсутствии `thread_id` — `d<delegationId>`), `<N>` — номер эпохи `>= 1`. Поскольку каждая эпоха имеет собственный путь `/a<N>`, параллельные или сменяющиеся эпохи никогда не конфликтуют по имени ссылки.
   - Выполняется асинхронный `git -C <canonicalRepo> update-ref refs/heads/bb/<taskLower>-<threadSuffix>/a<N> <quarantineTip> <expectedOldRefSha>`, где `<expectedOldRefSha>` равен `0000000000000000000000000000000000000000` при первом промоушене эпохи `a<N>` либо предыдущему `last_pulled_sha` (параметр `expectedPrevSha` [new]) на последующих чекпоинтах.
   - При ошибке `git update-ref` вызывается `store.abortRemotePromotion` [new] (сброс `promoting_sha = NULL`), карантинная ссылка удаляется.
3. **Фаза 3 (фиксация в SQLite `BEGIN IMMEDIATE` — `store.commitRemotePromotion` [new]):**
   - Внутри второй синхронной транзакции `BEGIN IMMEDIATE` повторно проверяется условие `active_epoch === epoch && active_delegation_id === delegationId && promoting_sha === quarantineTip`.
   - **При совпадении:** атомарно обновляются `task_remote_epochs` (`last_pulled_sha = quarantineTip`, `promoted_branch = shortBranch`, `promoting_sha = NULL`, `updated_at = now`) и `delegations.remote_last_pulled_sha = quarantineTip`. Поля `result_branch = shortBranch`, `result_sha = quarantineTip`, `result_commits = commits`, `result_dirty = dirty ? 1 : 0` (с той же семантикой сброса `merge_status` при смене `result_sha`, что и в `store.setRoundResult`) записываются по строгому правилу:
     - для обычных (не `spec`-уровня) делегирований — на финальной вытяжке и на чекпоинтах с новыми коммитами;
     - для `spec`-уровня (`isSpecLevel || specOnly`) — **только** на финальной вытяжке после успешного прохождения `specRoundCodePaths` (на промежуточных чекпоинтах `spec`-делегирования `result_*` **НЕ** записываются, чтобы отклонённая по `spec-code-violation` `failed`-строка никогда не имела непустого `result_sha`, соблюдая инвариант `plugins/bb-plugin-orchestrator/src/watchdog.ts`).
   - **При несовпадении (`stale-epoch`):** транзакция откатывается без записи `result_*`, выполняется best-effort удаление созданной устаревшей ссылки `refs/heads/bb/.../a<N>` (если ветка была создана в Фазе 2), фиксируется событие **`worker-pool.stale-epoch-rejected`** [new].
4. **Безусловная уборка (`finally`) и совместимость `merge.ts` / `janitor.ts`:**
   - Карантинная ссылка удаляется командой `git -C <canonicalRepo> update-ref -d refs/bb-incoming/<taskKey>/a<N>`, а локальный временный файл бандла удаляется через `fs.rm(..., { force: true })`.
   - При финальной вытяжке без новых коммитов (`hasBundle === false`) сервер всё равно выполняет проверку `specRoundCodePaths` (для `spec`-уровня при наличии коммитов от `<countAnchor>`) и проверку CAS активной эпохи `a<N>` в `BEGIN IMMEDIATE` до записи `result_sha = lastPulledSha ?? baseSha`, `result_commits`, `result_branch`, `result_dirty` — опоздавший воркер `a<N-1>` с нулём новых коммитов также отсекается fail-closed!
   - **Проверка свежести в `plugins/bb-plugin-orchestrator/src/merge.ts` (`checkStaleResult`):** для удалённых делегирований (`row.remote_host_id != null || row.remote_epoch != null`) `checkStaleResult` (вызываемая из `runMerge` в `plugins/bb-plugin-orchestrator/src/merge.ts`) **НИКОГДА** не обращается к `deps.environment(row.thread_id)` / `deps.environmentById(...)` (`environmentOf` в `plugins/bb-plugin-orchestrator/server.ts`) и не запускает локальный `deps.git(env.path, ...)` — путь `env.path` принадлежит внешнему воркеру (и удаляется `worker-pool.cleanupDelegation`). Вместо этого `checkStaleResult` проверяет состояние исключительно в локальном репозитории координатора и таблице `task_remote_epochs`:
     - (а) если `row.result_branch` задана и ссылка `refs/heads/${row.result_branch}` существует в локальном репозитории — `git rev-parse --verify refs/heads/${row.result_branch}^{commit}` обязан строго равняться `resultSha`, иначе отказ `stale-result`;
     - (б) если `store.getRemoteEpoch(row.task_key)` имеет `active_delegation_id === row.id` и `last_pulled_sha` задан и `last_pulled_sha !== resultSha` → отказ `stale-result`.
     Тем самым `runMerge` штатно проходит после `worker-pool.cleanupDelegation`, не падая `stale-check-failed`, и надёжно отвергает `stale-result` при сдвиге ветки `refs/heads/bb/.../a<N>`.
   - **Исключение удалённых сред из локального обхода `plugins/bb-plugin-orchestrator/src/janitor.ts`:** при сборе `envIds` делегирований задачи для локального обхода `existsSync(path)` (`plugins/bb-plugin-orchestrator/src/janitor.ts`) строки с `d.remote_host_id != null || d.remote_epoch != null` **не добавляются** в локальный список `envIds` (при этом каноническая ветка `d.result_branch` продолжает штатно учитываться в `branchSet`).

### 6.4. Отчёт агента при закрытом `/api/v1/*` и выполнение внешних действий только на основном сервере

1. **Инвариант монополии основного сервера на неидемпотентные действия:**
   - Сетевой гейт воркера закрывает прямой доступ к `/api/v1/*` основного сервера.
   - Канонический репозиторий, `spec-gate`, `merge`, `publish`/`release`, PR, комментарии и смены статусов трекера, а также межагентные сообщения (`threads.send`, `orchestrator_tell`) выполняются **исключительно на основном сервере** после проверки актуальной эпохи `a<N>`.
2. **Адаптация `Report-back contract` в `plugins/bb-plugin-orchestrator/src/delegate.ts` (`buildSeedPrompt`):**
   - Для локальных делегирований текст секции `Report-back contract` не меняется.
   - Для удалённого делегирования (`remoteWorker: true`) секция `Report-back contract` заменяется на контракт внешнего воркера:
     - не вызывать `bb tasks`, `bb thread` и не делать `git push` (прямой `/api/v1/*` закрыт);
     - фиксировать всю работу git-коммитами в текущей ветке рабочего каталога;
     - вернуть структурированный итог (сделанные изменения, прогнанные проверки, либо описание блокировки) **штатным финальным сообщением хода** — основной сервер сам вытянет коммиты, опубликует комментарий в трекер и переведёт задачу в `in_review`.
3. **Серверный мост отчёта, порядок `running → done` и идемпотентное обновление трекера (`plugins/bb-plugin-orchestrator/src/watchdog.ts`, `plugins/bb-plugin-orchestrator/src/remote-delegate.ts` [new]):**
   - Для ролей ревью/аудита (`level === "review"`, `auditor`, `release-auditor`) чтение вердикта `{"verdict":...}` из `bb.sdk.threads.output({ threadId })` работает штатно без Git-вытяжки; для **всех** строк с `remote_host_id != null` локальные `collectRoundResult` и `specRoundCodePaths` полностью пропускают `deps.round.environment(row.thread_id)` (включая ветку `cancelled` и ревью без вердикта).
   - При завершении хода удалённого не-аудиторского делегирования (`remote_host_id != null`, `thread.idle` / `item/completed` в `plugins/bb-plugin-orchestrator/src/watchdog.ts`) соблюдается строгая последовательность **ДО `store.setStatusIf(row.id, "running", "done")`**:
     1) Основной сервер останавливает `startDelegationCheckpointLoop` [new] для `row.id` и дожидается завершения возможного текущего чекпоинта (`inFlight = 1`).
     2) Основной сервер читает финальное сообщение агента через штатный API BB: `bb.sdk.threads.output({ threadId })` (совпадает по сборщику с `thread.idle.lastAssistantText`, проверено по `@get-bb/plugin-sdk@0.6.132`).
     3) Основной сервер выполняет **финальную карантинную вытяжку** `pullRemoteDelegationIntoQuarantine(..., { final: true })` (§6.2–§6.3), включая `specRoundCodePaths` по `<countAnchor>..<quarantineTip>` для `isSpecLevel || specOnly` и двухфазный CAS активной эпохи `a<N>` в `BEGIN IMMEDIATE`.
     4) **Ветвление исходов финальной вытяжки строго ДО `setStatusIf("running", "done")`:**
        - **`spec-code-violation`** (`isSpecLevel || specOnly`, найден `isCodePath`): промоушен и запись `result_*` не выполнялись; в транзакции записывается `store.addSetupError(row.id, "spec-code-violation", files)` и вызывается `store.markFailedFinal(row.id, "excluded:spec-code-violation", now(), ["running"])`, отправляется `wd.specCodeViolation`; строка **не** переходит в `done`, задача **не** переводится в `in_review`.
        - **`stale-epoch`:** строка **НЕ** переводится в `done`, `result_*` не записываются, комментарии в трекер, перевод в `in_review` и `deliverResult` не выполняются (фиксируется событие `worker-pool.stale-epoch-rejected`).
        - **Сбой целостности или политики** (`quarantine-fsck-failed`, `pull-checksum-mismatch`, `bundle-too-large`, `quarantine-tip-mismatch`, `quarantine-not-descendant-of-base`, `checkpoint-non-fast-forward`): в транзакции записывается маркер **`remote-pull-failed`** [new] в `setup_errors` и вызывается `store.markFailedFinal(row.id, "excluded:remote-pull-failed", now(), ["running"])` — строка переводится в терминальный `failed` без `done`, задача **не** переводится в `in_review`, канонический репозиторий не изменяется, координатору доставляется диагностика отказа.
        - **Транспортный / RPC-сбой** (таймаут, обрыв канала `bb.host`, смена `sandbox_boot_id`, недоступность воркера, `protocol-version-mismatch`): вызывается `workerPoolHealth.reportNodeFailure(row.remote_node_id, reason)` (перевод только этого узла в `cooldown`) и строка передаётся в **штатную ветку сбоя/перевыпуска `plugins/bb-plugin-orchestrator/src/watchdog.ts`** (`toFailed` → при `autoFallback` штатный `setOutcomeStatus(..., "failed", now())` + `afterOutcomeStatus` / run-queue перевыпускает попытку `a<N+1>` на другом здоровом узле пула или локально; при выключенном `autoFallback` → `markFailedFinal`), без ложного `done` и без `in_review`.
     5) **Только после успешной финальной вытяжки и подтверждения CAS эпохи `a<N>`:**
        - выполняется условный переход `store.setStatusIf(row.id, "running", "done")` (освобождая `delegateSlot` через `store.onDelegationFinished`);
        - по каноническому репозиторию `<canonicalRepo>` и подтверждённым `baseSha..resultSha`, `commits`, `dirty`, `result_branch` фиксируются `round-problems` (`wd.noCommits`, `wd.noCodeCommits`, `wd.dirtyCopy` — без ложного `wd.wrongBranch` от локального `env`) и `store.recordStagedFeature` (§24.2, по `git diff --name-only <filesBase> <resultSha>` в `<canonicalRepo>`);
        - функция `reportRemoteDelegationToTracker` [new] (под проверкой однократности маркером **`remote-tracker-reported`** [new] в `setup_errors`, чтобы повторный проход сторожа не дублировал записи) публикует итоговый комментарий в трекер (`bb tasks comment <taskKey> --body ...`, с усечением тела и без секретов) и, если делегирование завершилось штатно (`status === "done"`, не `review`-уровень, нет `spec-code-violation` / явной блокировки и задача в `in_progress`), переводит задачу в `in_review` (`bb tasks update <taskKey> --status in_review`), после чего выполняется штатная доставка результата координатору (`deliverResult`) и best-effort `worker-pool.cleanupDelegation`.
   - При отмене удалённого делегирования (`toCancelled` / ручной `cancel`) `collectRoundResult` не вызывает `deps.round.environment(row.thread_id)` (сохраняя уже вытянутый чекпоинтом результат без ложного `wd.noEnv`), `delegateSlot` освобождается через `releaseDelegateSlot(row.id)` и запускается best-effort `worker-pool.cleanupDelegation`.

### 6.5. Граница с Фазой 3Б (`PLUG-487`) и новые сущности Фазы 3А (`New Entities`)

- **За пределами Ф3А (`PLUG-487`):** фоновое продление монотонной аренды агентского делегирования (`10 с` продление / `30 с` самоубийство группы процессов на воркере / `60 с` запрет перевыпуска `a<N+1>` на сервере) и персистентная таблица отложенной уборки офлайн-воркеров `remote_cleanup_queue` в `janitor.ts` (включая реакцию на `experimental_host.deleted`). Таблица `task_remote_epochs` и метод `worker-pool.cleanupDelegation` в Ф3А спроектированы для прямого расширения в Ф3Б без перестройки схемы.

| Сущность | Файл | Назначение |
|---|---|---|
| `WORKER_POOL_PROTOCOL_VERSION = 2`, константы и 6 RPC-методов `[new]` | `plugins/bb-plugin-orchestrator/src/worker-pool-contract.ts` | Повышение версии протокола `1 → 2`, `REMOTE_SANDBOX_PROBE_CACHE_TTL_MS`, `DELEGATION_CHECKPOINT_INTERVAL_MS`, `MIN_DELEGATION_CHECKPOINT_INTERVAL_MS`, `MAX_DELEGATION_CHECKPOINT_INTERVAL_MS`, `REMOTE_DIRTY_FILES_CAP`; `.strict()` контракты `worker-pool.probeSandbox`, `prepareDelegation`, `pullSnapshot`, `pullBundleChunk`, `pullBundleClose`, `cleanupDelegation` (все с `experimental_retryable: false`) |
| Обработчики Ф3А в хост-энтри | `plugins/bb-plugin-orchestrator/src/host.ts` | Удалённая проба `bwrap --unshare-net` + тест петли `127.0.0.1:0` (`probeSandbox`), материализация персистентного `<cacheRoot>/delegations/<delegationId>-a<N>` в `dataDir` (`prepareDelegation`), серверная вытяжка бандла кусками `<= 256 КБ` (`pullSnapshot`, `pullBundleChunk`, `pullBundleClose`) и уборка (`cleanupDelegation`) |
| `RemoteSandboxProber`, `ProbeSandboxForTargetOptions`, `createRemoteSandboxProber`, `SandboxProbeTarget.projectId`/`bypassCache` `[new]` | `plugins/bb-plugin-orchestrator/src/zero-leak-sandbox.ts` | Проектный затвор `allowRemoteWorkers`, удалённая проба узлов `workerPool.nodes`, кэш выбора `30–60 с` + живой preflight на допуске, отказ одного узла без глобального `route_holds` |
| `acquireDelegateNode`, `releaseDelegateSlot`, `syncActiveDelegations`, `getNodeByHostId`, `invalidateSandboxProbeCache`, таймауты Ф3А `[new]` | `plugins/bb-plugin-orchestrator/src/worker-pool.ts` | Идемпотентный учёт `activeDelegateSlots` по `delegationId`, освобождение на любом выходе и восстановление из SQLite на старте/`reloadConfig`, поиск узла по `hostId`, инвалидация кэша пробы при смене `sandbox_boot_id` / `cooldown`, явные `WORKER_POOL_RPC_TIMEOUTS` |
| `src/remote-delegate.ts` `[new]` | `plugins/bb-plugin-orchestrator/src/remote-delegate.ts` | `prepareRemoteDelegation`, `pullRemoteDelegationIntoQuarantine`, `formatRemoteEpochBranch`, `startDelegationCheckpointLoop`, `reportRemoteDelegationToTracker` |
| `task_remote_epochs` `[new]`, колонки `delegations.remote_*` `[new]` и методы CAS/слотов | `plugins/bb-plugin-orchestrator/src/store.ts` | Append-only миграция в конце `MIGRATIONS`; `allocateRemoteEpoch`, `reserveRemotePromotion`, `commitRemotePromotion`, `abortRemotePromotion`, `closeRemoteEpoch`, `getRemoteEpoch` в `BEGIN IMMEDIATE`, `listActiveRemoteDelegations` `[new]` |
| Интеграция `delegate`/`watchdog`/`merge`/`janitor`/`server` и i18n | `plugins/bb-plugin-orchestrator/src/delegate.ts`, `plugins/bb-plugin-orchestrator/src/watchdog.ts`, `plugins/bb-plugin-orchestrator/src/merge.ts`, `plugins/bb-plugin-orchestrator/src/janitor.ts`, `plugins/bb-plugin-orchestrator/server.ts`, `plugins/bb-plugin-orchestrator/src/i18n/ru.ts`, `plugins/bb-plugin-orchestrator/src/i18n/en.ts` | Подключение `createRemoteSandboxProber` `[new]`, выбор воркера, разрешение `continueFrom` в 40-hex и локальный путь при `!QUARANTINE_TASK_KEY_RE`/`contractBaseSha`, спавн `{ type: "host", hostId, workspace: { type: "unmanaged", path } }`, адаптация `Report-back contract`, чекпоинты `30–60 с` + финальная вытяжка и `specRoundCodePaths` ДО `running → done`, разведение `remote-pull-failed` и транспортного перевыпуска, `checkStaleResult` по `refs/heads/<result_branch>` и `task_remote_epochs` без `deps.environment`, пропуск удалённых `envIds` в `janitor.ts`, освобождение `releaseDelegateSlot` в `onDelegationFinished`/`cancel`/`delegate` и синхронизация `syncActiveDelegations` на старте/`reloadConfig` |
| `tests/remote-sandbox-probe.test.ts` `[new]`, `tests/remote-delegate.test.ts` `[new]` | `plugins/bb-plugin-orchestrator/tests/` | Приёмочные тесты `P1–P9` из [docs/specs/acceptance/PLUG-486.md](acceptance/PLUG-486.md) |

---

## 7. Монотонная аренда делегирований (`10 с / 30 с / 60 с`) против split-brain (Фаза 3Б, `PLUG-487`)

Фаза 3Б ([ADR-0071](../adr/0071-orchestrator-monotonic-lease-and-remote-cleanup-queue.md)) завершает эпик `PLUG-484` и опирается без дублирования на фундамент §1–§6 (`WorkerPoolHealth` с `reportNodeFailure`, `COOLDOWN_STEPS_MS`, `COOLDOWN_RECOVERY_PINGS = 3`, `onNodeBootChanged`, `activeDelegateSlots`/`releaseDelegateSlot`, константы `LEASE_RENEW_INTERVAL_MS = 10_000`, `WORKER_LEASE_KILL_MS = 30_000`, `SERVER_LEASE_EXPIRE_MS = 60_000`, таблицу `task_remote_epochs` с двухфазным CAS в `BEGIN IMMEDIATE`, карантинную вытяжку и `worker-pool.cleanupDelegation`).

### 7.1. Повышение `workerPoolHostContract` до `WORKER_POOL_PROTOCOL_VERSION = 3` и направление RPC

1. **Направление RPC аренды (`Сервер → Воркер`):**
   - Как и в аренде проверок Ф1 (`worker-pool.leaseRenew`, §3.4 / [ADR-0062](../adr/0062-orchestrator-worker-pool-and-remote-checks.md)), транспорт `bb.host` в `@get-bb/plugin-sdk@0.6.132` работает строго как запрос-ответ `Сервер → Воркер` (`bb.hosts.experimental_client`); у `plugins/bb-plugin-orchestrator/src/host.ts` нет RPC-клиента к основному серверу.
   - Поэтому активный цикл продления аренды делегирования ведёт **основной сервер**: каждые `LEASE_RENEW_INTERVAL_MS = 10_000` мс он отправляет воркеру `worker-pool.renewDelegationLease` [new]. На стороне воркера приём подтверждённого вызова сдвигает монотонный дедлайн `lastRenewMonoMs`; отсутствие вызова дольше `30 с` по монотонным часам запускает автономное самоубийство группы процессов на воркере (§7.2).
2. **Поднятие версии протокола до `3` и fail-closed совместимость (`plugins/bb-plugin-orchestrator/src/worker-pool-contract.ts`):**
   - `WORKER_POOL_PROTOCOL_VERSION` повышается с `2` до **`3`** (`MIN_HOST_SDK_COMPAT = "0.6.132"` сохраняется; жёсткая проверка `WORKER_POOL_PROTOCOL_VERSION === 2` в `plugins/bb-plugin-orchestrator/tests/remote-sandbox-probe.test.ts` обновляется под v3).
   - На **каждом** RPC-вызове (`ping`, `probeSandbox`, `prepareDelegation`, `pullSnapshot`, `pullBundleChunk`, `pullBundleClose`, `cleanupDelegation`, `renewDelegationLease`, `fenceDelegation` и методах Ф1) сервер проверяет строгое равенство `res.protocolVersion === WORKER_POOL_PROTOCOL_VERSION`.
   - Воркер v2 (или v1), ответивший `protocolVersion !== 3`, немедленно отклоняется fail-closed с причиной `protocol-version-mismatch`, переводится в `cooldown` (`reportNodeFailure`) и не допускается ни к проверкам, ни к делегированиям.
3. **Новые константы и `.strict()` методы `workerPoolHostContract` (`experimental_retryable: false`, явные `callOptions.timeoutMs`):**
   - Новые константы в `plugins/bb-plugin-orchestrator/src/worker-pool-contract.ts`:
     - `REMOTE_CLEANUP_BACKOFF_BASE_MS = 30_000` [new] (`30 с`, базовый шаг экспоненциального backoff очереди `remote_cleanup_queue`);
     - `REMOTE_CLEANUP_BACKOFF_MAX_MS = 3_600_000` [new] (`1 ч`, потолок экспоненциального backoff).
   - Существующие константы `LEASE_RENEW_INTERVAL_MS = 10_000`, `WORKER_LEASE_KILL_MS = 30_000`, `SERVER_LEASE_EXPIRE_MS = 60_000`, `COOLDOWN_STEPS_MS = [30_000, 120_000, 600_000]` и `COOLDOWN_RECOVERY_PINGS = 3` переиспользуются напрямую без дублирования.

   | Метод RPC | Явный `callOptions.timeoutMs` | `experimental_retryable` | Назначение |
   |---|---|---|---|
   | `worker-pool.renewDelegationLease` [new] | `10_000` (`WORKER_POOL_RPC_TIMEOUTS.renewDelegationLeaseMs` [new]) | `false` | Продление монотонной аренды активного делегирования каждые `10 с`, проверка неизменности `sandboxBootId` и живости процессов в `<workspacePath>` |
   | `worker-pool.fenceDelegation` [new] | `15_000` (`WORKER_POOL_RPC_TIMEOUTS.fenceDelegationMs` [new]) | `false` | Принудительное ограждение эпохи `a<N>` при отмене, завершении или фейловере: закрытие локальной эпохи, маркер, `experimental_killProcessesWithCwdUnder` |

   **Схемы входов/выходов (все `z.object(...).strict()`):**
   - **`worker-pool.renewDelegationLease` [new]:**
     - `input`: `{ delegationId: number (>= 1), epoch: number (>= 1), leaseId: safeIdentifierSchema, cacheRoot?: string }`;
     - `output`: `{ protocolVersion: number, sandboxBootId: string, alive: boolean, fenced: boolean, processesAlive: boolean, activeProcesses: number (>= 0), errorCode?: string }` (допустимые коды: `lease-expired` [new], `epoch-fenced` [new], `lease-mismatch` [new], `workspace-missing` [new]).
   - **`worker-pool.fenceDelegation` [new]:**
     - `input`: `{ delegationId: number (>= 1), epoch: number (>= 1), leaseId?: safeIdentifierSchema, reason?: string (<= 256), cacheRoot?: string }`;
     - `output`: `{ protocolVersion: number, fenced: boolean, killedPids: number[], sandboxBootId: string, errorMessage?: string }`.
   - **Аддитивные поля существующих контрактов в v3:**
     - `worker-pool.prepareDelegation.input`: опциональное поле `leaseId?: safeIdentifierSchema` [new] — при передаче воркер сразу ставит `ActiveDelegationLease` [new] на монотонный таймер `30 с` в момент материализации `<workspacePath>`; при отсутствии `leaseId` вычисляется детерминированный `formatDelegationLeaseId(delegationId, epoch)` [new] = `del-<delegationId>-a<epoch>`.
     - `worker-pool.cleanupDelegation.output`: опциональные поля `alreadyGone?: boolean` [new] (`true`, если каталог уже отсутствовал на диске) и `killedPids?: number[]` [new] (PIDs, остановленные пред-убийством перед удалением каталога).
     - `workerHeartbeatResponseSchema` (`worker-pool.ping.output`): опциональное поле `activeDelegationLeases?: number (>= 0)` [new] для диагностики числа активных аренд делегирований на узле.

### 7.2. Сторона воркера (`plugins/bb-plugin-orchestrator/src/host.ts`): `experimental_retainWorker()`, монотонные часы `30 с`, маркер и `experimental_killProcessesWithCwdUnder`

1. **Удержание процесса воркера (`ExperimentalHostWorkerLease`) и согласование с `retainedLease` / `isRetained()`:**
   - Проверено по декларациям `@get-bb/plugin-sdk@0.6.132` (`ExperimentalHostRpcContext.experimental_retainWorker(): ExperimentalHostWorkerLease`): в `plugins/bb-plugin-orchestrator/src/host.ts` функция `ensureActivated` уже однократно берёт глобальный `retainedLease` на активации воркера (что проверяют тесты Ф1 `plugins/bb-plugin-orchestrator/tests/worker-pool.test.ts` и `plugins/bb-plugin-orchestrator/tests/remote-checks.test.ts`: `retainCalls === 1` на `worker-pool.ping`, `isRetained() === true`, освобождение в `dispose()`).
   - Пер-делегированное удержание `workerLease: ExperimentalHostWorkerLease | null` в `ActiveDelegationLease` [new] (ключ `${delegationId}-a${epoch}` в `activeDelegationLeases` [new]) является **аддитивным**: оно запрашивается через `context.experimental_retainWorker?.() ?? null` только при постановке/восстановлении аренды делегирования (`prepareDelegation` / восстановление в `renewDelegationLease`), **не** вызывается на `worker-pool.ping` и **не** затрагивает глобальный `retainedLease`.
   - При ограждении (`fenceLocalDelegation` [new]) или уборке делегирования (`worker-pool.cleanupDelegation`) освобождается **только** пер-делегированный `lease.workerLease?.dispose()` (глобальный `retainedLease` остаётся активным до вызова `dispose()` модуля хоста).
   - В `dispose()` (и по сигналу `context.lifecycle.signal`) сначала ограждаются все записи `activeDelegationLeases` [new] (с освобождением каждого `lease.workerLease?.dispose()`), а затем освобождается глобальный `retainedLease`; метод `isRetained()` возвращает `retainedLease !== null || activeDelegationLeases.size > 0` (`true` при активном глобальном удержании или активной аренде делегирования, строго `false` после `dispose()`).
2. **Строго монотонные часы (`process.hrtime.bigint()`) и инвариант против скачков системного времени:**
   - Каждая запись `ActiveDelegationLease` [new] хранит `delegationId`, `epoch`, `leaseId`, `workspacePath`, `cacheRoot`, `lastRenewMonoMs = monotonicNowMs()`, `fenced: boolean`, `expired: boolean`, `fencePromise: Promise<number[]> | null` и дескриптор удержания `workerLease: ExperimentalHostWorkerLease | null`.
   - Отсчёт `WORKER_LEASE_KILL_MS = 30_000` выполняется исключительно по `monotonicNowMs()` (по умолчанию `Number(process.hrtime.bigint() / 1_000_000n)`), **никогда** по `Date.now()` — скачки системного времени ВМ после сна хоста или коррекции NTP не влияют на порог самоубийства.
   - Сторожевой таймер аренды (`startLeaseWatchdog` в `plugins/bb-plugin-orchestrator/src/host.ts`) проверяет оба реестра — `activeLeases` (проверки Ф1) и `activeDelegationLeases` [new] (делегирования Ф3Б) — с периодичностью `leaseCheckIntervalMs` (по умолчанию `500 мс`) и останавливается, только когда оба реестра пусты.
3. **Приём `worker-pool.renewDelegationLease` и проверка живости процессов:**
   - Воркер валидирует параметры (`delegationId >= 1`, `epoch >= 1`, `isSafeIdentifier(leaseId)`), вычисляет `sandboxBootId` и путь `<workspacePath> = resolveDelegationWorkspaceDir(cacheRoot, delegationId, epoch)`.
   - Если эпоха уже закрыта в `fencedDelegationEpochs` [new] или на диске присутствует маркер ограждения `<cacheRoot>/delegations/.fenced-<delegationId>-a<epoch>.json` [new] → возвращается `{ protocolVersion: 3, sandboxBootId, alive: false, fenced: true, processesAlive: false, activeProcesses: 0, errorCode: "epoch-fenced" }`.
   - Если `<workspacePath>` отсутствует на диске → `{ protocolVersion: 3, sandboxBootId, alive: false, fenced: false, processesAlive: false, activeProcesses: 0, errorCode: "workspace-missing" }`.
   - Если запись отсутствует в `activeDelegationLeases` [new] (например, после рестарта процесса воркера при живом каталоге `<workspacePath>` в `dataDir`, пока маркер ограждения отсутствует), воркер восстанавливает запись аренды в `activeDelegationLeases` [new] с переданным `leaseId` и берёт `context.experimental_retainWorker()` (если же запись уже есть с другим `leaseId` → fail-closed `alive: false, fenced: false, errorCode: "lease-mismatch"`).
   - Для активной неограждённой записи обновляется `lease.lastRenewMonoMs = monotonicNowMs()`, асинхронно (через `listProcessesWithCwdUnder` [new] — на Linux чтение `/proc/<pid>/cwd` через `node:fs/promises`, без sync-FS по §24.1) подсчитывается число живых процессов в `<workspacePath>` (`activeProcesses`, `processesAlive = activeProcesses > 0`) и возвращается `{ protocolVersion: 3, sandboxBootId, alive: true, fenced: false, processesAlive, activeProcesses }`.
4. **Ограждение эпохи `a<N>` и убийство дерева процессов через `experimental_killProcessesWithCwdUnder`:**
   - Агентский тред на внешнем воркере спавнится демоном `host-daemon` (`threads.spawn`), а не дочерним `spawn()` из `plugins/bb-plugin-orchestrator/src/host.ts`; поэтому для остановки всей группы процессов задачи используется штатный экспорт `@get-bb/plugin-sdk/host` (0.6.132):
     ```ts
     experimental_killProcessesWithCwdUnder({
       directories: [workspacePath],
       graceMs: 5_000, // DEFAULT_KILL_GRACE_MS: SIGTERM -> SIGKILL через 5 с
     })
     ```
   - Единый идемпотентный конвейер `fenceLocalDelegation` [new] запускается в трёх случаях: (а) истёк монотонный порог `monotonicNowMs() - lease.lastRenewMonoMs >= WORKER_LEASE_KILL_MS` (`30_000` мс) без продления от сервера (`reason = "lease-expired"`); (б) получен RPC `worker-pool.fenceDelegation` (`reason = input.reason ?? "rpc-fenced"`); (в) вызывается `dispose()` модуля хоста (`reason = "worker-disposed"`).
   - Шаги `fenceLocalDelegation` [new] (дедуплицированы по `(delegationId, epoch)` через `fencePromise`, чтобы конкурентный таймер и RPC не запускали двойной kill):
     1) **Закрытие локальной эпохи `a<N>`:** пометка `lease.fenced = true` (при таймауте также `lease.expired = true`), добавление ключа `${delegationId}-a${epoch}` в `fencedDelegationEpochs` [new] — любые дальнейшие `renewDelegationLease` для `a<N>` немедленно отвечают `alive: false, fenced: true`;
     2) **Запись персистентного маркера ограждения:** атомарная запись JSON-маркера `<cacheRoot>/delegations/.fenced-<delegationId>-a<epoch>.json` [new] (валидация `assertPathInsideDir`, строго **вне** каталога `<workspacePath>`, чтобы маркер не отражался в `git status --porcelain` / `dirtyFiles`; содержимое: `{ delegationId, epoch, leaseId, reason, fencedAtWallMs, sandboxBootId }`);
     3) **Принудительное убийство дерева процессов:** вызов `killProcessesWithCwdUnder({ directories: [workspacePath], graceMs: killGraceMs })` (по умолчанию SDK `experimental_killProcessesWithCwdUnder`, `graceMs = 5_000`), сбор `killedPids` [new];
     4) **Освобождение удержания и уведомление хука:** освобождение `lease.workerLease?.dispose()`, удаление записи из `activeDelegationLeases` [new] и вызов опционального `opts.onDelegationLeaseFenced?.(...)` [new].
   - **Инъекции в `HostRuntimeOptions` (`plugins/bb-plugin-orchestrator/src/host.ts`):**
     - `killProcessesWithCwdUnder?: (args: { directories: readonly string[]; graceMs?: number }) => Promise<Array<{ pid: number; cwd: string }>>` [new] — инъекция функции убийства для детерминированных тестов без реального убийства процесса тест-раннера;
     - `listProcessesWithCwdUnder?: (directories: readonly string[]) => Promise<Array<{ pid: number; cwd: string }>>` [new] — инъекция подсчёта процессов под `<workspacePath>`;
     - `onDelegationLeaseFenced?: (info: { delegationId: number; epoch: number; leaseId: string; reason: string; workspacePath: string; killedPids: number[] }) => void` [new].

### 7.3. Сторона основного сервера (`plugins/bb-plugin-orchestrator/src/watchdog.ts`, `plugins/bb-plugin-orchestrator/src/remote-delegate.ts`): продление `10 с`, долгое мышление LLM, `cooldown` и барьер `60 с`

1. **Серверный цикл продления аренды `startDelegationLeaseLoop` [new] и консервативная отметка `renewAckMonoMs` [new]:**
   - Для каждого активного удалённого делегирования (`status === "running"`, `remote_host_id != null`, `remote_epoch != null`) `plugins/bb-plugin-orchestrator/src/watchdog.ts` запускает (и поддерживает на `reconcileRunning` после рестарта) цикл `startDelegationLeaseLoop` [new] из `plugins/bb-plugin-orchestrator/src/remote-delegate.ts`:
     - интервал `LEASE_RENEW_INTERVAL_MS = 10_000` (с тестовым переопределением через опции `WatchdogDeps`), строго `inFlight = 1` на делегирование;
     - идентификатор аренды `formatDelegationLeaseId(delegationId, epoch)` [new] = `del-<delegationId>-a<epoch>` (передаётся в `worker-pool.prepareDelegation` и воспроизводится после рестарта сервера без дополнительной колонки);
     - монотонные часы читаются исключительно через `workerPoolHealth.getMonotonicNowMs()`;
     - момент последнего подтверждённого продления `lastConfirmedLeaseMonoMs` фиксируется строго по **моменту получения успешного ответа** (`renewAckMonoMs` [new] = `workerPoolHealth.getMonotonicNowMs()`, по образцу `lastAckMonoMs = this.monotonicNowMs()` в `plugins/bb-plugin-orchestrator/src/release-checks.ts`): причинность гарантирует `t_worker_received <= t_server_ack = renewAckMonoMs`, поэтому при периоде `LEASE_RENEW_INTERVAL_MS = 10_000` и `timeoutMs = 10_000` даже запоздавший таймаутный пакет следующего продления доходит до воркера не позже `t_ack + 20 с`, а самоубийство воркера завершается не позже `t_ack + 20 с + 30 с + 5 с = t_ack + 55 с < t_ack + 60 с` (строго положительный запас `>= 5 с` при таймауте следующего продления и `>= 25 с`, если следующий пакет не дошёл до воркера — без окна split-brain при высоком RTT);
     - после рестарта сервера для уже `running` удалённой строки `lastConfirmedLeaseMonoMs` консервативно инициализируется `serverStartMonoMs` [new] (момент старта процесса сервера по монотонным часам) — рестарт сервера **никогда** не сокращает барьер `60 с`.
   - Цикл дополнительно подписывается на `workerPoolHealth.onNodeBootChanged(nodeId, ...)` — смена `sandbox_boot_id`, обнаруженная фоновым `worker-pool.ping`, немедленно доставляется в цикл аренды.
   - **Гигиена таймеров и остановка при `bb.onDispose`:** все таймеры внутри `startDelegationLeaseLoop` [new] и `LeaseFailoverQuarantine` [new] обязаны вызывать `.unref?.()`, чтобы не удерживать процесс Node/тест-раннера. В `plugins/bb-plugin-orchestrator/src/watchdog.ts` добавляется метод `stopAllRemoteLeases` [new], который останавливает все активные `startDelegationLeaseLoop`, отменяет все таймеры `LeaseFailoverQuarantine` и снимает подписки `onNodeBootChanged`; в `plugins/bb-plugin-orchestrator/server.ts` обработчик `bb.onDispose` вызывает `watchdog.stopAllRemoteLeases()` [new] рядом с `watchdog.stopAllRemoteCheckpoints()`.
2. **Долгое мышление LLM не считается отвалом хоста и защита карантина в `checkTimers`:**
   - Пока для удалённого делегирования подтверждается свежая аренда (`hasFreshRemoteLease(row.id)` [new] возвращает `true` тогда и только тогда, когда одновременно `monotonicNowMs() - lastConfirmedLeaseMonoMs < SERVER_LEASE_EXPIRE_MS`, последний успешный ответ `renewDelegationLease` имел `protocolVersion === 3`, `sandboxBootId === expectedBootId`, `alive === true`, `fenced === false` и **`processesAlive === true`**):
     - длительная тишина LLM (отсутствие токенов/дельт дольше `firstResponseSeconds` или пауза между вызовами инструментов дольше `idleSeconds`) **не** трактуется как отвал хоста, **не** переводит узел в `cooldown` и **не** инициирует перевыпуск `a<N+1>`;
     - неразрушающее предупреждение `maxRunSeconds` (`wd.maxRunNotice`) сохраняется без изменений.
   - В `checkTimers` (`plugins/bb-plugin-orchestrator/src/watchdog.ts`) ветка `firstResponseSeconds → toStalled` пропускается, пока **`hasFreshRemoteLease(row.id) === true` либо активен маркер `remote-lease-quarantine` (`hasSetupError(row, "remote-lease-quarantine")`)** — 5-секундный тик `checkTimers` не переводит `running`-строку в `stalled` ни во время живой аренды с долгим мышлением LLM, ни во время 60-секундного карантина аренды (не срывая восстановление при кратком обрыве `< 30 с`).
   - Если сам процесс провайдера на воркере завершился (`thread.idle` — штатная финальная вытяжка §6.4 п.3, затем `fenceDelegation` и остановка цикла аренды) или упал с ошибкой (`onThreadFailed` / `onTurnFailed`), ветка перевыпуска проходит через единый затвор `60 с` ниже (п.3): в частности, на `thread.failed` при немом обрыве связи с воркером, если `fenceDelegation` упал по транспорту при `elapsed < 60_000` и смена `sandboxBootId` не доказана, узел переводится в `cooldown` (`reportNodeFailure`), а перевыпуск идёт **строго через `LeaseFailoverQuarantine`** (`remaining = 60_000 - elapsed`), без обхода барьера `60 с`.
3. **Потеря связи → немедленный `cooldown` узла, единый затвор `60 с`, `confirmStop` и правила перевыпуска `a<N+1>`:**
   - При любой ошибке продления (`renewDelegationLease` таймаут/RPC-ошибка, `protocol-version-mismatch`, смена `sandboxBootId`, `alive: false` / `fenced: true`) узел **немедленно** переводится в экспоненциальный `cooldown` вызовом существующего `workerPoolHealth.reportNodeFailure(nodeId, reason)` (`COOLDOWN_STEPS_MS = [30_000, 120_000, 600_000]`: `30 с → 2 мин → 10 мин`; возврат в `healthy`/`busy` строго после `COOLDOWN_RECOVERY_PINGS = 3` успешных пингов подряд с неизменным `sandbox_boot_id` — уже реализовано в `WorkerPoolHealth` §2.3).
   - **Единый затвор `60 с` для ВСЕХ веток перевыпуска удалённого делегирования (`SERVER_LEASE_EXPIRE_MS = 60_000`):** все ветки, ведущие к перевыпуску удалённого делегирования (`lease`-отказ, транспортный отказ `pullRemoteDelegationIntoQuarantine` на `thread.idle`, а также `toFailed`, `toStalled`, `toQuota`, включая `onThreadFailed` при немом обрыве), обязаны проходить через один и тот же затвор **до** закрытия эпохи и перевыпуска `a<N+1>`:
     1) **Сначала попытка явного ограждения:** отправляется `worker-pool.fenceDelegation({ delegationId, epoch, leaseId, reason })` (`timeoutMs: 15_000`, `experimental_retryable: false`).
     2) **Условия немедленного пропуска барьера `60 с` (строго исчерпывающий список):**
        - **подтверждено ограждение `fenced: true`:** получен валидный ответ (`protocolVersion === 3`) с `fenced === true` от `worker-pool.fenceDelegation` или `worker-pool.renewDelegationLease`; **либо**
        - **доказана смена `sandboxBootId`:** получен валидный ответ (`protocolVersion === 3`) с `sandboxBootId !== expectedBootId` (от `fenceDelegation`, `renewDelegationLease` или `onNodeBootChanged`) — процесс/ядро воркера перезагрузились, старые процессы гарантированно мертвы; **либо**
        - **монотонный барьер уже истёк:** `monotonicNowMs() - lastConfirmedLeaseMonoMs >= SERVER_LEASE_EXPIRE_MS` (`60_000` мс) — к этому моменту воркер математически гарантированно выполнил `30 с` самоубийство + `5 с` `SIGKILL`.
     3) **Неблокирующий карантин аренды (`LeaseFailoverQuarantine` [new]):** если при `elapsed = monotonicNowMs() - lastConfirmedLeaseMonoMs < 60_000` вызов `fenceDelegation` упал по транспорту/таймауту (или вернул `fenced: false`) и смена `sandboxBootId` не доказана:
        - строка ставится в неблокирующий карантин (маркер `remote-lease-quarantine` [new] в `setup_errors`, событие `worker-pool.lease-quarantined` [new]) на остаток `remaining = SERVER_LEASE_EXPIRE_MS - elapsed` через `setTimeout(...).unref?.()` (без блокировки event loop по §24.1; гасится в `stopAllRemoteLeases` / `bb.onDispose`);
        - при арендном отказе (когда явный фейловер по `thread.failed`/`pull`/`toStalled`/`toQuota` ещё не инициирован) повторная попытка `renewDelegationLease` в карантине разрешается **только пока `nowMono + WORKER_POOL_RPC_TIMEOUTS.renewDelegationLeaseMs <= lastConfirmedLeaseMonoMs + (SERVER_LEASE_EXPIRE_MS - WORKER_LEASE_KILL_MS - DEFAULT_KILL_GRACE_MS)`** (при стандартных `10 с / 30 с / 5 с / 60 с` — пока `elapsed <= 15_000`), чтобы односторонние потери ответов не могли незаметно продлить воркер за пределы `t_ack + 60 с`; если в этом безопасном окне воркер подтвердил `alive: true, fenced: false` с прежним `sandboxBootId`, карантин снимается, `lastConfirmedLeaseMonoMs = renewAckMonoMs` обновляется и задача продолжает работу в `a<N>`; после закрытия этого окна новые `renewDelegationLease` в карантине не отправляются (сократить ожидание может только доказанная смена `sandboxBootId` по `onNodeBootChanged` или подтверждённый `fenced: true` от `fenceDelegation`);
        - если за время карантина пришла доказанная смена `sandboxBootId` или подтверждённый `fenced: true` → карантин завершается **немедленно**.
     4) **Выход из затвора, закрытие эпохи и `confirmStop` без дедлока на офлайн-хосте:**
        - по срабатыванию затвора (`elapsed >= 60_000` / доказанная смена `sandboxBootId` / `fenced: true`): останавливаются циклы аренды и чекпоинтов (`stopAndWait`), вызывается `store.closeRemoteEpoch(row.task_key)` в `BEGIN IMMEDIATE` (атомарно продвигая эпоху и отсекая любые будущие запоздавшие бандлы/пакеты `a<N>`), записывается маркер **`remote-lease-fenced`** [new] в `setup_errors` (а для инфраструктурных сбоев узла — отказ аренды, смена `sandboxBootId`, транспортный отказ `pullRemoteDelegationIntoQuarantine` — также маркер **`remote-lease-failover`** [new]), освобождается `delegateSlot`, вызывается `cleanupRemoteDelegationOrEnqueue` [new] (ставит уборку `<workspacePath>` в `remote_cleanup_queue`, если `cleanupDelegation` недоступна на офлайн-воркере);
        - **Изменение `confirmStop(row)` (`plugins/bb-plugin-orchestrator/src/watchdog.ts`):** для ограждённой удалённой строки (`isRemoteDelegationRow(row)` и `hasSetupError(row, "remote-lease-fenced")` [new] / закрытая эпоха в `task_remote_epochs`) `confirmStop`:
          - по-прежнему снимает серверные ретраи и дренирует очередь сообщений (`ensureRetryCancelled(row)` и `drainQueuedMessages(row.thread_id)`);
          - вызывает `deps.threads.stop({ threadId: row.thread_id })` **best-effort** (ошибка транспорта до офлайн-хоста и серверный кэш `thread.status === "active"` / `"stopping"` **не** переводят строку в `watchdog-stop`);
          - возвращает `true`, считая остановку воркера **математически подтверждённой ограждением аренды** — тем самым полностью исключается вечный дедлок `watchdog-stop` на офлайн-хосте.
   - **Правило перевыпуска `a<N+1>` (без `queueWaitTimeoutMs` и с поддержкой одномаршрутных уровней):**
     - Очередь `queueWaitTimeoutMs` относится строго к `acquireCheckSlot` (§4.3) и для `delegate` **не используется**: `prepareRemoteDelegation` (`plugins/bb-plugin-orchestrator/src/remote-delegate.ts`) при старте новой попытки `a<N+1>` немедленно выбирает следующий доступный `healthy` узел принятой копии `workerPool.nodes` (упавший узел уже находится в `cooldown`) либо сразу переходит на локальный основной сервер.
     - Перевыпуск `a<N+1>` выполняется штатным конвейером `watchdog.ts` (`toFailed` / `toStalled` / `toQuota` → `afterOutcomeStatus` → `outcomeAndMaybeReissue`) при `info.level?.autoFallback === true`. Чтобы уровень с одним маршрутом или последний маршрут цепочки не завершались ложным `chain-exhausted` при инфраструктурном падении внешнего воркера (а не отказе самой модели), для строк с маркером `remote-lease-failover` [new], чей текущий `row.route` не находится на удержании `quota`/`unavailable` и ещё не использовался как перевыпуск в текущей цепочке (`!store.chainUsedRoutes(row, { reissuesOnly: true }).has(row.route)`), `outcomeAndMaybeReissue` однократно добавляет `row.route` перед `chain.slice(idx + 1)` (максимум 1 инфраструктурный повтор того же маршрута на цепочку; повторный отказ идёт дальше по `chain.slice(idx + 1)` или завершается `chain-exhausted`). При `info.level?.autoFallback === false` автоматический перевыпуск не выполняется (`markFailedFinal`, уведомление координатора — как в §6.4 п.3).
   - **Завершение и отмена удалённого делегирования:** при штатном завершении (`done`, после финальной вытяжки) и при отмене (`toCancelled`, ручной `cancel` в `server.ts`) основной сервер останавливает цикл аренды (и снимает возможный карантин), отправляет best-effort `worker-pool.fenceDelegation({ delegationId, epoch, leaseId })` (событие `worker-pool.lease-fenced` [new]) и затем выполняет `cleanupRemoteDelegationOrEnqueue` [new] (§8.2).
   - **Отсечение запоздавшей эпохи `a<N>`:** любые запоздавшие пакеты/бандлы старой эпохи `a<N>` после закрытия эпохи или запуска `a<N+1>` отвергаются существующей проверкой `task_remote_epochs` в `BEGIN IMMEDIATE` (§6.3, код `stale-epoch`, событие `worker-pool.stale-epoch-rejected`).

---

## 8. Отложенная уборка офлайн-воркеров `remote_cleanup_queue` (Фаза 3Б, `PLUG-487`)

### 8.1. Append-only миграция `remote_cleanup_queue` в `MIGRATIONS` (`plugins/bb-plugin-orchestrator/src/store.ts`)

1. **Расположение миграции (сверено по `origin/main`):**
   - Канонический append-only массив `MIGRATIONS` с закреплёнными хэшами (`0..78`) находится в `plugins/bb-plugin-orchestrator/src/store.ts` и передаётся в `bb.storage.migrate(db, [...MIGRATIONS])` (`plugins/bb-plugin-orchestrator/server.ts`). Файл `plugins/bb-plugin-orchestrator/src/migrations.ts` содержит лишь вспомогательные типы и SQL `ROUTE_HOLDS_SCOPE_MIGRATION` для `route_holds` и для `remote_cleanup_queue` не изменяется.
   - В самый конец массива `MIGRATIONS` в `plugins/bb-plugin-orchestrator/src/store.ts` (индекс `79`, строго append-only, без изменения записей `0..78` и без table-rebuild) добавляется миграция:
     ```sql
     CREATE TABLE IF NOT EXISTS remote_cleanup_queue (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       host_id TEXT NOT NULL,
       node_id TEXT,
       repo_key TEXT NOT NULL,
       delegation_id INTEGER NOT NULL,
       epoch INTEGER NOT NULL,
       worktree_path TEXT NOT NULL,
       branch TEXT,
       cache_root TEXT,
       attempts INTEGER NOT NULL DEFAULT 0,
       last_error TEXT,
       next_retry_at INTEGER NOT NULL,
       created_at INTEGER NOT NULL
     );
     CREATE UNIQUE INDEX IF NOT EXISTS remote_cleanup_queue_unique_idx
       ON remote_cleanup_queue(host_id, delegation_id, epoch);
     CREATE INDEX IF NOT EXISTS remote_cleanup_queue_due_idx
       ON remote_cleanup_queue(next_retry_at, host_id);
     ```
   - Уникальный индекс `remote_cleanup_queue_unique_idx` [new] по `(host_id, delegation_id, epoch)` гарантирует идемпотентную постановку (`UPSERT`) без дублей при повторных отказах уборки.
   - В `plugins/bb-plugin-orchestrator/tests/migrations.test.ts` обновляется проверка хвоста для миграции `78` (`assert.equal(idx, 78, ...)`) и добавляется тест миграции `79` (`MIGRATIONS.length - 1`), проверяющий все 13 колонок, уникальный индекс и чистый апгрейд с 79-миграционной базы `0..78`.
2. **Методы `DelegationStore` (`plugins/bb-plugin-orchestrator/src/store.ts`):**
   - `RemoteCleanupQueueRow` [new] — типизированная строка таблицы `remote_cleanup_queue` [new].
   - `enqueueRemoteCleanup(entry)` [new] — идемпотентный `INSERT ... ON CONFLICT(host_id, delegation_id, epoch) DO UPDATE SET node_id = COALESCE(excluded.node_id, node_id), worktree_path = CASE WHEN excluded.worktree_path != '' THEN excluded.worktree_path ELSE worktree_path END, branch = COALESCE(excluded.branch, branch), cache_root = COALESCE(excluded.cache_root, cache_root), last_error = COALESCE(excluded.last_error, last_error), next_retry_at = MIN(next_retry_at, excluded.next_retry_at)`.
   - `listDueRemoteCleanups(nowMs, opts?: { hostId?: string; limit?: number })` [new] — выборка записей с `next_retry_at <= nowMs` (опционально по одному `host_id`), отсортированных по `next_retry_at ASC, id ASC`.
   - `recordRemoteCleanupFailure(id, lastError, nextRetryAt)` [new] — атомарный `UPDATE` (`attempts = attempts + 1`, `last_error`, `next_retry_at`).
   - `deleteRemoteCleanup(id)` [new] — удаление одной обработанной строки.
   - `deleteRemoteCleanupByHost(hostId)` [new] — удаление всех строк для `host_id = ?` (возвращает число удалённых строк).
   - `resetRemoteCleanupRetryForHost(hostId, nowMs)` [new] — сброс `next_retry_at = MIN(next_retry_at, nowMs)` при возвращении хоста в `healthy` для немедленного дренажа.
   - `countRemoteCleanupQueue()` [new] — диагностический счётчик глубины очереди.

### 8.2. Идемпотентная постановка, проход `janitor.ts`, восстановление узла и очистка по `experimental_host.deleted`

1. **Постановка в очередь при неуспехе (`cleanupRemoteDelegationOrEnqueue` [new] в `plugins/bb-plugin-orchestrator/src/remote-delegate.ts`):**
   - Все точки завершения/отмены удалённых делегирований и закрытия задачи (`plugins/bb-plugin-orchestrator/src/watchdog.ts` `cleanupRemoteRowBestEffort`, `plugins/bb-plugin-orchestrator/server.ts` ручной `cancel`, `plugins/bb-plugin-orchestrator/src/delegate.ts` пост-`prepareDelegation` отказ `threads.spawn`, `plugins/bb-plugin-orchestrator/src/janitor.ts` закрытие задачи `taskCleanup` — строго для неактивных удалённых делегирований задачи `args.taskKey` с пропуском активных `running`/`dispatching` строк, а также фейловер по истечении аренды §7.3) вызывают `cleanupRemoteDelegationOrEnqueue` [new].
   - Функция сначала пробует синхронный best-effort RPC `worker-pool.cleanupDelegation` (если `hostClient` доступен и узел в состоянии `healthy` или `busy`).
   - Если `res.protocolVersion === WORKER_POOL_PROTOCOL_VERSION && !res.errorMessage && (res.removed || res.alreadyGone)` → уборка подтверждена, постановка в очередь не требуется.
   - При любом ином исходе (воркер в `cooldown`/офлайн, отсутствует `hostClient`, RPC-ошибка/таймаут, `protocolVersion !== 3` или непустой `errorMessage`) выполняется идемпотентный `store.enqueueRemoteCleanup(...)` [new] с `next_retry_at = now` и записью события `worker-pool.remote-cleanup-enqueued` [new].
2. **Пред-убийство процессов внутри `worker-pool.cleanupDelegation` (`plugins/bb-plugin-orchestrator/src/host.ts`):**
   - Перед удалением каталога `<workspacePath> = resolveDelegationWorkspaceDir(cacheRoot, delegationId, epoch)` обработчик `worker-pool.cleanupDelegation`:
     1) закрывает возможную локальную аренду делегирования для `(delegationId, epoch)` и вызывает `killProcessesWithCwdUnder({ directories: [workspacePath], graceMs: DEFAULT_KILL_GRACE_MS })` (по умолчанию SDK `experimental_killProcessesWithCwdUnder`, инъекция через `HostRuntimeOptions` в тестах), чтобы ни один остаточный процесс не держал каталог и не пережил уборку;
     2) удаляет маркер ограждения `<cacheRoot>/delegations/.fenced-<delegationId>-a<epoch>.json` [new] (если существует);
     3) если `<workspacePath>` не существует на диске → возвращает `{ protocolVersion: 3, removed: false, alreadyGone: true, killedPids }`;
     4) если `<workspacePath>` существует → `chmodWritableRecursiveForRemoval(workspacePath)` + `fsp.rm(workspacePath, { recursive: true, force: true })` → возвращает `{ protocolVersion: 3, removed: true, alreadyGone: false, killedPids }`.
3. **Дренаж очереди в `janitor.ts` (с соблюдением `--dry-run` §15) и при переходе узла в `healthy`/`busy` (`drainRemoteCleanupQueue` [new]):**
   - В `JanitorDeps` (`plugins/bb-plugin-orchestrator/src/janitor.ts`) добавляется опциональное поле `workerPoolHealth?: WorkerPoolHealth` (пробрасывается в `plugins/bb-plugin-orchestrator/server.ts`).
   - В `WorkerPoolHealth` (`plugins/bb-plugin-orchestrator/src/worker-pool.ts`) добавляется подписка `onNodeHealthy(listener: (info: { nodeId: string; hostId: string }) => void): () => void` [new], срабатывающая при переходе узла из `cooldown` или начального состояния (`lastHealthyPingMonoMs === null`) в доступное состояние **`healthy` или `busy`** (включая выход из `cooldown` после 3 успешных пингов подряд при уже занятых слотах); отписка вызывается в `bb.onDispose` (`plugins/bb-plugin-orchestrator/server.ts`).
   - Функция `drainRemoteCleanupQueue` [new] запускается:
     - **(а) на проходе `janitor.run()` — строго при `!opts.dryRun && apply`** (то есть `effective.enabled && effective.mode === "apply" && !opts.dryRun`): в режиме предпросмотра `--dry-run` (§15 «ничего не пишет и ничего не отправляет»), а также при `mode: "report"` или `enabled: false` проход `janitor.run()` **не** дренирует `remote_cleanup_queue`, отправляет `0` RPC и не мутирует БД;
     - **(б) событийно и асинхронно при срабатывании `workerPoolHealth.onNodeHealthy`** для восстановившегося `hostId` (предварительно вызывая `store.resetRemoteCleanupRetryForHost(hostId, now)` [new], под per-`hostId` защитой от параллельного дренажа) — этот событийный дренаж продолжает работать **независимо от настроек `janitor`** (`mode: "report"` или `enabled: false`), чтобы уборка удалённых рабочих деревьев закрытых делегирований не простаивала при отключённом локальном уборщике.
   - Алгоритм обработки каждой due-записи (`next_retry_at <= now`):
     1) Проверяется состояние узла через `workerPoolHealth.getNodeByHostId(row.host_id)`: если узел отсутствует в принятой копии `workerPool.nodes`, либо его состояние не входит в `{ "healthy", "busy" }`, либо недоступен `hostClient` → запись пропускается без отправки RPC и без увеличения `attempts`.
     2) Для доступного узла (`healthy` / `busy`) вызывается `worker-pool.cleanupDelegation({ delegationId: row.delegation_id, epoch: row.epoch, cacheRoot: row.cache_root ?? nodeLookup.node.cacheRoot })` (`timeoutMs: 15_000`, `experimental_retryable: false`).
     3) **Успех или каталога нет** (`res.protocolVersion === 3 && !res.errorMessage && (res.removed || res.alreadyGone)`): вызывается `store.deleteRemoteCleanup(row.id)` [new] и фиксируется событие `worker-pool.remote-cleanup-drained` [new].
     4) **Ошибка** (исключение/таймаут RPC, `protocolVersion !== 3` или непустой `res.errorMessage`): вычисляется задержка `computeRemoteCleanupBackoffMs(row.attempts + 1)` [new] = `Math.min(REMOTE_CLEANUP_BACKOFF_MAX_MS, REMOTE_CLEANUP_BACKOFF_BASE_MS * 2 ** Math.max(0, nextAttempts - 1))` (`30 с → 60 с → 2 мин → 4 мин …`, потолок `1 ч`) и вызывается `store.recordRemoteCleanupFailure(row.id, sanitizedError, now + delayMs)` [new].
4. **Очистка при удалении хоста (`experimental_host.deleted` в `plugins/bb-plugin-orchestrator/server.ts`):**
   - Проверено по декларациям `@get-bb/plugin-sdk@0.6.132` (интерфейс PluginThreadEventPayloads, событие `"experimental_host.deleted"`: `{ host: Host }`, `host.id: string`):
     ```ts
     bb.events.on("experimental_host.deleted", ({ host }) => {
       store.deleteRemoteCleanupByHost(host.id);
     });
     ```
   - Регистрируется с соблюдением существующей защиты от двойной подписки в `plugins/bb-plugin-orchestrator/server.ts` и немедленно удаляет все записи `remote_cleanup_queue` для удалённого `host.id`, не затрагивая записи остальных хостов.

### 8.3. New Entities (Фаза 3Б, `PLUG-487`)

| Сущность | Файл | Назначение |
|---|---|---|
| `WORKER_POOL_PROTOCOL_VERSION = 3`, `REMOTE_CLEANUP_BACKOFF_BASE_MS` [new], `REMOTE_CLEANUP_BACKOFF_MAX_MS` [new], `worker-pool.renewDelegationLease` [new], `worker-pool.fenceDelegation` [new], `prepareDelegation.input.leaseId` [new], `cleanupDelegation.output.alreadyGone` [new], `cleanupDelegation.output.killedPids` [new], `killedPids` [new], `workerHeartbeatResponseSchema.activeDelegationLeases` [new] | `plugins/bb-plugin-orchestrator/src/worker-pool-contract.ts` | Повышение версии протокола `2 → 3` (fail-closed v2↔v3), `.strict()` контракты продления и ограждения аренды делегирований (`experimental_retryable: false`), константы backoff очереди уборки |
| `ActiveDelegationLease` [new], `activeDelegationLeases` [new], `fencedDelegationEpochs` [new], `fenceLocalDelegation` [new], `experimental_killProcessesWithCwdUnder` [new], `HostRuntimeOptions.killProcessesWithCwdUnder` [new], `HostRuntimeOptions.listProcessesWithCwdUnder` [new], `HostRuntimeOptions.onDelegationLeaseFenced` [new], `<cacheRoot>/delegations/.fenced-<delegationId>-a<epoch>.json` [new], `<cacheRoot>/delegations/.fenced-<delegationId>-a<N>.json` [new] | `plugins/bb-plugin-orchestrator/src/host.ts` | Удержание воркера через `context.experimental_retainWorker()`, монотонное самоубийство `30 с` (`process.hrtime.bigint()`), маркер ограждения вне рабочего дерева Git, `experimental_killProcessesWithCwdUnder({ directories: [workspacePath], graceMs: 5_000 })` в ограждении и `cleanupDelegation`, тестовые инъекции |
| `WORKER_POOL_RPC_TIMEOUTS.renewDelegationLeaseMs` [new], `WORKER_POOL_RPC_TIMEOUTS.fenceDelegationMs` [new], `WorkerPoolHealth.onNodeHealthy` [new] | `plugins/bb-plugin-orchestrator/src/worker-pool.ts` | Явные таймауты новых RPC (`10_000 мс`, `15_000 мс`), подписка на возвращение узла в `healthy` для немедленного дренажа `remote_cleanup_queue` |
| `formatDelegationLeaseId` [new], `startDelegationLeaseLoop` [new], `DelegationLeaseHandle` [new], `DelegationLeaseLoopOptions` [new], `LeaseFailoverQuarantine` [new], `cleanupRemoteDelegationOrEnqueue` [new], `drainRemoteCleanupQueue` [new], `computeRemoteCleanupBackoffMs` [new] | `plugins/bb-plugin-orchestrator/src/remote-delegate.ts` | Серверный цикл продления аренды каждые `10 с`, неблокирующий барьер `60 с`, обёртка постановки в очередь при неуспехе уборки и дренаж очереди с экспоненциальным backoff |
| `remote_cleanup_queue` [new], `remote_cleanup_queue_unique_idx` [new], `remote_cleanup_queue_due_idx` [new], `RemoteCleanupQueueRow` [new], `enqueueRemoteCleanup` [new], `listDueRemoteCleanups` [new], `recordRemoteCleanupFailure` [new], `deleteRemoteCleanup` [new], `deleteRemoteCleanupByHost` [new], `resetRemoteCleanupRetryForHost` [new], `countRemoteCleanupQueue` [new] | `plugins/bb-plugin-orchestrator/src/store.ts` | Append-only миграция `79` в конце `MIGRATIONS` (13 колонок + уникальный индекс `(host_id, delegation_id, epoch)`) и методы работы с очередью |
| `hasFreshRemoteLease` [new], `stopAllRemoteLeases` [new], `remote-lease-quarantine` [new], `remote-lease-fenced` [new], `remote-lease-failover` [new], `serverStartMonoMs` [new], `renewAckMonoMs` [new], `experimental_host.deleted` [new], события `worker-pool.lease-fenced` [new], `worker-pool.lease-quarantined` [new], `worker-pool.remote-cleanup-enqueued` [new], `worker-pool.remote-cleanup-drained` [new], коды `lease-expired` [new], `epoch-fenced` [new], `lease-mismatch` [new], `workspace-missing` [new] | `plugins/bb-plugin-orchestrator/src/watchdog.ts`, `plugins/bb-plugin-orchestrator/src/janitor.ts`, `plugins/bb-plugin-orchestrator/src/delegate.ts`, `plugins/bb-plugin-orchestrator/server.ts` | Защита долгого мышления LLM, единый затвор `60 с` с досрочным снятием по `sandboxBootId`/`fenced: true`, `confirmStop` для ограждённой удалённой строки, `remote-lease-failover` для одномаршрутных уровней, `stopAllRemoteLeases` в `bb.onDispose`, `taskCleanup` и `!opts.dryRun` дренаж в `janitor.ts`, очистка по `experimental_host.deleted` в `server.ts` |
| `plugins/bb-plugin-orchestrator/tests/migrations.test.ts`, `plugins/bb-plugin-orchestrator/tests/remote-sandbox-probe.test.ts`, `plugins/bb-plugin-orchestrator/tests/remote-lease-cleanup.test.ts` [new] | `plugins/bb-plugin-orchestrator/tests/` | Приёмочные тесты `P1–P9` из [docs/specs/acceptance/PLUG-487.md](acceptance/PLUG-487.md) и обновление проверки `WORKER_POOL_PROTOCOL_VERSION` в `remote-sandbox-probe.test.ts` |

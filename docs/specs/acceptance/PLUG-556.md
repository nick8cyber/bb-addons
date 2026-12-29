# Договор приёмки — orchestrator: стоп-кран исполнителя, подтверждение настроек, уведомления и проверки выкладки (PLUG-556, волна 3, релиз Б2)

> [!NOTE]
> **Изменено PLUG-581 ([orchestrator.md §51](../orchestrator.md), r34.79).** Договор принят и не переоткрывается. Из П2 меняется: карточка в треде снова с кнопками решения, которые вызывают те же RPC с тем же ключом (окно настроек — не единственное место решения); `listSettingConfirmations` получает вход `{ recordId?, peek? }`, ключей — до 4 на запись; `describeSubmission` — из состояния записи; строка о подтверждении — push вместо сообщения в тред; срок карточки 10 минут. Модель угроз, реестр, пустой стенд, `applySettingDecision` и отказ ответа формы — без изменений.

- **Вид работы:** правка плагина `plugins/bb-plugin-orchestrator/` (сторож, настройки и окно настроек, конвейер выкладки, уборщик, тест).
- **Нормативный текст:** [docs/specs/orchestrator.md](../orchestrator.md) — ревизия `34.67`, §45.1–§45.9, ссылки §4.1, §32.3 п.4, §43.3 п.3; [docs/specs/orchestrator-release.md](../orchestrator-release.md) — ревизия `11.31`, §2 «Проверки проекта» п.4.1 и тест п.5, §2 «Защита хоста от голода CPU при проверках» п.3 и тесты п.4, §2 п.2 «Самоперезагрузка при отцеплённом координаторе», §6 `checksNice`, §9.
- **ADR:** [ADR-0094](../../adr/0094-orchestrator-owner-only-setting-confirmation.md) [new]; [ADR-0064](../../adr/0064-release-checks-cpu-isolation.md), раздел «Дополнение: PLUG-556».
- **Область кода (этап кода):**
  - `src/watchdog.ts` — `probeRoundResult`, стоп-кран в `evaluateIdle` (§45.1);
  - `src/store.ts` — таблица `setting_confirmations` и методы, `failReleaseIfAuditing(…, notice?)` (§45.2, §45.3);
  - `server.ts` — реестр, уведомления без решения, RPC `listSettingConfirmations` / `confirmSettingChange`, `applySettingDecision`, повтор доставки в `reconcileTimer`, `status`, проброс `ctx.signal` в `runRelease`, `resolveProjectCoordinatorTarget` (§45.2, §45.3, §45.5);
  - `app.tsx` — `SettingConfirmationsSection`, карточка `orchestrator-settings-alert` без решения (§45.2);
  - `src/trust.ts` — записи `exec` в реестр (§45.2 п.2);
  - `src/release.ts`, `src/release-checks.ts`, `src/release-config.ts` — строка падения на проверках, `checksNice`, самоперезагрузка без `tell` (§45.3, §45.4, §45.6);
  - `src/janitor.ts` — отцеплённый адресат (§45.5);
  - `src/events.ts` — `setting.confirmed`, `setting.confirm_refused`;
  - `src/i18n/*` — ключи §45.9, в том числе `rel.selfReloadFail` с плейсхолдерами;
  - `skills/orchestrator-coordinator`, `skills/orchestrator-coordinator-ru` — п.16;
  - `tests/boundaries.test.ts` — тест `runHooksDoctor` (§45.7); новые тесты по §45.8 и release r11.31; закоммиченная сборка плагина по обычному порядку проекта.
- **Не менять:** `resolveAlertThreadId` и маршрутизацию прочих алертов; классификацию `menu`/`outside_menu`; правила свежести карточки (перенос в `applySettingDecision` без изменения); действие настроек до подтверждения (без новых блокировок); путь `done` удалённых раздач, `no_code`, ролей кроме `executor`; код `runHooksDoctor` и тест `chmodRecursive`; тексты и коды отказов выкладки вне п.4.1.
- **Правки существующих тестов:** ожидаются только там, где тест нажимает «Оставить/Вернуть» в карточке треда (`tests/project-config-settings-guard.test.ts`, `tests/worker-pool.test.ts` и подобные): решение переносится на `confirmSettingChange` с ключом, ожидания исхода те же; тесты с `nice -n 24` / niceness 19 получают явный `checksNice: 19`; тест «runHooksDoctor не блокирует event loop» заменяется по §45.7. Остальное — вопрос координатору.

## Контракт изменения

1. **П1 — стоп-кран** (§45.1): только роль захода `executor`; до 2 возвратов в живой тред при грязной копии или нуле коммитов, до гейтов финала; порядок `journalTipSeq` → `sendToExecutor` → `setSetupError`, проверка нового хода до проверки исчерпания; маркер «Без коммита:»; одна строка координатору на первый возврат; после исчерпания — прежний `done` с сомнением.
2. **П2 — настройки** (§45.2): реестр (с `old_hash` и `confirmed_line_at`); решение только в окне настроек через RPC `ctx.experimental_caller.kind === "client"` + одноразовый ключ (защита от повтора и устаревшей записи, не доказательство человека), отказы — `experimental_PluginRpcRefusal` `forbidden`; ответ на форму в треде ничего не меняет; `bb plugin rpc call` — названный остаточный риск (ADR-0094), запрещён агентам навыком п.16; пустой стенд — запись ждёт адресата; каждое подтверждение — событие `setting.confirmed` с `activeAgentTurns` (только число) и строка владельцу всегда, в том числе из окна настроек; нигде не утверждается, что агент технически не может подтвердить.
3. **П3 — падение на проверках** (§45.3): `notice_kind = 'checks-failed'`, `notice_text` и захват доставки вместе с `failed` (в том числе из общего `catch` `runRelease` при `stage = 'checks'`); без дубля при подключённом CLI и без гонки с насосом; строки сторожа и рестарта `catch` не трогает.
4. **П4 — `checksNice`** (§45.4, release r11.31): 0…19, по умолчанию 10.
5. **П5 — уборщик** (§45.5): в отцеплённый тред не пишет; строка — координатору проекта или ждёт.
6. **П6 — самоперезагрузка** (§45.6): перезагрузка без `tell`; строка `self-reload-pending` с `targetKind` ждёт нового координатора, насос её не шлёт до разрешения; `rel.selfReloadFail` с плейсхолдерами `{last}`/`{expected}`; комментарий в задаче один.
7. **П7 — тест `runHooksDoctor`** (§45.7): процессорное время главного потока, 50 мс в каждом прогоне, структурная проверка уступок.

## Приёмка

- Регрессионный тест на каждый пункт — §45.8 пп. 1–7 и release r11.31 (п.5 раздела «Проверки проекта», п.4 раздела «Защита хоста от голода CPU»).
- `tsc --noEmit`, тесты плагина и `NODE_ENV=test bash scripts/check-changed-plugins.sh` зелёные; Zero-Leak чист.

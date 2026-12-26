# Приёмка PLUG-600. Порядок аккаунтов по модели и ожидание занятого

Релиз плагина `provider-web-gemini`. Нормативный текст — [provider-argon.md, ревизия 42](../provider-argon.md) §3.5 с отсылками в §3.1–§3.4, тесты — §6 п. 38; строки исхода — [provider-web-gemini-aistudio.md, ревизия 15](../provider-web-gemini-aistudio.md) §3 и §8, [provider-web-gemini-inner-agent.md, ревизия 28](../provider-web-gemini-inner-agent.md) §6 и §7.5. Решение — [ADR-0097](../../adr/0097-web-gemini-account-order-and-busy-refusal.md).

## Границы кода

- `src/account-order.mjs` [новый] — `parsePoolSettings`, `orderCandidates`, `busyVerdict`.
- `acp-server.mjs` — `pickBackendFromState`, `acquireInState`, `bindBackend`, срок ожидания и цикл привязки в `runPrompt`, проверка до сбора контекста, перезапуск после не-ответа и сбоя доставки, `excludedAccounts` в записи хода, строки исхода, журнал.
- `README.md` плагина — `accountOrder` и `busyWaitMs` в разделе о пуле, с примером списка со `*` и строгого.
- `orchestrator`, драйверы сайтов и политика маршрутов не меняются.
- Сжатый пакет, доказательства и строка `delivery failed:` из inner-agent §7.5 в задачу не входят.

## Проверки реализации

- Тесты §6 п. 38 (а)–(о) зелёные; существующие тесты выбора аккаунта, аренды и кулдауна проходят без правки ожиданий.
- `npm test` плагина и `NODE_ENV=test bash scripts/check-changed-plugins.sh` проходят.

## Приёмка на стенде

Проверка 1 обязательна. Проверки 2–4 — только если владелец задал соответствующую настройку; значения выбирает он.

1. **Настроек нет:** аккаунт выбирается как до выкладки, в `bind:pick` стоит `by: "priority"` и `order: null`. Занятый аккаунт ждут 130 с; строка отказа и `bind:refused` называют модель и возраст чужого хода и время ожидания.
2. **Задан порядок для модели:** при свободных аккаунтах ход берёт первый по списку, в `bind:pick` стоит `by: "order"`, у остальных аккаунтов — `why: "later"` или `"not-in-order"`.
3. **Задан строгий список:** в журнале нет захвата аккаунта вне списка, в том числе после `task:restart` и `task:delivery-retry`.
4. **Задан `busyWaitMs`:** `waitedMs` при отказе по сроку равен настройке; соседний маршрут на том же аккаунте отказывает с `rule: "already-waited"` и `beforeCollect: true`.

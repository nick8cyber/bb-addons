# bb-plugin-provider-icons

Свои значки для вкладок провайдеров, которые BB рисует стандартным «чемоданчиком»:

| Вкладка | Провайдер | Значок |
|---|---|---|
| ACP Web Gemini | `acp-web-gemini` | синий глобус с жёлтой искрой |
| Gemini (AI Studio) | `acp-web-gemini-aistudio` | фиолетовая четырёхлучевая искра |

Оба агента объявлены вручную в настройке `customAgents` плагина provider-acp, у которой нет поля для значка. Плагин регистрирует значки через `app.slots.experimental_providerIcon` и не меняет запуск агентов.

Установка:

```bash
bb plugin install git:https://github.com/nick8cyber/bb-addons.git@main --plugin provider-icons --yes
```

Подробности: [спека](../../docs/specs/provider-icons.md), [ADR-0087](../../docs/adr/0087-provider-icons-for-hand-declared-acp-agents.md).

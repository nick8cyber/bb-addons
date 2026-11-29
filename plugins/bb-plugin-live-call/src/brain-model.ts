/**
 * Модель скрытых мозговых центров звонка (по треду, по сообщению и по проекту).
 * Контракт Devin-субагентов PLUG-438 (provider-devin.md §11, live-call-contract.md
 * §12.11.1): Live Call — вызывающая сторона и сам обеспечивает `max`, поэтому пара
 * задана константой, без чтения из пресета или настройки. `swe-2-1-medium` —
 * технический ID семейства SWE-2.1 в Devin ACP; суффикс не задаёт reasoning.
 */
export const BRAIN_PROVIDER_ID = "acp-devin";
export const BRAIN_MODEL = "swe-2-1-medium";
export const BRAIN_REASONING_LEVEL = "max";

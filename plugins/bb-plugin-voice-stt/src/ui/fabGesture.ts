/**
 * Чистая логика жестов и состояния плавающей кнопки FAB
 * (спека voice-stt-live §3.1, ADR-0014 дополнение от 2026-12-30, PLUG-642).
 *
 * Без зависимостей от React и SDK — проверяется юнит-тестами напрямую.
 */

/** Порог старта переноса кнопки в покое для касания (px). */
export const TOUCH_DRAG_PX = 24;
/** Порог старта переноса кнопки в покое для мыши/трекпада (px). */
export const MOUSE_DRAG_PX = 10;

export type FabGestureMode = "pending" | "start" | "hold" | "stop" | "drag";
export type FabMoveAction = "ignore" | "drag" | "cancel-drag" | "move";

export interface FabMoveInput {
  mode: FabGestureMode;
  pointerType: string;
  moved: number;
  holdArmed: boolean;
}

/** Решение при движении указателя на FAB в зависимости от режима жеста (§3.1). */
export function fabMoveAction(input: FabMoveInput): FabMoveAction {
  if (input.mode === "drag") return "move";
  if (input.mode === "stop" || input.mode === "hold") return "ignore";
  if (input.mode === "start") {
    return input.holdArmed && input.moved >= MOUSE_DRAG_PX ? "cancel-drag" : "ignore";
  }
  const threshold = input.pointerType === "touch" ? TOUCH_DRAG_PX : MOUSE_DRAG_PX;
  return input.moved >= threshold ? "drag" : "ignore";
}

/** CSS-модификатор состояния FAB: ожидание микрофона vs живой звук (§3.1). */
export function fabStateClass(view: {
  readonly phase: string;
  readonly micLive: boolean;
}): "" | "vsl-fab--warming" | "vsl-fab--active" {
  if (view.phase !== "recording" && view.phase !== "reconnecting") return "";
  return view.micLive ? "vsl-fab--active" : "vsl-fab--warming";
}

/**
 * Чистая логика жестов и визуальных состояний FAB (PLUG-642, F1–F4, спека §3.1).
 */
import { describe, expect, it } from "vitest";
import {
  MOUSE_DRAG_PX,
  TOUCH_DRAG_PX,
  fabMoveAction,
  fabStateClass,
} from "../src/ui/fabGesture.js";

describe("fabMoveAction (F1–F3, §3.1)", () => {
  it("F1: pending thresholds are 24px for touch and 10px for mouse/trackpad", () => {
    expect(TOUCH_DRAG_PX).toBe(24);
    expect(MOUSE_DRAG_PX).toBe(10);

    expect(fabMoveAction({ mode: "pending", pointerType: "touch", moved: 23, holdArmed: false })).toBe("ignore");
    expect(fabMoveAction({ mode: "pending", pointerType: "touch", moved: 24, holdArmed: false })).toBe("drag");

    expect(fabMoveAction({ mode: "pending", pointerType: "mouse", moved: 9, holdArmed: false })).toBe("ignore");
    expect(fabMoveAction({ mode: "pending", pointerType: "mouse", moved: 10, holdArmed: false })).toBe("drag");

    expect(fabMoveAction({ mode: "pending", pointerType: "pen", moved: 9, holdArmed: false })).toBe("ignore");
    expect(fabMoveAction({ mode: "pending", pointerType: "pen", moved: 10, holdArmed: false })).toBe("drag");
  });

  it("F2: stop and hold modes never drag or cancel on any pointer movement", () => {
    for (const mode of ["stop", "hold"] as const) {
      for (const pointerType of ["touch", "mouse", "pen"]) {
        expect(fabMoveAction({ mode, pointerType, moved: 500, holdArmed: true })).toBe("ignore");
        expect(fabMoveAction({ mode, pointerType, moved: 500, holdArmed: false })).toBe("ignore");
      }
    }
  });

  it("F3: start mode cancels to drag only while holdArmed is true and moved >= 10px", () => {
    expect(fabMoveAction({ mode: "start", pointerType: "mouse", moved: 9, holdArmed: true })).toBe("ignore");
    expect(fabMoveAction({ mode: "start", pointerType: "mouse", moved: 10, holdArmed: true })).toBe("cancel-drag");
    expect(fabMoveAction({ mode: "start", pointerType: "mouse", moved: 10, holdArmed: false })).toBe("ignore");
    expect(fabMoveAction({ mode: "start", pointerType: "mouse", moved: 500, holdArmed: false })).toBe("ignore");
    expect(fabMoveAction({ mode: "drag", pointerType: "touch", moved: 5, holdArmed: false })).toBe("move");
  });
});

describe("fabStateClass (F4, §3.1)", () => {
  it("F4: returns warming before micLive, active after micLive, and empty string in non-recording phases", () => {
    expect(fabStateClass({ phase: "recording", micLive: false })).toBe("vsl-fab--warming");
    expect(fabStateClass({ phase: "recording", micLive: true })).toBe("vsl-fab--active");
    expect(fabStateClass({ phase: "reconnecting", micLive: false })).toBe("vsl-fab--warming");
    expect(fabStateClass({ phase: "reconnecting", micLive: true })).toBe("vsl-fab--active");

    for (const phase of ["idle", "finishing", "done", "error"]) {
      expect(fabStateClass({ phase, micLive: false })).toBe("");
      expect(fabStateClass({ phase, micLive: true })).toBe("");
    }
  });
});
